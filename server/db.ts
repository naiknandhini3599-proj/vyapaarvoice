import crypto from 'node:crypto';
import type { SupabaseClient, User } from '@supabase/supabase-js';
import type {
  AiConversationRecord,
  AiMessageRecord,
  AppModuleId,
  AppNotificationRecord,
  AuditLogRecord,
  AuthorizedBusinessSummary,
  BulkImportResult,
  BulkProductImportRow,
  BusinessCardRecord,
  BusinessProfile,
  BusinessReminderRecord,
  BusinessWorkspaceSnapshot,
  CreditTransactionRecord,
  CustomerRecord,
  ExpenseRecord,
  FeedbackRequestRecord,
  IssueReportRecord,
  LanguageCode,
  NotificationCategory,
  NotificationDeliveryStatus,
  NotificationPreferences,
  NotificationPriority,
  PaymentRecord,
  ProductRecord,
  PublicStorefrontPayload,
  PublicStorefrontUnavailablePayload,
  PushSubscriptionDevice,
  SaleItemRecord,
  SaleRecord,
  SalesReturnRecord,
  StockMovementRecord,
  StorefrontOrderItemRecord,
  StorefrontOrderRecord,
  StorefrontOrderStatus,
  StorefrontOrderStatusHistoryEntry,
  SupportTicketItem,
} from '../shared/types.ts';
import {
  buildDefaultNotificationPreferences,
  deriveDeviceLabel,
  normalizeNotificationPreferences,
} from '../shared/notifications.ts';
import {
  canTransitionOrderStatus,
  isTerminalOrderStatus,
} from '../shared/orders.ts';
import {
  normalizeStorefrontCardConfig,
  type StorefrontPayloadWithPreview,
} from '../shared/storefront.ts';
import {
  calculateLineTotal,
  detectAccountingIssues,
  roundCurrency,
  roundQty,
} from '../shared/finance.ts';
import { getSupabaseAdminClient } from './supabase.ts';
import { buildSnapshotFromRaw, type CreateSaleInput } from './demoStore.ts';
import { resolveProductPrimaryImage } from '../shared/productImageCatalog.ts';

function requireAdmin(): SupabaseClient {
  const admin = getSupabaseAdminClient();
  if (!admin) {
    throw new Error('Supabase server admin client is not configured (SUPABASE_SERVICE_ROLE_KEY missing).');
  }
  return admin;
}

function makeSlug(name: string, idSuffix: string): string {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 32);
  return `${base || 'vyapaar-store'}-${idSuffix.slice(0, 6)}`;
}

function num(v: unknown, fallback = 0): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

type PgErrorLike =
  | { code?: string; message?: string; details?: string; hint?: string; constraint?: string }
  | null
  | undefined;

function isPgUniqueViolation(err: PgErrorLike, constraintHint?: string): boolean {
  if (!err) return false;
  const msg = String(err.message || '');
  const isUnique = err.code === '23505' || /duplicate key value violates unique constraint/i.test(msg);
  if (!isUnique) return false;
  if (!constraintHint) return true;
  return msg.toLowerCase().includes(constraintHint.toLowerCase());
}

export function extractPgCheckConstraintName(err: PgErrorLike): string | null {
  if (!err) return null;
  if (typeof err.constraint === 'string' && err.constraint.trim()) {
    return err.constraint.trim();
  }
  const combined = `${String(err.message || '')} ${String(err.details || '')}`;
  const match = /violates check constraint\s+"([^"]+)"/i.exec(combined);
  if (match?.[1]) return match[1].trim();
  return null;
}

export function isPgStatusCheckViolation(err: PgErrorLike): boolean {
  if (!err) return false;
  const constraintName = extractPgCheckConstraintName(err);
  if (constraintName) {
    return (
      constraintName === 'storefront_orders_status_check' ||
      constraintName === 'storefront_order_status_check' ||
      constraintName === 'order_status_history_status_check'
    );
  }
  const combined = `${String(err.message || '')} ${String(err.details || '')}`;
  return /\bstorefront_orders?_status_check\b|\border_status_history_status_check\b/i.test(combined);
}

export function mapPgCheckConstraintError(
  err: PgErrorLike,
  context?: { status?: string }
): Error | null {
  if (!err) return null;
  const constraintName = extractPgCheckConstraintName(err);
  const msg = String(err.message || '');
  const isCheck = err.code === '23514' || /violates check constraint/i.test(msg) || Boolean(constraintName);
  if (!isCheck) return null;

  if (isPgStatusCheckViolation(err)) {
    const statusLabel = context?.status ? `"${context.status}"` : 'the requested value';
    return new Error(
      `Database constraint ${constraintName || 'storefront_orders_status_check'} rejected status ${statusLabel}. Apply supabase/migrations/006_fix_order_status_and_invoice_sequence.sql in Supabase SQL Editor.`
    );
  }

  switch (constraintName) {
    case 'storefront_orders_payment_status_check':
      return new Error(
        'Order payment status failed database validation (storefront_orders_payment_status_check). Allowed values are unpaid, pending, paid, or refunded.'
      );
    case 'storefront_orders_fulfillment_type_check':
      return new Error(
        'Invalid fulfillment type (storefront_orders_fulfillment_type_check). Allowed values are pickup or delivery.'
      );
    case 'storefront_orders_payment_method_check':
      return new Error('Invalid storefront payment method (storefront_orders_payment_method_check).');
    case 'products_available_stock_check':
      return new Error(
        'Insufficient stock: product available stock cannot become negative (products_available_stock_check).'
      );
    case 'customers_total_credit_check':
    case 'customers_total_paid_check':
    case 'customers_total_adjustments_check':
      return new Error(
        `Customer balance validation failed (${constraintName}). Balance totals cannot be negative.`
      );
    case 'sales_payment_mode_check':
      return new Error(
        'Invalid payment mode (sales_payment_mode_check). Allowed values are Cash, UPI, Udhaar, or Mixed.'
      );
    case 'sales_net_amount_check':
    case 'sales_gross_amount_check':
    case 'sales_paid_amount_check':
    case 'sales_discount_amount_check':
    case 'sales_tax_amount_check':
      return new Error(`Sale amount validation failed (${constraintName}). Amounts cannot be negative.`);
    case 'payments_amount_check':
    case 'credit_transactions_amount_check':
      return new Error(`Transaction amount must be positive (${constraintName}).`);
    default:
      return new Error(
        constraintName
          ? `Database validation failed on constraint "${constraintName}": ${msg || 'Invalid value.'}`
          : msg || 'Database check constraint validation failed.'
      );
  }
}

function isPgAuthorizationError(err: PgErrorLike): boolean {
  if (!err) return false;
  const msg = String(err.message || '');
  return err.code === '42501' || /forbidden|authentication required|not authorized|caller identity mismatch/i.test(msg);
}

export function isPgMissingFunctionError(err: PgErrorLike): boolean {
  if (!err) return false;
  const code = String(err.code || '').toUpperCase();
  if (code === '42P01' || code === '42703' || code === 'PGRST204' || code === 'PGRST205') {
    return false;
  }
  if (code === '42883' || code === 'PGRST202') {
    return true;
  }
  const msg = String(err.message || '');
  return /could not find the function|\bfunction\b[^.\n]*\bdoes not exist\b/i.test(msg);
}

export async function allocatePgInvoiceNumber(
  admin: SupabaseClient,
  bizId: string,
  userId: string,
  prefix: 'VV' | 'VV-ORD',
  attemptOffset = 0
): Promise<string> {
  const year = new Date().getFullYear();
  if (attemptOffset === 0) {
    const { data: rpcInvoice, error: rpcErr } = await admin.rpc('allocate_business_invoice_number', {
      p_business_id: bizId,
      p_prefix: prefix,
      p_year: year,
      p_actor_user_id: userId,
    });
    if (!rpcErr && typeof rpcInvoice === 'string' && rpcInvoice.trim()) {
      return rpcInvoice.trim();
    }
    if (rpcErr) {
      if (isPgAuthorizationError(rpcErr)) {
        throw new ForbiddenBusinessError(rpcErr.message || 'Not authorized to allocate invoice numbers for this business.');
      }
      if (!isPgMissingFunctionError(rpcErr)) {
        throw new Error(rpcErr.message || 'Unable to allocate unique invoice number.');
      }
    }
  }

  const { count } = await admin
    .from('sales')
    .select('id', { count: 'exact', head: true })
    .eq('business_id', bizId);
  const seq = (count || 0) + 1 + attemptOffset;
  const entropy = crypto.randomBytes(3).toString('hex').toUpperCase();
  return `${prefix}-${year}-${String(seq).padStart(4, '0')}-${entropy}`;
}

export class ForbiddenBusinessError extends Error {
  statusCode = 403;
  code = 'FORBIDDEN_BUSINESS_ACCESS';
  constructor(message = 'You do not have permission to access this business account.') {
    super(message);
    this.name = 'ForbiddenBusinessError';
  }
}

export class BusinessOnboardingRequiredError extends Error {
  code = 'BUSINESS_SETUP_REQUIRED';
  suggestedProfile: {
    ownerName: string;
    mobileNumber: string;
    preferredLanguage: LanguageCode;
    email: string;
  };
  constructor(suggestedProfile: {
    ownerName: string;
    mobileNumber: string;
    preferredLanguage: LanguageCode;
    email: string;
  }) {
    super('Complete your business profile to activate your workspace.');
    this.name = 'BusinessOnboardingRequiredError';
    this.suggestedProfile = suggestedProfile;
  }
}

async function ensureProfileRow(user: User) {
  const admin = requireAdmin();
  const meta = (user.user_metadata || {}) as Record<string, unknown>;
  const fullName = String(meta.full_name || meta.name || user.email?.split('@')[0] || 'Shop Owner').trim();
  const mobile = String(meta.mobile_number || '').trim();
  const prefLang = ([
    'en',
    'hi',
    'mr',
    'gu',
    'kn',
    'te',
    'ta',
    'hinglish',
  ].includes(String(meta.preferred_language))
    ? String(meta.preferred_language)
    : 'en') as LanguageCode;

  const { error: profErr } = await admin.from('profiles').upsert(
    {
      id: user.id,
      full_name: fullName,
      email: user.email || '',
      mobile_number: mobile,
      preferred_language: prefLang,
    },
    { onConflict: 'id', ignoreDuplicates: true }
  );
  if (profErr) {
    throw new Error(`Database error checking profile: ${profErr.message}`);
  }
  return { fullName, mobile, prefLang, meta };
}

async function createBusinessForUser(
  user: User,
  params: {
    ownerName: string;
    mobileNumber: string;
    businessName: string;
    businessType: string;
    businessLocation: string;
    preferredLanguage: LanguageCode;
  }
): Promise<string> {
  const admin = requireAdmin();
  const slug = makeSlug(params.businessName, user.id);

  const { data: createdBiz, error: createErr } = await admin
    .from('businesses')
    .insert({
      owner_id: user.id,
      name: params.businessName.trim(),
      owner_name: params.ownerName.trim(),
      business_type: params.businessType.trim() || 'Kirana & General Store',
      location: params.businessLocation.trim(),
      address: '',
      phone: params.mobileNumber.trim(),
      logo_url: '',
      currency: 'INR',
      preferred_language: params.preferredLanguage,
      slug,
    })
    .select('id')
    .single();

  if (createErr || !createdBiz) {
    throw new Error(`Unable to initialize business profile: ${createErr?.message || 'Unknown error'}`);
  }

  const businessId = createdBiz.id as string;
  const { error: memErr } = await admin
    .from('business_members')
    .upsert({ business_id: businessId, user_id: user.id, role: 'owner' }, { onConflict: 'business_id,user_id' });

  if (memErr) {
    await admin.from('businesses').delete().eq('id', businessId);
    throw new Error(`Unable to link user membership: ${memErr.message}`);
  }

  await admin.from('business_cards').upsert(
    {
      business_id: businessId,
      template_id: 'golden-3d',
      primary_color: '#EA580C',
      accent_color: '#F59E0B',
      tagline: `Welcome to ${params.businessName.trim()}`,
      description: '',
      opening_hours: '9:00 AM - 9:00 PM',
      address: params.businessLocation.trim(),
      contact_number: params.mobileNumber.trim(),
      is_published: false,
      public_slug: slug,
    },
    { onConflict: 'business_id' }
  );

  return businessId;
}

export async function dbCompleteBusinessSetup(
  user: User,
  input: {
    ownerName: string;
    mobileNumber: string;
    businessName: string;
    businessType?: string;
    businessLocation: string;
    preferredLanguage?: LanguageCode;
  }
): Promise<BusinessWorkspaceSnapshot> {
  const admin = requireAdmin();
  const { prefLang } = await ensureProfileRow(user);
  const lang =
    input.preferredLanguage &&
    ['en', 'hi', 'mr', 'gu', 'kn', 'te', 'ta', 'hinglish'].includes(input.preferredLanguage)
      ? input.preferredLanguage
      : prefLang;

  await admin
    .from('profiles')
    .update({
      full_name: input.ownerName.trim(),
      mobile_number: input.mobileNumber.trim(),
      preferred_language: lang,
    })
    .eq('id', user.id);

  const { data: existingMem } = await admin
    .from('business_members')
    .select('business_id')
    .eq('user_id', user.id)
    .limit(1)
    .maybeSingle();

  let businessId = existingMem?.business_id as string | undefined;

  if (!businessId) {
    const { data: ownedBiz } = await admin
      .from('businesses')
      .select('id')
      .eq('owner_id', user.id)
      .limit(1)
      .maybeSingle();
    if (ownedBiz?.id) {
      businessId = ownedBiz.id as string;
      await admin
        .from('business_members')
        .upsert({ business_id: businessId, user_id: user.id, role: 'owner' }, { onConflict: 'business_id,user_id' });
    } else {
      businessId = await createBusinessForUser(user, {
        ownerName: input.ownerName,
        mobileNumber: input.mobileNumber,
        businessName: input.businessName,
        businessType: input.businessType || 'Kirana & General Store',
        businessLocation: input.businessLocation,
        preferredLanguage: lang,
      });
    }
  }

  return fetchWorkspaceSnapshot(user, businessId);
}

export async function ensureUserBusiness(
  user: User,
  requestedBusinessId?: string
): Promise<{ business: BusinessProfile; authorizedBusinesses: AuthorizedBusinessSummary[] }> {
  const admin = requireAdmin();
  const { fullName, mobile, prefLang, meta } = await ensureProfileRow(user);

  const { data: memberships, error: memErr } = await admin
    .from('business_members')
    .select('business_id, role')
    .eq('user_id', user.id);

  if (memErr) {
    throw new Error(`Database error checking business membership: ${memErr.message}`);
  }

  let memList = memberships || [];

  if (memList.length === 0) {
    const { data: ownedList } = await admin
      .from('businesses')
      .select('id')
      .eq('owner_id', user.id);

    if (ownedList && ownedList.length > 0) {
      for (const b of ownedList) {
        await admin
          .from('business_members')
          .upsert({ business_id: b.id, user_id: user.id, role: 'owner' }, { onConflict: 'business_id,user_id' });
      }
      memList = ownedList.map((b) => ({ business_id: b.id, role: 'owner' }));
    } else {
      const metaBizName = String(meta.business_name || '').trim();
      if (!metaBizName) {
        throw new BusinessOnboardingRequiredError({
          ownerName: fullName,
          mobileNumber: mobile,
          preferredLanguage: prefLang,
          email: user.email || '',
        });
      }
      const createdId = await createBusinessForUser(user, {
        ownerName: fullName,
        mobileNumber: mobile,
        businessName: metaBizName,
        businessType: String(meta.business_type || 'Kirana & General Store').trim(),
        businessLocation: String(meta.business_location || '').trim(),
        preferredLanguage: prefLang,
      });
      memList = [{ business_id: createdId, role: 'owner' }];
    }
  }

  const authorizedIds = memList.map((m) => m.business_id as string);
  if (requestedBusinessId && !authorizedIds.includes(requestedBusinessId)) {
    throw new ForbiddenBusinessError('Access denied: you are not a member of the requested business.');
  }

  const targetBusinessId = requestedBusinessId || authorizedIds[0];

  const { data: allBizRows, error: allBizErr } = await admin
    .from('businesses')
    .select('*')
    .in('id', authorizedIds);

  if (allBizErr || !allBizRows || allBizRows.length === 0) {
    throw new Error(`Unable to load business profile: ${allBizErr?.message || 'Not found'}`);
  }

  const roleMap = new Map(memList.map((m) => [m.business_id as string, String(m.role || 'owner')]));
  const authorizedBusinesses: AuthorizedBusinessSummary[] = allBizRows.map((b) => ({
    id: b.id,
    name: b.name,
    businessType: b.business_type || 'Kirana & General Store',
    role: roleMap.get(b.id) || 'owner',
  }));

  const bizRow = allBizRows.find((b) => b.id === targetBusinessId) || allBizRows[0];

  return {
    business: {
      id: bizRow.id,
      ownerId: bizRow.owner_id,
      name: bizRow.name,
      ownerName: bizRow.owner_name || fullName,
      businessType: bizRow.business_type || 'Kirana & General Store',
      location: bizRow.location || '',
      address: bizRow.address || '',
      phone: bizRow.phone || '',
      whatsappNumber: typeof bizRow.whatsapp_number === 'string' ? bizRow.whatsapp_number : '',
      preferredLanguage: (bizRow.preferred_language || prefLang) as LanguageCode,
      currency: bizRow.currency || 'INR',
      gstRegistered: Boolean(bizRow.gst_registered),
      gstin: bizRow.gstin || '',
      logoUrl: bizRow.logo_url || '',
      slug: bizRow.slug || makeSlug(bizRow.name, bizRow.id),
    },
    authorizedBusinesses,
  };
}

