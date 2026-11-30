import type {
  StorefrontOrderItemRecord,
  StorefrontOrderRecord,
} from './types.ts';

export interface PreviewStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface StorefrontCheckoutValidationInput {
  itemCount: number;
  customerName: string;
  customerPhone: string;
  customerEmail?: string;
  fulfillmentType: 'pickup' | 'delivery';
  customerAddress?: string;
  allowPickup?: boolean;
  allowDelivery?: boolean;
}

export interface PreviewCartLineInput {
  productId: string;
  productName: string;
  imageUrl?: string;
  quantity: number;
  unit: string;
  unitPrice: number;
  lineTotal: number;
}

export interface BuildDraftPreviewTestOrderInput {
  slug: string;
  businessId: string;
  customerName: string;
  customerPhone: string;
  customerEmail?: string;
  customerAddress?: string;
  landmark?: string;
  fulfillmentType: 'pickup' | 'delivery';
  paymentMethod: 'cash_on_pickup' | 'pay_at_store' | 'cash_on_delivery';
  notes?: string;
  deliveryFee?: number;
  items: PreviewCartLineInput[];
  nowIso?: string;
  randomSuffix?: string;
}

export function getPreviewTestOrdersStorageKey(slug: string): string {
  const normalized = String(slug || 'store')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '-');
  return `vv_preview_test_orders_${normalized || 'store'}`;
}

export function validateStorefrontCheckoutInput(
  input: StorefrontCheckoutValidationInput
): string | null {
  if (!Number.isFinite(input.itemCount) || input.itemCount <= 0) {
    return 'Add at least one available item to your cart.';
  }
  if (input.fulfillmentType === 'pickup' && input.allowPickup === false) {
    return 'Store pickup is currently disabled for this storefront.';
  }
  if (input.fulfillmentType === 'delivery' && input.allowDelivery === false) {
    return 'Home delivery is currently disabled for this storefront.';
  }
  if (String(input.customerName || '').trim().length < 2) {
    return 'Please enter your full name.';
  }
  const phoneDigits = String(input.customerPhone || '').replace(/\D/g, '');
  if (phoneDigits.length < 6 || phoneDigits.length > 15) {
    return 'Please enter a valid mobile number.';
  }
  const email = String(input.customerEmail || '').trim();
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return 'Please enter a valid email address or leave it blank.';
  }
  if (
    input.fulfillmentType === 'delivery' &&
    String(input.customerAddress || '').trim().length < 4
  ) {
    return 'Please enter your complete delivery address.';
  }
  return null;
}

export function isPreviewTestOrderCode(orderCode?: string | null): boolean {
  return String(orderCode || '')
    .trim()
    .toUpperCase()
    .startsWith('TEST-ORD-');
}

export function isPreviewTestOrder(order?: Pick<StorefrontOrderRecord, 'id' | 'orderCode'> | null): boolean {
  if (!order) return false;
  return (
    isPreviewTestOrderCode(order.orderCode) ||
    String(order.id || '').startsWith('test_ord_')
  );
}

