import React, { useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowLeft,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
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
  GOOGLE_SIGN_IN_ENABLED,
  getOAuthCallbackUrl,
  getPasswordResetRedirectUrl,
  getStandaloneGoogleLaunchUrl,
  isEmbeddedFrame,
  mapAuthError,
} from '../lib/authHelpers.ts';
import { resolveApiRequestUrl } from '../lib/api.ts';
import { getSupabaseBrowserClient, getSupabaseRuntimeConfigState, isSupabaseClientConfigured } from '../lib/supabase.ts';
import { VyapaarLogo } from './VyapaarLogo.tsx';

export type AuthView = 'login' | 'register' | 'forgot' | 'recovery';

interface AuthScreenProps {
  language: LanguageCode;
  onLanguageChange: (lang: LanguageCode) => void;
  diagnostics: SystemDiagnostics | null;
  diagnosticsStatus?: 'checking' | 'connected' | 'error';
  diagnosticsError?: string | null;
  onRetryDiagnostics?: () => void;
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
  diagnosticsStatus,
  diagnosticsError,
  onRetryDiagnostics,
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

  // Registration identity & optional shop fields
  const [ownerName, setOwnerName] = useState('');
  const [showOptionalShopDetails, setShowOptionalShopDetails] = useState(false);
  const [mobileNumber, setMobileNumber] = useState('');
  const [businessName, setBusinessName] = useState('');
  const [businessType, setBusinessType] = useState('Kirana & General Store');
  const [businessLocation, setBusinessLocation] = useState('');

  const [busy, setBusy] = useState(false);
  const submittingRef = useRef(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [errorAction, setErrorAction] = useState<'forgot' | 'register' | null>(null);
  const [infoMsg, setInfoMsg] = useState<string | null>(null);
  const [standalonePromptUrl, setStandalonePromptUrl] = useState<string | null>(null);
  const [standalonePopupBlocked, setStandalonePopupBlocked] = useState(false);
  const [copiedStandaloneLink, setCopiedStandaloneLink] = useState(false);

  const t = TRANSLATIONS[language];
  const supabaseReady = isSupabaseClientConfigured();
  const runtimeCfgState = getSupabaseRuntimeConfigState();

  const browserVoiceCaps = (() => {
    const isSecure = typeof window === 'undefined' ? true : Boolean(window.isSecureContext);
    const hasMicMedia =
      typeof navigator !== 'undefined' && Boolean(navigator.mediaDevices?.getUserMedia);
    const hasSpeechRecognition =
      typeof window !== 'undefined' &&
      Boolean(
        (window as unknown as { SpeechRecognition?: unknown; webkitSpeechRecognition?: unknown })
          .SpeechRecognition ||
          (window as unknown as { SpeechRecognition?: unknown; webkitSpeechRecognition?: unknown })
            .webkitSpeechRecognition
      );
    return { isSecure, hasMicMedia, hasSpeechRecognition };
  })();

  const isCheckingBackend = diagnosticsStatus === 'checking' && !diagnostics;
  const backendError = diagnosticsStatus === 'error' && !diagnostics;

  const authStatusInfo = (() => {
    if (isCheckingBackend && !supabaseReady) {
      return { label: 'Checking...', healthy: false };
    }
    if (supabaseReady) {
      if (diagnostics?.supabaseAuthReachable === false) {
        return { label: 'Service Unavailable', healthy: false };
      }
      if (diagnostics?.supabaseAuthReachable === true) {
        return { label: 'Connected', healthy: true };
      }
      if (backendError) {
        return { label: 'Connected (Backend Unreachable)', healthy: false };
      }
      return { label: 'Connected', healthy: true };
    }
    if (backendError || runtimeCfgState.status === 'error') {
      return { label: 'Service Unavailable', healthy: false };
    }
    return { label: 'Configuration Missing', healthy: false };
  })();

  const dbStatusInfo = (() => {
    if (isCheckingBackend) {
      return { label: 'Checking...', healthy: false };
    }
    if (!diagnostics) {
      return { label: 'Service Unavailable', healthy: false };
    }
    if (diagnostics.databaseReady || diagnostics.supabaseSchemaReady) {
      return { label: 'Connected', healthy: true };
    }
    if (diagnostics.activeDatabaseBackend === 'mongodb') {
      return diagnostics.mongodb?.configured
        ? { label: 'Service Unavailable', healthy: false }
        : { label: 'Configuration Missing', healthy: false };
    }
    if (!diagnostics.supabaseAdminConfigured || (diagnostics.missingTables && diagnostics.missingTables.length > 0)) {
      return { label: 'Configuration Missing', healthy: false };
    }
    return { label: 'Service Unavailable', healthy: false };
  })();

  const aiVoiceStatusInfo = (() => {
    if (isCheckingBackend) {
      return { label: 'Checking...', healthy: false };
    }
    if (!diagnostics) {
      return { label: 'Service Unavailable', healthy: false };
    }
    if (!diagnostics.geminiConfigured) {
      return {
        label: browserVoiceCaps.hasSpeechRecognition && browserVoiceCaps.isSecure
          ? 'Browser Voice Only · AI Configuration Missing'
          : 'Configuration Missing',
        healthy: false,
      };
    }
    if (!browserVoiceCaps.isSecure) {
      return { label: 'Connected · HTTPS Required for Mic', healthy: true };
    }
    if (browserVoiceCaps.hasMicMedia || browserVoiceCaps.hasSpeechRecognition) {
      return { label: 'Connected · Mic & AI Ready', healthy: true };
    }
    return { label: 'Connected · Text & Audio Upload', healthy: true };
  })();

  useEffect(() => {
    setView(initialView);
  }, [initialView]);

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
    setView(next);
    setErrorMsg(null);
    setErrorAction(null);
    setInfoMsg(null);
    setStandalonePromptUrl(null);
    setStandalonePopupBlocked(false);
    onClearExternalBanner?.();
    onClearExternalInfo?.();
    onViewChange?.(next);
  };

