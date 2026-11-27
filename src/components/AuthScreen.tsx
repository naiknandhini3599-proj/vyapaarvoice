import React, { useEffect, useState } from 'react';
import {
  AlertCircle,
  ArrowLeft,
  CheckCircle2,
  ExternalLink,
  Globe,
  Loader2,
  ShieldCheck,
} from 'lucide-react';
import type { AuthUserProfile, LanguageCode, SystemDiagnostics } from '../../shared/types.ts';
import { SUPPORTED_LANGUAGES, TRANSLATIONS } from '../i18n/translations.ts';
import { getSupabaseBrowserClient, isSupabaseClientConfigured } from '../lib/supabase.ts';
import { VyapaarLogo } from './VyapaarLogo.tsx';

interface AuthScreenProps {
  language: LanguageCode;
  onLanguageChange: (lang: LanguageCode) => void;
  diagnostics: SystemDiagnostics | null;
  initialView?: 'login' | 'register';
  onBackToLanding: () => void;
  onAuthenticated: (profile: AuthUserProfile) => void;
}

type AuthView = 'login' | 'register' | 'forgot';

export const AuthScreen: React.FC<AuthScreenProps> = ({
  language,
  onLanguageChange,
  diagnostics,
  initialView = 'login',
  onBackToLanding,
  onAuthenticated,
}) => {
  const [view, setView] = useState<AuthView>(initialView);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');

  // Business registration fields
  const [ownerName, setOwnerName] = useState('');
  const [mobileNumber, setMobileNumber] = useState('');
  const [businessName, setBusinessName] = useState('');
  const [businessType, setBusinessType] = useState('Kirana & General Store');
  const [businessLocation, setBusinessLocation] = useState('');

  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [infoMsg, setInfoMsg] = useState<string | null>(null);
  const [iframeOAuthUrl, setIframeOAuthUrl] = useState<string | null>(null);

  const t = TRANSLATIONS[language];
  const supabaseReady = isSupabaseClientConfigured();

  // Detect real OAuth callback errors from URL hash or query parameters
  useEffect(() => {
    const searchParams = new URLSearchParams(window.location.search);
    const hashParams = new URLSearchParams(window.location.hash.replace(/^#/, ''));
    const oauthErr =
      searchParams.get('error_description') ||
      hashParams.get('error_description') ||
      searchParams.get('error') ||
      hashParams.get('error');
    if (oauthErr) {
      setErrorMsg(`Google Sign-In returned an error: ${oauthErr}`);
    }
  }, []);

  const isFramed = typeof window !== 'undefined' && window.self !== window.top;

  const handleGoogleSignIn = async () => {
    setErrorMsg(null);
    setInfoMsg(null);
    setIframeOAuthUrl(null);

    const supabase = getSupabaseBrowserClient();
    if (!supabase) {
      setErrorMsg(
        'Google Sign-In requires Supabase Authentication credentials (VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY).'
      );
      return;
    }

    setBusy(true);
    try {
      const { data, error } = await supabase.auth.signInWithOAuth({
        provider: 'google',
        options: {
          redirectTo: window.location.origin,
          skipBrowserRedirect: isFramed,
        },
      });
      if (error) throw error;

      // Inside an iframe (such as AI Studio Preview), Google blocks iframe framing with X-Frame-Options: DENY (403).
      // Provide direct top-level / new-tab navigation links using the real Supabase OAuth URL.
      if (isFramed && data?.url) {
        setIframeOAuthUrl(data.url);
        setInfoMsg(
          'Google blocks sign-in inside embedded preview frames. Use either link below to complete Google Sign-In safely at the top level or in a new tab.'
        );
        setBusy(false);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Google OAuth sign-in failed.');
      setBusy(false);
    }
  };

  const handleEmailLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    setInfoMsg(null);
    const supabase = getSupabaseBrowserClient();
    if (!supabase) {
      setErrorMsg(
        'Supabase Authentication is not configured. Add VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY in Settings > Secrets, or launch Demo Mode.'
      );
      return;
    }

    setBusy(true);
    try {
      const { data, error } = await supabase.auth.signInWithPassword({ email: email.trim(), password });
      if (error) throw error;
      if (data.user) {
        const meta = data.user.user_metadata || {};
        onAuthenticated({
          id: data.user.id,
          email: data.user.email || email.trim(),
          fullName: String(meta.full_name || 'Shop Owner'),
          mobileNumber: String(meta.mobile_number || ''),
          preferredLanguage: (meta.preferred_language as LanguageCode) || language,
          businessName: String(meta.business_name || 'My Business'),
          businessType: String(meta.business_type || 'Kirana & General Store'),
          businessLocation: String(meta.business_location || ''),
          mode: 'supabase',
        });
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Sign in failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleRegister = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    setInfoMsg(null);
    const supabase = getSupabaseBrowserClient();
    if (!supabase) {
      setErrorMsg('Registration requires Supabase Authentication configuration.');
      return;
    }

    setBusy(true);
    try {
      const { data, error } = await supabase.auth.signUp({
        email: email.trim(),
        password,
        options: {
          data: {
            full_name: ownerName.trim(),
            mobile_number: mobileNumber.trim(),
            business_name: businessName.trim(),
            business_type: businessType,
            business_location: businessLocation.trim(),
            preferred_language: language,
          },
        },
      });
      if (error) throw error;

      if (data.user && data.session) {
        onAuthenticated({
          id: data.user.id,
          email: data.user.email || email.trim(),
          fullName: ownerName.trim(),
          mobileNumber: mobileNumber.trim(),
          preferredLanguage: language,
          businessName: businessName.trim(),
          businessType,
          businessLocation: businessLocation.trim(),
          mode: 'supabase',
        });
      } else {
        setInfoMsg('Account created. Check your email inbox to verify your email address before signing in.');
        setView('login');
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Account registration failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleForgotPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    setInfoMsg(null);
    const supabase = getSupabaseBrowserClient();
    if (!supabase) {
      setErrorMsg('Password recovery requires Supabase Authentication configuration.');
      return;
    }
    setBusy(true);
    try {
      const { error } = await supabase.auth.resetPasswordForEmail(email.trim(), {
        redirectTo: window.location.origin,
      });
      if (error) throw error;
      setInfoMsg('Password reset instructions have been sent to your email address.');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to send reset email.');
    } finally {
      setBusy(false);
    }
  };

  const handleEnterDemoMode = () => {
    onAuthenticated({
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
  };

  return (
    <div className="min-h-screen vv-page-canvas text-[#291D14] flex flex-col">
      {/* Top Bar */}
      <header className="vv-warm-header px-6 py-4 flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-4">
          <button
            type="button"
            onClick={onBackToLanding}
            className="inline-flex items-center gap-1.5 text-xs font-semibold text-[#9A3412] hover:text-[#291D14] transition-colors"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
            <span>{t.header.backToHome}</span>
          </button>
          <div className="flex items-center gap-2.5">
            <VyapaarLogo size={34} />
            <div>
              <div className="text-base font-bold text-[#291D14] tracking-tight">VyapaarVoice</div>
              <div className="text-[11px] text-[#6E4E37]">{t.auth.tagline}</div>
            </div>
          </div>
        </div>

        <div className="inline-flex items-center gap-2 px-3 py-1.5 bg-[#FFFDF4] border border-amber-300/80 rounded-xl shadow-xs">
          <Globe className="w-4 h-4 text-orange-600" />
          <select
            aria-label="Select Language"
            value={language}
            onChange={(e) => onLanguageChange(e.target.value as LanguageCode)}
            className="text-xs font-semibold bg-transparent text-[#291D14] focus:outline-none"
          >
            {SUPPORTED_LANGUAGES.map((lang) => (
              <option key={lang.code} value={lang.code}>
                {lang.nativeName} ({lang.englishName})
              </option>
            ))}
          </select>
        </div>
      </header>

      {/* Main Content */}
      <div className="flex-1 flex items-center justify-center p-4 sm:p-8">
        <div className="w-full max-w-5xl grid grid-cols-1 lg:grid-cols-12 gap-8 items-stretch">
          {/* Left: Product Value & Live Diagnostics */}
          <div className="lg:col-span-6 flex flex-col justify-between vv-golden-banner rounded-3xl p-6 sm:p-8 text-[#291D14]">
            <div className="space-y-5">
              <div className="text-xs font-bold tracking-wide text-[#9A3412]">
                BUILD FOR BHARAT · 7 INDIAN LANGUAGES
              </div>
              <h1 className="text-3xl sm:text-4xl font-bold leading-tight text-[#291D14]">
                {t.auth.tagline}
              </h1>
              <p className="text-sm text-[#4A321F] leading-relaxed">
                New accounts start with a clean empty business ledger isolated via Supabase Row-Level Security. Explore
                sample records separately inside Demo Mode whenever needed.
              </p>

              <div className="grid grid-cols-2 gap-3 pt-2 text-xs">
                <div className="bg-[#FFF9EB]/85 border border-amber-300/70 rounded-2xl p-3.5 shadow-xs">
                  <div className="font-semibold text-[#9A3412]">Clean Empty Start</div>
                  <div className="text-[#5C4328] mt-1">Zero fake numbers mixed into real business accounts</div>
                </div>
                <div className="bg-[#FFF9EB]/85 border border-amber-300/70 rounded-2xl p-3.5 shadow-xs">
                  <div className="font-semibold text-[#9A3412]">26 Connected Modules</div>
                  <div className="text-[#5C4328] mt-1">Billing, Udhaar, Audit, AI Co-Pilot &amp; Storefront</div>
                </div>
              </div>
            </div>

            {/* Live Environment Readiness */}
            <div className="mt-6 pt-5 border-t border-amber-400/40 space-y-2.5 text-xs">
              <div className="font-semibold text-[#7C2D12] flex items-center gap-2">
                <ShieldCheck className="w-4 h-4 text-orange-600" />
                <span>Platform Connection Status</span>
              </div>
              <div className="space-y-1.5 text-[#432818]">
                <div className="flex items-center justify-between">
                  <span>Supabase Auth &amp; Database</span>
                  <span className={supabaseReady ? 'text-[#9A3412] font-semibold' : 'text-orange-700 font-semibold'}>
                    {supabaseReady ? 'Connected' : 'Keys Needed'}
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <span>PostgreSQL Schema (17 Tables)</span>
                  <span
                    className={
                      diagnostics?.supabaseSchemaReady ? 'text-[#9A3412] font-semibold' : 'text-orange-700 font-semibold'
                    }
                  >
                    {diagnostics?.supabaseSchemaReady ? 'Ready' : 'Migration Pending'}
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <span>Gemini Voice &amp; AI Co-Pilot</span>
                  <span
                    className={
                      diagnostics?.geminiConfigured ? 'text-[#9A3412] font-semibold' : 'text-orange-700 font-semibold'
                    }
                  >
                    {diagnostics?.geminiConfigured ? 'Ready' : 'Secret Missing'}
                  </span>
                </div>
              </div>
              {diagnostics && !diagnostics.supabaseSchemaReady && diagnostics.schemaError && (
                <p className="text-[11px] text-[#6E4E37] pt-1">
                  Note: Run <code className="text-[#9A3412] font-semibold">supabase/migrations/001_initial_schema.sql</code> in
                  Supabase SQL Editor to activate cloud table storage.
                </p>
              )}
            </div>
          </div>

          {/* Right: Auth Card */}
          <div className="lg:col-span-6 vv-surface-3d rounded-3xl p-6 sm:p-8 flex flex-col justify-between">
            <div>
              <div className="flex items-center justify-between gap-4 mb-5">
                <h2 className="text-xl font-bold text-[#291D14]">
                  {view === 'login'
                    ? t.auth.signInTitle
                    : view === 'register'
                      ? t.auth.registerTitle
                      : t.auth.forgotTitle}
                </h2>
              </div>

              {/* Official Google OAuth Button */}
              {view !== 'forgot' && (
                <div className="mb-5">
                  <button
                    type="button"
                    onClick={handleGoogleSignIn}
                    disabled={busy}
                    className="w-full flex items-center justify-center gap-3 px-4 py-2.5 bg-[#FFFDF5] border border-amber-300/80 rounded-xl text-sm font-medium text-[#291D14] hover:bg-[#FEF3C7] transition-colors shadow-xs disabled:opacity-60"
                  >
                    {/* Official Google Multicolour G Symbol */}
                    <svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true">
                      <path
                        fill="#4285F4"
                        d="M23.745 12.27c0-.7-.06-1.4-.19-2.07H12v4.51h6.6c-.29 1.52-1.14 2.82-2.4 3.68v3.05h3.88c2.27-2.09 3.665-5.17 3.665-9.17Z"
                      />
                      <path
                        fill="#34A853"
                        d="M12 24c3.24 0 5.95-1.08 7.93-2.91l-3.88-3.05c-1.08.72-2.45 1.16-4.05 1.16-3.12 0-5.77-2.11-6.72-4.96H1.29v3.14C3.26 21.3 7.31 24 12 24Z"
                      />
                      <path
                        fill="#FBBC05"
                        d="M5.28 14.24c-.24-.72-.38-1.49-.38-2.24s.14-1.52.38-2.24V6.62H1.29C.47 8.24 0 10.06 0 12s.47 3.76 1.29 5.38l3.99-3.14Z"
                      />
                      <path
                        fill="#EA4335"
                        d="M12 4.75c1.77 0 3.35.61 4.6 1.8l3.42-3.42C17.95 1.19 15.24 0 12 0 7.31 0 3.26 2.7 1.29 6.62l3.99 3.14c.95-2.85 3.6-4.96 6.72-4.96Z"
                      />
                    </svg>
                    <span>{t.auth.continueWithGoogle}</span>
                  </button>

                  {/* Iframe-Safe Top-Level / New Tab OAuth Continuation */}
                  {iframeOAuthUrl && (
                    <div className="mt-3 p-3.5 vv-surface-butter rounded-xl space-y-2.5 text-xs text-[#291D14]">
                      <div className="font-semibold text-[#9A3412]">
                        Complete Google Sign-In Outside Embedded Frame:
                      </div>
                      <div className="flex flex-wrap gap-2">
                        <a
                          href={iframeOAuthUrl}
                          target="_top"
                          className="inline-flex items-center gap-1.5 px-3.5 py-2 vv-amber-glow text-white font-semibold rounded-lg"
                        >
                          <span>Continue in Full Window</span>
                          <ExternalLink className="w-3.5 h-3.5" />
                        </a>
                        <a
                          href={iframeOAuthUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1.5 px-3.5 py-2 bg-[#FFFDF4] border border-amber-300 text-[#291D14] font-semibold rounded-lg hover:bg-[#FEF3C7]"
                        >
                          <span>Open in New Tab</span>
                          <ExternalLink className="w-3.5 h-3.5" />
                        </a>
                      </div>
                    </div>
                  )}

                  <div className="relative my-4">
                    <div className="absolute inset-0 flex items-center">
                      <div className="w-full border-t border-amber-300/60" />
                    </div>
                    <div className="relative flex justify-center text-xs">
                      <span className="bg-[#FFF4E4] px-3 text-[#6E4E37] rounded-md">or with email</span>
                    </div>
                  </div>
                </div>
              )}

              {errorMsg && (
                <div className="mb-4 p-3 bg-red-50 border border-red-300 rounded-xl flex items-start gap-2 text-xs text-red-800">
                  <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                  <span>{errorMsg}</span>
                </div>
              )}

              {infoMsg && (
                <div className="mb-4 p-3 vv-surface-butter rounded-xl flex items-start gap-2 text-xs text-[#3B2313]">
                  <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5 text-orange-600" />
                  <span>{infoMsg}</span>
                </div>
              )}

              {view === 'login' && (
                <form onSubmit={handleEmailLogin} className="space-y-3.5">
                  <div>
                    <label className="block text-xs font-medium text-[#4A321F] mb-1">{t.auth.emailLabel}</label>
                    <input
                      type="email"
                      required
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                      placeholder="owner@shop.in"
                      className="w-full px-3.5 py-2 text-sm bg-[#FFFDF5] border border-amber-300/80 rounded-xl focus:outline-none focus:border-orange-500"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-[#4A321F] mb-1">{t.auth.passwordLabel}</label>
                    <input
                      type="password"
                      required
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      placeholder="••••••••"
                      className="w-full px-3.5 py-2 text-sm bg-[#FFFDF5] border border-amber-300/80 rounded-xl focus:outline-none focus:border-orange-500"
                    />
                  </div>
                  <div className="flex items-center justify-between text-xs pt-1">
                    <button
                      type="button"
                      onClick={() => setView('forgot')}
                      className="text-[#C2410C] hover:text-[#9A3412] font-medium"
                    >
                      Forgot password?
                    </button>
                    <button
                      type="button"
                      onClick={() => setView('register')}
                      className="text-[#B45309] hover:text-[#78350F] font-semibold"
                    >
                      Create business account
                    </button>
                  </div>
                  <button
                    type="submit"
                    disabled={busy}
                    className="w-full py-2.5 text-sm font-semibold vv-amber-glow text-white rounded-xl hover:brightness-105 disabled:opacity-60 inline-flex items-center justify-center gap-2"
                  >
                    {busy && <Loader2 className="w-4 h-4 animate-spin" />}
                    <span>{t.auth.signInBtn}</span>
                  </button>
                </form>
              )}

              {view === 'register' && (
                <form onSubmit={handleRegister} className="space-y-3">
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className="block text-xs font-medium text-[#4A321F] mb-1">Owner Name</label>
                      <input
                        type="text"
                        required
                        value={ownerName}
                        onChange={(e) => setOwnerName(e.target.value)}
                        placeholder="Rajesh Sharma"
                        className="w-full px-3 py-2 text-sm bg-[#FFFDF5] border border-amber-300/80 rounded-xl focus:outline-none focus:border-orange-500"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-[#4A321F] mb-1">Mobile Number</label>
                      <input
                        type="tel"
                        required
                        value={mobileNumber}
                        onChange={(e) => setMobileNumber(e.target.value)}
                        placeholder="98XXXXXXXX"
                        className="w-full px-3 py-2 text-sm bg-[#FFFDF5] border border-amber-300/80 rounded-xl focus:outline-none focus:border-orange-500"
                      />
                    </div>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className="block text-xs font-medium text-[#4A321F] mb-1">Business Name</label>
                      <input
                        type="text"
                        required
                        value={businessName}
                        onChange={(e) => setBusinessName(e.target.value)}
                        placeholder="Sharma Kirana Store"
                        className="w-full px-3 py-2 text-sm bg-[#FFFDF5] border border-amber-300/80 rounded-xl focus:outline-none focus:border-orange-500"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-[#4A321F] mb-1">Business Type</label>
                      <select
                        value={businessType}
                        onChange={(e) => setBusinessType(e.target.value)}
                        className="w-full px-3 py-2 text-sm bg-[#FFFDF5] border border-amber-300/80 rounded-xl focus:outline-none focus:border-orange-500"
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
                      value={businessLocation}
                      onChange={(e) => setBusinessLocation(e.target.value)}
                      placeholder="Pune, Maharashtra"
                      className="w-full px-3 py-2 text-sm bg-[#FFFDF5] border border-amber-300/80 rounded-xl focus:outline-none focus:border-orange-500"
                    />
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className="block text-xs font-medium text-[#4A321F] mb-1">{t.auth.emailLabel}</label>
                      <input
                        type="email"
                        required
                        value={email}
                        onChange={(e) => setEmail(e.target.value)}
                        placeholder="owner@shop.in"
                        className="w-full px-3 py-2 text-sm bg-[#FFFDF5] border border-amber-300/80 rounded-xl focus:outline-none focus:border-orange-500"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-[#4A321F] mb-1">{t.auth.passwordLabel}</label>
                      <input
                        type="password"
                        required
                        minLength={6}
                        value={password}
                        onChange={(e) => setPassword(e.target.value)}
                        placeholder="Min 6 characters"
                        className="w-full px-3 py-2 text-sm bg-[#FFFDF5] border border-amber-300/80 rounded-xl focus:outline-none focus:border-orange-500"
                      />
                    </div>
                  </div>

                  <button
                    type="submit"
                    disabled={busy}
                    className="w-full py-2.5 text-sm font-semibold vv-amber-glow text-white rounded-xl hover:brightness-105 disabled:opacity-60"
                  >
                    {t.auth.createAccountBtn}
                  </button>
                  <div className="text-center text-xs pt-1">
                    <button
                      type="button"
                      onClick={() => setView('login')}
                      className="text-[#5C4328] hover:text-[#291D14] font-medium"
                    >
                      Already have an account? Sign in
                    </button>
                  </div>
                </form>
              )}

              {view === 'forgot' && (
                <form onSubmit={handleForgotPassword} className="space-y-3.5">
                  <div>
                    <label className="block text-xs font-medium text-[#4A321F] mb-1">{t.auth.emailLabel}</label>
                    <input
                      type="email"
                      required
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                      placeholder="owner@shop.in"
                      className="w-full px-3.5 py-2 text-sm bg-[#FFFDF5] border border-amber-300/80 rounded-xl focus:outline-none focus:border-orange-500"
                    />
                  </div>
                  <button
                    type="submit"
                    disabled={busy}
                    className="w-full py-2.5 text-sm font-semibold vv-amber-glow text-white rounded-xl hover:brightness-105 disabled:opacity-60"
                  >
                    {t.auth.resetPasswordBtn}
                  </button>
                  <div className="text-center text-xs pt-1">
                    <button
                      type="button"
                      onClick={() => setView('login')}
                      className="text-[#5C4328] hover:text-[#291D14] font-medium"
                    >
                      Back to sign in
                    </button>
                  </div>
                </form>
              )}
            </div>

            {/* Clearly Isolated Demo Mode Entry */}
            <div className="mt-6 pt-4 border-t border-amber-300/60 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
              <div className="text-xs text-[#6E4E37]">
                Want to explore all 26 modules with sample data first?
              </div>
              <button
                type="button"
                onClick={handleEnterDemoMode}
                className="px-4 py-2 text-xs font-semibold bg-[#FDECC2] border border-amber-400/70 text-[#3B2313] rounded-xl hover:bg-[#FDE2A4] whitespace-nowrap shrink-0"
              >
                {t.auth.exploreDemoBtn}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