export async function fetchWorkspaceSnapshot(
  user: User,
  requestedBusinessId?: string
): Promise<BusinessWorkspaceSnapshot> {
  const admin = requireAdmin();
  const { business, authorizedBusinesses } = await ensureUserBusiness(user, requestedBusinessId);
  const bizId = business.id;

  const [
    customersRes,
    productsRes,
    salesRes,
    saleItemsRes,
    expensesRes,
    creditRes,
    paymentsRes,
    returnsRes,
    movementsRes,
    remindersRes,
    cardRes,
    feedbackRes,
    issuesRes,
    auditRes,
  ] = await Promise.all([
    admin.from('customers').select('*').eq('business_id', bizId).order('updated_at', { ascending: false }),
    admin.from('products').select('*').eq('business_id', bizId).order('updated_at', { ascending: false }),
    admin.from('sales').select('*').eq('business_id', bizId).order('created_at', { ascending: false }).limit(250),
    admin.from('sale_items').select('*').eq('business_id', bizId).order('created_at', { ascending: false }).limit(1000),
    admin.from('expenses').select('*').eq('business_id', bizId).order('created_at', { ascending: false }).limit(250),
    admin.from('credit_transactions').select('*').eq('business_id', bizId).order('created_at', { ascending: false }).limit(250),
    admin.from('payments').select('*').eq('business_id', bizId).order('created_at', { ascending: false }).limit(250),
    admin.from('sales_returns').select('*').eq('business_id', bizId).order('created_at', { ascending: false }).limit(200),
    admin.from('stock_movements').select('*').eq('business_id', bizId).order('created_at', { ascending: false }).limit(250),
    admin.from('business_reminders').select('*').eq('business_id', bizId).order('due_date', { ascending: true }),
    admin.from('business_cards').select('*').eq('business_id', bizId).maybeSingle(),
    admin.from('feedback_requests').select('*').eq('user_id', user.id).order('created_at', { ascending: false }),
    admin.from('issue_reports').select('*').eq('user_id', user.id).order('created_at', { ascending: false }),
    admin.from('audit_logs').select('*').eq('business_id', bizId).order('created_at', { ascending: false }).limit(120),
  ]);

  const queryResults = [
    customersRes,
    productsRes,
    salesRes,
    saleItemsRes,
    expensesRes,
    creditRes,
    paymentsRes,
    returnsRes,
    movementsRes,
    remindersRes,
    cardRes,
    feedbackRes,
    issuesRes,
    auditRes,
  ];
  const failedQuery = queryResults.find((r) => r.error);
  if (failedQuery?.error) {
    throw new Error(`Database query failed: ${failedQuery.error.message}`);
  }

  const customers: CustomerRecord[] = (customersRes.data || []).map((c) => ({
    id: c.id,
    businessId: c.business_id,
    name: c.name,
    phone: c.phone || '',
    address: c.address || '',
    notes: c.notes || '',
    totalCredit: num(c.total_credit),
    totalPaid: num(c.total_paid),
    totalAdjustments: num(c.total_adjustments),
    outstandingBalance: num(c.outstanding_balance),
    createdAt: c.created_at,
    updatedAt: c.updated_at,
  }));

  const customerNameMap = new Map(customers.map((c) => [c.id, c.name]));

  const products: ProductRecord[] = (productsRes.data || []).map((p) => {
    const rawAdditional = Array.isArray(p.additional_images)
      ? p.additional_images.filter((x: unknown): x is string => typeof x === 'string')
      : [];
    const resolvedImg = resolveProductPrimaryImage({
      imageUrl: typeof p.image_url === 'string' ? p.image_url : '',
      imageSource: (typeof p.image_source === 'string' ? p.image_source : undefined) as ProductRecord['imageSource'],
      additionalImages: rawAdditional,
    });
    return {
      id: p.id,
      businessId: p.business_id,
      name: p.name,
      brand: typeof p.brand === 'string' ? p.brand : '',
      sku: typeof p.sku === 'string' ? p.sku : '',
      barcode: typeof p.barcode === 'string' ? p.barcode : '',
      aliases: Array.isArray(p.aliases) ? p.aliases : [],
      category: p.category || 'General Groceries',
      unit: p.unit || 'pcs',
      purchasePrice: num(p.purchase_price),
      sellingPrice: num(p.selling_price),
      originalPrice: p.original_price !== null && p.original_price !== undefined ? num(p.original_price) : undefined,
      openingStock: num(p.opening_stock),
      availableStock: num(p.available_stock),
      minStockLevel: num(p.min_stock_level),
      isActive: p.is_active !== false,
      description: typeof p.description === 'string' ? p.description : '',
      imageUrl: resolvedImg.url,
      imageSource: resolvedImg.source,
      additionalImages: rawAdditional,
      showInStorefront: p.show_in_storefront !== false,
      availableForOrdering: p.available_for_ordering !== false,
      updatedAt: p.updated_at,
    };
  });

  const productNameMap = new Map(products.map((p) => [p.id, p.name]));

  const itemsBySale = new Map<string, SaleItemRecord[]>();
  for (const si of saleItemsRes.data || []) {
    const arr = itemsBySale.get(si.sale_id) || [];
    arr.push({
      id: si.id,
      saleId: si.sale_id,
      productId: si.product_id,
      productName: si.product_name,
      quantity: num(si.quantity),
      returnedQuantity: num(si.returned_quantity),
      unit: si.unit || 'pcs',
      unitPrice: num(si.unit_price),
      costPriceSnapshot: num(si.cost_price_snapshot),
      discountAmount: num(si.discount_amount),
      lineTotal: num(si.line_total),
    });
    itemsBySale.set(si.sale_id, arr);
  }

  const sales: SaleRecord[] = (salesRes.data || []).map((s) => ({
    id: s.id,
    businessId: s.business_id,
    customerId: s.customer_id,
    customerName: s.customer_id ? customerNameMap.get(s.customer_id) || 'Customer' : 'Walk-in Customer',
    invoiceNumber: s.invoice_number,
    saleDate: s.sale_date,
    grossAmount: num(s.gross_amount),
    discountAmount: num(s.discount_amount),
    taxAmount: num(s.tax_amount),
    netAmount: num(s.net_amount),
    paidAmount: num(s.paid_amount),
    paymentMode: s.payment_mode,
    status: s.status,
    source: s.source,
    voiceTranscript: s.voice_transcript || undefined,
    notes: s.notes || '',
    items: itemsBySale.get(s.id) || [],
    createdAt: s.created_at,
  }));

  const saleInvoiceMap = new Map(sales.map((s) => [s.id, s.invoiceNumber]));

  const expenses: ExpenseRecord[] = (expensesRes.data || []).map((e) => ({
    id: e.id,
    businessId: e.business_id,
    title: e.title,
    category: e.category || 'Operating Expense',
    expenseDate: e.expense_date,
    amount: num(e.amount),
    paymentMode: e.payment_mode,
    notes: e.notes || '',
    source: e.source,
    voiceTranscript: e.voice_transcript || undefined,
    status: e.status,
    createdAt: e.created_at,
  }));

  const creditTransactions: CreditTransactionRecord[] = (creditRes.data || []).map((ct) => ({
    id: ct.id,
    businessId: ct.business_id,
    customerId: ct.customer_id,
    customerName: customerNameMap.get(ct.customer_id) || 'Customer',
    saleId: ct.sale_id,
    entryType: ct.entry_type,
    amount: num(ct.amount),
    transactionDate: ct.transaction_date,
    note: ct.note || '',
    source: ct.source,
    createdAt: ct.created_at,
  }));

  const payments: PaymentRecord[] = (paymentsRes.data || []).map((p) => ({
    id: p.id,
    businessId: p.business_id,
    customerId: p.customer_id,
    customerName: p.customer_id ? customerNameMap.get(p.customer_id) : undefined,
    saleId: p.sale_id,
    invoiceNumber: p.sale_id ? saleInvoiceMap.get(p.sale_id) : undefined,
    paymentDirection: p.payment_direction,
    amount: num(p.amount),
    paymentMode: p.payment_mode,
    paymentDate: p.payment_date,
    referenceNumber: p.reference_number || '',
    note: p.note || '',
    source: p.source,
    createdAt: p.created_at,
  }));

  const salesReturns: SalesReturnRecord[] = (returnsRes.data || []).map((r) => ({
    id: r.id,
    businessId: r.business_id,
    saleId: r.sale_id,
    invoiceNumber: saleInvoiceMap.get(r.sale_id),
    saleItemId: r.sale_item_id,
    productId: r.product_id,
    productName: r.product_id ? productNameMap.get(r.product_id) : undefined,
    customerId: r.customer_id,
    returnedQuantity: num(r.returned_quantity),
    returnAmount: num(r.return_amount),
    refundMode: r.refund_mode,
    reason: r.reason || '',
    returnDate: r.return_date,
    createdAt: r.created_at,
  }));

  const stockMovements: StockMovementRecord[] = (movementsRes.data || []).map((m) => ({
    id: m.id,
    businessId: m.business_id,
    productId: m.product_id,
    productName: productNameMap.get(m.product_id) || 'Item',
    movementType: m.movement_type,
    quantityDelta: num(m.quantity_delta),
    balanceAfter: num(m.balance_after),
    referenceType: m.reference_type || undefined,
    referenceId: m.reference_id || undefined,
    note: m.note || '',
    createdAt: m.created_at,
  }));

  const reminders: BusinessReminderRecord[] = (remindersRes.data || []).map((r) => ({
    id: r.id,
    businessId: r.business_id,
    title: r.title,
    category: r.category,
    dueDate: r.due_date,
    dueTime: r.due_time || undefined,
    customerId: r.customer_id,
    isCompleted: Boolean(r.is_completed),
    source: r.source,
    createdAt: r.created_at,
  }));

  const cardRow = cardRes.data;
  const businessCard: BusinessCardRecord = cardRow
    ? {
        id: cardRow.id,
        businessId: cardRow.business_id,
        templateId: (cardRow.template_id || 'golden-3d') as BusinessCardRecord['templateId'],
        primaryColor: cardRow.primary_color || '#EA580C',
        accentColor: cardRow.accent_color || '#F59E0B',
        tagline: cardRow.tagline || '',
        description: cardRow.description || '',
        openingHours: cardRow.opening_hours || '9:00 AM - 9:00 PM',
        address: cardRow.address || business.address || business.location,
        contactNumber: cardRow.contact_number || business.phone,
        whatsappNumber: cardRow.whatsapp_number || business.whatsappNumber || '',
        shopkeeperName: cardRow.shopkeeper_name || business.ownerName || '',
        logoUrl: cardRow.logo_url || business.logoUrl || '',
        coverImageUrl: typeof cardRow.cover_image_url === 'string' ? cardRow.cover_image_url : '',
        websiteUrl: cardRow.website_url || '',
        instagramUrl: typeof cardRow.instagram_url === 'string' ? cardRow.instagram_url : '',
        facebookUrl: typeof cardRow.facebook_url === 'string' ? cardRow.facebook_url : '',
        categories: Array.isArray(cardRow.categories) ? cardRow.categories : [],
        isPublished: Boolean(cardRow.is_published),
        isTemporarilyUnavailable: Boolean(cardRow.is_temporarily_unavailable),
        deliveryFee: num(cardRow.delivery_fee, 0),
        publicSlug: cardRow.public_slug || business.slug,
        allowPickup: cardRow.allow_pickup !== false,
        allowDelivery: cardRow.allow_delivery !== false,
      }
    : {
        businessId: bizId,
        templateId: 'golden-3d',
        primaryColor: '#EA580C',
        accentColor: '#F59E0B',
        tagline: '',
        description: '',
        openingHours: '9:00 AM - 9:00 PM',
        address: business.address || business.location,
        contactNumber: business.phone,
        whatsappNumber: business.whatsappNumber || '',
        shopkeeperName: business.ownerName || '',
        logoUrl: business.logoUrl || '',
        coverImageUrl: '',
        websiteUrl: '',
        instagramUrl: '',
        facebookUrl: '',
        categories: [],
        isPublished: false,
        isTemporarilyUnavailable: false,
        deliveryFee: 0,
        publicSlug: business.slug,
        allowPickup: true,
        allowDelivery: true,
      };

  const feedbackRequests: FeedbackRequestRecord[] = (feedbackRes.data || []).map((f) => ({
    id: f.id,
    businessId: f.business_id,
    userId: f.user_id,
    referenceCode: f.reference_code || `VV-FB-${String(f.id).slice(0, 6).toUpperCase()}`,
    category: f.category || 'Feature',
    priority: (f.priority || 'medium') as FeedbackRequestRecord['priority'],
    title: f.title,
    description: f.description,
    status: f.status,
    adminResponse: f.admin_response,
    internalNote: f.internal_note || null,
    businessName: f.business_name || business.name,
    userEmail: f.user_email || user.email || '',
    createdAt: f.created_at,
  }));

  const issueReports: IssueReportRecord[] = (issuesRes.data || []).map((i) => ({
    id: i.id,
    businessId: i.business_id,
    userId: i.user_id,
    referenceCode: i.reference_code || `VV-ISS-${String(i.id).slice(0, 6).toUpperCase()}`,
    title: i.title,
    severity: i.severity,
    description: i.description,
    status: i.status,
    adminResponse: i.admin_response,
    internalNote: i.internal_note || null,
    businessName: i.business_name || business.name,
    userEmail: i.user_email || user.email || '',
    createdAt: i.created_at,
  }));

  const auditLogs: AuditLogRecord[] = (auditRes.data || []).map((a) => ({
    id: a.id,
    businessId: a.business_id,
    entityType: a.entity_type,
    entityId: a.entity_id,
    action: a.action,
    beforeData: a.before_data,
    afterData: a.after_data,
    createdAt: a.created_at,
  }));

  // Fetch optional extended tables gracefully (orders + AI conversations) so pre-migration schemas still load
  const [ordersRes, orderItemsRes, convRes, msgRes] = await Promise.all([
    admin.from('storefront_orders').select('*').eq('business_id', bizId).order('created_at', { ascending: false }).limit(150),
    admin.from('storefront_order_items').select('*').eq('business_id', bizId).order('created_at', { ascending: true }).limit(600),
    admin.from('ai_conversations').select('*').eq('business_id', bizId).eq('user_id', user.id).order('updated_at', { ascending: false }).limit(40),
    admin.from('ai_messages').select('*').eq('business_id', bizId).order('created_at', { ascending: true }).limit(800),
  ]);

  const orderItemsMap = new Map<string, StorefrontOrderItemRecord[]>();
  if (!orderItemsRes.error && Array.isArray(orderItemsRes.data)) {
    for (const oi of orderItemsRes.data) {
      const list = orderItemsMap.get(oi.order_id) || [];
      list.push({
        id: oi.id,
        orderId: oi.order_id,
        productId: oi.product_id,
        productName: oi.product_name,
        imageUrl: typeof oi.image_url === 'string' ? oi.image_url : '',
        quantity: num(oi.quantity),
        unit: oi.unit || 'pcs',
        unitPrice: num(oi.unit_price),
        lineTotal: num(oi.line_total),
      });
      orderItemsMap.set(oi.order_id, list);
    }
  }

  const orders: StorefrontOrderRecord[] = !ordersRes.error && Array.isArray(ordersRes.data)
    ? ordersRes.data.map((o) => ({
        id: o.id,
        businessId: o.business_id,
        orderCode: o.order_code,
        customerName: o.customer_name,
        customerPhone: o.customer_phone,
        customerEmail: o.customer_email || '',
        customerAddress: o.customer_address || '',
        landmark: o.landmark || '',
        fulfillmentType: o.fulfillment_type,
        paymentMethod: o.payment_method,
        paymentStatus: (o.payment_status || 'unpaid') as StorefrontOrderRecord['paymentStatus'],
        notes: o.notes || '',
        status: (String(o.status || '').trim().toLowerCase() === 'confirmed'
          ? 'accepted'
          : o.status) as StorefrontOrderStatus,
        subtotalAmount: o.subtotal_amount !== undefined && o.subtotal_amount !== null ? num(o.subtotal_amount) : num(o.total_amount),
        deliveryFee: num(o.delivery_fee, 0),
        totalAmount: num(o.total_amount),
        saleId: o.sale_id || o.sales_id || null,
        trackingToken: o.tracking_token || '',
        deliveredAt: o.delivered_at || null,
        deliveredBy: o.delivered_by || null,
        deliveredByName: o.delivered_by_name || null,
        statusHistory: Array.isArray(o.status_history) ? o.status_history : [],
        items: orderItemsMap.get(o.id) || [],
        createdAt: o.created_at,
        updatedAt: o.updated_at,
      }))
    : [];

  const msgMap = new Map<string, AiMessageRecord[]>();
  if (!msgRes.error && Array.isArray(msgRes.data)) {
    for (const m of msgRes.data) {
      const list = msgMap.get(m.conversation_id) || [];
      list.push({
        id: m.id,
        conversationId: m.conversation_id,
        role: m.role,
        content: m.content,
        detectedLanguage: (m.detected_language || undefined) as LanguageCode | undefined,
        languageMode: (m.language_mode || 'auto') as 'auto' | 'manual',
        createdAt: m.created_at,
      });
      msgMap.set(m.conversation_id, list);
    }
  }

  const conversations: AiConversationRecord[] = !convRes.error && Array.isArray(convRes.data)
    ? convRes.data.map((c) => ({
        id: c.id,
        businessId: c.business_id,
        title: c.title || 'Co-Pilot Chat',
        messages: msgMap.get(c.id) || [],
        createdAt: c.created_at,
        updatedAt: c.updated_at,
      }))
    : [];

  const snap = buildSnapshotFromRaw('supabase', {
    business,
    customers,
    products,
    sales,
    expenses,
    creditTransactions,
    payments,
    salesReturns,
    stockMovements,
    reminders,
    businessCard,
    orders,
    conversations,
    feedbackRequests,
    issueReports,
    auditLogs,
  });
  return {
    ...snap,
    authorizedBusinesses,
  };
}

async function logAuditWithAdmin(
  admin: SupabaseClient,
  bizId: string,
  userId: string,
  entityType: string,
  entityId: string | null,
  action: string,
  beforeData?: unknown,
  afterData?: unknown
) {
  await admin.from('audit_logs').insert({
    business_id: bizId,
    actor_user_id: userId,
    entity_type: entityType,
    entity_id: entityId,
    action,
    before_data: beforeData ?? null,
    after_data: afterData ?? null,
  });
}

async function logAudit(
  bizId: string,
  userId: string,
  entityType: string,
  entityId: string | null,
  action: string,
  beforeData?: unknown,
  afterData?: unknown
) {
  return logAuditWithAdmin(requireAdmin(), bizId, userId, entityType, entityId, action, beforeData, afterData);
}

export async function dbUpdateBusiness(
  user: User,
  patch: Partial<BusinessProfile>,
  requestedBusinessId?: string
) {
  const admin = requireAdmin();
  const { business: biz } = await ensureUserBusiness(user, requestedBusinessId);
  const updates: Record<string, unknown> = {};
  if (patch.name?.trim()) updates.name = patch.name.trim();
  if (patch.ownerName !== undefined) updates.owner_name = patch.ownerName.trim();
  if (patch.businessType?.trim()) updates.business_type = patch.businessType.trim();
  if (patch.location !== undefined) updates.location = patch.location.trim();
  if (patch.address !== undefined) updates.address = patch.address.trim();
  if (patch.phone !== undefined) updates.phone = patch.phone.trim();
  if (patch.whatsappNumber !== undefined) updates.whatsapp_number = patch.whatsappNumber.trim();
  if (patch.preferredLanguage) updates.preferred_language = patch.preferredLanguage;
  if (typeof patch.gstRegistered === 'boolean') updates.gst_registered = patch.gstRegistered;
  if (patch.gstin !== undefined) updates.gstin = patch.gstin.trim();
  if (patch.logoUrl !== undefined) updates.logo_url = patch.logoUrl;

  if (Object.keys(updates).length > 0) {
    let { error } = await admin.from('businesses').update(updates).eq('id', biz.id);
    if (error && /column .* does not exist|schema cache/i.test(error.message)) {
      delete updates.whatsapp_number;
      ({ error } = await admin.from('businesses').update(updates).eq('id', biz.id));
    }
    if (error) throw new Error(error.message);
  }
  if (patch.preferredLanguage || patch.ownerName) {
    const profUpdates: Record<string, unknown> = {};
    if (patch.preferredLanguage) profUpdates.preferred_language = patch.preferredLanguage;
    if (patch.ownerName) profUpdates.full_name = patch.ownerName.trim();
    await admin.from('profiles').update(profUpdates).eq('id', user.id);
  }

  return fetchWorkspaceSnapshot(user, biz.id);
}

async function findOrCreateCustomerWithAdmin(
  admin: SupabaseClient,
  bizId: string,
  name: string,
  phone = ''
): Promise<string> {
  const clean = name.trim();
  if (!clean) {
    throw new Error('Customer name is required.');
  }
  const { data: existingList } = await admin
    .from('customers')
    .select('id, name, phone')
    .eq('business_id', bizId);

  const phoneDigits = phone.replace(/\D/g, '');
  const q = clean.toLowerCase();
  const match = (existingList || []).find((c) => {
    const cDigits = String(c.phone || '').replace(/\D/g, '');
    if (phoneDigits.length >= 6 && cDigits === phoneDigits) return true;
    return c.name.trim().toLowerCase() === q;
  });
  if (match) return match.id;

  const { data: created, error } = await admin
    .from('customers')
    .insert({ business_id: bizId, name: clean, phone: phone.trim() })
    .select('id')
    .single();
  if (error || !created) throw mapPgCheckConstraintError(error) || new Error(error?.message || 'Unable to create customer.');
  return created.id;
}

async function dbFindOrCreateCustomer(bizId: string, name: string, phone = ''): Promise<string> {
  return findOrCreateCustomerWithAdmin(requireAdmin(), bizId, name, phone);
}

