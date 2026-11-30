import type { StorefrontOrderStatus } from './types.ts';

export const ALLOWED_ORDER_TRANSITIONS: Record<StorefrontOrderStatus, StorefrontOrderStatus[]> = {
  pending: ['accepted', 'preparing', 'ready', 'out_for_delivery', 'completed', 'rejected', 'cancelled'],
  accepted: ['preparing', 'ready', 'out_for_delivery', 'completed', 'rejected', 'cancelled'],
  preparing: ['ready', 'out_for_delivery', 'completed', 'cancelled'],
  ready: ['out_for_delivery', 'delivered', 'completed', 'cancelled'],
  out_for_delivery: ['delivered', 'cancelled'],
  delivered: [],
  completed: [],
  rejected: [],
  cancelled: [],
};

export const ORDER_STATUS_LABELS: Record<StorefrontOrderStatus, string> = {
  pending: 'Pending Confirmation',
  accepted: 'Accepted',
  preparing: 'Preparing Order',
  ready: 'Ready for Handover',
  out_for_delivery: 'Out for Delivery',
  delivered: 'Delivered',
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
  'delivered',
];

export function isTerminalOrderStatus(status: StorefrontOrderStatus): boolean {
  return status === 'delivered' || status === 'completed' || status === 'rejected' || status === 'cancelled';
}

export function canTransitionOrderStatus(
  from: StorefrontOrderStatus,
  to: StorefrontOrderStatus,
  fulfillmentType?: 'pickup' | 'delivery'
): boolean {
  if (from === to) return false;
  if (isTerminalOrderStatus(from)) return false;
  const allowed = ALLOWED_ORDER_TRANSITIONS[from] || [];
  if (!allowed.includes(to)) return false;

  if (fulfillmentType === 'pickup') {
    if (to === 'out_for_delivery' || to === 'delivered') {
      return false;
    }
  } else if (fulfillmentType === 'delivery') {
    if (to === 'completed') {
      return false;
    }
  }
  return true;
}

export function getNextAllowedStatuses(
  from: StorefrontOrderStatus,
  fulfillmentType?: 'pickup' | 'delivery'
): StorefrontOrderStatus[] {
  const allowed = ALLOWED_ORDER_TRANSITIONS[from] || [];
  return allowed.filter((st) => canTransitionOrderStatus(from, st, fulfillmentType));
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
