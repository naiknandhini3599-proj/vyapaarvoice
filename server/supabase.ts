import crypto from 'node:crypto';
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

function isPrivateOrLocalServerHost(rawHost: string): boolean {
  const host = rawHost.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '0.0.0.0' ||
    host === '::1' ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    return true;
  }
  const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ipv4Match) {
    const a = Number(ipv4Match[1]);
    const b = Number(ipv4Match[2]);
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 169 && b === 254) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  }
  return false;
}

export function isPublicStorefrontOrigin(rawUrl?: string | null): boolean {
  const clean = sanitizeConfiguredAppUrl(rawUrl);
  if (!clean) return false;
  try {
    const parsed = new URL(clean);
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    if (isPrivateOrLocalServerHost(host)) return false;
    if (/(^|\.)aistudio\.google\.com$/i.test(host)) return false;
    if (/^ais-(?:dev|pre)-/i.test(host)) return false;
    return true;
  } catch {
    return false;
  }
}

export interface PublicStorefrontOriginResolution {
  url: string;
  source: 'PUBLIC_APP_URL' | 'VITE_PUBLIC_APP_URL' | 'APP_URL' | 'VITE_APP_URL' | 'request_host' | 'none';
  isPublicHost: boolean;
  reason: string;
}

function classifyInvalidPublicCandidate(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    if (/^ais-(?:dev|pre)-/i.test(host) || /(^|\.)aistudio\.google\.com$/i.test(host)) {
      return 'Google AI Studio preview/shared URLs require Google AI Studio login and are not publicly accessible to customers.';
    }
    if (isPrivateOrLocalServerHost(host)) {
      return 'Localhost and private network addresses are not reachable from customer phones.';
    }
    if (parsed.protocol !== 'https:') {
      return 'A public HTTPS URL is required for customer QR codes.';
    }
  } catch {
    return 'Configured URL is not a valid HTTPS origin.';
  }
  return 'Public HTTPS application URL is not configured.';
}

export function resolvePublicStorefrontOrigin(req?: Request): PublicStorefrontOriginResolution {
  const candidates: Array<{
    source: PublicStorefrontOriginResolution['source'];
    raw: string | undefined;
  }> = [
    { source: 'PUBLIC_APP_URL', raw: process.env.PUBLIC_APP_URL },
    { source: 'VITE_PUBLIC_APP_URL', raw: process.env.VITE_PUBLIC_APP_URL },
    { source: 'APP_URL', raw: process.env.APP_URL },
    { source: 'VITE_APP_URL', raw: process.env.VITE_APP_URL },
  ];

  if (req) {
    const forwardedHost = (req.get('x-forwarded-host') || req.get('host') || '').split(',')[0].trim();
    const forwardedProto = (req.get('x-forwarded-proto') || req.protocol || 'http').split(',')[0].trim();
    if (forwardedHost) {
      candidates.push({ source: 'request_host', raw: `${forwardedProto}://${forwardedHost}` });
    }
  }

  let firstRejectedReason = '';
  for (const c of candidates) {
    const clean = sanitizeConfiguredAppUrl(c.raw);
    if (!clean) continue;
    if (isPublicStorefrontOrigin(clean)) {
      return {
        url: clean,
        source: c.source,
        isPublicHost: true,
        reason: '',
      };
    }
    if (!firstRejectedReason) {
      firstRejectedReason = classifyInvalidPublicCandidate(clean);
    }
  }

  return {
    url: '',
    source: 'none',
    isPublicHost: false,
    reason:
      firstRejectedReason ||
      'Deploy the application to an external public HTTPS host (such as Google Cloud Run) and set PUBLIC_APP_URL.',
  };
}

export interface PublicUrlReachabilityResult {
  publicAppUrl: string;
  source: PublicStorefrontOriginResolution['source'];
  isPublicHost: boolean;
  externallyAccessible: boolean;
  statusCode?: number;
  reason: string;
  checkedAt: string;
}

const publicReachabilityCache = new Map<string, { expiresAt: number; result: PublicUrlReachabilityResult }>();

export function clearPublicUrlReachabilityCache(): void {
  publicReachabilityCache.clear();
}

