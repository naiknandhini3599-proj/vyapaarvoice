import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  Bell,
  BellRing,
  Check,
  CheckCheck,
  Clock,
  CreditCard,
  ExternalLink,
  IndianRupee,
  Loader2,
  MessageSquare,
  Package,
  Receipt,
  Search,
  Settings,
  ShoppingBag,
  Sparkles,
  Trash2,
  Wallet,
  X,
} from 'lucide-react';
import type {
  AppNotificationRecord,
  NotificationCategory,
} from '../../shared/types.ts';
import {
  ALL_NOTIFICATION_CATEGORIES,
  NOTIFICATION_CATEGORY_META,
} from '../../shared/notifications.ts';

interface NotificationsViewProps {
  notifications: AppNotificationRecord[];
  unreadCount: number;
  loading?: boolean;
  onRefresh: () => Promise<void>;
  onMarkRead: (id: string) => Promise<void>;
  onMarkAllRead: () => Promise<void>;
  onDelete: (id: string) => Promise<void>;
  onOpenNotification: (notification: AppNotificationRecord) => Promise<void> | void;
  onSendTestNotification: () => Promise<void>;
  onOpenSettings: () => void;
}

export function getCategoryIcon(category: NotificationCategory) {
  switch (category) {
    case 'orders':
      return ShoppingBag;
    case 'payments':
      return IndianRupee;
    case 'reminders':
      return Clock;
    case 'inventory':
      return Package;
    case 'sales':
      return Receipt;
    case 'expenses':
      return Wallet;
    case 'credit':
      return CreditCard;
    case 'accounting':
      return AlertTriangle;
    case 'feedback':
      return MessageSquare;
    case 'ai_insights':
      return Sparkles;
    case 'system':
    default:
      return Settings;
  }
}

