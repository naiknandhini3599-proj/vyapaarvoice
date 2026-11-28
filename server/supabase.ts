import { createClient, type SupabaseClient, type User } from '@supabase/supabase-js';
import type { Request } from 'express';
import type { DecodedIdToken } from 'firebase-admin/auth';
import type { SystemDiagnostics } from '../shared/types.ts';
import {
  isFirebaseAuthConfigured,
  looksLikeFirebaseIdToken,
  verifyFirebaseIdToken,
} from './firebase.ts';
import { getPushDiagnostics } from './push.ts';

export function getServerSupabaseConfig() {
  const url = (process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || '').trim();
  const anonKey = (process.env.SUPABASE_ANON_KEY || process.env.VITE_SUPABASE_ANON_KEY || '').trim();
  const serviceRoleKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  return { url, anonKey, serviceRoleKey };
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

export async function verifySupabaseUser(req: Request): Promise<User | null> {
  const authHeader = req.headers.authorization || '';
  if (!authHeader.startsWith('Bearer ')) {
    return null;
  }
  const token = authHeader.slice(7).trim();
  if (!token) return null;

  const admin = getSupabaseAdminClient();
  if (!admin) {
    const { url, anonKey } = getServerSupabaseConfig();
    if (!url || !anonKey) return null;
    const anonClient = createClient(url, anonKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data, error } = await anonClient.auth.getUser(token);
    if (error || !data.user) return null;
    return data.user;
  }

  const { data, error } = await admin.auth.getUser(token);
  if (error || !data.user) return null;
  return data.user;
}

const firebaseToSupabaseUserCache = new Map<string, { user: User; expiresAt: number }>();
const FIREBASE_USER_CACHE_TTL_MS = 5 * 60 * 1000;

async function findSupabaseUserForFirebase(
  admin: SupabaseClient,
  firebaseUid: string,
  verifiedEmail: string | null
): Promise<User | null> {
  let page = 1;
  const perPage = 200;
  let emailMatchedUser: User | null = null;

  while (page <= 25) {
    const { data, error } = await admin.auth.admin.listUsers({ page, perPage });
    if (error) {
      throw new WorkspaceServiceError(
        503,
        'SUPABASE_AUTH_LOOKUP_FAILED',
        `Unable to verify business account mapping in Supabase: ${error.message}`
      );
    }
    const users = data?.users || [];
    for (const candidate of users) {
      const appMeta = (candidate.app_metadata || {}) as Record<string, unknown>;
      const userMeta = (candidate.user_metadata || {}) as Record<string, unknown>;
      if (appMeta.firebase_uid === firebaseUid || userMeta.firebase_uid === firebaseUid) {
        return candidate;
      }
      if (verifiedEmail && candidate.email?.toLowerCase() === verifiedEmail && !emailMatchedUser) {
        emailMatchedUser = candidate;
      }
    }
    if (users.length < perPage) break;
    page += 1;
  }

  return emailMatchedUser;
}

async function resolveSupabaseUserForFirebase(decoded: DecodedIdToken): Promise<User> {
  const cached = firebaseToSupabaseUserCache.get(decoded.uid);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.user;
  }

  const admin = getSupabaseAdminClient();
  if (!admin) {
    throw new WorkspaceServiceError(
      503,
      'SUPABASE_ADMIN_NOT_CONFIGURED',
      'Supabase server service-role access is not configured (SUPABASE_SERVICE_ROLE_KEY missing). Configure it to load your business workspace.'
    );
  }

  const verifiedEmail =
    typeof decoded.email === 'string' && decoded.email.trim() && decoded.email_verified === true
      ? decoded.email.trim().toLowerCase()
      : null;

  if (!verifiedEmail) {
    throw new WorkspaceServiceError(
      403,
      'VERIFIED_EMAIL_REQUIRED',
      'Google Sign-In must provide a verified email address to access your VyapaarVoice ledger.'
    );
  }

  const displayName =
    (typeof decoded.name === 'string' && decoded.name.trim()) ||
    verifiedEmail.split('@')[0] ||
    'Shop Owner';
  const avatarUrl = typeof decoded.picture === 'string' ? decoded.picture : '';

  let matchedUser = await findSupabaseUserForFirebase(admin, decoded.uid, verifiedEmail);

  if (matchedUser) {
    const appMeta = (matchedUser.app_metadata || {}) as Record<string, unknown>;
    const userMeta = (matchedUser.user_metadata || {}) as Record<string, unknown>;
    if (appMeta.firebase_uid !== decoded.uid || (!userMeta.full_name && displayName)) {
      const { data: updated } = await admin.auth.admin.updateUserById(matchedUser.id, {
        app_metadata: {
          ...appMeta,
          firebase_uid: decoded.uid,
        },
        user_metadata: {
          ...userMeta,
          firebase_uid: decoded.uid,
          full_name: userMeta.full_name || displayName,
          avatar_url: userMeta.avatar_url || avatarUrl,
        },
      });
      if (updated?.user) {
        matchedUser = updated.user;
      }
    }
    firebaseToSupabaseUserCache.set(decoded.uid, {
      user: matchedUser,
      expiresAt: Date.now() + FIREBASE_USER_CACHE_TTL_MS,
    });
    return matchedUser;
  }

  const { data: created, error: createErr } = await admin.auth.admin.createUser({
    email: verifiedEmail,
    email_confirm: true,
    app_metadata: {
      firebase_uid: decoded.uid,
      auth_provider: 'firebase_google',
    },
    user_metadata: {
      full_name: displayName,
      avatar_url: avatarUrl,
      firebase_uid: decoded.uid,
      auth_provider: 'firebase_google',
    },
  });

  if (createErr || !created?.user) {
    // Handle concurrent creation race by re-checking existing account
    const retryExisting = await findSupabaseUserForFirebase(admin, decoded.uid, verifiedEmail);
    if (retryExisting) {
      firebaseToSupabaseUserCache.set(decoded.uid, {
        user: retryExisting,
        expiresAt: Date.now() + FIREBASE_USER_CACHE_TTL_MS,
      });
      return retryExisting;
    }
    throw new WorkspaceServiceError(
      500,
      'USER_PROVISION_FAILED',
      `Unable to link your Google account to your business profile: ${createErr?.message || 'Unknown error'}`
    );
  }

  firebaseToSupabaseUserCache.set(decoded.uid, {
    user: created.user,
    expiresAt: Date.now() + FIREBASE_USER_CACHE_TTL_MS,
  });
  return created.user;
}

