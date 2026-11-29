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

export interface DirectRegisterInput {
  email: string;
  password: string;
  fullName: string;
  mobileNumber?: string;
  businessName?: string;
  businessType?: string;
  businessLocation?: string;
  preferredLanguage?: string;
}

export async function registerSupabaseUserWithoutEmail(
  input: DirectRegisterInput,
  adminOverride?: SupabaseClient | null
): Promise<{ id: string; email: string }> {
  const admin = adminOverride !== undefined ? adminOverride : getSupabaseAdminClient();
  if (!admin) {
    throw new WorkspaceServiceError(
      503,
      'AUTH_ADMIN_NOT_CONFIGURED',
      'Server-side registration requires SUPABASE_SERVICE_ROLE_KEY.'
    );
  }

  const metadata: Record<string, string> = {
    full_name: input.fullName,
    preferred_language: input.preferredLanguage || 'en',
  };
  if (input.mobileNumber) metadata.mobile_number = input.mobileNumber;
  if (input.businessName) {
    metadata.business_name = input.businessName;
    metadata.business_type = input.businessType || 'Kirana & General Store';
  }
  if (input.businessLocation) metadata.business_location = input.businessLocation;

  try {
    const { data, error } = await admin.auth.admin.createUser({
      email: input.email,
      password: input.password,
      email_confirm: true,
      user_metadata: metadata,
    });

    if (error) {
      if (isRetryableAuthFetchError(error)) {
        throw new WorkspaceServiceError(
          503,
          'AUTH_UPSTREAM_UNAVAILABLE',
          'Unable to reach Supabase authentication service right now. Please try again in a moment.'
        );
      }
      const code = ((error as { code?: string }).code || '').toLowerCase();
      const msg = (error.message || '').toLowerCase();
      if (
        code === 'email_exists' ||
        code === 'user_already_exists' ||
        msg.includes('already been registered') ||
        msg.includes('already registered') ||
        msg.includes('already exists')
      ) {
        throw new WorkspaceServiceError(
          409,
          'ACCOUNT_ALREADY_EXISTS',
          'An account with this email already exists. Please sign in or reset your password.'
        );
      }
      if (code === 'weak_password' || msg.includes('password should be at least')) {
        throw new WorkspaceServiceError(400, 'WEAK_PASSWORD', 'Password must be at least 6 characters long.');
      }
      if (msg.includes('invalid email') || msg.includes('unable to validate email')) {
        throw new WorkspaceServiceError(400, 'INVALID_EMAIL', 'Please enter a valid email address.');
      }
      throw new WorkspaceServiceError(400, 'REGISTRATION_FAILED', error.message || 'Unable to create account.');
    }

    if (!data.user?.id) {
      throw new WorkspaceServiceError(500, 'REGISTRATION_FAILED', 'Account creation did not return a user record.');
    }

    return {
      id: data.user.id,
      email: data.user.email || input.email,
    };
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

  return {
    geminiConfigured: geminiReady,
    speechConfigured: geminiReady,
    supabaseConfigured: Boolean(url && anonKey),
    supabaseAdminConfigured: Boolean(url && serviceRoleKey),
    supabaseAuthReachable: authStatus.reachable,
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
