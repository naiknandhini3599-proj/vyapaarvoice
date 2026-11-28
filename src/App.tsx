import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Session } from '@supabase/supabase-js';
import type { User as FirebaseUser } from 'firebase/auth';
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
import { getAppBasePath, isEmbeddedFrame, mapAuthError } from './lib/authHelpers.ts';
import {
  clearPendingFirebaseRedirect,
  consumeFirebaseRedirectResult,
  firebaseSignOut,
  getFirebaseAuthClient,
  getFreshFirebaseIdToken,
  initFirebaseRuntimeConfig,
  isFirebaseClientConfigured,
  signInWithFirebaseGoogle,
  subscribeFirebaseIdToken,
} from './lib/firebaseAuth.ts';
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
  const pathMatch = window.location.pathname.match(/^\/store\/([^/?#]+)/);
  if (pathMatch?.[1]) {
    try {
      return decodeURIComponent(pathMatch[1]);
    } catch {
      return pathMatch[1];
    }
  }
  const sp = new URLSearchParams(window.location.search);
  return sp.get('store');
}

type ScreenViewMode = 'landing' | 'auth' | 'workspace';

const SELECTED_BUSINESS_STORAGE_KEY = 'vv_selected_business_id';

function readCallbackParams(): {
  isCallbackRoute: boolean;
  hasAuthParams: boolean;
  isRecovery: boolean;
  autoGoogleOAuth: boolean;
  requestedAuthView: 'login' | 'register';
  errorText: string | null;
} {
  if (typeof window === 'undefined') {
    return {
      isCallbackRoute: false,
      hasAuthParams: false,
      isRecovery: false,
      autoGoogleOAuth: false,
      requestedAuthView: 'login',
      errorText: null,
    };
  }
  const searchParams = new URLSearchParams(window.location.search);
  const hashRaw = window.location.hash.startsWith('#') ? window.location.hash.slice(1) : window.location.hash;
  const hashParams = new URLSearchParams(hashRaw);

  const basePrefix = getAppBasePath() === '/' ? '' : getAppBasePath().slice(0, -1);
  const isCallbackRoute =
    window.location.pathname === '/auth/callback' ||
    (Boolean(basePrefix) && window.location.pathname === `${basePrefix}/auth/callback`);

  const rawError =
    searchParams.get('error_description') ||
    hashParams.get('error_description') ||
    searchParams.get('error') ||
    hashParams.get('error');

  const typeParam = searchParams.get('type') || hashParams.get('type');
  const oauthParam = searchParams.get('oauth');
  const authViewParam = searchParams.get('auth');

  const hasAuthParams =
    isCallbackRoute ||
    searchParams.has('code') ||
    searchParams.has('error') ||
    searchParams.has('error_description') ||
    hashParams.has('access_token') ||
    hashParams.has('error') ||
    hashParams.has('error_description') ||
    typeParam === 'recovery' ||
    oauthParam === 'google' ||
    authViewParam === 'login' ||
    authViewParam === 'register';

  let errorText: string | null = null;
  if (rawError) {
    const decoded = rawError.replace(/\+/g, ' ').trim();
    errorText = mapAuthError(decoded, 'oauth');
  }

  return {
    isCallbackRoute,
    hasAuthParams,
    isRecovery: typeParam === 'recovery',
    autoGoogleOAuth: oauthParam === 'google',
    requestedAuthView: authViewParam === 'register' ? 'register' : 'login',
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

function buildAuthUserFromFirebaseUser(
  fbUser: FirebaseUser,
  fallbackLang: LanguageCode = 'en'
): AuthUserProfile {
  return {
    id: fbUser.uid,
    email: fbUser.email || '',
    fullName: fbUser.displayName || fbUser.email?.split('@')[0] || 'Shop Owner',
    mobileNumber: fbUser.phoneNumber || '',
    preferredLanguage: fallbackLang,
    businessName: 'My Business',
    businessType: 'Kirana & General Store',
    businessLocation: '',
    mode: 'supabase',
    authProvider: 'firebase',
  };
}

export function App() {
  const [language, setLanguage] = useState<LanguageCode>('en');
  const [screenMode, setScreenMode] = useState<ScreenViewMode>('landing');
  const [authInitialView, setAuthInitialView] = useState<'login' | 'register' | 'recovery'>('login');
  const [authBannerMsg, setAuthBannerMsg] = useState<string | null>(null);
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
  const [audioAutoplayBlocked, setAudioAutoplayBlocked] = useState(false);

  const passwordRecoveryModeRef = useRef(false);
  const manualSignOutRef = useRef(false);
  const authModeRef = useRef<'supabase' | 'demo' | null>(null);
  const authProviderRef = useRef<'firebase' | 'supabase' | 'demo' | null>(null);
  const languageRef = useRef<LanguageCode>(language);
  const loadedWorkspaceKeyRef = useRef<string | null>(null);

  useEffect(() => {
    authModeRef.current = authUser?.mode || null;
    authProviderRef.current = authUser?.authProvider || (authUser?.mode === 'demo' ? 'demo' : null);
  }, [authUser]);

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
          if (err.status === 401 && mode === 'supabase') {
            if (authProviderRef.current === 'firebase' && !retriedFreshToken) {
              const refreshedToken = await getFreshFirebaseIdToken(true);
              if (refreshedToken) {
                setAccessToken(refreshedToken);
                await loadWorkspace(mode, refreshedToken, bizIdOverride, true);
                return;
              }
            }
            const supabase = getSupabaseBrowserClient();
            manualSignOutRef.current = true;
            try {
              await Promise.all([
                firebaseSignOut().catch(() => {}),
                supabase?.auth.signOut().catch(() => {}) || Promise.resolve(),
              ]);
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
      setPublicStoreSlug(readStoreSlugFromLocation());
      const sp = new URLSearchParams(window.location.search);
      const mod = sp.get('module');
      const remId = sp.get('reminderId');
      if (mod === 'reminders') {
        setActiveModule('reminders');
        if (remId) setHighlightReminderId(remId);
      } else if (mod === 'orders') {
        setActiveModule('orders');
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

  // Unified Firebase Google Auth + Supabase session restoration, redirect handling & password recovery
  useEffect(() => {
    const callbackInfo = readCallbackParams();
    if (callbackInfo.isRecovery) {
      passwordRecoveryModeRef.current = true;
    }
    if (callbackInfo.errorText) {
      setAuthBannerMsg(callbackInfo.errorText);
      setAuthInitialView('login');
      setScreenMode('auth');
    }

    let mounted = true;
    let unsubscribeSupabase: (() => void) | null = null;
    let unsubscribeFirebase: (() => void) | null = null;

    const cleanCallbackUrl = () => {
      if (!callbackInfo.hasAuthParams || typeof window === 'undefined') return;
      const sp = new URLSearchParams(window.location.search);
      const storeParam = sp.get('store');
      const basePath = getAppBasePath();
      const nextUrl = storeParam ? `${basePath}?store=${encodeURIComponent(storeParam)}` : basePath;
      window.history.replaceState({}, '', nextUrl);
    };

    const applyFirebaseUser = async (fbUser: FirebaseUser): Promise<boolean> => {
      const idToken = await fbUser.getIdToken().catch(() => null);
      if (!mounted || !idToken) return false;
      manualSignOutRef.current = false;
      const profile = buildAuthUserFromFirebaseUser(fbUser, languageRef.current);
      setAccessToken(idToken);
      setAuthUser((prev) => {
        if (prev?.authProvider === 'firebase' && prev.id === profile.id) {
          return prev;
        }
        return profile;
      });
      setAuthBannerMsg(null);
      setScreenMode('workspace');
      return true;
    };

    const initAuth = async () => {
      await Promise.all([initFirebaseRuntimeConfig(), initSupabaseRuntimeConfig()]);
      if (!mounted) return;

      const redirectOutcome = await consumeFirebaseRedirectResult();
      if (!mounted) return;

      const firebaseAuth = getFirebaseAuthClient();
      if (firebaseAuth) {
        unsubscribeFirebase = subscribeFirebaseIdToken(async (fbUser) => {
          if (!mounted) return;
          if (fbUser) {
            await applyFirebaseUser(fbUser);
            cleanCallbackUrl();
            setAuthChecking(false);
            return;
          }
          if (authProviderRef.current === 'firebase') {
            loadedWorkspaceKeyRef.current = null;
            setAccessToken(null);
            setAuthUser(null);
            setSnapshot(null);
            setNeedsBusinessSetup(false);
            if (!manualSignOutRef.current) {
              setAuthBannerMsg('Your session has expired. Please sign in again.');
              setAuthInitialView('login');
              setScreenMode('auth');
            }
            manualSignOutRef.current = false;
          }
        });
      }

      const activeFbUser = redirectOutcome.user || firebaseAuth?.currentUser || null;
      if (activeFbUser && !callbackInfo.errorText) {
        const applied = await applyFirebaseUser(activeFbUser);
        if (applied) {
          cleanCallbackUrl();
          setAuthChecking(false);
          return;
        }
      }

      if (redirectOutcome.error) {
        setAuthBannerMsg(mapAuthError(redirectOutcome.error, 'oauth'));
        setAuthInitialView('login');
        setScreenMode('auth');
        cleanCallbackUrl();
        setAuthChecking(false);
        return;
      }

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
          setScreenMode('workspace');
          return;
        }

        // Ignore empty Supabase session notifications when the active session is Firebase or Demo Mode
        if (authProviderRef.current === 'firebase' || authModeRef.current === 'demo') {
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
          }
          manualSignOutRef.current = false;
        } else {
          setAuthUser((prev) => (prev?.mode === 'demo' ? prev : null));
        }
      };

      const searchParams = typeof window !== 'undefined' ? new URLSearchParams(window.location.search) : null;
      const pkceCode = searchParams?.get('code');
      let pkceResolved = !pkceCode;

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
          if (pkceCode && (event === 'SIGNED_IN' || event === 'INITIAL_SESSION') && session) {
            pkceResolved = true;
            cleanCallbackUrl();
            setAuthChecking(false);
          }
        });
        unsubscribeSupabase = () => sub.subscription.unsubscribe();

        const { data, error } = await supabase.auth.getSession();
        if (!mounted) return;
        if (error && callbackInfo.hasAuthParams) {
          setAuthBannerMsg(mapAuthError(error, 'oauth'));
          setAuthInitialView('login');
          setScreenMode('auth');
        }
        if (!callbackInfo.errorText && data.session) {
          applySession(data.session);
          pkceResolved = true;
          cleanCallbackUrl();
          setAuthChecking(false);
          return;
        }
      }

      // If opened in a standalone browser tab from an embedded preview (?oauth=google),
      // launch Firebase Google Sign-In directly in this top-level browser tab.
      if (callbackInfo.autoGoogleOAuth && !isEmbeddedFrame() && !callbackInfo.errorText && !pkceCode) {
        cleanCallbackUrl();
        setAuthInitialView(callbackInfo.requestedAuthView);
        setScreenMode('auth');
        if (!isFirebaseClientConfigured()) {
          setAuthBannerMsg('Google Sign-In requires Firebase Authentication configuration.');
          setAuthChecking(false);
          return;
        }
        try {
          const res = await signInWithFirebaseGoogle({ preferRedirect: true });
          if (res.mode === 'popup' && res.user && mounted) {
            await applyFirebaseUser(res.user);
            setAuthChecking(false);
            return;
          }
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

      if (supabase && !pkceResolved && pkceCode) {
        window.setTimeout(async () => {
          if (!mounted || pkceResolved) return;
          const retry = await supabase.auth.getSession().catch(() => ({ data: { session: null }, error: null }));
          if (!mounted) return;
          if (retry.data.session) {
            applySession(retry.data.session);
            pkceResolved = true;
          } else if (!callbackInfo.errorText) {
            setAuthBannerMsg(
              mapAuthError(retry.error || 'Authentication callback verification expired or did not complete.', 'oauth')
            );
            setAuthInitialView('login');
            setScreenMode('auth');
          }
          cleanCallbackUrl();
          setAuthChecking(false);
        }, 1800);
        return;
      }

      if (callbackInfo.isCallbackRoute && !callbackInfo.errorText) {
        setAuthBannerMsg('Google Sign-In did not return a verified session. Please try Continue with Google again.');
        setAuthInitialView('login');
        setScreenMode('auth');
      } else if (callbackInfo.requestedAuthView && callbackInfo.hasAuthParams && !callbackInfo.isCallbackRoute) {
        setAuthInitialView(callbackInfo.requestedAuthView);
        setScreenMode('auth');
      }

      cleanCallbackUrl();
      setAuthChecking(false);
    };

    void initAuth();

    return () => {
      mounted = false;
      unsubscribeSupabase?.();
      unsubscribeFirebase?.();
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
    if (supabase && authUser.mode === 'supabase' && authUser.authProvider !== 'firebase') {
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
  };

  const handleSignOut = async () => {
    manualSignOutRef.current = true;
    passwordRecoveryModeRef.current = false;
    clearPendingFirebaseRedirect();
    const supabase = getSupabaseBrowserClient();
    try {
      if (authUser?.mode === 'supabase') {
        await Promise.all([
          firebaseSignOut().catch(() => {}),
          supabase ? supabase.auth.signOut().catch(() => {}) : Promise.resolve(),
        ]);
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
    setActiveModule('overview');
    setAuthInitialView('login');
    setScreenMode('auth');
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
      if (supabase && authUser?.authProvider !== 'firebase') {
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
      setSetupBusy(false);
    }
  };

  const handleOpenPublicStore = (slug: string) => {
    setPublicStoreSlug(slug);
    window.history.pushState({}, '', `/store/${encodeURIComponent(slug)}`);
  };

  const handleExitPublicStore = () => {
    setPublicStoreSlug(null);
    window.history.pushState({}, '', '/');
  };

  if (publicStoreSlug) {
    return <PublicStorefrontView slug={publicStoreSlug} onExitStorefront={handleExitPublicStore} />;
  }

  if (authChecking) {
    return (
      <div className="min-h-screen vv-page-canvas flex items-center justify-center text-sm text-[#4A321F]">
        {t.common.loading}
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
          setAuthInitialView('register');
          setScreenMode('auth');
        }}
        onSignIn={() => {
          setAuthBannerMsg(null);
          setAuthInitialView('login');
          setScreenMode('auth');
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
        onClearExternalBanner={() => setAuthBannerMsg(null)}
        onBackToLanding={() => {
          passwordRecoveryModeRef.current = false;
          setAuthBannerMsg(null);
          setScreenMode('landing');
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
          } else {
            setAuthBannerMsg(null);
            setAuthInitialView('login');
            setScreenMode('auth');
          }
        }}
        onAuthenticated={async (profile, tokenOverride) => {
          if (profile.mode === 'demo') {
            handleEnterDemoMode();
            return;
          }
          passwordRecoveryModeRef.current = false;
          setAuthBannerMsg(null);
          let resolvedToken = tokenOverride || null;
          if (!resolvedToken && profile.authProvider === 'firebase') {
            resolvedToken = await getFreshFirebaseIdToken();
          }
          if (!resolvedToken) {
            const supabase = getSupabaseBrowserClient();
            const { data } = (await supabase?.auth.getSession()) || { data: { session: null } };
            resolvedToken = data.session?.access_token || null;
          }
          setAccessToken(resolvedToken);
          setAuthUser(profile);
          setLanguage(profile.preferredLanguage);
          setActiveModule('overview');
          setScreenMode('workspace');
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
