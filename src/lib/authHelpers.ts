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

export function getOAuthCallbackUrl(extraQuery = ''): string | undefined {
  if (typeof window === 'undefined') return undefined;
  const base = getAppBasePath();
  const prefix = base === '/' ? '' : base.slice(0, -1);
  return `${window.location.origin}${prefix}/auth/callback${extraQuery}`;
}

export function getStandaloneGoogleLaunchUrl(view: 'login' | 'register' = 'login'): string | undefined {
  if (typeof window === 'undefined') return undefined;
  const url = new URL(getAppBasePath(), window.location.origin);
  url.searchParams.set('auth', view);
  url.searchParams.set('oauth', 'google');
  return url.toString();
}

export function mapAuthError(
  err: unknown,
  context: 'login' | 'register' | 'oauth' | 'forgot' | 'recovery' = 'login'
): string {
  const raw = err instanceof Error ? err.message : String(err || 'Authentication request failed.');
  const errName = err instanceof Error ? err.name.toLowerCase() : '';
  const lower = raw.toLowerCase();

  if (lower.includes('invalid login credentials')) {
    return 'Incorrect email or password. Please check your credentials and try again.';
  }
  if (lower.includes('email not confirmed')) {
    return 'Please verify your email address using the confirmation link sent to your inbox before signing in.';
  }
  if (lower.includes('user already registered') || lower.includes('already been registered')) {
    return 'An account with this email already exists. Please sign in or use Forgot Password.';
  }
  if (lower.includes('password should be at least')) {
    return 'Password must be at least 6 characters long.';
  }
  if (lower.includes('unable to validate email') || lower.includes('invalid email')) {
    return 'Please enter a valid email address.';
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
    return 'Google OAuth redirect URL is not allowlisted. Verify Supabase Redirect URLs and Google Cloud Authorized Redirect URIs.';
  }
  if (lower.includes('pkce') || lower.includes('code verifier') || lower.includes('bad_oauth_callback')) {
    return 'Sign-in verification expired before returning to VyapaarVoice. Please try Continue with Google again.';
  }
  if (
    lower.includes('access_denied') ||
    lower.includes('cancelled') ||
    lower.includes('canceled') ||
    lower.includes('user denied')
  ) {
    return 'Google Sign-In was cancelled before completion. You can try again anytime.';
  }
  if (lower.includes('refresh_token_not_found') || lower.includes('session_expired') || lower.includes('jwt expired')) {
    return 'Your authentication session has expired. Please sign in again.';
  }
  if (lower.includes('rate limit') || lower.includes('too many requests')) {
    return 'Too many authentication attempts. Please wait a minute and try again.';
  }
  if (
    lower.includes('failed to fetch') ||
    lower.includes('networkerror') ||
    lower.includes('network error') ||
    lower.includes('load failed') ||
    lower.includes('timeout')
  ) {
    return 'Network error while contacting the authentication server. Check your internet connection and try again.';
  }
  if (
    context === 'oauth' &&
    isEmbeddedFrame() &&
    (errName === 'securityerror' ||
      lower.includes('securityerror') ||
      lower.includes('permission to navigate') ||
      lower.includes('x-frame-options'))
  ) {
    return 'Google blocks sign-in inside embedded preview frames. Use the standalone tab action below to complete Google Sign-In.';
  }
  if (context === 'oauth' && (lower.includes('oauth') || lower.includes('google') || lower.includes('external code'))) {
    return `Google authentication failed: ${raw}`;
  }
  return raw;
}
