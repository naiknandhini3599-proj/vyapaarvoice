import type { Response } from 'express';
import type {
  AppModuleId,
  AppNotificationRecord,
  BusinessReminderRecord,
  BusinessWorkspaceSnapshot,
  CustomerRecord,
  ExpenseRecord,
  NotificationCategory,
  NotificationPriority,
  PaymentRecord,
  ProductRecord,
  SaleRecord,
  SalesReturnRecord,
  StorefrontOrderRecord,
  StorefrontOrderStatus,
  SupportTicketItem,
} from '../shared/types.ts';
import type { DbRepository } from './db/backend.ts';
import {
  DEMO_BIZ_ID,
  DEMO_USER_ID,
  demoCreateNotification,
  demoGetNotificationPreferences,
  demoUpdateNotificationDeliveryStatus,
} from './demoStore.ts';
import {
  getPushDiagnostics,
  listLocalPushSubscriptions,
  removeLocalPushSubscription,
  sendPushNotificationToTargets,
  type WebPushPayload,
} from './push.ts';

type SubscriberKey = string; // `${businessId}:${userId}`

const sseSubscribers = new Map<SubscriberKey, Set<Response>>();

function makeSubscriberKey(businessId: string, userId: string): SubscriberKey {
  return `${businessId}:${userId}`;
}

export function subscribeNotificationStream(businessId: string, userId: string, res: Response): () => void {
  const key = makeSubscriberKey(businessId, userId);
  let set = sseSubscribers.get(key);
  if (!set) {
    set = new Set();
    sseSubscribers.set(key, set);
  }
  set.add(res);

  const heartbeatTimer = setInterval(() => {
    try {
      if (!res.writableEnded) {
        res.write(`: heartbeat ${Date.now()}\n\n`);
      }
    } catch {
      // Connection closed; cleanup runs on close
    }
  }, 25_000);
  if (typeof heartbeatTimer.unref === 'function') {
    heartbeatTimer.unref();
  }

  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    clearInterval(heartbeatTimer);
    const currentSet = sseSubscribers.get(key);
    if (currentSet) {
      currentSet.delete(res);
      if (currentSet.size === 0) {
        sseSubscribers.delete(key);
      }
    }
  };

  res.on('close', cleanup);
  res.on('finish', cleanup);
  return cleanup;
}

export function emitNotificationSse(
  businessId: string,
  userId: string,
  eventName: string,
  data: unknown
): number {
  const key = makeSubscriberKey(businessId, userId);
  const set = sseSubscribers.get(key);
  if (!set || set.size === 0) return 0;

  const frame = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
  let delivered = 0;
  for (const res of [...set]) {
    try {
      if (!res.writableEnded) {
        res.write(frame);
        delivered += 1;
      } else {
        set.delete(res);
      }
    } catch {
      set.delete(res);
    }
  }
  if (set.size === 0) {
    sseSubscribers.delete(key);
  }
  return delivered;
}

export function getActiveNotificationStreamCount(businessId: string, userId: string): number {
  return sseSubscribers.get(makeSubscriberKey(businessId, userId))?.size ?? 0;
}

export interface DispatchNotificationParams {
  mode: 'demo' | 'supabase';
  businessId: string;
  businessName?: string;
  userId: string;
  eventType: string;
  eventKey: string;
  category: NotificationCategory;
  title: string;
  description: string;
  relatedRecordId?: string | null;
  relatedRecordType?: string | null;
  targetModule: AppModuleId;
  priority: NotificationPriority;
  metadata?: Record<string, unknown>;
  bypassCategoryToggle?: boolean;
  sendPush?: boolean;
}

export interface DispatchBusinessNotificationParams
  extends Omit<DispatchNotificationParams, 'userId'> {
  fallbackUserId?: string;
}

function formatInr(amount: number): string {
  return `₹${Number(amount || 0).toLocaleString('en-IN')}`;
}

