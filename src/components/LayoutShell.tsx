import React, { useEffect, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  BarChart3,
  Bell,
  BookOpen,
  Bot,
  ChevronDown,
  ChevronRight,
  ClipboardList,
  CloudOff,
  CreditCard,
  Download,
  FileSpreadsheet,
  FileText,
  Globe,
  IndianRupee,
  LayoutDashboard,
  Loader2,
  LogOut,
  Menu,
  MessageSquare,
  Mic,
  Package,
  QrCode,
  Receipt,
  RefreshCw,
  RotateCcw,
  Settings,
  ShieldCheck,
  ShoppingBag,
  Sparkles,
  Store,
  Trash2,
  TrendingUp,
  UserCheck,
  Users,
  Wallet,
  Wifi,
  X,
} from 'lucide-react';
import type {
  AppModuleId,
  AuthorizedBusinessSummary,
  AuthUserProfile,
  LanguageCode,
} from '../../shared/types.ts';
import { SUPPORTED_LANGUAGES, type TranslationPack } from '../i18n/translations.ts';
import type { OfflineMutationItem } from '../lib/offlineDb.ts';
import { VyapaarLogo } from './VyapaarLogo.tsx';

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }>;
}

function usePWAInstall() {
  const [deferredPrompt, setDeferredPrompt] = useState<BeforeInstallPromptEvent | null>(null);
  const [isInstalled, setIsInstalled] = useState(false);
  const [isIOS, setIsIOS] = useState(false);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const isStandalone =
      window.matchMedia('(display-mode: standalone)').matches ||
      (window.navigator as unknown as { standalone?: boolean }).standalone === true;
    setIsInstalled(isStandalone);
    const ua = window.navigator.userAgent.toLowerCase();
    setIsIOS(/iphone|ipad|ipod/.test(ua));

    const handleBeforeInstall = (e: Event) => {
      e.preventDefault();
      setDeferredPrompt(e as BeforeInstallPromptEvent);
    };
    const handleInstalled = () => {
      setIsInstalled(true);
      setDeferredPrompt(null);
    };
    window.addEventListener('beforeinstallprompt', handleBeforeInstall);
    window.addEventListener('appinstalled', handleInstalled);
    return () => {
      window.removeEventListener('beforeinstallprompt', handleBeforeInstall);
      window.removeEventListener('appinstalled', handleInstalled);
    };
  }, []);

  const install = async () => {
    if (!deferredPrompt) return false;
    await deferredPrompt.prompt();
    const { outcome } = await deferredPrompt.userChoice;
    if (outcome === 'accepted') {
      setIsInstalled(true);
      setDeferredPrompt(null);
      return true;
    }
    return false;
  };

  return { isInstallable: !!deferredPrompt, isInstalled, isIOS, install };
}

export const PWAInstallButton: React.FC = () => {
  const { isInstallable, isInstalled, isIOS, install } = usePWAInstall();
  const [showIOSGuide, setShowIOSGuide] = useState(false);

  if (isInstalled) return null;

  if (isInstallable) {
    return (
      <button
        type="button"
        onClick={() => void install()}
        className="inline-flex items-center gap-1.5 px-3 py-2 min-h-[40px] text-xs font-semibold bg-[#FFFDF4] border border-amber-400/80 text-[#9A3412] hover:bg-[#FEF3C7] rounded-xl shrink-0"
      >
        <Download className="w-3.5 h-3.5 text-orange-600" />
        <span className="hidden md:inline">Install App</span>
      </button>
    );
  }

  if (isIOS) {
    return (
      <>
        <button
          type="button"
          onClick={() => setShowIOSGuide(true)}
          className="inline-flex items-center gap-1.5 px-2.5 py-2 min-h-[40px] text-xs font-semibold bg-[#FFFDF4] border border-amber-400/80 text-[#9A3412] rounded-xl shrink-0"
        >
          <Download className="w-3.5 h-3.5 text-orange-600" />
          <span className="hidden md:inline">Install App</span>
        </button>
        {showIOSGuide && (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4">
            <div className="vv-surface-3d w-full max-w-sm rounded-2xl p-6 space-y-3">
              <h3 className="text-base font-bold text-[#291D14]">Install VyapaarVoice on iPhone / iPad</h3>
              <p className="text-xs text-[#4A321F] leading-relaxed">
                1. Tap the <strong>Share</strong> icon in Safari toolbar.
                <br />
                2. Scroll down and tap <strong>Add to Home Screen</strong>.
              </p>
              <button
                type="button"
                onClick={() => setShowIOSGuide(false)}
                className="w-full py-2 text-xs font-semibold text-white vv-amber-glow rounded-xl"
              >
                Close
              </button>
            </div>
          </div>
        )}
      </>
    );
  }

  return null;
};

