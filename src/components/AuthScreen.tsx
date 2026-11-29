import React, { useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowLeft,
  Check,
  CheckCircle2,
  Copy,
  ExternalLink,
  Eye,
  EyeOff,
  Globe,
  Loader2,
  ShieldCheck,
} from 'lucide-react';
import type { AuthUserProfile, LanguageCode, SystemDiagnostics } from '../../shared/types.ts';
import { SUPPORTED_LANGUAGES, TRANSLATIONS } from '../i18n/translations.ts';
import {
  getOAuthCallbackUrl,
  getPasswordResetRedirectUrl,
  getStandaloneGoogleLaunchUrl,
  GOOGLE_SIGN_IN_ENABLED,
  isEmbeddedFrame,
  mapAuthError,
} from '../lib/authHelpers.ts';
import { apiFetchJson, ApiRequestError } from '../lib/api.ts';
import { getSupabaseBrowserClient, isSupabaseClientConfigured } from '../lib/supabase.ts';
import { VyapaarLogo } from './VyapaarLogo.tsx';

export type AuthView = 'login' | 'register' | 'forgot' | 'recovery';

interface AuthScreenProps {
  language: LanguageCode;
  onLanguageChange: (lang: LanguageCode) => void;
  diagnostics: SystemDiagnostics | null;
  initialView?: AuthView;
  externalBannerMsg?: string | null;
  externalInfoMsg?: string | null;
  onClearExternalBanner?: () => void;
  onClearExternalInfo?: () => void;
  onViewChange?: (view: AuthView) => void;
  onBackToLanding: () => void;
  onAuthenticated: (profile: AuthUserProfile, tokenOverride?: string) => void;
  onRecoveryComplete?: () => void;
}

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export const AuthScreen: React.FC<AuthScreenProps> = ({
  language,
  onLanguageChange,
  diagnostics,
  initialView = 'login',
  externalBannerMsg,
  externalInfoMsg,
  onClearExternalBanner,
  onClearExternalInfo,
  onViewChange,
  onBackToLanding,
  onAuthenticated,
  onRecoveryComplete,
}) => {
  const [view, setView] = useState<AuthView>(initialView);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [showConfirmPassword, setShowConfirmPassword] = useState(false);

  // Business registration fields
  const [ownerName, setOwnerName] = useState('');
  const [mobileNumber, setMobileNumber] = useState('');
  const [businessName, setBusinessName] = useState('');
  const [businessType, setBusinessType] = useState('Kirana & General Store');
  const [businessLocation, setBusinessLocation] = useState('');

  const [busy, setBusy] = useState(false);
  const submittingRef = useRef(false);
  const alreadyRegisteredEmailsRef = useRef<Set<string>>(new Set());
  const [duplicateAccountDetected, setDuplicateAccountDetected] = useState(false);
  const [wrongPasswordPrompt, setWrongPasswordPrompt] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [infoMsg, setInfoMsg] = useState<string | null>(null);
  const [standalonePromptUrl, setStandalonePromptUrl] = useState<string | null>(null);
  const [standalonePopupBlocked, setStandalonePopupBlocked] = useState(false);
  const [copiedStandaloneLink, setCopiedStandaloneLink] = useState(false);

  const t = TRANSLATIONS[language];
  const supabaseReady = isSupabaseClientConfigured();

  const prevInitialViewRef = useRef<AuthView>(initialView);
  useEffect(() => {
    if (prevInitialViewRef.current !== initialView) {
      prevInitialViewRef.current = initialView;
      setView(initialView);
      setErrorMsg(externalBannerMsg || null);
      setDuplicateAccountDetected(false);
      setWrongPasswordPrompt(false);
      submittingRef.current = false;
      setBusy(false);
    }
  }, [initialView, externalBannerMsg]);

  useEffect(() => {
    if (externalBannerMsg) {
      setErrorMsg(externalBannerMsg);
    }
  }, [externalBannerMsg]);

  useEffect(() => {
    if (externalInfoMsg) {
      setInfoMsg(externalInfoMsg);
    }
  }, [externalInfoMsg]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const handlePageShow = (event: PageTransitionEvent) => {
      if (event.persisted) {
        setBusy(false);
      }
    };
    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        submittingRef.current = false;
        setBusy(false);
      }
    };
    window.addEventListener('pageshow', handlePageShow);
    document.addEventListener('visibilitychange', handleVisibility);
    return () => {
      window.removeEventListener('pageshow', handlePageShow);
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, []);

  const switchView = (next: AuthView) => {
    prevInitialViewRef.current = next;
    setView(next);
    setErrorMsg(null);
    setInfoMsg(null);
    setStandalonePromptUrl(null);
    setStandalonePopupBlocked(false);
    setDuplicateAccountDetected(false);
    setWrongPasswordPrompt(false);
    submittingRef.current = false;
    setBusy(false);
    onClearExternalBanner?.();
    onClearExternalInfo?.();
    onViewChange?.(next);
  };

  const handleGoogleSignIn = async () => {
    if (!GOOGLE_SIGN_IN_ENABLED) return;
    if (busy || submittingRef.current) return;
    setErrorMsg(null);
    setInfoMsg(null);
    setStandalonePromptUrl(null);
    setStandalonePopupBlocked(false);
    setDuplicateAccountDetected(false);
    setWrongPasswordPrompt(false);
    onClearExternalBanner?.();
    onClearExternalInfo?.();

    const supabase = getSupabaseBrowserClient();
    if (!supabase) {
      setErrorMsg('Google Sign-In requires Supabase Authentication configuration.');
      return;
    }

    const framed = isEmbeddedFrame();
    if (framed) {
      // Inside an embedded preview iframe, Google Accounts blocks framing (X-Frame-Options).
      // Launch the standalone top-level tab where Supabase Google OAuth runs natively.
      const standaloneUrl = getStandaloneGoogleLaunchUrl(view === 'register' ? 'register' : 'login');
      if (!standaloneUrl) {
        setErrorMsg('Could not resolve standalone application URL.');
        return;
      }
      setStandalonePromptUrl(standaloneUrl);
      let opened: Window | null = null;
      try {
        opened = window.open(standaloneUrl, '_blank');
        if (opened) {
          try {
            opened.opener = null;
          } catch {
            // Cross-window opener clearing best-effort
          }
        }
      } catch {
        opened = null;
      }

      if (opened && !opened.closed) {
        setStandalonePopupBlocked(false);
        setInfoMsg(
          'VyapaarVoice opened in a new standalone browser tab to complete Google Sign-In securely. Continue in that tab.'
        );
      } else {
        setStandalonePopupBlocked(true);
      }
      return;
    }

    submittingRef.current = true;
    setBusy(true);
    try {
      const redirectTo = getOAuthCallbackUrl();
      const { error } = await supabase.auth.signInWithOAuth({
        provider: 'google',
        options: {
          redirectTo,
          queryParams: {
            access_type: 'offline',
            prompt: 'select_account',
          },
        },
      });
      if (error) throw error;
      // Keep spinner active while browser navigates to Google OAuth
    } catch (err) {
      setErrorMsg(mapAuthError(err, 'oauth'));
      submittingRef.current = false;
      setBusy(false);
    }
  };

  const handleEmailLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy || submittingRef.current) return;
    setErrorMsg(null);
    setInfoMsg(null);
    setDuplicateAccountDetected(false);
    setWrongPasswordPrompt(false);
    onClearExternalBanner?.();
    onClearExternalInfo?.();

    const cleanEmail = email.trim().toLowerCase();
    if (!EMAIL_REGEX.test(cleanEmail)) {
      setErrorMsg('Please enter a valid email address.');
      return;
    }
    if (!password) {
      setErrorMsg('Please enter your password.');
      return;
    }

    const supabase = getSupabaseBrowserClient();
    if (!supabase) {
      setErrorMsg('Authentication service is not configured. You can explore Demo Mode below.');
      return;
    }

    submittingRef.current = true;
    setBusy(true);
    try {
      const { data, error } = await supabase.auth.signInWithPassword({
        email: cleanEmail,
        password,
      });
      if (error) throw error;
      if (!data.user || !data.session?.access_token) {
        throw new Error('Authentication did not return an active session. Please try signing in again.');
      }
      const meta = data.user.user_metadata || {};
      onAuthenticated(
        {
          id: data.user.id,
          email: data.user.email || cleanEmail,
          fullName: String(meta.full_name || meta.name || 'Shop Owner'),
          mobileNumber: String(meta.mobile_number || ''),
          preferredLanguage: (meta.preferred_language as LanguageCode) || language,
          businessName: String(meta.business_name || 'My Business'),
          businessType: String(meta.business_type || 'Kirana & General Store'),
          businessLocation: String(meta.business_location || ''),
          mode: 'supabase',
          authProvider: 'supabase',
        },
        data.session.access_token
      );
    } catch (err) {
      const friendly = mapAuthError(err, 'login');
      const lower = friendly.toLowerCase();
      if (lower.includes('incorrect email or password')) {
        setWrongPasswordPrompt(true);
      }
      setErrorMsg(friendly);
    } finally {
      submittingRef.current = false;
      setBusy(false);
    }
  };

  const handleRegister = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy || submittingRef.current) return;
    setErrorMsg(null);
    setInfoMsg(null);
    setDuplicateAccountDetected(false);
    setWrongPasswordPrompt(false);
    onClearExternalBanner?.();
    onClearExternalInfo?.();

    const cleanEmail = email.trim().toLowerCase();
    const cleanOwner = ownerName.trim();
    const cleanMobile = mobileNumber.trim();
    const cleanBiz = businessName.trim();
    const cleanLocation = businessLocation.trim();

    if (cleanOwner.length < 2) {
      setErrorMsg('Please enter your full name.');
      return;
    }
    if (!EMAIL_REGEX.test(cleanEmail)) {
      setErrorMsg('Please enter a valid email address.');
      return;
    }
    if (password.length < 6) {
      setErrorMsg('Password must be at least 6 characters long.');
      return;
    }
    if (password !== confirmPassword) {
      setErrorMsg('Password and Confirm Password do not match.');
      return;
    }
    if (cleanMobile && cleanMobile.replace(/\D/g, '').length < 10) {
      setErrorMsg('Please enter a valid 10-digit mobile number.');
      return;
    }

    if (alreadyRegisteredEmailsRef.current.has(cleanEmail)) {
      setDuplicateAccountDetected(true);
      setErrorMsg('An account with this email already exists. Please sign in or reset your password.');
      return;
    }

    const supabase = getSupabaseBrowserClient();
    if (!supabase) {
      setErrorMsg('Registration requires Supabase Authentication configuration.');
      return;
    }

    submittingRef.current = true;
    setBusy(true);
    try {
      let registeredViaServer = false;
      try {
        await apiFetchJson<{ success?: boolean; user?: { id: string; email: string } }>('/api/auth/register', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            ownerName: cleanOwner,
            email: cleanEmail,
            password,
            mobileNumber: cleanMobile,
            businessName: cleanBiz,
            businessType,
            businessLocation: cleanLocation,
            preferredLanguage: language,
          }),
        });
        registeredViaServer = true;
      } catch (regErr) {
        if (regErr instanceof ApiRequestError) {
          if (regErr.status === 409 || regErr.code === 'ACCOUNT_ALREADY_EXISTS') {
            alreadyRegisteredEmailsRef.current.add(cleanEmail);
            setDuplicateAccountDetected(true);
            setErrorMsg('An account with this email already exists. Please sign in or reset your password.');
            return;
          }
          if (!(regErr.status === 503 && regErr.code === 'AUTH_ADMIN_NOT_CONFIGURED')) {
            throw regErr;
          }
        } else {
          throw regErr;
        }
      }

      if (registeredViaServer) {
        const { data: signInData, error: signInErr } = await supabase.auth.signInWithPassword({
          email: cleanEmail,
          password,
        });
        if (signInErr) throw signInErr;
        if (!signInData.user || !signInData.session?.access_token) {
          throw new Error('Account was created, but sign-in did not return an active session. Please sign in.');
        }
        onAuthenticated(
          {
            id: signInData.user.id,
            email: signInData.user.email || cleanEmail,
            fullName: cleanOwner,
            mobileNumber: cleanMobile,
            preferredLanguage: language,
            businessName: cleanBiz || 'My Business',
            businessType,
            businessLocation: cleanLocation,
            mode: 'supabase',
            authProvider: 'supabase',
          },
          signInData.session.access_token
        );
        return;
      }

      // Client-only fallback when server admin registration is unavailable and email confirmation is disabled on Supabase
      if (diagnostics?.emailConfirmationRequired !== false) {
        throw new Error(
          'Email confirmation is enabled on Supabase Auth and server registration is unavailable. Disable Authentication → Providers → Email → Confirm email in your Supabase Dashboard.'
        );
      }

      const metadata: Record<string, string> = {
        full_name: cleanOwner,
        preferred_language: language,
      };
      if (cleanMobile) metadata.mobile_number = cleanMobile;
      if (cleanBiz) {
        metadata.business_name = cleanBiz;
        metadata.business_type = businessType;
      }
      if (cleanLocation) metadata.business_location = cleanLocation;

      const { data, error } = await supabase.auth.signUp({
        email: cleanEmail,
        password,
        options: {
          data: metadata,
        },
      });
      if (error) throw error;

      if (data.user && Array.isArray(data.user.identities) && data.user.identities.length === 0) {
        alreadyRegisteredEmailsRef.current.add(cleanEmail);
        setDuplicateAccountDetected(true);
        setErrorMsg('An account with this email already exists. Please sign in or reset your password.');
        return;
      }

      if (data.user && data.session?.access_token) {
        onAuthenticated(
          {
            id: data.user.id,
            email: data.user.email || cleanEmail,
            fullName: cleanOwner,
            mobileNumber: cleanMobile,
            preferredLanguage: language,
            businessName: cleanBiz || 'My Business',
            businessType,
            businessLocation: cleanLocation,
            mode: 'supabase',
            authProvider: 'supabase',
          },
          data.session.access_token
        );
      } else {
        throw new Error('Account creation did not return an active session. Please sign in with your password.');
      }
    } catch (err) {
      const friendly = mapAuthError(err, 'register');
      if (friendly.toLowerCase().includes('already exists')) {
        alreadyRegisteredEmailsRef.current.add(cleanEmail);
        setDuplicateAccountDetected(true);
      }
      setErrorMsg(friendly);
    } finally {
      submittingRef.current = false;
      setBusy(false);
    }
  };

  const handleForgotPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy || submittingRef.current) return;
    setErrorMsg(null);
    setInfoMsg(null);
    onClearExternalBanner?.();
    onClearExternalInfo?.();

    const cleanEmail = email.trim().toLowerCase();
    if (!EMAIL_REGEX.test(cleanEmail)) {
      setErrorMsg('Please enter a valid email address.');
      return;
    }

    const supabase = getSupabaseBrowserClient();
    if (!supabase) {
      setErrorMsg('Password recovery requires Supabase Authentication configuration.');
      return;
    }

    submittingRef.current = true;
    setBusy(true);
    try {
      const { error } = await supabase.auth.resetPasswordForEmail(cleanEmail, {
        redirectTo: getPasswordResetRedirectUrl(),
      });
      if (error) throw error;
      setInfoMsg(
        `Password reset instructions have been sent to ${cleanEmail}. Open the link in your email to set a new password.`
      );
    } catch (err) {
      setErrorMsg(mapAuthError(err, 'forgot'));
    } finally {
      submittingRef.current = false;
      setBusy(false);
    }
  };

  const handleUpdateRecoveredPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy || submittingRef.current) return;
    setErrorMsg(null);
    setInfoMsg(null);
    onClearExternalBanner?.();
    onClearExternalInfo?.();

    if (password.length < 6) {
      setErrorMsg('New password must be at least 6 characters long.');
      return;
    }
    if (password !== confirmPassword) {
      setErrorMsg('New password and confirmation do not match.');
      return;
    }

    const supabase = getSupabaseBrowserClient();
    if (!supabase) {
      setErrorMsg('Authentication service is not configured.');
      return;
    }

    submittingRef.current = true;
    setBusy(true);
    try {
      const { data: sessionData } = await supabase.auth.getSession();
      if (!sessionData.session) {
        setErrorMsg('Your password reset session has expired or is missing. Request a new password reset link.');
        return;
      }
      const { error } = await supabase.auth.updateUser({ password });
      if (error) throw error;
      setPassword('');
      setConfirmPassword('');
      setInfoMsg('Your password has been updated successfully.');
      if (onRecoveryComplete) {
        onRecoveryComplete();
      } else {
        setView('login');
        onViewChange?.('login');
      }
    } catch (err) {
      setErrorMsg(mapAuthError(err, 'recovery'));
    } finally {
      submittingRef.current = false;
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
          {/* Left: Product Value & Readiness */}
          <div className="lg:col-span-6 flex flex-col justify-between vv-golden-banner rounded-3xl p-6 sm:p-8 text-[#291D14]">
            <div className="space-y-5">
              <div className="text-xs font-bold tracking-wide text-[#9A3412]">
                BUILD FOR BHARAT · 7 INDIAN LANGUAGES
              </div>
              <h1 className="text-3xl sm:text-4xl font-bold leading-tight text-[#291D14]">
                {t.auth.tagline}
              </h1>
              <p className="text-sm text-[#4A321F] leading-relaxed">
                Every business account starts with a clean, private ledger protected by row-level isolation. Explore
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
                  <span>Account Authentication</span>
                  <span className={supabaseReady ? 'text-[#9A3412] font-semibold' : 'text-orange-700 font-semibold'}>
                    {supabaseReady ? 'Ready' : 'Setup Needed'}
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <span>Cloud Business Database</span>
                  <span
                    className={
                      diagnostics?.supabaseSchemaReady ? 'text-[#9A3412] font-semibold' : 'text-orange-700 font-semibold'
                    }
                  >
                    {diagnostics?.supabaseSchemaReady ? 'Ready' : 'Setup Pending'}
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <span>Voice &amp; AI Co-Pilot</span>
                  <span
                    className={
                      diagnostics?.geminiConfigured ? 'text-[#9A3412] font-semibold' : 'text-orange-700 font-semibold'
                    }
                  >
                    {diagnostics?.geminiConfigured ? 'Ready' : 'Unavailable'}
                  </span>
                </div>
              </div>
            </div>
          </div>

          {/* Right: Auth Card */}
          <div className="lg:col-span-6 vv-surface-3d rounded-3xl p-6 sm:p-8 flex flex-col justify-between">
            <div>
              <div className="flex flex-wrap items-center justify-between gap-3 mb-5">
                <h2 className="text-xl font-bold text-[#291D14]">
                  {view === 'login'
                    ? t.auth.signInTitle
                    : view === 'register'
                      ? t.auth.registerTitle
                      : view === 'recovery'
                        ? 'Set New Password'
                        : t.auth.forgotTitle}
                </h2>
                {(view === 'login' || view === 'register') && (
                  <div
                    role="tablist"
                    aria-label="Authentication mode"
                    className="inline-flex items-center p-1 bg-[#FFF7E2] border border-amber-300/70 rounded-xl text-xs"
                  >
                    <button
                      type="button"
                      role="tab"
                      aria-selected={view === 'login'}
                      onClick={() => switchView('login')}
                      className={`px-3 py-1.5 rounded-lg font-semibold transition-all ${
                        view === 'login'
                          ? 'vv-amber-glow text-white shadow-xs'
                          : 'text-[#5C4328] hover:text-[#291D14]'
                      }`}
                    >
                      Sign In
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={view === 'register'}
                      onClick={() => switchView('register')}
                      className={`px-3 py-1.5 rounded-lg font-semibold transition-all ${
                        view === 'register'
                          ? 'vv-amber-glow text-white shadow-xs'
                          : 'text-[#5C4328] hover:text-[#291D14]'
                      }`}
                    >
                      Create Account
                    </button>
                  </div>
                )}
              </div>

              {/* Official Google OAuth Button (temporarily hidden when GOOGLE_SIGN_IN_ENABLED is false) */}
              {GOOGLE_SIGN_IN_ENABLED && (view === 'login' || view === 'register') && (
                <div className="mb-5">
                  <button
                    type="button"
                    onClick={handleGoogleSignIn}
                    disabled={busy}
                    className="w-full min-h-[44px] flex items-center justify-center gap-3 px-4 py-2.5 bg-[#FFFDF5] border border-amber-300/80 rounded-xl text-sm font-medium text-[#291D14] hover:bg-[#FEF3C7] transition-colors shadow-xs disabled:opacity-60"
                  >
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
                <div className="mb-4 p-3 bg-red-50 border border-red-300 rounded-xl space-y-2 text-xs text-red-800">
                  <div className="flex items-start gap-2">
                    <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                    <span>{errorMsg}</span>
                  </div>
                  {duplicateAccountDetected && view === 'register' && (
                    <div className="ml-6 flex flex-wrap items-center gap-3 pt-0.5">
                      <button
                        type="button"
                        onClick={() => switchView('login')}
                        className="px-3 py-1 rounded-lg vv-amber-glow text-white font-semibold text-xs hover:brightness-105"
                      >
                        Go to Sign In
                      </button>
                      <button
                        type="button"
                        onClick={() => switchView('forgot')}
                        className="text-xs font-semibold underline text-red-900 hover:text-red-700"
                      >
                        Forgot Password?
                      </button>
                    </div>
                  )}
                  {wrongPasswordPrompt && view === 'login' && (
                    <button
                      type="button"
                      onClick={() => switchView('forgot')}
                      className="ml-6 text-xs font-semibold underline text-red-900 hover:text-red-700"
                    >
                      Forgot password? Reset it here
                    </button>
                  )}
                </div>
              )}

              {GOOGLE_SIGN_IN_ENABLED && standalonePromptUrl && (
                <div className="mb-4 p-3.5 vv-surface-butter border border-amber-400/80 rounded-xl space-y-2.5 text-xs text-[#3B2313]">
                  <div className="font-semibold text-[#9A3412]">
                    {standalonePopupBlocked
                      ? 'Embedded preview blocked automatic tab opening'
                      : 'Complete Google Sign-In in the standalone tab'}
                  </div>
                  <p className="text-[11px] leading-relaxed text-[#4A321F]">
                    {standalonePopupBlocked
                      ? 'Google blocks sign-in inside embedded frames and this preview restricted window.open. Open VyapaarVoice directly using the button or link below to start Google Sign-In in a full browser tab.'
                      : 'If the standalone browser tab did not appear, use the direct link below to launch Google Sign-In.'}
                  </p>
                  <div className="flex flex-wrap items-center gap-2">
                    <a
                      href={standalonePromptUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1.5 px-3.5 py-2 min-h-[38px] text-xs font-semibold text-white vv-amber-glow rounded-xl hover:brightness-105"
                    >
                      <ExternalLink className="w-3.5 h-3.5" />
                      <span>Open Standalone Tab &amp; Sign In</span>
                    </a>
                    <button
                      type="button"
                      onClick={async () => {
                        try {
                          await navigator.clipboard.writeText(standalonePromptUrl);
                          setCopiedStandaloneLink(true);
                          window.setTimeout(() => setCopiedStandaloneLink(false), 2200);
                        } catch {
                          setErrorMsg(`Copy this URL into Chrome: ${standalonePromptUrl}`);
                        }
                      }}
                      className="inline-flex items-center gap-1.5 px-3 py-2 min-h-[38px] text-xs font-semibold bg-[#FFFDF5] border border-amber-300/80 text-[#3B2313] rounded-xl hover:bg-amber-50"
                    >
                      {copiedStandaloneLink ? <Check className="w-3.5 h-3.5 text-emerald-700" /> : <Copy className="w-3.5 h-3.5" />}
                      <span>{copiedStandaloneLink ? 'Link Copied' : 'Copy Link'}</span>
                    </button>
                  </div>
                </div>
              )}

              {infoMsg && (
                <div className="mb-4 p-3 vv-surface-butter rounded-xl flex items-start gap-2 text-xs text-[#3B2313]">
                  <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5 text-orange-600" />
                  <span>{infoMsg}</span>
                </div>
              )}

              {view === 'login' && (
                <form key="login-form" onSubmit={handleEmailLogin} className="space-y-3.5">
                  <div>
                    <label className="block text-xs font-medium text-[#4A321F] mb-1">{t.auth.emailLabel}</label>
                    <input
                      type="email"
                      required
                      autoComplete="email"
                      value={email}
                      onChange={(e) => {
                        setEmail(e.target.value);
                        if (errorMsg) setErrorMsg(null);
                        if (wrongPasswordPrompt) setWrongPasswordPrompt(false);
                      }}
                      placeholder="owner@shop.in"
                      className="w-full px-3.5 py-2 text-sm bg-[#FFFDF5] border border-amber-300/80 rounded-xl focus:outline-none focus:border-orange-500"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-[#4A321F] mb-1">{t.auth.passwordLabel}</label>
                    <div className="relative">
                      <input
                        type={showPassword ? 'text' : 'password'}
                        required
                        autoComplete="current-password"
                        value={password}
                        onChange={(e) => {
                          setPassword(e.target.value);
                          if (errorMsg) setErrorMsg(null);
                          if (wrongPasswordPrompt) setWrongPasswordPrompt(false);
                        }}
                        placeholder="••••••••"
                        className="w-full pl-3.5 pr-10 py-2 text-sm bg-[#FFFDF5] border border-amber-300/80 rounded-xl focus:outline-none focus:border-orange-500"
                      />
                      <button
                        type="button"
                        aria-label={showPassword ? 'Hide password' : 'Show password'}
                        onClick={() => setShowPassword((prev) => !prev)}
                        className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[#6E4E37] hover:text-[#291D14] p-1"
                      >
                        {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                      </button>
                    </div>
                  </div>
                  <div className="flex items-center justify-between text-xs pt-1">
                    <button
                      type="button"
                      onClick={() => switchView('forgot')}
                      className="text-[#C2410C] hover:text-[#9A3412] font-medium"
                    >
                      Forgot password?
                    </button>
                    <button
                      type="button"
                      onClick={() => switchView('register')}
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
                <form key="register-form" onSubmit={handleRegister} className="space-y-3">
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className="block text-xs font-medium text-[#4A321F] mb-1">Full Name</label>
                      <input
                        type="text"
                        required
                        autoComplete="name"
                        value={ownerName}
                        onChange={(e) => setOwnerName(e.target.value)}
                        placeholder="Rajesh Sharma"
                        className="w-full px-3 py-2 text-sm bg-[#FFFDF5] border border-amber-300/80 rounded-xl focus:outline-none focus:border-orange-500"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-[#4A321F] mb-1">{t.auth.emailLabel}</label>
                      <input
                        type="email"
                        required
                        autoComplete="email"
                        value={email}
                        onChange={(e) => {
                          setEmail(e.target.value);
                          if (duplicateAccountDetected) {
                            setDuplicateAccountDetected(false);
                            setErrorMsg(null);
                          }
                        }}
                        placeholder="owner@shop.in"
                        className="w-full px-3 py-2 text-sm bg-[#FFFDF5] border border-amber-300/80 rounded-xl focus:outline-none focus:border-orange-500"
                      />
                    </div>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className="block text-xs font-medium text-[#4A321F] mb-1">{t.auth.passwordLabel}</label>
                      <div className="relative">
                        <input
                          type={showPassword ? 'text' : 'password'}
                          required
                          minLength={6}
                          autoComplete="new-password"
                          value={password}
                          onChange={(e) => setPassword(e.target.value)}
                          placeholder="Min 6 characters"
                          className="w-full pl-3 pr-9 py-2 text-sm bg-[#FFFDF5] border border-amber-300/80 rounded-xl focus:outline-none focus:border-orange-500"
                        />
                        <button
                          type="button"
                          aria-label={showPassword ? 'Hide password' : 'Show password'}
                          onClick={() => setShowPassword((prev) => !prev)}
                          className="absolute right-2 top-1/2 -translate-y-1/2 text-[#6E4E37] hover:text-[#291D14] p-1"
                        >
                          {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                        </button>
                      </div>
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-[#4A321F] mb-1">Confirm Password</label>
                      <div className="relative">
                        <input
                          type={showConfirmPassword ? 'text' : 'password'}
                          required
                          minLength={6}
                          autoComplete="new-password"
                          value={confirmPassword}
                          onChange={(e) => setConfirmPassword(e.target.value)}
                          placeholder="Repeat password"
                          className="w-full pl-3 pr-9 py-2 text-sm bg-[#FFFDF5] border border-amber-300/80 rounded-xl focus:outline-none focus:border-orange-500"
                        />
                        <button
                          type="button"
                          aria-label={showConfirmPassword ? 'Hide confirm password' : 'Show confirm password'}
                          onClick={() => setShowConfirmPassword((prev) => !prev)}
                          className="absolute right-2 top-1/2 -translate-y-1/2 text-[#6E4E37] hover:text-[#291D14] p-1"
                        >
                          {showConfirmPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                        </button>
                      </div>
                    </div>
                  </div>

                  <div className="pt-1 border-t border-amber-300/50 space-y-2.5">
                    <div className="text-[11px] font-medium text-[#6E4E37]">
                      Shop Details (optional now — can also be completed right after sign-in)
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <div>
                        <label className="block text-xs font-medium text-[#4A321F] mb-1">Business Name</label>
                        <input
                          type="text"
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
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <div>
                        <label className="block text-xs font-medium text-[#4A321F] mb-1">Business Location</label>
                        <input
                          type="text"
                          value={businessLocation}
                          onChange={(e) => setBusinessLocation(e.target.value)}
                          placeholder="Pune, Maharashtra"
                          className="w-full px-3 py-2 text-sm bg-[#FFFDF5] border border-amber-300/80 rounded-xl focus:outline-none focus:border-orange-500"
                        />
                      </div>
                      <div>
                        <label className="block text-xs font-medium text-[#4A321F] mb-1">Mobile Number</label>
                        <input
                          type="tel"
                          value={mobileNumber}
                          onChange={(e) => setMobileNumber(e.target.value)}
                          placeholder="98XXXXXXXX"
                          className="w-full px-3 py-2 text-sm bg-[#FFFDF5] border border-amber-300/80 rounded-xl focus:outline-none focus:border-orange-500"
                        />
                      </div>
                    </div>
                  </div>

                  <button
                    type="submit"
                    disabled={busy}
                    className="w-full py-2.5 text-sm font-semibold vv-amber-glow text-white rounded-xl hover:brightness-105 disabled:opacity-60 inline-flex items-center justify-center gap-2"
                  >
                    {busy && <Loader2 className="w-4 h-4 animate-spin" />}
                    <span>{t.auth.createAccountBtn}</span>
                  </button>
                  <div className="text-center text-xs pt-1">
                    <button
                      type="button"
                      onClick={() => switchView('login')}
                      className="text-[#5C4328] hover:text-[#291D14] font-medium"
                    >
                      Already have an account? Sign in
                    </button>
                  </div>
                </form>
              )}

              {view === 'forgot' && (
                <form key="forgot-form" onSubmit={handleForgotPassword} className="space-y-3.5">
                  <div>
                    <label className="block text-xs font-medium text-[#4A321F] mb-1">{t.auth.emailLabel}</label>
                    <input
                      type="email"
                      required
                      autoComplete="email"
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                      placeholder="owner@shop.in"
                      className="w-full px-3.5 py-2 text-sm bg-[#FFFDF5] border border-amber-300/80 rounded-xl focus:outline-none focus:border-orange-500"
                    />
                  </div>
                  <button
                    type="submit"
                    disabled={busy}
                    className="w-full py-2.5 text-sm font-semibold vv-amber-glow text-white rounded-xl hover:brightness-105 disabled:opacity-60 inline-flex items-center justify-center gap-2"
                  >
                    {busy && <Loader2 className="w-4 h-4 animate-spin" />}
                    <span>{t.auth.resetPasswordBtn}</span>
                  </button>
                  <div className="text-center text-xs pt-1">
                    <button
                      type="button"
                      onClick={() => switchView('login')}
                      className="text-[#5C4328] hover:text-[#291D14] font-medium"
                    >
                      Back to sign in
                    </button>
                  </div>
                </form>
              )}

              {view === 'recovery' && (
                <form key="recovery-form" onSubmit={handleUpdateRecoveredPassword} className="space-y-3.5">
                  <p className="text-xs text-[#5C4328]">
                    Choose a new password for your VyapaarVoice account.
                  </p>
                  <div>
                    <label className="block text-xs font-medium text-[#4A321F] mb-1">New Password</label>
                    <div className="relative">
                      <input
                        type={showPassword ? 'text' : 'password'}
                        required
                        minLength={6}
                        autoComplete="new-password"
                        value={password}
                        onChange={(e) => setPassword(e.target.value)}
                        placeholder="Min 6 characters"
                        className="w-full pl-3.5 pr-10 py-2 text-sm bg-[#FFFDF5] border border-amber-300/80 rounded-xl focus:outline-none focus:border-orange-500"
                      />
                      <button
                        type="button"
                        aria-label={showPassword ? 'Hide password' : 'Show password'}
                        onClick={() => setShowPassword((prev) => !prev)}
                        className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[#6E4E37] hover:text-[#291D14] p-1"
                      >
                        {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                      </button>
                    </div>
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-[#4A321F] mb-1">Confirm New Password</label>
                    <div className="relative">
                      <input
                        type={showConfirmPassword ? 'text' : 'password'}
                        required
                        minLength={6}
                        autoComplete="new-password"
                        value={confirmPassword}
                        onChange={(e) => setConfirmPassword(e.target.value)}
                        placeholder="Repeat new password"
                        className="w-full pl-3.5 pr-10 py-2 text-sm bg-[#FFFDF5] border border-amber-300/80 rounded-xl focus:outline-none focus:border-orange-500"
                      />
                      <button
                        type="button"
                        aria-label={showConfirmPassword ? 'Hide confirm password' : 'Show confirm password'}
                        onClick={() => setShowConfirmPassword((prev) => !prev)}
                        className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[#6E4E37] hover:text-[#291D14] p-1"
                      >
                        {showConfirmPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                      </button>
                    </div>
                  </div>
                  <button
                    type="submit"
                    disabled={busy}
                    className="w-full py-2.5 text-sm font-semibold vv-amber-glow text-white rounded-xl hover:brightness-105 disabled:opacity-60 inline-flex items-center justify-center gap-2"
                  >
                    {busy && <Loader2 className="w-4 h-4 animate-spin" />}
                    <span>Update Password</span>
                  </button>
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