export async function dbCreateSaleWithDeps(params: {
  admin: SupabaseClient;
  user: User;
  biz: BusinessProfile;
  input: CreateSaleInput;
  fetchSnapshot?: (user: User, businessId?: string) => Promise<BusinessWorkspaceSnapshot>;
}): Promise<BusinessWorkspaceSnapshot> {
  const { admin, user, biz, input } = params;
  const loadSnapshot = params.fetchSnapshot ?? fetchWorkspaceSnapshot;
  const saleDate = input.saleDate || new Date().toISOString().slice(0, 10);

  const { data: prodRows } = await admin.from('products').select('*').eq('business_id', biz.id);
  const products = prodRows || [];

  const preparedItems = input.items.map((it) => {
    const q = it.productName.trim().toLowerCase();
    const matched =
      (it.productId ? products.find((p) => p.id === it.productId) : undefined) ||
      products.find(
        (p) =>
          p.name.toLowerCase() === q ||
          p.name.toLowerCase().includes(q) ||
          (Array.isArray(p.aliases) && p.aliases.some((a: string) => a.toLowerCase() === q))
      );
    const qty = roundQty(Number(it.quantity));
    const unitPrice = roundCurrency(Number(it.unitPrice));
    const itemDiscount = roundCurrency(Number(it.discountAmount || 0));
    const lineTotal = calculateLineTotal({ quantity: qty, unitPrice, discountAmount: itemDiscount });
    return {
      matched,
      productId: matched?.id || null,
      productName: matched?.name || it.productName.trim(),
      quantity: qty,
      unit: matched?.unit || it.unit || 'pcs',
      unitPrice,
      costPriceSnapshot: num(matched?.purchase_price, 0),
      discountAmount: itemDiscount,
      lineTotal,
    };
  });

  const grossAmount = roundCurrency(preparedItems.reduce((s, x) => s + x.lineTotal, 0));
  const discountAmount = roundCurrency(Number(input.discountAmount || 0));
  const taxAmount = roundCurrency(Number(input.taxAmount || 0));
  const netAmount = roundCurrency(Math.max(0, grossAmount - discountAmount + taxAmount));
  const paidAmount =
    input.paymentMode === 'Udhaar'
      ? roundCurrency(Number(input.paidAmount || 0))
      : input.paymentMode === 'Mixed'
        ? roundCurrency(Math.min(netAmount, Number(input.paidAmount || 0)))
        : netAmount;

  const creditDueCheck = roundCurrency(Math.max(0, netAmount - paidAmount));
  if ((input.paymentMode === 'Udhaar' || creditDueCheck > 0) && !input.customerId && !input.customerName?.trim()) {
    throw new Error('Customer selection or customer name is required for Udhaar / credit sales.');
  }

  const cleanIdemKey = typeof input.idempotencyKey === 'string' ? input.idempotencyKey.trim() || null : null;

  // Prefer single-transaction PostgreSQL RPC (migration 007) for atomic sale, inventory, payment & credit writes
  const { data: rpcResult, error: rpcErr } = await admin.rpc('create_sale_atomic', {
    p_business_id: biz.id,
    p_actor_user_id: user.id,
    p_customer_id: input.customerId || null,
    p_customer_name: input.customerName?.trim() || null,
    p_sale_date: saleDate,
    p_gross_amount: grossAmount,
    p_discount_amount: discountAmount,
    p_tax_amount: taxAmount,
    p_net_amount: netAmount,
    p_paid_amount: paidAmount,
    p_payment_mode: input.paymentMode,
    p_source: input.source || 'manual',
    p_voice_transcript: input.voiceTranscript || null,
    p_notes: input.notes || '',
    p_idempotency_key: cleanIdemKey,
    p_items: preparedItems.map((it) => ({
      productId: it.productId,
      productName: it.productName,
      quantity: it.quantity,
      unit: it.unit,
      unitPrice: it.unitPrice,
      costPriceSnapshot: it.costPriceSnapshot,
      discountAmount: it.discountAmount,
      lineTotal: it.lineTotal,
    })),
  });

  if (!rpcErr && rpcResult && typeof rpcResult === 'object') {
    return loadSnapshot(user, biz.id);
  }
  if (rpcErr && !isPgMissingFunctionError(rpcErr)) {
    if (isPgAuthorizationError(rpcErr)) {
      throw new ForbiddenBusinessError(rpcErr.message || 'Forbidden: caller is not authorized for this business.');
    }
    const checkErr = mapPgCheckConstraintError(rpcErr);
    if (checkErr) throw checkErr;
    throw new Error(rpcErr.message || 'Failed to save sale.');
  }

  // Pre-migration-007 fallback with idempotency dedup and reverse-order compensating rollback
  if (cleanIdemKey) {
    const { data: existingSale } = await admin
      .from('sales')
      .select('id')
      .eq('business_id', biz.id)
      .eq('idempotency_key', cleanIdemKey)
      .maybeSingle();
    if (existingSale) {
      return loadSnapshot(user, biz.id);
    }
  }

  let customerId: string | null = input.customerId || null;
  if (!customerId && input.customerName?.trim()) {
    customerId = await findOrCreateCustomerWithAdmin(admin, biz.id, input.customerName.trim());
  }

  let invoiceNumber = '';
  let saleRow: ({ id: string } & Record<string, unknown>) | null = null;
  let saleErr: PgErrorLike = null;

  for (let attempt = 0; attempt < 6; attempt += 1) {
    invoiceNumber = await allocatePgInvoiceNumber(admin, biz.id, user.id, 'VV', attempt);
    const res = await admin
      .from('sales')
      .insert({
        business_id: biz.id,
        customer_id: customerId,
        invoice_number: invoiceNumber,
        sale_date: saleDate,
        gross_amount: grossAmount,
        discount_amount: discountAmount,
        tax_amount: taxAmount,
        net_amount: netAmount,
        paid_amount: paidAmount,
        payment_mode: input.paymentMode,
        status: 'completed',
        source: input.source || 'manual',
        voice_transcript: input.voiceTranscript || null,
        notes: input.notes || '',
        idempotency_key: cleanIdemKey,
        created_by: user.id,
      })
      .select('*')
      .single();

    if (!res.error && res.data) {
      saleRow = res.data as { id: string } & Record<string, unknown>;
      saleErr = null;
      break;
    }
    saleErr = res.error;
    if (cleanIdemKey && isPgUniqueViolation(res.error, 'idempotency_key')) {
      return loadSnapshot(user, biz.id);
    }
    if (isPgUniqueViolation(res.error, 'invoice_number')) {
      continue;
    }
    break;
  }

  if (saleErr || !saleRow) {
    throw mapPgCheckConstraintError(saleErr) || new Error(saleErr?.message || 'Failed to save sale.');
  }

  const originalProductStocks = new Map<string, number>();
  let stockMovementsInserted = false;
  let paymentInserted = false;
  let creditTxInserted = false;
  let customerCreditRestore: { id: string; previousCredit: number } | null = null;
  let saleItemsInserted = false;

  const rollbackSaleFallback = async () => {
    if (customerCreditRestore) {
      await Promise.resolve(
        admin
          .from('customers')
          .update({ total_credit: customerCreditRestore.previousCredit })
          .eq('id', customerCreditRestore.id)
          .eq('business_id', biz.id)
      ).catch(() => {});
    }
    if (creditTxInserted) {
      await Promise.resolve(
        admin
          .from('credit_transactions')
          .delete()
          .eq('sale_id', saleRow.id)
          .eq('business_id', biz.id)
      ).catch(() => {});
    }
    if (paymentInserted) {
      await Promise.resolve(
        admin
          .from('payments')
          .delete()
          .eq('sale_id', saleRow.id)
          .eq('business_id', biz.id)
      ).catch(() => {});
    }
    if (stockMovementsInserted) {
      await Promise.resolve(
        admin
          .from('stock_movements')
          .delete()
          .eq('reference_id', saleRow.id)
          .eq('reference_type', 'sale')
          .eq('business_id', biz.id)
      ).catch(() => {});
    }
    for (const [productId, previousStock] of originalProductStocks.entries()) {
      await Promise.resolve(
        admin
          .from('products')
          .update({ available_stock: previousStock })
          .eq('id', productId)
          .eq('business_id', biz.id)
      ).catch(() => {});
    }
    if (saleItemsInserted) {
      await Promise.resolve(
        admin
          .from('sale_items')
          .delete()
          .eq('sale_id', saleRow.id)
          .eq('business_id', biz.id)
      ).catch(() => {});
    }
    await Promise.resolve(
      admin
        .from('sales')
        .delete()
        .eq('id', saleRow.id)
        .eq('business_id', biz.id)
    ).catch(() => {});
  };

  try {
    const itemRows = preparedItems.map((it) => ({
      business_id: biz.id,
      sale_id: saleRow.id,
      product_id: it.productId,
      product_name: it.productName,
      quantity: it.quantity,
      returned_quantity: 0,
      unit: it.unit,
      unit_price: it.unitPrice,
      cost_price_snapshot: it.costPriceSnapshot,
      discount_amount: it.discountAmount,
      line_total: it.lineTotal,
    }));
    const { error: itemsErr } = await admin.from('sale_items').insert(itemRows);
    if (itemsErr) {
      throw mapPgCheckConstraintError(itemsErr) || new Error(itemsErr.message);
    }
    saleItemsInserted = true;

    const currentStockByProduct = new Map<string, number>();
    for (const it of preparedItems) {
      if (it.matched) {
        const productId = String(it.matched.id);
        const current = currentStockByProduct.has(productId)
          ? currentStockByProduct.get(productId)!
          : num(it.matched.available_stock);
        if (!originalProductStocks.has(productId)) {
          originalProductStocks.set(productId, current);
        }
        const nextStock = Math.max(0, roundQty(current - it.quantity));
        const delta = roundQty(nextStock - current);
        const { error: updErr } = await admin
          .from('products')
          .update({ available_stock: nextStock })
          .eq('id', productId)
          .eq('business_id', biz.id);
        if (updErr) {
          throw mapPgCheckConstraintError(updErr) || new Error(updErr.message);
        }
        currentStockByProduct.set(productId, nextStock);

        const { error: smErr } = await admin.from('stock_movements').insert({
          business_id: biz.id,
          product_id: productId,
          movement_type: 'sale',
          quantity_delta: delta,
          balance_after: nextStock,
          reference_type: 'sale',
          reference_id: saleRow.id,
          note: `Invoice ${invoiceNumber}`,
          created_by: user.id,
        });
        if (smErr) {
          throw mapPgCheckConstraintError(smErr) || new Error(smErr.message);
        }
        stockMovementsInserted = true;
      }
    }

    if (paidAmount > 0 && input.paymentMode !== 'Udhaar') {
      const { error: payErr } = await admin.from('payments').insert({
        business_id: biz.id,
        customer_id: customerId,
        sale_id: saleRow.id,
        payment_direction: 'incoming',
        amount: paidAmount,
        payment_mode: input.paymentMode === 'UPI' ? 'UPI' : 'Cash',
        payment_date: saleDate,
        note: `Payment for ${invoiceNumber}`,
        source: input.source || 'manual',
        idempotency_key: cleanIdemKey ? `sale-pay:${cleanIdemKey}` : null,
        created_by: user.id,
      });
      if (payErr) {
        throw mapPgCheckConstraintError(payErr) || new Error(payErr.message);
      }
      paymentInserted = true;
    }

    const creditDue = roundCurrency(Math.max(0, netAmount - paidAmount));
    if (creditDue > 0 && customerId) {
      const { error: credErr } = await admin.from('credit_transactions').insert({
        business_id: biz.id,
        customer_id: customerId,
        sale_id: saleRow.id,
        entry_type: 'credit_given',
        amount: creditDue,
        transaction_date: saleDate,
        note: `Invoice ${invoiceNumber} (${input.paymentMode})`,
        source: input.source || 'manual',
        idempotency_key: cleanIdemKey ? `sale-credit:${cleanIdemKey}` : null,
        created_by: user.id,
      });
      if (credErr) {
        throw mapPgCheckConstraintError(credErr) || new Error(credErr.message);
      }
      creditTxInserted = true;

      const { data: cust, error: custFetchErr } = await admin
        .from('customers')
        .select('total_credit')
        .eq('id', customerId)
        .eq('business_id', biz.id)
        .single();
      if (custFetchErr || !cust) {
        throw new Error(custFetchErr?.message || 'Unable to load customer credit balance.');
      }
      const prevCredit = num(cust.total_credit);
      const { error: custErr } = await admin
        .from('customers')
        .update({ total_credit: roundCurrency(prevCredit + creditDue) })
        .eq('id', customerId)
        .eq('business_id', biz.id);
      if (custErr) {
        throw mapPgCheckConstraintError(custErr) || new Error(custErr.message);
      }
      customerCreditRestore = { id: customerId, previousCredit: prevCredit };
    }
  } catch (err) {
    await rollbackSaleFallback();
    throw err;
  }

  await logAuditWithAdmin(admin, biz.id, user.id, 'sale', saleRow.id, 'sale.created', null, {
    invoiceNumber,
    netAmount,
    paymentMode: input.paymentMode,
  });

  return loadSnapshot(user, biz.id);
}

export async function dbCreateSale(user: User, input: CreateSaleInput, requestedBusinessId?: string) {
  const admin = requireAdmin();
  const { business: biz } = await ensureUserBusiness(user, requestedBusinessId);
  return dbCreateSaleWithDeps({
    admin,
    user,
    biz,
    input,
  });
}

export async function dbCancelSale(user: User, saleId: string, requestedBusinessId?: string) {
  const admin = requireAdmin();
  const { business: biz } = await ensureUserBusiness(user, requestedBusinessId);
  const { data: sale } = await admin
    .from('sales')
    .select('*')
    .eq('id', saleId)
    .eq('business_id', biz.id)
    .maybeSingle();
  if (!sale || sale.status === 'cancelled') return null;

  await admin.from('sales').update({ status: 'cancelled' }).eq('id', saleId);
  const { data: items } = await admin.from('sale_items').select('*').eq('sale_id', saleId);
  for (const item of items || []) {
    if (item.product_id) {
      const restoreQty = Math.max(0, roundQty(num(item.quantity) - num(item.returned_quantity)));
      const { data: prod } = await admin
        .from('products')
        .select('available_stock')
        .eq('id', item.product_id)
        .maybeSingle();
      if (prod && restoreQty > 0) {
        const next = roundQty(num(prod.available_stock) + restoreQty);
        await admin.from('products').update({ available_stock: next }).eq('id', item.product_id);
        await admin.from('stock_movements').insert({
          business_id: biz.id,
          product_id: item.product_id,
          movement_type: 'adjustment',
          quantity_delta: restoreQty,
          balance_after: next,
          reference_type: 'sale_cancelled',
          reference_id: saleId,
          note: `Cancelled ${sale.invoice_number}`,
          created_by: user.id,
        });
      }
    }
  }
  // Reverse customer credit issued on this cancelled sale
  const { data: creditRows } = await admin
    .from('credit_transactions')
    .select('amount')
    .eq('sale_id', saleId)
    .eq('entry_type', 'credit_given');
  const creditToReverse =
    creditRows && creditRows.length > 0
      ? roundCurrency(creditRows.reduce((s, r) => s + num(r.amount), 0))
      : roundCurrency(Math.max(0, num(sale.net_amount) - num(sale.paid_amount)));

  if (sale.customer_id && creditToReverse > 0) {
    const { data: cust } = await admin
      .from('customers')
      .select('total_adjustments')
      .eq('id', sale.customer_id)
      .maybeSingle();
    if (cust) {
      await admin
        .from('customers')
        .update({ total_adjustments: roundCurrency(num(cust.total_adjustments) + creditToReverse) })
        .eq('id', sale.customer_id);
      await admin.from('credit_transactions').insert({
        business_id: biz.id,
        customer_id: sale.customer_id,
        sale_id: saleId,
        entry_type: 'adjustment',
        amount: creditToReverse,
        transaction_date: new Date().toISOString().slice(0, 10),
        note: `Cancelled invoice ${sale.invoice_number} — credit reversed`,
        source: 'manual',
        created_by: user.id,
      });
    }
  }

  // Reverse incoming cash/UPI payment linked to this cancelled sale
  const { data: incomingPays } = await admin
    .from('payments')
    .select('amount')
    .eq('sale_id', saleId)
    .eq('payment_direction', 'incoming');
  const paidToReverse = roundCurrency((incomingPays || []).reduce((s, p) => s + num(p.amount), 0));
  if (paidToReverse > 0) {
    await admin.from('payments').insert({
      business_id: biz.id,
      customer_id: sale.customer_id || null,
      sale_id: saleId,
      payment_direction: 'outgoing_refund',
      amount: paidToReverse,
      payment_mode: sale.payment_mode === 'UPI' ? 'UPI' : 'Cash',
      payment_date: new Date().toISOString().slice(0, 10),
      note: `Payment reversal for cancelled invoice ${sale.invoice_number}`,
      source: 'manual',
      created_by: user.id,
    });
  }

  await logAudit(
    biz.id,
    user.id,
    'sale',
    saleId,
    'sale.cancelled',
    { status: sale.status },
    { status: 'cancelled', creditReversed: creditToReverse, paymentReversed: paidToReverse }
  );
  return fetchWorkspaceSnapshot(user, biz.id);
}

export async function dbRecordSalesReturn(
  user: User,
  input: {
    saleId: string;
    saleItemId: string;
    returnedQuantity: number;
    refundMode: 'Cash' | 'UPI' | 'CreditAdjustment';
    reason: string;
    idempotencyKey?: string;
  },
  requestedBusinessId?: string
) {
  const admin = requireAdmin();
  const { business: biz } = await ensureUserBusiness(user, requestedBusinessId);
  const { data: sale } = await admin
    .from('sales')
    .select('*')
    .eq('id', input.saleId)
    .eq('business_id', biz.id)
    .maybeSingle();
  if (!sale) throw new Error('Sale invoice not found.');
  if (sale.status === 'cancelled') throw new Error('Cannot return items from a cancelled invoice.');

  const { data: item } = await admin
    .from('sale_items')
    .select('*')
    .eq('id', input.saleItemId)
    .eq('sale_id', sale.id)
    .maybeSingle();
  if (!item) throw new Error('Invoice line item not found.');

  const remaining = roundQty(num(item.quantity) - num(item.returned_quantity));
  if (input.returnedQuantity <= 0 || input.returnedQuantity > remaining) {
    throw new Error(`Return quantity must be between 0.001 and ${remaining} ${item.unit}.`);
  }

  const returnAmount = roundCurrency((num(item.line_total) / num(item.quantity)) * input.returnedQuantity);
  const nextReturned = roundQty(num(item.returned_quantity) + input.returnedQuantity);

  await admin.from('sale_items').update({ returned_quantity: nextReturned }).eq('id', item.id);

  // Check if all items are fully returned
  const { data: allItems } = await admin.from('sale_items').select('*').eq('sale_id', sale.id);
  const allDone = (allItems || []).every((x) => num(x.returned_quantity) >= num(x.quantity) - 0.0001);
  if (allDone) {
    await admin.from('sales').update({ status: 'returned' }).eq('id', sale.id);
  }

  if (item.product_id) {
    const { data: prod } = await admin.from('products').select('available_stock').eq('id', item.product_id).maybeSingle();
    if (prod) {
      const nextStock = roundQty(num(prod.available_stock) + input.returnedQuantity);
      await admin.from('products').update({ available_stock: nextStock }).eq('id', item.product_id);
      await admin.from('stock_movements').insert({
        business_id: biz.id,
        product_id: item.product_id,
        movement_type: 'sales_return',
        quantity_delta: input.returnedQuantity,
        balance_after: nextStock,
        reference_type: 'sales_return',
        reference_id: sale.id,
        note: `Return from ${sale.invoice_number}`,
        created_by: user.id,
      });
    }
  }

  const returnDate = new Date().toISOString().slice(0, 10);
  const { data: retRow, error: retErr } = await admin
    .from('sales_returns')
    .insert({
      business_id: biz.id,
      sale_id: sale.id,
      sale_item_id: item.id,
      product_id: item.product_id,
      customer_id: sale.customer_id,
      returned_quantity: input.returnedQuantity,
      return_amount: returnAmount,
      refund_mode: input.refundMode,
      reason: input.reason || '',
      return_date: returnDate,
      created_by: user.id,
    })
    .select('*')
    .single();
  if (retErr) throw new Error(retErr.message);

  if (input.refundMode === 'CreditAdjustment' && sale.customer_id) {
    const { data: cust } = await admin
      .from('customers')
      .select('total_adjustments')
      .eq('id', sale.customer_id)
      .maybeSingle();
    if (cust) {
      await admin
        .from('customers')
        .update({ total_adjustments: roundCurrency(num(cust.total_adjustments) + returnAmount) })
        .eq('id', sale.customer_id);
      await admin.from('credit_transactions').insert({
        business_id: biz.id,
        customer_id: sale.customer_id,
        sale_id: sale.id,
        entry_type: 'adjustment',
        amount: returnAmount,
        transaction_date: returnDate,
        note: `Sales return adjustment (${sale.invoice_number})`,
        source: 'manual',
        created_by: user.id,
      });
    }
  } else if (returnAmount > 0) {
    await admin.from('payments').insert({
      business_id: biz.id,
      customer_id: sale.customer_id,
      sale_id: sale.id,
      payment_direction: 'outgoing_refund',
      amount: returnAmount,
      payment_mode: input.refundMode === 'UPI' ? 'UPI' : 'Cash',
      payment_date: returnDate,
      note: `Refund for return on ${sale.invoice_number}`,
      source: 'manual',
      created_by: user.id,
    });
  }

  await logAudit(biz.id, user.id, 'sales_return', retRow?.id || null, 'sales_return.recorded', null, retRow);
  return fetchWorkspaceSnapshot(user, biz.id);
}

export async function dbCreateExpense(
  user: User,
  input: {
    title: string;
    category: string;
    amount: number;
    paymentMode: 'Cash' | 'UPI' | 'Bank';
    expenseDate?: string;
    notes?: string;
    source?: 'voice' | 'manual';
    idempotencyKey?: string;
  },
  requestedBusinessId?: string
) {
  const admin = requireAdmin();
  const { business: biz } = await ensureUserBusiness(user, requestedBusinessId);
  const { data: exp, error } = await admin
    .from('expenses')
    .insert({
      business_id: biz.id,
      title: input.title.trim(),
      category: input.category?.trim() || 'Operating Expense',
      expense_date: input.expenseDate || new Date().toISOString().slice(0, 10),
      amount: roundCurrency(Number(input.amount)),
      payment_mode: input.paymentMode || 'Cash',
      notes: input.notes || '',
      source: input.source || 'manual',
      status: 'active',
      created_by: user.id,
    })
    .select('*')
    .single();
  if (error) throw new Error(error.message);
  await logAudit(biz.id, user.id, 'expense', exp.id, 'expense.created', null, exp);
  return fetchWorkspaceSnapshot(user, biz.id);
}

export async function dbDeleteExpense(user: User, id: string, requestedBusinessId?: string) {
  const admin = requireAdmin();
  const { business: biz } = await ensureUserBusiness(user, requestedBusinessId);
  const { data: existing } = await admin
    .from('expenses')
    .select('*')
    .eq('id', id)
    .eq('business_id', biz.id)
    .maybeSingle();
  if (!existing) return null;
  await admin.from('expenses').update({ status: 'cancelled' }).eq('id', id).eq('business_id', biz.id);
  await logAudit(biz.id, user.id, 'expense', id, 'expense.cancelled', existing, { status: 'cancelled' });
  return fetchWorkspaceSnapshot(user, biz.id);
}

export async function dbUpsertCustomer(
  user: User,
  input: { id?: string; name: string; phone?: string; address?: string; notes?: string },
  requestedBusinessId?: string
) {
  const admin = requireAdmin();
  const { business: biz } = await ensureUserBusiness(user, requestedBusinessId);
  if (input.id) {
    const { error } = await admin
      .from('customers')
      .update({
        name: input.name.trim(),
        phone: input.phone?.trim() || '',
        address: input.address?.trim() || '',
        notes: input.notes?.trim() || '',
      })
      .eq('id', input.id)
      .eq('business_id', biz.id);
    if (error) throw new Error(error.message);
  } else {
    const { error } = await admin.from('customers').insert({
      business_id: biz.id,
      name: input.name.trim(),
      phone: input.phone?.trim() || '',
      address: input.address?.trim() || '',
      notes: input.notes?.trim() || '',
    });
    if (error) throw new Error(error.message);
  }
  return fetchWorkspaceSnapshot(user, biz.id);
}

export interface RecordCreditInput {
  customerId?: string;
  customerName: string;
  phone?: string;
  entryType?: 'credit_given' | 'adjustment';
  amount: number;
  note?: string;
  source?: 'voice' | 'manual';
  createSale?: boolean;
  idempotencyKey?: string;
}