interface LayoutShellProps {
  activeModule: AppModuleId;
  onSelectModule: (id: AppModuleId) => void;
  language: LanguageCode;
  onLanguageChange: (lang: LanguageCode) => void;
  t: TranslationPack;
  authUser: AuthUserProfile;
  businessName: string;
  activeBusinessId?: string;
  authorizedBusinesses?: AuthorizedBusinessSummary[];
  onSelectBusiness?: (businessId: string) => void;
  onSignOut: () => void;
  pendingOrderCount?: number;
  isOnline?: boolean;
  isSyncing?: boolean;
  outboxItems?: OfflineMutationItem[];
  onSyncNow?: () => void;
  onRetryOutboxItem?: (item: OfflineMutationItem) => void;
  onDiscardOutboxItem?: (id: string) => void;
  children: React.ReactNode;
}

interface NavItemDef {
  id: AppModuleId;
  icon: React.FC<{ className?: string }>;
}

interface NavGroupDef {
  key: keyof TranslationPack['navGroups'];
  items: NavItemDef[];
}

const NAV_GROUPS: NavGroupDef[] = [
  {
    key: 'core',
    items: [
      { id: 'overview', icon: LayoutDashboard },
      { id: 'sales', icon: IndianRupee },
      { id: 'expenses', icon: Wallet },
      { id: 'customers', icon: Users },
      { id: 'udhaar', icon: CreditCard },
      { id: 'inventory', icon: Package },
    ],
  },
  {
    key: 'ledger',
    items: [
      { id: 'ledger', icon: BookOpen },
      { id: 'pnl', icon: FileSpreadsheet },
      { id: 'reports', icon: BarChart3 },
      { id: 'invoices', icon: Receipt },
      { id: 'payments', icon: UserCheck },
      { id: 'returns', icon: RotateCcw },
    ],
  },
  {
    key: 'intelligence',
    items: [
      { id: 'voice', icon: Mic },
      { id: 'copilot', icon: Bot },
      { id: 'insights', icon: Sparkles },
    ],
  },
  {
    key: 'auditGrowth',
    items: [
      { id: 'error_detector', icon: AlertTriangle },
      { id: 'audit', icon: ShieldCheck },
      { id: 'health_score', icon: Activity },
      { id: 'cash_flow', icon: TrendingUp },
      { id: 'stock_prediction', icon: FileText },
      { id: 'business_card', icon: QrCode },
      { id: 'storefront', icon: ShoppingBag },
      { id: 'orders', icon: ClipboardList },
    ],
  },
  {
    key: 'account',
    items: [
      { id: 'reminders', icon: Bell },
      { id: 'feedback', icon: MessageSquare },
      { id: 'profile', icon: Store },
      { id: 'settings', icon: Settings },
    ],
  },
];