export function buildDraftPreviewTestOrder(
  input: BuildDraftPreviewTestOrderInput
): StorefrontOrderRecord {
  const nowIso = input.nowIso || new Date().toISOString();
  const suffixRaw =
    input.randomSuffix ||
    String(Math.floor(100000 + Math.random() * 900000));
  const suffix = suffixRaw.replace(/[^A-Za-z0-9]/g, '').toUpperCase().slice(0, 8) || '100001';
  const orderId = `test_ord_${Date.now()}_${suffix.toLowerCase()}`;
  const orderCode = `TEST-ORD-${suffix}`;
  const trackingToken = `test-preview-${suffix.toLowerCase()}`;

  const orderItems: StorefrontOrderItemRecord[] = input.items.map((item, idx) => {
    const qty = Math.max(0.01, Math.round(Number(item.quantity || 0) * 100) / 100);
    const unitPrice = Math.max(0, Math.round(Number(item.unitPrice || 0) * 100) / 100);
    const lineTotal = Math.round(qty * unitPrice * 100) / 100;
    return {
      id: `${orderId}_item_${idx + 1}`,
      orderId,
      productId: item.productId,
      productName: item.productName,
      imageUrl: item.imageUrl,
      quantity: qty,
      unit: item.unit || 'pcs',
      unitPrice,
      lineTotal,
    };
  });

  const subtotalAmount =
    Math.round(orderItems.reduce((sum, item) => sum + item.lineTotal, 0) * 100) / 100;
  const deliveryFee =
    input.fulfillmentType === 'delivery'
      ? Math.max(0, Math.round(Number(input.deliveryFee || 0) * 100) / 100)
      : 0;
  const totalAmount = Math.round((subtotalAmount + deliveryFee) * 100) / 100;

  return {
    id: orderId,
    businessId: input.businessId,
    orderCode,
    customerName: input.customerName.trim(),
    customerPhone: input.customerPhone.trim(),
    customerEmail: input.customerEmail?.trim() || undefined,
    customerAddress:
      input.fulfillmentType === 'delivery'
        ? (input.customerAddress || '').trim()
        : '',
    landmark:
      input.fulfillmentType === 'delivery' && input.landmark?.trim()
        ? input.landmark.trim()
        : undefined,
    fulfillmentType: input.fulfillmentType,
    paymentMethod: input.paymentMethod,
    paymentStatus: 'unpaid',
    notes: (input.notes || '').trim(),
    status: 'pending',
    subtotalAmount,
    deliveryFee,
    totalAmount,
    saleId: null,
    trackingToken,
    statusHistory: [
      {
        status: 'pending',
        note: 'Draft Preview Test Order (isolated — not written to live database or inventory)',
        changedAt: nowIso,
        actor: 'preview_simulation',
        actorName: 'Owner Draft Preview',
      },
    ],
    items: orderItems,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
}

function resolveDefaultStorage(storage?: PreviewStorageLike | null): PreviewStorageLike | null {
  if (storage) return storage;
  if (typeof window !== 'undefined' && window.sessionStorage) {
    return window.sessionStorage;
  }
  return null;
}

export function loadPreviewTestOrders(
  slug: string,
  storage?: PreviewStorageLike | null
): StorefrontOrderRecord[] {
  const target = resolveDefaultStorage(storage);
  if (!target) return [];
  try {
    const raw = target.getItem(getPreviewTestOrdersStorageKey(slug));
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as StorefrontOrderRecord[]) : [];
  } catch {
    return [];
  }
}

export function savePreviewTestOrder(
  slug: string,
  order: StorefrontOrderRecord,
  storage?: PreviewStorageLike | null
): StorefrontOrderRecord[] {
  const existing = loadPreviewTestOrders(slug, storage).filter(
    (item) => item.orderCode.toUpperCase() !== order.orderCode.toUpperCase()
  );
  const next = [order, ...existing].slice(0, 20);
  const target = resolveDefaultStorage(storage);
  if (target) {
    try {
      target.setItem(getPreviewTestOrdersStorageKey(slug), JSON.stringify(next));
    } catch {
      // Ignore storage quota issues cleanly
    }
  }
  return next;
}

export function findPreviewTestOrder(
  slug: string,
  orderCode: string,
  phone?: string,
  token?: string,
  storage?: PreviewStorageLike | null
): StorefrontOrderRecord | null {
  const normalizedCode = String(orderCode || '').trim().toUpperCase();
  if (!normalizedCode) return null;
  const list = loadPreviewTestOrders(slug, storage);
  const matched = list.find((item) => item.orderCode.toUpperCase() === normalizedCode);
  if (!matched) return null;

  const cleanToken = String(token || '').trim();
  if (cleanToken) {
    return matched.trackingToken === cleanToken ? matched : null;
  }

  const queryDigits = String(phone || '').replace(/\D/g, '');
  if (queryDigits.length < 4) return null;
  const orderDigits = String(matched.customerPhone || '').replace(/\D/g, '');
  const tail = queryDigits.slice(-4);
  return orderDigits.endsWith(tail) || orderDigits.includes(queryDigits) ? matched : null;
}

export function clearPreviewTestOrders(
  slug: string,
  storage?: PreviewStorageLike | null
): void {
  const target = resolveDefaultStorage(storage);
  if (!target) return;
  try {
    target.removeItem(getPreviewTestOrdersStorageKey(slug));
  } catch {
    // Ignore storage cleanup errors
  }
}
