export const GOOGLE_SIGN_IN_ENABLED = false;

let runtimeAppUrl = '';
let runtimePublicAppUrl = '';

function isPrivateOrLocalHostname(rawHost: string): boolean {
  const host = rawHost.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '0.0.0.0' ||
    host === '::1' ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    return true;
  }
  const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ipv4Match) {
    const a = Number(ipv4Match[1]);
    const b = Number(ipv4Match[2]);
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 169 && b === 254) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  }
  return false;
}

export function isTemporaryPreviewOrigin(rawUrl?: string | null): boolean {
  if (!rawUrl || !rawUrl.trim()) return true;
  try {
    const parsed = new URL(rawUrl.trim());
    const host = parsed.hostname.toLowerCase();
    if (isPrivateOrLocalHostname(host)) return true;
    if (/(^|\.)aistudio\.google\.com$/i.test(host)) return true;
    if (/^ais-(?:dev|pre)-/i.test(host)) return true;
    return false;
  } catch {
    return true;
  }
}

export function isPublicHttpsOrigin(rawUrl?: string | null): boolean {
  if (!rawUrl || !rawUrl.trim()) return false;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'https:') return false;
    return !isTemporaryPreviewOrigin(parsed.origin);
  } catch {
    return false;
  }
}

const INTENDED_DEST_STORAGE_KEY = 'vv_intended_destination';

export interface IntendedDestination {
  module: string;
  reminderId?: string;
}

