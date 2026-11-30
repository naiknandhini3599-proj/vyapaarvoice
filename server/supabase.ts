import { createClient, type SupabaseClient, type User } from '@supabase/supabase-js';
import type { Request } from 'express';
import type { SystemDiagnostics } from '../shared/types.ts';
import { getDatabaseBackendSafe } from './db/backend.ts';
import { checkMongoHealth, type MongoHealthStatus } from './db/mongodb.ts';
import { getPushDiagnostics } from './push.ts';

export function getServerSupabaseConfig() {
  const url = (process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || '').trim();
  const anonKey = (process.env.SUPABASE_ANON_KEY || process.env.VITE_SUPABASE_ANON_KEY || '').trim();
  const serviceRoleKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  return { url, anonKey, serviceRoleKey };
}

export function sanitizeConfiguredAppUrl(raw?: string | null): string | null {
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

export function resolveCanonicalAppUrl(req?: Request): string {
  const configured =
    sanitizeConfiguredAppUrl(process.env.PUBLIC_APP_URL) ||
    sanitizeConfiguredAppUrl(process.env.APP_URL) ||
    sanitizeConfiguredAppUrl(process.env.VITE_APP_URL);
  if (configured) return configured;

  if (req) {
    const forwardedHost = (req.get('x-forwarded-host') || req.get('host') || '').split(',')[0].trim();
    const forwardedProto = (req.get('x-forwarded-proto') || req.protocol || 'http').split(',')[0].trim();
    if (forwardedHost) {
      const candidate = sanitizeConfiguredAppUrl(`${forwardedProto}://${forwardedHost}`);
      if (candidate) return candidate;
    }
  }
  return '';
}

export function isViteHmrDisabled(): boolean {
  const isProxiedPreviewEnv = Boolean(
    process.env.K_SERVICE ||
      process.env.CLOUD_RUN_JOB ||
      /ais-(?:dev|pre)-[^/]+\.run\.app/i.test(process.env.APP_URL || '')
  );
  return (
    process.env.DISABLE_HMR === 'true' ||
    (isProxiedPreviewEnv && process.env.ENABLE_HMR !== 'true')
  );
}

let cachedAdmin: SupabaseClient | null = null;

export class WorkspaceServiceError extends Error {
  statusCode: number;
  code: string;
  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = 'WorkspaceServiceError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

export function isSupabaseAdminConfigured(): boolean {
  const { url, serviceRoleKey } = getServerSupabaseConfig();
  return Boolean(url && serviceRoleKey);
}

export function getSupabaseAdminClient(): SupabaseClient | null {
  const { url, serviceRoleKey } = getServerSupabaseConfig();
  if (!url || !serviceRoleKey) return null;
  if (!cachedAdmin) {
    cachedAdmin = createClient(url, serviceRoleKey, {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
      },
    });
  }
  return cachedAdmin;
}

export interface VerifiedSupabaseResult {
  user: User | null;
  errorCode?: string;
  errorMessage?: string;
}

function isRetryableAuthFetchError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { name?: string; status?: number; message?: string };
  if (e.name === 'AuthRetryableFetchError') return true;
  if (typeof e.status === 'number' && e.status >= 500) return true;
  const msg = (e.message || '').toLowerCase();
  return (
    msg.includes('fetch failed') ||
    msg.includes('network') ||
    msg.includes('timeout') ||
    msg.includes('econnrefused') ||
    msg.includes('enotfound')
  );
}

export async function verifySupabaseUser(req: Request): Promise<User | null> {
  const authHeader = req.headers.authorization || '';
  if (!authHeader.startsWith('Bearer ')) {
    return null;
  }
  const token = authHeader.slice(7).trim();
  if (!token) return null;

  const { url, anonKey, serviceRoleKey } = getServerSupabaseConfig();
  if (!url || (!serviceRoleKey && !anonKey)) {
    throw new WorkspaceServiceError(
      503,
      'AUTH_NOT_CONFIGURED',
      'Supabase server authentication is not configured (SUPABASE_URL / SUPABASE_ANON_KEY or SUPABASE_SERVICE_ROLE_KEY missing).'
    );
  }

  const client =
    getSupabaseAdminClient() ||
    createClient(url, anonKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });

  try {
    const { data, error } = await client.auth.getUser(token);
    if (error) {
      if (isRetryableAuthFetchError(error)) {
        throw new WorkspaceServiceError(
          503,
          'AUTH_UPSTREAM_UNAVAILABLE',
          'Unable to reach Supabase authentication service right now. Please try again in a moment.'
        );
      }
      return null;
    }
    return data.user || null;
  } catch (err) {
    if (err instanceof WorkspaceServiceError) throw err;
    if (isRetryableAuthFetchError(err)) {
      throw new WorkspaceServiceError(
        503,
        'AUTH_UPSTREAM_UNAVAILABLE',
        'Unable to reach Supabase authentication service right now. Please try again in a moment.'
      );
    }
    throw err;
  }
}

