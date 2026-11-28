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
import { getSupabaseBrowserClient, initSupabaseRuntimeConfig } from './lib/supabase.ts';
import {
  ensureNotificationServiceWorker,
  getNotifiedKeys,
  getSnoozedMap,
  isReminderDueNow,
  markReminderNotified,
  playReminderChime,
  showReminderNotification,
  snoozeReminderForMinutes,
} from './utils/notifications.ts';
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
import { CardStorefrontOpsView } from './components/views/CardStorefrontOpsView.tsx';

type ScreenViewMode = 'landing' | 'auth' | 'workspace';

const SELECTED_BUSINESS_STORAGE_KEY = 'vv_selected_business_id';

function readCallbackParams(): {
  isCallbackRoute: boolean;
  hasAuthParams: boolean;
  isRecovery: boolean;
  errorText: string | null;
} {
  if (typeof window === 'undefined') {
    return { isCallbackRoute: false, hasAuthParams: false, isRecovery: false, errorText: null };
  }
  const searchParams = new URLSearchParams(window.location.search);
  const hashRaw = window.location.hash.startsWith('#') ? window.location.hash.slice(1) : window.location.hash;
  const hashParams = new URLSearchParams(hashRaw);

  const isCallbackRoute = window.location.pathname === '/auth/callback';
  const rawError =
    searchParams.get('error_description') ||
    hashParams.get('error_description') ||
    searchParams.get('error') ||
    hashParams.get('error');

  const typeParam = searchParams.get('type') || hashParams.get('type');
  const hasAuthParams =
    isCallbackRoute ||
    searchParams.has('code') ||
    searchParams.has('error') ||
    searchParams.has('error_description') ||
    hashParams.has('access_token') ||
    hashParams.has('error') ||
    hashParams.has('error_description') ||
    typeParam === 'recovery';

  let errorText: string | null = null;
  if (rawError) {
    const decoded = rawError.replace(/\+/g, ' ').trim();
    if (/access_denied/i.test(decoded)) {
      errorText = 'Google Sign-In was cancelled before completion. Please try again.';
    } else {
      errorText = decoded;
    }
  }

  return {
    isCallbackRoute,
    hasAuthParams,
    isRecovery: typeParam === 'recovery',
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
  };
}

