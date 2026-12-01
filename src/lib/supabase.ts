import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { resolveApiRequestUrl } from './api.ts';
import { setRuntimeAppUrl, setRuntimePublicAppUrl } from './authHelpers.ts';

const metaEnv = (import.meta as unknown as { env?: { VITE_SUPABASE_URL?: string; VITE_SUPABASE_ANON_KEY?: string } }).env;
let runtimeSupabaseUrl = metaEnv?.VITE_SUPABASE_URL?.trim() || '';
let runtimeSupabaseAnonKey = metaEnv?.VITE_SUPABASE_ANON_KEY?.trim() || '';
let configInitPromise: Promise<void> | null = null;
let cachedClient: SupabaseClient | null = null;
let runtimeConfigStatus: 'idle' | 'loading' | 'loaded' | 'error' = 'idle';
let runtimeConfigError: string | undefined;

export function isSupabaseClientConfigured(): boolean {
  return Boolean(runtimeSupabaseUrl && runtimeSupabaseAnonKey);
}

export function getSupabaseRuntimeConfigState(): {
  status: 'idle' | 'loading' | 'loaded' | 'error';
  configured: boolean;
  error?: string;
} {
  return {
    status: runtimeConfigStatus,
    configured: isSupabaseClientConfigured(),
    error: runtimeConfigError,
  };
}

export async function initSupabaseRuntimeConfig(forceRefresh = false): Promise<void> {
  if (forceRefresh) {
    configInitPromise = null;
  }
  if (configInitPromise) return configInitPromise;

  let currentPromise: Promise<void> | null = null;
  currentPromise = (async () => {
    runtimeConfigStatus = 'loading';
    runtimeConfigError = undefined;
    const targetUrl = resolveApiRequestUrl('/api/public-config');
    let lastError: string | undefined;

    for (let attempt = 1; attempt <= 2; attempt += 1) {
      try {
        const res = await fetch(targetUrl, {
          cache: 'no-store',
          headers: { Accept: 'application/json' },
        });
        const contentType = (res.headers.get('content-type') || '').toLowerCase();
        if (!res.ok || !contentType.includes('application/json')) {
          lastError = `Config endpoint returned HTTP ${res.status}`;
          if (attempt < 2 && (res.status === 502 || res.status === 503 || res.status === 504)) {
            await new Promise((r) => setTimeout(r, 450));
            continue;
          }
          break;
        }
        const cfg = (await res.json()) as {
          appUrl?: string;
          publicAppUrl?: string;
          supabaseUrl?: string;
          supabaseAnonKey?: string;
        };
        if (cfg.appUrl) {
          setRuntimeAppUrl(cfg.appUrl);
        }
        if (cfg.publicAppUrl) {
          setRuntimePublicAppUrl(cfg.publicAppUrl);
        }
        if (!isSupabaseClientConfigured() && cfg.supabaseUrl && cfg.supabaseAnonKey) {
          runtimeSupabaseUrl = cfg.supabaseUrl.trim();
          runtimeSupabaseAnonKey = cfg.supabaseAnonKey.trim();
        }
        runtimeConfigStatus = 'loaded';
        runtimeConfigError = undefined;
        return;
      } catch (err) {
        lastError = err instanceof Error ? err.message : 'Unable to fetch /api/public-config';
        if (attempt < 2) {
          await new Promise((r) => setTimeout(r, 450));
        }
      }
    }

    runtimeConfigStatus = 'error';
    runtimeConfigError = lastError;
    if (configInitPromise === currentPromise) {
      configInitPromise = null;
    }
  })();

  configInitPromise = currentPromise;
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