export function formatRelativeNotificationTime(iso: string): string {
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return iso;
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return 'Just now';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
  return new Date(ts).toLocaleString('en-IN', {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export const NotificationsView: React.FC<NotificationsViewProps> = ({
  notifications,
  unreadCount,
  loading = false,
  onRefresh,
  onMarkRead,
  onMarkAllRead,
  onDelete,
  onOpenNotification,
  onSendTestNotification,
  onOpenSettings,
}) => {
  const [statusTab, setStatusTab] = useState<'all' | 'unread' | 'read'>('all');
  const [categoryFilter, setCategoryFilter] = useState<NotificationCategory | 'all'>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [testingBusy, setTestingBusy] = useState(false);

  const filtered = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return notifications.filter((n) => {
      if (statusTab === 'unread' && n.isRead) return false;
      if (statusTab === 'read' && !n.isRead) return false;
      if (categoryFilter !== 'all' && n.category !== categoryFilter) return false;
      if (q) {
        const hay = `${n.title} ${n.description} ${n.eventType} ${n.category}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [notifications, statusTab, categoryFilter, searchQuery]);

  const readCount = Math.max(0, notifications.length - unreadCount);

  return (
    <div className="space-y-6">
      <div className="vv-surface-3d rounded-2xl p-5 sm:p-6 space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-amber-200/70 pb-4">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-2xl vv-amber-glow text-white flex items-center justify-center shrink-0">
              <BellRing className="w-5 h-5" />
            </div>
            <div>
              <h2 className="text-lg font-bold text-[#291D14]">Notification Centre</h2>
              <p className="text-xs text-[#6E4E37]">
                Real-time business alerts across orders, payments, stock, reminders, accounting &amp; AI insights
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={testingBusy}
              onClick={async () => {
                setTestingBusy(true);
                try {
                  await onSendTestNotification();
                } finally {
                  setTestingBusy(false);
                }
              }}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 min-h-[38px] text-xs font-semibold bg-amber-100 text-amber-950 rounded-xl hover:bg-amber-200 whitespace-nowrap shrink-0 disabled:opacity-60"
            >
              {testingBusy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Bell className="w-3.5 h-3.5" />}
              <span>Send Test Alert</span>
            </button>

            <button
              type="button"
              disabled={unreadCount === 0}
              onClick={() => void onMarkAllRead()}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 min-h-[38px] text-xs font-semibold text-white vv-amber-glow rounded-xl hover:brightness-105 whitespace-nowrap shrink-0 disabled:opacity-50"
            >
              <CheckCheck className="w-3.5 h-3.5" />
              <span>Mark All Read</span>
            </button>

            <button
              type="button"
              onClick={onOpenSettings}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 min-h-[38px] text-xs font-semibold bg-[#FFFDF5] border border-amber-300/80 text-[#291D14] rounded-xl hover:bg-[#FEF3C7] whitespace-nowrap shrink-0"
            >
              <Settings className="w-3.5 h-3.5 text-orange-600" />
              <span>Preferences</span>
            </button>
          </div>
        </div>

        {/* Summary Metrics */}
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
          <div className="p-3.5 rounded-2xl bg-[#FFFDF5] border border-amber-200/80">
            <div className="text-[11px] font-medium text-[#6E4E37]">Total Alerts</div>
            <div className="text-xl font-bold text-[#291D14] tabular-nums mt-0.5">{notifications.length}</div>
          </div>
          <div className="p-3.5 rounded-2xl vv-surface-butter border border-amber-300/80">
            <div className="text-[11px] font-medium text-[#9A3412]">Unread Alerts</div>
            <div className="text-xl font-bold text-orange-700 tabular-nums mt-0.5">{unreadCount}</div>
          </div>
          <div className="p-3.5 rounded-2xl bg-[#FFFDF5] border border-amber-200/80">
            <div className="text-[11px] font-medium text-[#6E4E37]">Read Alerts</div>
            <div className="text-xl font-bold text-[#291D14] tabular-nums mt-0.5">{readCount}</div>
          </div>
          <div className="p-3.5 rounded-2xl bg-[#FFFDF5] border border-amber-200/80">
            <div className="text-[11px] font-medium text-[#6E4E37]">High Priority Unread</div>
            <div className="text-xl font-bold text-red-700 tabular-nums mt-0.5">
              {notifications.filter((n) => !n.isRead && n.priority === 'high').length}
            </div>
          </div>
        </div>

        {/* Filter Bar */}
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
          <div className="inline-flex p-1 bg-amber-100/80 rounded-xl text-xs w-fit">
            {(['all', 'unread', 'read'] as const).map((tab) => (
              <button
                key={tab}
                type="button"
                onClick={() => setStatusTab(tab)}
                className={`px-3.5 py-1.5 rounded-lg font-semibold capitalize whitespace-nowrap ${
                  statusTab === tab
                    ? 'bg-[#FFFDF5] text-[#291D14] shadow-xs'
                    : 'text-[#6E4E37] hover:text-[#291D14]'
                }`}
              >
                {tab === 'all'
                  ? `All (${notifications.length})`
                  : tab === 'unread'
                    ? `Unread (${unreadCount})`
                    : `Read (${readCount})`}
              </button>
            ))}
          </div>

          <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2.5 flex-1 md:max-w-lg">
            <div className="relative flex-1">
              <Search className="w-3.5 h-3.5 text-[#6E4E37] absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search alerts by title, customer, order..."
                aria-label="Search notifications"
                className="w-full pl-8 pr-8 py-2 text-xs bg-[#FFFDF5] border border-amber-300/80 text-[#291D14] rounded-xl focus:outline-none focus:border-orange-500"
              />
              {searchQuery && (
                <button
                  type="button"
                  onClick={() => setSearchQuery('')}
                  aria-label="Clear alerts search"
                  className="absolute right-2 top-1/2 -translate-y-1/2 p-1 text-[#6E4E37] hover:text-[#291D14] rounded-md"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
            <select
              aria-label="Filter notifications by category"
              value={categoryFilter}
              onChange={(e) => setCategoryFilter(e.target.value as NotificationCategory | 'all')}
              className="px-3 py-2 text-xs bg-[#FFFDF5] border border-amber-300/80 text-[#291D14] rounded-xl focus:outline-none focus:border-orange-500"
            >
              <option value="all">All Categories</option>
              {ALL_NOTIFICATION_CATEGORIES.map((cat) => (
                <option key={cat} value={cat}>
                  {NOTIFICATION_CATEGORY_META[cat].label}
                </option>
              ))}
            </select>
            <button
              type="button"
              onClick={() => void onRefresh()}
              disabled={loading}
              className="px-3 py-2 text-xs font-semibold bg-[#FFFDF5] border border-amber-300/80 text-[#4A321F] rounded-xl hover:bg-[#FEF3C7] whitespace-nowrap shrink-0 disabled:opacity-60"
            >
              {loading ? 'Refreshing...' : 'Refresh'}
            </button>
          </div>
        </div>

        {/* Notifications List */}
        {loading && notifications.length === 0 ? (
          <div className="space-y-2.5" aria-busy="true" aria-label="Loading notifications">
            {[1, 2, 3, 4].map((n) => (
              <div key={n} className="h-20 rounded-2xl bg-[#FFFDF5] border border-amber-200/80 animate-pulse" />
            ))}
          </div>
        ) : filtered.length === 0 ? (
          <div className="p-10 text-center bg-[#FFFDF5] border border-amber-200/70 rounded-2xl space-y-2">
            <Bell className="w-7 h-7 text-amber-500 mx-auto" />
            <div className="text-sm font-semibold text-[#291D14]">
              {notifications.length === 0
                ? 'No business alerts recorded yet'
                : 'No notifications match your current filter'}
            </div>
            <p className="text-xs text-[#6E4E37] max-w-md mx-auto">
              Real alerts appear automatically when online orders arrive, sales or payments are recorded, stock drops below threshold, or due reminders fire.
            </p>
            {(searchQuery || statusTab !== 'all' || categoryFilter !== 'all') && (
              <button
                type="button"
                onClick={() => {
                  setSearchQuery('');
                  setStatusTab('all');
                  setCategoryFilter('all');
                }}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold bg-amber-100 text-[#9A3412] rounded-xl hover:bg-amber-200"
              >
                <X className="w-3.5 h-3.5" />
                <span>Clear Filters</span>
              </button>
            )}
          </div>
        ) : (
          <div className="space-y-2.5">
            {filtered.map((notif) => {
              const Icon = getCategoryIcon(notif.category);
              const meta = NOTIFICATION_CATEGORY_META[notif.category];
              const isBusy = busyId === notif.id;
              return (
                <div
                  key={notif.id}
                  className={`p-4 rounded-2xl border transition-colors flex flex-col sm:flex-row sm:items-center justify-between gap-3 ${
                    !notif.isRead
                      ? 'bg-[#FFF9E8] border-orange-400/90 shadow-xs'
                      : 'bg-[#FFFDF5] border-amber-200/75'
                  }`}
                >
                  <div className="flex items-start gap-3 min-w-0">
                    <div
                      className={`w-10 h-10 rounded-xl flex items-center justify-center shrink-0 ${
                        notif.priority === 'high' && !notif.isRead
                          ? 'vv-amber-glow text-white'
                          : 'bg-amber-100 text-orange-700'
                      }`}
                    >
                      <Icon className="w-4 h-4" />
                    </div>
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-bold text-[#291D14]">{notif.title}</span>
                        {!notif.isRead && (
                          <span className="text-[10px] font-bold uppercase tracking-wide text-orange-700">
                            Unread
                          </span>
                        )}
                        {notif.priority === 'high' && (
                          <span className="text-[10px] font-bold uppercase tracking-wide text-red-700">
                            High Priority
                          </span>
                        )}
                      </div>
                      <p className="text-xs text-[#4A321F] leading-relaxed">{notif.description}</p>
                      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-[#6E4E37] tabular-nums">
                        <span>{meta?.label || notif.category}</span>
                        <span>•</span>
                        <span>{formatRelativeNotificationTime(notif.createdAt)}</span>
                        {notif.deliveryStatus === 'push_sent' && (
                          <>
                            <span>•</span>
                            <span className="text-emerald-700 font-medium">Push Delivered</span>
                          </>
                        )}
                      </div>
                    </div>
                  </div>

                  <div className="flex items-center gap-2 shrink-0 self-end sm:self-center">
                    <button
                      type="button"
                      onClick={() => void onOpenNotification(notif)}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 min-h-[34px] text-xs font-semibold text-white vv-amber-glow rounded-xl hover:brightness-105 whitespace-nowrap shrink-0"
                    >
                      <ExternalLink className="w-3.5 h-3.5" />
                      <span>Open</span>
                    </button>
                    {!notif.isRead && (
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={async () => {
                          setBusyId(notif.id);
                          try {
                            await onMarkRead(notif.id);
                          } finally {
                            setBusyId(null);
                          }
                        }}
                        title="Mark as read"
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 min-h-[34px] text-xs font-semibold bg-[#FFFDF5] border border-amber-300/80 text-[#3B2313] rounded-xl hover:bg-[#FEF3C7] whitespace-nowrap shrink-0"
                      >
                        <Check className="w-3.5 h-3.5 text-emerald-700" />
                        <span>Mark Read</span>
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={async () => {
                        setBusyId(notif.id);
                        try {
                          await onDelete(notif.id);
                        } finally {
                          setBusyId(null);
                        }
                      }}
                      title="Delete notification"
                      aria-label={`Delete notification ${notif.title}`}
                      className="p-2 min-h-[34px] text-[#6E4E37] hover:text-red-700 hover:bg-red-50 rounded-xl transition-colors"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
};