export interface ResolvedAuthResult {
  user: User | null;
  provider?: 'supabase';
  errorCode?: string;
  errorMessage?: string;
}

export async function resolveAuthenticatedUser(req: Request): Promise<ResolvedAuthResult> {
  const authHeader = req.headers.authorization || '';
  if (!authHeader.startsWith('Bearer ')) {
    return { user: null };
  }
  const token = authHeader.slice(7).trim();
  if (!token) {
    return { user: null, errorCode: 'INVALID_SESSION', errorMessage: 'Authentication token is empty.' };
  }

  const supabaseUser = await verifySupabaseUser(req);
  if (!supabaseUser) {
    return {
      user: null,
      provider: 'supabase',
      errorCode: 'INVALID_SESSION',
      errorMessage: 'Invalid or expired authentication session. Please sign in again.',
    };
  }
  return { user: supabaseUser, provider: 'supabase' };
}

const REQUIRED_TABLES = [
  'profiles',
  'businesses',
  'business_members',
  'customers',
  'products',
  'sales',
  'sale_items',
  'expenses',
  'credit_transactions',
  'payments',
  'sales_returns',
  'stock_movements',
  'business_reminders',
  'business_cards',
  'feedback_requests',
  'issue_reports',
  'audit_logs',
] as const;

export async function checkSupabaseSchemaReady(): Promise<{
  ready: boolean;
  missingTables: string[];
  error?: string;
}> {
  const admin = getSupabaseAdminClient();
  if (!admin) {
    return {
      ready: false,
      missingTables: [...REQUIRED_TABLES],
      error: 'SUPABASE_SERVICE_ROLE_KEY is not configured.',
    };
  }
  const results = await Promise.all(
    REQUIRED_TABLES.map(async (table) => {
      const { error } = await admin.from(table).select('id').limit(1);
      return { table, error };
    })
  );

  const missing = results.filter((r) => Boolean(r.error));
  if (missing.length > 0) {
    return {
      ready: false,
      missingTables: missing.map((m) => m.table),
      error: `${missing[0].error?.message} (Run supabase/migrations/001_initial_schema.sql in Supabase SQL Editor)`,
    };
  }
  return { ready: true, missingTables: [] };
}