export const LayoutShell: React.FC<LayoutShellProps> = ({
  activeModule,
  onSelectModule,
  language,
  onLanguageChange,
  t,
  authUser,
  businessName,
  activeBusinessId,
  authorizedBusinesses,
  onSelectBusiness,
  onSignOut,
  pendingOrderCount = 0,
  isOnline = true,
  isSyncing = false,
  outboxItems = [],
  onSyncNow,
  onRetryOutboxItem,
  onDiscardOutboxItem,
  children,
}) => {
  const [mobileOpen, setMobileOpen] = useState(false);
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const [showSyncDrawer, setShowSyncDrawer] = useState(false);

  const toggleGroup = (key: string) => {
    setCollapsedGroups((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const activeLabel = t.nav[activeModule] || t.nav.overview;
  const conflictCount = outboxItems.filter((i) => i.status === 'conflict').length;
  const pendingSyncCount = outboxItems.length;

  const renderNavContent = (closeDrawer?: () => void) => (
    <div className="flex-1 overflow-y-auto px-3 py-3 space-y-4">
      {NAV_GROUPS.map((group) => {
        const collapsed = Boolean(collapsedGroups[group.key]);
        return (
          <div key={group.key} className="space-y-1">
            <button
              type="button"
              onClick={() => toggleGroup(group.key)}
              className="w-full flex items-center justify-between px-2 py-1 text-[11px] font-semibold text-stone-500 hover:text-stone-900"
            >
              <span className="truncate">{t.navGroups[group.key]}</span>
              {collapsed ? <ChevronRight className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
            </button>
            {!collapsed && (
              <div className="space-y-0.5">
                {group.items.map((item) => {
                  const Icon = item.icon;
                  const active = activeModule === item.id;
                  const showOrderBadge = item.id === 'orders' && pendingOrderCount > 0;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => {
                        onSelectModule(item.id);
                        closeDrawer?.();
                      }}
                      className={`w-full flex items-center justify-between gap-2 px-3 py-2.5 min-h-[44px] lg:min-h-0 lg:py-2 rounded-xl text-[13px] font-medium transition-colors whitespace-nowrap ${
                        active
                          ? 'vv-amber-glow text-white shadow-sm'
                          : 'text-[#432818] hover:bg-[#FDE9B8] hover:text-[#291D14]'
                      }`}
                    >
                      <span className="flex items-center gap-2.5 min-w-0">
                        <Icon className="w-4 h-4 shrink-0" />
                        <span className="truncate">{t.nav[item.id]}</span>
                      </span>
                      {showOrderBadge && (
                        <span
                          className={`px-1.5 py-0.5 text-[10px] font-bold rounded-full tabular-nums ${
                            active ? 'bg-white text-orange-700' : 'bg-orange-600 text-white'
                          }`}
                        >
                          {pendingOrderCount}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );

  return (
    <div className="min-h-screen vv-page-canvas text-[#291D14] flex overflow-x-hidden">
      {/* Desktop Sidebar */}
      <aside className="no-print hidden lg:flex lg:w-68 lg:flex-col lg:fixed lg:inset-y-0 vv-warm-sidebar">
        <div className="h-16 px-4 flex items-center gap-2.5 border-b border-amber-300/60 shrink-0">
          <VyapaarLogo size={32} />
          <span className="text-lg font-bold tracking-tight text-[#291D14] whitespace-nowrap">VyapaarVoice</span>
        </div>

        {renderNavContent()}

        <div className="p-3 border-t border-amber-300/60 space-y-1.5 shrink-0">
          {authorizedBusinesses && authorizedBusinesses.length > 1 && onSelectBusiness ? (
            <div className="p-2 rounded-xl bg-[#FFFDF4] border border-amber-300/80 space-y-1">
              <div className="flex items-center gap-1.5 text-[11px] font-semibold text-[#9A3412]">
                <Store className="w-3.5 h-3.5 text-orange-600 shrink-0" />
                <span>Switch Business</span>
              </div>
              <select
                aria-label="Active Business"
                value={activeBusinessId || authorizedBusinesses[0]?.id || ''}
                onChange={(e) => onSelectBusiness(e.target.value)}
                className="w-full text-xs font-semibold bg-transparent text-[#291D14] focus:outline-none truncate"
              >
                {authorizedBusinesses.map((biz) => (
                  <option key={biz.id} value={biz.id}>
                    {biz.name}
                  </option>
                ))}
              </select>
              <div className="text-[11px] text-[#6E4E37] truncate">{authUser.fullName}</div>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => onSelectModule('profile')}
              className="w-full text-left p-2.5 rounded-xl hover:bg-[#FDE9B8] transition-colors"
            >
              <div className="flex items-center gap-2 text-xs font-semibold text-[#291D14] truncate">
                <Store className="w-3.5 h-3.5 text-orange-600 shrink-0" />
                <span className="truncate">{businessName}</span>
              </div>
              <div className="text-[11px] text-[#6E4E37] mt-0.5 truncate pl-5">{authUser.fullName}</div>
            </button>
          )}
          <button
            type="button"
            onClick={onSignOut}
            className="w-full flex items-center gap-2 px-3 py-2 text-xs font-medium text-[#5C4328] hover:text-red-800 hover:bg-orange-100/80 rounded-xl transition-colors"
          >
            <LogOut className="w-3.5 h-3.5" />
            <span>{t.header.signOut}</span>
          </button>
        </div>
      </aside>

      {/* Mobile Drawer */}
      {mobileOpen && (
        <div className="no-print fixed inset-0 z-50 lg:hidden flex">
          <div className="fixed inset-0 bg-[#3B2313]/40 backdrop-blur-xs" onClick={() => setMobileOpen(false)} />
          <div className="relative w-72 max-w-full vv-warm-sidebar h-full flex flex-col">
            <div className="h-14 px-4 flex items-center justify-between border-b border-amber-300/60">
              <div className="flex items-center gap-2">
                <VyapaarLogo size={28} />
                <span className="text-base font-bold text-[#291D14]">VyapaarVoice</span>
              </div>
              <button
                type="button"
                onClick={() => setMobileOpen(false)}
                className="p-1.5 text-[#5C4328] hover:text-[#291D14]"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            {renderNavContent(() => setMobileOpen(false))}
            <div className="p-3 border-t border-amber-300/60">
              <button
                type="button"
                onClick={onSignOut}
                className="w-full flex items-center gap-2 px-3 py-2 text-xs font-medium text-red-800 hover:bg-orange-100 rounded-xl"
              >
                <LogOut className="w-3.5 h-3.5" />
                <span>{t.header.signOut}</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Main Content */}
      <div className="flex-1 lg:pl-68 flex flex-col min-w-0">
        <header className="no-print h-16 vv-warm-header px-3 sm:px-6 flex items-center justify-between gap-2 sm:gap-4 sticky top-0 z-30">
          <div className="flex items-center gap-2.5 sm:gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setMobileOpen(true)}
              className="lg:hidden min-w-[44px] min-h-[44px] inline-flex items-center justify-center -ml-1 text-[#5C4328] hover:text-[#291D14] rounded-xl"
              aria-label="Open menu"
            >
              <Menu className="w-5 h-5" />
            </button>
            <div className="flex items-center gap-2 text-sm min-w-0">
              <span className="text-[#6E4E37] hidden sm:inline truncate">{businessName}</span>
              <span className="text-amber-400 hidden sm:inline">/</span>
              <h1 className="font-bold text-[#291D14] truncate">{activeLabel}</h1>
            </div>
          </div>

          <div className="flex items-center gap-2 sm:gap-2.5 shrink-0">
            {/* 4-state Online / Offline / Syncing / Pending Sync pill */}
            <button
              type="button"
              onClick={() => setShowSyncDrawer(true)}
              title="Connectivity & Offline Sync Status"
              className={`inline-flex items-center gap-1.5 px-2.5 py-2 min-h-[40px] rounded-xl text-xs font-semibold border transition-colors shrink-0 ${
                !isOnline
                  ? 'bg-red-50 border-red-300 text-red-800'
                  : conflictCount > 0
                    ? 'bg-red-50 border-red-300 text-red-800'
                    : isSyncing
                      ? 'bg-amber-100 border-amber-400 text-amber-950'
                      : pendingSyncCount > 0
                        ? 'bg-amber-100 border-amber-400 text-[#9A3412]'
                        : 'bg-[#FFFDF4] border-amber-300/80 text-[#3B2313]'
              }`}
            >
              {!isOnline ? (
                <>
                  <CloudOff className="w-3.5 h-3.5 text-red-600" />
                  <span className="hidden sm:inline">Offline{pendingSyncCount > 0 ? ` (${pendingSyncCount})` : ''}</span>
                </>
              ) : isSyncing ? (
                <>
                  <Loader2 className="w-3.5 h-3.5 animate-spin text-orange-600" />
                  <span className="hidden sm:inline">Syncing...</span>
                </>
              ) : pendingSyncCount > 0 ? (
                <>
                  <RefreshCw className="w-3.5 h-3.5 text-orange-600" />
                  <span className="hidden sm:inline">
                    {conflictCount > 0 ? `${conflictCount} Conflict` : `${pendingSyncCount} Pending`}
                  </span>
                </>
              ) : (
                <>
                  <Wifi className="w-3.5 h-3.5 text-emerald-600" />
                  <span className="hidden md:inline">Online</span>
                </>
              )}
            </button>

            <PWAInstallButton />

            <div className="inline-flex items-center gap-1.5 px-2.5 py-2 min-h-[40px] bg-[#FFFDF4] border border-amber-300/80 rounded-xl shadow-xs">
              <Globe className="w-3.5 h-3.5 text-orange-600 shrink-0" />
              <select
                aria-label="Language Selector"
                value={language}
                onChange={(e) => onLanguageChange(e.target.value as LanguageCode)}
                className="text-xs font-semibold bg-transparent text-[#291D14] focus:outline-none max-w-[105px] sm:max-w-none"
              >
                {SUPPORTED_LANGUAGES.map((lang) => (
                  <option key={lang.code} value={lang.code}>
                    {lang.nativeName} ({lang.englishName})
                  </option>
                ))}
              </select>
            </div>

            {activeModule !== 'voice' && (
              <button
                type="button"
                onClick={() => onSelectModule('voice')}
                className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2 min-h-[40px] text-xs font-semibold vv-amber-glow text-white rounded-xl hover:brightness-105 whitespace-nowrap shrink-0"
              >
                <Mic className="w-3.5 h-3.5" />
                <span className="hidden sm:inline">{t.header.voiceEntry}</span>
              </button>
            )}
          </div>
        </header>

        <main className="flex-1 p-3.5 sm:p-6 max-w-7xl w-full mx-auto space-y-6 min-w-0">
          {!isOnline && (
            <div className="no-print bg-red-50 border border-red-200 rounded-2xl px-4 py-2.5 flex items-center justify-between gap-2 text-xs text-red-800">
              <span className="flex items-center gap-2 font-medium">
                <CloudOff className="w-4 h-4 shrink-0" />
                <span>Offline Mode — Showing cached local workspace. New entries queue safely and sync when reconnected.</span>
              </span>
            </div>
          )}
          {authUser.mode === 'demo' && (
            <div className="no-print vv-surface-butter rounded-2xl px-4 py-2.5 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 text-xs text-[#3B2313]">
              <span>{t.header.demoBadge}</span>
              <button
                type="button"
                onClick={onSignOut}
                className="font-semibold text-[#C2410C] hover:underline whitespace-nowrap shrink-0 text-left sm:text-right"
              >
                Switch to Real Account
              </button>
            </div>
          )}
          {children}
        </main>
      </div>

      {/* Sync & Conflict Outbox Drawer */}
      {showSyncDrawer && (
        <div className="no-print fixed inset-0 z-50 flex justify-end bg-black/40 backdrop-blur-xs">
          <div className="vv-surface-3d w-full max-w-md h-full p-6 flex flex-col justify-between gap-4 overflow-y-auto rounded-l-3xl">
            <div className="space-y-4">
              <div className="flex items-center justify-between border-b border-amber-200/70 pb-3">
                <div>
                  <h3 className="text-base font-bold text-[#291D14]">Offline Cache &amp; Sync Queue</h3>
                  <p className="text-[11px] text-[#6E4E37]">
                    Status: <strong>{isOnline ? 'Online' : 'Offline'}</strong> · {outboxItems.length} queued change
                    {outboxItems.length === 1 ? '' : 's'}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setShowSyncDrawer(false)}
                  className="p-1.5 text-[#5C4328] hover:text-[#291D14]"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              {outboxItems.length === 0 ? (
                <div className="p-6 text-center vv-surface-butter rounded-2xl text-xs text-[#4A321F] space-y-1">
                  <Wifi className="w-6 h-6 text-emerald-600 mx-auto" />
                  <div className="font-semibold">All entries are synced with the server.</div>
                  <div className="text-[#6E4E37]">Your workspace snapshot is also saved locally in IndexedDB.</div>
                </div>
              ) : (
                <div className="space-y-2.5 text-xs">
                  {outboxItems.map((item) => (
                    <div
                      key={item.id}
                      className={`p-3.5 rounded-xl border space-y-2 ${
                        item.status === 'conflict'
                          ? 'bg-red-50 border-red-300 text-red-900'
                          : 'bg-[#FFFDF5] border-amber-300/80 text-[#291D14]'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-semibold">{item.label}</span>
                        <span className="uppercase text-[10px] font-bold px-2 py-0.5 rounded bg-amber-100 text-amber-950">
                          {item.status}
                        </span>
                      </div>
                      <div className="text-[11px] text-[#6E4E37]">
                        {item.method} {item.url} · {new Date(item.createdAt).toLocaleTimeString('en-IN')}
                      </div>
                      {item.errorMessage && (
                        <div className="text-[11px] text-red-700 font-medium">{item.errorMessage}</div>
                      )}
                      <div className="flex items-center gap-2 pt-1">
                        {item.status === 'conflict' && onRetryOutboxItem && (
                          <button
                            type="button"
                            onClick={() => onRetryOutboxItem(item)}
                            className="px-2.5 py-1 bg-amber-100 text-amber-950 font-semibold rounded-lg"
                          >
                            Retry
                          </button>
                        )}
                        {onDiscardOutboxItem && (
                          <button
                            type="button"
                            onClick={() => onDiscardOutboxItem(item.id)}
                            className="inline-flex items-center gap-1 px-2.5 py-1 text-red-700 hover:bg-red-100 rounded-lg font-medium"
                          >
                            <Trash2 className="w-3 h-3" />
                            <span>Discard</span>
                          </button>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="flex items-center justify-between gap-2 pt-3 border-t border-amber-200/70">
              <button
                type="button"
                disabled={!isOnline || isSyncing || outboxItems.length === 0}
                onClick={() => onSyncNow?.()}
                className="flex-1 inline-flex items-center justify-center gap-1.5 py-2.5 text-xs font-semibold text-white vv-amber-glow rounded-xl disabled:opacity-50"
              >
                {isSyncing ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RefreshCw className="w-3.5 h-3.5" />}
                <span>Sync Now</span>
              </button>
              <button
                type="button"
                onClick={() => setShowSyncDrawer(false)}
                className="px-4 py-2.5 text-xs font-semibold bg-[#FDECC2] text-[#3B2313] rounded-xl"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

