import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Session } from '@supabase/supabase-js';
import type {
  AppModuleId,
  AuthUserProfile,
  BusinessWorkspaceSnapshot,
  LanguageCode,
  BusinessReminderRecord,
  SystemDiagnostics,
} from '../shared/types.ts';
import { SUPPORTED_LANGUAGES, TRANSLATIONS } from './i18n/translations.ts';
import { apiFetchJson, ApiRequestError } from './lib/api.ts';
import {
  buildAppRoutePath,
  clearIntendedDestination,
  consumeIntendedDestination,
  getAppBasePath,
  getOAuthCallbackUrl,
  GOOGLE_SIGN_IN_ENABLED,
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
  playReminderChimeDetailed,
  showReminderNotification,
  snoozeReminderForMinutes,
} from './utils/notifications.ts';
import { ErrorBoundary } from './components/ErrorBoundary.tsx';
import { LandingPage } from './components/LandingPage.tsx';
import { PublicStorefrontView } from './components/PublicStorefrontView.tsx';
import { AuthScreen } from './components/AuthScreen.tsx';
import { LayoutShell } from './components/LayoutShell.tsx';
import { DashboardView } from './components/views/DashboardView.tsx';
import { SalesExpensesView } from './components/views/SalesExpensesView.tsx';
import { CustomersUdhaarView } from './components/views/CustomersUdhaarView.tsx';
import { InventoryReturnsView } from './components/views/InventoryReturnsView.tsx';
import { LedgerReportsView } from './components/views/LedgerReportsView.tsx';
import { VoiceCopilotInsightsView } from './components/views/VoiceCopilotInsightsView.tsx';
import { AuditErrorsInvoicesPaymentsView } from './components/views/AuditErrorsInvoicesPaymentsView.tsx';
import { OrdersView } from './components/views/OrdersView.tsx';
import { CardStorefrontOpsView } from './components/views/CardStorefrontOpsView.tsx';

function readStoreSlugFromLocation(): string | null {
  if (typeof window === 'undefined') return null;
  const route = parseAppRoute(window.location.pathname);
  if (route.route === 'store' && route.storeSlug) {
    return route.storeSlug;
  }
  const sp = new URLSearchParams(window.location.search);
  return sp.get('store');
}

type ScreenViewMode = 'landing' | 'auth' | 'workspace';
type AuthViewMode = 'login' | 'register' | 'forgot' | 'recovery';

const SELECTED_BUSINESS_STORAGE_PREFIX = 'vv_selected_business_id';

function getSelectedBusinessStorageKey(userId?: string | null): string | null {
  return userId ? `${SELECTED_BUSINESS_STORAGE_PREFIX}:${userId}` : null;
}

const VALID_MODULE_IDS = new Set<AppModuleId>([
  'overview',
  'sales',
  'expenses',
  'customers',
  'udhaar',
  'inventory',
  'ledger',
  'pnl',
  'reports',
  'voice',
  'copilot',
  'insights',
  'error_detector',
  'audit',
  'returns',
  'invoices',
  'payments',
  'orders',
  'business_card',
  'storefront',
  'health_score',
  'cash_flow',
  'stock_prediction',
  'reminders',
  'feedback',
  'profile',
  'settings',
]);

function isAppModuleId(val: unknown): val is AppModuleId {
  return typeof val === 'string' && VALID_MODULE_IDS.has(val as AppModuleId);
}