export interface ResolvedAuthResult {
  user: User | null;
  provider?: 'firebase' | 'supabase';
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

  if (looksLikeFirebaseIdToken(token)) {
    const verification = await verifyFirebaseIdToken(token);
    if (!verification.decoded) {
      return {
        user: null,
        provider: 'firebase',
        errorCode: verification.errorCode || 'INVALID_FIREBASE_TOKEN',
        errorMessage: verification.errorMessage || 'Invalid or expired Firebase authentication token.',
      };
    }
    const mappedUser = await resolveSupabaseUserForFirebase(verification.decoded);
    return { user: mappedUser, provider: 'firebase' };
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
): Promise<{ reachable: boolean; googleEnabled?: boolean }> {
  if (!url || !anonKey) return { reachable: false };
  try {
    const res = await fetch(`${url}/auth/v1/settings`, {
      headers: { apikey: anonKey },
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) return { reachable: false };
    const data = (await res.json().catch(() => null)) as { external?: { google?: boolean } } | null;
    const googleEnabled = typeof data?.external?.google === 'boolean' ? data.external.google : undefined;
    return { reachable: true, googleEnabled };
  } catch {
    return { reachable: false };
  }
}

export async function getSystemDiagnostics(): Promise<SystemDiagnostics> {
  const { url, anonKey, serviceRoleKey } = getServerSupabaseConfig();
  const [schemaStatus, authStatus] = await Promise.all([
    url && serviceRoleKey
      ? checkSupabaseSchemaReady()
      : Promise.resolve({ ready: false, missingTables: [...REQUIRED_TABLES], error: undefined }),
    checkSupabaseAuthStatus(url, anonKey),
  ]);
  const geminiReady = Boolean(process.env.GEMINI_API_KEY?.trim());
  const firebaseAuthConfigured = isFirebaseAuthConfigured();
  const adminSupportConfigured = Boolean(
    process.env.ADMIN_EMAILS?.trim() || process.env.ADMIN_SUPPORT_PASSCODE?.trim()
  );
  const localPersistenceEnabled =
    process.env.LOCAL_PERSISTENCE !== 'false' &&
    Boolean(process.env.DATA_DIR?.trim() || process.env.NODE_ENV === 'production');
  const pushDiag = getPushDiagnostics();

  return {
    geminiConfigured: geminiReady,
    speechConfigured: geminiReady,
    firebaseAuthConfigured,
    supabaseConfigured: Boolean(url && anonKey),
    supabaseAdminConfigured: Boolean(url && serviceRoleKey),
    supabaseAuthReachable: authStatus.reachable,
    googleAuthEnabled: firebaseAuthConfigured || authStatus.googleEnabled,
    supabaseSchemaReady: schemaStatus.ready,
    adminSupportConfigured,
    localPersistenceEnabled,
    pushConfigured: pushDiag.configured,
    vapidPublicKeyConfigured: pushDiag.publicKeyConfigured,
    pushStatus: pushDiag.status,
    pushError: pushDiag.error,
    reminderSchedulerStatus: pushDiag.schedulerStatus,
    serviceWorkerExpectedPath: '/sw.js',
    missingTables: schemaStatus.missingTables,
    schemaError: schemaStatus.error,
    viteHmrMode: 'http-server-same-origin',
    supportedLanguages: ['en', 'hi', 'mr', 'gu', 'kn', 'te', 'ta', 'hinglish'],
  };
}