export function createNotificationHub(db: DbRepository) {
  async function dispatchToUser(
    params: DispatchNotificationParams
  ): Promise<{ notification: AppNotificationRecord | null; created: boolean }> {
    try {
      const prefs =
        params.mode === 'demo'
          ? demoGetNotificationPreferences()
          : await db.dbGetNotificationPreferencesForRecipient(params.userId, params.businessId);

      if (!params.bypassCategoryToggle && prefs.categoryToggles[params.category] === false) {
        return { notification: null, created: false };
      }

      const createPayload = {
        businessId: params.businessId,
        userId: params.userId,
        eventType: params.eventType,
        eventKey: params.eventKey,
        category: params.category,
        title: params.title,
        description: params.description,
        relatedRecordId: params.relatedRecordId ?? null,
        relatedRecordType: params.relatedRecordType ?? null,
        targetModule: params.targetModule,
        priority: params.priority,
        deliveryStatus: 'in_app' as const,
        metadata: params.metadata || {},
      };

      const result =
        params.mode === 'demo'
          ? demoCreateNotification(createPayload)
          : await db.dbCreateNotification(createPayload);

      const { notification, created } = result;
      if (!created) {
        return { notification, created: false };
      }

      emitNotificationSse(params.businessId, params.userId, 'notification', notification);

      // Deliver background Web Push if configured and registered
      if (params.sendPush !== false && getPushDiagnostics().status === 'configured') {
        try {
          const targets =
            params.mode === 'demo'
              ? listLocalPushSubscriptions(params.businessId)
              : await db.dbListPushSubscriptionsForBusiness(params.businessId);

          if (targets.length > 0) {
            const payload: WebPushPayload = {
              title: notification.title,
              body: notification.description,
              tag: `vv-${notification.category}-${notification.relatedRecordId || notification.id}`,
              url: `/?module=${notification.targetModule}${
                notification.relatedRecordId ? `&recordId=${encodeURIComponent(notification.relatedRecordId)}` : ''
              }`,
              notificationId: notification.id,
              businessName: params.businessName || 'VyapaarVoice',
              category: notification.category,
              relatedRecordId: notification.relatedRecordId,
              relatedRecordType: notification.relatedRecordType,
              module: notification.targetModule,
            };
            const pushResult = await sendPushNotificationToTargets(
              targets,
              payload,
              params.mode === 'demo' ? removeLocalPushSubscription : db.dbRemovePushSubscription
            );
            const nextStatus =
              pushResult.sent > 0
                ? 'push_sent'
                : pushResult.failed > 0
                  ? 'push_failed'
                  : 'in_app';
            if (nextStatus !== 'in_app') {
              notification.deliveryStatus = nextStatus;
              if (params.mode === 'demo') {
                demoUpdateNotificationDeliveryStatus(notification.id, nextStatus);
              } else {
                await db.dbUpdateNotificationDeliveryStatus(notification.id, nextStatus);
              }
            }
          }
        } catch {
          // Non-blocking: SSE and in-app notification already succeeded
        }
      }

      return { notification, created: true };
    } catch (err) {
      console.warn('[notifications] Failed to dispatch notification:', err);
      return { notification: null, created: false };
    }
  }

  async function dispatchToBusinessMembers(
    params: DispatchBusinessNotificationParams
  ): Promise<AppNotificationRecord[]> {
    try {
      let recipientIds: string[] = [];
      if (params.mode === 'demo') {
        recipientIds = [DEMO_USER_ID];
      } else {
        recipientIds = await db.dbListBusinessRecipientUserIds(params.businessId);
        if (recipientIds.length === 0 && params.fallbackUserId) {
          recipientIds = [params.fallbackUserId];
        }
      }
      if (recipientIds.length === 0) return [];

      const outcomes = await Promise.allSettled(
        recipientIds.map((userId) =>
          dispatchToUser({
            ...params,
            userId,
          })
        )
      );
      const created: AppNotificationRecord[] = [];
      for (const item of outcomes) {
        if (item.status === 'fulfilled' && item.value.notification && item.value.created) {
          created.push(item.value.notification);
        }
      }
      return created;
    } catch (err) {
      console.warn('[notifications] Failed to dispatch business notification:', err);
      return [];
    }
  }

  async function evaluateProductStockNotifications(params: {
    mode: 'demo' | 'supabase';
    previousProducts: ProductRecord[];
    snapshot?: BusinessWorkspaceSnapshot;
    businessId?: string;
    businessName?: string;
    products?: ProductRecord[];
    fallbackUserId?: string;
    productIdsFilter?: Set<string>;
  }) {
    try {
      const targetBusinessId = params.snapshot?.business.id || params.businessId;
      const targetBusinessName = params.snapshot?.business.name || params.businessName || 'VyapaarVoice';
      const currentProducts = params.snapshot?.products || params.products || [];
      if (!targetBusinessId || currentProducts.length === 0) return;

      const prevMap = new Map(params.previousProducts.map((p) => [p.id, p]));
      let recipientIds: string[] = [];
      if (params.mode === 'demo') {
        recipientIds = [DEMO_USER_ID];
      } else {
        recipientIds = await db.dbListBusinessRecipientUserIds(targetBusinessId);
        if (recipientIds.length === 0 && params.fallbackUserId) {
          recipientIds = [params.fallbackUserId];
        }
      }

      for (const userId of recipientIds) {
        const prefs =
          params.mode === 'demo'
            ? demoGetNotificationPreferences()
            : await db.dbGetNotificationPreferencesForRecipient(userId, targetBusinessId);

        const thresholdOverride = prefs.lowStockThresholdOverride;

        for (const p of currentProducts) {
          if (!p.isActive) continue;
          if (params.productIdsFilter && !params.productIdsFilter.has(p.id)) continue;
          const prev = prevMap.get(p.id);
          const prevStock = prev ? Number(prev.availableStock) : Number(p.availableStock);
          const currStock = Number(p.availableStock);
          const effectiveThreshold =
            typeof thresholdOverride === 'number' && Number.isFinite(thresholdOverride) && thresholdOverride >= 0
              ? thresholdOverride
              : Number(p.minStockLevel || 0);

          const transitionStamp = p.updatedAt || `${prevStock}->${currStock}`;

          if (currStock <= 0 && (!prev || prevStock > 0)) {
            await dispatchToUser({
              mode: params.mode,
              businessId: targetBusinessId,
              businessName: targetBusinessName,
              userId,
              eventType: 'stock_out',
              eventKey: `stock:out:${p.id}:${transitionStamp}`,
              category: 'inventory',
              title: `Out of Stock: ${p.name}`,
              description: `${p.name} now has 0 ${p.unit} remaining. Restock soon to avoid missed orders.`,
              relatedRecordId: p.id,
              relatedRecordType: 'product',
              targetModule: 'inventory',
              priority: 'high',
              metadata: { productName: p.name, availableStock: currStock, unit: p.unit },
            });
          } else if (
            currStock > 0 &&
            currStock <= effectiveThreshold &&
            (!prev || prevStock > effectiveThreshold)
          ) {
            await dispatchToUser({
              mode: params.mode,
              businessId: targetBusinessId,
              businessName: targetBusinessName,
              userId,
              eventType: 'low_stock',
              eventKey: `stock:low:${p.id}:${transitionStamp}`,
              category: 'inventory',
              title: `Low Stock Alert: ${p.name}`,
              description: `${p.name} dropped to ${currStock} ${p.unit} (alert threshold: ${effectiveThreshold} ${p.unit}).`,
              relatedRecordId: p.id,
              relatedRecordType: 'product',
              targetModule: 'inventory',
              priority: 'high',
              metadata: {
                productName: p.name,
                availableStock: currStock,
                threshold: effectiveThreshold,
                unit: p.unit,
              },
            });
          } else if (prev && prevStock <= effectiveThreshold && currStock > effectiveThreshold) {
            await dispatchToUser({
              mode: params.mode,
              businessId: targetBusinessId,
              businessName: targetBusinessName,
              userId,
              eventType: 'stock_replenished',
              eventKey: `stock:replenished:${p.id}:${transitionStamp}`,
              category: 'inventory',
              title: `Stock Replenished: ${p.name}`,
              description: `${p.name} is back in healthy stock with ${currStock} ${p.unit}.`,
              relatedRecordId: p.id,
              relatedRecordType: 'product',
              targetModule: 'inventory',
              priority: 'normal',
              metadata: { productName: p.name, availableStock: currStock, unit: p.unit },
            });
          }
        }
      }
    } catch (err) {
      console.warn('[notifications] Failed to evaluate stock alerts:', err);
    }
  }

  async function notifyOrderCreated(params: {
    mode: 'demo' | 'supabase';
    order: StorefrontOrderRecord;
    businessName?: string;
    fallbackUserId?: string;
    updatedSnapshot?: BusinessWorkspaceSnapshot;
    updatedProducts?: ProductRecord[];
    previousProducts?: ProductRecord[];
  }) {
    const { order } = params;
    const itemSummary = order.items
      .slice(0, 3)
      .map((i) => `${i.productName} × ${i.quantity}`)
      .join(', ');
    const moreCount = order.items.length > 3 ? ` +${order.items.length - 3} more` : '';
    await dispatchToBusinessMembers({
      mode: params.mode,
      businessId: order.businessId,
      businessName: params.businessName || 'VyapaarVoice Store',
      fallbackUserId: params.fallbackUserId,
      eventType: 'storefront_order_created',
      eventKey: `order:created:${order.id}`,
      category: 'orders',
      title: `New Customer Order (${order.orderCode})!`,
      description: `${order.customerName} placed a ${
        order.fulfillmentType === 'delivery' ? 'delivery' : 'pickup'
      } order of ${formatInr(order.totalAmount)}${itemSummary ? ` — ${itemSummary}${moreCount}` : ''}.`,
      relatedRecordId: order.id,
      relatedRecordType: 'storefront_order',
      targetModule: 'orders',
      priority: 'high',
      metadata: {
        orderCode: order.orderCode,
        totalAmount: order.totalAmount,
        customerName: order.customerName,
        fulfillmentType: order.fulfillmentType,
      },
    });

    if (params.previousProducts && (params.updatedSnapshot || params.updatedProducts)) {
      const orderedIds = new Set(
        order.items.map((i) => i.productId).filter((id): id is string => Boolean(id))
      );
      await evaluateProductStockNotifications({
        mode: params.mode,
        previousProducts: params.previousProducts,
        snapshot: params.updatedSnapshot,
        businessId: order.businessId,
        businessName: params.businessName || 'VyapaarVoice Store',
        products: params.updatedProducts,
        fallbackUserId: params.fallbackUserId,
        productIdsFilter: orderedIds.size > 0 ? orderedIds : undefined,
      });
    }
  }

  async function notifyOrderStatusChanged(params: {
    mode: 'demo' | 'supabase';
    snapshot: BusinessWorkspaceSnapshot;
    order: StorefrontOrderRecord | undefined;
    status: StorefrontOrderStatus;
    fallbackUserId?: string;
  }) {
    if (!params.order) return;
    const { order, status } = params;
    const labelMap: Record<StorefrontOrderStatus, string> = {
      pending: 'Marked Pending',
      accepted: 'Accepted',
      preparing: 'Preparing',
      ready: 'Ready for Handover',
      out_for_delivery: 'Out for Delivery',
      delivered: 'Delivered',
      completed: 'Completed & Settled',
      rejected: 'Rejected',
      cancelled: 'Cancelled',
    };
    const isUrgent = status === 'cancelled' || status === 'rejected';
    await dispatchToBusinessMembers({
      mode: params.mode,
      businessId: params.snapshot.business.id,
      businessName: params.snapshot.business.name,
      fallbackUserId: params.fallbackUserId,
      eventType: `storefront_order_${status}`,
      eventKey: `order:status:${order.id}:${status}`,
      category: 'orders',
      title: `Order ${order.orderCode} ${labelMap[status] || status}`,
      description: `${order.customerName} · ${formatInr(order.totalAmount)}${
        status === 'completed' || status === 'delivered'
          ? ' (Invoice & payment recorded in ledger)'
          : ''
      }`,
      relatedRecordId: order.id,
      relatedRecordType: 'storefront_order',
      targetModule: 'orders',
      priority: isUrgent ? 'high' : 'normal',
      metadata: { orderCode: order.orderCode, status, totalAmount: order.totalAmount },
    });
  }

  async function notifySaleCreated(params: {
    mode: 'demo' | 'supabase';
    previousProducts: ProductRecord[];
    snapshot: BusinessWorkspaceSnapshot;
    sale?: SaleRecord;
    fallbackUserId?: string;
  }) {
    const sale = params.sale || params.snapshot.sales[0];
    if (!sale) return;
    await dispatchToBusinessMembers({
      mode: params.mode,
      businessId: params.snapshot.business.id,
      businessName: params.snapshot.business.name,
      fallbackUserId: params.fallbackUserId,
      eventType: 'sale_created',
      eventKey: `sale:created:${sale.id}`,
      category: 'sales',
      title: `Sale Recorded: ${sale.invoiceNumber}`,
      description: `${formatInr(sale.netAmount)} (${sale.paymentMode})${
        sale.customerName ? ` · ${sale.customerName}` : ''
      }`,
      relatedRecordId: sale.id,
      relatedRecordType: 'sale',
      targetModule: 'sales',
      priority: 'normal',
      metadata: { invoiceNumber: sale.invoiceNumber, netAmount: sale.netAmount, paymentMode: sale.paymentMode },
    });
    await evaluateProductStockNotifications({
      mode: params.mode,
      previousProducts: params.previousProducts,
      snapshot: params.snapshot,
      fallbackUserId: params.fallbackUserId,
    });
  }

  async function notifySaleCancelled(params: {
    mode: 'demo' | 'supabase';
    snapshot: BusinessWorkspaceSnapshot;
    saleId: string;
    previousProducts: ProductRecord[];
    fallbackUserId?: string;
  }) {
    const sale = params.snapshot.sales.find((s) => s.id === params.saleId);
    if (!sale) return;
    await dispatchToBusinessMembers({
      mode: params.mode,
      businessId: params.snapshot.business.id,
      businessName: params.snapshot.business.name,
      fallbackUserId: params.fallbackUserId,
      eventType: 'sale_cancelled',
      eventKey: `sale:cancelled:${sale.id}`,
      category: 'sales',
      title: `Invoice Cancelled: ${sale.invoiceNumber}`,
      description: `${formatInr(sale.netAmount)} cancelled and stock balances updated.`,
      relatedRecordId: sale.id,
      relatedRecordType: 'sale',
      targetModule: 'sales',
      priority: 'normal',
      metadata: { invoiceNumber: sale.invoiceNumber, netAmount: sale.netAmount },
    });
    await evaluateProductStockNotifications({
      mode: params.mode,
      previousProducts: params.previousProducts,
      snapshot: params.snapshot,
      fallbackUserId: params.fallbackUserId,
    });
  }

  async function notifySalesReturn(params: {
    mode: 'demo' | 'supabase';
    snapshot: BusinessWorkspaceSnapshot;
    previousProducts: ProductRecord[];
    salesReturn?: SalesReturnRecord;
    fallbackUserId?: string;
  }) {
    const ret = params.salesReturn || params.snapshot.salesReturns[0];
    if (!ret) return;
    await dispatchToBusinessMembers({
      mode: params.mode,
      businessId: params.snapshot.business.id,
      businessName: params.snapshot.business.name,
      fallbackUserId: params.fallbackUserId,
      eventType: 'sales_return',
      eventKey: `sale:return:${ret.id}`,
      category: 'sales',
      title: `Sales Return Processed`,
      description: `Refund ${formatInr(ret.returnAmount)} (${ret.refundMode})${ret.reason ? ` — ${ret.reason}` : ''}`,
      relatedRecordId: ret.saleId,
      relatedRecordType: 'sale',
      targetModule: 'sales',
      priority: 'normal',
      metadata: { returnId: ret.id, returnAmount: ret.returnAmount, refundMode: ret.refundMode },
    });
    await evaluateProductStockNotifications({
      mode: params.mode,
      previousProducts: params.previousProducts,
      snapshot: params.snapshot,
      fallbackUserId: params.fallbackUserId,
    });
  }

  async function notifyExpenseCreated(params: {
    mode: 'demo' | 'supabase';
    snapshot: BusinessWorkspaceSnapshot;
    expense?: ExpenseRecord;
    fallbackUserId?: string;
  }) {
    const exp = params.expense || params.snapshot.expenses[0];
    if (!exp) return;

    await dispatchToBusinessMembers({
      mode: params.mode,
      businessId: params.snapshot.business.id,
      businessName: params.snapshot.business.name,
      fallbackUserId: params.fallbackUserId,
      eventType: 'expense_created',
      eventKey: `expense:created:${exp.id}`,
      category: 'expenses',
      title: `Expense Logged: ${exp.title}`,
      description: `${formatInr(exp.amount)} · ${exp.category} (${exp.paymentMode})`,
      relatedRecordId: exp.id,
      relatedRecordType: 'expense',
      targetModule: 'expenses',
      priority: 'normal',
      metadata: { amount: exp.amount, category: exp.category },
    });

    // Detect unusual expense spike relative to historical average
    const others = params.snapshot.expenses.filter((e) => e.id !== exp.id && e.status === 'active');
    if (others.length >= 3) {
      const avg = others.reduce((acc, item) => acc + Number(item.amount || 0), 0) / others.length;
      if (avg > 0 && exp.amount >= avg * 2 && exp.amount >= 500) {
        await dispatchToBusinessMembers({
          mode: params.mode,
          businessId: params.snapshot.business.id,
          businessName: params.snapshot.business.name,
          fallbackUserId: params.fallbackUserId,
          eventType: 'expense_unusual',
          eventKey: `expense:unusual:${exp.id}`,
          category: 'expenses',
          title: `Unusually High Expense: ${exp.title}`,
          description: `${formatInr(exp.amount)} is more than 2× your average expense of ${formatInr(Math.round(avg))}.`,
          relatedRecordId: exp.id,
          relatedRecordType: 'expense',
          targetModule: 'expenses',
          priority: 'high',
          metadata: { amount: exp.amount, averageExpense: Math.round(avg) },
        });
      }
    }
  }

  async function notifyExpenseCancelled(params: {
    mode: 'demo' | 'supabase';
    snapshot: BusinessWorkspaceSnapshot;
    expenseId: string;
    fallbackUserId?: string;
  }) {
    const exp = params.snapshot.expenses.find((e) => e.id === params.expenseId);
    if (!exp) return;
    await dispatchToBusinessMembers({
      mode: params.mode,
      businessId: params.snapshot.business.id,
      businessName: params.snapshot.business.name,
      fallbackUserId: params.fallbackUserId,
      eventType: 'expense_cancelled',
      eventKey: `expense:cancelled:${exp.id}`,
      category: 'expenses',
      title: `Expense Cancelled: ${exp.title}`,
      description: `${formatInr(exp.amount)} entry marked cancelled.`,
      relatedRecordId: exp.id,
      relatedRecordType: 'expense',
      targetModule: 'expenses',
      priority: 'low',
    });
  }

  async function notifyCustomerSaved(params: {
    mode: 'demo' | 'supabase';
    snapshot: BusinessWorkspaceSnapshot;
    customer?: CustomerRecord;
    isNew: boolean;
    fallbackUserId?: string;
  }) {
    if (!params.isNew) return;
    const cust = params.customer || params.snapshot.customers[0];
    if (!cust) return;
    await dispatchToBusinessMembers({
      mode: params.mode,
      businessId: params.snapshot.business.id,
      businessName: params.snapshot.business.name,
      fallbackUserId: params.fallbackUserId,
      eventType: 'customer_added',
      eventKey: `customer:created:${cust.id}`,
      category: 'credit',
      title: `New Customer Added: ${cust.name}`,
      description: cust.phone ? `Phone: ${cust.phone}` : 'Customer khata profile created.',
      relatedRecordId: cust.id,
      relatedRecordType: 'customer',
      targetModule: 'customers',
      priority: 'normal',
    });
  }

  async function notifyCreditRecorded(params: {
    mode: 'demo' | 'supabase';
    snapshot: BusinessWorkspaceSnapshot;
    customerName?: string;
    fallbackUserId?: string;
  }) {
    const tx = params.snapshot.creditTransactions[0];
    if (!tx) return;
    const cust = params.snapshot.customers.find((c) => c.id === tx.customerId);
    const label = params.customerName || cust?.name || 'Customer';
    await dispatchToBusinessMembers({
      mode: params.mode,
      businessId: params.snapshot.business.id,
      businessName: params.snapshot.business.name,
      fallbackUserId: params.fallbackUserId,
      eventType: 'udhaar_credit_given',
      eventKey: `credit:created:${tx.id}`,
      category: 'credit',
      title: `Udhaar Entry: ${label}`,
      description: `${formatInr(tx.amount)} added to ${label}'s khata${
        cust ? ` (Outstanding: ${formatInr(cust.outstandingBalance)})` : ''
      }.`,
      relatedRecordId: tx.customerId,
      relatedRecordType: 'customer',
      targetModule: 'customers',
      priority: 'normal',
      metadata: { amount: tx.amount, customerId: tx.customerId },
    });
  }

  async function notifyPaymentRecorded(params: {
    mode: 'demo' | 'supabase';
    snapshot: BusinessWorkspaceSnapshot;
    payment?: PaymentRecord;
    customerName?: string;
    fallbackUserId?: string;
  }) {
    const pay = params.payment || params.snapshot.payments[0];
    if (!pay) return;
    const label = params.customerName || pay.customerName || 'Customer';
    await dispatchToBusinessMembers({
      mode: params.mode,
      businessId: params.snapshot.business.id,
      businessName: params.snapshot.business.name,
      fallbackUserId: params.fallbackUserId,
      eventType: 'payment_received',
      eventKey: `payment:received:${pay.id}`,
      category: 'payments',
      title: `Payment Received: ${formatInr(pay.amount)}`,
      description: `${label} paid via ${pay.paymentMode}${pay.note ? ` · ${pay.note}` : ''}`,
      relatedRecordId: pay.customerId || pay.id,
      relatedRecordType: pay.customerId ? 'customer' : 'payment',
      targetModule: 'customers',
      priority: 'high',
      metadata: { amount: pay.amount, paymentMode: pay.paymentMode, customerName: label },
    });
  }

  async function notifyReminderCreated(params: {
    mode: 'demo' | 'supabase';
    snapshot: BusinessWorkspaceSnapshot;
    reminder?: BusinessReminderRecord;
    fallbackUserId?: string;
  }) {
    const rem = params.reminder || params.snapshot.reminders[0];
    if (!rem) return;
    await dispatchToBusinessMembers({
      mode: params.mode,
      businessId: params.snapshot.business.id,
      businessName: params.snapshot.business.name,
      fallbackUserId: params.fallbackUserId,
      eventType: 'reminder_created',
      eventKey: `reminder:created:${rem.id}`,
      category: 'reminders',
      title: `Reminder Scheduled: ${rem.title}`,
      description: `Due ${rem.dueDate}${rem.dueTime ? ` at ${rem.dueTime}` : ''} (${rem.category}).`,
      relatedRecordId: rem.id,
      relatedRecordType: 'reminder',
      targetModule: 'reminders',
      priority: 'normal',
    });
  }

  async function notifyReminderCompleted(params: {
    mode: 'demo' | 'supabase';
    snapshot: BusinessWorkspaceSnapshot;
    reminderId: string;
    fallbackUserId?: string;
  }) {
    const rem = params.snapshot.reminders.find((r) => r.id === params.reminderId);
    if (!rem || !rem.isCompleted) return;
    await dispatchToBusinessMembers({
      mode: params.mode,
      businessId: params.snapshot.business.id,
      businessName: params.snapshot.business.name,
      fallbackUserId: params.fallbackUserId,
      eventType: 'reminder_completed',
      eventKey: `reminder:completed:${rem.id}:${rem.dueDate}`,
      category: 'reminders',
      title: `Reminder Completed: ${rem.title}`,
      description: `Marked complete (${rem.category}).`,
      relatedRecordId: rem.id,
      relatedRecordType: 'reminder',
      targetModule: 'reminders',
      priority: 'low',
    });
  }

  async function notifyReminderDue(params: {
    mode: 'demo' | 'supabase';
    businessId: string;
    businessName: string;
    reminder: BusinessReminderRecord;
    fallbackUserId?: string;
    bucketKey?: string;
  }) {
    const { reminder } = params;
    const key =
      params.bucketKey ||
      `${reminder.dueDate}:${reminder.dueTime || 'allday'}:${new Date().toISOString().slice(0, 13)}`;
    return dispatchToBusinessMembers({
      mode: params.mode,
      businessId: params.businessId,
      businessName: params.businessName,
      fallbackUserId: params.fallbackUserId,
      eventType: 'reminder_due',
      eventKey: `reminder:due:${reminder.id}:${key}`,
      category: 'reminders',
      title: `Reminder Due: ${reminder.title}`,
      description: `Scheduled for ${reminder.dueDate}${reminder.dueTime ? ` at ${reminder.dueTime}` : ''} (${reminder.category}).`,
      relatedRecordId: reminder.id,
      relatedRecordType: 'reminder',
      targetModule: 'reminders',
      priority: 'high',
      metadata: { category: reminder.category, dueDate: reminder.dueDate, dueTime: reminder.dueTime },
    });
  }

  async function notifyAccountingFixed(params: {
    mode: 'demo' | 'supabase';
    snapshot: BusinessWorkspaceSnapshot;
    issueId: string;
    fallbackUserId?: string;
  }) {
    await dispatchToBusinessMembers({
      mode: params.mode,
      businessId: params.snapshot.business.id,
      businessName: params.snapshot.business.name,
      fallbackUserId: params.fallbackUserId,
      eventType: 'accounting_issue_fixed',
      eventKey: `audit:fixed:${params.issueId}:${Date.now()}`,
      category: 'accounting',
      title: 'Accounting Discrepancy Resolved',
      description: 'Ledger totals and customer/stock balances were automatically reconciled.',
      relatedRecordId: params.issueId,
      relatedRecordType: 'accounting_issue',
      targetModule: 'audit',
      priority: 'normal',
    });
  }

  async function notifyHighSeverityAccountingIssues(params: {
    mode: 'demo' | 'supabase';
    snapshot: BusinessWorkspaceSnapshot;
    fallbackUserId?: string;
  }) {
    const highIssues = (params.snapshot.accountingIssues || []).filter((i) => i.severity === 'high');
    for (const issue of highIssues.slice(0, 5)) {
      await dispatchToBusinessMembers({
        mode: params.mode,
        businessId: params.snapshot.business.id,
        businessName: params.snapshot.business.name,
        fallbackUserId: params.fallbackUserId,
        eventType: 'accounting_anomaly',
        eventKey: `audit:high:${issue.id}:${issue.actualValue || ''}`,
        category: 'accounting',
        title: `Ledger Alert: ${issue.referenceLabel}`,
        description: issue.description,
        relatedRecordId: issue.entityId,
        relatedRecordType: issue.entityType,
        targetModule: 'audit',
        priority: 'high',
      });
    }
  }

  async function notifySupportSubmitted(params: {
    mode: 'demo' | 'supabase';
    snapshot: BusinessWorkspaceSnapshot;
    kind: 'feedback' | 'issue';
    referenceCode: string;
    title: string;
    fallbackUserId?: string;
  }) {
    await dispatchToBusinessMembers({
      mode: params.mode,
      businessId: params.snapshot.business.id,
      businessName: params.snapshot.business.name,
      fallbackUserId: params.fallbackUserId,
      eventType: `${params.kind}_submitted`,
      eventKey: `support:submitted:${params.kind}:${params.referenceCode}`,
      category: 'feedback',
      title: `${params.kind === 'issue' ? 'Issue Report' : 'Feedback'} Submitted (${params.referenceCode})`,
      description: params.title,
      relatedRecordId: params.referenceCode,
      relatedRecordType: params.kind,
      targetModule: 'feedback',
      priority: 'normal',
    });
  }

  async function notifySupportTicketUpdated(params: {
    mode: 'demo' | 'supabase';
    ticket: SupportTicketItem;
  }) {
    if (!params.ticket.businessId) return;
    await dispatchToBusinessMembers({
      mode: params.mode,
      businessId: params.ticket.businessId,
      businessName: params.ticket.businessName || 'VyapaarVoice',
      fallbackUserId: params.ticket.userId || DEMO_USER_ID,
      eventType: 'support_ticket_updated',
      eventKey: `support:updated:${params.ticket.id}:${params.ticket.status}:${params.ticket.adminResponse || ''}`,
      category: 'feedback',
      title: `Support Ticket ${params.ticket.referenceCode}: ${params.ticket.status}`,
      description: params.ticket.adminResponse || params.ticket.title,
      relatedRecordId: params.ticket.id,
      relatedRecordType: params.ticket.kind,
      targetModule: 'feedback',
      priority: params.ticket.status === 'Resolved' ? 'high' : 'normal',
    });
  }

  async function notifyAiReportReady(params: {
    mode: 'demo' | 'supabase';
    snapshot: BusinessWorkspaceSnapshot;
    userId: string;
    reportType: 'briefing' | 'insights';
  }) {
    const dayKey = new Date().toISOString().slice(0, 13);
    await dispatchToUser({
      mode: params.mode,
      businessId: params.snapshot.business.id,
      businessName: params.snapshot.business.name,
      userId: params.userId,
      eventType: `ai_${params.reportType}_ready`,
      eventKey: `ai:${params.reportType}:${params.snapshot.business.id}:${dayKey}`,
      category: 'ai_insights',
      title:
        params.reportType === 'briefing'
          ? 'Daily Business Briefing Ready'
          : 'AI Business Insights Updated',
      description: `Fresh recommendations are ready based on ${params.snapshot.business.name}'s live ledger.`,
      targetModule: 'copilot',
      priority: 'normal',
    });
  }

  return {
    dispatchToUser,
    dispatchToBusinessMembers,
    evaluateProductStockNotifications,
    notifyOrderCreated,
    notifyOrderStatusChanged,
    notifySaleCreated,
    notifySaleCancelled,
    notifySalesReturn,
    notifyExpenseCreated,
    notifyExpenseCancelled,
    notifyCustomerSaved,
    notifyCreditRecorded,
    notifyPaymentRecorded,
    notifyReminderCreated,
    notifyReminderCompleted,
    notifyReminderDue,
    notifyAccountingFixed,
    notifyHighSeverityAccountingIssues,
    notifySupportSubmitted,
    notifySupportTicketUpdated,
    notifyAiReportReady,
    DEMO_BIZ_ID,
    DEMO_USER_ID,
  };
}