export async function dbRecordCreditWithDeps(params: {
  admin: SupabaseClient;
  user: User;
  biz: BusinessProfile;
  input: RecordCreditInput;
  fetchSnapshot?: (user: User, businessId?: string) => Promise<BusinessWorkspaceSnapshot>;
}): Promise<BusinessWorkspaceSnapshot> {
  const { admin, user, biz, input } = params;
  const loadSnapshot = params.fetchSnapshot ?? fetchWorkspaceSnapshot;
  const entryType = input.entryType === 'adjustment' ? 'adjustment' : 'credit_given';
  const amount = roundCurrency(Number(input.amount));
  const cleanIdemKey = typeof input.idempotencyKey === 'string' ? input.idempotencyKey.trim() || null : null;

  if (entryType === 'credit_given' && input.createSale) {
    return dbCreateSaleWithDeps({
      admin,
      user,
      biz,
      input: {
        customerId: input.customerId,
        customerName: input.customerName,
        paymentMode: 'Udhaar',
        source: input.source || 'manual',
        notes: input.note || 'Customer Udhaar sale',
        ...(cleanIdemKey ? { idempotencyKey: cleanIdemKey } : {}),
        items: [{ productName: input.note?.trim() || 'Credit Goods', quantity: 1, unit: 'order', unitPrice: amount }],
      },
      fetchSnapshot: loadSnapshot,
    });
  }

  if (cleanIdemKey) {
    const { data: existingCredit } = await admin
      .from('credit_transactions')
      .select('id')
      .eq('business_id', biz.id)
      .eq('idempotency_key', cleanIdemKey)
      .maybeSingle();
    if (existingCredit) {
      return loadSnapshot(user, biz.id);
    }
  }

  const customerId =
    input.customerId || (await findOrCreateCustomerWithAdmin(admin, biz.id, input.customerName, input.phone || ''));

  const { data: insertedCredit, error: credErr } = await admin
    .from('credit_transactions')
    .insert({
      business_id: biz.id,
      customer_id: customerId,
      entry_type: entryType,
      amount,
      transaction_date: new Date().toISOString().slice(0, 10),
      note: input.note || (entryType === 'credit_given' ? 'Udhaar given' : 'Credit adjustment'),
      source: input.source || 'manual',
      idempotency_key: cleanIdemKey,
      created_by: user.id,
    })
    .select('id')
    .single();

  if (credErr) {
    if (cleanIdemKey && isPgUniqueViolation(credErr, 'idempotency_key')) {
      return loadSnapshot(user, biz.id);
    }
    throw mapPgCheckConstraintError(credErr) || new Error(credErr.message || 'Failed to record credit transaction.');
  }

  const { data: cust, error: custFetchErr } = await admin
    .from('customers')
    .select('total_credit, total_adjustments')
    .eq('id', customerId)
    .eq('business_id', biz.id)
    .single();
  if (custFetchErr) {
    if (insertedCredit?.id) {
      await Promise.resolve(
        admin.from('credit_transactions').delete().eq('id', insertedCredit.id).eq('business_id', biz.id)
      ).catch(() => {});
    }
    throw new Error(custFetchErr.message);
  }
  if (cust) {
    const updatePatch =
      entryType === 'credit_given'
        ? { total_credit: roundCurrency(num(cust.total_credit) + amount) }
        : { total_adjustments: roundCurrency(num(cust.total_adjustments) + amount) };
    const { error: custUpdErr } = await admin
      .from('customers')
      .update(updatePatch)
      .eq('id', customerId)
      .eq('business_id', biz.id);
    if (custUpdErr) {
      if (insertedCredit?.id) {
        await Promise.resolve(
          admin.from('credit_transactions').delete().eq('id', insertedCredit.id).eq('business_id', biz.id)
        ).catch(() => {});
      }
      throw mapPgCheckConstraintError(custUpdErr) || new Error(custUpdErr.message);
    }
  }
  return loadSnapshot(user, biz.id);
}

export async function dbRecordCredit(
  user: User,
  input: RecordCreditInput,
  requestedBusinessId?: string
) {
  const admin = requireAdmin();
  const { business: biz } = await ensureUserBusiness(user, requestedBusinessId);
  return dbRecordCreditWithDeps({
    admin,
    user,
    biz,
    input,
  });
}

export interface RecordPaymentInput {
  customerId?: string;
  customerName?: string;
  saleId?: string;
  amount: number;
  paymentMode: 'Cash' | 'UPI' | 'Bank';
  paymentDate?: string;
  referenceNumber?: string;
  note?: string;
  source?: 'voice' | 'manual';
  idempotencyKey?: string;
}

export async function dbRecordPaymentWithDeps(params: {
  admin: SupabaseClient;
  user: User;
  biz: BusinessProfile;
  input: RecordPaymentInput;
  fetchSnapshot?: (user: User, businessId?: string) => Promise<BusinessWorkspaceSnapshot>;
}): Promise<BusinessWorkspaceSnapshot> {
  const { admin, user, biz, input } = params;
  const loadSnapshot = params.fetchSnapshot ?? fetchWorkspaceSnapshot;
  const cleanIdemKey = typeof input.idempotencyKey === 'string' ? input.idempotencyKey.trim() || null : null;

  if (cleanIdemKey) {
    const { data: existingPayment } = await admin
      .from('payments')
      .select('id')
      .eq('business_id', biz.id)
      .eq('idempotency_key', cleanIdemKey)
      .maybeSingle();
    if (existingPayment) {
      return loadSnapshot(user, biz.id);
    }
  }

  let customerId = input.customerId || null;
  if (!customerId && input.customerName?.trim()) {
    customerId = await findOrCreateCustomerWithAdmin(admin, biz.id, input.customerName.trim());
  }
  const amount = roundCurrency(Number(input.amount));

  const { data: payRow, error } = await admin
    .from('payments')
    .insert({
      business_id: biz.id,
      customer_id: customerId,
      sale_id: input.saleId || null,
      payment_direction: 'incoming',
      amount,
      payment_mode: input.paymentMode || 'Cash',
      payment_date: input.paymentDate || new Date().toISOString().slice(0, 10),
      reference_number: input.referenceNumber || '',
      note: input.note || 'Payment received',
      source: input.source || 'manual',
      idempotency_key: cleanIdemKey,
      created_by: user.id,
    })
    .select('*')
    .single();
  if (error) {
    if (cleanIdemKey && isPgUniqueViolation(error, 'idempotency_key')) {
      return loadSnapshot(user, biz.id);
    }
    throw mapPgCheckConstraintError(error) || new Error(error.message);
  }

  if (customerId) {
    const { data: cust, error: custFetchErr } = await admin
      .from('customers')
      .select('total_paid')
      .eq('id', customerId)
      .eq('business_id', biz.id)
      .single();
    if (custFetchErr) {
      if (payRow?.id) {
        await Promise.resolve(
          admin.from('payments').delete().eq('id', payRow.id).eq('business_id', biz.id)
        ).catch(() => {});
      }
      throw new Error(custFetchErr.message);
    }
    if (cust) {
      const { error: custUpdErr } = await admin
        .from('customers')
        .update({ total_paid: roundCurrency(num(cust.total_paid) + amount) })
        .eq('id', customerId)
        .eq('business_id', biz.id);
      if (custUpdErr) {
        if (payRow?.id) {
          await Promise.resolve(
            admin.from('payments').delete().eq('id', payRow.id).eq('business_id', biz.id)
          ).catch(() => {});
        }
        throw mapPgCheckConstraintError(custUpdErr) || new Error(custUpdErr.message);
      }
    }
  }

  await logAuditWithAdmin(admin, biz.id, user.id, 'payment', payRow?.id || null, 'payment.recorded', null, payRow);
  return loadSnapshot(user, biz.id);
}

export async function dbRecordPayment(
  user: User,
  input: RecordPaymentInput,
  requestedBusinessId?: string
) {
  const admin = requireAdmin();
  const { business: biz } = await ensureUserBusiness(user, requestedBusinessId);
  return dbRecordPaymentWithDeps({
    admin,
    user,
    biz,
    input,
  });
}

export async function dbUpsertProduct(
  user: User,
  input: {
    id?: string;
    name: string;
    brand?: string;
    sku?: string;
    barcode?: string;
    category?: string;
    unit?: string;
    purchasePrice?: number;
    sellingPrice?: number;
    originalPrice?: number;
    availableStock: number;
    minStockLevel?: number;
    description?: string;
    imageUrl?: string;
    imageSource?: 'uploaded' | 'library' | 'ai_illustration' | 'placeholder';
    additionalImages?: string[];
    showInStorefront?: boolean;
    availableForOrdering?: boolean;
    isActive?: boolean;
    mode?: 'set' | 'add' | 'subtract';
  },
  requestedBusinessId?: string
) {
  const admin = requireAdmin();
  const { business: biz } = await ensureUserBusiness(user, requestedBusinessId);
  const { data: existingList } = await admin.from('products').select('*').eq('business_id', biz.id);
  const q = input.name.trim().toLowerCase();
  let existing = input.id ? (existingList || []).find((p) => p.id === input.id) : undefined;
  if (input.id && !existing) {
    throw new Error('Product not found.');
  }
  if (!input.id) {
    existing =
      (input.barcode?.trim()
        ? (existingList || []).find((p) => String(p.barcode || '').trim() === input.barcode?.trim())
        : undefined) ||
      (input.sku?.trim()
        ? (existingList || []).find((p) => String(p.sku || '').trim().toLowerCase() === input.sku?.trim().toLowerCase())
        : undefined) ||
      (existingList || []).find((p) => p.name.toLowerCase() === q);
  }

  if (existing) {
    const prevStock = num(existing.available_stock);
    const nextStock =
      input.mode === 'add'
        ? roundQty(prevStock + input.availableStock)
        : input.mode === 'subtract'
          ? Math.max(0, roundQty(prevStock - input.availableStock))
          : Math.max(0, roundQty(input.availableStock));

    const updates: Record<string, unknown> = { available_stock: nextStock };
    if (input.name.trim()) {
      const cleanName = input.name.trim();
      updates.name = cleanName;
      const curAliases = Array.isArray(existing.aliases) ? existing.aliases : [];
      if (!curAliases.includes(cleanName.toLowerCase())) {
        updates.aliases = [...curAliases, cleanName.toLowerCase()];
      }
    }
    if (input.brand !== undefined) updates.brand = input.brand.trim();
    if (input.sku !== undefined) updates.sku = input.sku.trim();
    if (input.barcode !== undefined) updates.barcode = input.barcode.trim();
    if (input.category?.trim()) updates.category = input.category.trim();
    if (input.unit?.trim()) updates.unit = input.unit.trim();
    if (input.purchasePrice !== undefined) updates.purchase_price = roundCurrency(input.purchasePrice);
    if (input.sellingPrice !== undefined) updates.selling_price = roundCurrency(input.sellingPrice);
    if (input.originalPrice !== undefined) {
      updates.original_price = input.originalPrice > 0 ? roundCurrency(input.originalPrice) : null;
    }
    if (input.minStockLevel !== undefined) updates.min_stock_level = roundQty(input.minStockLevel);
    if (input.description !== undefined) updates.description = input.description.trim();
    const nextAdditionalImages = Array.isArray(input.additionalImages)
      ? input.additionalImages.filter(Boolean).slice(0, 5)
      : Array.isArray(existing.additional_images)
        ? existing.additional_images.filter((x: unknown): x is string => typeof x === 'string')
        : [];
    if (Array.isArray(input.additionalImages)) updates.additional_images = nextAdditionalImages;
    if (input.imageUrl !== undefined || input.imageSource !== undefined || Array.isArray(input.additionalImages)) {
      const candidateImageUrl = input.imageUrl !== undefined ? input.imageUrl.trim() : typeof existing.image_url === 'string' ? existing.image_url : '';
      const candidateImageSource = (input.imageSource ?? existing.image_source) as ProductRecord['imageSource'];
      const resolvedImg = resolveProductPrimaryImage({
        imageUrl: candidateImageUrl,
        imageSource: candidateImageSource,
        additionalImages: nextAdditionalImages,
      });
      if (input.imageUrl !== undefined || resolvedImg.url) {
        updates.image_url = resolvedImg.url;
        updates.image_source = resolvedImg.source;
      }
    }
    if (typeof input.showInStorefront === 'boolean') updates.show_in_storefront = input.showInStorefront;
    if (typeof input.availableForOrdering === 'boolean') updates.available_for_ordering = input.availableForOrdering;
    if (typeof input.isActive === 'boolean') updates.is_active = input.isActive;

    let { error } = await admin.from('products').update(updates).eq('id', existing.id);
    if (error && /column .* does not exist|schema cache/i.test(error.message)) {
      delete updates.image_source;
      delete updates.original_price;
      delete updates.additional_images;
      delete updates.available_for_ordering;
      ({ error } = await admin.from('products').update(updates).eq('id', existing.id));
    }
    if (error && /column .* does not exist|schema cache/i.test(error.message)) {
      delete updates.description;
      delete updates.image_url;
      delete updates.show_in_storefront;
      delete updates.brand;
      delete updates.sku;
      delete updates.barcode;
      ({ error } = await admin.from('products').update(updates).eq('id', existing.id));
    }
    if (error) throw new Error(error.message);

    const delta = roundQty(nextStock - prevStock);
    if (delta !== 0) {
      await admin.from('stock_movements').insert({
        business_id: biz.id,
        product_id: existing.id,
        movement_type: delta > 0 ? 'purchase' : 'adjustment',
        quantity_delta: delta,
        balance_after: nextStock,
        note: 'Manual stock update',
        created_by: user.id,
      });
    }
  } else {
    const stock = Math.max(0, roundQty(input.availableStock));
    const cleanAdditional = Array.isArray(input.additionalImages)
      ? input.additionalImages.filter(Boolean).slice(0, 5)
      : [];
    const resolvedImg = resolveProductPrimaryImage({
      imageUrl: input.imageUrl?.trim() || '',
      imageSource: input.imageSource,
      additionalImages: cleanAdditional,
    });
    const insertRow: Record<string, unknown> = {
      business_id: biz.id,
      name: input.name.trim(),
      brand: input.brand?.trim() || '',
      sku: input.sku?.trim() || '',
      barcode: input.barcode?.trim() || '',
      aliases: [input.name.trim().toLowerCase()],
      category: input.category?.trim() || 'General Groceries',
      unit: input.unit?.trim() || 'pcs',
      purchase_price: roundCurrency(input.purchasePrice ?? 0),
      selling_price: roundCurrency(input.sellingPrice ?? 0),
      original_price: input.originalPrice && input.originalPrice > 0 ? roundCurrency(input.originalPrice) : null,
      opening_stock: stock,
      available_stock: stock,
      min_stock_level: roundQty(input.minStockLevel ?? 5),
      is_active: input.isActive !== false,
      description: input.description?.trim() || '',
      image_url: resolvedImg.url,
      image_source: resolvedImg.source,
      additional_images: cleanAdditional,
      show_in_storefront: input.showInStorefront !== false,
      available_for_ordering: input.availableForOrdering !== false,
    };
    let { data: created, error } = await admin
      .from('products')
      .insert(insertRow)
      .select('*')
      .single();
    if (error && /column .* does not exist|schema cache/i.test(error.message)) {
      delete insertRow.image_source;
      delete insertRow.original_price;
      delete insertRow.additional_images;
      delete insertRow.available_for_ordering;
      ({ data: created, error } = await admin.from('products').insert(insertRow).select('*').single());
    }
    if (error && /column .* does not exist|schema cache/i.test(error.message)) {
      delete insertRow.description;
      delete insertRow.image_url;
      delete insertRow.show_in_storefront;
      delete insertRow.brand;
      delete insertRow.sku;
      delete insertRow.barcode;
      ({ data: created, error } = await admin.from('products').insert(insertRow).select('*').single());
    }
    if (error || !created) throw new Error(error?.message || 'Unable to create product.');

    await admin.from('stock_movements').insert({
      business_id: biz.id,
      product_id: created.id,
      movement_type: 'opening',
      quantity_delta: stock,
      balance_after: stock,
      note: 'Opening stock',
      created_by: user.id,
    });
  }

  return fetchWorkspaceSnapshot(user, biz.id);
}

export async function dbSetProductActive(
  user: User,
  productId: string,
  isActive: boolean,
  requestedBusinessId?: string
) {
  const admin = requireAdmin();
  const { business: biz } = await ensureUserBusiness(user, requestedBusinessId);
  const { data, error } = await admin
    .from('products')
    .update({ is_active: isActive })
    .eq('id', productId)
    .eq('business_id', biz.id)
    .select('id')
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!data) return null;
  await logAudit(biz.id, user.id, 'product', productId, isActive ? 'product.restored' : 'product.archived');
  return fetchWorkspaceSnapshot(user, biz.id);
}

export async function dbAdjustStock(user: User, productId: string, delta: number, requestedBusinessId?: string) {
  const admin = requireAdmin();
  const { business: biz } = await ensureUserBusiness(user, requestedBusinessId);
  const { data: prod } = await admin
    .from('products')
    .select('*')
    .eq('id', productId)
    .eq('business_id', biz.id)
    .maybeSingle();
  if (!prod) return null;

  const prev = num(prod.available_stock);
  const next = Math.max(0, roundQty(prev + delta));
  const actualDelta = roundQty(next - prev);

  await admin.from('products').update({ available_stock: next }).eq('id', productId).eq('business_id', biz.id);
  await admin.from('stock_movements').insert({
    business_id: biz.id,
    product_id: productId,
    movement_type: actualDelta >= 0 ? 'purchase' : 'adjustment',
    quantity_delta: actualDelta,
    balance_after: next,
    note: 'Quick stock adjustment',
    created_by: user.id,
  });

  return fetchWorkspaceSnapshot(user, biz.id);
}

export async function dbDeleteProduct(user: User, productId: string, requestedBusinessId?: string) {
  const admin = requireAdmin();
  const { business: biz } = await ensureUserBusiness(user, requestedBusinessId);
  const { data: deleted, error } = await admin
    .from('products')
    .delete()
    .eq('id', productId)
    .eq('business_id', biz.id)
    .select('id');
  if (error) throw new Error(error.message);
  if (!deleted || deleted.length === 0) return null;
  return fetchWorkspaceSnapshot(user, biz.id);
}

export async function dbApplyAccountingFix(user: User, issueId: string, requestedBusinessId?: string) {
  const admin = requireAdmin();
  const snap = await fetchWorkspaceSnapshot(user, requestedBusinessId);
  const issues = detectAccountingIssues({
    sales: snap.sales,
    expenses: snap.expenses,
    customers: snap.customers,
    products: snap.products,
    payments: snap.payments,
    stockMovements: snap.stockMovements,
  });
  const issue = issues.find((i) => i.id === issueId);
  if (!issue || !issue.canAutoFix) {
    throw new Error('This accounting issue requires manual review and cannot be auto-fixed.');
  }

  if (issue.issueType === 'incorrect_total') {
    const sale = snap.sales.find((s) => s.id === issue.entityId);
    if (sale) {
      const itemsSum = sale.items.reduce((acc, x) => acc + x.lineTotal, 0);
      const net = roundCurrency(Math.max(0, itemsSum - sale.discountAmount + sale.taxAmount));
      await admin
        .from('sales')
        .update({ gross_amount: roundCurrency(itemsSum), net_amount: net })
        .eq('id', sale.id)
        .eq('business_id', snap.business.id);
    }
  } else if (issue.issueType === 'missing_payment') {
    const sale = snap.sales.find((s) => s.id === issue.entityId);
    if (sale) {
      await admin.from('payments').insert({
        business_id: snap.business.id,
        customer_id: sale.customerId || null,
        sale_id: sale.id,
        payment_direction: 'incoming',
        amount: sale.netAmount,
        payment_mode: sale.paymentMode === 'UPI' ? 'UPI' : 'Cash',
        payment_date: sale.saleDate,
        note: `Auto-reconciled payment for ${sale.invoiceNumber}`,
        source: 'manual',
        created_by: user.id,
      });
    }
  } else if (issue.issueType === 'stock_mismatch') {
    const latest = snap.stockMovements.find((m) => m.productId === issue.entityId);
    if (latest) {
      await admin
        .from('products')
        .update({ available_stock: latest.balanceAfter })
        .eq('id', issue.entityId)
        .eq('business_id', snap.business.id);
    }
  } else if (issue.issueType === 'customer_balance_mismatch') {
    const { data: custCreditRows } = await admin
      .from('credit_transactions')
      .select('entry_type, amount')
      .eq('business_id', snap.business.id)
      .eq('customer_id', issue.entityId);
    const { data: custPayRows } = await admin
      .from('payments')
      .select('amount')
      .eq('business_id', snap.business.id)
      .eq('customer_id', issue.entityId)
      .eq('payment_direction', 'incoming')
      .is('sale_id', null);
    const totalCredit = roundCurrency(
      (custCreditRows || [])
        .filter((r) => r.entry_type === 'credit_given')
        .reduce((s, r) => s + num(r.amount), 0)
    );
    const totalAdj = roundCurrency(
      (custCreditRows || [])
        .filter((r) => r.entry_type === 'adjustment')
        .reduce((s, r) => s + num(r.amount), 0)
    );
    const totalPaid = roundCurrency((custPayRows || []).reduce((s, p) => s + num(p.amount), 0));
    await admin
      .from('customers')
      .update({
        total_credit: totalCredit,
        total_paid: totalPaid,
        total_adjustments: totalAdj,
      })
      .eq('id', issue.entityId)
      .eq('business_id', snap.business.id);
  }

  await logAudit(snap.business.id, user.id, issue.entityType, issue.entityId, `audit_fix.${issue.issueType}`, null, {
    issueId,
    expectedValue: issue.expectedValue,
  });

  return fetchWorkspaceSnapshot(user, snap.business.id);
}

export async function dbCreateReminder(
  user: User,
  input: {
    title: string;
    category: 'Payment' | 'Supplier' | 'Stock' | 'General';
    dueDate: string;
    dueTime?: string;
    customerId?: string;
    source?: 'voice' | 'manual';
  },
  requestedBusinessId?: string
) {
  const admin = requireAdmin();
  const { business: biz } = await ensureUserBusiness(user, requestedBusinessId);
  const { error } = await admin.from('business_reminders').insert({
    business_id: biz.id,
    title: input.title.trim(),
    category: input.category || 'General',
    due_date: input.dueDate || new Date().toISOString().slice(0, 10),
    due_time: input.dueTime || null,
    customer_id: input.customerId || null,
    source: input.source || 'manual',
  });
  if (error) throw new Error(error.message);
  return fetchWorkspaceSnapshot(user, biz.id);
}

export async function dbToggleReminder(user: User, id: string, requestedBusinessId?: string) {
  const admin = requireAdmin();
  const { business: biz } = await ensureUserBusiness(user, requestedBusinessId);
  const { data: rem } = await admin
    .from('business_reminders')
    .select('is_completed')
    .eq('id', id)
    .eq('business_id', biz.id)
    .maybeSingle();
  if (!rem) return null;
  await admin.from('business_reminders').update({ is_completed: !rem.is_completed }).eq('id', id).eq('business_id', biz.id);
  return fetchWorkspaceSnapshot(user, biz.id);
}

export async function dbDeleteReminder(user: User, id: string, requestedBusinessId?: string) {
  const admin = requireAdmin();
  const { business: biz } = await ensureUserBusiness(user, requestedBusinessId);
  await admin.from('business_reminders').delete().eq('id', id).eq('business_id', biz.id);
  return fetchWorkspaceSnapshot(user, biz.id);
}

