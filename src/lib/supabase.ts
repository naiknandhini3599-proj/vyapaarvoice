import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { GOOGLE_SIGN_IN_ENABLED, setRuntimeAppUrl } from './authHelpers.ts';

const PUBLIC_CONFIG_CACHE_KEY = 'vv_supabase_public_config';

interface CachedPublicSupabaseConfig {
  appUrl?: string;
  supabaseUrl?: string;
  supabaseAnonKey?: string;
}

function readCachedPublicConfig(): CachedPublicSupabaseConfig {
  if (typeof window === 'undefined') return {};
  try {
    const raw = window.localStorage.getItem(PUBLIC_CONFIG_CACHE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as CachedPublicSupabaseConfig;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function writeCachedPublicConfig(cfg: CachedPublicSupabaseConfig): void {
  if (typeof window === 'undefined') return;
  try {
    if (!cfg.supabaseUrl || !cfg.supabaseAnonKey) return;
    window.localStorage.setItem(
      PUBLIC_CONFIG_CACHE_KEY,
      JSON.stringify({
        appUrl: cfg.appUrl || '',
        supabaseUrl: cfg.supabaseUrl.trim(),
        supabaseAnonKey: cfg.supabaseAnonKey.trim(),
      })
    );
  } catch {
    // Ignore storage quota or restriction errors
  }
}

const initialCached = readCachedPublicConfig();
if (initialCached.appUrl) {
  setRuntimeAppUrl(initialCached.appUrl);
}

let runtimeSupabaseUrl =
  (import.meta.env?.VITE_SUPABASE_URL as string | undefined)?.trim() ||
  initialCached.supabaseUrl?.trim() ||
  '';
let runtimeSupabaseAnonKey =
  (import.meta.env?.VITE_SUPABASE_ANON_KEY as string | undefined)?.trim() ||
  initialCached.supabaseAnonKey?.trim() ||
  '';
let configInitPromise: Promise<void> | null = null;
let cachedClient: SupabaseClient | null = null;

export function isSupabaseClientConfigured(): boolean {
  return Boolean(runtimeSupabaseUrl && runtimeSupabaseAnonKey);
}

export async function initSupabaseRuntimeConfig(): Promise<void> {
  if (configInitPromise) return configInitPromise;

  const promise = (async () => {
    try {
      const res = await fetch('/api/public-config', { cache: 'no-store' });
      if (!res.ok) {
        configInitPromise = null;
        return;
      }
      const cfg = (await res.json()) as {
        appUrl?: string;
        supabaseUrl?: string;
        supabaseAnonKey?: string;
      };
      if (cfg.appUrl) {
        setRuntimeAppUrl(cfg.appUrl);
      }
      if (cfg.supabaseUrl && cfg.supabaseAnonKey) {
        const nextUrl = cfg.supabaseUrl.trim();
        const nextKey = cfg.supabaseAnonKey.trim();
        writeCachedPublicConfig({ appUrl: cfg.appUrl, supabaseUrl: nextUrl, supabaseAnonKey: nextKey });
        if (!runtimeSupabaseUrl || !runtimeSupabaseAnonKey) {
          runtimeSupabaseUrl = nextUrl;
          runtimeSupabaseAnonKey = nextKey;
        }
      }
    } catch {
      // Allow retry later while preserving any cached public config so stored sessions still restore offline
      configInitPromise = null;
    }
  })();

  configInitPromise = promise;
  return promise;
}

export function getSupabaseBrowserClient(): SupabaseClient | null {
  if (!isSupabaseClientConfigured()) return null;
  if (!cachedClient) {
    cachedClient = createClient(runtimeSupabaseUrl, runtimeSupabaseAnonKey, {
      auth: {
        persistSession: true,
        autoRefreshToken: true,
        detectSessionInUrl: true,
        flowType: GOOGLE_SIGN_IN_ENABLED ? 'pkce' : 'implicit',
      },
    });
  }
  return cachedClient;
}