async function checkSupabaseAuthStatus(
  url: string,
  anonKey: string
): Promise<{ reachable: boolean; googleEnabled?: boolean; emailConfirmationRequired?: boolean }> {
  if (!url || !anonKey) return { reachable: false };
  try {
    const res = await fetch(`${url}/auth/v1/settings`, {
      headers: { apikey: anonKey },
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) return { reachable: false };
    const data = (await res.json().catch(() => null)) as {
      external?: { google?: boolean };
      mailer_autoconfirm?: boolean;
    } | null;
    const googleEnabled = typeof data?.external?.google === 'boolean' ? data.external.google : undefined;
    const emailConfirmationRequired =
      typeof data?.mailer_autoconfirm === 'boolean' ? !data.mailer_autoconfirm : undefined;
    return { reachable: true, googleEnabled, emailConfirmationRequired };
  } catch {
    return { reachable: false };
  }
}

export interface DiagnosticsOverrides {
  dbBackendRaw?: string;
  checkPostgresSchema?: () => Promise<{ ready: boolean; missingTables: string[]; error?: string }>;
  checkMongo?: () => Promise<MongoHealthStatus>;
  checkSupabaseAuth?: (
    url: string,
    anonKey: string
  ) => Promise<{ reachable: boolean; googleEnabled?: boolean; emailConfirmationRequired?: boolean }>;
}

export async function getSystemDiagnostics(overrides?: DiagnosticsOverrides): Promise<SystemDiagnostics> {
  const { url, anonKey, serviceRoleKey } = getServerSupabaseConfig();
  const backendState = getDatabaseBackendSafe(overrides?.dbBackendRaw);

  const authCheckFn = overrides?.checkSupabaseAuth ?? checkSupabaseAuthStatus;
  const authStatusPromise = authCheckFn(url, anonKey);

  let dbReady = false;
  let missingTables: string[] = [];
  let schemaError: string | undefined;
  let mongoHealth: MongoHealthStatus | undefined;

  if (backendState.error) {
    dbReady = false;
    missingTables = [];
    schemaError = backendState.error.message;
  } else if (backendState.backend === 'mongodb') {
    const checkMongoFn = overrides?.checkMongo ?? checkMongoHealth;
    mongoHealth = await checkMongoFn();
    dbReady = mongoHealth.connected;
    missingTables = [];
    schemaError = mongoHealth.error;
  } else {
    const schemaCheckFn = overrides?.checkPostgresSchema ?? checkSupabaseSchemaReady;
    const schemaStatus =
      url && serviceRoleKey
        ? await schemaCheckFn()
        : { ready: false, missingTables: [...REQUIRED_TABLES], error: undefined };
    dbReady = schemaStatus.ready;
    missingTables = schemaStatus.missingTables;
    schemaError = schemaStatus.error;
  }

  const authStatus = await authStatusPromise;
  const geminiReady = Boolean(process.env.GEMINI_API_KEY?.trim());
  const adminSupportConfigured = Boolean(
    process.env.ADMIN_EMAILS?.trim() || process.env.ADMIN_SUPPORT_PASSCODE?.trim()
  );
  const localPersistenceEnabled =
    process.env.LOCAL_PERSISTENCE !== 'false' &&
    Boolean(process.env.DATA_DIR?.trim() || process.env.NODE_ENV === 'production');
  const pushDiag = getPushDiagnostics();
  const viteHmrMode =
    process.env.NODE_ENV === 'production'
      ? 'production-disabled'
      : isViteHmrDisabled()
        ? 'disabled'
        : 'http-server-same-origin';

  const viteUrl = (process.env.VITE_SUPABASE_URL || '').trim();
  const viteAnon = (process.env.VITE_SUPABASE_ANON_KEY || '').trim();
  const viteSupabaseAligned =
    Boolean(url && anonKey) &&
    (!viteUrl || viteUrl === url) &&
    (!viteAnon || viteAnon === anonKey);

  return {
    geminiConfigured: geminiReady,
    speechConfigured: geminiReady,
    supabaseConfigured: Boolean(url && anonKey),
    supabaseAdminConfigured: Boolean(url && serviceRoleKey),
    supabaseAuthReachable: authStatus.reachable,
    viteSupabaseAligned,
    googleAuthEnabled: authStatus.googleEnabled,
    emailConfirmationRequired: authStatus.emailConfirmationRequired,
    supabaseSchemaReady: dbReady,
    activeDatabaseBackend: backendState.backend,
    databaseReady: dbReady,
    ...(mongoHealth ? { mongodb: mongoHealth } : {}),
    adminSupportConfigured,
    localPersistenceEnabled,
    pushConfigured: pushDiag.configured,
    vapidPublicKeyConfigured: pushDiag.publicKeyConfigured,
    pushStatus: pushDiag.status,
    pushError: pushDiag.error,
    reminderSchedulerStatus: pushDiag.schedulerStatus,
    serviceWorkerExpectedPath: '/sw.js',
    appUrl: resolveCanonicalAppUrl() || undefined,
    missingTables,
    schemaError,
    viteHmrMode,
    supportedLanguages: ['en', 'hi', 'mr', 'gu', 'kn', 'te', 'ta', 'hinglish'],
  };
}

export interface SafeAuthAccountStatus {
  exists: boolean;
  confirmed: boolean;
  banned: boolean;
  providers: string[];
  hasEmailIdentity: boolean;
  hasGoogleIdentity: boolean;
  createdAt?: string | null;
  lastSignInAt?: string | null;
}

export async function inspectSupabaseAuthAccountByEmail(
  email: string,
  adminClientOverride?: SupabaseClient | null
): Promise<SafeAuthAccountStatus | null> {
  const cleanEmail = String(email || '').trim().toLowerCase();
  if (!cleanEmail) return null;
  const admin = adminClientOverride === undefined ? getSupabaseAdminClient() : adminClientOverride;
  if (!admin || typeof admin.auth?.admin?.listUsers !== 'function') return null;

  try {
    for (let page = 1; page <= 10; page += 1) {
      const { data, error } = await admin.auth.admin.listUsers({ page, perPage: 200 });
      if (error) return null;
      const users = data?.users || [];
      const found = users.find((u) => (u.email || '').trim().toLowerCase() === cleanEmail);
      if (found) {
        const identityProviders = (found.identities || []).map((i) => String(i.provider || '').toLowerCase()).filter(Boolean);
        const appProviders = Array.isArray(found.app_metadata?.providers)
          ? (found.app_metadata.providers as unknown[]).map((p) => String(p || '').toLowerCase()).filter(Boolean)
          : typeof found.app_metadata?.provider === 'string'
            ? [found.app_metadata.provider.toLowerCase()]
            : [];
        const providers = Array.from(new Set([...identityProviders, ...appProviders]));
        const bannedUntil = (found as { banned_until?: string | null }).banned_until;
        const banned = Boolean(bannedUntil && new Date(bannedUntil).getTime() > Date.now());
        return {
          exists: true,
          confirmed: Boolean(found.email_confirmed_at),
          banned,
          providers,
          hasEmailIdentity: providers.includes('email'),
          hasGoogleIdentity: providers.includes('google'),
          createdAt: found.created_at || null,
          lastSignInAt: found.last_sign_in_at || null,
        };
      }
      if (users.length < 200) break;
    }
    return {
      exists: false,
      confirmed: false,
      banned: false,
      providers: [],
      hasEmailIdentity: false,
      hasGoogleIdentity: false,
    };
  } catch {
    return null;
  }
}

export interface RegisterWithoutEmailInput {
  ownerName: string;
  email: string;
  password: string;
  mobileNumber?: string;
  businessName?: string;
  businessType?: string;
  businessLocation?: string;
  preferredLanguage?: string;
}

const REGISTER_EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export async function registerSupabaseUserWithoutEmail(
  input: RegisterWithoutEmailInput,
  adminClientOverride?: SupabaseClient | null
): Promise<{ user: User }> {
  const cleanOwner = String(input.ownerName || '').trim();
  const cleanEmail = String(input.email || '').trim().toLowerCase();
  const password = String(input.password || '');

  if (cleanOwner.length < 2) {
    throw new WorkspaceServiceError(400, 'INVALID_OWNER_NAME', 'Please enter your full name (at least 2 characters).');
  }
  if (!REGISTER_EMAIL_REGEX.test(cleanEmail)) {
    throw new WorkspaceServiceError(400, 'INVALID_EMAIL', 'Please enter a valid email address.');
  }
  if (password.length < 6) {
    throw new WorkspaceServiceError(400, 'WEAK_PASSWORD', 'Password must be at least 6 characters long.');
  }

  const admin = adminClientOverride === undefined ? getSupabaseAdminClient() : adminClientOverride;
  if (!admin) {
    throw new WorkspaceServiceError(
      503,
      'AUTH_ADMIN_NOT_CONFIGURED',
      'Supabase server registration is not configured (SUPABASE_SERVICE_ROLE_KEY missing).'
    );
  }

  const { data, error } = await admin.auth.admin.createUser({
    email: cleanEmail,
    password,
    email_confirm: true,
    user_metadata: {
      full_name: cleanOwner,
      mobile_number: String(input.mobileNumber || '').trim(),
      business_name: String(input.businessName || '').trim(),
      business_type: String(input.businessType || 'Kirana & General Store').trim() || 'Kirana & General Store',
      business_location: String(input.businessLocation || '').trim(),
      preferred_language: String(input.preferredLanguage || 'en').trim() || 'en',
    },
  });

  if (error) {
    const errCode = typeof (error as { code?: unknown }).code === 'string' ? (error as { code: string }).code.toLowerCase() : '';
    const errMsg = error.message || 'Unable to create account.';
    if (errCode === 'email_exists' || errCode === 'user_already_exists' || /already.*registered|already exists|email_exists/i.test(errMsg)) {
      const accountState = await inspectSupabaseAuthAccountByEmail(cleanEmail, admin);
      if (accountState?.exists) {
        if (accountState.banned) {
          throw new WorkspaceServiceError(
            409,
            'USER_EXISTS_DISABLED',
            'An account with this email exists, but it is currently disabled in Supabase Auth.'
          );
        }
        if (!accountState.confirmed) {
          throw new WorkspaceServiceError(
            409,
            'USER_EXISTS_UNCONFIRMED',
            'An unconfirmed account with this email already exists in Supabase Auth. Turn OFF "Confirm email" in Supabase Auth settings and confirm the user in Supabase Dashboard (or reset password) before signing in.'
          );
        }
        if (!accountState.hasEmailIdentity && accountState.hasGoogleIdentity) {
          throw new WorkspaceServiceError(
            409,
            'USER_EXISTS_OAUTH_ONLY',
            'This email is registered with Google Sign-In and does not have an email password set yet. Use "Forgot password?" on the Sign In screen to create a password for this email, then sign in.'
          );
        }
      }
      throw new WorkspaceServiceError(
        409,
        'USER_ALREADY_EXISTS',
        'An account with this email already exists. Please sign in with its existing password, or use "Forgot password?" to reset it.'
      );
    }
    if (isRetryableAuthFetchError(error)) {
      throw new WorkspaceServiceError(
        503,
        'AUTH_UPSTREAM_UNAVAILABLE',
        'Unable to reach Supabase authentication service right now. Please try again in a moment.'
      );
    }
    throw new WorkspaceServiceError(400, errCode.toUpperCase() || 'REGISTRATION_FAILED', errMsg);
  }

  if (!data?.user) {
    throw new WorkspaceServiceError(500, 'REGISTRATION_FAILED', 'Account could not be created cleanly. Please try again.');
  }

  return { user: data.user };
}