export async function dbUpsertBusinessCard(
  user: User,
  patch: Partial<BusinessCardRecord>,
  requestedBusinessId?: string
) {
  const admin = requireAdmin();
  const { business: biz } = await ensureUserBusiness(user, requestedBusinessId);
  const { data: existingCard } = await admin
    .from('business_cards')
    .select('public_slug')
    .eq('business_id', biz.id)
    .maybeSingle();
  const slug = (patch.publicSlug || String(existingCard?.public_slug || '') || biz.slug)
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-|-$/g, '');

  const payload: Record<string, unknown> = {
    business_id: biz.id,
    public_slug: slug || String(existingCard?.public_slug || biz.slug),
  };
  if (patch.templateId) payload.template_id = patch.templateId;
  if (patch.primaryColor) payload.primary_color = patch.primaryColor;
  if (patch.accentColor) payload.accent_color = patch.accentColor;
  if (patch.tagline !== undefined) payload.tagline = patch.tagline;
  if (patch.description !== undefined) payload.description = patch.description;
  if (patch.openingHours !== undefined) payload.opening_hours = patch.openingHours;
  if (patch.address !== undefined) payload.address = patch.address;
  if (patch.contactNumber !== undefined) payload.contact_number = patch.contactNumber;
  if (patch.whatsappNumber !== undefined) payload.whatsapp_number = patch.whatsappNumber;
  if (patch.shopkeeperName !== undefined) payload.shopkeeper_name = patch.shopkeeperName;
  if (patch.logoUrl !== undefined) payload.logo_url = patch.logoUrl;
  if (patch.coverImageUrl !== undefined) payload.cover_image_url = patch.coverImageUrl;
  if (patch.websiteUrl !== undefined) payload.website_url = patch.websiteUrl;
  if (patch.instagramUrl !== undefined) payload.instagram_url = patch.instagramUrl;
  if (patch.facebookUrl !== undefined) payload.facebook_url = patch.facebookUrl;
  if (Array.isArray(patch.categories)) payload.categories = patch.categories;
  if (typeof patch.isPublished === 'boolean') payload.is_published = patch.isPublished;
  if (typeof patch.isTemporarilyUnavailable === 'boolean') {
    payload.is_temporarily_unavailable = patch.isTemporarilyUnavailable;
  }
  if (patch.deliveryFee !== undefined && Number.isFinite(Number(patch.deliveryFee))) {
    payload.delivery_fee = Math.max(0, roundCurrency(Number(patch.deliveryFee)));
  }
  if (typeof patch.allowPickup === 'boolean') payload.allow_pickup = patch.allowPickup;
  if (typeof patch.allowDelivery === 'boolean') payload.allow_delivery = patch.allowDelivery;

  let { error } = await admin.from('business_cards').upsert(payload, { onConflict: 'business_id' });
  if (error && /column .* does not exist|schema cache/i.test(error.message)) {
    delete payload.cover_image_url;
    delete payload.instagram_url;
    delete payload.facebook_url;
    ({ error } = await admin.from('business_cards').upsert(payload, { onConflict: 'business_id' }));
  }
  if (error && /column .* does not exist|schema cache/i.test(error.message)) {
    delete payload.whatsapp_number;
    delete payload.shopkeeper_name;
    delete payload.logo_url;
    delete payload.is_temporarily_unavailable;
    delete payload.delivery_fee;
    ({ error } = await admin.from('business_cards').upsert(payload, { onConflict: 'business_id' }));
  }
  if (error && /column .* does not exist|schema cache/i.test(error.message)) {
    delete payload.allow_pickup;
    delete payload.allow_delivery;
    ({ error } = await admin.from('business_cards').upsert(payload, { onConflict: 'business_id' }));
  }
  if (error) throw new Error(error.message);

  // Sync owner/whatsapp/logo to parent business record cleanly when updated from business card
  const bizSync: Record<string, unknown> = {};
  if (patch.logoUrl !== undefined) bizSync.logo_url = patch.logoUrl;
  if (patch.shopkeeperName !== undefined && patch.shopkeeperName.trim()) bizSync.owner_name = patch.shopkeeperName.trim();
  if (patch.whatsappNumber !== undefined) bizSync.whatsapp_number = patch.whatsappNumber.trim();
  if (Object.keys(bizSync).length > 0) {
    const { error: bizErr } = await admin.from('businesses').update(bizSync).eq('id', biz.id);
    if (bizErr && /column .* does not exist|schema cache/i.test(bizErr.message)) {
      delete bizSync.whatsapp_number;
      if (Object.keys(bizSync).length > 0) {
        await admin.from('businesses').update(bizSync).eq('id', biz.id);
      }
    }
  }

  return fetchWorkspaceSnapshot(user, biz.id);
}

export async function dbCreateFeedback(
  user: User,
  input: { title: string; description: string; category?: string; priority?: 'low' | 'medium' | 'high' },
  requestedBusinessId?: string
) {
  const admin = requireAdmin();
  const { business: biz } = await ensureUserBusiness(user, requestedBusinessId);
  const referenceCode = `VV-FB-${Date.now().toString(36).toUpperCase().slice(-6)}`;
  const row: Record<string, unknown> = {
    business_id: biz.id,
    user_id: user.id,
    title: input.title.trim(),
    description: input.description.trim(),
    status: 'Submitted',
    reference_code: referenceCode,
    category: input.category?.trim() || 'Feature',
    priority: input.priority || 'medium',
    business_name: biz.name,
    user_email: user.email || '',
  };
  let { error } = await admin.from('feedback_requests').insert(row);
  if (error && /column .* does not exist|schema cache/i.test(error.message)) {
    ({ error } = await admin.from('feedback_requests').insert({
      business_id: biz.id,
      user_id: user.id,
      title: input.title.trim(),
      description: input.description.trim(),
      status: 'Submitted',
    }));
  }
  if (error) throw new Error(error.message);
  const snapshot = await fetchWorkspaceSnapshot(user, biz.id);
  return { referenceCode, snapshot };
}

export async function dbCreateIssueReport(
  user: User,
  input: { title: string; severity: 'low' | 'medium' | 'high'; description: string },
  requestedBusinessId?: string
) {
  const admin = requireAdmin();
  const { business: biz } = await ensureUserBusiness(user, requestedBusinessId);
  const referenceCode = `VV-ISS-${Date.now().toString(36).toUpperCase().slice(-6)}`;
  const row: Record<string, unknown> = {
    business_id: biz.id,
    user_id: user.id,
    title: input.title.trim(),
    severity: input.severity || 'medium',
    description: input.description.trim(),
    status: 'Submitted',
    reference_code: referenceCode,
    business_name: biz.name,
    user_email: user.email || '',
  };
  let { error } = await admin.from('issue_reports').insert(row);
  if (error && /column .* does not exist|schema cache/i.test(error.message)) {
    ({ error } = await admin.from('issue_reports').insert({
      business_id: biz.id,
      user_id: user.id,
      title: input.title.trim(),
      severity: input.severity || 'medium',
      description: input.description.trim(),
      status: 'Submitted',
    }));
  }
  if (error) throw new Error(error.message);
  const snapshot = await fetchWorkspaceSnapshot(user, biz.id);
  return { referenceCode, snapshot };
}

export async function dbListAllSupportTickets(): Promise<SupportTicketItem[]> {
  const admin = getSupabaseAdminClient();
  if (!admin) return [];

  const [{ data: fbRows }, { data: issRows }, { data: bizRows }] = await Promise.all([
    admin.from('feedback_requests').select('*').order('created_at', { ascending: false }).limit(200),
    admin.from('issue_reports').select('*').order('created_at', { ascending: false }).limit(200),
    admin.from('businesses').select('id, name'),
  ]);
  const bizMap = new Map((bizRows || []).map((b) => [b.id as string, b.name as string]));

  const fbItems: SupportTicketItem[] = (fbRows || []).map((f) => ({
    kind: 'feedback',
    id: f.id,
    referenceCode: f.reference_code || `VV-FB-${String(f.id).slice(0, 6).toUpperCase()}`,
    businessId: f.business_id,
    businessName: f.business_name || bizMap.get(f.business_id) || 'Business Account',
    userId: f.user_id,
    userEmail: f.user_email || '',
    category: f.category || 'Feature',
    priority: (f.priority || 'medium') as SupportTicketItem['priority'],
    title: f.title,
    description: f.description,
    status: f.status,
    adminResponse: f.admin_response || null,
    internalNote: f.internal_note || null,
    createdAt: f.created_at,
  }));

  const issItems: SupportTicketItem[] = (issRows || []).map((i) => ({
    kind: 'issue',
    id: i.id,
    referenceCode: i.reference_code || `VV-ISS-${String(i.id).slice(0, 6).toUpperCase()}`,
    businessId: i.business_id,
    businessName: i.business_name || bizMap.get(i.business_id) || 'Business Account',
    userId: i.user_id,
    userEmail: i.user_email || '',
    category: 'Bug / Support',
    priority: (i.severity || 'medium') as SupportTicketItem['priority'],
    title: i.title,
    description: i.description,
    status: i.status,
    adminResponse: i.admin_response || null,
    internalNote: i.internal_note || null,
    createdAt: i.created_at,
  }));

  return [...fbItems, ...issItems].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export async function dbUpdateSupportTicket(
  kind: 'feedback' | 'issue',
  id: string,
  patch: {
    status?: SupportTicketItem['status'];
    priority?: 'low' | 'medium' | 'high';
    adminResponse?: string;
    internalNote?: string;
  }
): Promise<SupportTicketItem | null> {
  const admin = getSupabaseAdminClient();
  if (!admin) return null;

  const table = kind === 'feedback' ? 'feedback_requests' : 'issue_reports';
  const updates: Record<string, unknown> = {};
  if (patch.status) updates.status = patch.status;
  if (patch.adminResponse !== undefined) updates.admin_response = patch.adminResponse;
  if (patch.internalNote !== undefined) updates.internal_note = patch.internalNote;
  if (patch.priority) {
    if (kind === 'feedback') updates.priority = patch.priority;
    else updates.severity = patch.priority;
  }

  let { data, error } = await admin.from(table).update(updates).eq('id', id).select('*').maybeSingle();
  if (error && /column .* does not exist|schema cache/i.test(error.message)) {
    delete updates.internal_note;
    if (kind === 'feedback') delete updates.priority;
    ({ data, error } = await admin.from(table).update(updates).eq('id', id).select('*').maybeSingle());
  }
  if (error) throw new Error(error.message);
  if (!data) return null;

  const all = await dbListAllSupportTickets();
  return all.find((t) => t.kind === kind && t.id === id) || null;
}

export async function dbFetchPublicStorefront(
  slug: string
): Promise<PublicStorefrontPayload | PublicStorefrontUnavailablePayload | null> {
  const admin = getSupabaseAdminClient();
  if (!admin) return null;

  const { data: card } = await admin
    .from('business_cards')
    .select('*')
    .eq('public_slug', slug)
    .maybeSingle();

  if (!card) return null;

  const { data: biz } = await admin
    .from('businesses')
    .select('*')
    .eq('id', card.business_id)
    .maybeSingle();
  if (!biz) return null;

  if (card.is_published !== true || card.is_temporarily_unavailable === true) {
    return {
      unavailable: true,
      business: {
        name: biz.name,
        ownerName: card.shopkeeper_name || biz.owner_name || '',
        phone: card.contact_number || biz.phone || '',
        whatsappNumber: card.whatsapp_number || biz.whatsapp_number || '',
        logoUrl: card.logo_url || biz.logo_url || '',
        openingHours: card.opening_hours || '',
        address: card.address || biz.address || biz.location || '',
      },
    };
  }

  const { data: prods } = await admin
    .from('products')
    .select('*')
    .eq('business_id', biz.id)
    .eq('is_active', true);

  const normalizedCard = normalizeStorefrontCardConfig(
    {
      businessId: card.business_id,
      templateId: card.template_id,
      primaryColor: card.primary_color,
      accentColor: card.accent_color,
      tagline: card.tagline || '',
      description: card.description || '',
      openingHours: card.opening_hours || '',
      address: card.address,
      contactNumber: card.contact_number,
      whatsappNumber: card.whatsapp_number,
      shopkeeperName: card.shopkeeper_name,
      logoUrl: card.logo_url,
      coverImageUrl: typeof card.cover_image_url === 'string' ? card.cover_image_url : '',
      websiteUrl: card.website_url || '',
      instagramUrl: typeof card.instagram_url === 'string' ? card.instagram_url : '',
      facebookUrl: typeof card.facebook_url === 'string' ? card.facebook_url : '',
      categories: Array.isArray(card.categories) ? card.categories : [],
      isPublished: true,
      isTemporarilyUnavailable: false,
      deliveryFee: num(card.delivery_fee, 0),
      publicSlug: card.public_slug,
      allowPickup: card.allow_pickup !== false,
      allowDelivery: card.allow_delivery !== false,
    },
    {
      id: biz.id,
      name: biz.name,
      ownerName: biz.owner_name || '',
      phone: biz.phone || '',
      whatsappNumber: biz.whatsapp_number || '',
      address: biz.address || biz.location || '',
      logoUrl: biz.logo_url || '',
      slug: biz.slug,
    },
    slug
  );

  return {
    business: {
      name: biz.name,
      ownerName: normalizedCard.shopkeeperName || biz.owner_name || '',
      businessType: biz.business_type,
      location: biz.location,
      phone: normalizedCard.contactNumber || biz.phone || '',
      whatsappNumber: normalizedCard.whatsappNumber || biz.whatsapp_number || '',
      address: normalizedCard.address || biz.address || biz.location || '',
      logoUrl: normalizedCard.logoUrl || biz.logo_url || '',
      slug: biz.slug,
    },
    card: normalizedCard,
    onlinePaymentConfigured: false,
    products: (prods || [])
      .filter((p) => p.show_in_storefront !== false)
      .map((p) => {
        const stock = num(p.available_stock);
        const rawAdditional = Array.isArray(p.additional_images)
          ? p.additional_images.filter((x: unknown): x is string => typeof x === 'string')
          : [];
        const resolvedImg = resolveProductPrimaryImage({
          imageUrl: typeof p.image_url === 'string' ? p.image_url : '',
          imageSource: (typeof p.image_source === 'string' ? p.image_source : undefined) as ProductRecord['imageSource'],
          additionalImages: rawAdditional,
        });
        return {
          id: p.id,
          name: p.name,
          brand: typeof p.brand === 'string' ? p.brand : '',
          description: typeof p.description === 'string' ? p.description : '',
          imageUrl: resolvedImg.url,
          imageSource: resolvedImg.source,
          additionalImages: rawAdditional,
          category: p.category,
          unit: p.unit,
          sellingPrice: num(p.selling_price),
          originalPrice: p.original_price !== null && p.original_price !== undefined ? num(p.original_price) : undefined,
          availableStock: stock,
          inStock: stock > 0,
          availableForOrdering: p.available_for_ordering !== false,
        };
      }),
  };
}

export async function dbFetchOwnerStorefrontPreview(
  user: User,
  slug: string,
  requestedBusinessId?: string
): Promise<StorefrontPayloadWithPreview | null> {
  const cleanSlug = slug.trim().toLowerCase();
  if (!cleanSlug) return null;

  const { business, authorizedBusinesses } = await ensureUserBusiness(user, requestedBusinessId);
  let targetBizId = business.id;
  let snap = await fetchWorkspaceSnapshot(user, targetBizId);

  const matchesSlug = (s: BusinessWorkspaceSnapshot) =>
    (s.businessCard.publicSlug || '').trim().toLowerCase() === cleanSlug ||
    (s.business.slug || '').trim().toLowerCase() === cleanSlug;

  if (!matchesSlug(snap)) {
    let foundMatch: BusinessWorkspaceSnapshot | null = null;
    for (const candidate of authorizedBusinesses) {
      if (candidate.id === targetBizId) continue;
      const candidateSnap = await fetchWorkspaceSnapshot(user, candidate.id);
      if (matchesSlug(candidateSnap)) {
        foundMatch = candidateSnap;
        break;
      }
    }
    if (!foundMatch) {
      const admin = requireAdmin();
      const [{ data: otherCard }, { data: otherBiz }] = await Promise.all([
        admin.from('business_cards').select('business_id').eq('public_slug', slug.trim()).maybeSingle(),
        admin.from('businesses').select('id').eq('slug', slug.trim()).maybeSingle(),
      ]);
      if (otherCard?.business_id || otherBiz?.id) {
        throw new ForbiddenBusinessError('Access denied: you can only preview storefronts owned by your workspace.');
      }
      return null;
    }
    snap = foundMatch;
    targetBizId = snap.business.id;
  }

  const normalizedCard = normalizeStorefrontCardConfig(
    snap.businessCard,
    {
      id: snap.business.id,
      name: snap.business.name,
      ownerName: snap.business.ownerName,
      phone: snap.business.phone,
      whatsappNumber: snap.business.whatsappNumber,
      address: snap.business.address || snap.business.location,
      logoUrl: snap.business.logoUrl,
      slug: snap.business.slug,
    },
    slug
  );

  const previewStatus = !normalizedCard.isPublished
    ? 'draft'
    : normalizedCard.isTemporarilyUnavailable
      ? 'paused'
      : 'live';

  return {
    business: {
      name: snap.business.name,
      ownerName: normalizedCard.shopkeeperName || snap.business.ownerName || '',
      businessType: snap.business.businessType,
      location: snap.business.location,
      phone: normalizedCard.contactNumber || snap.business.phone || '',
      whatsappNumber: normalizedCard.whatsappNumber || snap.business.whatsappNumber || '',
      address: normalizedCard.address || snap.business.address || snap.business.location || '',
      logoUrl: normalizedCard.logoUrl || snap.business.logoUrl || '',
      slug: snap.business.slug,
    },
    card: normalizedCard,
    onlinePaymentConfigured: false,
    products: snap.products
      .filter((p) => p.isActive && p.showInStorefront !== false)
      .map((p) => {
        const resolvedImg = resolveProductPrimaryImage(p);
        return {
          id: p.id,
          name: p.name,
          brand: p.brand || '',
          description: p.description || '',
          imageUrl: resolvedImg.url,
          imageSource: resolvedImg.source,
          additionalImages: Array.isArray(p.additionalImages) ? p.additionalImages : [],
          category: p.category,
          unit: p.unit,
          sellingPrice: p.sellingPrice,
          originalPrice: p.originalPrice,
          availableStock: p.availableStock,
          inStock: p.availableStock > 0,
          availableForOrdering: p.availableForOrdering !== false,
        };
      }),
    isPreview: true,
    previewStatus,
  };
}

export async function dbUpdateReminder(
  user: User,
  id: string,
  patch: {
    title?: string;
    category?: 'Payment' | 'Supplier' | 'Stock' | 'General';
    dueDate?: string;
    dueTime?: string;
    isCompleted?: boolean;
  },
  requestedBusinessId?: string
) {
  const admin = requireAdmin();
  const { business: biz } = await ensureUserBusiness(user, requestedBusinessId);
  const updates: Record<string, unknown> = {};
  if (patch.title !== undefined && patch.title.trim()) updates.title = patch.title.trim();
  if (patch.category) updates.category = patch.category;
  if (patch.dueDate) updates.due_date = patch.dueDate;
  if (patch.dueTime !== undefined) updates.due_time = patch.dueTime || null;
  if (typeof patch.isCompleted === 'boolean') updates.is_completed = patch.isCompleted;
  if (Object.keys(updates).length > 0) {
    const { data, error } = await admin
      .from('business_reminders')
      .update(updates)
      .eq('id', id)
      .eq('business_id', biz.id)
      .select('id')
      .maybeSingle();
    if (error) throw new Error(error.message);
    if (!data) return null;
  }
  return fetchWorkspaceSnapshot(user, biz.id);
}

export async function dbBulkImportProducts(
  user: User,
  rows: BulkProductImportRow[],
  duplicateMode: 'add_stock' | 'replace_stock' | 'skip' = 'add_stock',
  note = 'Bulk inventory import',
  requestedBusinessId?: string
): Promise<{ result: BulkImportResult; snapshot: BusinessWorkspaceSnapshot }> {
  const admin = requireAdmin();
  const { business: biz } = await ensureUserBusiness(user, requestedBusinessId);
  const { data: existingRows, error: loadErr } = await admin.from('products').select('*').eq('business_id', biz.id);
  if (loadErr) throw new Error(loadErr.message);
  const catalog = existingRows || [];

  const errors: BulkImportResult['errors'] = [];
  let importedCount = 0;
  let updatedCount = 0;
  let skippedCount = 0;

  for (let idx = 0; idx < rows.length; idx++) {
    const raw = rows[idx];
    const cleanName = (raw.name || '').trim();
    const qty = roundQty(Number(raw.quantity ?? 0));
    const purchasePrice = roundCurrency(Number(raw.purchasePrice ?? 0));
    const sellingPrice = roundCurrency(Number(raw.sellingPrice ?? 0));
    if (!cleanName) {
      errors.push({ rowIndex: idx + 1, name: '(empty)', error: 'Product name is required.' });
      continue;
    }
    if (!Number.isFinite(qty) || qty < 0 || purchasePrice < 0 || sellingPrice < 0) {
      errors.push({ rowIndex: idx + 1, name: cleanName, error: 'Quantity and prices must be non-negative.' });
      continue;
    }

    const barcode = (raw.barcode || '').trim();
    const sku = (raw.sku || '').trim();
    const existing =
      (barcode ? catalog.find((p) => String(p.barcode || '').trim() === barcode) : undefined) ||
      (sku ? catalog.find((p) => String(p.sku || '').trim().toLowerCase() === sku.toLowerCase()) : undefined) ||
      catalog.find((p) => String(p.name || '').trim().toLowerCase() === cleanName.toLowerCase());

    if (existing) {
      if (duplicateMode === 'skip') {
        skippedCount += 1;
        continue;
      }
      const prev = num(existing.available_stock);
      const next = duplicateMode === 'replace_stock' ? qty : roundQty(prev + qty);
      const updates: Record<string, unknown> = { available_stock: next };
      if (raw.brand?.trim()) updates.brand = raw.brand.trim();
      if (sku) updates.sku = sku;
      if (barcode) updates.barcode = barcode;
      if (raw.category?.trim()) updates.category = raw.category.trim();
      if (raw.unit?.trim()) updates.unit = raw.unit.trim();
      if (purchasePrice > 0) updates.purchase_price = purchasePrice;
      if (sellingPrice > 0) updates.selling_price = sellingPrice;
      if (raw.minStockLevel !== undefined && Number.isFinite(Number(raw.minStockLevel))) {
        updates.min_stock_level = roundQty(Math.max(0, Number(raw.minStockLevel)));
      }
      let { error: updErr } = await admin.from('products').update(updates).eq('id', existing.id);
      if (updErr && /column .* does not exist|schema cache/i.test(updErr.message)) {
        delete updates.brand;
        delete updates.sku;
        delete updates.barcode;
        ({ error: updErr } = await admin.from('products').update(updates).eq('id', existing.id));
      }
      if (updErr) {
        errors.push({ rowIndex: idx + 1, name: cleanName, error: updErr.message });
        continue;
      }
      existing.available_stock = next;
      const delta = roundQty(next - prev);
      if (delta !== 0) {
        await admin.from('stock_movements').insert({
          business_id: biz.id,
          product_id: existing.id,
          movement_type: delta > 0 ? 'purchase' : 'adjustment',
          quantity_delta: delta,
          balance_after: next,
          note,
          created_by: user.id,
        });
      }
      updatedCount += 1;
    } else {
      const insertRow: Record<string, unknown> = {
        business_id: biz.id,
        name: cleanName,
        brand: raw.brand?.trim() || '',
        sku,
        barcode,
        aliases: [cleanName.toLowerCase()],
        category: raw.category?.trim() || 'General Groceries',
        unit: raw.unit?.trim() || 'pcs',
        purchase_price: purchasePrice,
        selling_price: sellingPrice,
        opening_stock: qty,
        available_stock: qty,
        min_stock_level: roundQty(Math.max(0, Number(raw.minStockLevel ?? 5))),
        description: raw.description?.trim() || '',
        image_url: '',
        show_in_storefront: raw.showInStorefront !== false,
      };
      let { data: created, error: insErr } = await admin.from('products').insert(insertRow).select('*').single();
      if (insErr && /column .* does not exist|schema cache/i.test(insErr.message)) {
        delete insertRow.brand;
        delete insertRow.sku;
        delete insertRow.barcode;
        delete insertRow.description;
        delete insertRow.image_url;
        delete insertRow.show_in_storefront;
        ({ data: created, error: insErr } = await admin.from('products').insert(insertRow).select('*').single());
      }
      if (insErr || !created) {
        errors.push({ rowIndex: idx + 1, name: cleanName, error: insErr?.message || 'Insert failed' });
        continue;
      }
      catalog.push(created);
      await admin.from('stock_movements').insert({
        business_id: biz.id,
        product_id: created.id,
        movement_type: 'purchase',
        quantity_delta: qty,
        balance_after: qty,
        note,
        created_by: user.id,
      });
      importedCount += 1;
    }
  }

  await logAudit(biz.id, user.id, 'product', null, 'products.bulk_imported', null, {
    importedCount,
    updatedCount,
    skippedCount,
    errorCount: errors.length,
  });

  const snapshot = await fetchWorkspaceSnapshot(user, biz.id);
  return {
    result: { importedCount, updatedCount, skippedCount, errors },
    snapshot,
  };
}

export async function dbFindProductByBarcode(
  user: User,
  code: string,
  requestedBusinessId?: string
): Promise<ProductRecord | null> {
  const admin = requireAdmin();
  const { business: biz } = await ensureUserBusiness(user, requestedBusinessId);
  const clean = code.trim();
  if (!clean) return null;
  const { data } = await admin.from('products').select('*').eq('business_id', biz.id);
  const lower = clean.toLowerCase();
  const hit = (data || []).find(
    (p) => String(p.barcode || '').trim().toLowerCase() === lower || String(p.sku || '').trim().toLowerCase() === lower
  );
  if (!hit) return null;
  const rawAdditional = Array.isArray(hit.additional_images)
    ? hit.additional_images.filter((x: unknown): x is string => typeof x === 'string')
    : [];
  const resolvedImg = resolveProductPrimaryImage({
    imageUrl: typeof hit.image_url === 'string' ? hit.image_url : '',
    imageSource: (typeof hit.image_source === 'string' ? hit.image_source : undefined) as ProductRecord['imageSource'],
    additionalImages: rawAdditional,
  });
  return {
    id: hit.id,
    businessId: hit.business_id,
    name: hit.name,
    brand: hit.brand || '',
    sku: hit.sku || '',
    barcode: hit.barcode || '',
    aliases: Array.isArray(hit.aliases) ? hit.aliases : [],
    category: hit.category || 'General Groceries',
    unit: hit.unit || 'pcs',
    purchasePrice: num(hit.purchase_price),
    sellingPrice: num(hit.selling_price),
    openingStock: num(hit.opening_stock),
    availableStock: num(hit.available_stock),
    minStockLevel: num(hit.min_stock_level),
    isActive: hit.is_active !== false,
    description: hit.description || '',
    imageUrl: resolvedImg.url,
    imageSource: resolvedImg.source,
    additionalImages: rawAdditional,
    showInStorefront: hit.show_in_storefront !== false,
    updatedAt: hit.updated_at,
  };
}

// AI Co-Pilot Persistent Conversations
export async function dbListConversations(
  user: User,
  requestedBusinessId?: string
): Promise<AiConversationRecord[]> {
  const admin = requireAdmin();
  const { business: biz } = await ensureUserBusiness(user, requestedBusinessId);
  const { data: convs, error } = await admin
    .from('ai_conversations')
    .select('*')
    .eq('business_id', biz.id)
    .eq('user_id', user.id)
    .order('updated_at', { ascending: false })
    .limit(50);
  if (error) {
    if (/schema cache|does not exist/i.test(error.message)) return [];
    throw new Error(error.message);
  }
  const { data: msgs } = await admin
    .from('ai_messages')
    .select('*')
    .eq('business_id', biz.id)
    .order('created_at', { ascending: true })
    .limit(1000);
  const msgMap = new Map<string, AiMessageRecord[]>();
  for (const m of msgs || []) {
    const arr = msgMap.get(m.conversation_id) || [];
    arr.push({
      id: m.id,
      conversationId: m.conversation_id,
      role: m.role,
      content: m.content,
      detectedLanguage: (m.detected_language || undefined) as LanguageCode | undefined,
      languageMode: (m.language_mode || 'auto') as 'auto' | 'manual',
      createdAt: m.created_at,
    });
    msgMap.set(m.conversation_id, arr);
  }
  return (convs || []).map((c) => ({
    id: c.id,
    businessId: c.business_id,
    title: c.title || 'Co-Pilot Chat',
    messages: msgMap.get(c.id) || [],
    createdAt: c.created_at,
    updatedAt: c.updated_at,
  }));
}

export async function dbCreateConversation(
  user: User,
  title = 'New Co-Pilot Chat',
  requestedBusinessId?: string
): Promise<AiConversationRecord> {
  const admin = requireAdmin();
  const { business: biz } = await ensureUserBusiness(user, requestedBusinessId);
  const { data, error } = await admin
    .from('ai_conversations')
    .insert({
      business_id: biz.id,
      user_id: user.id,
      title: title.trim() || 'New Co-Pilot Chat',
    })
    .select('*')
    .single();
  if (error || !data) throw new Error(error?.message || 'Unable to create conversation.');
  return {
    id: data.id,
    businessId: data.business_id,
    title: data.title,
    messages: [],
    createdAt: data.created_at,
    updatedAt: data.updated_at,
  };
}

export async function dbAppendConversationTurn(
  user: User,
  conversationId: string | undefined,
  userMessage: string,
  assistantMessage: string,
  detectedLanguage: LanguageCode,
  languageMode: 'auto' | 'manual',
  requestedBusinessId?: string
): Promise<AiConversationRecord> {
  const admin = requireAdmin();
  const { business: biz } = await ensureUserBusiness(user, requestedBusinessId);
  let convId = conversationId;
  let convRow: { id: string; title: string } | null = null;
  if (convId) {
    const { data } = await admin
      .from('ai_conversations')
      .select('id, title')
      .eq('id', convId)
      .eq('business_id', biz.id)
      .eq('user_id', user.id)
      .maybeSingle();
    convRow = data;
  }
  if (!convRow) {
    const { data: created, error } = await admin
      .from('ai_conversations')
      .insert({
        business_id: biz.id,
        user_id: user.id,
        title: userMessage.trim().slice(0, 48) || 'Co-Pilot Chat',
      })
      .select('id, title')
      .single();
    if (error || !created) throw new Error(error?.message || 'Failed to save conversation.');
    convRow = created;
    convId = created.id;
  } else if (convRow.title === 'New Co-Pilot Chat') {
    await admin
      .from('ai_conversations')
      .update({ title: userMessage.trim().slice(0, 48) || 'Co-Pilot Chat' })
      .eq('id', convRow.id);
  }

  const now = new Date();
  await admin.from('ai_messages').insert([
    {
      conversation_id: convId,
      business_id: biz.id,
      role: 'user',
      content: userMessage,
      detected_language: detectedLanguage,
      language_mode: languageMode,
      created_at: now.toISOString(),
    },
    {
      conversation_id: convId,
      business_id: biz.id,
      role: 'assistant',
      content: assistantMessage,
      detected_language: detectedLanguage,
      language_mode: languageMode,
      created_at: new Date(now.getTime() + 10).toISOString(),
    },
  ]);

  await admin.from('ai_conversations').update({ updated_at: new Date().toISOString() }).eq('id', convId);
  const all = await dbListConversations(user, biz.id);
  return (
    all.find((c) => c.id === convId) || {
      id: convId!,
      businessId: biz.id,
      title: userMessage.slice(0, 48),
      messages: [],
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
    }
  );
}

export async function dbRenameConversation(
  user: User,
  id: string,
  title: string,
  requestedBusinessId?: string
): Promise<AiConversationRecord | null> {
  const admin = requireAdmin();
  const { business: biz } = await ensureUserBusiness(user, requestedBusinessId);
  const { data, error } = await admin
    .from('ai_conversations')
    .update({ title: title.trim() || 'Co-Pilot Chat' })
    .eq('id', id)
    .eq('business_id', biz.id)
    .eq('user_id', user.id)
    .select('id')
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!data) return null;
  const all = await dbListConversations(user, biz.id);
  return all.find((c) => c.id === id) || null;
}

