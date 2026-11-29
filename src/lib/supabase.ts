import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { setRuntimeAppUrl } from './authHelpers.ts';

let runtimeSupabaseUrl = (import.meta.env.VITE_SUPABASE_URL as string | undefined)?.trim() || '';
let runtimeSupabaseAnonKey = (import.meta.env.VITE_SUPABASE_ANON_KEY as string | undefined)?.trim() || '';
let configInitPromise: Promise<void> | null = null;
let cachedClient: SupabaseClient | null = null;

export function isSupabaseClientConfigured(): boolean {
  return Boolean(runtimeSupabaseUrl && runtimeSupabaseAnonKey);
}

export async function initSupabaseRuntimeConfig(): Promise<void> {
  if (configInitPromise) return configInitPromise;

  configInitPromise = (async () => {
    try {
      const res = await fetch('/api/public-config', { cache: 'no-store' });
      if (!res.ok) return;
      const cfg = (await res.json()) as {
        appUrl?: string;
        supabaseUrl?: string;
        supabaseAnonKey?: string;
      };
      if (cfg.appUrl) {
        setRuntimeAppUrl(cfg.appUrl);
      }
      if (!isSupabaseClientConfigured() && cfg.supabaseUrl && cfg.supabaseAnonKey) {
        runtimeSupabaseUrl = cfg.supabaseUrl.trim();
        runtimeSupabaseAnonKey = cfg.supabaseAnonKey.trim();
      }
    } catch {
      // Non-fatal: app falls back cleanly to Demo Mode or displays setup status
    }
  })();

  return configInitPromise;
}

export function getSupabaseBrowserClient(): SupabaseClient | null {
  if (!isSupabaseClientConfigured()) return null;
  if (!cachedClient) {
    cachedClient = createClient(runtimeSupabaseUrl, runtimeSupabaseAnonKey, {
      auth: {
        persistSession: true,
        autoRefreshToken: true,
        detectSessionInUrl: true,
        flowType: 'pkce',
      },
    });
  }
  return cachedClient;
}