  // Preserved behind GOOGLE_SIGN_IN_ENABLED for future re-enable
  const handleGoogleSignIn = async () => {
    if (!GOOGLE_SIGN_IN_ENABLED || busy || submittingRef.current) return;
    setErrorMsg(null);
    setInfoMsg(null);
    setStandalonePromptUrl(null);
    setStandalonePopupBlocked(false);
    onClearExternalBanner?.();
    onClearExternalInfo?.();

    const supabase = getSupabaseBrowserClient();
    if (!supabase) {
      setErrorMsg('Google Sign-In requires Supabase Authentication configuration.');
      return;
    }

    const framed = isEmbeddedFrame();
    if (framed) {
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
            // Best effort
          }
        }
      } catch {
        opened = null;
      }

      if (opened && !opened.closed) {
        setStandalonePopupBlocked(false);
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
    setErrorAction(null);
    setInfoMsg(null);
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
        throw new Error('Authentication succeeded, but session could not be initialized. Please try again.');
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
      setErrorMsg(mapAuthError(err, 'login'));
      setErrorAction(null);
    } finally {
      submittingRef.current = false;
      setBusy(false);
    }
  };

  const handleRegister = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy || submittingRef.current) return;
    setErrorMsg(null);
    setErrorAction(null);
    setInfoMsg(null);
    onClearExternalBanner?.();
    onClearExternalInfo?.();

    const cleanEmail = email.trim().toLowerCase();
    const cleanOwner = ownerName.trim();
    const cleanMobile = mobileNumber.trim();
    const cleanBiz = businessName.trim();
    const cleanLocation = businessLocation.trim();

    if (cleanOwner.length < 2) {
      setErrorMsg('Please enter your full name (at least 2 characters).');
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
      setErrorMsg('Please enter a valid 10-digit mobile number or leave it blank for now.');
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
      const regRes = await fetch(resolveApiRequestUrl('/api/auth/register'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ownerName: cleanOwner,
          email: cleanEmail,
          password,
          mobileNumber: cleanMobile || undefined,
          businessName: cleanBiz || undefined,
          businessType,
          businessLocation: cleanLocation || undefined,
          preferredLanguage: language,
        }),
      });

      const regJson = (await regRes.json().catch(() => ({}))) as {
        success?: boolean;
        error?: string;
        code?: string;
      };

      if (regRes.status === 409) {
        setConfirmPassword('');
        setPassword('');
        setView('login');
        onViewChange?.('login');
        setErrorAction(regJson.code === 'USER_EXISTS_OAUTH_ONLY' ? 'forgot' : null);
        setErrorMsg(
          regJson.error ||
            'An account with this email already exists. Please sign in with its existing password, or use "Forgot password?" to reset it.'
        );
        return;
      }

      if (!regRes.ok) {
        // Fallback to native signUp ONLY when admin route reports unconfigured AND Supabase auto-confirm is already enabled
        if (regJson.code === 'AUTH_ADMIN_NOT_CONFIGURED' && diagnostics?.emailConfirmationRequired === false) {
          const { data: signUpData, error: signUpError } = await supabase.auth.signUp({
            email: cleanEmail,
            password,
            options: {
              data: {
                full_name: cleanOwner,
                mobile_number: cleanMobile,
                business_name: cleanBiz,
                business_type: businessType,
                business_location: cleanLocation,
                preferred_language: language,
              },
            },
          });
          if (signUpError) throw signUpError;
          if (signUpData.user && Array.isArray(signUpData.user.identities) && signUpData.user.identities.length === 0) {
            setView('login');
            onViewChange?.('login');
            setErrorMsg('An account with this email already exists. Please sign in or reset your password.');
            return;
          }
          if (signUpData.user && signUpData.session) {
            onAuthenticated(
              {
                id: signUpData.user.id,
                email: signUpData.user.email || cleanEmail,
                fullName: cleanOwner,
                mobileNumber: cleanMobile,
                preferredLanguage: language,
                businessName: cleanBiz || 'My Business',
                businessType,
                businessLocation: cleanLocation,
                mode: 'supabase',
                authProvider: 'supabase',
              },
              signUpData.session.access_token
            );
            return;
          }
        } else {
          throw new Error(regJson.error || 'Unable to create your account right now.');
        }
      }

      // Account created without email verification — immediately sign in to establish session
      const { data: signInData, error: signInError } = await supabase.auth.signInWithPassword({
        email: cleanEmail,
        password,
      });
      if (signInError) throw signInError;
      if (!signInData.user || !signInData.session) {
        throw new Error('Account created, but session could not be initialized. Please sign in below.');
      }

      const meta = signInData.user.user_metadata || {};
      onAuthenticated(
        {
          id: signInData.user.id,
          email: signInData.user.email || cleanEmail,
          fullName: String(meta.full_name || cleanOwner),
          mobileNumber: String(meta.mobile_number || cleanMobile || ''),
          preferredLanguage: (meta.preferred_language as LanguageCode) || language,
          businessName: String(meta.business_name || cleanBiz || 'My Business'),
          businessType: String(meta.business_type || businessType),
          businessLocation: String(meta.business_location || cleanLocation || ''),
          mode: 'supabase',
          authProvider: 'supabase',
        },
        signInData.session.access_token
      );
    } catch (err) {
      setErrorMsg(mapAuthError(err, 'register'));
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
                Every business account starts with a clean, private ledger protected by row-level isolation. Sign in or
                create your account with email and password in seconds.
              </p>

              <div className="grid grid-cols-2 gap-3 pt-2 text-xs">
                <div className="bg-[#FFF9EB]/85 border border-amber-300/70 rounded-2xl p-3.5 shadow-xs">
                  <div className="font-semibold text-[#9A3412]">Clean Empty Start</div>
                  <div className="text-[#5C4328] mt-1">Zero fake numbers mixed into real business accounts</div>
                </div>
                <div className="bg-[#FFF9EB]/85 border border-amber-300/70 rounded-2xl p-3.5 shadow-xs">
                  <div className="font-semibold text-[#9A3412]">27 Connected Modules</div>
                  <div className="text-[#5C4328] mt-1">Billing, Udhaar, Audit, AI Co-Pilot &amp; Storefront</div>
                </div>
              </div>
            </div>

            {/* Live Environment Readiness */}
            <div className="mt-6 pt-5 border-t border-amber-400/40 space-y-2.5 text-xs">
              <div className="font-semibold text-[#7C2D12] flex items-center justify-between gap-2">
                <span className="flex items-center gap-2">
                  <ShieldCheck className="w-4 h-4 text-orange-600" />
                  <span>Platform Connection Status</span>
                </span>
                {onRetryDiagnostics && (backendError || !dbStatusInfo.healthy || !authStatusInfo.healthy) && (
                  <button
                    type="button"
                    onClick={onRetryDiagnostics}
                    className="text-[11px] font-semibold text-[#9A3412] underline hover:text-[#291D14]"
                  >
                    Retry check
                  </button>
                )}
              </div>
              <div className="space-y-1.5 text-[#432818]">
                <div className="flex items-center justify-between gap-2">
                  <span>Account Authentication</span>
                  <span className={authStatusInfo.healthy ? 'text-emerald-800 font-semibold' : 'text-orange-700 font-semibold'}>
                    {authStatusInfo.label}
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span>Cloud Business Database</span>
                  <span className={dbStatusInfo.healthy ? 'text-emerald-800 font-semibold' : 'text-orange-700 font-semibold'}>
                    {dbStatusInfo.label}
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span>Voice &amp; AI Co-Pilot</span>
                  <span className={aiVoiceStatusInfo.healthy ? 'text-emerald-800 font-semibold' : 'text-orange-700 font-semibold'}>
                    {aiVoiceStatusInfo.label}
                  </span>
                </div>
              </div>
              {backendError && diagnosticsError && (
                <div className="text-[11px] text-[#7C2D12] bg-[#FFFDF5]/80 border border-amber-300/70 rounded-xl px-3 py-2">
                  Backend service check unavailable: {diagnosticsError}
                </div>
              )}
            </div>
          </div>

          {/* Right: Email & Password Auth Card */}
          <div className="lg:col-span-6 vv-surface-3d rounded-3xl p-6 sm:p-8 flex flex-col justify-between">
            <div>
              <div className="flex items-center justify-between gap-4 mb-4">
                <h2 className="text-xl font-bold text-[#291D14]">
                  {view === 'login'
                    ? t.auth.signInTitle
                    : view === 'register'
                      ? t.auth.registerTitle
                      : view === 'recovery'
                        ? 'Set New Password'
                        : t.auth.forgotTitle}
                </h2>
              </div>

              {/* Clean Email & Password Switcher Tabs */}
              {(view === 'login' || view === 'register') && (
                <div
                  role="tablist"
                  aria-label="Authentication mode"
                  className="grid grid-cols-2 gap-1.5 p-1 bg-amber-100/75 border border-amber-300/70 rounded-2xl mb-5"
                >
                  <button
                    type="button"
                    role="tab"
                    aria-selected={view === 'login'}
                    onClick={() => switchView('login')}
                    className={`py-2 px-3 rounded-xl text-xs font-semibold transition-all ${
                      view === 'login'
                        ? 'bg-[#FFFDF5] text-[#291D14] shadow-xs'
                        : 'text-[#6E4E37] hover:text-[#291D14]'
                    }`}
                  >Sign In</button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={view === 'register'}
                    onClick={() => switchView('register')}
                    className={`py-2 px-3 rounded-xl text-xs font-semibold transition-all ${
                      view === 'register'
                        ? 'bg-[#FFFDF5] text-[#291D14] shadow-xs'
                        : 'text-[#6E4E37] hover:text-[#291D14]'
                    }`}
                  >Create Account</button>
                </div>
              )}

              {/* Google OAuth preserved behind feature flag GOOGLE_SIGN_IN_ENABLED */}
              {GOOGLE_SIGN_IN_ENABLED && (view === 'login' || view === 'register') && (
                <div className="mb-5">
                  <button
                    type="button"
                    onClick={handleGoogleSignIn}
                    disabled={busy}
                    className="w-full min-h-[44px] flex items-center justify-center gap-3 px-4 py-2.5 bg-[#FFFDF5] border border-amber-300/80 rounded-xl text-sm font-medium text-[#291D14]"
                  >
                    <span>{t.auth.continueWithGoogle}</span>
                  </button>
                </div>
              )}

              {errorMsg && (
                <div className="mb-4 p-3 bg-red-50 border border-red-300 rounded-xl space-y-2 text-xs text-red-800">
                  <div className="flex items-start gap-2">
                    <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                    <span>{errorMsg}</span>
                  </div>
                  {errorAction === 'forgot' && (
                    <button
                      type="button"
                      onClick={() => switchView('forgot')}
                      className="inline-flex items-center gap-1 font-semibold text-red-900 underline hover:no-underline"
                    >
                      Set password via Forgot password?
                    </button>
                  )}
                </div>
              )}

              {GOOGLE_SIGN_IN_ENABLED && standalonePromptUrl && (
                <div className="mb-4 p-3.5 vv-surface-butter border border-amber-400/80 rounded-xl space-y-2.5 text-xs text-[#3B2313]">
                  <div className="font-semibold text-[#9A3412]">
                    {standalonePopupBlocked ? 'Open standalone tab' : 'Continue in standalone tab'}
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <a
                      href={standalonePromptUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1.5 px-3.5 py-2 min-h-[38px] text-xs font-semibold text-white vv-amber-glow rounded-xl"
                    >
                      <ExternalLink className="w-3.5 h-3.5" />
                      <span>Open Standalone Tab</span>
                    </a>
                    <button
                      type="button"
                      onClick={async () => {
                        await navigator.clipboard.writeText(standalonePromptUrl).catch(() => {});
                        setCopiedStandaloneLink(true);
                        window.setTimeout(() => setCopiedStandaloneLink(false), 2200);
                      }}
                      className="inline-flex items-center gap-1.5 px-3 py-2 min-h-[38px] text-xs font-semibold bg-[#FFFDF5] border border-amber-300/80 text-[#3B2313] rounded-xl"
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
                <form onSubmit={handleEmailLogin} className="space-y-3.5">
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
                  <div>
                    <label className="block text-xs font-medium text-[#4A321F] mb-1">{t.auth.passwordLabel}</label>
                    <div className="relative">
                      <input
                        type={showPassword ? 'text' : 'password'}
                        required
                        autoComplete="current-password"
                        value={password}
                        onChange={(e) => setPassword(e.target.value)}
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
                      Create account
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
                  <div>
                    <label className="block text-xs font-medium text-[#4A321F] mb-1">Full Name</label>
                    <input
                      type="text"
                      required
                      autoComplete="name"
                      value={ownerName}
                      onChange={(e) => setOwnerName(e.target.value)}
                      placeholder="Rajesh Sharma"
                      className="w-full px-3.5 py-2 text-sm bg-[#FFFDF5] border border-amber-300/80 rounded-xl focus:outline-none focus:border-orange-500"
                    />
                  </div>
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

                  {/* Collapsible optional business profile section */}
                  <div className="border border-amber-300/70 rounded-2xl bg-[#FFFDF5]/80 overflow-hidden">
                    <button
                      type="button"
                      aria-expanded={showOptionalShopDetails}
                      onClick={() => setShowOptionalShopDetails((prev) => !prev)}
                      className="w-full px-3.5 py-2.5 flex items-center justify-between text-xs font-semibold text-[#7C2D12] hover:bg-amber-50/70 transition-colors"
                    >
                      <span>Shop Details (optional now — can be completed after sign in)</span>
                      {showOptionalShopDetails ? (
                        <ChevronUp className="w-4 h-4 shrink-0" />
                      ) : (
                        <ChevronDown className="w-4 h-4 shrink-0" />
                      )}
                    </button>

                    {showOptionalShopDetails && (
                      <div className="px-3.5 pb-3.5 pt-1 space-y-2.5 border-t border-amber-200/60">
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                          <div>
                            <label className="block text-[11px] font-medium text-[#4A321F] mb-1">Business Name</label>
                            <input
                              type="text"
                              value={businessName}
                              onChange={(e) => setBusinessName(e.target.value)}
                              placeholder="Sharma Kirana Store"
                              className="w-full px-3 py-1.5 text-xs bg-[#FFFDF5] border border-amber-300/80 rounded-xl focus:outline-none focus:border-orange-500"
                            />
                          </div>
                          <div>
                            <label className="block text-[11px] font-medium text-[#4A321F] mb-1">Mobile Number</label>
                            <input
                              type="tel"
                              value={mobileNumber}
                              onChange={(e) => setMobileNumber(e.target.value)}
                              placeholder="98XXXXXXXX"
                              className="w-full px-3 py-1.5 text-xs bg-[#FFFDF5] border border-amber-300/80 rounded-xl focus:outline-none focus:border-orange-500"
                            />
                          </div>
                        </div>
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                          <div>
                            <label className="block text-[11px] font-medium text-[#4A321F] mb-1">Business Type</label>
                            <select
                              value={businessType}
                              onChange={(e) => setBusinessType(e.target.value)}
                              className="w-full px-3 py-1.5 text-xs bg-[#FFFDF5] border border-amber-300/80 rounded-xl focus:outline-none focus:border-orange-500"
                            >
                              <option>Kirana &amp; General Store</option>
                              <option>Grocery &amp; Vegetables</option>
                              <option>Street Vendor / Stall</option>
                              <option>Pharmacy / Medical</option>
                              <option>Hardware &amp; Electronics</option>
                              <option>Clothing &amp; Retail</option>
                            </select>
                          </div>
                          <div>
                            <label className="block text-[11px] font-medium text-[#4A321F] mb-1">Business Location</label>
                            <input
                              type="text"
                              value={businessLocation}
                              onChange={(e) => setBusinessLocation(e.target.value)}
                              placeholder="Pune, Maharashtra"
                              className="w-full px-3 py-1.5 text-xs bg-[#FFFDF5] border border-amber-300/80 rounded-xl focus:outline-none focus:border-orange-500"
                            />
                          </div>
                        </div>
                      </div>
                    )}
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
                <form onSubmit={handleForgotPassword} className="space-y-3.5">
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
                <form onSubmit={handleUpdateRecoveredPassword} className="space-y-3.5">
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
                Want to explore all 27 modules with sample data first?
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