export async function dbDeleteConversation(
  user: User,
  id: string,
  requestedBusinessId?: string
): Promise<boolean> {
  const admin = requireAdmin();
  const { business: biz } = await ensureUserBusiness(user, requestedBusinessId);
  const { data, error } = await admin
    .from('ai_conversations')
    .delete()
    .eq('id', id)
    .eq('business_id', biz.id)
    .eq('user_id', user.id)
    .select('id');
  if (error) throw new Error(error.message);
  return Boolean(data && data.length > 0);
}

export async function dbClearAllConversations(user: User, requestedBusinessId?: string) {
  const admin = requireAdmin();
  const { business: biz } = await ensureUserBusiness(user, requestedBusinessId);
  const { error } = await admin
    .from('ai_conversations')
    .delete()
    .eq('business_id', biz.id)
    .eq('user_id', user.id);
  if (error) throw new Error(error.message);
}

function mapPgOrder(orderRow: Record<string, any>, itemRows: Array<Record<string, any>>): StorefrontOrderRecord {
  return {
    id: orderRow.id,
    businessId: orderRow.business_id,
    orderCode: orderRow.order_code,
    customerName: orderRow.customer_name,
    customerPhone: orderRow.customer_phone,
    customerEmail: orderRow.customer_email || '',
    customerAddress: orderRow.customer_address || '',
    landmark: orderRow.landmark || '',
    fulfillmentType: orderRow.fulfillment_type,
    paymentMethod: orderRow.payment_method,
    paymentStatus: (orderRow.payment_status || 'unpaid') as StorefrontOrderRecord['paymentStatus'],
    notes: orderRow.notes || '',
    status: (String(orderRow.status || '').trim().toLowerCase() === 'confirmed'
      ? 'accepted'
      : orderRow.status) as StorefrontOrderStatus,
    subtotalAmount:
      orderRow.subtotal_amount !== undefined && orderRow.subtotal_amount !== null
        ? num(orderRow.subtotal_amount)
        : num(orderRow.total_amount),
    deliveryFee: num(orderRow.delivery_fee, 0),
    totalAmount: num(orderRow.total_amount),
    saleId: orderRow.sale_id || orderRow.sales_id || null,
    trackingToken: orderRow.tracking_token || '',
    deliveredAt: orderRow.delivered_at || null,
    deliveredBy: orderRow.delivered_by || null,
    deliveredByName: orderRow.delivered_by_name || null,
    statusHistory: Array.isArray(orderRow.status_history) ? orderRow.status_history : [],
    items: (itemRows || []).map((oi) => ({
      id: oi.id,
      orderId: oi.order_id,
      productId: oi.product_id,
      productName: oi.product_name,
      imageUrl: typeof oi.image_url === 'string' ? oi.image_url : '',
      quantity: num(oi.quantity),
      unit: oi.unit || 'pcs',
      unitPrice: num(oi.unit_price),
      lineTotal: num(oi.line_total),
    })),
    createdAt: orderRow.created_at,
    updatedAt: orderRow.updated_at,
  };
}

export async function dbListOrders(
  user: User,
  options: { status?: string; limit?: number; offset?: number } = {},
  requestedBusinessId?: string
): Promise<{ orders: StorefrontOrderRecord[]; total: number; limit: number; offset: number; hasMore: boolean }> {
  const admin = requireAdmin();
  const { business: biz } = await ensureUserBusiness(user, requestedBusinessId);

  const rawLimit = Number(options.limit);
  const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(200, Math.floor(rawLimit)) : 150;
  const rawOffset = Number(options.offset);
  const offset = Number.isFinite(rawOffset) && rawOffset >= 0 ? Math.floor(rawOffset) : 0;

  let query = admin
    .from('storefront_orders')
    .select('*', { count: 'exact' })
    .eq('business_id', biz.id)
    .order('created_at', { ascending: false });

  const statusFilter = (options.status || '').trim().toLowerCase();
  if (statusFilter && statusFilter !== 'all') {
    if (statusFilter === 'active') {
      query = query.in('status', ['accepted', 'preparing', 'ready']);
    } else if (statusFilter === 'closed') {
      query = query.in('status', ['rejected', 'cancelled']);
    } else {
      query = query.eq('status', statusFilter);
    }
  }

  const { data: orderRows, error: ordErr, count } = await query.range(offset, offset + limit - 1);
  if (ordErr) {
    if (/could not find the table|relation .* does not exist|schema cache/i.test(ordErr.message)) {
      return { orders: [], total: 0, limit, offset, hasMore: false };
    }
    throw new Error(ordErr.message);
  }

  const rows = orderRows || [];
  if (rows.length === 0) {
    return { orders: [], total: count ?? 0, limit, offset, hasMore: false };
  }

  const orderIds = rows.map((r) => r.id);
  const { data: itemRows } = await admin
    .from('storefront_order_items')
    .select('*')
    .eq('business_id', biz.id)
    .in('order_id', orderIds)
    .order('created_at', { ascending: true });

  const itemsByOrder = new Map<string, Array<Record<string, any>>>();
  for (const oi of itemRows || []) {
    const list = itemsByOrder.get(oi.order_id) || [];
    list.push(oi);
    itemsByOrder.set(oi.order_id, list);
  }

  const total = typeof count === 'number' ? count : rows.length;
  return {
    orders: rows.map((o) => mapPgOrder(o, itemsByOrder.get(o.id) || [])),
    total,
    limit,
    offset,
    hasMore: offset + rows.length < total,
  };
}

export async function dbFetchOrderById(
  user: User,
  orderId: string,
  requestedBusinessId?: string
): Promise<StorefrontOrderRecord | null> {
  const admin = requireAdmin();
  const { business: biz } = await ensureUserBusiness(user, requestedBusinessId);
  const { data: orderRow, error } = await admin
    .from('storefront_orders')
    .select('*')
    .eq('id', orderId)
    .eq('business_id', biz.id)
    .maybeSingle();
  if (error || !orderRow) return null;
  const { data: itemRows } = await admin
    .from('storefront_order_items')
    .select('*')
    .eq('business_id', biz.id)
    .eq('order_id', orderRow.id)
    .order('created_at', { ascending: true });
  return mapPgOrder(orderRow, itemRows || []);
}

