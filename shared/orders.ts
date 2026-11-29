import type { StorefrontOrderStatus } from './types.ts';

export const ALLOWED_ORDER_TRANSITIONS: Record<StorefrontOrderStatus, StorefrontOrderStatus[]> = {
  pending: ['accepted', 'rejected', 'cancelled'],
  accepted: ['preparing', 'ready', 'cancelled'],
  preparing: ['ready', 'cancelled'],
  ready: ['out_for_delivery', 'completed', 'cancelled'],
  out_for_delivery: ['completed', 'cancelled'],
  completed: [],
  rejected: [],
  cancelled: [],
};

export const ORDER_STATUS_LABELS: Record<StorefrontOrderStatus, string> = {
  pending: 'Pending Confirmation',
  accepted: 'Accepted',
  preparing: 'Preparing Order',
  ready: 'Ready for Pickup / Dispatch',
  out_for_delivery: 'Out for Delivery',
  completed: 'Completed',
  rejected: 'Rejected',
  cancelled: 'Cancelled',
};

export const ORDER_PROGRESS_STEPS_PICKUP: StorefrontOrderStatus[] = [
  'pending',
  'accepted',
  'preparing',
  'ready',
  'completed',
];

export const ORDER_PROGRESS_STEPS_DELIVERY: StorefrontOrderStatus[] = [
  'pending',
  'accepted',
  'preparing',
  'ready',
  'out_for_delivery',
  'completed',
];

export function canTransitionOrderStatus(
  from: StorefrontOrderStatus,
  to: StorefrontOrderStatus,
  fulfillmentType?: 'pickup' | 'delivery'
): boolean {
  if (from === to) return false;
  const allowed = ALLOWED_ORDER_TRANSITIONS[from] || [];
  if (!allowed.includes(to)) return false;
  if (to === 'out_for_delivery' && fulfillmentType === 'pickup') {
    return false;
  }
  return true;
}

export function getNextAllowedStatuses(
  from: StorefrontOrderStatus,
  fulfillmentType?: 'pickup' | 'delivery'
): StorefrontOrderStatus[] {
  const allowed = ALLOWED_ORDER_TRANSITIONS[from] || [];
  if (fulfillmentType === 'pickup') {
    return allowed.filter((st) => st !== 'out_for_delivery');
  }
  return allowed;
}

export const STORE_CATEGORY_PRESETS: string[] = [
  'Groceries',
  'Fruits',
  'Vegetables',
  'Dairy',
  'Snacks',
  'Beverages',
  'Personal Care',
  'Household Products',
  'Grains & Staples',
  'General Groceries',
];

export const PRODUCT_UNIT_OPTIONS: string[] = [
  'pcs',
  'kg',
  'gram',
  'litre',
  'ml',
  'pkt',
  'box',
  'bottle',
  'dozen',
  'bag',
];
