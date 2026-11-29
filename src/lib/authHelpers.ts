let runtimeAppUrl = '';

// Temporarily disabled per product configuration while preserving Google OAuth helpers & Supabase settings.
export const GOOGLE_SIGN_IN_ENABLED = false;

const INTENDED_DEST_STORAGE_KEY = 'vv_post_login_dest';

export interface IntendedDestination {
  module?: string;
  reminderId?: string;
}

export function saveIntendedDestination(dest: IntendedDestination): void {
  if (typeof window === 'undefined') return;
  try {
    if (!dest.module && !dest.reminderId) return;
    window.sessionStorage.setItem(INTENDED_DEST_STORAGE_KEY, JSON.stringify(dest));
  } catch {
    // Ignore storage restriction
  }
}

export function consumeIntendedDestination(): IntendedDestination | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.sessionStorage.getItem(INTENDED_DEST_STORAGE_KEY);
    if (!raw) return null;
    window.sessionStorage.removeItem(INTENDED_DEST_STORAGE_KEY);
    const parsed = JSON.parse(raw) as IntendedDestination;
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

export function clearIntendedDestination(): void {
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.removeItem(INTENDED_DEST_STORAGE_KEY);
  } catch {
    // Ignore storage restriction
  }
}

export function sanitizeOriginUrl(raw?: string | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim().replace(/^['"]|['"]$/g, '');
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (/(^|\.)aistudio\.google\.com$/i.test(parsed.hostname)) return null;
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return null;
  }
}

export function setRuntimeAppUrl(url?: string | null): void {
  const clean = sanitizeOriginUrl(url);
  if (clean) {
    runtimeAppUrl = clean;
  }
}

export function isEmbeddedFrame(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.self !== window.top;
  } catch {
    return true;
  }
}

export function getAppBasePath(): string {
  const metaEnv = (import.meta as unknown as { env?: { BASE_URL?: string } }).env;
  const raw = (metaEnv?.BASE_URL || '/').trim();
  const withLead = raw.startsWith('/') ? raw : `/${raw}`;
  return withLead.endsWith('/') ? withLead : `${withLead}/`;
}

export function getCanonicalAppOrigin(windowOriginOverride?: string): string | undefined {
  const metaEnv = (
    import.meta as unknown as {
      env?: { VITE_PUBLIC_APP_URL?: string; VITE_APP_URL?: string };
    }
  ).env;

  const explicitPublic = sanitizeOriginUrl(metaEnv?.VITE_PUBLIC_APP_URL);
  if (explicitPublic) return explicitPublic;

  const configured = sanitizeOriginUrl(metaEnv?.VITE_APP_URL) || sanitizeOriginUrl(runtimeAppUrl);
  const rawBrowserOrigin =
    windowOriginOverride !== undefined
      ? windowOriginOverride
      : typeof window !== 'undefined'
        ? window.location.origin
        : '';
  const browserOrigin = sanitizeOriginUrl(rawBrowserOrigin);

  // If browser is running on a deployed/shared host (e.g. ais-pre-... or custom domain)
  // while server APP_URL is unset, localhost, or a temporary ais-dev-... preview URL,
  // prefer the live browser origin so shared/prod users return to their exact host.
  if (browserOrigin) {
    const browserIsLocal = /^https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?$/i.test(browserOrigin);
    const browserIsDevPreview = /\/\/ais-dev-[^/]+\.run\.app$/i.test(browserOrigin);
    const configuredIsDevPreview = Boolean(configured && /\/\/ais-dev-[^/]+\.run\.app$/i.test(configured));
    const configuredIsLocal = Boolean(
      configured && /^https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?$/i.test(configured)
    );

    if (!configured || configuredIsLocal || (configuredIsDevPreview && !browserIsDevPreview && !browserIsLocal)) {
      return browserOrigin;
    }
  }

  return configured || browserOrigin || undefined;
}

export function getAppPathPrefix(): string {
  const base = getAppBasePath();
  return base === '/' ? '' : base.slice(0, -1);
}

export function getActiveBrowserOrigin(windowOriginOverride?: string): string | undefined {
  const rawBrowserOrigin =
    windowOriginOverride !== undefined
      ? windowOriginOverride
      : typeof window !== 'undefined'
        ? window.location.origin
        : '';
  return sanitizeOriginUrl(rawBrowserOrigin) || undefined;
}

export function getOAuthCallbackUrl(extraQuery = ''): string | undefined {
  // PKCE stores the code_verifier in browser localStorage bound to the active origin.
  // Always return to the exact active top-level browser origin so /auth/callback can read it.
  const origin = getActiveBrowserOrigin() || getCanonicalAppOrigin();
  if (!origin) return undefined;
  return `${origin}${getAppPathPrefix()}/auth/callback${extraQuery}`;
}

export function getPasswordResetRedirectUrl(): string | undefined {
  const origin = getCanonicalAppOrigin();
  if (!origin) return undefined;
  return `${origin}${getAppPathPrefix()}/reset-password`;
}

