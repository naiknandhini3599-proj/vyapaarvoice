import React, { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { EmailOtpType, Session } from '@supabase/supabase-js';
import type {
  AppModuleId,
  AppNotificationRecord,
  AuthUserProfile,
  BusinessWorkspaceSnapshot,
  LanguageCode,
  NotificationPreferences,
  BusinessReminderRecord,
  StorefrontOrderRecord,
  SystemDiagnostics,
} from '../shared/types.ts';
import { buildDefaultNotificationPreferences } from '../shared/notifications.ts';
import { SUPPORTED_LANGUAGES, TRANSLATIONS } from './i18n/translations.ts';
import { apiFetchJson, ApiRequestError } from './lib/api.ts';
import {
  connectNotificationStream,
  deleteNotificationRecord,
  fetchNotificationPreferences,
  fetchNotifications,
  markAllNotificationsRead,
  markNotificationRead,
  triggerReminderAlert,
  triggerTestNotification,
  updateNotificationPreferences,
} from './lib/notificationsClient.ts';
import {
  buildAppRoutePath,
  clearIntendedDestination,
  consumeIntendedDestination,
  GOOGLE_SIGN_IN_ENABLED,
  getAppBasePath,
  getOAuthCallbackUrl,
  isEmbeddedFrame,
  isTerminalRefreshTokenError,
  isTransientAuthNetworkError,
  mapAuthError,
  parseAppRoute,
  saveIntendedDestination,
} from './lib/authHelpers.ts';
import { getSupabaseBrowserClient, initSupabaseRuntimeConfig } from './lib/supabase.ts';
import {
  listOutboxItems,
  loadCachedWorkspaceSnapshot,
  saveCachedWorkspaceSnapshot,
  type OfflineMutationItem,
} from './lib/offlineDb.ts';
import {
  apiMutationWithOfflineQueue,
  discardOutboxItem,
  flushOfflineOutbox,
  isOfflineOrNetworkError,
  retryOutboxItem,
} from './lib/offlineSync.ts';
import {
  ensureNotificationServiceWorker,
  getNotifiedKeys,
  getSnoozedMap,
  isReminderDueNow,
  markReminderNotified,
  playNotificationChime,
  playReminderChimeDetailed,
  showBrowserAlertNotification,
  showReminderNotification,
  snoozeReminderForMinutes,
  subscribeBrowserToPush,
  subscribeNotificationPermissionChanges,
} from './utils/notifications.ts';
import { ErrorBoundary } from './components/ErrorBoundary.tsx';
import { LayoutShell } from './components/LayoutShell.tsx';

const LandingPage = React.lazy(() =>
  import('./components/LandingPage.tsx').then((m) => ({ default: m.LandingPage }))
);
const PublicStorefrontView = React.lazy(() =>
  import('./components/PublicStorefrontView.tsx').then((m) => ({ default: m.PublicStorefrontView }))
);
const AuthScreen = React.lazy(() =>
  import('./components/AuthScreen.tsx').then((m) => ({ default: m.AuthScreen }))
);
const NotificationOnboardingModal = React.lazy(() =>
  import('./components/NotificationOnboardingModal.tsx').then((m) => ({ default: m.NotificationOnboardingModal }))
);
const NotificationsView = React.lazy(() =>
  import('./components/NotificationsView.tsx').then((m) => ({ default: m.NotificationsView }))
);
const DashboardView = React.lazy(() =>
  import('./components/views/DashboardView.tsx').then((m) => ({ default: m.DashboardView }))
);
const SalesExpensesView = React.lazy(() =>
  import('./components/views/SalesExpensesView.tsx').then((m) => ({ default: m.SalesExpensesView }))
);
const CustomersUdhaarView = React.lazy(() =>
  import('./components/views/CustomersUdhaarView.tsx').then((m) => ({ default: m.CustomersUdhaarView }))
);
const InventoryReturnsView = React.lazy(() =>
  import('./components/views/InventoryReturnsView.tsx').then((m) => ({ default: m.InventoryReturnsView }))
);
const LedgerReportsView = React.lazy(() =>
  import('./components/views/LedgerReportsView.tsx').then((m) => ({ default: m.LedgerReportsView }))
);
const VoiceCopilotInsightsView = React.lazy(() =>
  import('./components/views/VoiceCopilotInsightsView.tsx').then((m) => ({ default: m.VoiceCopilotInsightsView }))
);
const AuditErrorsInvoicesPaymentsView = React.lazy(() =>
  import('./components/views/AuditErrorsInvoicesPaymentsView.tsx').then((m) => ({
    default: m.AuditErrorsInvoicesPaymentsView,
  }))
);
const OrdersView = React.lazy(() =>
  import('./components/views/OrdersView.tsx').then((m) => ({ default: m.OrdersView }))
);
const CardStorefrontOpsView = React.lazy(() =>
  import('./components/views/CardStorefrontOpsView.tsx').then((m) => ({ default: m.CardStorefrontOpsView }))
);

const WorkspaceViewSkeleton: React.FC = () => (
  <div className="space-y-5" aria-busy="true" aria-label="Loading module">
    <div className="h-24 rounded-3xl vv-skeleton" />
    <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
      {[1, 2, 3, 4].map((n) => (
        <div key={n} className="h-24 rounded-2xl vv-skeleton" />
      ))}
    </div>
    <div className="h-64 rounded-2xl vv-skeleton" />
  </div>
);

const PageScreenSkeleton: React.FC = () => (
  <div className="min-h-screen vv-page-canvas p-4 sm:p-8">
    <div className="max-w-6xl mx-auto space-y-6">
      <div className="h-16 rounded-2xl vv-skeleton" />
      <div className="h-56 rounded-3xl vv-skeleton" />
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        {[1, 2, 3].map((n) => (
          <div key={n} className="h-32 rounded-2xl vv-skeleton" />
        ))}
      </div>
    </div>
  </div>
);

function readStoreSlugFromLocation(): string | null {
  if (typeof window === 'undefined') return null;
  const route = parseAppRoute(window.location.pathname);
  if (route.route === 'store' && route.storeSlug) {
    return route.storeSlug;
  }
  const sp = new URLSearchParams(window.location.search);
  return sp.get('store');
}

function readStorePreviewFromLocation(): boolean {
  if (typeof window === 'undefined') return false;
  const sp = new URLSearchParams(window.location.search);
  return sp.get('preview') === '1' || sp.get('preview') === 'true';
}

type ScreenViewMode = 'landing' | 'auth' | 'workspace';
type AuthViewMode = 'login' | 'register' | 'forgot' | 'recovery';

const SELECTED_BUSINESS_STORAGE_KEY = 'vv_selected_business_id';

const VALID_APP_MODULES: ReadonlySet<string> = new Set([
  'overview',
  'sales',
  'expenses',
  'customers',
  'udhaar',
  'inventory',
  'returns',
  'ledger',
  'pnl',
  'reports',
  'voice',
  'copilot',
  'insights',
  'health_score',
  'cash_flow',
  'stock_prediction',
  'error_detector',
  'audit',
  'invoices',
  'payments',
  'orders',
  'business_card',
  'storefront',
  'reminders',
  'notifications',
  'feedback',
  'profile',
  'settings',
]);

function sanitizeModuleId(raw?: string | null): AppModuleId | null {
  if (!raw) return null;
  const clean = raw.trim();
  return VALID_APP_MODULES.has(clean) ? (clean as AppModuleId) : null;
}

function replaceRouteUrl(
  route: 'landing' | 'login' | 'signup' | 'forgot-password' | 'reset-password' | 'dashboard',
  push = false,
  moduleId?: AppModuleId
) {
  if (typeof window === 'undefined') return;
  let targetPath = buildAppRoutePath(route);
  if (route === 'dashboard' && moduleId && moduleId !== 'overview') {
    targetPath = `${targetPath}?module=${encodeURIComponent(moduleId)}`;
  }
  const currentFull = `${window.location.pathname}${window.location.search}${window.location.hash}`;
  if (currentFull !== targetPath) {
    if (push) {
      window.history.pushState({}, '', targetPath);
    } else {
      window.history.replaceState({}, '', targetPath);
    }
  }
}

function ordersSignature(orders: StorefrontOrderRecord[]): string {
  if (orders.length === 0) return '0';
  let sig = `${orders.length}`;
  for (let i = 0; i < orders.length; i += 1) {
    const o = orders[i];
    sig += `|${o.id}:${o.status}:${o.paymentStatus || ''}:${o.updatedAt || ''}`;
  }
  return sig;
}

function readCallbackParams(): {
  routeName: ReturnType<typeof parseAppRoute>['route'];
  isCallbackRoute: boolean;
  isResetRoute: boolean;
  hasAuthParams: boolean;
  isRecovery: boolean;
  pkceCode: string | null;
  tokenHash: string | null;
  otpType: string | null;
  hasHashAccessToken: boolean;
  autoGoogleOAuth: boolean;
  requestedAuthView: AuthViewMode;
  errorText: string | null;
} {
  if (typeof window === 'undefined') {
    return {
      routeName: 'landing',
      isCallbackRoute: false,
      isResetRoute: false,
      hasAuthParams: false,
      isRecovery: false,
      pkceCode: null,
      tokenHash: null,
      otpType: null,
      hasHashAccessToken: false,
      autoGoogleOAuth: false,
      requestedAuthView: 'login',
      errorText: null,
    };
  }
  const searchParams = new URLSearchParams(window.location.search);
  const hashRaw = window.location.hash.startsWith('#') ? window.location.hash.slice(1) : window.location.hash;
  const hashParams = new URLSearchParams(hashRaw);

  const parsedRoute = parseAppRoute(window.location.pathname);
  const isCallbackRoute = parsedRoute.route === 'auth-callback';
  const isResetRoute = parsedRoute.route === 'reset-password';

  const rawError =
    searchParams.get('error_description') ||
    hashParams.get('error_description') ||
    searchParams.get('error') ||
    hashParams.get('error');

  const errorCode = searchParams.get('error_code') || hashParams.get('error_code');
  const typeParam = searchParams.get('type') || hashParams.get('type');
  const pkceCode = searchParams.get('code');
  const tokenHash = searchParams.get('token_hash');
  const oauthParam = searchParams.get('oauth');
  const authViewParam = searchParams.get('auth');
  const hasHashAccessToken = hashParams.has('access_token');

  const isRecovery = isResetRoute || typeParam === 'recovery';

  const hasAuthParams =
    isCallbackRoute ||
    Boolean(pkceCode) ||
    Boolean(tokenHash) ||
    searchParams.has('error') ||
    searchParams.has('error_description') ||
    hasHashAccessToken ||
    hashParams.has('error') ||
    hashParams.has('error_description') ||
    typeParam === 'recovery' ||
    oauthParam === 'google' ||
    authViewParam === 'login' ||
    authViewParam === 'register';

  let requestedAuthView: AuthViewMode = 'login';
  if (isResetRoute || typeParam === 'recovery') {
    requestedAuthView = 'recovery';
  } else if (parsedRoute.route === 'signup' || authViewParam === 'register') {
    requestedAuthView = 'register';
  } else if (parsedRoute.route === 'forgot-password') {
    requestedAuthView = 'forgot';
  } else if (parsedRoute.route === 'login' || authViewParam === 'login') {
    requestedAuthView = 'login';
  }

  let errorText: string | null = null;
  if (rawError || errorCode) {
    const decoded = (rawError || errorCode || '').replace(/\+/g, ' ').trim();
    errorText = mapAuthError(
      { message: decoded, code: errorCode || undefined },
      isRecovery ? 'recovery' : oauthParam === 'google' ? 'oauth' : 'verify'
    );
  }

  return {
    routeName: parsedRoute.route,
    isCallbackRoute,
    isResetRoute,
    hasAuthParams,
    isRecovery,
    pkceCode,
    tokenHash,
    otpType: typeParam,
    hasHashAccessToken,
    autoGoogleOAuth: oauthParam === 'google',
    requestedAuthView,
    errorText,
  };
}

function buildAuthUserFromSessionUser(
  user: Session['user'],
  fallbackLang: LanguageCode = 'en'
): AuthUserProfile {
  const meta = user.user_metadata || {};
  const savedLang = meta.preferred_language as LanguageCode | undefined;
  const resolvedLang =
    savedLang && SUPPORTED_LANGUAGES.some((l) => l.code === savedLang) ? savedLang : fallbackLang;
  return {
    id: user.id,
    email: user.email || '',
    fullName: String(meta.full_name || meta.name || 'Shop Owner'),
    mobileNumber: String(meta.mobile_number || ''),
    preferredLanguage: resolvedLang,
    businessName: String(meta.business_name || 'My Business'),
    businessType: String(meta.business_type || 'Kirana & General Store'),
    businessLocation: String(meta.business_location || ''),
    mode: 'supabase',
    authProvider: 'supabase',
  };
}

function getInitialScreenAndAuthView(): { screen: ScreenViewMode; authView: AuthViewMode } {
  if (typeof window === 'undefined') return { screen: 'landing', authView: 'login' };
  const parsed = parseAppRoute(window.location.pathname);
  if (parsed.route === 'signup') return { screen: 'auth', authView: 'register' };
  if (parsed.route === 'forgot-password') return { screen: 'auth', authView: 'forgot' };
  if (parsed.route === 'reset-password') return { screen: 'auth', authView: 'recovery' };
  if (parsed.route === 'login' || parsed.route === 'dashboard' || parsed.route === 'auth-callback') {
    return { screen: 'auth', authView: 'login' };
  }
  return { screen: 'landing', authView: 'login' };
}

export function App() {
  const initialRouteState = useMemo(() => getInitialScreenAndAuthView(), []);
  const [language, setLanguage] = useState<LanguageCode>('en');
  const [screenMode, setScreenMode] = useState<ScreenViewMode>(initialRouteState.screen);
  const [authInitialView, setAuthInitialView] = useState<AuthViewMode>(initialRouteState.authView);
  const [authBannerMsg, setAuthBannerMsg] = useState<string | null>(null);
  const [authInfoMsg, setAuthInfoMsg] = useState<string | null>(null);
  const [activeModule, setActiveModule] = useState<AppModuleId>(() => {
    if (typeof window === 'undefined') return 'overview';
    const sp = new URLSearchParams(window.location.search);
    return sanitizeModuleId(sp.get('module')) || 'overview';
  });

  const [publicStoreSlug, setPublicStoreSlug] = useState<string | null>(() => readStoreSlugFromLocation());
  const [isStorePreview, setIsStorePreview] = useState<boolean>(() => readStorePreviewFromLocation());
  const [highlightReminderId, setHighlightReminderId] = useState<string | null>(() => {
    if (typeof window === 'undefined') return null;
    return new URLSearchParams(window.location.search).get('reminderId');
  });

  const [authUser, setAuthUser] = useState<AuthUserProfile | null>(null);
  const [accessToken, setAccessToken] = useState<string | null>(null);
  const [authChecking, setAuthChecking] = useState(true);
  const [diagnostics, setDiagnostics] = useState<SystemDiagnostics | null>(null);
  const [diagnosticsStatus, setDiagnosticsStatus] = useState<'checking' | 'connected' | 'error'>('checking');
  const [diagnosticsError, setDiagnosticsError] = useState<string | null>(null);

  const [requestedBusinessId, setRequestedBusinessId] = useState<string | null>(() => {
    if (typeof window === 'undefined') return null;
    return window.localStorage.getItem(SELECTED_BUSINESS_STORAGE_KEY);
  });

  const [snapshot, setSnapshot] = useState<BusinessWorkspaceSnapshot | null>(null);
  const [loadingWorkspace, setLoadingWorkspace] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [schemaNotReady, setSchemaNotReady] = useState(false);
  const [schemaSql, setSchemaSql] = useState<string>('');
  const [copiedSql, setCopiedSql] = useState(false);

  // Offline-first & outbox sync states
  const [isOnline, setIsOnline] = useState<boolean>(() =>
    typeof navigator !== 'undefined' ? navigator.onLine : true
  );
  const [isSyncing, setIsSyncing] = useState(false);
  const [outboxItems, setOutboxItems] = useState<OfflineMutationItem[]>([]);

  // First-time onboarding (e.g. new Google OAuth user without business metadata yet)
  const [needsBusinessSetup, setNeedsBusinessSetup] = useState(false);
  const [setupOwnerName, setSetupOwnerName] = useState('');
  const [setupMobile, setSetupMobile] = useState('');
  const [setupBusinessName, setSetupBusinessName] = useState('');
  const [setupBusinessType, setSetupBusinessType] = useState('Kirana & General Store');
  const [setupBusinessLocation, setSetupBusinessLocation] = useState('');
  const [setupBusy, setSetupBusy] = useState(false);
  const [setupError, setSetupError] = useState<string | null>(null);
  const [dueAlertReminders, setDueAlertReminders] = useState<BusinessReminderRecord[]>([]);
  const [dismissedReminderIds, setDismissedReminderIds] = useState<Record<string, boolean>>({});
  const [newOrderAlerts, setNewOrderAlerts] = useState<StorefrontOrderRecord[]>([]);
  const [audioAutoplayBlocked, setAudioAutoplayBlocked] = useState(false);

  // Smart Notification & Alert System states
  const [notifications, setNotifications] = useState<AppNotificationRecord[]>([]);
  const [unreadNotificationCount, setUnreadNotificationCount] = useState<number>(0);
  const [notificationsLoading, setNotificationsLoading] = useState<boolean>(false);
  const [notifPreferences, setNotifPreferences] = useState<NotificationPreferences | null>(null);
  const [onboardingDismissedSession, setOnboardingDismissedSession] = useState<boolean>(false);
  const [liveToastNotifications, setLiveToastNotifications] = useState<AppNotificationRecord[]>([]);

  const passwordRecoveryModeRef = useRef(false);
  const manualSignOutRef = useRef(false);
  const setupSubmittingRef = useRef(false);
  const authModeRef = useRef<'supabase' | 'demo' | null>(null);
  const languageRef = useRef<LanguageCode>(language);
  const loadedWorkspaceKeyRef = useRef<string | null>(null);
  const knownOrderIdsRef = useRef<Set<string>>(new Set());
  const seededOrdersScopeRef = useRef<string | null>(null);
  const notifPreferencesRef = useRef<NotificationPreferences | null>(null);
  const lastNotifSyncTsRef = useRef<string | null>(null);
  const sseNotifiedOrderIdsRef = useRef<Set<string>>(new Set());
  const remindersRef = useRef<BusinessReminderRecord[]>([]);
  const dismissedRemindersRef = useRef<Record<string, boolean>>({});
  const activeModuleRef = useRef<AppModuleId>(activeModule);

  useEffect(() => {
    notifPreferencesRef.current = notifPreferences;
  }, [notifPreferences]);

  useEffect(() => {
    authModeRef.current = authUser?.mode || null;
  }, [authUser]);

  useEffect(() => {
    languageRef.current = language;
  }, [language]);

  useEffect(() => {
    remindersRef.current = snapshot?.reminders || [];
  }, [snapshot?.reminders]);

  useEffect(() => {
    dismissedRemindersRef.current = dismissedReminderIds;
  }, [dismissedReminderIds]);

  useEffect(() => {
    activeModuleRef.current = activeModule;
  }, [activeModule]);

  const navigateToModule = useCallback(
    (nextModule: AppModuleId, opts?: { pushHistory?: boolean; reminderId?: string | null }) => {
      const changed = nextModule !== activeModuleRef.current;
      setActiveModule(nextModule);
      if (opts?.reminderId !== undefined) {
        setHighlightReminderId(opts.reminderId);
      }
      if (typeof window !== 'undefined') {
        if (opts?.pushHistory !== false && !readStoreSlugFromLocation()) {
          replaceRouteUrl('dashboard', changed, nextModule);
        }
        if (changed) {
          window.scrollTo({ top: 0, behavior: 'auto' });
        }
      }
    },
    []
  );

  const t = TRANSLATIONS[language];

  const apiHeaders = useMemo<Record<string, string>>(() => {
    if (authUser?.mode === 'supabase' && accessToken) {
      const headers: Record<string, string> = { Authorization: `Bearer ${accessToken}` };
      const bizId = snapshot?.business.id || requestedBusinessId;
      if (bizId) {
        headers['X-Business-Id'] = bizId;
      }
      return headers;
    }
    return { 'X-Demo-Mode': 'true' };
  }, [authUser?.mode, accessToken, snapshot?.business.id, requestedBusinessId]);

  const offlineScopeKey = useMemo(() => {
    if (!snapshot) {
      if (authUser?.mode === 'demo') return 'demo:demo-biz-001';
      if (authUser?.mode === 'supabase' && requestedBusinessId) return `supabase:${requestedBusinessId}`;
      return null;
    }
    return `${snapshot.mode}:${snapshot.business.id}`;
  }, [snapshot, authUser?.mode, requestedBusinessId]);

  const refreshOutboxList = useCallback(async () => {
    if (!offlineScopeKey) {
      setOutboxItems([]);
      return;
    }
    const items = await listOutboxItems(offlineScopeKey);
    setOutboxItems(items);
  }, [offlineScopeKey]);

  const handleSnapshotUpdate = useCallback(
    (nextSnap: BusinessWorkspaceSnapshot) => {
      setSnapshot(nextSnap);
      const key = `${nextSnap.mode}:${nextSnap.business.id}`;
      void saveCachedWorkspaceSnapshot(key, nextSnap);
    },
    []
  );

  const handleSyncNow = useCallback(async () => {
    if (!offlineScopeKey || isSyncing || !isOnline) return;
    setIsSyncing(true);
    try {
      const outcome = await flushOfflineOutbox({
        scopeKey: offlineScopeKey,
        apiHeaders,
        onSnapshot: (snap) => setSnapshot(snap),
      });
      setOutboxItems(outcome.remainingItems);
    } finally {
      setIsSyncing(false);
    }
  }, [offlineScopeKey, isSyncing, isOnline, apiHeaders]);

  const handleRetryOutboxItem = useCallback(
    async (item: OfflineMutationItem) => {
      await retryOutboxItem(item);
      await refreshOutboxList();
      if (isOnline) {
        void handleSyncNow();
      }
    },
    [refreshOutboxList, isOnline, handleSyncNow]
  );

  const handleDiscardOutboxItem = useCallback(
    async (id: string) => {
      await discardOutboxItem(id);
      await refreshOutboxList();
    },
    [refreshOutboxList]
  );

  const loadDiagnostics = useCallback(async (refresh = false) => {
    setDiagnosticsStatus('checking');
    setDiagnosticsError(null);
    try {
      const diag = await apiFetchJson<SystemDiagnostics>(
        refresh ? '/api/diagnostics?refresh=1' : '/api/diagnostics'
      );
      setDiagnostics(diag);
      setDiagnosticsStatus('connected');
    } catch (err) {
      setDiagnosticsStatus('error');
      setDiagnosticsError(
        err instanceof Error ? err.message : 'Unable to reach backend diagnostics service.'
      );
    }
  }, []);

  const handleRetryDiagnostics = useCallback(async () => {
    await initSupabaseRuntimeConfig(true);
    await loadDiagnostics(true);
  }, [loadDiagnostics]);

  const loadWorkspace = useCallback(
    async (
      mode: 'supabase' | 'demo',
      token: string | null,
      bizIdOverride?: string | null,
      retriedFreshToken = false
    ): Promise<void> => {
      setLoadingWorkspace(true);
      setErrorMsg(null);
      setSchemaNotReady(false);
      setNeedsBusinessSetup(false);
      const fallbackCacheKey =
        mode === 'demo'
          ? 'demo:demo-biz-001'
          : bizIdOverride
            ? `supabase:${bizIdOverride}`
            : null;
      try {
        const headers: Record<string, string> =
          mode === 'supabase' && token ? { Authorization: `Bearer ${token}` } : { 'X-Demo-Mode': 'true' };
        if (mode === 'supabase' && bizIdOverride) {
          headers['X-Business-Id'] = bizIdOverride;
        }

        const json = await apiFetchJson<{
          success?: boolean;
          snapshot?: BusinessWorkspaceSnapshot;
          needsBusinessSetup?: boolean;
          suggestedProfile?: {
            ownerName?: string;
            mobileNumber?: string;
            businessName?: string;
            businessType?: string;
            businessLocation?: string;
          };
          code?: string;
          error?: string;
        }>('/api/workspace', { headers });

        if (json.needsBusinessSetup) {
          setSnapshot(null);
          setNeedsBusinessSetup(true);
          setSetupOwnerName(json.suggestedProfile?.ownerName || '');
          setSetupMobile(json.suggestedProfile?.mobileNumber || '');
          setSetupBusinessName(json.suggestedProfile?.businessName || '');
          setSetupBusinessType(json.suggestedProfile?.businessType || 'Kirana & General Store');
          setSetupBusinessLocation(json.suggestedProfile?.businessLocation || '');
          return;
        }

        if (!json.snapshot) {
          throw new Error('Workspace payload was empty.');
        }

        setSnapshot(json.snapshot);
        void saveCachedWorkspaceSnapshot(`${json.snapshot.mode}:${json.snapshot.business.id}`, json.snapshot);
        if (mode === 'supabase' && typeof window !== 'undefined') {
          window.localStorage.setItem(SELECTED_BUSINESS_STORAGE_KEY, json.snapshot.business.id);
        }
        if (
          json.snapshot.business.preferredLanguage &&
          SUPPORTED_LANGUAGES.some((l) => l.code === json.snapshot!.business.preferredLanguage)
        ) {
          setLanguage(json.snapshot.business.preferredLanguage);
        }
      } catch (err) {
        if (err instanceof ApiRequestError) {
          if (
            err.status === 401 &&
            mode === 'supabase' &&
            err.code !== 'AUTH_NOT_CONFIGURED' &&
            err.code !== 'AUTH_UPSTREAM_UNAVAILABLE'
          ) {
            if (!retriedFreshToken) {
              const supabase = getSupabaseBrowserClient();
              const refreshRes = (await supabase?.auth.refreshSession().catch((refreshErr) => ({
                data: { session: null },
                error: refreshErr,
              }))) || {
                data: { session: null },
                error: null,
              };
              if (refreshRes.data?.session?.access_token) {
                setAccessToken(refreshRes.data.session.access_token);
                await loadWorkspace(mode, refreshRes.data.session.access_token, bizIdOverride, true);
                return;
              }
              if (isTransientAuthNetworkError(refreshRes.error)) {
                setErrorMsg('Network issue while refreshing session. Check your connection and retry.');
                return;
              }
              if (!isTerminalRefreshTokenError(refreshRes.error) && refreshRes.error) {
                setErrorMsg('Temporary issue verifying your session. Please retry.');
                return;
              }
            }
            const supabase = getSupabaseBrowserClient();
            manualSignOutRef.current = true;
            try {
              await (supabase?.auth.signOut().catch(() => {}) || Promise.resolve());
            } finally {
              manualSignOutRef.current = false;
            }
            if (typeof window !== 'undefined') {
              window.localStorage.removeItem(SELECTED_BUSINESS_STORAGE_KEY);
            }
            loadedWorkspaceKeyRef.current = null;
            setRequestedBusinessId(null);
            setAuthUser(null);
            setAccessToken(null);
            setSnapshot(null);
            setAuthBannerMsg('Your session expired or is no longer valid. Please sign in again.');
            setAuthInitialView('login');
            setScreenMode('auth');
            replaceRouteUrl('login');
            return;
          }
          if (err.status === 403 && bizIdOverride) {
            if (typeof window !== 'undefined') {
              window.localStorage.removeItem(SELECTED_BUSINESS_STORAGE_KEY);
            }
            setRequestedBusinessId(null);
            return;
          }
        }

        if (isOfflineOrNetworkError(err) && fallbackCacheKey) {
          const cached = await loadCachedWorkspaceSnapshot(fallbackCacheKey);
          if (cached?.snapshot) {
            setSnapshot(cached.snapshot);
            setErrorMsg('You are offline. Showing your cached shop ledger; changes will sync automatically when online.');
            return;
          }
        }

        const msg = err instanceof Error ? err.message : 'Unable to connect to workspace API.';
        const code = err instanceof ApiRequestError ? err.code : undefined;
        if (
          code === 'SCHEMA_NOT_READY' ||
          /schema cache|could not find the table|relation .* does not exist/i.test(msg)
        ) {
          setSchemaNotReady(true);
          apiFetchJson<{ sql?: string }>('/api/setup/schema-sql')
            .then((d) => {
              if (d?.sql) setSchemaSql(d.sql);
            })
            .catch(() => {});
        }
        setErrorMsg(msg);
      } finally {
        setLoadingWorkspace(false);
      }
    },
    []
  );

  useEffect(() => {
    void loadDiagnostics();
  }, [loadDiagnostics]);

  // Listen to browser navigation (/store/:slug), notification deep-links, online/offline, and outbox updates
  useEffect(() => {
    if (typeof window === 'undefined') return;

    const handlePopState = () => {
      const slug = readStoreSlugFromLocation();
      setPublicStoreSlug(slug);
      setIsStorePreview(readStorePreviewFromLocation());
      if (!slug && typeof window !== 'undefined') {
        const parsed = parseAppRoute(window.location.pathname);
        if (parsed.route === 'landing') {
          if (!authModeRef.current) {
            setScreenMode('landing');
          }
        } else if (parsed.route === 'login') {
          if (!authModeRef.current) {
            setAuthInitialView('login');
            setScreenMode('auth');
          }
        } else if (parsed.route === 'signup') {
          if (!authModeRef.current) {
            setAuthInitialView('register');
            setScreenMode('auth');
          }
        } else if (parsed.route === 'forgot-password') {
          if (!authModeRef.current) {
            setAuthInitialView('forgot');
            setScreenMode('auth');
          }
        } else if (parsed.route === 'reset-password') {
          setAuthInitialView('recovery');
          setScreenMode('auth');
        } else if (parsed.route === 'dashboard') {
          if (authModeRef.current) {
            setScreenMode('workspace');
          } else {
            setAuthInitialView('login');
            setScreenMode('auth');
            replaceRouteUrl('login');
          }
        }
      }
      const sp = new URLSearchParams(window.location.search);
      const targetMod = sanitizeModuleId(sp.get('module'));
      const remId = sp.get('reminderId');
      if (targetMod) {
        setActiveModule(targetMod);
        window.scrollTo({ top: 0, behavior: 'auto' });
      } else if (!slug && parseAppRoute(window.location.pathname).route === 'dashboard') {
        setActiveModule('overview');
        window.scrollTo({ top: 0, behavior: 'auto' });
      }
      if (remId) {
        setHighlightReminderId(remId);
      }
    };

    const handleOnline = () => {
      setIsOnline(true);
      void handleSyncNow();
    };
    const handleOffline = () => {
      setIsOnline(false);
    };
    const handleOutboxChanged = () => {
      void refreshOutboxList();
    };
    const handleNavReminder = (ev: Event) => {
      const detail = (ev as CustomEvent<{ reminderId?: string | null }>).detail;
      navigateToModule('reminders', { reminderId: detail?.reminderId || null });
    };
    const handleNavNotification = (ev: Event) => {
      const detail = (
        ev as CustomEvent<{
          module?: string | null;
          reminderId?: string | null;
          notificationId?: string | null;
        }>
      ).detail;
      const targetMod = sanitizeModuleId(detail?.module) || 'notifications';
      navigateToModule(targetMod, detail?.reminderId ? { reminderId: detail.reminderId } : undefined);
      if (detail?.notificationId) {
        void markNotificationRead(apiHeaders, detail.notificationId)
          .then((res) => {
            setNotifications((prev) =>
              prev.map((item) => (item.id === res.notification.id ? res.notification : item))
            );
            setUnreadNotificationCount((prev) => Math.max(0, prev - 1));
          })
          .catch(() => {});
      }
    };
    const handleSwMessage = (ev: MessageEvent) => {
      const data = ev.data as {
        type?: string;
        module?: string | null;
        reminderId?: string | null;
        notificationId?: string | null;
        url?: string;
      } | null;
      if (data?.type === 'VV_NOTIFICATION_CLICK') {
        const targetMod = sanitizeModuleId(data.module) || (data.reminderId ? 'reminders' : 'notifications');
        navigateToModule(targetMod, data.reminderId ? { reminderId: data.reminderId } : undefined);
        if (data.notificationId) {
          void markNotificationRead(apiHeaders, data.notificationId)
            .then((res) => {
              setNotifications((prev) =>
                prev.map((item) => (item.id === res.notification.id ? res.notification : item))
              );
              setUnreadNotificationCount((prev) => Math.max(0, prev - 1));
            })
            .catch(() => {});
        }
      }
    };

    window.addEventListener('popstate', handlePopState);
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    window.addEventListener('vv-outbox-changed', handleOutboxChanged);
    window.addEventListener('vv-navigate-reminder', handleNavReminder);
    window.addEventListener('vv-navigate-notification', handleNavNotification);
    navigator.serviceWorker?.addEventListener('message', handleSwMessage);

    return () => {
      window.removeEventListener('popstate', handlePopState);
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
      window.removeEventListener('vv-outbox-changed', handleOutboxChanged);
      window.removeEventListener('vv-navigate-reminder', handleNavReminder);
      window.removeEventListener('vv-navigate-notification', handleNavNotification);
      navigator.serviceWorker?.removeEventListener('message', handleSwMessage);
    };
  }, [handleSyncNow, refreshOutboxList, apiHeaders, navigateToModule]);

  useEffect(() => {
    void refreshOutboxList();
  }, [refreshOutboxList]);

  // Supabase session restoration, email verification / OAuth callback handling & password recovery
  useEffect(() => {
    const callbackInfo = readCallbackParams();
    if (callbackInfo.isRecovery) {
      passwordRecoveryModeRef.current = true;
    }
    if (callbackInfo.errorText) {
      setAuthBannerMsg(callbackInfo.errorText);
      setAuthInitialView(callbackInfo.isRecovery ? 'forgot' : 'login');
      setScreenMode('auth');
    }

    let mounted = true;
    let unsubscribeSupabase: (() => void) | null = null;

    const cleanUrlToRoute = (
      targetRoute: 'landing' | 'login' | 'signup' | 'forgot-password' | 'reset-password' | 'dashboard'
    ) => {
      if (typeof window === 'undefined') return;
      const sp = new URLSearchParams(window.location.search);
      const storeParam = sp.get('store');
      if (storeParam) {
        window.history.replaceState({}, '', `${getAppBasePath()}?store=${encodeURIComponent(storeParam)}`);
        return;
      }
      replaceRouteUrl(targetRoute);
    };

    const initAuth = async () => {
      await initSupabaseRuntimeConfig();
      if (!mounted) return;

      const supabase = getSupabaseBrowserClient();
      const applySession = (session: Session | null, eventName?: string) => {
        if (eventName === 'PASSWORD_RECOVERY' || (passwordRecoveryModeRef.current && session?.user)) {
          passwordRecoveryModeRef.current = true;
          setAccessToken(session?.access_token || null);
          setAuthUser(null);
          setSnapshot(null);
          loadedWorkspaceKeyRef.current = null;
          setAuthInitialView('recovery');
          setScreenMode('auth');
          cleanUrlToRoute('reset-password');
          return;
        }

        if (session?.user) {
          manualSignOutRef.current = false;
          const metaLang = session.user.user_metadata?.preferred_language as LanguageCode | undefined;
          const hasExplicitLang = Boolean(metaLang && SUPPORTED_LANGUAGES.some((l) => l.code === metaLang));
          const profile = buildAuthUserFromSessionUser(session.user, languageRef.current);
          if (hasExplicitLang && metaLang) {
            setLanguage(metaLang);
          }
          setAccessToken(session.access_token);
          setAuthUser((prev) => {
            if (eventName === 'TOKEN_REFRESHED' && prev?.mode === 'supabase' && prev.id === profile.id) {
              return prev;
            }
            return profile;
          });
          setAuthBannerMsg(null);
          setAuthInfoMsg(null);
          const intended = consumeIntendedDestination();
          let resolvedMod: AppModuleId = activeModuleRef.current;
          if (intended) {
            const targetMod = sanitizeModuleId(intended.module);
            if (targetMod) {
              resolvedMod = targetMod;
              setActiveModule(targetMod);
            }
            if (intended.reminderId) setHighlightReminderId(intended.reminderId);
          }
          setScreenMode('workspace');
          if (!readStoreSlugFromLocation()) {
            replaceRouteUrl('dashboard', false, resolvedMod);
          }
          return;
        }

        if (authModeRef.current === 'demo') {
          return;
        }

        setAccessToken(null);
        if (eventName === 'SIGNED_OUT') {
          const wasSupabase = authModeRef.current === 'supabase';
          loadedWorkspaceKeyRef.current = null;
          setAuthUser((prev) => (prev?.mode === 'demo' ? prev : null));
          setSnapshot(null);
          setNeedsBusinessSetup(false);
          if (wasSupabase && !manualSignOutRef.current) {
            setAuthBannerMsg('Your session has expired. Please sign in again.');
            setAuthInitialView('login');
            setScreenMode('auth');
            cleanUrlToRoute('login');
          }
          manualSignOutRef.current = false;
        } else {
          setAuthUser((prev) => (prev?.mode === 'demo' ? prev : null));
        }
      };

      const pkceCode = callbackInfo.pkceCode;

      if (supabase) {
        const { data: sub } = supabase.auth.onAuthStateChange((event, session) => {
          if (!mounted) return;
          if (event === 'PASSWORD_RECOVERY') {
            passwordRecoveryModeRef.current = true;
          }
          if (callbackInfo.errorText && !session) {
            return;
          }
          applySession(session, event);
        });
        unsubscribeSupabase = () => sub.subscription.unsubscribe();

        // Await GoTrueClient's initialize() directly so any URL/PKCE callback error is preserved
        // rather than swallowed by getSession().
        const initResult = await supabase.auth.initialize().catch((err) => ({ error: err }));
        if (!mounted) return;

        // Support Supabase custom email templates using ?token_hash=...&type=signup|recovery|email
        if (callbackInfo.tokenHash && callbackInfo.otpType && !callbackInfo.errorText) {
          const validOtpTypes: EmailOtpType[] = ['signup', 'recovery', 'email', 'magiclink', 'email_change', 'invite'];
          const otpType = validOtpTypes.includes(callbackInfo.otpType as EmailOtpType)
            ? (callbackInfo.otpType as EmailOtpType)
            : 'email';
          const { data: otpData, error: otpError } = await supabase.auth.verifyOtp({
            token_hash: callbackInfo.tokenHash,
            type: otpType,
          });
          if (!mounted) return;
          if (otpError) {
            setAuthBannerMsg(mapAuthError(otpError, otpType === 'recovery' ? 'recovery' : 'verify'));
            const fallbackView = otpType === 'recovery' ? 'forgot' : 'login';
            setAuthInitialView(fallbackView);
            setScreenMode('auth');
            cleanUrlToRoute(otpType === 'recovery' ? 'forgot-password' : 'login');
            setAuthChecking(false);
            return;
          }
          if (otpType === 'recovery') {
            passwordRecoveryModeRef.current = true;
          }
          if (otpData.session) {
            applySession(otpData.session, otpType === 'recovery' ? 'PASSWORD_RECOVERY' : 'SIGNED_IN');
            setAuthChecking(false);
            return;
          }
          setAuthInfoMsg('Account confirmed. Sign in below to access your workspace.');
          setAuthInitialView('login');
          setScreenMode('auth');
          cleanUrlToRoute('login');
          setAuthChecking(false);
          return;
        }

        const { data, error } = await supabase.auth.getSession();
        if (!mounted) return;

        if (!callbackInfo.errorText && data.session) {
          applySession(data.session, callbackInfo.isRecovery ? 'PASSWORD_RECOVERY' : undefined);
          setAuthChecking(false);
          return;
        }

        const initError = (initResult as { error?: unknown } | null)?.error || error || null;
        if (initError && callbackInfo.hasAuthParams) {
          const errStr =
            initError instanceof Error ? initError.message.toLowerCase() : String(initError).toLowerCase();
          if (
            pkceCode &&
            !callbackInfo.isRecovery &&
            (errStr.includes('code verifier') || errStr.includes('code_verifier') || errStr.includes('pkce'))
          ) {
            setAuthBannerMsg(mapAuthError(initError, callbackInfo.isCallbackRoute ? 'oauth' : 'verify'));
          } else {
            setAuthBannerMsg(mapAuthError(initError, callbackInfo.isRecovery ? 'recovery' : 'oauth'));
          }
          setAuthInitialView(callbackInfo.isRecovery ? 'forgot' : 'login');
          setScreenMode('auth');
          cleanUrlToRoute(callbackInfo.isRecovery ? 'forgot-password' : 'login');
          setAuthChecking(false);
          return;
        }

        if (pkceCode && !callbackInfo.errorText) {
          const exchRes = await supabase.auth
            .exchangeCodeForSession(pkceCode)
            .catch((exchErr) => ({ data: { session: null }, error: exchErr }));
          if (!mounted) return;
          if (exchRes.data?.session) {
            applySession(exchRes.data.session, callbackInfo.isRecovery ? 'PASSWORD_RECOVERY' : 'SIGNED_IN');
            setAuthChecking(false);
            return;
          }
          const exchErr = exchRes.error || new Error('Session code verifier not found in storage.');
          setAuthBannerMsg(
            mapAuthError(exchErr, callbackInfo.isRecovery ? 'recovery' : 'oauth')
          );
          setAuthInitialView(callbackInfo.isRecovery ? 'forgot' : 'login');
          setScreenMode('auth');
          cleanUrlToRoute(callbackInfo.isRecovery ? 'forgot-password' : 'login');
          setAuthChecking(false);
          return;
        }
      }

      // Google OAuth standalone auto-launch gated behind GOOGLE_SIGN_IN_ENABLED
      if (
        GOOGLE_SIGN_IN_ENABLED &&
        supabase &&
        callbackInfo.autoGoogleOAuth &&
        !isEmbeddedFrame() &&
        !callbackInfo.errorText &&
        !pkceCode
      ) {
        setAuthInitialView(callbackInfo.requestedAuthView === 'register' ? 'register' : 'login');
        setScreenMode('auth');
        cleanUrlToRoute(callbackInfo.requestedAuthView === 'register' ? 'signup' : 'login');
        try {
          const { error: oauthErr } = await supabase.auth.signInWithOAuth({
            provider: 'google',
            options: {
              redirectTo: getOAuthCallbackUrl(),
              queryParams: { access_type: 'offline', prompt: 'select_account' },
            },
          });
          if (oauthErr) throw oauthErr;
          window.setTimeout(() => {
            if (mounted) setAuthChecking(false);
          }, 4000);
          return;
        } catch (oauthErr) {
          if (!mounted) return;
          setAuthBannerMsg(mapAuthError(oauthErr, 'oauth'));
          setAuthChecking(false);
          return;
        }
      }

      if (callbackInfo.errorText) {
        cleanUrlToRoute(callbackInfo.isRecovery ? 'forgot-password' : 'login');
      } else if (callbackInfo.isCallbackRoute) {
        setAuthBannerMsg('Authentication callback did not include an active session. Please sign in below.');
        setAuthInitialView('login');
        setScreenMode('auth');
        cleanUrlToRoute('login');
      } else if (callbackInfo.isResetRoute) {
        passwordRecoveryModeRef.current = false;
        setAuthBannerMsg('Open the password reset link from your email, or request a new reset link below.');
        setAuthInitialView('forgot');
        setScreenMode('auth');
        cleanUrlToRoute('forgot-password');
      } else if (callbackInfo.routeName === 'dashboard') {
        if (typeof window !== 'undefined') {
          const sp = new URLSearchParams(window.location.search);
          const urlMod = sanitizeModuleId(sp.get('module')) || 'overview';
          const urlRemId = sp.get('reminderId') || undefined;
          saveIntendedDestination({ module: urlMod, reminderId: urlRemId });
        }
        setAuthInitialView('login');
        setScreenMode('auth');
        cleanUrlToRoute('login');
      } else if (callbackInfo.routeName === 'signup' || callbackInfo.requestedAuthView === 'register') {
        setAuthInitialView('register');
        setScreenMode('auth');
      } else if (callbackInfo.routeName === 'forgot-password') {
        setAuthInitialView('forgot');
        setScreenMode('auth');
      } else if (callbackInfo.routeName === 'login' || callbackInfo.hasAuthParams) {
        setAuthInitialView('login');
        setScreenMode('auth');
      }

      setAuthChecking(false);
    };

    void initAuth();

    return () => {
      mounted = false;
      unsubscribeSupabase?.();
    };
  }, []);

  // Load workspace snapshot when authenticated or in Demo Mode (skipped during password recovery or background token refresh)
  useEffect(() => {
    if (!authUser || passwordRecoveryModeRef.current) {
      if (!authUser) {
        loadedWorkspaceKeyRef.current = null;
        setSnapshot(null);
      }
      return;
    }
    if (authUser.mode === 'supabase' && !accessToken) return;
    const workspaceKey = `${authUser.mode}:${authUser.id}:${requestedBusinessId || 'default'}`;
    if (loadedWorkspaceKeyRef.current === workspaceKey) {
      return;
    }
    loadedWorkspaceKeyRef.current = workspaceKey;
    void loadWorkspace(authUser.mode, accessToken, requestedBusinessId);
  }, [authUser, accessToken, requestedBusinessId, loadWorkspace]);

  const loadNotificationState = useCallback(async () => {
    if (!snapshot || publicStoreSlug || !authUser) return;
    setNotificationsLoading(true);
    try {
      const [notifRes, prefRes] = await Promise.all([
        fetchNotifications(apiHeaders, { limit: 100 }),
        fetchNotificationPreferences(apiHeaders),
      ]);
      setNotifications(notifRes.notifications || []);
      setUnreadNotificationCount(notifRes.unreadCount || 0);
      if (notifRes.notifications?.[0]?.createdAt) {
        lastNotifSyncTsRef.current = notifRes.notifications[0].createdAt;
      }
      if (prefRes.preferences) {
        setNotifPreferences(prefRes.preferences);
      }
    } catch {
      setNotifPreferences((prev) =>
        prev || buildDefaultNotificationPreferences(authUser.id, snapshot.business.id)
      );
    } finally {
      setNotificationsLoading(false);
    }
  }, [snapshot?.business.id, publicStoreSlug, authUser?.id, apiHeaders]);

  const handleUpdateNotificationPreferences = useCallback(
    async (patch: Partial<NotificationPreferences>) => {
      if (!snapshot || !authUser) return;
      setNotifPreferences((prev) => {
        const base = prev || buildDefaultNotificationPreferences(authUser.id, snapshot.business.id);
        return {
          ...base,
          ...patch,
          soundCategories: patch.soundCategories
            ? { ...base.soundCategories, ...patch.soundCategories }
            : base.soundCategories,
          categoryToggles: patch.categoryToggles
            ? { ...base.categoryToggles, ...patch.categoryToggles }
            : base.categoryToggles,
        };
      });
      try {
        const res = await updateNotificationPreferences(apiHeaders, patch);
        if (res.preferences) {
          setNotifPreferences(res.preferences);
        }
      } catch {
        // Re-sync cleanly if offline fails
      }
    },
    [snapshot?.business.id, authUser?.id, apiHeaders]
  );

  // Live browser notification permission listener (Settings / OS site-settings changes apply immediately)
  useEffect(() => {
    if (!snapshot || publicStoreSlug || !authUser) return;
    return subscribeNotificationPermissionChanges((nextPerm) => {
      if (nextPerm === 'granted') {
        if (notifPreferencesRef.current && notifPreferencesRef.current.onboardingStatus !== 'enabled') {
          void handleUpdateNotificationPreferences({ onboardingStatus: 'enabled' });
        }
        if (diagnostics?.pushStatus === 'configured') {
          void subscribeBrowserToPush(apiHeaders).catch(() => {});
        }
      }
    });
  }, [snapshot?.business.id, publicStoreSlug, authUser?.id, diagnostics?.pushStatus, apiHeaders, handleUpdateNotificationPreferences]);

  const handleMarkNotificationRead = useCallback(
    async (id: string) => {
      let decremented = false;
      setNotifications((prev) =>
        prev.map((item) => {
          if (item.id === id && !item.isRead) {
            decremented = true;
            return { ...item, isRead: true, readAt: new Date().toISOString() };
          }
          return item;
        })
      );
      if (decremented) {
        setUnreadNotificationCount((prev) => Math.max(0, prev - 1));
      }
      try {
        const res = await markNotificationRead(apiHeaders, id);
        setNotifications((prev) =>
          prev.map((item) => (item.id === id ? res.notification : item))
        );
      } catch {
        void loadNotificationState();
      }
    },
    [apiHeaders, loadNotificationState]
  );

  const handleMarkAllNotificationsRead = useCallback(async () => {
    const nowIso = new Date().toISOString();
    setNotifications((prev) => prev.map((item) => (item.isRead ? item : { ...item, isRead: true, readAt: nowIso })));
    setUnreadNotificationCount(0);
    try {
      await markAllNotificationsRead(apiHeaders);
    } catch {
      void loadNotificationState();
    }
  }, [apiHeaders, loadNotificationState]);

  const handleDeleteNotification = useCallback(
    async (id: string) => {
      let wasUnread = false;
      setNotifications((prev) => {
        const target = prev.find((item) => item.id === id);
        if (target && !target.isRead) wasUnread = true;
        return prev.filter((item) => item.id !== id);
      });
      if (wasUnread) {
        setUnreadNotificationCount((prev) => Math.max(0, prev - 1));
      }
      setLiveToastNotifications((prev) => prev.filter((item) => item.id !== id));
      try {
        await deleteNotificationRecord(apiHeaders, id);
      } catch {
        void loadNotificationState();
      }
    },
    [apiHeaders, loadNotificationState]
  );

  const handleOpenNotification = useCallback(
    async (notif: AppNotificationRecord) => {
      if (!notif.isRead) {
        void handleMarkNotificationRead(notif.id);
      }
      setLiveToastNotifications((prev) => prev.filter((item) => item.id !== notif.id));
      const targetMod = sanitizeModuleId(notif.targetModule) || 'notifications';
      navigateToModule(
        targetMod,
        notif.relatedRecordType === 'reminder' && notif.relatedRecordId
          ? { reminderId: notif.relatedRecordId }
          : undefined
      );
      if (notif.category === 'orders') {
        setNewOrderAlerts([]);
      }
    },
    [handleMarkNotificationRead, navigateToModule]
  );

  const handleSendTestNotification = useCallback(async () => {
    const res = await triggerTestNotification(apiHeaders, { sendPush: true });
    if (res.notification) {
      const created = res.notification;
      setNotifications((prev) => {
        if (prev.some((n) => n.id === created.id)) return prev;
        return [created, ...prev];
      });
    }
  }, [apiHeaders]);

  // Real-time authenticated SSE notification stream & workspace notification loading
  useEffect(() => {
    if (!snapshot || publicStoreSlug || !authUser || !isOnline) {
      if (!snapshot || !authUser) {
        setNotifications([]);
        setUnreadNotificationCount(0);
        setNotifPreferences(null);
        setLiveToastNotifications([]);
        setOnboardingDismissedSession(false);
      }
      return;
    }

    void loadNotificationState();

    const stream = connectNotificationStream({
      apiHeaders,
      onConnected: (info) => {
        setUnreadNotificationCount(info.unreadCount);
        if (info.isReconnect) {
          void fetchNotifications(apiHeaders, {
            since: lastNotifSyncTsRef.current || undefined,
            limit: 50,
          })
            .then((catchup) => {
              setUnreadNotificationCount(catchup.unreadCount);
              if (catchup.notifications.length > 0) {
                lastNotifSyncTsRef.current = catchup.notifications[0].createdAt;
                setNotifications((prev) => {
                  const existing = new Set(prev.map((x) => x.id));
                  const fresh = catchup.notifications.filter((x) => !existing.has(x.id));
                  return fresh.length > 0 ? [...fresh, ...prev].slice(0, 150) : prev;
                });
              }
            })
            .catch(() => {});
        }
      },
      onNotification: (incoming) => {
        lastNotifSyncTsRef.current = incoming.createdAt;
        if (incoming.relatedRecordType === 'order' && incoming.relatedRecordId) {
          sseNotifiedOrderIdsRef.current.add(incoming.relatedRecordId);
        }

        let isNew = false;
        setNotifications((prev) => {
          if (prev.some((n) => n.id === incoming.id)) return prev;
          isNew = true;
          return [incoming, ...prev].slice(0, 150);
        });
        if (!incoming.isRead) {
          setUnreadNotificationCount((prev) => (isNew ? prev + 1 : prev));
        }

        setLiveToastNotifications((prev) => {
          if (prev.some((x) => x.id === incoming.id)) return prev;
          return [incoming, ...prev].slice(0, 4);
        });

        if (incoming.priority !== 'high') {
          window.setTimeout(() => {
            setLiveToastNotifications((prev) => prev.filter((x) => x.id !== incoming.id));
          }, 10000);
        }

        void playNotificationChime({
          priority: incoming.priority,
          category: incoming.category,
          prefs: notifPreferencesRef.current,
          notificationId: incoming.id,
        }).then((chime) => {
          if (chime.blockedByAutoplay) {
            setAudioAutoplayBlocked(true);
          } else if (chime.played) {
            setAudioAutoplayBlocked(false);
          }
        });

        if (
          typeof document !== 'undefined' &&
          document.hidden &&
          typeof window !== 'undefined' &&
          'Notification' in window &&
          window.Notification.permission === 'granted'
        ) {
          void showBrowserAlertNotification({
            title: incoming.title,
            body: incoming.description,
            tag: `vv-notif-${incoming.id}`,
            notificationId: incoming.id,
            module: incoming.targetModule,
            relatedRecordId: incoming.relatedRecordId,
            reminderId: incoming.relatedRecordType === 'reminder' ? incoming.relatedRecordId : null,
          });
        }

        if (incoming.category === 'orders') {
          void apiFetchJson<{ orders?: StorefrontOrderRecord[] }>('/api/orders', {
            headers: { ...apiHeaders },
          })
            .then((res) => {
              if (Array.isArray(res.orders)) {
                setSnapshot((prev) => (prev ? { ...prev, orders: res.orders! } : prev));
              }
            })
            .catch(() => {});
        }
      },
    });

    return () => {
      stream.close();
    };
  }, [snapshot?.business.id, snapshot?.mode, publicStoreSlug, authUser?.id, isOnline, apiHeaders, loadNotificationState]);

  const checkDueRemindersNow = useCallback(() => {
    if (!snapshot || publicStoreSlug) {
      setDueAlertReminders([]);
      return;
    }
    const nowMs = Date.now();
    const snoozed = getSnoozedMap();
    const notified = getNotifiedKeys();

    const dueList = remindersRef.current.filter((r) => {
      if (!isReminderDueNow(r, nowMs)) return false;
      const snoozeUntil = snoozed[r.id];
      if (snoozeUntil && snoozeUntil > nowMs) return false;
      return true;
    });

    const visibleAlerts = dueList.filter((r) => !dismissedRemindersRef.current[r.id]);
    setDueAlertReminders(visibleAlerts);

    let newlyTriggeredOffline = false;
    for (const r of dueList) {
      const snoozeBucket = snoozed[r.id] ? String(snoozed[r.id]) : '0';
      const key = `${r.id}:${r.dueDate}:${r.dueTime || '09:00'}:${snoozeBucket}`;
      if (!notified.has(key)) {
        markReminderNotified(key);
        if (isOnline) {
          void triggerReminderAlert(apiHeaders, r.id, key).catch(() => {});
        } else {
          newlyTriggeredOffline = true;
          void showReminderNotification(
            `VyapaarVoice Reminder (${r.category})`,
            `${r.title} · Due ${r.dueDate}${r.dueTime ? ` at ${r.dueTime}` : ''}`,
            `vv-rem-${r.id}`,
            r.id
          );
        }
      }
    }
    if (newlyTriggeredOffline) {
      void playNotificationChime({
        priority: 'normal',
        category: 'reminders',
        prefs: notifPreferencesRef.current,
      }).then((res) => {
        if (res.blockedByAutoplay) {
          setAudioAutoplayBlocked(true);
        } else if (res.played) {
          setAudioAutoplayBlocked(false);
        }
      });
    }
  }, [snapshot?.business.id, publicStoreSlug, isOnline, apiHeaders]);

  // Re-evaluate immediately when reminders or dismissed state change
  useEffect(() => {
    checkDueRemindersNow();
  }, [checkDueRemindersNow, snapshot?.reminders, dismissedReminderIds]);

  // Stable 15s reminder interval (paused when tab hidden, refreshes on return)
  useEffect(() => {
    if (!snapshot || publicStoreSlug) return;
    void ensureNotificationServiceWorker();
    const timer = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      checkDueRemindersNow();
    }, 15000);
    const onVis = () => {
      if (!document.hidden) checkDueRemindersNow();
    };
    document.addEventListener('visibilitychange', onVis);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVis);
    };
  }, [snapshot?.business.id, publicStoreSlug, checkDueRemindersNow]);

  // Seed seen order IDs when switching business workspace and poll every 15s (visibility-aware) for live online orders
  useEffect(() => {
    if (!snapshot || publicStoreSlug || !authUser) {
      knownOrderIdsRef.current = new Set();
      seededOrdersScopeRef.current = null;
      setNewOrderAlerts([]);
      return;
    }
    const scope = `${snapshot.mode}:${snapshot.business.id}`;
    if (seededOrdersScopeRef.current !== scope) {
      seededOrdersScopeRef.current = scope;
      knownOrderIdsRef.current = new Set((snapshot.orders || []).map((o) => o.id));
    } else {
      for (const o of snapshot.orders || []) {
        knownOrderIdsRef.current.add(o.id);
      }
    }
  }, [snapshot?.business.id, snapshot?.mode, snapshot?.orders, publicStoreSlug, authUser]);

  useEffect(() => {
    if (!snapshot || publicStoreSlug || !authUser || !isOnline) return;
    let cancelled = false;

    const pollOrders = async () => {
      if (typeof document !== 'undefined' && document.hidden) return;
      try {
        const res = await apiFetchJson<{ orders?: StorefrontOrderRecord[] }>('/api/orders', {
          headers: { ...apiHeaders },
        });
        if (cancelled || !Array.isArray(res.orders)) return;

        const incoming = res.orders;
        const freshPending: StorefrontOrderRecord[] = [];
        for (const ord of incoming) {
          if (!knownOrderIdsRef.current.has(ord.id)) {
            knownOrderIdsRef.current.add(ord.id);
            if (ord.status === 'pending' && !sseNotifiedOrderIdsRef.current.has(ord.id)) {
              freshPending.push(ord);
            }
          }
        }

        const nextSig = ordersSignature(incoming);
        setSnapshot((prev) => {
          if (!prev) return prev;
          if (ordersSignature(prev.orders || []) === nextSig) return prev;
          return { ...prev, orders: incoming };
        });

        if (freshPending.length > 0) {
          setNewOrderAlerts((prev) => {
            const existingIds = new Set(prev.map((x) => x.id));
            return [...freshPending.filter((x) => !existingIds.has(x.id)), ...prev].slice(0, 5);
          });
          for (const ord of freshPending) {
            void showBrowserAlertNotification({
              title: `New Online Order: ${ord.orderCode}`,
              body: `${ord.customerName} · ₹${ord.totalAmount.toLocaleString('en-IN')} (${ord.fulfillmentType})`,
              tag: `vv-order-${ord.id}`,
              module: 'orders',
              relatedRecordId: ord.id,
            });
          }
          void playNotificationChime({
            priority: 'high',
            category: 'orders',
            prefs: notifPreferencesRef.current,
          }).then((chime) => {
            if (chime.blockedByAutoplay) setAudioAutoplayBlocked(true);
            else if (chime.played) setAudioAutoplayBlocked(false);
          });
        }
      } catch {
        // Silent background polling error
      }
    };

    const interval = window.setInterval(() => {
      void pollOrders();
    }, 15000);
    const onVisibilityChange = () => {
      if (!document.hidden) {
        void pollOrders();
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      cancelled = true;
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [snapshot?.business.id, publicStoreSlug, authUser, isOnline, apiHeaders]);

  const handleLanguageChange = async (newLang: LanguageCode) => {
    setLanguage(newLang);
    if (!authUser) return;
    const supabase = getSupabaseBrowserClient();
    if (supabase && authUser.mode === 'supabase') {
      await supabase.auth.updateUser({ data: { preferred_language: newLang } }).catch(() => {});
    }
    if (snapshot) {
      await apiFetchJson<{ snapshot?: BusinessWorkspaceSnapshot }>('/api/business', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', ...apiHeaders },
        body: JSON.stringify({ preferredLanguage: newLang }),
      })
        .then((j) => {
          if (j.snapshot) setSnapshot(j.snapshot);
        })
        .catch(() => {});
    }
  };

  const handleEnterDemoMode = () => {
    passwordRecoveryModeRef.current = false;
    setNeedsBusinessSetup(false);
    setSchemaNotReady(false);
    setErrorMsg(null);
    setAuthBannerMsg(null);
    setAuthInfoMsg(null);
    setAuthUser({
      id: 'demo-preview',
      email: 'demo@vyapaarvoice.local',
      fullName: 'Rajesh Sharma',
      mobileNumber: '9823000000',
      preferredLanguage: language,
      businessName: 'Sharma Kirana & General Store',
      businessType: 'Kirana & General Store',
      businessLocation: 'Pune, Maharashtra',
      mode: 'demo',
      authProvider: 'demo',
    });
    setAccessToken(null);
    setActiveModule('overview');
    setScreenMode('workspace');
    replaceRouteUrl('dashboard', true);
  };

  const handleSignOut = async () => {
    manualSignOutRef.current = true;
    passwordRecoveryModeRef.current = false;
    clearIntendedDestination();
    const supabase = getSupabaseBrowserClient();
    try {
      if (authUser?.mode === 'supabase' && supabase) {
        await supabase.auth.signOut().catch(() => {});
      }
    } finally {
      manualSignOutRef.current = false;
    }
    if (typeof window !== 'undefined') {
      window.localStorage.removeItem(SELECTED_BUSINESS_STORAGE_KEY);
    }
    loadedWorkspaceKeyRef.current = null;
    setRequestedBusinessId(null);
    setAuthUser(null);
    setAccessToken(null);
    setSnapshot(null);
    setNeedsBusinessSetup(false);
    setSchemaNotReady(false);
    setErrorMsg(null);
    setAuthBannerMsg(null);
    setAuthInfoMsg(null);
    setNotifications([]);
    setUnreadNotificationCount(0);
    setNotifPreferences(null);
    setLiveToastNotifications([]);
    setOnboardingDismissedSession(false);
    setActiveModule('overview');
    setAuthInitialView('login');
    setScreenMode('auth');
    replaceRouteUrl('login', true);
  };

  const handleCompleteBusinessSetup = async (e: React.FormEvent) => {
    e.preventDefault();
    if (setupBusy || setupSubmittingRef.current || !accessToken) return;
    setSetupError(null);

    const cleanOwner = setupOwnerName.trim();
    const cleanBiz = setupBusinessName.trim();
    const cleanLocation = setupBusinessLocation.trim();
    const cleanMobile = setupMobile.trim();

    if (!cleanOwner || !cleanBiz || !cleanLocation) {
      setSetupError('Please enter your name, business name, and location.');
      return;
    }
    if (cleanMobile && cleanMobile.replace(/\D/g, '').length < 10) {
      setSetupError('Please enter a valid 10-digit mobile number.');
      return;
    }

    setupSubmittingRef.current = true;
    setSetupBusy(true);
    try {
      const supabase = getSupabaseBrowserClient();
      if (supabase) {
        await supabase.auth
          .updateUser({
            data: {
              full_name: cleanOwner,
              mobile_number: cleanMobile,
              business_name: cleanBiz,
              business_type: setupBusinessType,
              business_location: cleanLocation,
              preferred_language: language,
            },
          })
          .catch(() => {});
      }

      const json = await apiFetchJson<{ snapshot?: BusinessWorkspaceSnapshot }>('/api/business/setup', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify({
          ownerName: cleanOwner,
          mobileNumber: cleanMobile,
          businessName: cleanBiz,
          businessType: setupBusinessType,
          businessLocation: cleanLocation,
          preferredLanguage: language,
        }),
      });

      if (!json.snapshot) {
        throw new Error('Business setup succeeded, but workspace data could not be loaded.');
      }

      setSnapshot(json.snapshot);
      setNeedsBusinessSetup(false);
      setRequestedBusinessId(json.snapshot.business.id);
      if (typeof window !== 'undefined') {
        window.localStorage.setItem(SELECTED_BUSINESS_STORAGE_KEY, json.snapshot.business.id);
      }
      setAuthUser((prev) =>
        prev
          ? {
              ...prev,
              fullName: cleanOwner,
              mobileNumber: cleanMobile,
              businessName: json.snapshot!.business.name,
              businessType: json.snapshot!.business.businessType,
              businessLocation: json.snapshot!.business.location,
            }
          : prev
      );
    } catch (err) {
      setSetupError(err instanceof Error ? err.message : 'Unable to save business profile.');
    } finally {
      setupSubmittingRef.current = false;
      setSetupBusy(false);
    }
  };

  const handleOpenPublicStore = (slug: string, opts?: { preview?: boolean }) => {
    const usePreview = Boolean(opts?.preview ?? true);
    setPublicStoreSlug(slug);
    setIsStorePreview(usePreview);
    const targetPath = buildAppRoutePath('store', slug);
    window.history.pushState({}, '', usePreview ? `${targetPath}?preview=1` : targetPath);
  };

  const handleExitPublicStore = () => {
    setPublicStoreSlug(null);
    setIsStorePreview(false);
    replaceRouteUrl(authUser ? 'dashboard' : 'landing', true, authUser ? activeModule : undefined);
  };

  if (publicStoreSlug) {
    if (isStorePreview && authChecking) {
      return <PageScreenSkeleton />;
    }
    return (
      <Suspense fallback={<PageScreenSkeleton />}>
        <PublicStorefrontView
          slug={publicStoreSlug}
          previewMode={Boolean(isStorePreview && authUser)}
          authHeaders={authUser ? apiHeaders : undefined}
          canSwitchToOwnerPreview={Boolean(authUser && !isStorePreview)}
          onSwitchToOwnerPreview={() => handleOpenPublicStore(publicStoreSlug, { preview: true })}
          onExitStorefront={handleExitPublicStore}
        />
      </Suspense>
    );
  }

  if (authChecking) {
    return <PageScreenSkeleton />;
  }

  if (!authUser && screenMode === 'landing') {
    return (
      <Suspense fallback={<PageScreenSkeleton />}>
        <LandingPage
          language={language}
          onLanguageChange={handleLanguageChange}
          onGetStarted={() => {
            setAuthBannerMsg(null);
            setAuthInfoMsg(null);
            setAuthInitialView('register');
            setScreenMode('auth');
            replaceRouteUrl('signup', true);
          }}
          onSignIn={() => {
            setAuthBannerMsg(null);
            setAuthInfoMsg(null);
            setAuthInitialView('login');
            setScreenMode('auth');
            replaceRouteUrl('login', true);
          }}
          onExploreDemo={handleEnterDemoMode}
        />
      </Suspense>
    );
  }

  if (!authUser) {
    return (
      <Suspense fallback={<PageScreenSkeleton />}>
        <AuthScreen
          language={language}
          onLanguageChange={handleLanguageChange}
          diagnostics={diagnostics}
          diagnosticsStatus={diagnosticsStatus}
          diagnosticsError={diagnosticsError}
          onRetryDiagnostics={() => {
            void handleRetryDiagnostics();
          }}
          initialView={authInitialView}
          externalBannerMsg={authBannerMsg}
          externalInfoMsg={authInfoMsg}
          onClearExternalBanner={() => setAuthBannerMsg(null)}
          onClearExternalInfo={() => setAuthInfoMsg(null)}
          onViewChange={(nextView) => {
            setAuthInitialView(nextView);
            if (nextView === 'register') replaceRouteUrl('signup', true);
            else if (nextView === 'forgot') replaceRouteUrl('forgot-password', true);
            else if (nextView === 'recovery') replaceRouteUrl('reset-password', true);
            else replaceRouteUrl('login', true);
          }}
          onBackToLanding={() => {
            passwordRecoveryModeRef.current = false;
            setAuthBannerMsg(null);
            setAuthInfoMsg(null);
            setScreenMode('landing');
            replaceRouteUrl('landing', true);
          }}
          onRecoveryComplete={async () => {
            passwordRecoveryModeRef.current = false;
            const supabase = getSupabaseBrowserClient();
            const { data } = (await supabase?.auth.getSession()) || { data: { session: null } };
            if (data.session?.user) {
              const profile = buildAuthUserFromSessionUser(data.session.user, language);
              setAccessToken(data.session.access_token);
              setAuthUser(profile);
              setActiveModule('overview');
              setScreenMode('workspace');
              replaceRouteUrl('dashboard');
            } else {
              setAuthBannerMsg(null);
              setAuthInfoMsg('Your password has been updated. Sign in with your new password.');
              setAuthInitialView('login');
              setScreenMode('auth');
              replaceRouteUrl('login');
            }
          }}
          onAuthenticated={async (profile, tokenOverride) => {
            if (profile.mode === 'demo') {
              handleEnterDemoMode();
              return;
            }
            passwordRecoveryModeRef.current = false;
            setAuthBannerMsg(null);
            setAuthInfoMsg(null);
            let resolvedToken = tokenOverride || null;
            if (!resolvedToken) {
              const supabase = getSupabaseBrowserClient();
              const { data } = (await supabase?.auth.getSession()) || { data: { session: null } };
              resolvedToken = data.session?.access_token || null;
            }
            const intended = consumeIntendedDestination();
            let resolvedMod: AppModuleId = activeModuleRef.current;
            if (intended) {
              const targetModule = sanitizeModuleId(intended.module);
              if (targetModule) {
                resolvedMod = targetModule;
                setActiveModule(targetModule);
              }
              if (intended.reminderId) {
                setHighlightReminderId(intended.reminderId);
              }
            }
            setAccessToken(resolvedToken);
            setAuthUser(profile);
            setLanguage(profile.preferredLanguage);
            setScreenMode('workspace');
            replaceRouteUrl('dashboard', true, resolvedMod);
          }}
        />
      </Suspense>
    );
  }

  const renderActiveModule = () => {
    if (!snapshot) return null;

    if (activeModule === 'overview') {
      return (
        <DashboardView
          snapshot={snapshot}
          language={language}
          t={t}
          apiHeaders={apiHeaders}
          onNavigate={navigateToModule}
        />
      );
    }

    if (activeModule === 'sales' || activeModule === 'expenses') {
      return (
        <SalesExpensesView
          mode={activeModule}
          snapshot={snapshot}
          t={t}
          apiHeaders={apiHeaders}
          onSnapshotUpdate={handleSnapshotUpdate}
          onNavigate={navigateToModule}
        />
      );
    }

    if (activeModule === 'customers' || activeModule === 'udhaar') {
      return (
        <CustomersUdhaarView
          mode={activeModule}
          snapshot={snapshot}
          language={language}
          t={t}
          apiHeaders={apiHeaders}
          onSnapshotUpdate={handleSnapshotUpdate}
        />
      );
    }

    if (activeModule === 'inventory' || activeModule === 'returns') {
      return (
        <InventoryReturnsView
          mode={activeModule}
          snapshot={snapshot}
          t={t}
          apiHeaders={apiHeaders}
          onSnapshotUpdate={handleSnapshotUpdate}
        />
      );
    }

    if (activeModule === 'ledger' || activeModule === 'pnl' || activeModule === 'reports') {
      return (
        <LedgerReportsView
          mode={activeModule}
          snapshot={snapshot}
          t={t}
          onNavigate={navigateToModule}
        />
      );
    }

    if (
      activeModule === 'voice' ||
      activeModule === 'copilot' ||
      activeModule === 'insights' ||
      activeModule === 'health_score' ||
      activeModule === 'cash_flow' ||
      activeModule === 'stock_prediction'
    ) {
      return (
        <VoiceCopilotInsightsView
          mode={activeModule}
          snapshot={snapshot}
          language={language}
          t={t}
          diagnostics={diagnostics}
          apiHeaders={apiHeaders}
          onSnapshotUpdate={handleSnapshotUpdate}
          onNavigate={navigateToModule}
        />
      );
    }

    if (
      activeModule === 'error_detector' ||
      activeModule === 'audit' ||
      activeModule === 'invoices' ||
      activeModule === 'payments'
    ) {
      return (
        <AuditErrorsInvoicesPaymentsView
          mode={activeModule}
          snapshot={snapshot}
          t={t}
          apiHeaders={apiHeaders}
          onSnapshotUpdate={handleSnapshotUpdate}
        />
      );
    }

    if (activeModule === 'orders') {
      return (
        <OrdersView
          snapshot={snapshot}
          t={t}
          apiHeaders={apiHeaders}
          onSnapshotUpdate={handleSnapshotUpdate}
        />
      );
    }

    if (activeModule === 'notifications') {
      return (
        <NotificationsView
          notifications={notifications}
          unreadCount={unreadNotificationCount}
          loading={notificationsLoading}
          onRefresh={loadNotificationState}
          onMarkRead={handleMarkNotificationRead}
          onMarkAllRead={handleMarkAllNotificationsRead}
          onDelete={handleDeleteNotification}
          onOpenNotification={handleOpenNotification}
          onSendTestNotification={handleSendTestNotification}
          onOpenSettings={() => navigateToModule('settings')}
        />
      );
    }

    return (
      <CardStorefrontOpsView
        mode={activeModule}
        snapshot={snapshot}
        language={language}
        onLanguageChange={handleLanguageChange}
        t={t}
        diagnostics={diagnostics}
        diagnosticsStatus={diagnosticsStatus}
        onRetryDiagnostics={() => {
          void handleRetryDiagnostics();
        }}
        apiHeaders={apiHeaders}
        onSnapshotUpdate={handleSnapshotUpdate}
        onOpenPublicStore={handleOpenPublicStore}
        highlightReminderId={highlightReminderId}
        onClearHighlightReminder={() => setHighlightReminderId(null)}
        notificationPreferences={notifPreferences}
        onUpdateNotificationPreferences={handleUpdateNotificationPreferences}
        onSendTestNotification={handleSendTestNotification}
        onOpenNotificationHistory={() => navigateToModule('notifications')}
      />
    );
  };

  const pendingOrderCount = (snapshot?.orders || []).filter((o) => o.status === 'pending').length;

  return (
    <LayoutShell
      activeModule={activeModule}
      onSelectModule={navigateToModule}
      language={language}
      onLanguageChange={handleLanguageChange}
      t={t}
      authUser={authUser}
      businessName={snapshot?.business.name || setupBusinessName || authUser.businessName}
      activeBusinessId={snapshot?.business.id}
      authorizedBusinesses={snapshot?.authorizedBusinesses}
      onSelectBusiness={(bizId) => {
        setRequestedBusinessId(bizId);
        if (typeof window !== 'undefined') {
          window.localStorage.setItem(SELECTED_BUSINESS_STORAGE_KEY, bizId);
        }
      }}
      onSignOut={handleSignOut}
      pendingOrderCount={pendingOrderCount}
      isOnline={isOnline}
      isSyncing={isSyncing}
      outboxItems={outboxItems}
      onSyncNow={() => void handleSyncNow()}
      onRetryOutboxItem={(item) => void handleRetryOutboxItem(item)}
      onDiscardOutboxItem={(id) => void handleDiscardOutboxItem(id)}
      notifications={notifications}
      unreadNotificationCount={unreadNotificationCount}
      onOpenNotification={(notif) => void handleOpenNotification(notif)}
      onMarkNotificationRead={(id) => void handleMarkNotificationRead(id)}
      onMarkAllNotificationsRead={() => void handleMarkAllNotificationsRead()}
      onViewAllNotifications={() => navigateToModule('notifications')}
    >
      {snapshot &&
        !needsBusinessSetup &&
        !schemaNotReady &&
        notifPreferences?.onboardingStatus === 'pending' &&
        !onboardingDismissedSession && (
          <Suspense fallback={null}>
            <NotificationOnboardingModal
              businessName={snapshot.business.name}
              apiHeaders={apiHeaders}
              preferences={notifPreferences}
              diagnosticsPushConfigured={diagnostics?.pushStatus === 'configured'}
              onSavePreferences={handleUpdateNotificationPreferences}
              onClose={() => setOnboardingDismissedSession(true)}
            />
          </Suspense>
        )}

      {liveToastNotifications.length > 0 && (
        <div className="no-print space-y-2">
          {liveToastNotifications.map((toast) => (
            <div
              key={toast.id}
              className={`rounded-2xl px-4 py-3 border flex flex-wrap items-center justify-between gap-3 text-xs shadow-xs ${
                toast.priority === 'high'
                  ? 'vv-surface-apricot border-orange-500 text-[#291D14]'
                  : 'bg-[#FFFDF5] border-amber-300/90 text-[#291D14]'
              }`}
            >
              <div className="min-w-0 space-y-0.5">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-bold text-[#9A3412]">{toast.title}</span>
                  {toast.priority === 'high' && (
                    <span className="text-[10px] font-bold uppercase tracking-wide text-red-700">
                      Priority Alert
                    </span>
                  )}
                </div>
                <div className="text-[#4A321F] truncate sm:whitespace-normal">{toast.description}</div>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                {audioAutoplayBlocked && (
                  <button
                    type="button"
                    onClick={() => {
                      void playNotificationChime({
                        priority: toast.priority,
                        category: toast.category,
                        prefs: notifPreferencesRef.current,
                        force: true,
                      }).then((res) => {
                        if (res.played) setAudioAutoplayBlocked(false);
                      });
                    }}
                    className="px-2.5 py-1.5 min-h-[34px] text-[11px] font-semibold bg-amber-100 text-amber-950 rounded-lg whitespace-nowrap"
                  >
                    Tap to Play Sound
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => void handleOpenNotification(toast)}
                  className="px-3 py-1.5 min-h-[34px] text-[11px] font-semibold text-white vv-amber-glow rounded-lg whitespace-nowrap"
                >
                  {toast.category === 'orders' ? 'View Order' : 'Open'}
                </button>
                <button
                  type="button"
                  onClick={() =>
                    setLiveToastNotifications((prev) => prev.filter((item) => item.id !== toast.id))
                  }
                  className="px-2 py-1.5 min-h-[34px] text-[11px] text-[#6E4E37] hover:text-[#291D14]"
                >
                  Dismiss
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      {newOrderAlerts.length > 0 && (
        <div className="no-print vv-surface-apricot border border-orange-400/90 rounded-2xl px-4 py-3 space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-bold text-[#9A3412]">
              New Online Order Received ({newOrderAlerts.length})
            </span>
            <button
              type="button"
              onClick={() => setNewOrderAlerts([])}
              className="text-[11px] font-semibold text-[#6E4E37] hover:text-[#291D14]"
            >
              Dismiss All
            </button>
          </div>
          <div className="space-y-1.5">
            {newOrderAlerts.slice(0, 3).map((ord) => (
              <div
                key={ord.id}
                className="flex flex-wrap items-center justify-between gap-2 bg-[#FFFDF5] border border-amber-300/70 rounded-xl px-3 py-2 text-xs"
              >
                <div className="min-w-0">
                  <span className="font-mono font-bold text-[#291D14]">{ord.orderCode}</span>
                  <span className="text-[#4A321F] ml-2">
                    {ord.customerName} · ₹{ord.totalAmount.toLocaleString('en-IN')} ({ord.fulfillmentType})
                  </span>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={() => {
                      navigateToModule('orders');
                      setNewOrderAlerts((prev) => prev.filter((x) => x.id !== ord.id));
                    }}
                    className="px-3 py-1.5 min-h-[34px] text-[11px] font-semibold text-white vv-amber-glow rounded-lg whitespace-nowrap"
                  >
                    View Order
                  </button>
                  <button
                    type="button"
                    onClick={() => setNewOrderAlerts((prev) => prev.filter((x) => x.id !== ord.id))}
                    className="px-2 py-1.5 min-h-[34px] text-[11px] text-[#6E4E37] hover:text-[#291D14]"
                  >
                    Dismiss
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {dueAlertReminders.length > 0 && (
        <div className="no-print vv-surface-apricot border border-orange-400/80 rounded-2xl px-4 py-3 space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-bold text-[#9A3412]">
              Due Reminder Alert ({dueAlertReminders.length})
            </span>
            <div className="flex flex-wrap items-center gap-3">
              {audioAutoplayBlocked && (
                <button
                  type="button"
                  onClick={() => {
                    void playReminderChimeDetailed(true).then((res) => {
                      if (res.played) setAudioAutoplayBlocked(false);
                    });
                  }}
                  className="text-[11px] font-semibold bg-amber-100 border border-amber-300 text-[#9A3412] px-2 py-0.5 rounded-lg"
                >
                  Tap to Play Alert Sound
                </button>
              )}
              <button
                type="button"
                onClick={() => navigateToModule('reminders')}
                className="text-xs font-semibold text-[#C2410C] underline"
              >
                Open Reminders
              </button>
            </div>
          </div>
          <div className="space-y-1.5">
            {dueAlertReminders.slice(0, 3).map((r) => (
              <div
                key={r.id}
                className="flex flex-wrap items-center justify-between gap-2 bg-[#FFFDF5] border border-amber-300/70 rounded-xl px-3 py-2 text-xs"
              >
                <div className="min-w-0">
                  <span className="font-semibold text-[#291D14]">{r.title}</span>
                  <span className="text-[#6E4E37] ml-2">
                    ({r.category} · {r.dueDate} {r.dueTime || ''})
                  </span>
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  <button
                    type="button"
                    onClick={async () => {
                      if (!snapshot) return;
                      try {
                        await apiMutationWithOfflineQueue({
                          snapshot,
                          method: 'PATCH',
                          url: `/api/reminders/${r.id}/toggle`,
                          label: `Complete reminder: ${r.title}`,
                          apiHeaders,
                          onSnapshotUpdate: handleSnapshotUpdate,
                        });
                      } catch {
                        // Ignore transient error
                      }
                    }}
                    className="px-2.5 py-1.5 min-h-[36px] text-[11px] font-semibold text-white vv-amber-glow rounded-lg"
                  >
                    Mark Done
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      snoozeReminderForMinutes(r.id, 10);
                      setDueAlertReminders((prev) => prev.filter((item) => item.id !== r.id));
                    }}
                    className="px-2.5 py-1.5 min-h-[36px] text-[11px] font-semibold bg-amber-100 text-amber-950 rounded-lg"
                  >
                    Snooze 10m
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setDismissedReminderIds((prev) => ({ ...prev, [r.id]: true }));
                      setDueAlertReminders((prev) => prev.filter((item) => item.id !== r.id));
                    }}
                    className="px-2 py-1.5 min-h-[36px] text-[11px] text-[#6E4E37] hover:text-[#291D14]"
                  >
                    Dismiss
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {errorMsg && !schemaNotReady && !needsBusinessSetup && (
        <div className="no-print bg-red-50 border border-red-200 rounded-2xl px-4 py-3 flex items-center justify-between gap-4 text-xs text-red-700">
          <span>{errorMsg}</span>
          <button
            type="button"
            onClick={() => void loadWorkspace(authUser.mode, accessToken, requestedBusinessId)}
            className="font-semibold underline shrink-0"
          >
            Retry
          </button>
        </div>
      )}

      {schemaNotReady ? (
        <div className="vv-surface-3d rounded-3xl p-6 sm:p-8 space-y-5 border-2 border-orange-400">
          <div className="space-y-1.5">
            <div className="text-xs font-bold uppercase tracking-wide text-orange-700">
              One-Time Supabase Database Setup Required
            </div>
            <h2 className="text-xl font-bold text-stone-900">
              Signed in as {authUser.email} — Initialize Your 17 PostgreSQL Tables
            </h2>
            <p className="text-xs text-stone-600 leading-relaxed max-w-3xl">
              Your authentication succeeded, but Supabase returned:{' '}
              <span className="font-mono text-red-700">{errorMsg}</span>. Copy the complete SQL migration below, run
              it once in your <strong>Supabase Dashboard → SQL Editor → New Query</strong>, and click{' '}
              <strong>Verify &amp; Launch Workspace</strong>.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <button
              type="button"
              disabled={!schemaSql}
              onClick={async () => {
                await navigator.clipboard.writeText(schemaSql).catch(() => {});
                setCopiedSql(true);
                setTimeout(() => setCopiedSql(false), 2500);
              }}
              className="px-5 py-2.5 text-xs font-semibold text-white vv-amber-glow rounded-xl hover:brightness-105 disabled:opacity-50"
            >
              {copiedSql ? 'Copied Full SQL Migration!' : 'Copy Full SQL Schema (001_initial_schema.sql)'}
            </button>
            <button
              type="button"
              onClick={() => {
                void loadDiagnostics();
                void loadWorkspace(authUser.mode, accessToken, requestedBusinessId);
              }}
              className="px-5 py-2.5 text-xs font-semibold bg-[#4A2511] text-[#FFF8EB] rounded-xl hover:bg-[#5E3016]"
            >
              Verify Database &amp; Launch Workspace
            </button>
            <button
              type="button"
              onClick={handleEnterDemoMode}
              className="px-4 py-2.5 text-xs font-semibold bg-[#FDECC2] border border-amber-400/70 text-[#3B2313] rounded-xl hover:bg-[#FDE2A4]"
            >
              Explore Interactive Demo Mode
            </button>
          </div>

          {schemaSql && (
            <details className="vv-surface-butter rounded-2xl p-4 text-[11px] text-[#291D14]">
              <summary className="cursor-pointer font-semibold text-[#9A3412]">
                Preview SQL Migration (450+ lines · 17 tables + RLS policies)
              </summary>
              <pre className="mt-3 max-h-72 overflow-auto font-mono whitespace-pre text-[#3B2313] bg-[#FFF8EB] p-3 rounded-xl border border-amber-300/60">
                {schemaSql}
              </pre>
            </details>
          )}
        </div>
      ) : needsBusinessSetup ? (
        <div className="vv-surface-3d rounded-3xl p-6 sm:p-8 max-w-2xl mx-auto space-y-5">
          <div className="space-y-1.5">
            <div className="text-xs font-bold uppercase tracking-wide text-[#9A3412]">
              Complete Business Onboarding
            </div>
            <h2 className="text-xl font-bold text-[#291D14]">
              Welcome{setupOwnerName ? `, ${setupOwnerName}` : ''}! Set up your business workspace
            </h2>
            <p className="text-xs text-[#5C4328] leading-relaxed">
              Signed in as <span className="font-semibold text-[#291D14]">{authUser.email}</span>. Enter your shop
              details once to create your private, isolated VyapaarVoice ledger.
            </p>
          </div>

          {setupError && (
            <div className="p-3 bg-red-50 border border-red-300 rounded-xl text-xs text-red-800">{setupError}</div>
          )}

          <form onSubmit={handleCompleteBusinessSetup} className="space-y-4">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
              <div>
                <label className="block text-xs font-medium text-[#4A321F] mb-1">Owner Name</label>
                <input
                  type="text"
                  required
                  value={setupOwnerName}
                  onChange={(e) => setSetupOwnerName(e.target.value)}
                  placeholder="Rajesh Sharma"
                  className="w-full px-3.5 py-2 text-sm bg-[#FFFDF5] border border-amber-300/80 rounded-xl focus:outline-none focus:border-orange-500"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-[#4A321F] mb-1">Mobile Number</label>
                <input
                  type="tel"
                  value={setupMobile}
                  onChange={(e) => setSetupMobile(e.target.value)}
                  placeholder="98XXXXXXXX"
                  className="w-full px-3.5 py-2 text-sm bg-[#FFFDF5] border border-amber-300/80 rounded-xl focus:outline-none focus:border-orange-500"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
              <div>
                <label className="block text-xs font-medium text-[#4A321F] mb-1">Business Name</label>
                <input
                  type="text"
                  required
                  value={setupBusinessName}
                  onChange={(e) => setSetupBusinessName(e.target.value)}
                  placeholder="Sharma Kirana & General Store"
                  className="w-full px-3.5 py-2 text-sm bg-[#FFFDF5] border border-amber-300/80 rounded-xl focus:outline-none focus:border-orange-500"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-[#4A321F] mb-1">Business Type</label>
                <select
                  value={setupBusinessType}
                  onChange={(e) => setSetupBusinessType(e.target.value)}
                  className="w-full px-3.5 py-2 text-sm bg-[#FFFDF5] border border-amber-300/80 rounded-xl focus:outline-none focus:border-orange-500"
                >
                  <option>Kirana &amp; General Store</option>
                  <option>Grocery &amp; Vegetables</option>
                  <option>Street Vendor / Stall</option>
                  <option>Pharmacy / Medical</option>
                  <option>Hardware &amp; Electronics</option>
                  <option>Clothing &amp; Retail</option>
                </select>
              </div>
            </div>

            <div>
              <label className="block text-xs font-medium text-[#4A321F] mb-1">Business Location</label>
              <input
                type="text"
                required
                value={setupBusinessLocation}
                onChange={(e) => setSetupBusinessLocation(e.target.value)}
                placeholder="Pune, Maharashtra"
                className="w-full px-3.5 py-2 text-sm bg-[#FFFDF5] border border-amber-300/80 rounded-xl focus:outline-none focus:border-orange-500"
              />
            </div>

            <div className="flex flex-wrap items-center gap-3 pt-1">
              <button
                type="submit"
                disabled={setupBusy}
                className="px-5 py-2.5 text-sm font-semibold vv-amber-glow text-white rounded-xl hover:brightness-105 disabled:opacity-60"
              >
                {setupBusy ? 'Creating Workspace...' : 'Create Business Workspace'}
              </button>
              <button
                type="button"
                onClick={handleSignOut}
                className="px-4 py-2.5 text-xs font-semibold bg-[#FDECC2] border border-amber-400/70 text-[#3B2313] rounded-xl hover:bg-[#FDE2A4]"
              >
                Sign Out
              </button>
            </div>
          </form>
        </div>
      ) : !snapshot ? (
        loadingWorkspace || !errorMsg ? (
          <div className="space-y-6" aria-busy="true" aria-label="Loading VyapaarVoice workspace">
            <div className="vv-surface-butter rounded-3xl p-5 flex items-center gap-3">
              <div className="w-4 h-4 rounded-full border-2 border-orange-600 border-t-transparent animate-spin shrink-0" />
              <span className="text-sm font-medium text-[#4A321F]">Loading your VyapaarVoice workspace...</span>
            </div>
            <div className="h-36 rounded-3xl vv-skeleton" />
            <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
              {[1, 2, 3, 4].map((n) => (
                <div key={n} className="h-28 rounded-2xl vv-skeleton" />
              ))}
            </div>
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
              <div className="lg:col-span-7 h-64 rounded-2xl vv-skeleton" />
              <div className="lg:col-span-5 space-y-4">
                <div className="h-32 rounded-2xl vv-skeleton" />
                <div className="h-28 rounded-2xl vv-skeleton" />
              </div>
            </div>
          </div>
        ) : (
          <div className="vv-surface-3d rounded-3xl p-6 sm:p-8 max-w-2xl mx-auto space-y-4 border border-red-200">
            <div className="space-y-1">
              <div className="text-xs font-bold uppercase tracking-wide text-red-700">
                Signed in as {authUser.email || authUser.fullName} —{' '}
                {/mongo|database|postgres|unavailable|configured/i.test(errorMsg)
                  ? 'Database Connection Issue'
                  : 'Workspace Load Failed'}
              </div>
              <h2 className="text-lg font-bold text-[#291D14]">
                {/mongo|database|postgres|unavailable|configured/i.test(errorMsg)
                  ? 'Database unavailable while loading your shop profile'
                  : 'Unable to load business workspace'}
              </h2>
              <p className="text-xs text-[#5C4328] leading-relaxed">{errorMsg}</p>
            </div>
            <div className="flex flex-wrap items-center gap-3">
              <button
                type="button"
                onClick={() => void loadWorkspace(authUser.mode, accessToken, requestedBusinessId)}
                className="px-4 py-2 text-xs font-semibold text-white vv-amber-glow rounded-xl hover:brightness-105"
              >
                Retry Loading Workspace
              </button>
              <button
                type="button"
                onClick={handleSignOut}
                className="px-4 py-2 text-xs font-semibold bg-[#FDECC2] border border-amber-400/70 text-[#3B2313] rounded-xl hover:bg-[#FDE2A4]"
              >
                Sign Out
              </button>
            </div>
          </div>
        )
      ) : (
        <ErrorBoundary resetKey={activeModule}>
          <Suspense fallback={<WorkspaceViewSkeleton />}>
            <div key={activeModule} className="vv-animate-view">
              {renderActiveModule()}
            </div>
          </Suspense>
        </ErrorBoundary>
      )}
    </LayoutShell>
  );
}

export default App;
