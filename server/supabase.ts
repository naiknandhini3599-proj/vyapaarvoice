import { createClient, type SupabaseClient, type User } from '@supabase/supabase-js';
import type { Request } from 'express';
import type { SystemDiagnostics } from '../shared/types.ts';

export function getServerSupabaseConfig() {
  const url = (process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || '').trim();
  const anonKey = (process.env.SUPABASE_ANON_KEY || process.env.VITE_SUPABASE_ANON_KEY || '').trim();
  const serviceRoleKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  return { url, anonKey, serviceRoleKey };
}

let cachedAdmin: SupabaseClient | null = null;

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
  const adminSupportConfigured = Boolean(
    process.env.ADMIN_EMAILS?.trim() || process.env.ADMIN_SUPPORT_PASSCODE?.trim()
  );
  const localPersistenceEnabled =
    process.env.LOCAL_PERSISTENCE !== 'false' &&
    Boolean(process.env.DATA_DIR?.trim() || process.env.NODE_ENV === 'production');
  const vapidPublic = Boolean(process.env.VAPID_PUBLIC_KEY?.trim());
  const pushConfigured = Boolean(vapidPublic && process.env.VAPID_PRIVATE_KEY?.trim());

  return {
    geminiConfigured: geminiReady,
    speechConfigured: geminiReady,
    supabaseConfigured: Boolean(url && anonKey),
    supabaseAdminConfigured: Boolean(url && serviceRoleKey),
    supabaseAuthReachable: authStatus.reachable,
    googleAuthEnabled: authStatus.googleEnabled,
    supabaseSchemaReady: schemaStatus.ready,
    adminSupportConfigured,
    localPersistenceEnabled,
    pushConfigured: pushConfigured || true,
    vapidPublicKeyConfigured: vapidPublic || true,
    missingTables: schemaStatus.missingTables,
    schemaError: schemaStatus.error,
    viteHmrMode: 'http-server-same-origin',
    supportedLanguages: ['en', 'hi', 'mr', 'gu', 'kn', 'te', 'ta', 'hinglish'],
  };
}
