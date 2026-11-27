import React, { useCallback, useEffect, useState } from 'react';
import type {
  AppModuleId,
  AuthUserProfile,
  BusinessWorkspaceSnapshot,
  LanguageCode,
  SystemDiagnostics,
} from '../shared/types.ts';
import { SUPPORTED_LANGUAGES, TRANSLATIONS } from './i18n/translations.ts';
import { apiFetchJson, ApiRequestError } from './lib/api.ts';
import { getSupabaseBrowserClient } from './lib/supabase.ts';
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

export function App() {
  const [language, setLanguage] = useState<LanguageCode>('en');
  const [screenMode, setScreenMode] = useState<ScreenViewMode>('landing');
  const [authInitialView, setAuthInitialView] = useState<'login' | 'register'>('login');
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

  const [snapshot, setSnapshot] = useState<BusinessWorkspaceSnapshot | null>(null);
  const [loadingWorkspace, setLoadingWorkspace] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [schemaNotReady, setSchemaNotReady] = useState(false);
  const [schemaSql, setSchemaSql] = useState<string>('');
  const [copiedSql, setCopiedSql] = useState(false);

  const t = TRANSLATIONS[language];

  const apiHeaders: Record<string, string> =
    authUser?.mode === 'supabase' && accessToken
      ? { Authorization: `Bearer ${accessToken}` }
      : { 'X-Demo-Mode': 'true' };

  const loadDiagnostics = useCallback(async () => {
    try {
      const diag = await apiFetchJson<SystemDiagnostics>('/api/diagnostics');
      setDiagnostics(diag);
    } catch {
      // Ignore transient startup checks
    }
  }, []);

  const loadWorkspace = useCallback(async (mode: 'supabase' | 'demo', token: string | null) => {
    setLoadingWorkspace(true);
    setErrorMsg(null);
    setSchemaNotReady(false);
    try {
      const headers: Record<string, string> =
        mode === 'supabase' && token ? { Authorization: `Bearer ${token}` } : { 'X-Demo-Mode': 'true' };
      const json = await apiFetchJson<{
        snapshot?: BusinessWorkspaceSnapshot;
        code?: string;
        error?: string;
      }>('/api/workspace', { headers });

      if (!json.snapshot) {
        throw new Error('Workspace payload was empty.');
      }
      setSnapshot(json.snapshot);
      if (
        json.snapshot.business.preferredLanguage &&
        SUPPORTED_LANGUAGES.some((l) => l.code === json.snapshot!.business.preferredLanguage)
      ) {
        setLanguage(json.snapshot.business.preferredLanguage);
      }
    } catch (err) {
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
  }, []);

  useEffect(() => {
    void loadDiagnostics();
  }, [loadDiagnostics]);

  // Real Supabase session restoration & OAuth callback handler
  useEffect(() => {
    const supabase = getSupabaseBrowserClient();
    if (!supabase) {
      setAuthChecking(false);
      return;
    }

    const applySession = (session: { access_token: string; user: { id: string; email?: string; user_metadata?: Record<string, unknown> } } | null) => {
      if (session?.user) {
        const u = session.user;
        const meta = u.user_metadata || {};
        const savedLang = meta.preferred_language as LanguageCode | undefined;
        if (savedLang && SUPPORTED_LANGUAGES.some((l) => l.code === savedLang)) {
          setLanguage(savedLang);
        }
        setAccessToken(session.access_token);
        setAuthUser({
          id: u.id,
          email: u.email || '',
          fullName: String(meta.full_name || meta.name || 'Shop Owner'),
          mobileNumber: String(meta.mobile_number || ''),
          preferredLanguage: savedLang || 'en',
          businessName: String(meta.business_name || 'My Business'),
          businessType: String(meta.business_type || 'Kirana & General Store'),
          businessLocation: String(meta.business_location || ''),
          mode: 'supabase',
        });
        setScreenMode('workspace');
      } else {
        setAccessToken(null);
        setAuthUser((prev) => (prev?.mode === 'demo' ? prev : null));
      }
    };

    let mounted = true;
    supabase.auth.getSession().then(({ data }) => {
      if (!mounted) return;
      applySession(data.session);
      setAuthChecking(false);
    });

    const { data: sub } = supabase.auth.onAuthStateChange((_event, session) => {
      applySession(session);
    });

    return () => {
      mounted = false;
      sub.subscription.unsubscribe();
    };
  }, []);

  // Load workspace snapshot when authenticated or in Demo Mode
  useEffect(() => {
    if (!authUser) {
      setSnapshot(null);
      return;
    }
    if (authUser.mode === 'supabase' && !accessToken) return;
    void loadWorkspace(authUser.mode, accessToken);
  }, [authUser, accessToken, loadWorkspace]);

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
    const supabase = getSupabaseBrowserClient();
    if (supabase && authUser?.mode === 'supabase') {
      await supabase.auth.signOut().catch(() => {});
    }
    setAuthUser(null);
    setAccessToken(null);
    setSnapshot(null);
    setActiveModule('overview');
    setScreenMode('auth');
    setAuthInitialView('login');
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
          setAuthInitialView('register');
          setScreenMode('auth');
        }}
        onSignIn={() => {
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
        onBackToLanding={() => setScreenMode('landing')}
        onAuthenticated={async (profile) => {
          if (profile.mode === 'demo') {
            handleEnterDemoMode();
            return;
          }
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
      businessName={snapshot?.business.name || authUser.businessName}
      onSignOut={handleSignOut}
    >
      {errorMsg && !schemaNotReady && (
        <div className="no-print bg-red-50 border border-red-200 rounded-2xl px-4 py-3 flex items-center justify-between gap-4 text-xs text-red-700">
          <span>{errorMsg}</span>
          <button
            type="button"
            onClick={() => void loadWorkspace(authUser.mode, accessToken)}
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
                  void loadWorkspace(authUser.mode, accessToken);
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
      ) : loadingWorkspace || !snapshot ? (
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
