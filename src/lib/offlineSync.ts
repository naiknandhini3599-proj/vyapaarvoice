import type { BusinessWorkspaceSnapshot, ProductImageSource } from '../../shared/types.ts';
import { resolveProductPrimaryImage } from '../../shared/productImageCatalog.ts';
import { apiFetchJson, ApiRequestError } from './api.ts';
import {
  addOutboxItem,
  deleteOutboxItem,
  listOutboxItems,
  type OfflineMutationItem,
  saveCachedWorkspaceSnapshot,
  updateOutboxItem,
} from './offlineDb.ts';

export function isOfflineOrNetworkError(err: unknown): boolean {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return true;
  if (err instanceof TypeError) return true;
  if (err instanceof Error && /failed to fetch|networkerror|network request failed|load failed/i.test(err.message)) {
    return true;
  }
  return false;
}

function generateClientId(prefix: string): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}_${crypto.randomUUID()}`;
  }
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

export async function enqueueOfflineMutation(opts: {
  scopeKey: string;
  method: OfflineMutationItem['method'];
  url: string;
  body?: unknown;
  label: string;
}): Promise<OfflineMutationItem> {
  const item: OfflineMutationItem = {
    id: generateClientId('outbox'),
    scopeKey: opts.scopeKey,
    method: opts.method,
    url: opts.url,
    body: opts.body,
    label: opts.label,
    idempotencyKey: generateClientId('idemp'),
    createdAt: new Date().toISOString(),
    status: 'pending',
  };
  await addOutboxItem(item);
  return item;
}

export function applyOptimisticOfflineMutation(
  snapshot: BusinessWorkspaceSnapshot,
  url: string,
  method: OfflineMutationItem['method'],
  body: Record<string, unknown> | undefined
): BusinessWorkspaceSnapshot {
  const nowIso = new Date().toISOString();
  const today = nowIso.slice(0, 10);
  const next: BusinessWorkspaceSnapshot = {
    ...snapshot,
    customers: [...snapshot.customers],
    products: [...snapshot.products],
    sales: [...snapshot.sales],
    expenses: [...snapshot.expenses],
    payments: [...snapshot.payments],
    reminders: [...snapshot.reminders],
    creditTransactions: [...snapshot.creditTransactions],
  };

  if (url === '/api/sales' && method === 'POST' && body) {
    const rawItems = Array.isArray(body.items) ? (body.items as Array<Record<string, unknown>>) : [];
    let gross = 0;
    const mappedItems = rawItems.map((it, idx) => {
      const qty = Math.max(0.01, Number(it.quantity || 1));
      const price = Math.max(0, Number(it.unitPrice || 0));
      const disc = Math.max(0, Number(it.discountAmount || 0));
      const lineTotal = Math.max(0, Math.round((qty * price - disc) * 100) / 100);
      gross += lineTotal;
      return {
        id: generateClientId(`si_${idx}`),
        saleId: 'pending-sync',
        productId: typeof it.productId === 'string' ? it.productId : null,
        productName: String(it.productName || 'Item'),
        quantity: qty,
        returnedQuantity: 0,
        unit: String(it.unit || 'pcs'),
        unitPrice: price,
        costPriceSnapshot: 0,
        discountAmount: disc,
        lineTotal,
      };
    });
    const invDisc = Math.max(0, Number(body.discountAmount || 0));
    const tax = Math.max(0, Number(body.taxAmount || 0));
    const net = Math.max(0, Math.round((gross - invDisc + tax) * 100) / 100);
    const payMode = (body.paymentMode as 'Cash' | 'UPI' | 'Udhaar' | 'Mixed') || 'Cash';
    const paid = payMode === 'Udhaar' ? 0 : payMode === 'Mixed' ? Number(body.paidAmount || 0) : net;
    next.sales.unshift({
      id: generateClientId('offline_sale'),
      businessId: snapshot.business.id,
      invoiceNumber: `OFFLINE-${String(Date.now()).slice(-4)}`,
      customerId: typeof body.customerId === 'string' ? body.customerId : null,
      customerName: typeof body.customerName === 'string' ? body.customerName : 'Walk-in Customer',
      saleDate: String(body.saleDate || today),
      grossAmount: gross,
      discountAmount: invDisc,
      taxAmount: tax,
      netAmount: net,
      paidAmount: paid,
      paymentMode: payMode,
      status: 'completed',
      source: 'manual',
      notes: `${String(body.notes || '')} (Pending offline sync)`.trim(),
      createdAt: nowIso,
      items: mappedItems,
    });
  } else if (url === '/api/expenses' && method === 'POST' && body) {
    next.expenses.unshift({
      id: generateClientId('offline_exp'),
      businessId: snapshot.business.id,
      title: String(body.title || 'Expense'),
      category: String(body.category || 'Operating Expense'),
      expenseDate: String(body.expenseDate || today),
      amount: Math.max(0, Number(body.amount || 0)),
      paymentMode: (body.paymentMode as 'Cash' | 'UPI' | 'Bank') || 'Cash',
      notes: `${String(body.notes || '')} (Pending offline sync)`.trim(),
      source: 'manual',
      status: 'active',
      createdAt: nowIso,
    });
  } else if (url === '/api/customers' && method === 'POST' && body) {
    const id = typeof body.id === 'string' ? body.id : generateClientId('offline_cust');
    const existingIdx = next.customers.findIndex((c) => c.id === id);
    const updated = {
      id,
      businessId: snapshot.business.id,
      name: String(body.name || 'Customer'),
      phone: String(body.phone || ''),
      address: String(body.address || ''),
      notes: String(body.notes || ''),
      totalCredit: existingIdx >= 0 ? next.customers[existingIdx].totalCredit : 0,
      totalPaid: existingIdx >= 0 ? next.customers[existingIdx].totalPaid : 0,
      totalAdjustments: existingIdx >= 0 ? next.customers[existingIdx].totalAdjustments : 0,
      outstandingBalance: existingIdx >= 0 ? next.customers[existingIdx].outstandingBalance : 0,
      createdAt: existingIdx >= 0 ? next.customers[existingIdx].createdAt : nowIso,
      updatedAt: nowIso,
    };
    if (existingIdx >= 0) next.customers[existingIdx] = updated;
    else next.customers.unshift(updated);
  } else if (url === '/api/reminders' && method === 'POST' && body) {
    next.reminders.unshift({
      id: generateClientId('offline_rem'),
      businessId: snapshot.business.id,
      title: String(body.title || 'Reminder'),
      category: (body.category as 'Payment' | 'Supplier' | 'Stock' | 'General') || 'General',
      dueDate: String(body.dueDate || today),
      dueTime: typeof body.dueTime === 'string' ? body.dueTime : '09:00',
      isCompleted: false,
      source: 'manual',
      createdAt: nowIso,
    });
  } else if (url.startsWith('/api/reminders/') && url.endsWith('/toggle')) {
    const id = url.split('/')[3];
    next.reminders = next.reminders.map((r) => (r.id === id ? { ...r, isCompleted: !r.isCompleted } : r));
  } else if (url.startsWith('/api/reminders/') && method === 'PATCH' && body) {
    const id = url.split('/')[3];
    next.reminders = next.reminders.map((r) =>
      r.id === id
        ? {
            ...r,
            title: typeof body.title === 'string' ? body.title : r.title,
            category: (body.category as 'Payment' | 'Supplier' | 'Stock' | 'General') || r.category,
            dueDate: typeof body.dueDate === 'string' ? body.dueDate : r.dueDate,
            dueTime: typeof body.dueTime === 'string' ? body.dueTime : r.dueTime,
            isCompleted: typeof body.isCompleted === 'boolean' ? body.isCompleted : r.isCompleted,
          }
        : r
    );
  } else if (url.startsWith('/api/products/') && url.endsWith('/adjust') && body) {
    const id = url.split('/')[3];
    const delta = Number(body.delta || 0);
    next.products = next.products.map((p) =>
      p.id === id ? { ...p, availableStock: Math.max(0, p.availableStock + delta), updatedAt: nowIso } : p
    );
  } else if (url === '/api/products' && method === 'POST' && body) {
    const id = typeof body.id === 'string' ? body.id : generateClientId('offline_prod');
    const existingIdx = next.products.findIndex((p) => p.id === id);
    const additionalImages = Array.isArray(body.additionalImages)
      ? body.additionalImages.filter((x): x is string => typeof x === 'string')
      : existingIdx >= 0
        ? next.products[existingIdx].additionalImages || []
        : [];
    const resolvedImg = resolveProductPrimaryImage({
      imageUrl: typeof body.imageUrl === 'string' ? body.imageUrl : existingIdx >= 0 ? next.products[existingIdx].imageUrl : undefined,
      imageSource: (typeof body.imageSource === 'string'
        ? body.imageSource
        : existingIdx >= 0
          ? next.products[existingIdx].imageSource
          : undefined) as ProductImageSource | undefined,
      additionalImages,
    });
    const updated = {
      id,
      businessId: snapshot.business.id,
      name: String(body.name || 'Product'),
      brand: typeof body.brand === 'string' ? body.brand : existingIdx >= 0 ? next.products[existingIdx].brand : undefined,
      sku: typeof body.sku === 'string' ? body.sku : existingIdx >= 0 ? next.products[existingIdx].sku : undefined,
      barcode: typeof body.barcode === 'string' ? body.barcode : existingIdx >= 0 ? next.products[existingIdx].barcode : undefined,
      aliases: existingIdx >= 0 ? next.products[existingIdx].aliases : [],
      category: String(body.category || 'General Groceries'),
      unit: String(body.unit || 'pcs'),
      purchasePrice: Number(body.purchasePrice || 0),
      sellingPrice: Number(body.sellingPrice || 0),
      openingStock: existingIdx >= 0 ? next.products[existingIdx].openingStock : Number(body.availableStock || 0),
      availableStock: Number(body.availableStock || 0),
      minStockLevel: Number(body.minStockLevel || 5),
      isActive: true,
      description: typeof body.description === 'string' ? body.description : undefined,
      imageUrl: resolvedImg.url || undefined,
      imageSource: resolvedImg.source,
      additionalImages,
      showInStorefront: typeof body.showInStorefront === 'boolean' ? body.showInStorefront : true,
      updatedAt: nowIso,
    };
    if (existingIdx >= 0) next.products[existingIdx] = updated;
    else next.products.unshift(updated);
  } else if (url === '/api/credit' && method === 'POST' && body) {
    const amt = Math.max(0, Number(body.amount || 0));
    const custId = typeof body.customerId === 'string' ? body.customerId : '';
    const custName = String(body.customerName || 'Customer');
    next.creditTransactions.unshift({
      id: generateClientId('offline_cr'),
      businessId: snapshot.business.id,
      customerId: custId || generateClientId('offline_cust'),
      customerName: custName,
      entryType: 'credit_given',
      amount: amt,
      transactionDate: today,
      note: `${String(body.note || 'Udhaar entry')} (Pending offline sync)`,
      source: 'manual',
      createdAt: nowIso,
    });
    if (custId) {
      next.customers = next.customers.map((c) =>
        c.id === custId
          ? {
              ...c,
              totalCredit: c.totalCredit + amt,
              outstandingBalance: Math.max(0, c.outstandingBalance + amt),
            }
          : c
      );
      next.pendingUdhaarTotal = next.customers.reduce((acc, c) => acc + c.outstandingBalance, 0);
    }
  } else if (url === '/api/payments' && method === 'POST' && body) {
    const amt = Math.max(0, Number(body.amount || 0));
    const custId = typeof body.customerId === 'string' ? body.customerId : '';
    const custName = String(body.customerName || 'Customer');
    next.payments.unshift({
      id: generateClientId('offline_pay'),
      businessId: snapshot.business.id,
      customerId: custId || null,
      customerName: custName,
      paymentDirection: 'incoming',
      amount: amt,
      paymentMode: (body.paymentMode as 'Cash' | 'UPI' | 'Bank') || 'Cash',
      paymentDate: today,
      referenceNumber: '',
      note: `${String(body.note || 'Payment received')} (Pending offline sync)`,
      source: 'manual',
      createdAt: nowIso,
    });
    if (custId) {
      next.customers = next.customers.map((c) =>
        c.id === custId
          ? {
              ...c,
              totalPaid: c.totalPaid + amt,
              outstandingBalance: Math.max(0, c.outstandingBalance - amt),
            }
          : c
      );
      next.pendingUdhaarTotal = next.customers.reduce((acc, c) => acc + c.outstandingBalance, 0);
    }
  }

  return next;
}

export function getOfflineScopeKeyFromHeaders(
  snapshot: BusinessWorkspaceSnapshot,
  apiHeaders: Record<string, string>
): string {
  const mode = apiHeaders['X-Demo-Mode'] === 'true' || snapshot.mode === 'demo' ? 'demo' : 'supabase';
  return `${mode}:${snapshot.business.id}`;
}

export async function apiMutationWithOfflineQueue<
  T extends { snapshot?: BusinessWorkspaceSnapshot; error?: string },
>(opts: {
  snapshot: BusinessWorkspaceSnapshot;
  method: OfflineMutationItem['method'];
  url: string;
  body?: Record<string, unknown>;
  label: string;
  apiHeaders: Record<string, string>;
  onSnapshotUpdate: (snap: BusinessWorkspaceSnapshot) => void;
}): Promise<{ queuedOffline: boolean; response?: T }> {
  const scopeKey = getOfflineScopeKeyFromHeaders(opts.snapshot, opts.apiHeaders);
  const dispatchOutboxEvent = () => {
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('vv-outbox-changed'));
    }
  };

  const queueFallback = async () => {
    await enqueueOfflineMutation({
      scopeKey,
      method: opts.method,
      url: opts.url,
      body: opts.body,
      label: opts.label,
    });
    const optimistic = applyOptimisticOfflineMutation(opts.snapshot, opts.url, opts.method, opts.body);
    await saveCachedWorkspaceSnapshot(scopeKey, optimistic);
    opts.onSnapshotUpdate(optimistic);
    dispatchOutboxEvent();
  };

  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    await queueFallback();
    return { queuedOffline: true };
  }

  try {
    const headers: Record<string, string> = { ...opts.apiHeaders };
    if (opts.body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    const json = await apiFetchJson<T>(opts.url, {
      method: opts.method,
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
    if (json.snapshot) {
      opts.onSnapshotUpdate(json.snapshot);
      await saveCachedWorkspaceSnapshot(scopeKey, json.snapshot);
    }
    return { queuedOffline: false, response: json };
  } catch (err) {
    if (isOfflineOrNetworkError(err)) {
      await queueFallback();
      return { queuedOffline: true };
    }
    throw err;
  }
}

export async function flushOfflineOutbox(opts: {
  scopeKey: string;
  apiHeaders: Record<string, string>;
  onSnapshot?: (snap: BusinessWorkspaceSnapshot) => void;
}): Promise<{
  syncedCount: number;
  conflictCount: number;
  remainingItems: OfflineMutationItem[];
  latestSnapshot?: BusinessWorkspaceSnapshot;
}> {
  const items = await listOutboxItems(opts.scopeKey);
  let syncedCount = 0;
  let conflictCount = 0;
  let latestSnapshot: BusinessWorkspaceSnapshot | undefined;

  for (const item of items) {
    if (item.status === 'conflict') {
      conflictCount++;
      continue;
    }

    await updateOutboxItem({ ...item, status: 'syncing' });
    try {
      const headers: Record<string, string> = {
        ...opts.apiHeaders,
        'Idempotency-Key': item.idempotencyKey,
      };
      if (item.body !== undefined) {
        headers['Content-Type'] = 'application/json';
      }
      const res = await apiFetchJson<{ snapshot?: BusinessWorkspaceSnapshot }>(item.url, {
        method: item.method,
        headers,
        body: item.body !== undefined ? JSON.stringify(item.body) : undefined,
      });
      if (res.snapshot) {
        latestSnapshot = res.snapshot;
        opts.onSnapshot?.(res.snapshot);
        await saveCachedWorkspaceSnapshot(opts.scopeKey, res.snapshot);
      }
      await deleteOutboxItem(item.id);
      syncedCount++;
    } catch (err) {
      if (isOfflineOrNetworkError(err)) {
        await updateOutboxItem({ ...item, status: 'pending' });
        break;
      }
      if (err instanceof ApiRequestError && err.status >= 400 && err.status < 500) {
        conflictCount++;
        await updateOutboxItem({
          ...item,
          status: 'conflict',
          errorMessage: err.message,
        });
      } else {
        await updateOutboxItem({
          ...item,
          status: 'pending',
          errorMessage: err instanceof Error ? err.message : 'Temporary sync error',
        });
      }
    }
  }

  const remainingItems = await listOutboxItems(opts.scopeKey);
  return { syncedCount, conflictCount, remainingItems, latestSnapshot };
}

export async function retryOutboxItem(item: OfflineMutationItem): Promise<void> {
  await updateOutboxItem({ ...item, status: 'pending', errorMessage: undefined });
}

export async function discardOutboxItem(id: string): Promise<void> {
  await deleteOutboxItem(id);
}