function replaceRouteUrl(
  route: 'landing' | 'login' | 'signup' | 'forgot-password' | 'reset-password' | 'dashboard',
  push = false
) {
  if (typeof window === 'undefined') return;
  const targetPath = buildAppRoutePath(route);
  const currentFull = `${window.location.pathname}${window.location.search}${window.location.hash}`;
  if (currentFull !== targetPath) {
    if (push) {
      window.history.pushState({}, '', targetPath);
    } else {
      window.history.replaceState({}, '', targetPath);
    }
  }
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
      isRecovery ? 'recovery' : oauthParam === 'google' ? 'oauth' : 'login'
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
    const mod = sp.get('module');
    if (mod === 'reminders' || mod === 'orders') return mod;
    return 'overview';
  });

  const [publicStoreSlug, setPublicStoreSlug] = useState<string | null>(() => readStoreSlugFromLocation());
  const [highlightReminderId, setHighlightReminderId] = useState<string | null>(() => {
    if (typeof window === 'undefined') return null;
    return new URLSearchParams(window.location.search).get('reminderId');
  });

  const [authUser, setAuthUser] = useState<AuthUserProfile | null>(null);
  const [accessToken, setAccessToken] = useState<string | null>(null);
  const [authChecking, setAuthChecking] = useState(true);
  const [diagnostics, setDiagnostics] = useState<SystemDiagnostics | null>(null);

  const [requestedBusinessId, setRequestedBusinessId] = useState<string | null>(null);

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

  // First-time onboarding (e.g. new user without business metadata yet)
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
  const [audioAutoplayBlocked, setAudioAutoplayBlocked] = useState(false);

  const passwordRecoveryModeRef = useRef(false);
  const manualSignOutRef = useRef(false);
  const authModeRef = useRef<'supabase' | 'demo' | null>(null);
  const authUserRef = useRef<AuthUserProfile | null>(null);
  const screenModeRef = useRef<ScreenViewMode>(initialRouteState.screen);
  const languageRef = useRef<LanguageCode>(language);
  const loadedWorkspaceKeyRef = useRef<string | null>(null);

  useEffect(() => {
    authModeRef.current = authUser?.mode || null;
    authUserRef.current = authUser;
  }, [authUser]);

  useEffect(() => {
    screenModeRef.current = screenMode;
  }, [screenMode]);

  useEffect(() => {
    languageRef.current = language;
  }, [language]);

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

  const loadDiagnostics = useCallback(async () => {
    try {
      const diag = await apiFetchJson<SystemDiagnostics>('/api/diagnostics');
      setDiagnostics(diag);
    } catch {
      // Non-fatal diagnostic check
    }
  }, []);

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
          const storageKey = getSelectedBusinessStorageKey(authUserRef.current?.id);
          if (storageKey) {
            window.localStorage.setItem(storageKey, json.snapshot.business.id);
          }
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
              const isOffline = typeof navigator !== 'undefined' && navigator.onLine === false;
              if (
                isOffline ||
                (refreshRes.error && !isTerminalRefreshTokenError(refreshRes.error)) ||
                isTransientAuthNetworkError(refreshRes.error)
              ) {
                if (fallbackCacheKey) {
                  const cached = await loadCachedWorkspaceSnapshot(fallbackCacheKey);
                  if (cached?.snapshot) {
                    setSnapshot(cached.snapshot);
                    setErrorMsg('You are offline or reconnecting. Showing your cached shop ledger; changes will sync when online.');
                    return;
                  }
                }
                setErrorMsg('Network issue while refreshing your session. Check your connection and retry.');
                return;
              }
            }
            const supabase = getSupabaseBrowserClient();
            const currentUserId = authUserRef.current?.id;
            manualSignOutRef.current = true;
            try {
              await (supabase?.auth.signOut().catch(() => {}) || Promise.resolve());
            } finally {
              window.setTimeout(() => {
                manualSignOutRef.current = false;
              }, 250);
            }
            if (typeof window !== 'undefined') {
              const storageKey = getSelectedBusinessStorageKey(currentUserId);
              if (storageKey) window.localStorage.removeItem(storageKey);
              window.localStorage.removeItem(SELECTED_BUSINESS_STORAGE_PREFIX);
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
              const storageKey = getSelectedBusinessStorageKey(authUserRef.current?.id);
              if (storageKey) window.localStorage.removeItem(storageKey);
              window.localStorage.removeItem(SELECTED_BUSINESS_STORAGE_PREFIX);
            }
            loadedWorkspaceKeyRef.current = null;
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
      const sp = new URLSearchParams(window.location.search);
      const mod = sp.get('module');
      const remId = sp.get('reminderId');

      if (!slug && typeof window !== 'undefined') {
        const parsed = parseAppRoute(window.location.pathname);
        if (authModeRef.current) {
          // Keep authenticated users on the dashboard rather than bouncing back to login/signup
          if (parsed.route === 'reset-password' && passwordRecoveryModeRef.current) {
            setAuthInitialView('recovery');
            setScreenMode('auth');
          } else {
            setScreenMode('workspace');
            if (parsed.route !== 'dashboard') {
              replaceRouteUrl('dashboard', false);
            }
          }
        } else {
          if (parsed.route === 'landing') {
            setScreenMode('landing');
          } else if (parsed.route === 'login') {
            setAuthInitialView('login');
            setScreenMode('auth');
          } else if (parsed.route === 'signup') {
            setAuthInitialView('register');
            setScreenMode('auth');
          } else if (parsed.route === 'forgot-password') {
            setAuthInitialView('forgot');
            setScreenMode('auth');
          } else if (parsed.route === 'reset-password') {
            setAuthInitialView('recovery');
            setScreenMode('auth');
          } else if (parsed.route === 'dashboard') {
            saveIntendedDestination({
              module: mod || 'overview',
              reminderId: remId || undefined,
            });
            setAuthInitialView('login');
            setScreenMode('auth');
            replaceRouteUrl('login', false);
          }
        }
      }
      if (isAppModuleId(mod)) {
        setActiveModule(mod);
        if (remId) setHighlightReminderId(remId);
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
      setActiveModule('reminders');
      setHighlightReminderId(detail?.reminderId || null);
    };
    const handleSwMessage = (ev: MessageEvent) => {
      const data = ev.data as { type?: string; reminderId?: string | null; url?: string } | null;
      if (data?.type === 'VV_NOTIFICATION_CLICK') {
        setActiveModule('reminders');
        if (data.reminderId) setHighlightReminderId(data.reminderId);
      }
    };

    window.addEventListener('popstate', handlePopState);
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    window.addEventListener('vv-outbox-changed', handleOutboxChanged);
    window.addEventListener('vv-navigate-reminder', handleNavReminder);
    navigator.serviceWorker?.addEventListener('message', handleSwMessage);

    return () => {
      window.removeEventListener('popstate', handlePopState);
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
      window.removeEventListener('vv-outbox-changed', handleOutboxChanged);
      window.removeEventListener('vv-navigate-reminder', handleNavReminder);
      navigator.serviceWorker?.removeEventListener('message', handleSwMessage);
    };
  }, [handleSyncNow, refreshOutboxList]);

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

    if (callbackInfo.routeName === 'dashboard' && typeof window !== 'undefined') {
      const sp = new URLSearchParams(window.location.search);
      const mod = sp.get('module');
      const remId = sp.get('reminderId');
      if (mod || remId) {
        saveIntendedDestination({
          module: mod || 'overview',
          reminderId: remId || undefined,
        });
      }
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

    const restoreIntendedDestination = () => {
      const dest = consumeIntendedDestination();
      if (dest?.module && isAppModuleId(dest.module)) {
        setActiveModule(dest.module);
      }
      if (dest?.reminderId) {
        setHighlightReminderId(dest.reminderId);
      }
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
          const alreadySameUserInWorkspace =
            authUserRef.current?.mode === 'supabase' &&
            authUserRef.current.id === session.user.id &&
            screenModeRef.current === 'workspace';

          if (alreadySameUserInWorkspace) {
            setAccessToken(session.access_token);
            if (!readStoreSlugFromLocation()) {
              cleanUrlToRoute('dashboard');
            }
            return;
          }

          const metaLang = session.user.user_metadata?.preferred_language as LanguageCode | undefined;
          const hasExplicitLang = Boolean(metaLang && SUPPORTED_LANGUAGES.some((l) => l.code === metaLang));
          const profile = buildAuthUserFromSessionUser(session.user, languageRef.current);
          if (hasExplicitLang && metaLang) {
            setLanguage(metaLang);
          }

          if (typeof window !== 'undefined') {
            window.localStorage.removeItem(SELECTED_BUSINESS_STORAGE_PREFIX);
            const userBizKey = getSelectedBusinessStorageKey(session.user.id);
            const savedBizId = userBizKey ? window.localStorage.getItem(userBizKey) : null;
            setRequestedBusinessId(savedBizId);
          }

          restoreIntendedDestination();
          authUserRef.current = profile;
          authModeRef.current = profile.mode;
          screenModeRef.current = 'workspace';
          setAccessToken(session.access_token);
          setAuthUser(profile);
          setAuthBannerMsg(null);
          setAuthInfoMsg(null);
          setScreenMode('workspace');
          if (!readStoreSlugFromLocation()) {
            cleanUrlToRoute('dashboard');
          }
          return;
        }

        if (authModeRef.current === 'demo') {
          return;
        }

        setAccessToken(null);
        if (eventName === 'SIGNED_OUT') {
          const wasSupabase = authModeRef.current === 'supabase';
          const wasManual = manualSignOutRef.current;
          manualSignOutRef.current = false;
          loadedWorkspaceKeyRef.current = null;
          setAuthUser((prev) => (prev?.mode === 'demo' ? prev : null));
          setSnapshot(null);
          setNeedsBusinessSetup(false);
          if (wasSupabase && !wasManual) {
            setAuthBannerMsg('Your session has expired. Please sign in again.');
            setAuthInitialView('login');
            setScreenMode('auth');
            cleanUrlToRoute('login');
          }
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

        // Await GoTrueClient's initialize() directly so any URL callback error is preserved
        // rather than swallowed by getSession().
        const initResult = await supabase.auth.initialize().catch((err) => ({ error: err }));
        if (!mounted) return;

        // Support Supabase password recovery links using ?token_hash=...&type=recovery
        if (callbackInfo.tokenHash && callbackInfo.otpType === 'recovery' && !callbackInfo.errorText) {
          const { data: otpData, error: otpError } = await supabase.auth.verifyOtp({
            token_hash: callbackInfo.tokenHash,
            type: 'recovery',
          });
          if (!mounted) return;
          if (otpError) {
            setAuthBannerMsg(mapAuthError(otpError, 'recovery'));
            setAuthInitialView('forgot');
            setScreenMode('auth');
            cleanUrlToRoute('forgot-password');
            setAuthChecking(false);
            return;
          }
          passwordRecoveryModeRef.current = true;
          if (otpData.session) {
            applySession(otpData.session, 'PASSWORD_RECOVERY');
            setAuthChecking(false);
            return;
          }
          setAuthInitialView('login');
          setScreenMode('auth');
          cleanUrlToRoute('login');
          setAuthChecking(false);
          return;
        }

        const { data, error } = await supabase.auth.getSession();
        if (!mounted) return;

        if (!callbackInfo.errorText && data.session) {
          let activeSession: Session = data.session;
          const expiresAtMs =
            typeof activeSession.expires_at === 'number' ? activeSession.expires_at * 1000 : null;
          const needsProactiveRefresh = Boolean(expiresAtMs && expiresAtMs <= Date.now() + 60_000);

          if (needsProactiveRefresh && !callbackInfo.isRecovery) {
            const refreshRes = await supabase.auth
              .refreshSession()
              .catch((refreshErr) => ({ data: { session: null }, error: refreshErr }));
            if (!mounted) return;
            if (refreshRes.data?.session) {
              activeSession = refreshRes.data.session;
            } else if (refreshRes.error && isTerminalRefreshTokenError(refreshRes.error)) {
              manualSignOutRef.current = true;
              await supabase.auth.signOut().catch(() => {});
              window.setTimeout(() => {
                manualSignOutRef.current = false;
              }, 250);
              setAuthBannerMsg('Your authentication session has expired. Please sign in again.');
              setAuthInitialView('login');
              setScreenMode('auth');
              cleanUrlToRoute('login');
              setAuthChecking(false);
              return;
            }
          }

          applySession(activeSession, callbackInfo.isRecovery ? 'PASSWORD_RECOVERY' : undefined);
          setAuthChecking(false);
          return;
        }

        const initError = (initResult as { error?: unknown } | null)?.error || error || null;
        if (initError && callbackInfo.hasAuthParams) {
          setAuthBannerMsg(
            mapAuthError(initError, callbackInfo.isRecovery ? 'recovery' : GOOGLE_SIGN_IN_ENABLED ? 'oauth' : 'login')
          );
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
          const exchErr = exchRes.error || new Error('Authentication callback session could not be restored.');
          setAuthBannerMsg(
            mapAuthError(exchErr, callbackInfo.isRecovery ? 'recovery' : GOOGLE_SIGN_IN_ENABLED ? 'oauth' : 'login')
          );
          setAuthInitialView(callbackInfo.isRecovery ? 'forgot' : 'login');
          setScreenMode('auth');
          cleanUrlToRoute(callbackInfo.isRecovery ? 'forgot-password' : 'login');
          setAuthChecking(false);
          return;
        }
      }

      // Google OAuth standalone launch is skipped while GOOGLE_SIGN_IN_ENABLED is false.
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
        // Protect /dashboard when unauthenticated while preserving intended module in sessionStorage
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

  // Global due-reminder scheduler (checks every 15s, plays sound + browser/SW notification + banner)
  useEffect(() => {
    if (!snapshot || publicStoreSlug) {
      setDueAlertReminders([]);
      return;
    }
    void ensureNotificationServiceWorker();

    const checkDueReminders = () => {
      const nowMs = Date.now();
      const snoozed = getSnoozedMap();
      const notified = getNotifiedKeys();

      const dueList = snapshot.reminders.filter((r) => {
        if (!isReminderDueNow(r, nowMs)) return false;
        const snoozeUntil = snoozed[r.id];
        if (snoozeUntil && snoozeUntil > nowMs) return false;
        return true;
      });

      const visibleAlerts = dueList.filter((r) => !dismissedReminderIds[r.id]);
      setDueAlertReminders(visibleAlerts);

      let newlyTriggered = false;
      for (const r of dueList) {
        const snoozeBucket = snoozed[r.id] ? String(snoozed[r.id]) : '0';
        const key = `${r.id}:${r.dueDate}:${r.dueTime || '09:00'}:${snoozeBucket}`;
        if (!notified.has(key)) {
          markReminderNotified(key);
          newlyTriggered = true;
          void showReminderNotification(
            `VyapaarVoice Reminder (${r.category})`,
            `${r.title} · Due ${r.dueDate}${r.dueTime ? ` at ${r.dueTime}` : ''}`,
            `vv-rem-${r.id}`,
            r.id
          );
        }
      }
      if (newlyTriggered) {
        void playReminderChimeDetailed(false).then((res) => {
          if (res.blockedByAutoplay) {
            setAudioAutoplayBlocked(true);
          } else if (res.played) {
            setAudioAutoplayBlocked(false);
          }
        });
      }
    };

    checkDueReminders();
    const timer = window.setInterval(checkDueReminders, 15000);
    return () => window.clearInterval(timer);
  }, [snapshot, publicStoreSlug, dismissedReminderIds]);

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
    const currentUserId = authUser?.id;
    manualSignOutRef.current = true;
    passwordRecoveryModeRef.current = false;
    clearIntendedDestination();
    const supabase = getSupabaseBrowserClient();
    try {
      if (authUser?.mode === 'supabase' && supabase) {
        await supabase.auth.signOut().catch(() => {});
      }
    } finally {
      window.setTimeout(() => {
        manualSignOutRef.current = false;
      }, 250);
    }
    if (typeof window !== 'undefined') {
      const storageKey = getSelectedBusinessStorageKey(currentUserId);
      if (storageKey) window.localStorage.removeItem(storageKey);
      window.localStorage.removeItem(SELECTED_BUSINESS_STORAGE_PREFIX);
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
    setActiveModule('overview');
    setAuthInitialView('login');
    setScreenMode('auth');
    replaceRouteUrl('login', true);
  };

  const handleCompleteBusinessSetup = async (e: React.FormEvent) => {
    e.preventDefault();
    if (setupBusy || !accessToken) return;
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

      if (authUser) {
        loadedWorkspaceKeyRef.current = `${json.snapshot.mode}:${authUser.id}:${json.snapshot.business.id}`;
      }
      setSnapshot(json.snapshot);
      setNeedsBusinessSetup(false);
      setRequestedBusinessId(json.snapshot.business.id);
      if (typeof window !== 'undefined') {
        const storageKey = getSelectedBusinessStorageKey(authUser?.id);
        if (storageKey) {
          window.localStorage.setItem(storageKey, json.snapshot.business.id);
        }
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
      setSetupBusy(false);
    }
  };

  const handleOpenPublicStore = (slug: string) => {
    setPublicStoreSlug(slug);
    window.history.pushState({}, '', buildAppRoutePath('store', slug));
  };

  const handleExitPublicStore = () => {
    setPublicStoreSlug(null);
    replaceRouteUrl(authUser ? 'dashboard' : 'landing', true);
  };

  if (publicStoreSlug) {
    return <PublicStorefrontView slug={publicStoreSlug} onExitStorefront={handleExitPublicStore} />;
  }

  if (authChecking) {
    return (
      <div className="min-h-screen vv-page-canvas flex items-center justify-center p-6 text-[#4A321F]">
        <div className="vv-surface-3d rounded-3xl px-6 py-5 flex items-center gap-3.5 text-sm font-medium">
          <div className="w-5 h-5 rounded-full border-2 border-orange-600 border-t-transparent animate-spin shrink-0" />
          <span>{t.common.loading}</span>
        </div>
      </div>
    );
  }

  if (!authUser && screenMode === 'landing') {
    return (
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
    );
  }

  if (!authUser) {
    return (
      <AuthScreen
        language={language}
        onLanguageChange={handleLanguageChange}
        diagnostics={diagnostics}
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
            replaceRouteUrl('dashboard', false);
          } else {
            setAuthBannerMsg(null);
            setAuthInfoMsg('Your password has been updated. Sign in with your new password.');
            setAuthInitialView('login');
            setScreenMode('auth');
            replaceRouteUrl('login', false);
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

          if (
            authUserRef.current?.mode === 'supabase' &&
            authUserRef.current.id === profile.id &&
            screenModeRef.current === 'workspace'
          ) {
            if (resolvedToken) {
              setAccessToken(resolvedToken);
            }
            replaceRouteUrl('dashboard', false);
            return;
          }

          if (typeof window !== 'undefined') {
            window.localStorage.removeItem(SELECTED_BUSINESS_STORAGE_PREFIX);
            const storageKey = getSelectedBusinessStorageKey(profile.id);
            const savedBiz = storageKey ? window.localStorage.getItem(storageKey) : null;
            setRequestedBusinessId(savedBiz);
          }

          const dest = consumeIntendedDestination();
          authUserRef.current = profile;
          authModeRef.current = profile.mode;
          screenModeRef.current = 'workspace';
          setAccessToken(resolvedToken);
          setAuthUser(profile);
          setLanguage(profile.preferredLanguage);
          if (dest?.module && isAppModuleId(dest.module)) {
            setActiveModule(dest.module);
          }
          if (dest?.reminderId) {
            setHighlightReminderId(dest.reminderId);
          }
          setScreenMode('workspace');
          replaceRouteUrl('dashboard', false);
        }}
      />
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
          onNavigate={setActiveModule}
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
          onNavigate={setActiveModule}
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
          onNavigate={setActiveModule}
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
          onNavigate={setActiveModule}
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

    return (
      <CardStorefrontOpsView
        mode={activeModule}
        snapshot={snapshot}
        language={language}
        onLanguageChange={handleLanguageChange}
        t={t}
        diagnostics={diagnostics}
        apiHeaders={apiHeaders}
        onSnapshotUpdate={handleSnapshotUpdate}
        onOpenPublicStore={handleOpenPublicStore}
        highlightReminderId={highlightReminderId}
        onClearHighlightReminder={() => setHighlightReminderId(null)}
      />
    );
  };

  const pendingOrderCount = (snapshot?.orders || []).filter((o) => o.status === 'pending').length;

  return (
    <LayoutShell
      activeModule={activeModule}
      onSelectModule={setActiveModule}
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
          const storageKey = getSelectedBusinessStorageKey(authUser.id);
          if (storageKey) {
            window.localStorage.setItem(storageKey, bizId);
          }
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
    >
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
                onClick={() => setActiveModule('reminders')}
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
          <div className="space-y-4">
            <div className="vv-surface-butter rounded-3xl p-5 text-sm font-medium text-[#4A321F] flex items-center gap-3">
              <div className="w-4 h-4 rounded-full border-2 border-orange-600 border-t-transparent animate-spin" />
              <span>Loading your VyapaarVoice workspace...</span>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
              {[1, 2, 3, 4].map((n) => (
                <div key={n} className="h-28 vv-surface-3d rounded-2xl animate-pulse" />
              ))}
            </div>
          </div>
        ) : (
          <div className="vv-surface-3d rounded-3xl p-6 sm:p-8 max-w-2xl mx-auto space-y-4 border border-red-200">
            <div className="space-y-1">
              <div className="text-xs font-bold uppercase tracking-wide text-red-700">
                Signed in as {authUser.email || authUser.fullName} — Workspace Load Failed
              </div>
              <h2 className="text-lg font-bold text-[#291D14]">Unable to load business workspace</h2>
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
        <ErrorBoundary resetKey={activeModule}>{renderActiveModule()}</ErrorBoundary>
      )}
    </LayoutShell>
  );
}

export default App;
