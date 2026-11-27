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

export async function checkSupabaseSchemaReady(): Promise<{ ready: boolean; error?: string }> {
  const admin = getSupabaseAdminClient();
  if (!admin) {
    return { ready: false, error: 'SUPABASE_SERVICE_ROLE_KEY is not configured.' };
  }
  const [profCheck, bizCheck] = await Promise.all([
    admin.from('profiles').select('id').limit(1),
    admin.from('businesses').select('id').limit(1),
  ]);
  const err = profCheck.error || bizCheck.error;
  if (err) {
    return {
      ready: false,
      error: `${err.message} (Run supabase/migrations/001_initial_schema.sql in Supabase SQL Editor)`,
    };
  }
  return { ready: true };
}

export async function getSystemDiagnostics(): Promise<SystemDiagnostics> {
  const { url, anonKey, serviceRoleKey } = getServerSupabaseConfig();
  const schemaStatus = url && serviceRoleKey ? await checkSupabaseSchemaReady() : { ready: false };

  return {
    geminiConfigured: Boolean(process.env.GEMINI_API_KEY?.trim()),
    supabaseConfigured: Boolean(url && anonKey),
    supabaseAdminConfigured: Boolean(url && serviceRoleKey),
    supabaseSchemaReady: schemaStatus.ready,
    schemaError: schemaStatus.error,
    viteHmrMode: 'http-server-port-443',
    supportedLanguages: ['en', 'hi', 'mr', 'gu', 'kn', 'te', 'ta'],
  };
}
