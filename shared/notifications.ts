import type {
  AppModuleId,
  NotificationCategory,
  NotificationPreferences,
  NotificationSoundCategories,
} from './types.ts';

export const ALL_NOTIFICATION_CATEGORIES: NotificationCategory[] = [
  'orders',
  'payments',
  'reminders',
  'inventory',
  'sales',
  'expenses',
  'credit',
  'accounting',
  'feedback',
  'ai_insights',
  'system',
];

export const DEFAULT_SOUND_CATEGORIES: NotificationSoundCategories = {
  orders: true,
  payments: true,
  reminders: true,
  inventory: true,
};

export const DEFAULT_CATEGORY_TOGGLES: Record<NotificationCategory, boolean> = {
  orders: true,
  payments: true,
  reminders: true,
  inventory: true,
  sales: true,
  expenses: true,
  credit: true,
  accounting: true,
  feedback: true,
  ai_insights: true,
  system: true,
};

export const NOTIFICATION_CATEGORY_META: Record<
  NotificationCategory,
  { label: string; description: string; defaultModule: AppModuleId }
> = {
  orders: {
    label: 'Online Orders',
    description: 'New storefront orders, confirmations, status updates & cancellations',
    defaultModule: 'orders',
  },
  payments: {
    label: 'Payments & Settlements',
    description: 'Customer payments received, invoice settlements & refunds',
    defaultModule: 'payments',
  },
  reminders: {
    label: 'Reminders & Schedules',
    description: 'Due payment, supplier, stock & custom business reminders',
    defaultModule: 'reminders',
  },
  inventory: {
    label: 'Inventory & Stock Alerts',
    description: 'Low-stock warnings, out-of-stock alerts & stock replenishment',
    defaultModule: 'inventory',
  },
  sales: {
    label: 'Sales & Returns',
    description: 'New counter/voice sales, cancelled invoices & sales returns',
    defaultModule: 'sales',
  },
  expenses: {
    label: 'Expenses & Outflows',
    description: 'Recorded shop expenses & unusually high expense alerts',
    defaultModule: 'expenses',
  },
  credit: {
    label: 'Customers & Udhaar',
    description: 'New customers, Udhaar credit issued & overdue balances',
    defaultModule: 'udhaar',
  },
  accounting: {
    label: 'Accounting & Audit Alerts',
    description: 'Ledger mismatches, audit issues & automated error resolutions',
    defaultModule: 'error_detector',
  },
  feedback: {
    label: 'Support & Feedback',
    description: 'Submitted tickets, issue reports & support team replies',
    defaultModule: 'feedback',
  },
  ai_insights: {
    label: 'AI Co-Pilot & Insights',
    description: 'Daily AI business briefings & strategic analysis completion',
    defaultModule: 'insights',
  },
  system: {
    label: 'System & Security',
    description: 'Device connections, test alerts & account configuration updates',
    defaultModule: 'settings',
  },
};

export function buildDefaultNotificationPreferences(
  userId: string,
  businessId: string
): NotificationPreferences {
  return {
    userId,
    businessId,
    onboardingStatus: 'pending',
    soundEnabled: true,
    volume: 80,
    soundCategories: { ...DEFAULT_SOUND_CATEGORIES },
    categoryToggles: { ...DEFAULT_CATEGORY_TOGGLES },
    lowStockThresholdOverride: null,
    updatedAt: new Date().toISOString(),
  };
}

export function normalizeNotificationPreferences(
  raw: Partial<NotificationPreferences> | null | undefined,
  userId: string,
  businessId: string
): NotificationPreferences {
  const base = buildDefaultNotificationPreferences(userId, businessId);
  if (!raw) return base;

  const onboardingStatus =
    raw.onboardingStatus === 'enabled' || raw.onboardingStatus === 'later' || raw.onboardingStatus === 'pending'
      ? raw.onboardingStatus
      : base.onboardingStatus;

  const volumeNum = typeof raw.volume === 'number' && Number.isFinite(raw.volume) ? Math.round(raw.volume) : base.volume;
  const clampedVolume = Math.max(0, Math.min(100, volumeNum));

  const soundCategories: NotificationSoundCategories = {
    orders: typeof raw.soundCategories?.orders === 'boolean' ? raw.soundCategories.orders : base.soundCategories.orders,
    payments:
      typeof raw.soundCategories?.payments === 'boolean' ? raw.soundCategories.payments : base.soundCategories.payments,
    reminders:
      typeof raw.soundCategories?.reminders === 'boolean' ? raw.soundCategories.reminders : base.soundCategories.reminders,
    inventory:
      typeof raw.soundCategories?.inventory === 'boolean' ? raw.soundCategories.inventory : base.soundCategories.inventory,
  };

  const categoryToggles = { ...base.categoryToggles };
  if (raw.categoryToggles && typeof raw.categoryToggles === 'object') {
    for (const cat of ALL_NOTIFICATION_CATEGORIES) {
      if (typeof raw.categoryToggles[cat] === 'boolean') {
        categoryToggles[cat] = raw.categoryToggles[cat];
      }
    }
  }

  let thresholdOverride: number | null = null;
  if (
    typeof raw.lowStockThresholdOverride === 'number' &&
    Number.isFinite(raw.lowStockThresholdOverride) &&
    raw.lowStockThresholdOverride >= 0
  ) {
    thresholdOverride = Math.round(raw.lowStockThresholdOverride * 1000) / 1000;
  }

  return {
    userId: raw.userId || userId,
    businessId: raw.businessId || businessId,
    onboardingStatus,
    soundEnabled: typeof raw.soundEnabled === 'boolean' ? raw.soundEnabled : base.soundEnabled,
    volume: clampedVolume,
    soundCategories,
    categoryToggles,
    lowStockThresholdOverride: thresholdOverride,
    updatedAt: typeof raw.updatedAt === 'string' && raw.updatedAt ? raw.updatedAt : base.updatedAt,
  };
}

export function deriveDeviceLabel(userAgent?: string): string {
  const ua = String(userAgent || '');
  if (!ua.trim()) return 'Web Browser';
  let os = 'Desktop';
  if (/android/i.test(ua)) os = 'Android';
  else if (/iphone|ipad|ipod/i.test(ua)) os = 'iOS';
  else if (/mac os x|macintosh/i.test(ua)) os = 'macOS';
  else if (/windows/i.test(ua)) os = 'Windows';
  else if (/linux/i.test(ua)) os = 'Linux';

  let browser = 'Browser';
  if (/edg\//i.test(ua)) browser = 'Edge';
  else if (/opr\/|opera/i.test(ua)) browser = 'Opera';
  else if (/chrome|crios/i.test(ua) && !/edg/i.test(ua)) browser = 'Chrome';
  else if (/firefox|fxios/i.test(ua)) browser = 'Firefox';
  else if (/safari/i.test(ua) && !/chrome|crios/i.test(ua)) browser = 'Safari';

  return `${browser} on ${os}`;
}