// Public Storefront Orders (Supabase)
export async function dbCreatePublicStorefrontOrder(
  slug: string,
  input: {
    customerName: string;
    customerPhone: string;
    customerEmail?: string;
    customerAddress?: string;
    landmark?: string;
    fulfillmentType: 'pickup' | 'delivery';
    paymentMethod: 'cash_on_pickup' | 'pay_at_store' | 'cash_on_delivery';
    notes?: string;
    idempotencyKey?: string;
    items: Array<{ productId: string; quantity: number }>;
  }
): Promise<StorefrontOrderRecord | null> {
  const admin = getSupabaseAdminClient();
  if (!admin) return null;

  const { data: card } = await admin
    .from('business_cards')
    .select('*')
    .eq('public_slug', slug)
    .maybeSingle();
  if (!card) return null;
  if (card.is_published !== true || card.is_temporarily_unavailable === true) {
    throw new Error('This store is currently unavailable for online orders.');
  }

  const trackingToken = crypto.randomBytes(16).toString('hex');

  // Prefer atomic PostgreSQL FOR UPDATE RPC when migration 002 is applied
  const { data: rpcData, error: rpcError } = await admin.rpc('create_storefront_order_atomic', {
    p_slug: slug,
    p_customer_name: input.customerName.trim(),
    p_customer_phone: input.customerPhone.trim(),
    p_customer_email: input.customerEmail?.trim() || '',
    p_customer_address: input.customerAddress?.trim() || '',
    p_landmark: input.landmark?.trim() || '',
    p_fulfillment_type: input.fulfillmentType,
    p_payment_method: input.paymentMethod,
    p_notes: input.notes?.trim() || '',
    p_idempotency_key: input.idempotencyKey || null,
    p_tracking_token: trackingToken,
    p_items: input.items,
  });

  if (!rpcError && rpcData) {
    return rpcData as StorefrontOrderRecord;
  }
  if (rpcError && !isPgMissingFunctionError(rpcError)) {
    throw new Error(rpcError.message.replace(/^STORE_UNAVAILABLE:\s*/i, ''));
  }

  // Conditional fallback for pre-migration-002 Postgres schemas
  const bizId = card.business_id as string;
  if (input.idempotencyKey) {
    const { data: dup } = await admin
      .from('storefront_orders')
      .select('*')
      .eq('business_id', bizId)
      .eq('idempotency_key', input.idempotencyKey)
      .maybeSingle();
    if (dup) {
      const { data: dupItems } = await admin.from('storefront_order_items').select('*').eq('order_id', dup.id);
      return mapPgOrder(dup, dupItems || []);
    }
  }

  if (input.fulfillmentType === 'pickup' && card.allow_pickup === false) {
    throw new Error('Store pickup is disabled for this shop.');
  }
  if (input.fulfillmentType === 'delivery' && card.allow_delivery === false) {
    throw new Error('Home delivery is disabled for this shop.');
  }
  if (input.fulfillmentType === 'delivery' && !input.customerAddress?.trim()) {
    throw new Error('Delivery address is required for home delivery.');
  }

  const { data: prods } = await admin.from('products').select('*').eq('business_id', bizId).eq('is_active', true);
  const catalog = prods || [];

  const prepared: Array<{
    product: typeof catalog[number];
    quantity: number;
    unitPrice: number;
    lineTotal: number;
    prevStock: number;
    nextStock: number;
  }> = [];
  let subtotalAmount = 0;

  for (const item of input.items) {
    const qty = roundQty(Number(item.quantity));
    if (!Number.isFinite(qty) || qty <= 0) {
      throw new Error('All cart quantities must be positive.');
    }
    const prod = catalog.find((p) => p.id === item.productId && p.show_in_storefront !== false);
    if (!prod) {
      throw new Error('One or more products are unavailable in this storefront.');
    }
    if (prod.available_for_ordering === false) {
      throw new Error(`${prod.name} is currently not available for online ordering.`);
    }
    const prevStock = num(prod.available_stock);
    if (prevStock < qty) {
      throw new Error(`Insufficient stock for ${prod.name}. Only ${prevStock} ${prod.unit} available.`);
    }
    const unitPrice = roundCurrency(num(prod.selling_price));
    const lineTotal = roundCurrency(unitPrice * qty);
    subtotalAmount = roundCurrency(subtotalAmount + lineTotal);
    prepared.push({
      product: prod,
      quantity: qty,
      unitPrice,
      lineTotal,
      prevStock,
      nextStock: Math.max(0, roundQty(prevStock - qty)),
    });
  }

  if (prepared.length === 0) {
    throw new Error('Cart cannot be empty.');
  }

  // Conditional compare-and-set stock reservation with automatic rollback on contention
  const reserved: typeof prepared = [];
  try {
    for (const p of prepared) {
      const { data: updRows, error: updErr } = await admin
        .from('products')
        .update({ available_stock: p.nextStock })
        .eq('id', p.product.id)
        .eq('business_id', bizId)
        .gte('available_stock', p.quantity)
        .select('id');
      if (updErr) throw new Error(updErr.message);
      if (!updRows || updRows.length === 0) {
        throw new Error(`Insufficient stock for ${p.product.name}. Please refresh your cart.`);
      }
      reserved.push(p);
    }
  } catch (err) {
    for (const r of reserved) {
      await admin
        .from('products')
        .update({ available_stock: r.prevStock })
        .eq('id', r.product.id)
        .eq('business_id', bizId);
    }
    throw err;
  }

  const deliveryFee =
    input.fulfillmentType === 'delivery' ? Math.max(0, roundCurrency(num(card.delivery_fee, 0))) : 0;
  const totalAmount = roundCurrency(subtotalAmount + deliveryFee);
  const nowIso = new Date().toISOString();
  const initialHistory: StorefrontOrderStatusHistoryEntry[] = [
    { status: 'pending', note: 'Order placed via Mini Store', changedAt: nowIso, actor: 'customer' },
  ];
  let orderCode = `ORD-${crypto.randomInt(100000, 999999)}`;
  let orderRow: Record<string, unknown> | null = null;
  let orderErr: { code?: string; message?: string } | null = null;

  for (let codeAttempt = 0; codeAttempt < 5; codeAttempt += 1) {
    if (codeAttempt > 0) {
      orderCode = `ORD-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
    }
    const orderInsert: Record<string, unknown> = {
      business_id: bizId,
      order_code: orderCode,
      customer_name: input.customerName.trim(),
      customer_phone: input.customerPhone.trim(),
      customer_email: input.customerEmail?.trim() || '',
      customer_address: input.customerAddress?.trim() || '',
      landmark: input.landmark?.trim() || '',
      fulfillment_type: input.fulfillmentType,
      payment_method: input.paymentMethod,
      payment_status: 'unpaid',
      notes: input.notes?.trim() || '',
      status: 'pending',
      subtotal_amount: subtotalAmount,
      delivery_fee: deliveryFee,
      total_amount: totalAmount,
      idempotency_key: input.idempotencyKey || null,
      tracking_token: trackingToken,
      status_history: initialHistory,
    };

    let res = await admin
      .from('storefront_orders')
      .insert(orderInsert)
      .select('*')
      .single();
    if (res.error && /column .* does not exist|schema cache/i.test(res.error.message)) {
      delete orderInsert.customer_email;
      delete orderInsert.landmark;
      delete orderInsert.payment_status;
      delete orderInsert.subtotal_amount;
      delete orderInsert.delivery_fee;
      delete orderInsert.tracking_token;
      delete orderInsert.status_history;
      res = await admin
        .from('storefront_orders')
        .insert(orderInsert)
        .select('*')
        .single();
    }

    if (!res.error && res.data) {
      orderRow = res.data as Record<string, unknown>;
      orderErr = null;
      break;
    }
    orderErr = res.error;
    if (isPgUniqueViolation(res.error, 'order_code')) {
      continue;
    }
    break;
  }
  if (orderErr || !orderRow) {
    for (const r of reserved) {
      await admin
        .from('products')
        .update({ available_stock: r.prevStock })
        .eq('id', r.product.id)
        .eq('business_id', bizId);
    }
    throw new Error(orderErr?.message || 'Unable to place online order.');
  }

  const itemInserts: Array<Record<string, unknown>> = prepared.map((p) => {
    const resolvedImg = resolveProductPrimaryImage({
      imageUrl: typeof p.product.image_url === 'string' ? p.product.image_url : '',
      imageSource: (typeof p.product.image_source === 'string'
        ? p.product.image_source
        : undefined) as ProductRecord['imageSource'],
      additionalImages: Array.isArray(p.product.additional_images)
        ? p.product.additional_images.filter((x: unknown): x is string => typeof x === 'string')
        : [],
    });
    return {
      order_id: orderRow.id,
      business_id: bizId,
      product_id: p.product.id,
      product_name: p.product.name,
      image_url: resolvedImg.url,
      quantity: p.quantity,
      unit: p.product.unit || 'pcs',
      unit_price: p.unitPrice,
      line_total: p.lineTotal,
    };
  });
  let { data: insertedItems, error: itemsErr } = await admin
    .from('storefront_order_items')
    .insert(itemInserts)
    .select('*');
  if (itemsErr && /column .* does not exist|schema cache/i.test(itemsErr.message)) {
    for (const itemRow of itemInserts) delete itemRow.image_url;
    ({ data: insertedItems, error: itemsErr } = await admin
      .from('storefront_order_items')
      .insert(itemInserts)
      .select('*'));
  }
  if (itemsErr) {
    await admin.from('storefront_orders').delete().eq('id', orderRow.id);
    for (const r of reserved) {
      await admin
        .from('products')
        .update({ available_stock: r.prevStock })
        .eq('id', r.product.id)
        .eq('business_id', bizId);
    }
    throw new Error(itemsErr.message);
  }

  for (const p of prepared) {
    await admin.from('stock_movements').insert({
      business_id: bizId,
      product_id: p.product.id,
      movement_type: 'sale',
      quantity_delta: -p.quantity,
      balance_after: p.nextStock,
      reference_type: 'storefront_order',
      reference_id: orderRow.id,
      note: `Online Order ${orderCode} (${input.customerName.trim()})`,
    });
  }

  await admin.from('business_reminders').insert({
    business_id: bizId,
    title: `New online order ${orderCode} (₹${totalAmount.toLocaleString('en-IN')}) from ${input.customerName.trim()}`,
    category: 'General',
    due_date: nowIso.slice(0, 10),
    due_time: nowIso.slice(11, 16),
    source: 'manual',
  });

  return mapPgOrder(orderRow, insertedItems || []);
}

export async function dbFetchPublicStorefrontOrderStatus(
  slug: string,
  orderCode: string,
  phone?: string,
  token?: string
) {
  const admin = getSupabaseAdminClient();
  if (!admin) return null;
  const cleanCode = orderCode.trim().toUpperCase();
  const phoneDigits = String(phone || '').replace(/\D/g, '');
  const cleanToken = String(token || '').trim();
  if (!cleanCode || (!cleanToken && phoneDigits.length < 4)) return null;

  let { data: card } = await admin
    .from('business_cards')
    .select('*')
    .eq('public_slug', slug)
    .eq('is_published', true)
    .maybeSingle();
  if (!card) {
    const { data: bizBySlug } = await admin.from('businesses').select('id').eq('slug', slug).maybeSingle();
    if (bizBySlug?.id) {
      const res = await admin
        .from('business_cards')
        .select('*')
        .eq('business_id', bizBySlug.id)
        .eq('is_published', true)
        .maybeSingle();
      card = res.data || null;
    }
  }
  if (!card) return null;

  const { data: order } = await admin
    .from('storefront_orders')
    .select('*')
    .eq('business_id', card.business_id)
    .eq('order_code', cleanCode)
    .maybeSingle();
  if (!order) return null;

  let matched = false;
  if (cleanToken && order.tracking_token) {
    const a = crypto.createHash('sha256').update(cleanToken, 'utf8').digest();
    const b = crypto.createHash('sha256').update(String(order.tracking_token), 'utf8').digest();
    matched = crypto.timingSafeEqual(a, b);
  } else if (phoneDigits.length >= 4) {
    const storedDigits = String(order.customer_phone || '').replace(/\D/g, '');
    matched = storedDigits === phoneDigits || storedDigits.endsWith(phoneDigits.slice(-4));
  }
  if (!matched) return null;

  const [{ data: biz }, { data: items }] = await Promise.all([
    admin.from('businesses').select('*').eq('id', card.business_id).maybeSingle(),
    admin.from('storefront_order_items').select('*').eq('order_id', order.id),
  ]);

  const normalizedStatus =
    String(order.status || '').trim().toLowerCase() === 'confirmed' ? 'accepted' : order.status;

  return {
    orderCode: order.order_code,
    status: normalizedStatus,
    fulfillmentType: order.fulfillment_type,
    paymentMethod: order.payment_method,
    paymentStatus: order.payment_status || 'unpaid',
    subtotalAmount:
      order.subtotal_amount !== undefined && order.subtotal_amount !== null
        ? num(order.subtotal_amount)
        : num(order.total_amount),
    deliveryFee: num(order.delivery_fee, 0),
    totalAmount: num(order.total_amount),
    customerAddress: order.customer_address || '',
    landmark: order.landmark || '',
    deliveredAt: order.delivered_at || null,
    statusHistory: Array.isArray(order.status_history) ? order.status_history : [],
    items: (items || []).map((i) => ({
      productName: i.product_name,
      imageUrl: typeof i.image_url === 'string' ? i.image_url : '',
      quantity: num(i.quantity),
      unit: i.unit,
      unitPrice: num(i.unit_price),
      lineTotal: num(i.line_total),
    })),
    createdAt: order.created_at,
    updatedAt: order.updated_at,
    shopName: biz?.name || 'VyapaarVoice Store',
    shopPhone: card.contact_number || biz?.phone || '',
    shopWhatsapp: card.whatsapp_number || biz?.whatsapp_number || '',
  };
}

export async function dbUpdateOrderStatusWithDeps(params: {
  admin: SupabaseClient;
  user: User;
  biz: BusinessProfile;
  orderId: string;
  requestedStatus: StorefrontOrderStatus;
  note?: string;
  fetchSnapshot?: (user: User, businessId?: string) => Promise<BusinessWorkspaceSnapshot>;
}): Promise<BusinessWorkspaceSnapshot | null> {
  const { admin, user, biz, orderId, requestedStatus, note } = params;
  const loadSnapshot = params.fetchSnapshot ?? fetchWorkspaceSnapshot;
  const status = (
    String(requestedStatus).trim().toLowerCase() === 'confirmed' ? 'accepted' : requestedStatus
  ) as StorefrontOrderStatus;
  const userMeta = (user.user_metadata || {}) as Record<string, unknown>;
  const actorName =
    (typeof userMeta.full_name === 'string' && userMeta.full_name.trim()) ||
    user.email ||
    biz.ownerName ||
    'Shopkeeper';
  const cleanNote = note?.trim() || '';

  // Prefer single-transaction PostgreSQL RPC (migration 006) for authorization, row-locked transition & atomic invoice allocation
  const { data: rpcResult, error: rpcErr } = await admin.rpc('update_storefront_order_status_atomic', {
    p_business_id: biz.id,
    p_order_id: orderId,
    p_next_status: status,
    p_actor_user_id: user.id,
    p_actor_name: actorName,
    p_note: cleanNote,
  });

  if (!rpcErr && rpcResult && typeof rpcResult === 'object') {
    const resObj = rpcResult as { notFound?: boolean; noOp?: boolean; idempotent?: boolean; saleId?: string | null };
    if (resObj.notFound) return null;
    return loadSnapshot(user, biz.id);
  }
  if (rpcErr && !isPgMissingFunctionError(rpcErr)) {
    if (isPgAuthorizationError(rpcErr)) {
      throw new ForbiddenBusinessError(rpcErr.message || 'Forbidden: caller is not authorized for this business.');
    }
    const checkErr = mapPgCheckConstraintError(rpcErr, { status });
    if (checkErr) throw checkErr;
    throw new Error(rpcErr.message || 'Unable to update order status.');
  }

  // Resilient pre-migration-006 fallback with idempotent terminal retry, sale reuse, atomic invoice retry & rollback on failure
  const { data: order } = await admin
    .from('storefront_orders')
    .select('*')
    .eq('id', orderId)
    .eq('business_id', biz.id)
    .maybeSingle();
  if (!order) return null;

  const rawCurrent = String(order.status || '').trim().toLowerCase();
  const currentStatus = (rawCurrent === 'confirmed' ? 'accepted' : rawCurrent) as StorefrontOrderStatus;
  const existingOrderSaleId = (order.sale_id || order.sales_id || null) as string | null;

  const updateOrderRowSafe = async (patch: Record<string, unknown>) => {
    const attemptUpdate = async (candidate: Record<string, unknown>) =>
      admin.from('storefront_orders').update(candidate).eq('id', order.id).eq('business_id', biz.id);

    const nextPatch: Record<string, unknown> = { ...patch };
    const optionalCols = [
      'delivered_by_name',
      'delivered_by',
      'delivered_at',
      'status_history',
      'payment_status',
      'updated_at',
    ] as const;

    let { error } = await attemptUpdate(nextPatch);
    for (let attempt = 0; attempt < 8 && error; attempt += 1) {
      if (
        error.code !== '42703' &&
        error.code !== 'PGRST204' &&
        !/column .* does not exist|schema cache/i.test(error.message || '')
      ) {
        break;
      }
      const msg = error.message || '';
      if ('sale_id' in nextPatch && /sale_id/i.test(msg)) {
        nextPatch.sales_id = nextPatch.sale_id;
        delete nextPatch.sale_id;
        ({ error } = await attemptUpdate(nextPatch));
        continue;
      }
      let strippedAny = false;
      for (const col of optionalCols) {
        if (col in nextPatch && new RegExp(`\\b${col}\\b`, 'i').test(msg)) {
          delete nextPatch[col];
          strippedAny = true;
          break;
        }
      }
      if (!strippedAny && 'sales_id' in nextPatch && /sales_id/i.test(msg)) {
        delete nextPatch.sales_id;
        strippedAny = true;
      }
      if (!strippedAny) {
        // Unknown missing optional metadata column: strip lowest-priority metadata first without dropping delivered_at
        const fallbackOrder = ['delivered_by_name', 'delivered_by', 'status_history', 'payment_status', 'updated_at', 'delivered_at'];
        const toStrip = fallbackOrder.find((col) => col in nextPatch);
        if (!toStrip) break;
        delete nextPatch[toStrip];
      }
      ({ error } = await attemptUpdate(nextPatch));
    }
    return error || null;
  };

  if (currentStatus === status) {
    if ((status === 'completed' || status === 'delivered') && !existingOrderSaleId) {
      const orderSaleIdemKey = `storefront-order:${order.id}`;
      const safeOrderCodeFilter = String(order.order_code || '').replace(/"/g, '');
      const safeIdemFilter = orderSaleIdemKey.replace(/"/g, '');
      const { data: existingSale } = await admin
        .from('sales')
        .select('id, paid_amount, net_amount, status')
        .eq('business_id', biz.id)
        .or(
          `idempotency_key.eq."${safeIdemFilter}",notes.eq."Online Storefront Order ${safeOrderCodeFilter}",notes.like."Online Storefront Order ${safeOrderCodeFilter} (%"`
        )
        .limit(1)
        .maybeSingle();
      if (existingSale?.id) {
        const saleSettled =
          existingSale.status !== 'cancelled' && num(existingSale.paid_amount) >= num(existingSale.net_amount);
        const reconcileErr = await updateOrderRowSafe({
          sale_id: existingSale.id,
          ...(saleSettled ? { payment_status: 'paid' } : {}),
        });
        if (reconcileErr) {
          throw mapPgCheckConstraintError(reconcileErr, { status }) || new Error(reconcileErr.message);
        }
      }
    }
    return loadSnapshot(user, biz.id);
  }
  if (isTerminalOrderStatus(currentStatus)) {
    throw new Error(`Order ${order.order_code} is already finalized (${order.status}).`);
  }
  const fulfillmentType = order.fulfillment_type === 'delivery' ? 'delivery' : 'pickup';
  if (status === 'out_for_delivery' && fulfillmentType === 'pickup') {
    throw new Error(`Order ${order.order_code} is a pickup order and cannot be marked out for delivery.`);
  }
  if (status === 'delivered' && fulfillmentType === 'pickup') {
    throw new Error(`Order ${order.order_code} is a store pickup order and should be marked completed when picked up.`);
  }
  if (!canTransitionOrderStatus(currentStatus, status, fulfillmentType)) {
    throw new Error(`Cannot transition order ${order.order_code} from ${currentStatus} to ${status}.`);
  }

  const { data: orderItems } = await admin.from('storefront_order_items').select('*').eq('order_id', order.id);
  let linkedSaleId: string | null = existingOrderSaleId;
  let newlyCreatedSaleId: string | null = null;
  let paymentStatus = String(order.payment_status || 'unpaid');

  if (status === 'rejected' || status === 'cancelled') {
    for (const oi of orderItems || []) {
      if (oi.product_id) {
        const { data: prod } = await admin
          .from('products')
          .select('available_stock')
          .eq('id', oi.product_id)
          .eq('business_id', biz.id)
          .maybeSingle();
        if (prod) {
          const next = roundQty(num(prod.available_stock) + num(oi.quantity));
          const { error: prodUpdErr } = await admin
            .from('products')
            .update({ available_stock: next })
            .eq('id', oi.product_id)
            .eq('business_id', biz.id);
          if (prodUpdErr) {
            throw mapPgCheckConstraintError(prodUpdErr) || new Error(prodUpdErr.message);
          }
          const { error: smErr } = await admin.from('stock_movements').insert({
            business_id: biz.id,
            product_id: oi.product_id,
            movement_type: 'adjustment',
            quantity_delta: num(oi.quantity),
            balance_after: next,
            reference_type: 'storefront_order_restored',
            reference_id: order.id,
            note: `Restored stock from ${status} order ${order.order_code}`,
            created_by: user.id,
          });
          if (smErr) {
            throw mapPgCheckConstraintError(smErr) || new Error(smErr.message);
          }
        }
      }
    }
  } else if ((status === 'completed' || status === 'delivered') && !linkedSaleId) {
    const orderSaleIdemKey = `storefront-order:${order.id}`;

    // Reconcile any pre-existing sale created for this order (e.g. from retry or partial failure)
    const safeOrderCodeFilter = String(order.order_code || '').replace(/"/g, '');
    const safeIdemFilter = orderSaleIdemKey.replace(/"/g, '');
    const { data: existingOrderSale } = await admin
      .from('sales')
      .select('id, paid_amount, net_amount, status')
      .eq('business_id', biz.id)
      .or(
        `idempotency_key.eq."${safeIdemFilter}",notes.eq."Online Storefront Order ${safeOrderCodeFilter}",notes.like."Online Storefront Order ${safeOrderCodeFilter} (%"`
      )
      .limit(1)
      .maybeSingle();

    if (existingOrderSale?.id) {
      linkedSaleId = existingOrderSale.id as string;
      if (
        existingOrderSale.status !== 'cancelled' &&
        num(existingOrderSale.paid_amount) >= num(existingOrderSale.net_amount)
      ) {
        paymentStatus = 'paid';
      }
    } else {
      const customerId = await findOrCreateCustomerWithAdmin(
        admin,
        biz.id,
        order.customer_name,
        order.customer_phone || ''
      );
      const total = num(order.total_amount);
      let saleRow: Record<string, unknown> | null = null;
      let saleErr: PgErrorLike = null;

      for (let attempt = 0; attempt < 6; attempt += 1) {
        const invoiceNumber = await allocatePgInvoiceNumber(admin, biz.id, user.id, 'VV-ORD', attempt);
        const res = await admin
          .from('sales')
          .insert({
            business_id: biz.id,
            customer_id: customerId,
            invoice_number: invoiceNumber,
            sale_date: new Date().toISOString().slice(0, 10),
            gross_amount: total,
            discount_amount: 0,
            tax_amount: 0,
            net_amount: total,
            paid_amount: total,
            payment_mode: 'Cash',
            status: 'completed',
            source: 'manual',
            notes: `Online Storefront Order ${order.order_code}`,
            idempotency_key: orderSaleIdemKey,
            created_by: user.id,
          })
          .select('*')
          .single();

        if (!res.error && res.data) {
          saleRow = res.data as Record<string, unknown>;
          saleErr = null;
          break;
        }
        saleErr = res.error;
        if (isPgUniqueViolation(res.error, 'idempotency_key')) {
          const { data: winner } = await admin
            .from('sales')
            .select('id, paid_amount, net_amount, status')
            .eq('business_id', biz.id)
            .eq('idempotency_key', orderSaleIdemKey)
            .maybeSingle();
          if (winner?.id) {
            linkedSaleId = winner.id as string;
            if (winner.status !== 'cancelled' && num(winner.paid_amount) >= num(winner.net_amount)) {
              paymentStatus = 'paid';
            }
            saleErr = null;
            break;
          }
        }
        if (isPgUniqueViolation(res.error, 'invoice_number')) {
          continue;
        }
        break;
      }

      if (saleErr || (!saleRow && !linkedSaleId)) {
        throw mapPgCheckConstraintError(saleErr) || new Error(saleErr?.message || 'Unable to record order sale.');
      }

      if (saleRow) {
        linkedSaleId = saleRow.id as string;
        newlyCreatedSaleId = linkedSaleId;
        paymentStatus = 'paid';

        try {
          const { data: prodRows } = await admin
            .from('products')
            .select('id, purchase_price')
            .eq('business_id', biz.id);
          const costMap = new Map((prodRows || []).map((p) => [p.id as string, num(p.purchase_price)]));
          if ((orderItems || []).length > 0) {
            const { error: itemsErr } = await admin.from('sale_items').insert(
              (orderItems || []).map((oi) => ({
                business_id: biz.id,
                sale_id: linkedSaleId!,
                product_id: oi.product_id,
                product_name: oi.product_name,
                quantity: num(oi.quantity),
                returned_quantity: 0,
                unit: oi.unit || 'pcs',
                unit_price: num(oi.unit_price),
                cost_price_snapshot: oi.product_id ? costMap.get(oi.product_id) || 0 : 0,
                discount_amount: 0,
                line_total: num(oi.line_total),
              }))
            );
            if (itemsErr) {
              throw mapPgCheckConstraintError(itemsErr) || new Error(itemsErr.message);
            }
          }
          if (total > 0) {
            const { error: payErr } = await admin.from('payments').insert({
              business_id: biz.id,
              customer_id: customerId,
              sale_id: linkedSaleId,
              payment_direction: 'incoming',
              amount: total,
              payment_mode: 'Cash',
              payment_date: new Date().toISOString().slice(0, 10),
              reference_number: order.order_code,
              note: `Settlement for Online Order ${order.order_code}`,
              source: 'manual',
              idempotency_key: orderSaleIdemKey,
              created_by: user.id,
            });
            if (payErr && !isPgUniqueViolation(payErr, 'idempotency_key')) {
              throw mapPgCheckConstraintError(payErr) || new Error(payErr.message);
            }
          }
        } catch (err) {
          await Promise.resolve(
            admin.from('payments').delete().eq('sale_id', newlyCreatedSaleId).eq('business_id', biz.id)
          ).catch(() => {});
          await Promise.resolve(
            admin.from('sale_items').delete().eq('sale_id', newlyCreatedSaleId).eq('business_id', biz.id)
          ).catch(() => {});
          await Promise.resolve(
            admin.from('sales').delete().eq('id', newlyCreatedSaleId).eq('business_id', biz.id)
          ).catch(() => {});
          throw err;
        }
      }
    }
  } else if ((status === 'completed' || status === 'delivered') && linkedSaleId) {
    const { data: linkedSale } = await admin
      .from('sales')
      .select('id, paid_amount, net_amount, status')
      .eq('id', linkedSaleId)
      .eq('business_id', biz.id)
      .maybeSingle();
    if (linkedSale && linkedSale.status !== 'cancelled' && num(linkedSale.paid_amount) >= num(linkedSale.net_amount)) {
      paymentStatus = 'paid';
    }
  }

  const nowIso = new Date().toISOString();
  const prevHistory = Array.isArray(order.status_history) ? order.status_history : [];
  const nextHistory: StorefrontOrderStatusHistoryEntry[] = [
    ...prevHistory,
    {
      status,
      ...(cleanNote ? { note: cleanNote } : {}),
      changedAt: nowIso,
      actor: 'shopkeeper',
      actorName,
    },
  ];

  const orderUpdate: Record<string, unknown> = {
    status,
    sale_id: linkedSaleId,
    payment_status: paymentStatus,
    status_history: nextHistory,
    updated_at: nowIso,
    ...(status === 'delivered'
      ? {
          delivered_at: nowIso,
          delivered_by: user.id,
          delivered_by_name: actorName,
        }
      : {}),
  };
  const ordUpdErr = await updateOrderRowSafe(orderUpdate);
  if (ordUpdErr) {
    // Compensating rollback so failed status updates never leave orphaned sales rows
    if (newlyCreatedSaleId) {
      await Promise.resolve(
        admin.from('payments').delete().eq('sale_id', newlyCreatedSaleId).eq('business_id', biz.id)
      ).catch(() => {});
      await Promise.resolve(
        admin.from('sale_items').delete().eq('sale_id', newlyCreatedSaleId).eq('business_id', biz.id)
      ).catch(() => {});
      await Promise.resolve(
        admin.from('sales').delete().eq('id', newlyCreatedSaleId).eq('business_id', biz.id)
      ).catch(() => {});
    }
    const checkErr = mapPgCheckConstraintError(ordUpdErr, { status });
    if (checkErr) throw checkErr;
    throw new Error(ordUpdErr.message);
  }

  // Append to order_status_history when migration 002/005/006 is applied; skip only if table is absent pre-migration
  const { error: histErr } = await admin.from('order_status_history').insert({
    order_id: order.id,
    business_id: biz.id,
    status,
    note: cleanNote || '',
    actor: 'shopkeeper',
    changed_at: nowIso,
  });
  if (histErr && histErr.code !== '42P01' && !/could not find the table|relation .* does not exist/i.test(histErr.message)) {
    const checkErr = mapPgCheckConstraintError(histErr, { status });
    if (checkErr) throw checkErr;
  }

  await logAuditWithAdmin(admin, biz.id, user.id, 'storefront_order', order.id, `order.${status}`, null, {
    orderCode: order.order_code,
    status,
    note: cleanNote || undefined,
    ...(status === 'delivered' ? { deliveredAt: nowIso, deliveredBy: user.id } : {}),
  });
  return loadSnapshot(user, biz.id);
}

export async function dbUpdateOrderStatus(
  user: User,
  orderId: string,
  requestedStatus: StorefrontOrderStatus,
  requestedBusinessId?: string,
  note?: string
) {
  const admin = requireAdmin();
  const { business: biz } = await ensureUserBusiness(user, requestedBusinessId);
  return dbUpdateOrderStatusWithDeps({
    admin,
    user,
    biz,
    orderId,
    requestedStatus,
    note,
  });
}

// Web Push Subscriptions (Supabase)
export async function dbSavePushSubscription(
  user: User,
  sub: { endpoint: string; p256dh: string; auth: string; userAgent?: string; deviceLabel?: string },
  requestedBusinessId?: string
) {
  const admin = requireAdmin();
  const { business: biz } = await ensureUserBusiness(user, requestedBusinessId);
  const userAgent = (sub.userAgent || '').slice(0, 250);
  const deviceLabel = (sub.deviceLabel || deriveDeviceLabel(userAgent)).slice(0, 120);
  const payload: Record<string, unknown> = {
    business_id: biz.id,
    user_id: user.id,
    endpoint: sub.endpoint,
    p256dh: sub.p256dh,
    auth: sub.auth,
    user_agent: userAgent,
    device_label: deviceLabel,
    is_active: true,
    last_used_at: new Date().toISOString(),
  };
  let { error } = await admin.from('push_subscriptions').upsert(payload, { onConflict: 'endpoint' });
  if (error && /column .* does not exist|schema cache/i.test(error.message)) {
    delete payload.device_label;
    delete payload.is_active;
    delete payload.last_used_at;
    ({ error } = await admin.from('push_subscriptions').upsert(payload, { onConflict: 'endpoint' }));
  }
  if (error && !/does not exist/i.test(error.message)) {
    throw new Error(error.message);
  }
  return biz.id;
}

export async function dbRemovePushSubscription(endpoint: string) {
  const admin = getSupabaseAdminClient();
  if (!admin) return;
  await admin.from('push_subscriptions').delete().eq('endpoint', endpoint);
}

export async function dbListPushSubscriptionsForBusiness(businessId: string) {
  const admin = getSupabaseAdminClient();
  if (!admin) return [];
  const { data, error } = await admin
    .from('push_subscriptions')
    .select('endpoint, p256dh, auth')
    .eq('business_id', businessId);
  if (error || !data) return [];
  return data;
}

export async function dbListPushSubscriptionDevices(
  user: User,
  requestedBusinessId?: string
): Promise<PushSubscriptionDevice[]> {
  const admin = requireAdmin();
  const { business: biz } = await ensureUserBusiness(user, requestedBusinessId);
  const { data, error } = await admin
    .from('push_subscriptions')
    .select('*')
    .eq('business_id', biz.id)
    .order('updated_at', { ascending: false });
  if (error || !data) return [];
  return data
    .filter((row) => !row.user_id || row.user_id === user.id)
    .map((row) => ({
      id: String(row.id),
      businessId: String(row.business_id),
      userId: row.user_id ? String(row.user_id) : null,
      endpoint: String(row.endpoint),
      userAgent: String(row.user_agent || ''),
      deviceLabel: String(row.device_label || deriveDeviceLabel(String(row.user_agent || ''))),
      createdAt: String(row.created_at),
      lastUsedAt: row.last_used_at ? String(row.last_used_at) : null,
      isActive: row.is_active !== false,
    }));
}

export async function dbRemovePushSubscriptionById(
  user: User,
  subscriptionId: string,
  requestedBusinessId?: string
): Promise<boolean> {
  const admin = requireAdmin();
  const { business: biz } = await ensureUserBusiness(user, requestedBusinessId);
  const { data: row } = await admin
    .from('push_subscriptions')
    .select('id, user_id')
    .eq('id', subscriptionId)
    .eq('business_id', biz.id)
    .maybeSingle();
  if (!row) return false;
  if (row.user_id && row.user_id !== user.id) return false;
  await admin.from('push_subscriptions').delete().eq('id', subscriptionId).eq('business_id', biz.id);
  return true;
}

export async function dbListBusinessRecipientUserIds(businessId: string): Promise<string[]> {
  const admin = getSupabaseAdminClient();
  if (!admin) return [];
  const [{ data: biz }, { data: members }] = await Promise.all([
    admin.from('businesses').select('owner_id').eq('id', businessId).maybeSingle(),
    admin.from('business_members').select('user_id').eq('business_id', businessId),
  ]);
  const ids = new Set<string>();
  if (biz?.owner_id) ids.add(String(biz.owner_id));
  for (const m of members || []) {
    if (m.user_id) ids.add(String(m.user_id));
  }
  return [...ids];
}

export interface CreateAppNotificationInput {
  businessId: string;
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
  deliveryStatus?: NotificationDeliveryStatus;
  metadata?: Record<string, unknown>;
}

export interface ListNotificationsOptions {
  status?: 'all' | 'unread' | 'read';
  category?: string;
  search?: string;
  since?: string;
  limit?: number;
}

function mapPgNotification(row: Record<string, unknown>): AppNotificationRecord {
  return {
    id: String(row.id),
    userId: String(row.user_id),
    businessId: String(row.business_id),
    eventType: String(row.event_type),
    eventKey: String(row.event_key),
    category: (row.category || 'system') as NotificationCategory,
    title: String(row.title),
    description: String(row.description || ''),
    relatedRecordId: row.related_record_id ? String(row.related_record_id) : null,
    relatedRecordType: row.related_record_type ? String(row.related_record_type) : null,
    targetModule: (row.target_module || 'overview') as AppModuleId,
    priority: (row.priority === 'high' || row.priority === 'low' ? row.priority : 'normal') as NotificationPriority,
    isRead: Boolean(row.is_read),
    createdAt: String(row.created_at),
    readAt: row.read_at ? String(row.read_at) : null,
    deliveryStatus: (row.delivery_status === 'push_sent' || row.delivery_status === 'push_failed'
      ? row.delivery_status
      : 'in_app') as NotificationDeliveryStatus,
    metadata:
      row.metadata && typeof row.metadata === 'object' && !Array.isArray(row.metadata)
        ? (row.metadata as Record<string, unknown>)
        : {},
  };
}

export async function dbListNotifications(
  user: User,
  options: ListNotificationsOptions = {},
  requestedBusinessId?: string
): Promise<{ notifications: AppNotificationRecord[]; unreadCount: number }> {
  const admin = requireAdmin();
  const { business: biz } = await ensureUserBusiness(user, requestedBusinessId);
  const limit = Math.max(1, Math.min(200, Number(options.limit || 100)));

  const { data: unreadCountRows, error: unreadErr } = await admin
    .from('app_notifications')
    .select('id', { count: 'exact', head: true })
    .eq('business_id', biz.id)
    .eq('user_id', user.id)
    .eq('is_read', false);
  if (unreadErr && /schema cache|does not exist/i.test(unreadErr.message)) {
    return { notifications: [], unreadCount: 0 };
  }

  let query = admin
    .from('app_notifications')
    .select('*')
    .eq('business_id', biz.id)
    .eq('user_id', user.id)
    .order('created_at', { ascending: false })
    .limit(limit);

  if (options.status === 'unread') query = query.eq('is_read', false);
  else if (options.status === 'read') query = query.eq('is_read', true);
  if (options.category && options.category !== 'all') query = query.eq('category', options.category);
  if (options.since) query = query.gt('created_at', options.since);

  const { data: rows, error } = await query;
  if (error) {
    if (/schema cache|does not exist/i.test(error.message)) {
      return { notifications: [], unreadCount: 0 };
    }
    throw new Error(error.message);
  }

  let mapped = (rows || []).map((r) => mapPgNotification(r as Record<string, unknown>));
  const searchTerm = (options.search || '').trim().toLowerCase();
  if (searchTerm) {
    mapped = mapped.filter(
      (n) =>
        n.title.toLowerCase().includes(searchTerm) ||
        n.description.toLowerCase().includes(searchTerm) ||
        n.category.toLowerCase().includes(searchTerm)
    );
  }

  const { count } = await admin
    .from('app_notifications')
    .select('id', { count: 'exact', head: true })
    .eq('business_id', biz.id)
    .eq('user_id', user.id)
    .eq('is_read', false);
  void unreadCountRows;

  return {
    notifications: mapped,
    unreadCount: count ?? mapped.filter((n) => !n.isRead).length,
  };
}

export async function dbCreateNotification(
  input: CreateAppNotificationInput
): Promise<{ notification: AppNotificationRecord; created: boolean }> {
  const admin = requireAdmin();
  const { data: existing } = await admin
    .from('app_notifications')
    .select('*')
    .eq('business_id', input.businessId)
    .eq('user_id', input.userId)
    .eq('event_key', input.eventKey)
    .maybeSingle();

  if (existing) {
    return {
      notification: mapPgNotification(existing as Record<string, unknown>),
      created: false,
    };
  }

  const { data: inserted, error } = await admin
    .from('app_notifications')
    .insert({
      business_id: input.businessId,
      user_id: input.userId,
      event_type: input.eventType,
      event_key: input.eventKey,
      category: input.category,
      title: input.title,
      description: input.description,
      related_record_id: input.relatedRecordId || null,
      related_record_type: input.relatedRecordType || null,
      target_module: input.targetModule,
      priority: input.priority,
      is_read: false,
      delivery_status: input.deliveryStatus || 'in_app',
      metadata: input.metadata || {},
    })
    .select('*')
    .single();

  if (error) {
    if (error.code === '23505') {
      const { data: dupRow } = await admin
        .from('app_notifications')
        .select('*')
        .eq('business_id', input.businessId)
        .eq('user_id', input.userId)
        .eq('event_key', input.eventKey)
        .maybeSingle();
      if (dupRow) {
        return {
          notification: mapPgNotification(dupRow as Record<string, unknown>),
          created: false,
        };
      }
    }
    throw new Error(error.message);
  }

  return {
    notification: mapPgNotification(inserted as Record<string, unknown>),
    created: true,
  };
}

export async function dbUpdateNotificationDeliveryStatus(
  notificationId: string,
  status: NotificationDeliveryStatus
): Promise<void> {
  const admin = getSupabaseAdminClient();
  if (!admin) return;
  await admin.from('app_notifications').update({ delivery_status: status }).eq('id', notificationId);
}

export async function dbMarkNotificationRead(
  user: User,
  notificationId: string,
  requestedBusinessId?: string
): Promise<AppNotificationRecord | null> {
  const admin = requireAdmin();
  const { business: biz } = await ensureUserBusiness(user, requestedBusinessId);
  const nowIso = new Date().toISOString();
  const { data, error } = await admin
    .from('app_notifications')
    .update({ is_read: true, read_at: nowIso })
    .eq('id', notificationId)
    .eq('business_id', biz.id)
    .eq('user_id', user.id)
    .select('*')
    .maybeSingle();
  if (error) {
    if (/schema cache|does not exist/i.test(error.message)) return null;
    throw new Error(error.message);
  }
  return data ? mapPgNotification(data as Record<string, unknown>) : null;
}

export async function dbMarkAllNotificationsRead(
  user: User,
  requestedBusinessId?: string
): Promise<{ updatedCount: number }> {
  const admin = requireAdmin();
  const { business: biz } = await ensureUserBusiness(user, requestedBusinessId);
  const nowIso = new Date().toISOString();
  const { data, error } = await admin
    .from('app_notifications')
    .update({ is_read: true, read_at: nowIso })
    .eq('business_id', biz.id)
    .eq('user_id', user.id)
    .eq('is_read', false)
    .select('id');
  if (error) {
    if (/schema cache|does not exist/i.test(error.message)) return { updatedCount: 0 };
    throw new Error(error.message);
  }
  return { updatedCount: (data || []).length };
}

export async function dbDeleteNotification(
  user: User,
  notificationId: string,
  requestedBusinessId?: string
): Promise<boolean> {
  const admin = requireAdmin();
  const { business: biz } = await ensureUserBusiness(user, requestedBusinessId);
  const { data, error } = await admin
    .from('app_notifications')
    .delete()
    .eq('id', notificationId)
    .eq('business_id', biz.id)
    .eq('user_id', user.id)
    .select('id');
  if (error) {
    if (/schema cache|does not exist/i.test(error.message)) return false;
    throw new Error(error.message);
  }
  return (data || []).length > 0;
}

export async function dbGetNotificationPreferencesForRecipient(
  userId: string,
  businessId: string
): Promise<NotificationPreferences> {
  const admin = getSupabaseAdminClient();
  if (!admin) return buildDefaultNotificationPreferences(userId, businessId);
  const { data, error } = await admin
    .from('notification_preferences')
    .select('*')
    .eq('business_id', businessId)
    .eq('user_id', userId)
    .maybeSingle();
  if (error || !data) {
    return buildDefaultNotificationPreferences(userId, businessId);
  }
  return normalizeNotificationPreferences(
    {
      userId: String(data.user_id),
      businessId: String(data.business_id),
      onboardingStatus: data.onboarding_status as NotificationPreferences['onboardingStatus'],
      soundEnabled: Boolean(data.sound_enabled),
      volume: num(data.volume, 80),
      soundCategories: data.sound_categories as NotificationPreferences['soundCategories'],
      categoryToggles: data.category_toggles as NotificationPreferences['categoryToggles'],
      lowStockThresholdOverride:
        data.low_stock_threshold_override !== null && data.low_stock_threshold_override !== undefined
          ? num(data.low_stock_threshold_override)
          : null,
      updatedAt: String(data.updated_at || new Date().toISOString()),
    },
    userId,
    businessId
  );
}

export async function dbGetNotificationPreferences(
  user: User,
  requestedBusinessId?: string
): Promise<NotificationPreferences> {
  const { business: biz } = await ensureUserBusiness(user, requestedBusinessId);
  return dbGetNotificationPreferencesForRecipient(user.id, biz.id);
}

export async function dbUpsertNotificationPreferences(
  user: User,
  patch: Partial<NotificationPreferences>,
  requestedBusinessId?: string
): Promise<NotificationPreferences> {
  const admin = requireAdmin();
  const { business: biz } = await ensureUserBusiness(user, requestedBusinessId);
  const current = await dbGetNotificationPreferencesForRecipient(user.id, biz.id);
  const merged = normalizeNotificationPreferences(
    {
      ...current,
      ...patch,
      soundCategories: { ...current.soundCategories, ...(patch.soundCategories || {}) },
      categoryToggles: { ...current.categoryToggles, ...(patch.categoryToggles || {}) },
      updatedAt: new Date().toISOString(),
    },
    user.id,
    biz.id
  );

  const { error } = await admin.from('notification_preferences').upsert(
    {
      business_id: biz.id,
      user_id: user.id,
      onboarding_status: merged.onboardingStatus,
      sound_enabled: merged.soundEnabled,
      volume: merged.volume,
      sound_categories: merged.soundCategories,
      category_toggles: merged.categoryToggles,
      low_stock_threshold_override: merged.lowStockThresholdOverride ?? null,
    },
    { onConflict: 'business_id,user_id' }
  );

  if (error && !/schema cache|does not exist/i.test(error.message)) {
    throw new Error(error.message);
  }
  return merged;
}

export async function dbListDuePushJobs() {
  const admin = getSupabaseAdminClient();
  if (!admin) return [];
  const { data: subs, error } = await admin
    .from('push_subscriptions')
    .select('business_id, endpoint, p256dh, auth');
  if (error || !subs || subs.length === 0) return [];

  const subsByBiz = new Map<string, Array<{ endpoint: string; p256dh: string; auth: string }>>();
  for (const s of subs) {
    const arr = subsByBiz.get(s.business_id) || [];
    arr.push({ endpoint: s.endpoint, p256dh: s.p256dh, auth: s.auth });
    subsByBiz.set(s.business_id, arr);
  }
  const bizIds = [...subsByBiz.keys()];
  const [{ data: bizRows }, { data: remRows }] = await Promise.all([
    admin.from('businesses').select('id, name').in('id', bizIds),
    admin.from('business_reminders').select('*').in('business_id', bizIds).eq('is_completed', false),
  ]);
  const nameMap = new Map((bizRows || []).map((b) => [b.id as string, b.name as string]));
  const remMap = new Map<string, BusinessReminderRecord[]>();
  for (const r of remRows || []) {
    const arr = remMap.get(r.business_id) || [];
    arr.push({
      id: r.id,
      businessId: r.business_id,
      title: r.title,
      category: r.category,
      dueDate: r.due_date,
      dueTime: r.due_time || undefined,
      customerId: r.customer_id,
      isCompleted: Boolean(r.is_completed),
      source: r.source,
      createdAt: r.created_at,
    });
    remMap.set(r.business_id, arr);
  }

  return bizIds.map((businessId) => ({
    businessId,
    businessName: nameMap.get(businessId) || 'VyapaarVoice',
    reminders: remMap.get(businessId) || [],
    subscriptions: subsByBiz.get(businessId) || [],
    onExpired: async (endpoint: string) => {
      await dbRemovePushSubscription(endpoint);
    },
  }));
}

export async function dbListProductsForBusiness(businessId: string): Promise<ProductRecord[]> {
  const admin = getSupabaseAdminClient();
  if (!admin) return [];
  const { data, error } = await admin
    .from('products')
    .select('*')
    .eq('business_id', businessId);
  if (error || !data) return [];
  return data.map((p) => {
    const rawAdditional = Array.isArray(p.additional_images)
      ? p.additional_images.filter((x: unknown): x is string => typeof x === 'string')
      : [];
    const resolvedImg = resolveProductPrimaryImage({
      imageUrl: typeof p.image_url === 'string' ? p.image_url : '',
      imageSource: (typeof p.image_source === 'string'
        ? p.image_source
        : undefined) as ProductRecord['imageSource'],
      additionalImages: rawAdditional,
    });
    return {
      id: p.id,
      businessId: p.business_id,
      name: p.name,
      brand: typeof p.brand === 'string' ? p.brand : '',
      sku: typeof p.sku === 'string' ? p.sku : '',
      barcode: typeof p.barcode === 'string' ? p.barcode : '',
      aliases: Array.isArray(p.aliases) ? p.aliases : [],
      category: p.category || 'General Groceries',
      unit: p.unit || 'pcs',
      purchasePrice: num(p.purchase_price),
      sellingPrice: num(p.selling_price),
      originalPrice: p.original_price !== null && p.original_price !== undefined ? num(p.original_price) : undefined,
      openingStock: num(p.opening_stock),
      availableStock: num(p.available_stock),
      minStockLevel: num(p.min_stock_level),
      isActive: p.is_active !== false,
      description: typeof p.description === 'string' ? p.description : '',
      imageUrl: resolvedImg.url,
      imageSource: resolvedImg.source,
      additionalImages: rawAdditional,
      showInStorefront: p.show_in_storefront !== false,
      availableForOrdering: p.available_for_ordering !== false,
      updatedAt: p.updated_at,
    };
  });
}