export function getStandaloneGoogleLaunchUrl(view: 'login' | 'register' = 'login'): string | undefined {
  const origin = getCanonicalAppOrigin();
  if (!origin) return undefined;
  const route = view === 'register' ? '/signup' : '/login';
  const url = new URL(`${getAppPathPrefix()}${route}`, origin);
  url.searchParams.set('auth', view);
  url.searchParams.set('oauth', 'google');
  return url.toString();
}

export type AppRouteMatch =
  | { route: 'landing' }
  | { route: 'login' }
  | { route: 'signup' }
  | { route: 'forgot-password' }
  | { route: 'reset-password' }
  | { route: 'auth-callback' }
  | { route: 'dashboard' }
  | { route: 'store'; storeSlug: string }
  | { route: 'other' };

export function parseAppRoute(pathname: string, basePath = getAppBasePath()): AppRouteMatch {
  const prefix = basePath === '/' ? '' : basePath.slice(0, -1);
  let relative = pathname || '/';
  if (prefix && relative.startsWith(prefix)) {
    relative = relative.slice(prefix.length) || '/';
  }
  const normalized = relative.length > 1 ? relative.replace(/\/+$/, '') : relative;

  if (normalized === '/' || normalized === '') return { route: 'landing' };
  if (normalized === '/login') return { route: 'login' };
  if (normalized === '/signup' || normalized === '/register') return { route: 'signup' };
  if (normalized === '/forgot-password') return { route: 'forgot-password' };
  if (normalized === '/reset-password') return { route: 'reset-password' };
  if (normalized === '/auth/callback') return { route: 'auth-callback' };
  if (normalized === '/dashboard') return { route: 'dashboard' };

  const storeMatch = normalized.match(/^\/store\/([^/?#]+)$/);
  if (storeMatch?.[1]) {
    try {
      return { route: 'store', storeSlug: decodeURIComponent(storeMatch[1]) };
    } catch {
      return { route: 'store', storeSlug: storeMatch[1] };
    }
  }
  return { route: 'other' };
}

export function buildAppRoutePath(
  route: 'landing' | 'login' | 'signup' | 'forgot-password' | 'reset-password' | 'auth-callback' | 'dashboard' | 'store',
  storeSlug?: string
): string {
  const prefix = getAppPathPrefix();
  switch (route) {
    case 'landing':
      return getAppBasePath();
    case 'login':
      return `${prefix}/login`;
    case 'signup':
      return `${prefix}/signup`;
    case 'forgot-password':
      return `${prefix}/forgot-password`;
    case 'reset-password':
      return `${prefix}/reset-password`;
    case 'auth-callback':
      return `${prefix}/auth/callback`;
    case 'dashboard':
      return `${prefix}/dashboard`;
    case 'store':
      return `${prefix}/store/${encodeURIComponent(storeSlug || '')}`;
  }
}

export function mapAuthError(
  err: unknown,
  context: 'login' | 'register' | 'oauth' | 'forgot' | 'recovery' = 'login'
): string {
  const raw = err instanceof Error ? err.message : String(err || 'Authentication request failed.');
  const errName = err instanceof Error ? err.name.toLowerCase() : '';
  const errCode =
    typeof (err as { code?: unknown })?.code === 'string'
      ? (err as { code: string }).code.toLowerCase()
      : '';
  const lower = raw.toLowerCase();

  if (
    errCode === 'otp_expired' ||
    lower.includes('otp_expired') ||
    lower.includes('email link is invalid or has expired') ||
    lower.includes('token has expired') ||
    lower.includes('expired or invalid')
  ) {
    return 'This password reset link has expired or has already been used. Please request a new one.';
  }
  if (
    lower.includes('refresh_token_not_found') ||
    lower.includes('session_expired') ||
    lower.includes('jwt expired') ||
    lower.includes('auth session missing')
  ) {
    return 'Your authentication session has expired. Please sign in again.';
  }
  if (lower.includes('invalid login credentials')) {
    return 'Incorrect email or password. Please check your credentials and try again.';
  }
  if (lower.includes('email not confirmed')) {
    return 'This account is marked unconfirmed in Supabase Auth. Disable "Confirm email" in Supabase Authentication → Providers → Email for new sign-ups, or confirm existing users in Supabase Authentication → Users.';
  }
  if (context === 'register' && (lower.includes('user already registered') || lower.includes('already been registered'))) {
    return 'An account with this email already exists. Please sign in or reset your password.';
  }
  if (lower.includes('password should be at least') || errCode === 'weak_password') {
    return 'Password must be at least 6 characters long.';
  }
  if (lower.includes('same password') || lower.includes('should be different from the old password')) {
    return 'New password must be different from your current password.';
  }
  if (lower.includes('unable to validate email') || lower.includes('invalid email')) {
    return 'Please enter a valid email address.';
  }
  if (
    lower.includes('error sending confirmation email') ||
    lower.includes('error sending recovery email') ||
    lower.includes('error sending magic link') ||
    lower.includes('smtp')
  ) {
    return 'Unable to send email right now. Please check Supabase Auth email / SMTP configuration and try again.';
  }
  if (lower.includes('provider is not enabled') || lower.includes('unsupported provider')) {
    return 'Google Sign-In is not enabled in Supabase Authentication → Providers → Google yet.';
  }
  if (
    lower.includes('redirect_uri') ||
    lower.includes('redirect url') ||
    lower.includes('redirect_to') ||
    lower.includes('not allowed')
  ) {
    return 'Redirect URL is not allowlisted in Supabase Auth. Add your site URL, /auth/callback, and /reset-password under Supabase Dashboard → Authentication → URL Configuration.';
  }
  if (
    errCode === 'over_email_send_rate_limit' ||
    lower.includes('over_email_send_rate_limit') ||
    lower.includes('email rate limit exceeded')
  ) {
    return 'Too many verification or recovery emails were requested. Supabase limits emails per hour on the default mailer—please wait a few minutes (or configure custom SMTP in Supabase Auth) and try again.';
  }
  if (lower.includes('captcha')) {
    return 'Security verification (CAPTCHA) failed. Please refresh the page and try again.';
  }
  if (
    lower.includes('code verifier') ||
    lower.includes('code_verifier') ||
    lower.includes('authpkcecodeverifiermissingerror')
  ) {
    if (context === 'recovery') {
      return 'This password reset link could not be verified in this browser session. Please request a new reset link below.';
    }
    return 'Google Sign-In could not find the browser PKCE verification state (code verifier), likely because the tab, storage, or site address changed during sign-in. Please click Continue with Google again in one tab.';
  }
  if (lower.includes('pkce') || lower.includes('bad_oauth_callback') || lower.includes('invalid_grant')) {
    if (context === 'recovery') {
      return 'This password reset link could not be verified in this browser session. Please request a new reset link below.';
    }
    return 'Google Sign-In authorization expired or was already used before returning to VyapaarVoice. Please try Continue with Google again.';
  }
  if (
    lower.includes('access_denied') ||
    lower.includes('cancelled') ||
    lower.includes('canceled') ||
    lower.includes('user denied')
  ) {
    return 'Google Sign-In was cancelled before completion. You can try again anytime.';
  }
  if (
    errCode === 'over_request_rate_limit' ||
    lower.includes('rate limit') ||
    lower.includes('too many requests')
  ) {
    return 'Too many authentication attempts from this network. Please wait 60 seconds and try again.';
  }
  if (
    lower.includes('failed to fetch') ||
    lower.includes('networkerror') ||
    lower.includes('network error') ||
    lower.includes('load failed') ||
    lower.includes('timeout')
  ) {
    return 'Network error while contacting Supabase authentication servers. Check your internet connection and try again.';
  }
  if (
    context === 'oauth' &&
    isEmbeddedFrame() &&
    (errName === 'securityerror' ||
      lower.includes('securityerror') ||
      lower.includes('permission to navigate') ||
      lower.includes('x-frame-options'))
  ) {
    return 'Google blocks sign-in inside embedded preview frames. Complete Google Sign-In in the standalone tab.';
  }
  if (context === 'oauth' && (lower.includes('oauth') || lower.includes('google') || lower.includes('external code'))) {
    return `Google authentication failed: ${raw}`;
  }
  return raw;
}

export function isTransientAuthNetworkError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { name?: string; status?: number; message?: string; code?: string };
  const name = (e.name || '').toLowerCase();
  const msg = (e.message || '').toLowerCase();
  if (name === 'authretryablefetcherror') return true;
  if (typeof e.status === 'number' && (e.status === 0 || e.status >= 500 || e.status === 429)) return true;
  if (
    msg.includes('failed to fetch') ||
    msg.includes('networkerror') ||
    msg.includes('network error') ||
    msg.includes('load failed') ||
    msg.includes('timeout') ||
    msg.includes('aborted') ||
    msg.includes('upstream') ||
    msg.includes('offline')
  ) {
    return true;
  }
  return false;
}

export function isTerminalRefreshTokenError(err: unknown): boolean {
  if (!err) return false;
  if (isTransientAuthNetworkError(err)) return false;
  const e = err as { code?: string; message?: string; status?: number };
  const code = (e.code || '').toLowerCase();
  const msg = (e.message || '').toLowerCase();
  if (
    code === 'refresh_token_not_found' ||
    code === 'invalid_grant' ||
    code === 'session_not_found' ||
    code === 'user_not_found' ||
    code === 'user_banned' ||
    msg.includes('refresh_token_not_found') ||
    msg.includes('refresh token not found') ||
    msg.includes('invalid refresh token') ||
    msg.includes('already used') ||
    msg.includes('invalid_grant') ||
    msg.includes('session_not_found') ||
    msg.includes('user_not_found') ||
    msg.includes('auth session missing')
  ) {
    return true;
  }
  return typeof e.status === 'number' && (e.status === 400 || e.status === 401 || e.status === 403 || e.status === 404);
}