export function saveIntendedDestination(dest: IntendedDestination): void {
  if (typeof window === 'undefined' || !window.sessionStorage) return;
  try {
    const cleanModule = String(dest.module || '').trim();
    if (!cleanModule) return;
    const payload: IntendedDestination = dest.reminderId
      ? { module: cleanModule, reminderId: String(dest.reminderId) }
      : { module: cleanModule };
    window.sessionStorage.setItem(INTENDED_DEST_STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // Ignore storage errors
  }
}

export function consumeIntendedDestination(): IntendedDestination | null {
  if (typeof window === 'undefined' || !window.sessionStorage) return null;
  try {
    const raw = window.sessionStorage.getItem(INTENDED_DEST_STORAGE_KEY);
    window.sessionStorage.removeItem(INTENDED_DEST_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<IntendedDestination> | null;
    if (!parsed || typeof parsed.module !== 'string' || !parsed.module.trim()) return null;
    return parsed.reminderId
      ? { module: parsed.module.trim(), reminderId: String(parsed.reminderId) }
      : { module: parsed.module.trim() };
  } catch {
    try {
      window.sessionStorage.removeItem(INTENDED_DEST_STORAGE_KEY);
    } catch {
      // Ignore cleanup error
    }
    return null;
  }
}

export function clearIntendedDestination(): void {
  if (typeof window === 'undefined' || !window.sessionStorage) return;
  try {
    window.sessionStorage.removeItem(INTENDED_DEST_STORAGE_KEY);
  } catch {
    // Ignore storage error
  }
}

export function isTransientAuthNetworkError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { status?: unknown; code?: unknown; name?: unknown; message?: unknown };
  const code = typeof e.code === 'string' ? e.code.toLowerCase() : '';
  const name = typeof e.name === 'string' ? e.name.toLowerCase() : '';
  const status = typeof e.status === 'number' ? e.status : undefined;
  const msg = typeof e.message === 'string' ? e.message.toLowerCase() : '';

  if (code === 'invalid_grant' || code === 'refresh_token_not_found') return false;
  if (status !== undefined && status >= 400 && status < 500) return false;

  if (name === 'authretryablefetcherror') return true;
  if (status === 0 || (status !== undefined && status >= 500)) return true;
  if (
    msg.includes('failed to fetch') ||
    msg.includes('network') ||
    msg.includes('timeout') ||
    msg.includes('econnrefused') ||
    msg.includes('enotfound') ||
    msg.includes('load failed')
  ) {
    return true;
  }
  return false;
}

export function isTerminalRefreshTokenError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  if (isTransientAuthNetworkError(err)) return false;
  const e = err as { code?: unknown; message?: unknown };
  const code = typeof e.code === 'string' ? e.code.toLowerCase() : '';
  const msg = typeof e.message === 'string' ? e.message.toLowerCase() : '';
  if (code === 'refresh_token_not_found' || code === 'invalid_grant') return true;
  if (
    msg.includes('invalid refresh token') ||
    msg.includes('refresh_token_not_found') ||
    msg.includes('invalid_grant')
  ) {
    return true;
  }
  return false;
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

export function setRuntimePublicAppUrl(url?: string | null): void {
  const clean = sanitizeOriginUrl(url);
  runtimePublicAppUrl = clean && isPublicHttpsOrigin(clean) ? clean : '';
}

export function getPublicStorefrontOrigin(windowOriginOverride?: string): string | undefined {
  const metaEnv = (
    import.meta as unknown as {
      env?: { VITE_PUBLIC_APP_URL?: string; VITE_APP_URL?: string };
    }
  ).env;

  const envPublic = sanitizeOriginUrl(metaEnv?.VITE_PUBLIC_APP_URL);
  if (envPublic && isPublicHttpsOrigin(envPublic)) return envPublic;

  if (runtimePublicAppUrl && isPublicHttpsOrigin(runtimePublicAppUrl)) {
    return runtimePublicAppUrl;
  }

  const envApp = sanitizeOriginUrl(metaEnv?.VITE_APP_URL);
  if (envApp && isPublicHttpsOrigin(envApp)) return envApp;

  const rawBrowserOrigin =
    windowOriginOverride !== undefined
      ? windowOriginOverride
      : typeof window !== 'undefined'
        ? window.location.origin
        : '';
  const browserOrigin = sanitizeOriginUrl(rawBrowserOrigin);
  if (browserOrigin && isPublicHttpsOrigin(browserOrigin)) {
    return browserOrigin;
  }
  return undefined;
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

export function getEmailVerificationRedirectUrl(windowOriginOverride?: string): string | undefined {
  const active = getActiveBrowserOrigin(windowOriginOverride);
  const origin = (active && isPublicHttpsOrigin(active) ? active : undefined) || getCanonicalAppOrigin(windowOriginOverride);
  if (!origin) return undefined;
  return `${origin}${getAppPathPrefix()}/auth/callback`;
}

export function getPasswordResetRedirectUrl(windowOriginOverride?: string): string | undefined {
  const active = getActiveBrowserOrigin(windowOriginOverride);
  const origin = (active && isPublicHttpsOrigin(active) ? active : undefined) || getCanonicalAppOrigin(windowOriginOverride);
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
  context: 'login' | 'register' | 'oauth' | 'forgot' | 'recovery' | 'verify' = 'login'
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
  if (lower.includes('invalid login credentials') || errCode === 'invalid_credentials') {
    return 'Incorrect email or password. Please check your credentials and try again.';
  }
  if (lower.includes('email not confirmed') || errCode === 'email_not_confirmed') {
    return 'This legacy account is unconfirmed in Supabase Auth. Disable "Confirm email" in Supabase Auth settings or confirm the user in Supabase Dashboard before signing in.';
  }
  if (
    errCode === 'user_already_exists' ||
    errCode === 'email_exists' ||
    lower.includes('user already registered') ||
    lower.includes('already been registered')
  ) {
    if (context === 'login') {
      return 'Incorrect email or password. Please check your credentials and try again.';
    }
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
    return 'Unable to send password reset email right now. Please check Supabase Auth SMTP configuration and try again.';
  }
  if (lower.includes('provider is not enabled') || lower.includes('unsupported provider')) {
    return 'Sign-in provider is not enabled in Supabase Authentication settings.';
  }
  if (
    lower.includes('redirect_uri') ||
    lower.includes('redirect url') ||
    lower.includes('redirect_to') ||
    lower.includes('not allowed')
  ) {
    return 'Redirect URL is not allowlisted in Supabase Auth. Add your site URL and /reset-password under Supabase Dashboard → Authentication → URL Configuration.';
  }
  if (
    errCode === 'over_email_send_rate_limit' ||
    lower.includes('over_email_send_rate_limit') ||
    lower.includes('email rate limit exceeded')
  ) {
    return 'Too many recovery emails were requested. Supabase limits emails per hour on the default mailer—please wait a few minutes (or configure custom SMTP in Supabase Auth) and try again.';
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
    return 'Could not verify the browser session state for this link. Please try signing in with your email and password.';
  }
  if (lower.includes('pkce') || lower.includes('bad_oauth_callback') || lower.includes('invalid_grant')) {
    if (context === 'recovery') {
      return 'This password reset link could not be verified in this browser session. Please request a new reset link below.';
    }
    return 'Your sign-in session expired or became invalid. Please sign in again with your email and password.';
  }
  if (
    lower.includes('access_denied') ||
    lower.includes('cancelled') ||
    lower.includes('canceled') ||
    lower.includes('user denied')
  ) {
    return 'Sign-in was cancelled before completion. You can try again anytime.';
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
    return 'Network error while contacting authentication servers. Check your internet connection and try again.';
  }
  if (
    context === 'oauth' &&
    isEmbeddedFrame() &&
    (errName === 'securityerror' ||
      lower.includes('securityerror') ||
      lower.includes('permission to navigate') ||
      lower.includes('x-frame-options'))
  ) {
    return 'Embedded frames blocked external authentication navigation.';
  }
  if (context === 'oauth' && (lower.includes('oauth') || lower.includes('google') || lower.includes('external code'))) {
    return `Authentication failed: ${raw}`;
  }
  return raw;
}