export async function verifyPublicStorefrontReachability(
  req?: Request,
  options?: {
    fetchFn?: typeof fetch;
    bypassCache?: boolean;
  }
): Promise<PublicUrlReachabilityResult> {
  const resolved = resolvePublicStorefrontOrigin(req);
  const now = Date.now();
  const checkedAt = new Date(now).toISOString();

  if (!resolved.isPublicHost || !resolved.url) {
    return {
      publicAppUrl: '',
      source: resolved.source,
      isPublicHost: false,
      externallyAccessible: false,
      reason: resolved.reason,
      checkedAt,
    };
  }

  if (!options?.bypassCache) {
    const cached = publicReachabilityCache.get(resolved.url);
    if (cached && cached.expiresAt > now) {
      return cached.result;
    }
  }

  const fetchImpl = options?.fetchFn ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3000);

  let result: PublicUrlReachabilityResult;
  try {
    const res = await fetchImpl(`${resolved.url}/api/health`, {
      method: 'GET',
      redirect: 'manual',
      signal: controller.signal,
      headers: { Accept: 'application/json' },
    });
    const loc = res.headers.get('location') || '';
    if (res.status >= 300 && res.status < 400) {
      const authGate = /__cookie_check|accounts\.google\.com|login|signin/i.test(loc);
      result = {
        publicAppUrl: resolved.url,
        source: resolved.source,
        isPublicHost: true,
        externallyAccessible: false,
        statusCode: res.status,
        reason: authGate
          ? `URL redirects to an authentication gate (${loc || res.status}) and cannot be opened by customers without signing in.`
          : `URL returned HTTP redirect (${res.status}) instead of serving VyapaarVoice directly.`,
        checkedAt,
      };
    } else if (res.status === 401 || res.status === 403) {
      result = {
        publicAppUrl: resolved.url,
        source: resolved.source,
        isPublicHost: true,
        externallyAccessible: false,
        statusCode: res.status,
        reason: `Public endpoint requires authentication (HTTP ${res.status}). Enable unauthenticated public access on your hosting service.`,
        checkedAt,
      };
    } else if (res.status === 404) {
      // On split deployments (e.g. Vercel frontend + Render API backend), PUBLIC_APP_URL hosts static SPA assets
      // while /api/* lives on the Render origin. Probe the static PWA manifest / app shell to confirm unauthenticated VyapaarVoice access.
      const manifestRes = await fetchImpl(`${resolved.url}/manifest.webmanifest`, {
        method: 'GET',
        redirect: 'manual',
        signal: controller.signal,
        headers: { Accept: 'application/manifest+json, application/json' },
      }).catch(() => null);

      const manifestText = manifestRes && manifestRes.ok ? await manifestRes.text().catch(() => '') : '';
      if (manifestRes && manifestRes.ok && /vyapaarvoice/i.test(manifestText)) {
        result = {
          publicAppUrl: resolved.url,
          source: resolved.source,
          isPublicHost: true,
          externallyAccessible: true,
          statusCode: manifestRes.status,
          reason: 'Verified externally accessible over HTTPS without login (split frontend + API deployment).',
          checkedAt,
        };
      } else {
        const rootRes = await fetchImpl(`${resolved.url}/`, {
          method: 'GET',
          redirect: 'manual',
          signal: controller.signal,
          headers: { Accept: 'text/html' },
        }).catch(() => null);
        const rootText = rootRes && rootRes.ok ? await rootRes.text().catch(() => '') : '';
        if (rootRes && rootRes.ok && /vyapaarvoice/i.test(rootText)) {
          result = {
            publicAppUrl: resolved.url,
            source: resolved.source,
            isPublicHost: true,
            externallyAccessible: true,
            statusCode: rootRes.status,
            reason: 'Verified externally accessible over HTTPS without login (split frontend + API deployment).',
            checkedAt,
          };
        } else {
          result = {
            publicAppUrl: resolved.url,
            source: resolved.source,
            isPublicHost: true,
            externallyAccessible: false,
            statusCode: res.status,
            reason: `Public URL health check returned HTTP ${res.status}.`,
            checkedAt,
          };
        }
      }
    } else if (!res.ok) {
      result = {
        publicAppUrl: resolved.url,
        source: resolved.source,
        isPublicHost: true,
        externallyAccessible: false,
        statusCode: res.status,
        reason: `Public URL health check returned HTTP ${res.status}.`,
        checkedAt,
      };
    } else {
      const body = (await res.json().catch(() => null)) as { service?: string } | null;
      if (body?.service !== 'vyapaarvoice') {
        result = {
          publicAppUrl: resolved.url,
          source: resolved.source,
          isPublicHost: true,
          externallyAccessible: false,
          statusCode: res.status,
          reason: 'Public URL responded, but did not return VyapaarVoice health JSON.',
          checkedAt,
        };
      } else {
        result = {
          publicAppUrl: resolved.url,
          source: resolved.source,
          isPublicHost: true,
          externallyAccessible: true,
          statusCode: res.status,
          reason: 'Verified externally accessible over HTTPS without login.',
          checkedAt,
        };
      }
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Network error';
    result = {
      publicAppUrl: resolved.url,
      source: resolved.source,
      isPublicHost: true,
      externallyAccessible: false,
      reason: `Could not verify external HTTPS access to ${resolved.url}: ${msg}`,
      checkedAt,
    };
  } finally {
    clearTimeout(timer);
  }

  publicReachabilityCache.set(resolved.url, {
    expiresAt: now + 60_000,
    result,
  });
  return result;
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

const VERIFIED_USER_CACHE_TTL_MS = 12_000;
const MAX_VERIFIED_USER_CACHE = 500;
const verifiedUserCache = new Map<string, { expiresAt: number; user: User }>();

export function clearVerifiedUserCache(): void {
  verifiedUserCache.clear();
}

function getJwtExpirationMs(token: string): number | null {
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as { exp?: unknown };
    return typeof payload.exp === 'number' && Number.isFinite(payload.exp) ? payload.exp * 1000 : null;
  } catch {
    return null;
  }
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

  const now = Date.now();
  const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
  const cached = verifiedUserCache.get(tokenHash);
  if (cached && cached.expiresAt > now) {
    return cached.user;
  }
  if (cached) {
    verifiedUserCache.delete(tokenHash);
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
    const user = data.user || null;
    if (user) {
      const jwtExpMs = getJwtExpirationMs(token);
      const cacheUntil = jwtExpMs
        ? Math.min(now + VERIFIED_USER_CACHE_TTL_MS, jwtExpMs - 1000)
        : now + VERIFIED_USER_CACHE_TTL_MS;
      if (cacheUntil > now) {
        if (verifiedUserCache.size >= MAX_VERIFIED_USER_CACHE) {
          for (const [k, entry] of verifiedUserCache.entries()) {
            if (entry.expiresAt <= now) verifiedUserCache.delete(k);
          }
          if (verifiedUserCache.size >= MAX_VERIFIED_USER_CACHE) {
            const oldestKey = verifiedUserCache.keys().next().value;
            if (oldestKey) verifiedUserCache.delete(oldestKey);
          }
        }
        verifiedUserCache.set(tokenHash, { expiresAt: cacheUntil, user });
      }
    }
    return user;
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
  bypassCache?: boolean;
  checkPostgresSchema?: () => Promise<{ ready: boolean; missingTables: string[]; error?: string }>;
  checkMongo?: () => Promise<MongoHealthStatus>;
  checkSupabaseAuth?: (
    url: string,
    anonKey: string
  ) => Promise<{ reachable: boolean; googleEnabled?: boolean; emailConfirmationRequired?: boolean }>;
}

const DIAGNOSTICS_CACHE_TTL_READY_MS = 20_000;
const DIAGNOSTICS_CACHE_TTL_DEGRADED_MS = 5_000;
let diagnosticsCache: { key: string; expiresAt: number; value: SystemDiagnostics } | null = null;
let diagnosticsInFlight: Promise<SystemDiagnostics> | null = null;

export function clearSystemDiagnosticsCache(): void {
  diagnosticsCache = null;
  diagnosticsInFlight = null;
}

export async function getSystemDiagnostics(overrides?: DiagnosticsOverrides): Promise<SystemDiagnostics> {
  const hasCustomOverrides = Boolean(
    overrides?.dbBackendRaw !== undefined ||
      overrides?.checkPostgresSchema ||
      overrides?.checkMongo ||
      overrides?.checkSupabaseAuth
  );
  const bypassCache = Boolean(overrides?.bypassCache) || hasCustomOverrides;

  const { url, anonKey, serviceRoleKey } = getServerSupabaseConfig();
  const backendState = getDatabaseBackendSafe(overrides?.dbBackendRaw);
  const cacheKey = `${backendState.backend}:${Boolean(url)}:${Boolean(anonKey)}:${Boolean(serviceRoleKey)}:${Boolean(process.env.GEMINI_API_KEY?.trim())}`;

  if (!bypassCache && diagnosticsCache && diagnosticsCache.key === cacheKey && diagnosticsCache.expiresAt > Date.now()) {
    return diagnosticsCache.value;
  }

  if (!bypassCache && diagnosticsInFlight) {
    return diagnosticsInFlight;
  }

  const compute = async (): Promise<SystemDiagnostics> => {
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

    const value: SystemDiagnostics = {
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

    if (!hasCustomOverrides) {
      const ttl = dbReady ? DIAGNOSTICS_CACHE_TTL_READY_MS : DIAGNOSTICS_CACHE_TTL_DEGRADED_MS;
      diagnosticsCache = {
        key: cacheKey,
        expiresAt: Date.now() + ttl,
        value,
      };
    }

    return value;
  };

  if (bypassCache) {
    return compute();
  }

  diagnosticsInFlight = compute().finally(() => {
    diagnosticsInFlight = null;
  });
  return diagnosticsInFlight;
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