export function App() {
  const [language, setLanguage] = useState<LanguageCode>('en');
  const [screenMode, setScreenMode] = useState<ScreenViewMode>('landing');
  const [authInitialView, setAuthInitialView] = useState<'login' | 'register' | 'recovery'>('login');
  const [authBannerMsg, setAuthBannerMsg] = useState<string | null>(null);
  const [activeModule, setActiveModule] = useState<AppModuleId>('overview');

  const [publicStoreSlug, setPublicStoreSlug] = useState<string | null>(() => {
    if (typeof window === 'undefined') return null;
    const sp = new URLSearchParams(window.location.search);
    return sp.get('store');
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

  const passwordRecoveryModeRef = useRef(false);
  const manualSignOutRef = useRef(false);
  const authModeRef = useRef<'supabase' | 'demo' | null>(null);
  const languageRef = useRef<LanguageCode>(language);
  const loadedWorkspaceKeyRef = useRef<string | null>(null);

  useEffect(() => {
    authModeRef.current = authUser?.mode || null;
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

  const loadDiagnostics = useCallback(async () => {
    try {
      const diag = await apiFetchJson<SystemDiagnostics>('/api/diagnostics');
      setDiagnostics(diag);
    } catch {
      // Ignore transient startup checks
    }
  }, []);

  const loadWorkspace = useCallback(
    async (mode: 'supabase' | 'demo', token: string | null, bizIdOverride?: string | null) => {
      setLoadingWorkspace(true);
      setErrorMsg(null);
      setSchemaNotReady(false);
      setNeedsBusinessSetup(false);
      try {
        const headers: Record<string, string> =
          mode === 'supabase' && token ? { Authorization: `Bearer ${token}` } : { 'X-Demo-Mode': 'true' };
        if (mode === 'supabase' && bizIdOverride) {
          headers['X-Business-Id'] = bizIdOverride;
        }

        const json = await apiFetchJson<{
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
            const supabase = getSupabaseBrowserClient();
            manualSignOutRef.current = true;
            await supabase?.auth.signOut().catch(() => {});
            if (typeof window !== 'undefined') {
              window.localStorage.removeItem(SELECTED_BUSINESS_STORAGE_KEY);
            }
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

  // Real Supabase session restoration, OAuth callback & password recovery handler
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
    let unsubscribe: (() => void) | null = null;

    const cleanCallbackUrl = () => {
      if (!callbackInfo.hasAuthParams || typeof window === 'undefined') return;
      const sp = new URLSearchParams(window.location.search);
      const storeParam = sp.get('store');
      const nextUrl = storeParam ? `/?store=${encodeURIComponent(storeParam)}` : '/';
      window.history.replaceState({}, '', nextUrl);
    };

    const initAuth = async () => {
      await initSupabaseRuntimeConfig();
      if (!mounted) return;

      const supabase = getSupabaseBrowserClient();
      if (!supabase) {
        cleanCallbackUrl();
        setAuthChecking(false);
        return;
      }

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

      const { data: sub } = supabase.auth.onAuthStateChange((event, session) => {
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
      unsubscribe = () => sub.subscription.unsubscribe();

      const { data, error } = await supabase.auth.getSession();
      if (!mounted) return;
      if (error && callbackInfo.hasAuthParams) {
        setAuthBannerMsg(error.message || 'Authentication callback failed. Please try signing in again.');
        setAuthInitialView('login');
        setScreenMode('auth');
      }
      if (!callbackInfo.errorText && data.session) {
        applySession(data.session);
        pkceResolved = true;
      }

      if (!pkceResolved && pkceCode) {
        // Give Supabase PKCE code exchange a brief moment to complete before clearing URL params
        window.setTimeout(() => {
          if (!mounted) return;
          cleanCallbackUrl();
          setAuthChecking(false);
        }, 900);
        return;
      }

      cleanCallbackUrl();
      setAuthChecking(false);
    };

    void initAuth();

    return () => {
      mounted = false;
      unsubscribe?.();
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
            `vv-rem-${r.id}`
          );
        }
      }
      if (newlyTriggered) {
        void playReminderChime(false);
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
    });
    setAccessToken(null);
    setActiveModule('overview');
    setScreenMode('workspace');
  };

  const handleSignOut = async () => {
    manualSignOutRef.current = true;
    passwordRecoveryModeRef.current = false;
    const supabase = getSupabaseBrowserClient();
    if (supabase && authUser?.mode === 'supabase') {
      await supabase.auth.signOut().catch(() => {});
    }
    if (typeof window !== 'undefined') {
      window.localStorage.removeItem(SELECTED_BUSINESS_STORAGE_KEY);
    }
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
      setSetupBusy(false);
    }
  };

  const handleOpenPublicStore = (slug: string) => {
    setPublicStoreSlug(slug);
    const url = new URL(window.location.href);
    url.searchParams.set('store', slug);
    window.history.pushState({}, '', url.toString());
  };

  const handleExitPublicStore = () => {
    setPublicStoreSlug(null);
    const url = new URL(window.location.href);
    url.searchParams.delete('store');
    window.history.pushState({}, '', url.toString());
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
        onAuthenticated={async (profile) => {
          if (profile.mode === 'demo') {
            handleEnterDemoMode();
            return;
          }
          passwordRecoveryModeRef.current = false;
          setAuthBannerMsg(null);
          const supabase = getSupabaseBrowserClient();
          const { data } = (await supabase?.auth.getSession()) || { data: { session: null } };
          setAccessToken(data.session?.access_token || null);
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
          onSnapshotUpdate={setSnapshot}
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
          onSnapshotUpdate={setSnapshot}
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
          onSnapshotUpdate={setSnapshot}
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
          onSnapshotUpdate={setSnapshot}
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
          onSnapshotUpdate={setSnapshot}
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
        onSnapshotUpdate={setSnapshot}
        onOpenPublicStore={handleOpenPublicStore}
      />
    );
  };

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
    >
      {dueAlertReminders.length > 0 && (
        <div className="no-print vv-surface-apricot border border-orange-400/80 rounded-2xl px-4 py-3 space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-bold text-[#9A3412]">
              Due Reminder Alert ({dueAlertReminders.length})
            </span>
            <button
              type="button"
              onClick={() => setActiveModule('reminders')}
              className="text-xs font-semibold text-[#C2410C] underline"
            >
              Open Reminders
            </button>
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
                      try {
                        const json = await apiFetchJson<{ snapshot?: BusinessWorkspaceSnapshot }>(
                          `/api/reminders/${r.id}/toggle`,
                          { method: 'PATCH', headers: { ...apiHeaders } }
                        );
                        if (json.snapshot) setSnapshot(json.snapshot);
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
        <div className="space-y-4">
          <div className="h-40 vv-surface-butter rounded-3xl animate-pulse" />
          <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
            {[1, 2, 3, 4].map((n) => (
              <div key={n} className="h-28 vv-surface-3d rounded-2xl animate-pulse" />
            ))}
          </div>
        </div>
      ) : (
        renderActiveModule()
      )}
    </LayoutShell>
  );
}

export default App;
