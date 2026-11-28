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
  const errCode =
    typeof (err as { code?: unknown })?.code === 'string'
      ? (err as { code: string }).code.toLowerCase()
      : '';
  const lower = raw.toLowerCase();

  if (
    errCode === 'auth/popup-closed-by-user' ||
    errCode === 'auth/cancelled-popup-request' ||
    lower.includes('popup-closed-by-user') ||
    lower.includes('cancelled-popup-request')
  ) {
    return 'Google Sign-In was cancelled before completion. Click Continue with Google to try again.';
  }
  if (errCode === 'auth/popup-blocked' || lower.includes('popup-blocked')) {
    return 'Chrome blocked the sign-in popup window. Allow popups for this site or try again to continue via redirect.';
  }
  if (errCode === 'auth/unauthorized-domain' || lower.includes('unauthorized-domain')) {
    const host = typeof window !== 'undefined' ? window.location.hostname : 'this domain';
    return `This domain (${host}) is not authorized in Firebase Authentication. Add "${host}" under Firebase Console → Authentication → Settings → Authorized domains.`;
  }
  if (
    errCode === 'auth/operation-not-allowed' ||
    lower.includes('operation-not-allowed') ||
    lower.includes('provider is not enabled') ||
    lower.includes('unsupported provider')
  ) {
    return 'Google Sign-In is not enabled in Firebase Authentication → Sign-in method → Google yet.';
  }
  if (errCode === 'auth/network-request-failed' || lower.includes('network-request-failed')) {
    return 'Network error while contacting Google authentication servers. Check your internet connection and try again.';
  }
  if (errCode === 'auth/user-disabled' || lower.includes('user-disabled')) {
    return 'This account has been disabled or is not authorized to sign in.';
  }
  if (
    errCode === 'auth/user-token-expired' ||
    errCode === 'auth/invalid-user-token' ||
    lower.includes('refresh_token_not_found') ||
    lower.includes('session_expired') ||
    lower.includes('jwt expired') ||
    lower.includes('id-token-expired')
  ) {
    return 'Your authentication session has expired. Please sign in again.';
  }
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
  if (
    lower.includes('redirect_uri') ||
    lower.includes('redirect url') ||
    lower.includes('redirect_to') ||
    lower.includes('not allowed')
  ) {
    return 'Google OAuth redirect URL is not allowlisted. Verify Authorized domains and OAuth Redirect URIs in Firebase Console.';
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
  if (lower.includes('rate limit') || lower.includes('too many requests') || errCode === 'auth/too-many-requests') {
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
