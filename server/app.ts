import express, { type Request, type Response } from 'express';
import crypto from 'node:crypto';
import dns from 'node:dns';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import type { User } from '@supabase/supabase-js';
import type {
  AppNotificationRecord,
  BulkProductImportRow,
  BusinessWorkspaceSnapshot,
  LanguageCode,
  NotificationPreferences,
  ParsedVoiceCommand,
  PaymentMode,
  ProductRecord,
  StorefrontOrderStatus,
  SupportTicketItem,
  SystemDiagnostics,
  VoiceActionResult,
} from '../shared/types.ts';
import {
  ALL_NOTIFICATION_CATEGORIES,
  deriveDeviceLabel,
} from '../shared/notifications.ts';
import {
  getSupabaseAdminClient,
  getSystemDiagnostics,
  isViteHmrDisabled,
  registerSupabaseUserWithoutEmail,
  resolveAuthenticatedUser,
  resolveCanonicalAppUrl,
  resolvePublicStorefrontOrigin,
  sanitizeConfiguredAppUrl,
  verifyPublicStorefrontReachability,
  WorkspaceServiceError,
} from './supabase.ts';
import {
  PRODUCT_IMAGE_LIBRARY,
  resolveProductPrimaryImage,
  suggestLibraryProductImage,
} from '../shared/productImageCatalog.ts';
import {
  createDemoUndoSnapshot,
  demoAdjustStock,
  demoAppendConversationTurn,
  demoApplyAccountingFix,
  demoBulkImportProducts,
  demoCancelSale,
  demoClearAllConversations,
  demoCreateConversation,
  demoCreateExpense,
  demoCreateFeedback,
  demoCreateIssueReport,
  demoCreatePublicStorefrontOrder,
  demoCreateReminder,
  demoCreateSale,
  demoDeleteConversation,
  demoDeleteExpense,
  demoDeleteNotification,
  demoDeleteProduct,
  demoDeleteReminder,
  demoFetchOrderById,
  demoFetchPublicStorefrontOrderStatus,
  demoFindProduct,
  demoFindProductByBarcode,
  demoGetNotificationPreferences,
  demoListAllSupportTickets,
  demoListConversations,
  demoListNotifications,
  demoListOrders,
  demoListProducts,
  demoMarkAllNotificationsRead,
  demoMarkNotificationRead,
  demoRecordCredit,
  demoRecordPayment,
  demoRecordSalesReturn,
  demoRenameConversation,
  demoSetProductActive,
  demoToggleReminder,
  demoUpdateBusiness,
  demoUpdateOrderStatus,
  demoUpdateReminder,
  demoUpdateSupportTicket,
  demoUpsertBusinessCard,
  demoUpsertCustomer,
  demoUpsertNotificationPreferences,
  demoUpsertProduct,
  getDemoOwnerStorefrontPreview,
  getDemoPublicStorefront,
  getDemoWorkspaceSnapshot,
  restoreDemoUndoSnapshot,
  type CreateSaleInput,
} from './demoStore.ts';
import {
  dbAdjustStock,
  dbAppendConversationTurn,
  dbApplyAccountingFix,
  dbBulkImportProducts,
  dbCancelSale,
  dbClearAllConversations,
  dbCompleteBusinessSetup,
  dbCreateConversation,
  dbCreateExpense,
  dbCreateFeedback,
  dbCreateIssueReport,
  dbCreateNotification,
  dbCreatePublicStorefrontOrder,
  dbCreateReminder,
  dbCreateSale,
  dbDeleteConversation,
  dbDeleteExpense,
  dbDeleteNotification,
  dbDeleteProduct,
  dbDeleteReminder,
  dbFetchOwnerStorefrontPreview,
  dbFetchOrderById,
  dbFetchPublicStorefront,
  dbFetchPublicStorefrontOrderStatus,
  dbFindProductByBarcode,
  dbGetNotificationPreferences,
  dbGetNotificationPreferencesForRecipient,
  dbListAllSupportTickets,
  dbListBusinessRecipientUserIds,
  dbListConversations,
  dbListDuePushJobs,
  dbListNotifications,
  dbListOrders,
  dbListProductsForBusiness,
  dbListPushSubscriptionDevices,
  dbListPushSubscriptionsForBusiness,
  dbMarkAllNotificationsRead,
  dbMarkNotificationRead,
  dbRecordCredit,
  dbRecordPayment,
  dbRecordSalesReturn,
  dbRemovePushSubscription,
  dbRemovePushSubscriptionById,
  dbRenameConversation,
  dbSavePushSubscription,
  dbSetProductActive,
  dbToggleReminder,
  dbUpdateBusiness,
  dbUpdateNotificationDeliveryStatus,
  dbUpdateOrderStatus,
  dbUpdateReminder,
  dbUpdateSupportTicket,
  dbUpsertBusinessCard,
  dbUpsertCustomer,
  dbUpsertNotificationPreferences,
  dbUpsertProduct,
  fetchWorkspaceSnapshot,
  ensureUserBusiness,
  isActiveDatabaseConfigured,
  isBusinessOnboardingRequiredError,
  isForbiddenBusinessError,
  mapDatabaseAvailabilityError,
  type DbRepository,
} from './db/index.ts';
import {
  GeminiApiError,
  askBusinessCopilotWithGemini,
  designBusinessCardWithGemini,
  generateBusinessInsightsWithGemini,
  generateDailyBriefingWithGemini,
  generateProductIllustrationWithGemini,
  parseBulkInventoryVoiceWithGemini,
  parsePurchaseBillWithGemini,
  parseVoiceCommandWithGemini,
  synthesizeSpeechWithGemini,
  transcribeAudioWithGemini,
} from './gemini.ts';
import {
  getPushDiagnostics,
  getVapidPublicKey,
  listLocalPushSubscriptionDevices,
  listLocalPushSubscriptions,
  removeLocalPushSubscription,
  removeLocalPushSubscriptionById,
  saveLocalPushSubscription,
  sendPushNotificationToTargets,
} from './push.ts';
import { createNotificationHub, subscribeNotificationStream } from './notifications.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_ROOT_DIR = path.resolve(__dirname, '..');

const VALID_LANGS: LanguageCode[] = ['en', 'hi', 'mr', 'gu', 'kn', 'te', 'ta', 'hinglish'];

const DEFAULT_DB_REPOSITORY: DbRepository = {
  dbCompleteBusinessSetup: (...args) => dbCompleteBusinessSetup(...args),
  ensureUserBusiness: (...args) => ensureUserBusiness(...args),
  fetchWorkspaceSnapshot: (...args) => fetchWorkspaceSnapshot(...args),
  dbUpdateBusiness: (...args) => dbUpdateBusiness(...args),
  dbCreateSale: (...args) => dbCreateSale(...args),
  dbCancelSale: (...args) => dbCancelSale(...args),
  dbRecordSalesReturn: (...args) => dbRecordSalesReturn(...args),
  dbCreateExpense: (...args) => dbCreateExpense(...args),
  dbDeleteExpense: (...args) => dbDeleteExpense(...args),
  dbUpsertCustomer: (...args) => dbUpsertCustomer(...args),
  dbRecordCredit: (...args) => dbRecordCredit(...args),
  dbRecordPayment: (...args) => dbRecordPayment(...args),
  dbUpsertProduct: (...args) => dbUpsertProduct(...args),
  dbAdjustStock: (...args) => dbAdjustStock(...args),
  dbSetProductActive: (...args) => dbSetProductActive(...args),
  dbDeleteProduct: (...args) => dbDeleteProduct(...args),
  dbApplyAccountingFix: (...args) => dbApplyAccountingFix(...args),
  dbCreateReminder: (...args) => dbCreateReminder(...args),
  dbToggleReminder: (...args) => dbToggleReminder(...args),
  dbDeleteReminder: (...args) => dbDeleteReminder(...args),
  dbUpsertBusinessCard: (...args) => dbUpsertBusinessCard(...args),
  dbCreateFeedback: (...args) => dbCreateFeedback(...args),
  dbCreateIssueReport: (...args) => dbCreateIssueReport(...args),
  dbListAllSupportTickets: (...args) => dbListAllSupportTickets(...args),
  dbUpdateSupportTicket: (...args) => dbUpdateSupportTicket(...args),
  dbFetchPublicStorefront: (...args) => dbFetchPublicStorefront(...args),
  dbFetchOwnerStorefrontPreview: (...args) => dbFetchOwnerStorefrontPreview(...args),
  dbUpdateReminder: (...args) => dbUpdateReminder(...args),
  dbBulkImportProducts: (...args) => dbBulkImportProducts(...args),
  dbFindProductByBarcode: (...args) => dbFindProductByBarcode(...args),
  dbListConversations: (...args) => dbListConversations(...args),
  dbCreateConversation: (...args) => dbCreateConversation(...args),
  dbAppendConversationTurn: (...args) => dbAppendConversationTurn(...args),
  dbRenameConversation: (...args) => dbRenameConversation(...args),
  dbDeleteConversation: (...args) => dbDeleteConversation(...args),
  dbClearAllConversations: (...args) => dbClearAllConversations(...args),
  dbCreatePublicStorefrontOrder: (...args) => dbCreatePublicStorefrontOrder(...args),
  dbFetchPublicStorefrontOrderStatus: (...args) => dbFetchPublicStorefrontOrderStatus(...args),
  dbListOrders: (...args) => dbListOrders(...args),
  dbFetchOrderById: (...args) => dbFetchOrderById(...args),
  dbUpdateOrderStatus: (...args) => dbUpdateOrderStatus(...args),
  dbSavePushSubscription: (...args) => dbSavePushSubscription(...args),
  dbRemovePushSubscription: (...args) => dbRemovePushSubscription(...args),
  dbListPushSubscriptionsForBusiness: (...args) => dbListPushSubscriptionsForBusiness(...args),
  dbListPushSubscriptionDevices: (...args) => dbListPushSubscriptionDevices(...args),
  dbRemovePushSubscriptionById: (...args) => dbRemovePushSubscriptionById(...args),
  dbListBusinessRecipientUserIds: (...args) => dbListBusinessRecipientUserIds(...args),
  dbListNotifications: (...args) => dbListNotifications(...args),
  dbCreateNotification: (...args) => dbCreateNotification(...args),
  dbUpdateNotificationDeliveryStatus: (...args) => dbUpdateNotificationDeliveryStatus(...args),
  dbMarkNotificationRead: (...args) => dbMarkNotificationRead(...args),
  dbMarkAllNotificationsRead: (...args) => dbMarkAllNotificationsRead(...args),
  dbDeleteNotification: (...args) => dbDeleteNotification(...args),
  dbGetNotificationPreferencesForRecipient: (...args) => dbGetNotificationPreferencesForRecipient(...args),
  dbGetNotificationPreferences: (...args) => dbGetNotificationPreferences(...args),
  dbUpsertNotificationPreferences: (...args) => dbUpsertNotificationPreferences(...args),
  dbListDuePushJobs: (...args) => dbListDuePushJobs(...args),
  dbListProductsForBusiness: (...args) => dbListProductsForBusiness(...args),
};

export interface NetworkEgressProbePayload {
  temporaryDiagnostic: true;
  checkedAt: string;
  authorizedAs: 'admin' | 'owner';
  nodeVersion: string;
  dnsDefaultResultOrder: string;
  geminiHostDns:
    | Array<{ address: string; family: number }>
    | { errorCode?: string; error: string };
  outboundIpv4: {
    reachable: boolean;
    ip?: string;
    city?: string;
    region?: string;
    country?: string;
    loc?: string;
    org?: string;
    timezone?: string;
    errorCode?: string;
    error?: string;
  };
  outboundIpv6: {
    reachable: boolean;
    ip?: string;
    city?: string;
    region?: string;
    country?: string;
    loc?: string;
    org?: string;
    timezone?: string;
    errorCode?: string;
    error?: string;
  };
}

export interface CreateAppOptions {
  db?: Partial<DbRepository>;
  resolveAuth?: typeof resolveAuthenticatedUser;
  registerUser?: typeof registerSupabaseUserWithoutEmail;
  getDiagnostics?: () => Promise<SystemDiagnostics>;
  isDbConfigured?: () => boolean;
  probePublicUrl?: typeof verifyPublicStorefrontReachability;
  parseVoiceCommand?: typeof parseVoiceCommandWithGemini;
  probeNetworkEgress?: () => Promise<Omit<NetworkEgressProbePayload, 'temporaryDiagnostic' | 'checkedAt' | 'authorizedAs'>>;
  mountApi404?: boolean;
  rootDir?: string;
}

export function extractIdempotencyKey(
  req: Request,
  body?: { idempotencyKey?: unknown }
): string | undefined {
  const bodyKey = typeof body?.idempotencyKey === 'string' ? body.idempotencyKey.trim() : '';
  if (bodyKey) return bodyKey.slice(0, 128);
  const rawHeader = req.headers['idempotency-key'];
  const headerVal = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
  if (typeof headerVal === 'string' && headerVal.trim()) {
    return headerVal.trim().slice(0, 128);
  }
  return undefined;
}

export function createApp(options: CreateAppOptions = {}) {
  const db: DbRepository = {
    ...DEFAULT_DB_REPOSITORY,
    ...(options.db || {}),
  };
  const resolveAuthFn = options.resolveAuth ?? resolveAuthenticatedUser;
  const registerUserFn = options.registerUser ?? registerSupabaseUserWithoutEmail;
  const getDiagnosticsFn =
    options.getDiagnostics ?? ((bypassCache?: boolean) => getSystemDiagnostics(bypassCache ? { bypassCache: true } : undefined));
  const hasCustomFetchSnapshotOnly = Boolean(options.db?.fetchWorkspaceSnapshot && !options.db?.dbListProductsForBusiness);
  const isDbConfiguredFn = options.isDbConfigured ?? (() => isActiveDatabaseConfigured());
  const probePublicUrlFn = options.probePublicUrl ?? verifyPublicStorefrontReachability;
  const parseVoiceCommandFn = options.parseVoiceCommand ?? parseVoiceCommandWithGemini;
  const rootDir = options.rootDir ?? DEFAULT_ROOT_DIR;
  const notifHub = createNotificationHub(db);

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '15mb' }));

  // Lightweight built-in gzip compression for API JSON payloads >= 1 KB
  app.use('/api', (req, res, next) => {
    const acceptEncoding = String(req.headers['accept-encoding'] || '').toLowerCase();
    if (req.method === 'HEAD' || !acceptEncoding.includes('gzip')) {
      next();
      return;
    }
    const origJson = res.json.bind(res);
    res.json = ((body: unknown) => {
      if (res.headersSent) {
        return origJson(body);
      }
      try {
        const serialized = JSON.stringify(body);
        if (typeof serialized !== 'string' || Buffer.byteLength(serialized, 'utf8') < 1024) {
          return origJson(body);
        }
        const compressed = zlib.gzipSync(Buffer.from(serialized, 'utf8'), { level: 6 });
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Content-Encoding', 'gzip');
        res.setHeader('Vary', 'Accept-Encoding');
        res.setHeader('Content-Length', String(compressed.length));
        return res.send(compressed);
      } catch {
        return origJson(body);
      }
    }) as Response['json'];
    next();
  });

  const ADMIN_SESSION_SIGNING_KEY = crypto.randomBytes(32);

  const SHARED_MULTI_TENANT_SUFFIXES = new Set([
    'vercel.app',
    'onrender.com',
    'netlify.app',
    'pages.dev',
    'github.io',
    'herokuapp.com',
    'fly.dev',
    'run.app',
    'web.app',
    'firebaseapp.com',
  ]);

  function compileAllowedOriginPattern(rawPattern: string): RegExp | null {
    const trimmed = rawPattern.trim().replace(/\/+$/, '');
    if (!trimmed || trimmed === '*' || !trimmed.includes('*')) return null;
    try {
      const placeholder = trimmed.replace(/\*/g, 'wildlabel');
      const parsed = new URL(placeholder);
      if (parsed.protocol !== 'https:' || parsed.pathname !== '/' || parsed.search || parsed.hash) {
        return null;
      }
      const origWithoutScheme = trimmed.slice('https://'.length);
      const [hostPattern] = origWithoutScheme.split(':');
      if (!hostPattern || hostPattern === '*' || hostPattern.startsWith('*.')) {
        const bareDomain = hostPattern.startsWith('*.') ? hostPattern.slice(2).toLowerCase() : '';
        if (!bareDomain || !bareDomain.includes('.') || SHARED_MULTI_TENANT_SUFFIXES.has(bareDomain)) {
          return null;
        }
      }
      const escaped = trimmed.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[a-z0-9-]+');
      return new RegExp(`^${escaped}$`, 'i');
    } catch {
      return null;
    }
  }

  function normalizeAllowedOriginEntry(raw: string): string {
    const trimmed = raw.trim().replace(/\/+$/, '');
    if (!trimmed || trimmed === '*') return trimmed;
    if (!/^[a-z][a-z0-9+.-]*:/i.test(trimmed) && /^[a-z0-9*.-]+\.[a-z]{2,}(?::\d+)?$/i.test(trimmed)) {
      return `https://${trimmed}`;
    }
    return trimmed;
  }

  function getAllowedOrigins(): { exact: string[]; patterns: RegExp[] } {
    const exact = (process.env.ALLOWED_ORIGINS || '')
      .split(',')
      .map((o) => normalizeAllowedOriginEntry(o))
      .filter((o) => Boolean(o) && !o.includes('*'));
    const configuredUrls = [
      process.env.PUBLIC_APP_URL,
      process.env.APP_URL,
      process.env.VITE_APP_URL,
      process.env.VITE_PUBLIC_APP_URL,
    ];
    for (const raw of configuredUrls) {
      const sanitized = sanitizeConfiguredAppUrl(raw);
      if (sanitized && !exact.includes(sanitized)) {
        exact.push(sanitized);
      }
    }
    const patternSources = [
      ...(process.env.ALLOWED_ORIGIN_PATTERNS || '').split(','),
      ...(process.env.ALLOWED_ORIGINS || '').split(',').filter((o) => o.includes('*')),
    ].map((o) => normalizeAllowedOriginEntry(o));
    const patterns = patternSources
      .map((p) => compileAllowedOriginPattern(p))
      .filter((re): re is RegExp => Boolean(re));
    return { exact, patterns };
  }

  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    const origin = req.headers.origin;
    if (origin) {
      res.setHeader('Vary', 'Origin');
      const cleanOrigin = origin.replace(/\/+$/, '');
      const hostHeader = (req.get('x-forwarded-host') || req.get('host') || '').split(',')[0].trim();
      const protoHeader = (req.get('x-forwarded-proto') || req.protocol || 'http').split(',')[0].trim();
      const requestOrigin = hostHeader ? `${protoHeader}://${hostHeader}`.replace(/\/+$/, '') : '';
      const allowed = getAllowedOrigins();
      const isAllowed =
        Boolean(requestOrigin && cleanOrigin === requestOrigin) ||
        allowed.exact.includes(cleanOrigin) ||
        allowed.patterns.some((re) => re.test(cleanOrigin));
      if (isAllowed) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Access-Control-Allow-Credentials', 'true');
        res.setHeader(
          'Access-Control-Allow-Headers',
          'Content-Type, Authorization, X-Demo-Mode, X-Business-Id, X-Admin-Token, Idempotency-Key, X-Requested-With, Cache-Control, Pragma, Accept'
        );
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
        res.setHeader('Access-Control-Max-Age', '86400');
      }
    }
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  });

  app.use('/api', (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    next();
  });

  const UPLOAD_BASE_DIR = path.resolve(process.env.DATA_DIR?.trim() || os.tmpdir(), 'vv-uploads');
  const ALLOWED_IMAGE_MIME: Record<string, string> = {
    'image/jpeg': 'jpg',
    'image/jpg': 'jpg',
    'image/png': 'png',
    'image/webp': 'webp',
  };
  const publicRateBuckets = new Map<string, number[]>();

  function checkPublicRateLimit(key: string, maxPerMin: number): boolean {
    const now = Date.now();
    const cutoff = now - 60_000;
    const prev = (publicRateBuckets.get(key) || []).filter((ts) => ts > cutoff);
    if (prev.length >= maxPerMin) {
      publicRateBuckets.set(key, prev);
      return false;
    }
    prev.push(now);
    publicRateBuckets.set(key, prev);
    if (publicRateBuckets.size > 500) {
      for (const [k, list] of publicRateBuckets.entries()) {
        if (!list.some((ts) => ts > cutoff)) publicRateBuckets.delete(k);
      }
    }
    return true;
  }

  function sanitizeOptionalUrl(raw?: string): string | undefined {
    if (!raw) return undefined;
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    if (trimmed.startsWith('/')) return trimmed;
    // Safe compressed raster image data URL only (explicitly excludes SVG XSS vectors)
    if (
      trimmed.length <= 350_000 &&
      /^data:image\/(jpeg|jpg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(trimmed)
    ) {
      return trimmed;
    }
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        return trimmed;
      }
    } catch {
      return undefined;
    }
    return undefined;
  }

  function sanitizeAdditionalImages(raw?: unknown): string[] | undefined {
    if (!Array.isArray(raw)) return undefined;
    return raw
      .map((item) => (typeof item === 'string' ? sanitizeOptionalUrl(item) : undefined))
      .filter((x): x is string => Boolean(x))
      .slice(0, 5);
  }

  function getConfiguredAdminEmails(): Set<string> {
    return new Set(
      (process.env.ADMIN_EMAILS || '')
        .split(',')
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean)
    );
  }

  function createSignedAdminToken(actor: string): { adminToken: string; expiresAt: string } {
    const expMs = Date.now() + 8 * 60 * 60 * 1000;
    const payloadB64 = Buffer.from(JSON.stringify({ sub: actor, exp: expMs }), 'utf8').toString('base64url');
    const sig = crypto
      .createHmac('sha256', ADMIN_SESSION_SIGNING_KEY)
      .update(payloadB64)
      .digest('base64url');
    return {
      adminToken: `${payloadB64}.${sig}`,
      expiresAt: new Date(expMs).toISOString(),
    };
  }

  function verifySignedAdminToken(token: string): { actor: string } | null {
    const parts = token.split('.');
    if (parts.length !== 2) return null;
    const [payloadB64, sigB64] = parts;
    if (!payloadB64 || !sigB64) return null;
    const expectedSig = crypto
      .createHmac('sha256', ADMIN_SESSION_SIGNING_KEY)
      .update(payloadB64)
      .digest('base64url');
    const a = Buffer.from(sigB64, 'utf8');
    const b = Buffer.from(expectedSig, 'utf8');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return null;
    }
    try {
      const parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as {
        sub?: string;
        exp?: number;
      };
      if (!parsed.sub || !parsed.exp || parsed.exp <= Date.now()) return null;
      return { actor: parsed.sub };
    } catch {
      return null;
    }
  }

  async function verifyAdminAccess(req: Request, res: Response): Promise<{ actor: string } | null> {
    const tokenHeader = typeof req.headers['x-admin-token'] === 'string' ? req.headers['x-admin-token'].trim() : '';
    if (tokenHeader) {
      const verified = verifySignedAdminToken(tokenHeader);
      if (verified) return verified;
    }

    const adminEmails = getConfiguredAdminEmails();
    const authHeader = req.headers.authorization || '';
    if (authHeader.startsWith('Bearer ') && adminEmails.size > 0) {
      try {
        const authRes = await resolveAuthFn(req);
        if (authRes.user?.email && adminEmails.has(authRes.user.email.toLowerCase())) {
          return { actor: authRes.user.email };
        }
      } catch {
        // Fall through to admin token / 401 checks
      }
    }

    const passcodeSet = Boolean((process.env.ADMIN_SUPPORT_PASSCODE || '').trim());
    if (!passcodeSet && adminEmails.size === 0) {
      res.status(503).json({
        code: 'ADMIN_NOT_CONFIGURED',
        error: 'Support Admin Inbox requires ADMIN_SUPPORT_PASSCODE or ADMIN_EMAILS in server environment variables.',
      });
      return null;
    }

    res.status(401).json({
      code: 'ADMIN_AUTH_REQUIRED',
      error: 'Admin authentication required to inspect or manage support tickets.',
    });
    return null;
  }

  type WorkspaceContext =
    | { mode: 'demo'; user: null; businessId?: string }
    | { mode: 'supabase'; user: User; businessId?: string };

  async function resolveContext(req: Request, res: Response): Promise<WorkspaceContext | null> {
    const isDemoHeader = req.headers['x-demo-mode'] === 'true';
    const authHeader = req.headers.authorization || '';
    const requestedBizHeader =
      typeof req.headers['x-business-id'] === 'string'
        ? req.headers['x-business-id'].trim() || undefined
        : undefined;

    if (authHeader.startsWith('Bearer ')) {
      try {
        const authRes = await resolveAuthFn(req);
        if (!authRes.user) {
          res.status(401).json({
            code: authRes.errorCode || 'INVALID_SESSION',
            error: authRes.errorMessage || 'Invalid or expired authentication session. Please sign in again.',
          });
          return null;
        }
        return { mode: 'supabase', user: authRes.user, businessId: requestedBizHeader };
      } catch (err) {
        if (err instanceof WorkspaceServiceError) {
          res.status(err.statusCode).json({ code: err.code, error: err.message });
          return null;
        }
        res.status(500).json({
          code: 'AUTH_BRIDGE_ERROR',
          error: err instanceof Error ? err.message : 'Unable to verify authentication session.',
        });
        return null;
      }
    }

    if (isDemoHeader) {
      return { mode: 'demo', user: null };
    }

    res.status(401).json({
      code: 'AUTH_REQUIRED',
      error: 'Authentication required. Sign in with your account or switch to Demo Mode.',
    });
    return null;
  }

  function sendRouteError(res: Response, err: unknown, defaultStatus: number, fallbackMessage: string) {
    if (isForbiddenBusinessError(err)) {
      res.status(403).json({ code: err.code || 'FORBIDDEN_BUSINESS_ACCESS', error: err.message });
      return;
    }
    if (err instanceof WorkspaceServiceError) {
      res.status(err.statusCode).json({ code: err.code, error: err.message });
      return;
    }
    const availability = mapDatabaseAvailabilityError(err);
    if (availability) {
      res.status(availability.statusCode).json({
        code: availability.code,
        error: availability.message,
      });
      return;
    }
    const msg = err instanceof Error ? err.message : fallbackMessage;
    res.status(defaultStatus).json({
      error: msg,
    });
  }

  async function getSnapshotForContext(ctx: WorkspaceContext): Promise<BusinessWorkspaceSnapshot> {
    if (ctx.mode === 'demo') return getDemoWorkspaceSnapshot();
    return db.fetchWorkspaceSnapshot(ctx.user, ctx.businessId);
  }

  async function getProductsForContext(ctx: WorkspaceContext): Promise<ProductRecord[]> {
    if (ctx.mode === 'demo') return demoListProducts();
    if (hasCustomFetchSnapshotOnly) {
      const snap = await db.fetchWorkspaceSnapshot(ctx.user, ctx.businessId);
      return snap.products || [];
    }
    const ensured = await db.ensureUserBusiness(ctx.user, ctx.businessId);
    return db.dbListProductsForBusiness(ensured.business.id);
  }

  // TEMPORARY NETWORK DIAGNOSTIC — REMOVE AFTER VERIFICATION
  function probeIpInfo(url: string, family: 4 | 6): Promise<NetworkEgressProbePayload['outboundIpv4']> {
    return new Promise((resolve) => {
      const req = https.request(
        url,
        {
          method: 'GET',
          family,
          timeout: 4500,
          headers: {
            Accept: 'application/json',
            'User-Agent': 'vyapaarvoice-network-check/1.0',
          },
        },
        (resp) => {
          let raw = '';
          resp.setEncoding('utf8');
          resp.on('data', (chunk) => {
            if (raw.length < 8192) raw += chunk;
          });
          resp.on('end', () => {
            if (!resp.statusCode || resp.statusCode < 200 || resp.statusCode >= 300) {
              resolve({ reachable: false, error: `HTTP ${resp.statusCode || 'unknown'}` });
              return;
            }
            try {
              const p = JSON.parse(raw) as Record<string, unknown>;
              resolve({
                reachable: true,
                ip: typeof p.ip === 'string' ? p.ip : undefined,
                city: typeof p.city === 'string' ? p.city : undefined,
                region: typeof p.region === 'string' ? p.region : undefined,
                country: typeof p.country === 'string' ? p.country : undefined,
                loc: typeof p.loc === 'string' ? p.loc : undefined,
                org: typeof p.org === 'string' ? p.org : undefined,
                timezone: typeof p.timezone === 'string' ? p.timezone : undefined,
              });
            } catch {
              resolve({ reachable: false, error: 'Invalid GeoIP JSON response' });
            }
          });
        }
      );
      req.on('timeout', () => {
        req.destroy(new Error(`IPv${family} probe timed out`));
      });
      req.on('error', (err: NodeJS.ErrnoException) => {
        resolve({
          reachable: false,
          errorCode: err.code || undefined,
          error: err.message || `IPv${family} probe failed`,
        });
      });
      req.end();
    });
  }

  async function runDefaultNetworkEgressProbe(): Promise<
    Omit<NetworkEgressProbePayload, 'temporaryDiagnostic' | 'checkedAt' | 'authorizedAs'>
  > {
    const [dnsAll, ipv4, ipv6] = await Promise.all([
      dns.promises
        .lookup('generativelanguage.googleapis.com', { all: true })
        .catch((err: NodeJS.ErrnoException) => ({
          errorCode: err.code || undefined,
          error: err.message || 'DNS lookup failed',
        })),
      probeIpInfo('https://ipinfo.io/json', 4),
      probeIpInfo('https://v6.ipinfo.io/json', 6),
    ]);

    return {
      nodeVersion: process.version,
      dnsDefaultResultOrder: dns.getDefaultResultOrder(),
      geminiHostDns: Array.isArray(dnsAll)
        ? dnsAll.map((entry) => ({ address: entry.address, family: entry.family }))
        : dnsAll,
      outboundIpv4: ipv4,
      outboundIpv6: ipv6,
    };
  }

  app.get('/api/debug/network-egress', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const tokenHeader = typeof req.headers['x-admin-token'] === 'string' ? req.headers['x-admin-token'].trim() : '';
    const authHeader = req.headers.authorization || '';
    const isDemoHeader = req.headers['x-demo-mode'] === 'true';

    let authorizedAs: 'admin' | 'owner' | null = null;

    if (tokenHeader) {
      const verifiedAdmin = verifySignedAdminToken(tokenHeader);
      if (verifiedAdmin) {
        authorizedAs = 'admin';
      } else if (!authHeader.startsWith('Bearer ')) {
        res.status(401).json({
          code: 'ADMIN_AUTH_REQUIRED',
          error: 'Invalid or expired admin token.',
        });
        return;
      }
    }

    if (!authorizedAs && !authHeader.startsWith('Bearer ')) {
      if (isDemoHeader) {
        res.status(401).json({
          code: 'DEMO_MODE_REJECTED',
          error: 'Demo Mode cannot access server network diagnostics. Sign in as the business owner or administrator.',
        });
        return;
      }
      res.status(401).json({
        code: 'AUTH_REQUIRED',
        error: 'Authentication required. Sign in as the business owner or administrator.',
      });
      return;
    }

    if (!authorizedAs) {
      try {
        const authRes = await resolveAuthFn(req);
        if (!authRes.user) {
          res.status(401).json({
            code: authRes.errorCode || 'INVALID_SESSION',
            error: authRes.errorMessage || 'Invalid or expired authentication session. Please sign in again.',
          });
          return;
        }

        const adminEmails = getConfiguredAdminEmails();
        if (authRes.user.email && adminEmails.has(authRes.user.email.toLowerCase())) {
          authorizedAs = 'admin';
        } else {
          const requestedBizHeader =
            typeof req.headers['x-business-id'] === 'string'
              ? req.headers['x-business-id'].trim() || undefined
              : undefined;
          const ensured = await db.ensureUserBusiness(authRes.user, requestedBizHeader);
          const activeRole = ensured.authorizedBusinesses
            ?.find((b) => b.id === ensured.business.id)
            ?.role?.toLowerCase();
          const isOwner =
            ensured.business.ownerId === authRes.user.id ||
            activeRole === 'owner' ||
            activeRole === 'admin';
          if (!isOwner) {
            res.status(403).json({
              code: 'OWNER_OR_ADMIN_REQUIRED',
              error: 'Only the authenticated business owner or administrator can run network diagnostics.',
            });
            return;
          }
          authorizedAs = activeRole === 'admin' ? 'admin' : 'owner';
        }
      } catch (err) {
        if (isBusinessOnboardingRequiredError(err)) {
          res.status(403).json({
            code: 'OWNER_OR_ADMIN_REQUIRED',
            error: 'Complete business owner setup or sign in as administrator before running network diagnostics.',
          });
          return;
        }
        sendRouteError(res, err, 500, 'Network egress authorization failed.');
        return;
      }
    }

    try {
      const probeResult = await (options.probeNetworkEgress ?? runDefaultNetworkEgressProbe)();
      const payload: NetworkEgressProbePayload = {
        temporaryDiagnostic: true,
        checkedAt: new Date().toISOString(),
        authorizedAs,
        ...probeResult,
      };
      res.status(200).json(payload);
    } catch (err) {
      sendRouteError(res, err, 500, 'Network egress diagnostic failed.');
    }
  });

  // Health, readiness & system diagnostics (exposes booleans only, never secrets)
  app.get('/api/health', async (req, res) => {
    try {
      const refresh = req.query.refresh === '1' || req.query.refresh === 'true';
      const diagnostics = await (getDiagnosticsFn as (bypass?: boolean) => Promise<SystemDiagnostics>)(refresh);
      const hasBackendConfigError = /Invalid DB_BACKEND/i.test(diagnostics.schemaError || '');
      const isHealthy =
        diagnostics.activeDatabaseBackend === 'mongodb'
          ? Boolean(diagnostics.databaseReady)
          : !hasBackendConfigError;
      const statusCode = isHealthy ? 200 : 503;
      res.status(statusCode).json({
        status: diagnostics.databaseReady ? 'ok' : isHealthy ? 'degraded' : 'unavailable',
        service: 'vyapaarvoice',
        databaseBackend: diagnostics.activeDatabaseBackend || 'postgres',
        diagnostics,
      });
    } catch (err) {
      sendRouteError(res, err, 503, 'Health check failed.');
    }
  });

  app.get('/api/ready', async (req, res) => {
    try {
      const refresh = req.query.refresh === '1' || req.query.refresh === 'true';
      const diagnostics = await (getDiagnosticsFn as (bypass?: boolean) => Promise<SystemDiagnostics>)(refresh);
      const backend = diagnostics.activeDatabaseBackend || 'postgres';
      const hasBackendConfigError = /Invalid DB_BACKEND/i.test(diagnostics.schemaError || '');
      const configured = isDbConfiguredFn();
      const dbReady = Boolean(diagnostics.databaseReady) && !hasBackendConfigError;

      if (!configured || !dbReady) {
        res.status(503).json({
          ready: false,
          status: 'not_ready',
          service: 'vyapaarvoice',
          databaseBackend: backend,
          databaseConfigured: configured,
          databaseReady: false,
          reason: hasBackendConfigError
            ? 'Invalid database backend configuration.'
            : !configured
              ? `Active database backend "${backend}" is not configured.`
              : backend === 'mongodb'
                ? 'MongoDB connection is not ready.'
                : 'PostgreSQL database schema is not ready.',
          missingTablesCount: Array.isArray(diagnostics.missingTables) ? diagnostics.missingTables.length : 0,
          timestamp: new Date().toISOString(),
        });
        return;
      }

      res.status(200).json({
        ready: true,
        status: 'ready',
        service: 'vyapaarvoice',
        databaseBackend: backend,
        databaseConfigured: true,
        databaseReady: true,
        timestamp: new Date().toISOString(),
      });
    } catch (err) {
      res.status(503).json({
        ready: false,
        status: 'not_ready',
        service: 'vyapaarvoice',
        reason: err instanceof Error ? err.message : 'Database readiness probe failed.',
        timestamp: new Date().toISOString(),
      });
    }
  });

  app.get('/api/diagnostics', async (req, res) => {
    try {
      const refresh = req.query.refresh === '1' || req.query.refresh === 'true';
      res.json(await (getDiagnosticsFn as (bypass?: boolean) => Promise<SystemDiagnostics>)(refresh));
    } catch (err) {
      sendRouteError(res, err, 503, 'Diagnostics check failed.');
    }
  });

  // Public runtime configuration for Docker/container builds where client config is loaded at runtime
  app.get('/api/public-config', async (req, res) => {
    const diagnostics = await (getDiagnosticsFn as (bypass?: boolean) => Promise<SystemDiagnostics>)(false);
    const supabaseUrl = (process.env.VITE_SUPABASE_URL || process.env.SUPABASE_URL || '').trim();
    const supabaseAnonKey = (process.env.VITE_SUPABASE_ANON_KEY || process.env.SUPABASE_ANON_KEY || '').trim();
    const pushDiag = getPushDiagnostics();
    const publicStoreOrigin = resolvePublicStorefrontOrigin(req);
    res.json({
      appUrl: resolveCanonicalAppUrl(req),
      publicAppUrl: publicStoreOrigin.isPublicHost ? publicStoreOrigin.url : '',
      publicUrlSource: publicStoreOrigin.source,
      publicUrlReason: publicStoreOrigin.reason,
      supabaseUrl,
      supabaseAnonKey,
      supabaseConfigured: Boolean(supabaseUrl && supabaseAnonKey),
      googleAuthEnabled: diagnostics.googleAuthEnabled,
      geminiConfigured: diagnostics.geminiConfigured,
      adminSupportConfigured: Boolean(diagnostics.adminSupportConfigured),
      activeDatabaseBackend: diagnostics.activeDatabaseBackend,
      vapidPublicKey: getVapidPublicKey(),
      pushStatus: pushDiag.status,
    });
  });

  // Verifies whether PUBLIC_APP_URL (or deployed host) is externally accessible over HTTPS without an auth gate
  app.get('/api/public/url-status', async (req, res) => {
    try {
      const bypassCache = req.query.refresh === '1' || req.query.refresh === 'true';
      const result = await probePublicUrlFn(req, { bypassCache });
      res.json(result);
    } catch (err) {
      sendRouteError(res, err, 500, 'Unable to verify public storefront URL.');
    }
  });

  // Email + Password Registration without Verification Emails (uses Supabase Admin createUser with email_confirm: true)
  app.post('/api/auth/register', async (req, res) => {
    try {
      const body = (req.body || {}) as {
        ownerName?: string;
        email?: string;
        password?: string;
        mobileNumber?: string;
        businessName?: string;
        businessType?: string;
        businessLocation?: string;
        preferredLanguage?: string;
      };
      const result = await registerUserFn({
        ownerName: String(body.ownerName || ''),
        email: String(body.email || ''),
        password: String(body.password || ''),
        mobileNumber: body.mobileNumber ? String(body.mobileNumber) : '',
        businessName: body.businessName ? String(body.businessName) : '',
        businessType: body.businessType ? String(body.businessType) : 'Kirana & General Store',
        businessLocation: body.businessLocation ? String(body.businessLocation) : '',
        preferredLanguage: body.preferredLanguage ? String(body.preferredLanguage) : 'en',
      });
      res.status(201).json({
        user: {
          id: result.user.id,
          email: result.user.email,
        },
      });
    } catch (err) {
      sendRouteError(res, err, 400, 'Failed to register user account.');
    }
  });

  app.get('/api/setup/schema-sql', (_req, res) => {
    try {
      const sql1Path = path.join(rootDir, 'supabase', 'migrations', '001_initial_schema.sql');
      const sql2Path = path.join(rootDir, 'supabase', 'migrations', '002_storefront_orders_storage.sql');
      const sql3Path = path.join(rootDir, 'supabase', 'migrations', '003_card_cover_socials_image_source.sql');
      const sql4Path = path.join(rootDir, 'supabase', 'migrations', '004_smart_notifications_system.sql');
      const sql5Path = path.join(rootDir, 'supabase', 'migrations', '005_order_delivery_workflow.sql');
      const sql6Path = path.join(rootDir, 'supabase', 'migrations', '006_fix_order_status_and_invoice_sequence.sql');
      const sql7Path = path.join(rootDir, 'supabase', 'migrations', '007_atomic_create_sale.sql');
      let sql = fs.readFileSync(sql1Path, 'utf8');
      if (fs.existsSync(sql2Path)) {
        sql += `\n\n-- ======================================================\n-- Migration 002: Storefront Orders & Storage\n-- ======================================================\n\n${fs.readFileSync(sql2Path, 'utf8')}`;
      }
      if (fs.existsSync(sql3Path)) {
        sql += `\n\n-- ======================================================\n-- Migration 003: Card Cover, Social Links & Product Image Source\n-- ======================================================\n\n${fs.readFileSync(sql3Path, 'utf8')}`;
      }
      if (fs.existsSync(sql4Path)) {
        sql += `\n\n-- ======================================================\n-- Migration 004: Smart Notification & Alert System\n-- ======================================================\n\n${fs.readFileSync(sql4Path, 'utf8')}`;
      }
      if (fs.existsSync(sql5Path)) {
        sql += `\n\n-- ======================================================\n-- Migration 005: Delivery Completion Status & Order Indexes\n-- ======================================================\n\n${fs.readFileSync(sql5Path, 'utf8')}`;
      }
      if (fs.existsSync(sql6Path)) {
        sql += `\n\n-- ======================================================\n-- Migration 006: Order Status Constraint, Atomic RPCs & Invoice Sequence\n-- ======================================================\n\n${fs.readFileSync(sql6Path, 'utf8')}`;
      }
      if (fs.existsSync(sql7Path)) {
        sql += `\n\n-- ======================================================\n-- Migration 007: Transactional Atomic Sale Creation RPC\n-- ======================================================\n\n${fs.readFileSync(sql7Path, 'utf8')}`;
      }
      res.json({ sql });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Unable to read SQL migration file.' });
    }
  });

  // Image Upload / Local Fallback Serving / Asset Delete (Strict JPEG/PNG/WebP, 2MB max)
  app.post('/api/storage/upload', async (req, res) => {
    try {
      const ctx = await resolveContext(req, res);
      if (!ctx) return;
      const body = req.body as {
        kind?: 'product' | 'logo' | 'cover';
        mimeType?: string;
        fileBase64?: string;
        fileName?: string;
      };
      const kind = body.kind === 'logo' ? 'logo' : body.kind === 'cover' ? 'cover' : 'product';
      const rawMime = String(body.mimeType || '').trim().toLowerCase();
      const rawB64 = String(body.fileBase64 || '').trim();
      const dataUrlMatch = /^data:([^;]+);base64,(.+)$/i.exec(rawB64);
      const mimeType = rawMime || (dataUrlMatch ? dataUrlMatch[1].toLowerCase() : '');
      const base64Payload = dataUrlMatch ? dataUrlMatch[2] : rawB64;

      const ext = ALLOWED_IMAGE_MIME[mimeType];
      if (!ext) {
        res.status(400).json({
          code: 'INVALID_IMAGE_TYPE',
          error: 'Only JPEG, PNG, and WebP images are supported (SVG uploads are rejected for security).',
        });
        return;
      }
      if (!base64Payload) {
        res.status(400).json({ error: 'Image file data is required.' });
        return;
      }
      const buffer = Buffer.from(base64Payload, 'base64');
      if (buffer.length === 0) {
        res.status(400).json({ error: 'Uploaded image file is empty.' });
        return;
      }
      if (buffer.length > 2 * 1024 * 1024) {
        res.status(413).json({
          code: 'IMAGE_TOO_LARGE',
          error: 'Image size must be 2 MB or less.',
        });
        return;
      }

      const bizId =
        ctx.mode === 'demo'
          ? 'demo-business-001'
          : (await db.ensureUserBusiness(ctx.user, ctx.businessId)).business.id;
      const safeBizId = bizId.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64) || 'business';
      const generatedName = `${crypto.randomUUID()}.${ext}`;

      if (ctx.mode === 'supabase') {
        const admin = getSupabaseAdminClient();
        if (admin) {
          const bucket = kind === 'logo' || kind === 'cover' ? 'business-logos' : 'product-images';
          const objectPath = `${safeBizId}/${generatedName}`;
          try {
            const { error: upErr } = await admin.storage.from(bucket).upload(objectPath, buffer, {
              contentType: mimeType === 'image/jpg' ? 'image/jpeg' : mimeType,
              upsert: false,
            });
            if (upErr && /bucket not found/i.test(upErr.message)) {
              await admin.storage.createBucket(bucket, {
                public: true,
                fileSizeLimit: 2 * 1024 * 1024,
                allowedMimeTypes: ['image/jpeg', 'image/png', 'image/webp'],
              });
              const retry = await admin.storage.from(bucket).upload(objectPath, buffer, {
                contentType: mimeType === 'image/jpg' ? 'image/jpeg' : mimeType,
                upsert: false,
              });
              if (!retry.error) {
                const { data: pub } = admin.storage.from(bucket).getPublicUrl(objectPath);
                res.status(201).json({ url: pub.publicUrl, path: `${bucket}/${objectPath}`, storage: 'supabase' });
                return;
              }
            } else if (!upErr) {
              const { data: pub } = admin.storage.from(bucket).getPublicUrl(objectPath);
              res.status(201).json({ url: pub.publicUrl, path: `${bucket}/${objectPath}`, storage: 'supabase' });
              return;
            }
          } catch {
            // Fall through to local confined storage fallback when Supabase Storage is unreachable
          }
        }
      }

      const bizDir = path.resolve(UPLOAD_BASE_DIR, safeBizId);
      if (!bizDir.startsWith(UPLOAD_BASE_DIR + path.sep)) {
        res.status(400).json({ error: 'Invalid upload directory.' });
        return;
      }
      fs.mkdirSync(bizDir, { recursive: true });
      const targetPath = path.resolve(bizDir, generatedName);
      if (!targetPath.startsWith(bizDir + path.sep)) {
        res.status(400).json({ error: 'Invalid upload file path.' });
        return;
      }
      fs.writeFileSync(targetPath, buffer);
      res.status(201).json({
        url: `/api/storage/file/${safeBizId}/${generatedName}`,
        path: `${safeBizId}/${generatedName}`,
        storage: 'local',
      });
    } catch (err) {
      sendRouteError(res, err, 400, 'Failed to upload image.');
    }
  });

  app.get('/api/storage/file/:bizId/:fileName', (req, res) => {
    const bizId = String(req.params.bizId || '').trim();
    const fileName = String(req.params.fileName || '').trim();
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(bizId) || !/^[a-f0-9-]{8,64}\.(jpg|png|webp)$/.test(fileName)) {
      res.status(400).json({ error: 'Invalid asset path.' });
      return;
    }
    const baseDir = path.resolve(UPLOAD_BASE_DIR);
    const resolved = path.resolve(baseDir, bizId, fileName);
    if (!resolved.startsWith(baseDir + path.sep) || !fs.existsSync(resolved)) {
      res.status(404).json({ error: 'Asset not found.' });
      return;
    }
    const ext = path.extname(fileName).toLowerCase();
    const contentType = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
    res.setHeader('Content-Type', contentType);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.sendFile(resolved);
  });

  app.delete('/api/storage/asset', async (req, res) => {
    try {
      const ctx = await resolveContext(req, res);
      if (!ctx) return;
      const body = req.body as { path?: string; url?: string };
      const rawRef = String(body.path || body.url || '').trim();
      if (!rawRef) {
        res.status(400).json({ error: 'Asset path or URL is required.' });
        return;
      }

      const bizId =
        ctx.mode === 'demo'
          ? 'demo-business-001'
          : (await db.ensureUserBusiness(ctx.user, ctx.businessId)).business.id;
      const safeBizId = bizId.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64) || 'business';

      // Handle local /api/storage/file/:bizId/:fileName or :bizId/:fileName
      const localMatch = /(?:^\/api\/storage\/file\/|^)([A-Za-z0-9_-]{1,64})\/([a-f0-9-]{8,64}\.(?:jpg|png|webp))$/.exec(
        rawRef
      );
      if (localMatch) {
        const [, refBizId, fileName] = localMatch;
        if (refBizId !== safeBizId) {
          res.status(403).json({ code: 'FORBIDDEN_ASSET_DELETE', error: 'You cannot delete another business asset.' });
          return;
        }
        const resolved = path.resolve(UPLOAD_BASE_DIR, refBizId, fileName);
        if (resolved.startsWith(UPLOAD_BASE_DIR + path.sep) && fs.existsSync(resolved)) {
          fs.unlinkSync(resolved);
        }
        res.json({ deleted: true });
        return;
      }

      // Handle Supabase storage ref (<bucket>/<bizId>/<file>) or public URL
      const supaMatch = /(product-images|business-logos)\/([^/]+)\/([a-f0-9-]{8,64}\.(?:jpg|png|webp))/.exec(rawRef);
      if (supaMatch) {
        const [, bucket, refBizId, fileName] = supaMatch;
        if (refBizId !== safeBizId) {
          res.status(403).json({ code: 'FORBIDDEN_ASSET_DELETE', error: 'You cannot delete another business asset.' });
          return;
        }
        const admin = getSupabaseAdminClient();
        if (admin) {
          await admin.storage.from(bucket).remove([`${refBizId}/${fileName}`]);
        }
        res.json({ deleted: true });
        return;
      }

      res.status(400).json({ error: 'Unrecognized asset reference.' });
    } catch (err) {
      sendRouteError(res, err, 400, 'Failed to delete asset.');
    }
  });

  // Public Mini Storefront / Digital Business Card endpoint (published or 503 temporarily unavailable)
  app.get('/api/public/store/:slug', async (req, res) => {
    try {
      const slug = String(req.params.slug || '').trim();
      if (!slug) {
        res.status(400).json({ error: 'Store slug is required.' });
        return;
      }
      const dbStore = await db.dbFetchPublicStorefront(slug);
      if (dbStore) {
        if ('unavailable' in dbStore && dbStore.unavailable) {
          res.status(503).json({
            code: 'STORE_UNAVAILABLE',
            unavailable: true,
            business: dbStore.business,
            error: 'This shop is temporarily unavailable for online orders.',
          });
          return;
        }
        res.json(dbStore);
        return;
      }
      const demoStore = getDemoPublicStorefront(slug);
      if (demoStore) {
        if ('unavailable' in demoStore && demoStore.unavailable) {
          res.status(503).json({
            code: 'STORE_UNAVAILABLE',
            unavailable: true,
            business: demoStore.business,
            error: 'This shop is temporarily unavailable for online orders.',
          });
          return;
        }
        res.json(demoStore);
        return;
      }
      res.status(404).json({
        code: 'STORE_NOT_FOUND',
        error: 'Published storefront not found for this link.',
      });
    } catch (err) {
      sendRouteError(res, err, 500, 'Unable to load public storefront.');
    }
  });

  // Private Owner Storefront Preview endpoint (authenticated owner/member only; never auto-publishes Draft stores)
  app.get('/api/storefront/preview/:slug', async (req, res) => {
    try {
      const ctx = await resolveContext(req, res);
      if (!ctx) return;
      const slug = String(req.params.slug || '').trim();
      if (!slug) {
        res.status(400).json({ error: 'Store slug is required.' });
        return;
      }

      const previewPayload =
        ctx.mode === 'demo'
          ? getDemoOwnerStorefrontPreview(slug)
          : await db.dbFetchOwnerStorefrontPreview(ctx.user, slug, ctx.businessId);

      if (!previewPayload) {
        res.status(404).json({
          code: 'STORE_NOT_FOUND',
          error: 'Storefront preview not found for this workspace.',
        });
        return;
      }

      res.json(previewPayload);
    } catch (err) {
      if (isBusinessOnboardingRequiredError(err)) {
        res.status(403).json({
          code: 'FORBIDDEN_BUSINESS_ACCESS',
          error: 'Complete your business profile before previewing your storefront.',
        });
        return;
      }
      sendRouteError(res, err, 500, 'Unable to load private storefront preview.');
    }
  });

  // Public Storefront Order Placement (Server-side authoritative prices + stock validation)
  app.post('/api/public/store/:slug/orders', async (req, res) => {
    try {
      const clientKey = `order:${req.ip || 'unknown'}`;
      if (!checkPublicRateLimit(clientKey, 30)) {
        res.status(429).json({
          code: 'RATE_LIMITED',
          error: 'Too many order requests. Please wait a minute and try again.',
        });
        return;
      }
      const slug = String(req.params.slug || '').trim();
      if (!slug) {
        res.status(400).json({ error: 'Store slug is required.' });
        return;
      }
      const body = req.body as {
        customerName?: string;
        customerPhone?: string;
        customerEmail?: string;
        customerAddress?: string;
        landmark?: string;
        fulfillmentType?: 'pickup' | 'delivery';
        paymentMethod?: 'cash_on_pickup' | 'pay_at_store' | 'cash_on_delivery' | 'online';
        notes?: string;
        idempotencyKey?: string;
        items?: Array<{ productId: string; quantity: number }>;
      };
      const customerName = String(body.customerName || '').trim();
      const customerPhone = String(body.customerPhone || '').trim();
      const customerEmail = String(body.customerEmail || '').trim();
      const phoneDigits = customerPhone.replace(/\D/g, '');
      if (customerName.length < 2) {
        res.status(400).json({ error: 'Please enter your full name.' });
        return;
      }
      if (phoneDigits.length < 6 || phoneDigits.length > 15) {
        res.status(400).json({ error: 'Please enter a valid mobile number (6 to 15 digits).' });
        return;
      }
      if (customerEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(customerEmail)) {
        res.status(400).json({ error: 'Please enter a valid email address.' });
        return;
      }
      if (body.paymentMethod === 'online') {
        res.status(400).json({
          code: 'ONLINE_PAYMENT_UNAVAILABLE',
          error: 'Online payment gateway is not configured for this store. Please choose Cash on Delivery or Pay at Store.',
        });
        return;
      }
      if (!Array.isArray(body.items) || body.items.length === 0) {
        res.status(400).json({ error: 'Add at least one item to your cart before ordering.' });
        return;
      }
      const fulfillmentType: 'pickup' | 'delivery' =
        body.fulfillmentType === 'delivery' ? 'delivery' : 'pickup';
      const paymentMethod: 'cash_on_pickup' | 'pay_at_store' | 'cash_on_delivery' =
        body.paymentMethod === 'cash_on_delivery' || body.paymentMethod === 'pay_at_store'
          ? body.paymentMethod
          : fulfillmentType === 'delivery'
            ? 'cash_on_delivery'
            : 'cash_on_pickup';

      const payload = {
        customerName,
        customerPhone,
        customerEmail,
        customerAddress: String(body.customerAddress || '').trim(),
        landmark: String(body.landmark || '').trim(),
        fulfillmentType,
        paymentMethod,
        notes: String(body.notes || '').trim(),
        idempotencyKey: extractIdempotencyKey(req, body),
        items: body.items.map((i) => ({ productId: String(i.productId || ''), quantity: Number(i.quantity || 0) })),
      };

      const dbOrder = await db.dbCreatePublicStorefrontOrder(slug, payload);
      if (dbOrder) {
        let shopName = 'VyapaarVoice Store';
        let updatedProducts: ProductRecord[] | undefined;
        let previousProducts: ProductRecord[] | undefined;
        try {
          const [sf, bizProducts] = await Promise.all([
            db.dbFetchPublicStorefront(slug).catch(() => null),
            db.dbListProductsForBusiness(dbOrder.businessId).catch(() => []),
          ]);
          if (sf && 'business' in sf) shopName = sf.business.name;
          const isFreshOrder =
            !payload.idempotencyKey || Math.abs(Date.now() - Date.parse(dbOrder.createdAt)) < 15_000;
          if (isFreshOrder && bizProducts.length > 0) {
            const orderedQtyMap = new Map<string, number>();
            for (const item of dbOrder.items) {
              if (item.productId) {
                orderedQtyMap.set(
                  item.productId,
                  (orderedQtyMap.get(item.productId) || 0) + Number(item.quantity || 0)
                );
              }
            }
            updatedProducts = bizProducts;
            previousProducts = bizProducts.map((p) => {
              const deducted = orderedQtyMap.get(p.id) || 0;
              return deducted > 0 ? { ...p, availableStock: Number(p.availableStock) + deducted } : p;
            });
          }
        } catch {
          // ignore non-critical notification enrichment errors
        }
        await notifHub
          .notifyOrderCreated({
            mode: 'supabase',
            order: dbOrder,
            businessName: shopName,
            updatedProducts,
            previousProducts,
          })
          .catch(() => {});
        res.status(201).json({ order: dbOrder });
        return;
      }
      const prevDemoProducts = [...getDemoWorkspaceSnapshot().products];
      const demoOrder = demoCreatePublicStorefrontOrder(slug, payload);
      if (demoOrder) {
        const updatedDemoSnap = getDemoWorkspaceSnapshot();
        await notifHub
          .notifyOrderCreated({
            mode: 'demo',
            order: demoOrder,
            businessName: updatedDemoSnap.business.name,
            updatedSnapshot: updatedDemoSnap,
            previousProducts: prevDemoProducts,
          })
          .catch(() => {});
        res.status(201).json({ order: demoOrder });
        return;
      }
      res.status(404).json({ code: 'STORE_NOT_FOUND', error: 'Published storefront not found for this link.' });
    } catch (err) {
      if (err instanceof Error && /currently unavailable/i.test(err.message)) {
        res.status(503).json({ code: 'STORE_UNAVAILABLE', error: err.message });
        return;
      }
      sendRouteError(res, err, 400, 'Unable to place online order.');
    }
  });

  // Public Storefront Isolated Order Status Tracking (Order Code + Token or Phone Verification)
  app.get('/api/public/store/:slug/orders/:orderCode', async (req, res) => {
    try {
      const clientKey = `track:${req.ip || 'unknown'}`;
      if (!checkPublicRateLimit(clientKey, 60)) {
        res.status(429).json({
          code: 'RATE_LIMITED',
          error: 'Too many tracking requests. Please wait a minute and try again.',
        });
        return;
      }
      const slug = String(req.params.slug || '').trim();
      const orderCode = String(req.params.orderCode || '').trim();
      const phone = String(req.query.phone || '').trim();
      const token = String(req.query.token || '').trim();
      if (!slug || !orderCode || (!token && phone.replace(/\D/g, '').length < 4)) {
        res.status(400).json({ error: 'Provide order code and either your tracking token or at least 4 digits of your phone number.' });
        return;
      }
      const dbStatus = await db.dbFetchPublicStorefrontOrderStatus(slug, orderCode, phone, token);
      if (dbStatus) {
        res.json({ order: dbStatus });
        return;
      }
      const demoStatus = demoFetchPublicStorefrontOrderStatus(slug, orderCode, phone, token);
      if (demoStatus) {
        res.json({ order: demoStatus });
        return;
      }
      res.status(404).json({ error: 'No matching order found for that order code and verification details.' });
    } catch (err) {
      sendRouteError(res, err, 500, 'Unable to track order.');
    }
  });

  // Workspace Snapshot
  app.get('/api/workspace', async (req, res) => {
    try {
      const ctx = await resolveContext(req, res);
      if (!ctx) return;
      const snapshot = await getSnapshotForContext(ctx);
      res.json({ success: true, snapshot });
    } catch (err) {
      if (isBusinessOnboardingRequiredError(err)) {
        res.json({
          success: true,
          needsBusinessSetup: true,
          suggestedProfile: err.suggestedProfile,
        });
        return;
      }
      sendRouteError(res, err, 500, 'Failed to load workspace.');
    }
  });

  // Complete Business Setup (First-time Google OAuth onboarding or incomplete-profile recovery)
  app.post('/api/business/setup', async (req, res) => {
    try {
      const ctx = await resolveContext(req, res);
      if (!ctx) return;
      if (ctx.mode === 'demo') {
        res.json({ snapshot: getDemoWorkspaceSnapshot() });
        return;
      }
      const { ownerName, mobileNumber, businessName, businessType, businessLocation, preferredLanguage } = req.body as {
        ownerName?: string;
        mobileNumber?: string;
        businessName?: string;
        businessType?: string;
        businessLocation?: string;
        preferredLanguage?: LanguageCode;
      };
      if (!ownerName?.trim() || !businessName?.trim() || !businessLocation?.trim()) {
        res.status(400).json({ error: 'Owner name, business name, and location are required.' });
        return;
      }
      const snapshot = await db.dbCompleteBusinessSetup(ctx.user, {
        ownerName: ownerName.trim(),
        mobileNumber: (mobileNumber || '').trim(),
        businessName: businessName.trim(),
        businessType: (businessType || 'Kirana & General Store').trim(),
        businessLocation: businessLocation.trim(),
        preferredLanguage,
      });
      res.status(201).json({ snapshot });
    } catch (err) {
      sendRouteError(res, err, 400, 'Failed to complete business setup.');
    }
  });

  // Update Business Profile & Preferences
  app.patch('/api/business', async (req, res) => {
    try {
      const ctx = await resolveContext(req, res);
      if (!ctx) return;
      const patch = req.body as Record<string, unknown>;
      const snapshot =
        ctx.mode === 'demo'
          ? demoUpdateBusiness(patch)
          : await db.dbUpdateBusiness(ctx.user, patch, ctx.businessId);
      res.json({ snapshot });
    } catch (err) {
      sendRouteError(res, err, 500, 'Failed to update business profile.');
    }
  });

  // Sales CRUD
  app.post('/api/sales', async (req, res) => {
    try {
      const ctx = await resolveContext(req, res);
      if (!ctx) return;
      const body = req.body as CreateSaleInput;
      if (!Array.isArray(body.items) || body.items.length === 0) {
        res.status(400).json({ error: 'At least one item line is required to create a sale.' });
        return;
      }
      if (body.paymentMode === 'Udhaar' && !body.customerId && !body.customerName?.trim()) {
        res.status(400).json({ error: 'Customer name or selection is required for Udhaar sales.' });
        return;
      }
      const idempotencyKey = extractIdempotencyKey(req, body as { idempotencyKey?: unknown });
      const payload: CreateSaleInput = idempotencyKey ? { ...body, idempotencyKey } : body;
      const previousProducts = await getProductsForContext(ctx).catch(() => []);
      const snapshot =
        ctx.mode === 'demo'
          ? demoCreateSale(payload).snapshot
          : await db.dbCreateSale(ctx.user, payload, ctx.businessId);
      await notifHub
        .notifySaleCreated({
          mode: ctx.mode,
          previousProducts,
          snapshot,
          fallbackUserId: ctx.mode === 'supabase' ? ctx.user.id : undefined,
        })
        .catch(() => {});
      await notifHub
        .notifyHighSeverityAccountingIssues({
          mode: ctx.mode,
          snapshot,
          fallbackUserId: ctx.mode === 'supabase' ? ctx.user.id : undefined,
        })
        .catch(() => {});
      res.status(201).json({ snapshot });
    } catch (err) {
      sendRouteError(res, err, 400, 'Failed to record sale.');
    }
  });

  app.post('/api/sales/:id/cancel', async (req, res) => {
    try {
      const ctx = await resolveContext(req, res);
      if (!ctx) return;
      const previousProducts = await getProductsForContext(ctx).catch(() => []);
      const snapshot =
        ctx.mode === 'demo'
          ? demoCancelSale(req.params.id)
          : await db.dbCancelSale(ctx.user, req.params.id, ctx.businessId);
      if (!snapshot) {
        res.status(404).json({ error: 'Sale invoice not found or already cancelled.' });
        return;
      }
      await notifHub
        .notifySaleCancelled({
          mode: ctx.mode,
          snapshot,
          saleId: req.params.id,
          previousProducts,
          fallbackUserId: ctx.mode === 'supabase' ? ctx.user.id : undefined,
        })
        .catch(() => {});
      res.json({ snapshot });
    } catch (err) {
      sendRouteError(res, err, 500, 'Failed to cancel sale.');
    }
  });

  app.post('/api/sales/:id/return', async (req, res) => {
    try {
      const ctx = await resolveContext(req, res);
      if (!ctx) return;
      const body = req.body as {
        saleItemId: string;
        returnedQuantity: number;
        refundMode: 'Cash' | 'UPI' | 'CreditAdjustment';
        reason?: string;
        idempotencyKey?: string;
      };
      const { saleItemId, returnedQuantity, refundMode, reason } = body;
      if (!saleItemId || !returnedQuantity || Number(returnedQuantity) <= 0) {
        res.status(400).json({ error: 'Valid invoice line item and positive return quantity are required.' });
        return;
      }
      const idempotencyKey = extractIdempotencyKey(req, body);
      const payload = {
        saleId: req.params.id,
        saleItemId,
        returnedQuantity: Number(returnedQuantity),
        refundMode: refundMode || 'Cash',
        reason: reason || '',
        ...(idempotencyKey ? { idempotencyKey } : {}),
      };
      const previousProducts = await getProductsForContext(ctx).catch(() => []);
      const snapshot =
        ctx.mode === 'demo'
          ? demoRecordSalesReturn(payload).snapshot
          : await db.dbRecordSalesReturn(ctx.user, payload, ctx.businessId);
      await notifHub
        .notifySalesReturn({
          mode: ctx.mode,
          snapshot,
          previousProducts,
          fallbackUserId: ctx.mode === 'supabase' ? ctx.user.id : undefined,
        })
        .catch(() => {});
      res.status(201).json({ snapshot });
    } catch (err) {
      sendRouteError(res, err, 400, 'Failed to process sales return.');
    }
  });

  // Expenses CRUD
  app.post('/api/expenses', async (req, res) => {
    try {
      const ctx = await resolveContext(req, res);
      if (!ctx) return;
      const body = req.body as {
        title: string;
        category?: string;
        amount: number;
        paymentMode?: 'Cash' | 'UPI' | 'Bank';
        expenseDate?: string;
        notes?: string;
        idempotencyKey?: string;
      };
      const { title, category, amount, paymentMode, expenseDate, notes } = body;
      if (!title?.trim() || !amount || Number(amount) <= 0) {
        res.status(400).json({ error: 'Expense title and positive amount are required.' });
        return;
      }
      const idempotencyKey = extractIdempotencyKey(req, body);
      const payload = {
        title,
        category: category || 'Operating Expense',
        amount: Number(amount),
        paymentMode: paymentMode || 'Cash',
        expenseDate,
        notes,
        source: 'manual' as const,
        ...(idempotencyKey ? { idempotencyKey } : {}),
      };
      const snapshot =
        ctx.mode === 'demo'
          ? demoCreateExpense(payload).snapshot
          : await db.dbCreateExpense(ctx.user, payload, ctx.businessId);
      await notifHub
        .notifyExpenseCreated({
          mode: ctx.mode,
          snapshot,
          fallbackUserId: ctx.mode === 'supabase' ? ctx.user.id : undefined,
        })
        .catch(() => {});
      res.status(201).json({ snapshot });
    } catch (err) {
      sendRouteError(res, err, 400, 'Failed to record expense.');
    }
  });

  app.delete('/api/expenses/:id', async (req, res) => {
    try {
      const ctx = await resolveContext(req, res);
      if (!ctx) return;
      const snapshot =
        ctx.mode === 'demo'
          ? demoDeleteExpense(req.params.id)
          : await db.dbDeleteExpense(ctx.user, req.params.id, ctx.businessId);
      if (!snapshot) {
        res.status(404).json({ error: 'Expense record not found.' });
        return;
      }
      await notifHub
        .notifyExpenseCancelled({
          mode: ctx.mode,
          snapshot,
          expenseId: req.params.id,
          fallbackUserId: ctx.mode === 'supabase' ? ctx.user.id : undefined,
        })
        .catch(() => {});
      res.json({ snapshot });
    } catch (err) {
      sendRouteError(res, err, 500, 'Failed to cancel expense.');
    }
  });

  // Customers, Udhaar & Payments
  app.post('/api/customers', async (req, res) => {
    try {
      const ctx = await resolveContext(req, res);
      if (!ctx) return;
      const { id, name, phone, address, notes } = req.body as {
        id?: string;
        name: string;
        phone?: string;
        address?: string;
        notes?: string;
      };
      if (!name?.trim()) {
        res.status(400).json({ error: 'Customer name is required.' });
        return;
      }
      const snapshot =
        ctx.mode === 'demo'
          ? demoUpsertCustomer({ id, name, phone, address, notes }).snapshot
          : await db.dbUpsertCustomer(ctx.user, { id, name, phone, address, notes }, ctx.businessId);
      await notifHub
        .notifyCustomerSaved({
          mode: ctx.mode,
          snapshot,
          isNew: !id,
          fallbackUserId: ctx.mode === 'supabase' ? ctx.user.id : undefined,
        })
        .catch(() => {});
      res.status(201).json({ snapshot });
    } catch (err) {
      sendRouteError(res, err, 400, 'Failed to save customer.');
    }
  });

  app.post('/api/credit', async (req, res) => {
    try {
      const ctx = await resolveContext(req, res);
      if (!ctx) return;
      const body = req.body as {
        customerId?: string;
        customerName: string;
        phone?: string;
        entryType?: 'credit_given' | 'adjustment';
        amount: number;
        note?: string;
        createSale?: boolean;
        idempotencyKey?: string;
      };
      const { customerId, customerName, phone, entryType, amount, note, createSale } = body;
      if (!customerName?.trim() || !amount || Number(amount) <= 0) {
        res.status(400).json({ error: 'Customer name and positive Rupee amount are required.' });
        return;
      }
      const idempotencyKey = extractIdempotencyKey(req, body);
      const payload = {
        customerId,
        customerName,
        phone,
        entryType,
        amount: Number(amount),
        note,
        createSale,
        source: 'manual' as const,
        ...(idempotencyKey ? { idempotencyKey } : {}),
      };
      const snapshot =
        ctx.mode === 'demo'
          ? demoRecordCredit(payload).snapshot
          : await db.dbRecordCredit(ctx.user, payload, ctx.businessId);
      await notifHub
        .notifyCreditRecorded({
          mode: ctx.mode,
          snapshot,
          customerName,
          fallbackUserId: ctx.mode === 'supabase' ? ctx.user.id : undefined,
        })
        .catch(() => {});
      res.status(201).json({ snapshot });
    } catch (err) {
      sendRouteError(res, err, 400, 'Failed to record credit.');
    }
  });

  app.post('/api/payments', async (req, res) => {
    try {
      const ctx = await resolveContext(req, res);
      if (!ctx) return;
      const body = req.body as {
        customerId?: string;
        customerName?: string;
        saleId?: string;
        amount: number;
        paymentMode?: 'Cash' | 'UPI' | 'Bank';
        paymentDate?: string;
        referenceNumber?: string;
        note?: string;
        idempotencyKey?: string;
      };
      const { customerId, customerName, saleId, amount, paymentMode, paymentDate, referenceNumber, note } = body;
      if (!amount || Number(amount) <= 0) {
        res.status(400).json({ error: 'Positive payment amount is required.' });
        return;
      }
      const idempotencyKey = extractIdempotencyKey(req, body);
      const payload = {
        customerId,
        customerName,
        saleId,
        amount: Number(amount),
        paymentMode: paymentMode || 'Cash',
        paymentDate,
        referenceNumber,
        note,
        source: 'manual' as const,
        ...(idempotencyKey ? { idempotencyKey } : {}),
      };
      const snapshot =
        ctx.mode === 'demo'
          ? demoRecordPayment(payload).snapshot
          : await db.dbRecordPayment(ctx.user, payload, ctx.businessId);
      await notifHub
        .notifyPaymentRecorded({
          mode: ctx.mode,
          snapshot,
          customerName,
          fallbackUserId: ctx.mode === 'supabase' ? ctx.user.id : undefined,
        })
        .catch(() => {});
      res.status(201).json({ snapshot });
    } catch (err) {
      sendRouteError(res, err, 400, 'Failed to record payment.');
    }
  });

  // Inventory Products & Stock Movements
  app.post('/api/products', async (req, res) => {
    try {
      const ctx = await resolveContext(req, res);
      if (!ctx) return;
      const {
        id,
        name,
        brand,
        sku,
        barcode,
        category,
        unit,
        purchasePrice,
        sellingPrice,
        originalPrice,
        availableStock,
        minStockLevel,
        description,
        imageUrl,
        imageSource,
        additionalImages,
        showInStorefront,
        availableForOrdering,
        isActive,
        mode,
      } = req.body as {
        id?: string;
        name: string;
        brand?: string;
        sku?: string;
        barcode?: string;
        category?: string;
        unit?: string;
        purchasePrice?: number;
        sellingPrice?: number;
        originalPrice?: number;
        availableStock: number;
        minStockLevel?: number;
        description?: string;
        imageUrl?: string;
        imageSource?: 'uploaded' | 'library' | 'ai_illustration' | 'placeholder';
        additionalImages?: string[];
        showInStorefront?: boolean;
        availableForOrdering?: boolean;
        isActive?: boolean;
        mode?: 'set' | 'add' | 'subtract';
      };
      if (!name?.trim() || availableStock === undefined || Number(availableStock) < 0) {
        res.status(400).json({ error: 'Product name and non-negative stock quantity are required.' });
        return;
      }
      const cleanAdditionalImages = sanitizeAdditionalImages(additionalImages);
      const cleanImageUrl = imageUrl !== undefined ? sanitizeOptionalUrl(imageUrl) ?? '' : undefined;
      const validImageSources = new Set(['uploaded', 'library', 'ai_illustration', 'placeholder']);
      let cleanImageSource =
        imageSource && validImageSources.has(imageSource)
          ? imageSource
          : cleanImageUrl !== undefined
            ? cleanImageUrl
              ? cleanImageUrl.startsWith('/product-library/')
                ? ('library' as const)
                : ('uploaded' as const)
              : ('placeholder' as const)
            : undefined;
      let effectiveImageUrl = cleanImageUrl;
      if (cleanAdditionalImages && cleanAdditionalImages.length > 0) {
        const resolved = resolveProductPrimaryImage({
          imageUrl: cleanImageUrl || undefined,
          imageSource: cleanImageSource,
          additionalImages: cleanAdditionalImages,
        });
        if (
          resolved.url &&
          (!cleanImageUrl ||
            cleanImageSource === 'placeholder' ||
            (resolved.source === 'uploaded' && cleanImageSource !== 'uploaded'))
        ) {
          effectiveImageUrl = resolved.url;
          cleanImageSource = resolved.source;
        }
      }
      const payload = {
        id,
        name,
        brand: brand?.trim() || undefined,
        sku: sku?.trim() || undefined,
        barcode: barcode?.trim() || undefined,
        category,
        unit,
        purchasePrice: purchasePrice !== undefined ? Number(purchasePrice) : undefined,
        sellingPrice: sellingPrice !== undefined ? Number(sellingPrice) : undefined,
        originalPrice: originalPrice !== undefined ? Number(originalPrice) : undefined,
        availableStock: Number(availableStock),
        minStockLevel: minStockLevel !== undefined ? Number(minStockLevel) : undefined,
        description: description?.trim() || undefined,
        imageUrl: effectiveImageUrl,
        imageSource: cleanImageSource,
        additionalImages: cleanAdditionalImages,
        showInStorefront: typeof showInStorefront === 'boolean' ? showInStorefront : undefined,
        availableForOrdering: typeof availableForOrdering === 'boolean' ? availableForOrdering : undefined,
        isActive: typeof isActive === 'boolean' ? isActive : undefined,
        mode,
      };
      const previousProducts = await getProductsForContext(ctx).catch(() => []);
      const snapshot =
        ctx.mode === 'demo'
          ? demoUpsertProduct(payload).snapshot
          : await db.dbUpsertProduct(ctx.user, payload, ctx.businessId);
      await notifHub
        .evaluateProductStockNotifications({
          mode: ctx.mode,
          previousProducts,
          snapshot,
          fallbackUserId: ctx.mode === 'supabase' ? ctx.user.id : undefined,
        })
        .catch(() => {});
      res.status(201).json({ snapshot });
    } catch (err) {
      sendRouteError(res, err, 400, 'Failed to save product.');
    }
  });

  // Automatic Product-Image Assistance (curated library match + optional non-blocking Gemini illustration)
  app.post('/api/products/image-assist', async (req, res) => {
    try {
      const ctx = await resolveContext(req, res);
      if (!ctx) return;
      const body = (req.body || {}) as {
        productName?: string;
        category?: string;
        useAi?: boolean;
      };
      const productName = String(body.productName || '').trim();
      const category = String(body.category || '').trim();
      if (!productName) {
        res.status(400).json({ error: 'Product name is required to suggest an image.' });
        return;
      }

      const suggestion = suggestLibraryProductImage(productName, category);
      let aiPreview: { imageUrl: string; modelUsed: string; imageSource: 'ai_illustration' } | null = null;
      let aiNotice: string | undefined;

      if (body.useAi) {
        const generated = await generateProductIllustrationWithGemini(productName, category);
        if (generated) {
          aiPreview = {
            imageUrl: generated.imageUrl,
            modelUsed: generated.modelUsed,
            imageSource: 'ai_illustration',
          };
        } else {
          aiNotice =
            'Optional AI illustration preview is currently unavailable; using curated store illustration instead.';
        }
      }

      res.json({
        suggestion: {
          ...suggestion,
          imageSource: 'library' as const,
        },
        library: PRODUCT_IMAGE_LIBRARY,
        aiPreview,
        aiNotice,
        disclaimer: 'Illustrative preview image — upload an actual product photo anytime for real packaging.',
      });
    } catch (err) {
      sendRouteError(res, err, 400, 'Unable to suggest product image.');
    }
  });

  app.post('/api/products/import/scan-bill', async (req, res) => {
    try {
      const ctx = await resolveContext(req, res);
      if (!ctx) return;
      const { fileBase64, mimeType, language } = req.body as {
        fileBase64?: string;
        mimeType?: string;
        language?: LanguageCode;
      };
      if (!fileBase64) {
        res.status(400).json({ error: 'Purchase bill image or PDF data is required.' });
        return;
      }
      const lang: LanguageCode = language && VALID_LANGS.includes(language) ? language : 'en';
      const parsed = await parsePurchaseBillWithGemini(fileBase64, mimeType || 'image/jpeg', lang);
      res.json({ parsed });
    } catch (err) {
      const status = err instanceof GeminiApiError ? err.statusCode : 500;
      const code = err instanceof GeminiApiError ? err.code : undefined;
      res.status(status).json({
        ...(code ? { code } : {}),
        error: err instanceof Error ? err.message : 'Bill scanning failed.',
      });
    }
  });

  app.post('/api/products/import/voice-parse', async (req, res) => {
    try {
      const ctx = await resolveContext(req, res);
      if (!ctx) return;
      const { transcript, language } = req.body as { transcript?: string; language?: LanguageCode };
      if (!transcript?.trim()) {
        res.status(400).json({ error: 'Spoken or typed product list cannot be empty.' });
        return;
      }
      const lang: LanguageCode = language && VALID_LANGS.includes(language) ? language : 'en';
      const items = await parseBulkInventoryVoiceWithGemini(transcript.trim(), lang);
      res.json({ items });
    } catch (err) {
      const status = err instanceof GeminiApiError ? err.statusCode : 500;
      const code = err instanceof GeminiApiError ? err.code : undefined;
      res.status(status).json({
        ...(code ? { code } : {}),
        error: err instanceof Error ? err.message : 'Voice inventory parser failed.',
      });
    }
  });

  app.post('/api/products/bulk-import', async (req, res) => {
    try {
      const ctx = await resolveContext(req, res);
      if (!ctx) return;
      const { rows, duplicateMode, note } = req.body as {
        rows?: BulkProductImportRow[];
        duplicateMode?: 'add_stock' | 'replace_stock' | 'skip';
        note?: string;
      };
      if (!Array.isArray(rows) || rows.length === 0) {
        res.status(400).json({ error: 'Provide at least one product row to import.' });
        return;
      }
      const mode = duplicateMode === 'replace_stock' || duplicateMode === 'skip' ? duplicateMode : 'add_stock';
      const previousProducts = await getProductsForContext(ctx).catch(() => []);
      const outcome =
        ctx.mode === 'demo'
          ? demoBulkImportProducts(rows, mode, note || 'Bulk inventory import')
          : await db.dbBulkImportProducts(ctx.user, rows, mode, note || 'Bulk inventory import', ctx.businessId);
      if (outcome.snapshot) {
        await notifHub
          .evaluateProductStockNotifications({
            mode: ctx.mode,
            previousProducts,
            snapshot: outcome.snapshot,
            fallbackUserId: ctx.mode === 'supabase' ? ctx.user.id : undefined,
          })
          .catch(() => {});
      }
      res.status(201).json(outcome);
    } catch (err) {
      sendRouteError(res, err, 400, 'Bulk inventory import failed.');
    }
  });

  app.get('/api/products/barcode/:code', async (req, res) => {
    try {
      const ctx = await resolveContext(req, res);
      if (!ctx) return;
      const code = String(req.params.code || '').trim();
      if (!code) {
        res.status(400).json({ error: 'Barcode is required.' });
        return;
      }
      const localProduct =
        ctx.mode === 'demo'
          ? demoFindProductByBarcode(code)
          : await db.dbFindProductByBarcode(ctx.user, code, ctx.businessId);
      if (localProduct) {
        res.json({ foundInCatalog: true, product: localProduct });
        return;
      }
      // Optional public OpenFoodFacts lookup when barcode is absent from local catalog
      try {
        const offRes = await fetch(`https://world.openfoodfacts.org/api/v2/product/${encodeURIComponent(code)}.json`, {
          signal: AbortSignal.timeout(4000),
        });
        if (offRes.ok) {
          const offJson = (await offRes.json().catch(() => null)) as {
            status?: number;
            product?: { product_name?: string; brands?: string; categories?: string; quantity?: string };
          } | null;
          if (offJson?.status === 1 && offJson.product?.product_name) {
            res.json({
              foundInCatalog: false,
              externalMatch: {
                name: offJson.product.product_name,
                brand: offJson.product.brands || '',
                category: (offJson.product.categories || '').split(',')[0]?.trim() || 'Packaged Goods',
                barcode: code,
                unit: 'pkt',
              },
            });
            return;
          }
        }
      } catch {
        // Ignore external barcode lookup network timeout
      }
      res.json({ foundInCatalog: false, externalMatch: null });
    } catch (err) {
      sendRouteError(res, err, 500, 'Barcode lookup failed.');
    }
  });

  app.patch('/api/products/:id/adjust', async (req, res) => {
    try {
      const ctx = await resolveContext(req, res);
      if (!ctx) return;
      const delta = Number((req.body as { delta: number }).delta || 0);
      const previousProducts = await getProductsForContext(ctx).catch(() => []);
      const snapshot =
        ctx.mode === 'demo'
          ? demoAdjustStock(req.params.id, delta)?.snapshot
          : await db.dbAdjustStock(ctx.user, req.params.id, delta, ctx.businessId);
      if (!snapshot) {
        res.status(404).json({ error: 'Product not found.' });
        return;
      }
      await notifHub
        .evaluateProductStockNotifications({
          mode: ctx.mode,
          previousProducts,
          snapshot,
          fallbackUserId: ctx.mode === 'supabase' ? ctx.user.id : undefined,
          productIdsFilter: new Set([req.params.id]),
        })
        .catch(() => {});
      res.json({ snapshot });
    } catch (err) {
      sendRouteError(res, err, 400, 'Failed to adjust stock.');
    }
  });

  app.patch('/api/products/:id/active', async (req, res) => {
    try {
      const ctx = await resolveContext(req, res);
      if (!ctx) return;
      const isActive = Boolean((req.body as { isActive?: boolean }).isActive);
      const snapshot =
        ctx.mode === 'demo'
          ? demoSetProductActive(req.params.id, isActive)
          : await db.dbSetProductActive(ctx.user, req.params.id, isActive, ctx.businessId);
      if (!snapshot) {
        res.status(404).json({ error: 'Product not found.' });
        return;
      }
      res.json({ snapshot });
    } catch (err) {
      sendRouteError(res, err, 400, 'Failed to update product availability status.');
    }
  });

  app.delete('/api/products/:id', async (req, res) => {
    try {
      const ctx = await resolveContext(req, res);
      if (!ctx) return;
      const snapshot =
        ctx.mode === 'demo'
          ? demoDeleteProduct(req.params.id)
          : await db.dbDeleteProduct(ctx.user, req.params.id, ctx.businessId);
      if (!snapshot) {
        res.status(404).json({ error: 'Product not found.' });
        return;
      }
      res.json({ snapshot });
    } catch (err) {
      sendRouteError(res, err, 500, 'Failed to delete product.');
    }
  });

  // Accounting Error Detector Confirmed Fix
  app.post('/api/audit/fix', async (req, res) => {
    try {
      const ctx = await resolveContext(req, res);
      if (!ctx) return;
      const { issueId } = req.body as { issueId: string };
      if (!issueId) {
        res.status(400).json({ error: 'Issue ID is required.' });
        return;
      }
      const snapshot =
        ctx.mode === 'demo'
          ? demoApplyAccountingFix(issueId)
          : await db.dbApplyAccountingFix(ctx.user, issueId, ctx.businessId);
      await notifHub
        .notifyAccountingFixed({
          mode: ctx.mode,
          snapshot,
          issueId,
          fallbackUserId: ctx.mode === 'supabase' ? ctx.user.id : undefined,
        })
        .catch(() => {});
      res.json({ snapshot });
    } catch (err) {
      sendRouteError(res, err, 400, 'Unable to apply accounting fix.');
    }
  });

  // Reminders
  app.post('/api/reminders', async (req, res) => {
    try {
      const ctx = await resolveContext(req, res);
      if (!ctx) return;
      const { title, category, dueDate, dueTime, customerId } = req.body as {
        title: string;
        category?: 'Payment' | 'Supplier' | 'Stock' | 'General';
        dueDate: string;
        dueTime?: string;
        customerId?: string;
      };
      if (!title?.trim()) {
        res.status(400).json({ error: 'Reminder title is required.' });
        return;
      }
      const payload = {
        title,
        category: category || 'General',
        dueDate: dueDate || new Date().toISOString().slice(0, 10),
        dueTime,
        customerId,
        source: 'manual' as const,
      };
      const snapshot =
        ctx.mode === 'demo'
          ? demoCreateReminder(payload).snapshot
          : await db.dbCreateReminder(ctx.user, payload, ctx.businessId);
      await notifHub
        .notifyReminderCreated({
          mode: ctx.mode,
          snapshot,
          fallbackUserId: ctx.mode === 'supabase' ? ctx.user.id : undefined,
        })
        .catch(() => {});
      res.status(201).json({ snapshot });
    } catch (err) {
      sendRouteError(res, err, 400, 'Failed to create reminder.');
    }
  });

  app.patch('/api/reminders/:id', async (req, res) => {
    try {
      const ctx = await resolveContext(req, res);
      if (!ctx) return;
      const patch = req.body as {
        title?: string;
        category?: 'Payment' | 'Supplier' | 'Stock' | 'General';
        dueDate?: string;
        dueTime?: string;
        isCompleted?: boolean;
      };
      const snapshot =
        ctx.mode === 'demo'
          ? demoUpdateReminder(req.params.id, patch)
          : await db.dbUpdateReminder(ctx.user, req.params.id, patch, ctx.businessId);
      if (!snapshot) {
        res.status(404).json({ error: 'Reminder not found.' });
        return;
      }
      res.json({ snapshot });
    } catch (err) {
      sendRouteError(res, err, 400, 'Failed to update reminder.');
    }
  });

  app.patch('/api/reminders/:id/toggle', async (req, res) => {
    try {
      const ctx = await resolveContext(req, res);
      if (!ctx) return;
      const snapshot =
        ctx.mode === 'demo'
          ? demoToggleReminder(req.params.id)
          : await db.dbToggleReminder(ctx.user, req.params.id, ctx.businessId);
      if (!snapshot) {
        res.status(404).json({ error: 'Reminder not found.' });
        return;
      }
      await notifHub
        .notifyReminderCompleted({
          mode: ctx.mode,
          snapshot,
          reminderId: req.params.id,
          fallbackUserId: ctx.mode === 'supabase' ? ctx.user.id : undefined,
        })
        .catch(() => {});
      res.json({ snapshot });
    } catch (err) {
      sendRouteError(res, err, 500, 'Failed to update reminder.');
    }
  });

  app.post('/api/reminders/:id/trigger-alert', async (req, res) => {
    try {
      const ctx = await resolveContext(req, res);
      if (!ctx) return;
      const snapshot = await getSnapshotForContext(ctx);
      const reminder = snapshot.reminders.find((r) => r.id === req.params.id && !r.isCompleted);
      if (!reminder) {
        res.status(404).json({ error: 'Active reminder not found.' });
        return;
      }
      const bucketKey =
        typeof (req.body as { bucketKey?: string })?.bucketKey === 'string'
          ? (req.body as { bucketKey: string }).bucketKey.trim()
          : undefined;
      const created = await notifHub.notifyReminderDue({
        mode: ctx.mode,
        businessId: snapshot.business.id,
        businessName: snapshot.business.name,
        reminder,
        fallbackUserId: ctx.mode === 'supabase' ? ctx.user.id : undefined,
        bucketKey,
      });
      res.json({ notified: created.length > 0, notifications: created });
    } catch (err) {
      sendRouteError(res, err, 500, 'Failed to trigger reminder alert.');
    }
  });

  app.delete('/api/reminders/:id', async (req, res) => {
    try {
      const ctx = await resolveContext(req, res);
      if (!ctx) return;
      const snapshot =
        ctx.mode === 'demo'
          ? demoDeleteReminder(req.params.id)
          : await db.dbDeleteReminder(ctx.user, req.params.id, ctx.businessId);
      if (!snapshot) {
        res.status(404).json({ error: 'Reminder not found.' });
        return;
      }
      res.json({ snapshot });
    } catch (err) {
      sendRouteError(res, err, 500, 'Failed to delete reminder.');
    }
  });

  // Shopkeeper Online Orders Management
  app.get('/api/orders', async (req, res) => {
    try {
      const ctx = await resolveContext(req, res);
      if (!ctx) return;
      const status = typeof req.query.status === 'string' ? req.query.status.trim() : undefined;
      const limitRaw = typeof req.query.limit === 'string' ? Number(req.query.limit) : undefined;
      const offsetRaw = typeof req.query.offset === 'string' ? Number(req.query.offset) : undefined;
      const queryOpts = {
        status,
        limit: Number.isFinite(limitRaw) && limitRaw! > 0 ? limitRaw : undefined,
        offset: Number.isFinite(offsetRaw) && offsetRaw! >= 0 ? offsetRaw : undefined,
      };
      const result =
        ctx.mode === 'demo'
          ? demoListOrders(queryOpts)
          : await db.dbListOrders(ctx.user, queryOpts, ctx.businessId);
      res.json(result);
    } catch (err) {
      sendRouteError(res, err, 500, 'Failed to fetch orders.');
    }
  });

  app.get('/api/orders/:id', async (req, res) => {
    try {
      const ctx = await resolveContext(req, res);
      if (!ctx) return;
      const order =
        ctx.mode === 'demo'
          ? demoFetchOrderById(req.params.id)
          : await db.dbFetchOrderById(ctx.user, req.params.id, ctx.businessId);
      if (!order) {
        res.status(404).json({ code: 'ORDER_NOT_FOUND', error: 'Order not found.' });
        return;
      }
      res.json({ order });
    } catch (err) {
      sendRouteError(res, err, 500, 'Failed to fetch order.');
    }
  });

  app.patch('/api/orders/:id/status', async (req, res) => {
    try {
      const ctx = await resolveContext(req, res);
      if (!ctx) return;
      const VALID_STATUSES: StorefrontOrderStatus[] = [
        'pending',
        'accepted',
        'preparing',
        'ready',
        'out_for_delivery',
        'delivered',
        'completed',
        'rejected',
        'cancelled',
      ];
      const body = req.body as { status?: string; note?: string };
      const rawStatus = String(body.status || '').trim().toLowerCase();
      const status = (rawStatus === 'confirmed' ? 'accepted' : rawStatus) as StorefrontOrderStatus;
      const note = typeof body.note === 'string' ? body.note.trim().slice(0, 500) : undefined;
      if (!VALID_STATUSES.includes(status)) {
        res.status(400).json({ error: 'Valid order status is required.' });
        return;
      }
      const previousProducts =
        status === 'rejected' || status === 'cancelled'
          ? await getProductsForContext(ctx).catch(() => [])
          : [];
      const snapshot =
        ctx.mode === 'demo'
          ? demoUpdateOrderStatus(req.params.id, status, note)
          : await db.dbUpdateOrderStatus(ctx.user, req.params.id, status, ctx.businessId, note);
      if (!snapshot) {
        res.status(404).json({ code: 'ORDER_NOT_FOUND', error: 'Order not found.' });
        return;
      }
      const updatedOrder = (snapshot.orders || []).find((o) => o.id === req.params.id);
      await notifHub
        .notifyOrderStatusChanged({
          mode: ctx.mode,
          snapshot,
          order: updatedOrder,
          status,
          fallbackUserId: ctx.mode === 'supabase' ? ctx.user.id : undefined,
        })
        .catch(() => {});
      if (status === 'rejected' || status === 'cancelled') {
        await notifHub
          .evaluateProductStockNotifications({
            mode: ctx.mode,
            previousProducts,
            snapshot,
            fallbackUserId: ctx.mode === 'supabase' ? ctx.user.id : undefined,
          })
          .catch(() => {});
      }
      res.json({ snapshot, order: updatedOrder || null });
    } catch (err) {
      sendRouteError(res, err, 400, 'Failed to update order status.');
    }
  });

  // Smart Notifications Centre, Real-Time SSE Stream & Preferences
  app.get('/api/notifications', async (req, res) => {
    try {
      const ctx = await resolveContext(req, res);
      if (!ctx) return;
      const statusRaw = String(req.query.status || 'all').toLowerCase();
      const status =
        statusRaw === 'unread' ? 'unread' : statusRaw === 'read' ? 'read' : ('all' as const);
      const category = typeof req.query.category === 'string' ? req.query.category.trim() : 'all';
      const search = typeof req.query.search === 'string' ? req.query.search : '';
      const since = typeof req.query.since === 'string' ? req.query.since.trim() : undefined;
      const limit = Number(req.query.limit || 100);

      const data =
        ctx.mode === 'demo'
          ? demoListNotifications({ status, category, search, since, limit })
          : await db.dbListNotifications(ctx.user, { status, category, search, since, limit }, ctx.businessId);
      res.json(data);
    } catch (err) {
      sendRouteError(res, err, 500, 'Failed to fetch notifications.');
    }
  });

  app.get('/api/notifications/stream', async (req, res) => {
    try {
      const ctx = await resolveContext(req, res);
      if (!ctx) return;

      let businessId = 'demo-business-001';
      let userId = 'demo-user-001';
      let unreadCount = 0;

      if (ctx.mode === 'demo') {
        unreadCount = demoListNotifications({ limit: 1 }).unreadCount;
      } else {
        const ensured = await db.ensureUserBusiness(ctx.user, ctx.businessId);
        businessId = ensured.business.id;
        userId = ctx.user.id;
        const listed = await db.dbListNotifications(ctx.user, { limit: 1 }, businessId);
        unreadCount = listed.unreadCount;
      }

      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      if (typeof res.flushHeaders === 'function') {
        res.flushHeaders();
      }

      const cleanup = subscribeNotificationStream(businessId, userId, res);
      res.write(`event: connected\ndata: ${JSON.stringify({ businessId, unreadCount, ts: new Date().toISOString() })}\n\n`);

      req.on('close', () => {
        cleanup();
      });
    } catch (err) {
      if (!res.headersSent) {
        sendRouteError(res, err, 500, 'Unable to open live notification stream.');
      }
    }
  });

  app.post('/api/notifications/test', async (req, res) => {
    try {
      const ctx = await resolveContext(req, res);
      if (!ctx) return;
      const snap = await getSnapshotForContext(ctx);
      const userId = ctx.mode === 'demo' ? 'demo-user-001' : ctx.user.id;
      const body = (req.body || {}) as { title?: string; description?: string; sendPush?: boolean };
      const outcome = await notifHub.dispatchToUser({
        mode: ctx.mode,
        businessId: snap.business.id,
        businessName: snap.business.name,
        userId,
        eventType: 'test_notification',
        eventKey: `test:${Date.now()}:${Math.random().toString(36).slice(2, 6)}`,
        category: 'system',
        title: String(body.title || `Test Alert — ${snap.business.name}`).slice(0, 120),
        description: String(
          body.description ||
            'Smart Notification & Alert System is active. Real-time alerts and audio chimes are verified!'
        ).slice(0, 300),
        targetModule: 'notifications',
        priority: 'high',
        bypassCategoryToggle: true,
        sendPush: body.sendPush !== false,
      });
      res.status(201).json({ notification: outcome.notification, created: outcome.created });
    } catch (err) {
      sendRouteError(res, err, 500, 'Failed to send test notification.');
    }
  });

  app.patch('/api/notifications/read-all', async (req, res) => {
    try {
      const ctx = await resolveContext(req, res);
      if (!ctx) return;
      const result =
        ctx.mode === 'demo'
          ? demoMarkAllNotificationsRead()
          : await db.dbMarkAllNotificationsRead(ctx.user, ctx.businessId);
      res.json(result);
    } catch (err) {
      sendRouteError(res, err, 500, 'Failed to mark all notifications as read.');
    }
  });

  app.patch('/api/notifications/:id/read', async (req, res) => {
    try {
      const ctx = await resolveContext(req, res);
      if (!ctx) return;
      const notification =
        ctx.mode === 'demo'
          ? demoMarkNotificationRead(req.params.id)
          : await db.dbMarkNotificationRead(ctx.user, req.params.id, ctx.businessId);
      if (!notification) {
        res.status(404).json({ error: 'Notification not found.' });
        return;
      }
      res.json({ notification });
    } catch (err) {
      sendRouteError(res, err, 500, 'Failed to mark notification as read.');
    }
  });

  app.delete('/api/notifications/:id', async (req, res) => {
    try {
      const ctx = await resolveContext(req, res);
      if (!ctx) return;
      const deleted =
        ctx.mode === 'demo'
          ? demoDeleteNotification(req.params.id)
          : await db.dbDeleteNotification(ctx.user, req.params.id, ctx.businessId);
      if (!deleted) {
        res.status(404).json({ error: 'Notification not found.' });
        return;
      }
      res.json({ deleted: true });
    } catch (err) {
      sendRouteError(res, err, 500, 'Failed to delete notification.');
    }
  });

  app.get('/api/notification-preferences', async (req, res) => {
    try {
      const ctx = await resolveContext(req, res);
      if (!ctx) return;
      const preferences =
        ctx.mode === 'demo'
          ? demoGetNotificationPreferences()
          : await db.dbGetNotificationPreferences(ctx.user, ctx.businessId);
      res.json({ preferences });
    } catch (err) {
      sendRouteError(res, err, 500, 'Failed to load notification preferences.');
    }
  });

  app.put('/api/notification-preferences', async (req, res) => {
    try {
      const ctx = await resolveContext(req, res);
      if (!ctx) return;
      const body = (req.body || {}) as Partial<NotificationPreferences>;
      const patch: Partial<NotificationPreferences> = {};
      if (
        body.onboardingStatus === 'pending' ||
        body.onboardingStatus === 'enabled' ||
        body.onboardingStatus === 'later'
      ) {
        patch.onboardingStatus = body.onboardingStatus;
      }
      if (typeof body.soundEnabled === 'boolean') {
        patch.soundEnabled = body.soundEnabled;
      }
      if (body.volume !== undefined && Number.isFinite(Number(body.volume))) {
        patch.volume = Math.max(0, Math.min(100, Math.round(Number(body.volume))));
      }
      if (body.soundCategories && typeof body.soundCategories === 'object') {
        patch.soundCategories = {
          orders: Boolean(body.soundCategories.orders ?? true),
          payments: Boolean(body.soundCategories.payments ?? true),
          reminders: Boolean(body.soundCategories.reminders ?? true),
          inventory: Boolean(body.soundCategories.inventory ?? true),
        };
      }
      if (body.categoryToggles && typeof body.categoryToggles === 'object') {
        const cleaned = {} as Record<string, boolean>;
        for (const cat of ALL_NOTIFICATION_CATEGORIES) {
          if (typeof (body.categoryToggles as Record<string, unknown>)[cat] === 'boolean') {
            cleaned[cat] = Boolean((body.categoryToggles as Record<string, unknown>)[cat]);
          }
        }
        patch.categoryToggles = cleaned as NotificationPreferences['categoryToggles'];
      }
      if (body.lowStockThresholdOverride === null) {
        patch.lowStockThresholdOverride = null;
      } else if (
        body.lowStockThresholdOverride !== undefined &&
        Number.isFinite(Number(body.lowStockThresholdOverride))
      ) {
        patch.lowStockThresholdOverride = Math.max(0, Number(body.lowStockThresholdOverride));
      }

      const preferences =
        ctx.mode === 'demo'
          ? demoUpsertNotificationPreferences(patch)
          : await db.dbUpsertNotificationPreferences(ctx.user, patch, ctx.businessId);
      res.json({ preferences });
    } catch (err) {
      sendRouteError(res, err, 400, 'Failed to save notification preferences.');
    }
  });

  // Web Push Notifications Subscription & Test
  app.get('/api/push/vapid-public-key', (_req, res) => {
    const pushDiag = getPushDiagnostics();
    const publicKey = getVapidPublicKey();
    if (!publicKey || pushDiag.status !== 'configured') {
      res.status(503).json({
        code: pushDiag.status === 'configuration_error' ? 'PUSH_CONFIG_ERROR' : 'PUSH_NOT_CONFIGURED',
        status: pushDiag.status,
        error:
          pushDiag.status === 'configuration_error'
            ? `Background Web Push configuration error: ${pushDiag.error || 'Invalid VAPID key pair.'}`
            : 'Background Web Push is not configured on this server. In-app reminders and browser alerts remain active.',
      });
      return;
    }
    res.json({ publicKey, status: 'configured' });
  });

  app.post('/api/push/subscribe', async (req, res) => {
    try {
      const ctx = await resolveContext(req, res);
      if (!ctx) return;
      const pushDiag = getPushDiagnostics();
      if (pushDiag.status !== 'configured') {
        res.status(503).json({
          code: pushDiag.status === 'configuration_error' ? 'PUSH_CONFIG_ERROR' : 'PUSH_NOT_CONFIGURED',
          status: pushDiag.status,
          error:
            pushDiag.status === 'configuration_error'
              ? `Background Web Push is disabled due to invalid VAPID keys: ${pushDiag.error || 'Check server VAPID configuration.'}`
              : 'Background Web Push is not configured on the server.',
        });
        return;
      }
      const { endpoint, keys, deviceLabel } = req.body as {
        endpoint?: string;
        keys?: { p256dh?: string; auth?: string };
        deviceLabel?: string;
      };
      if (!endpoint || !keys?.p256dh || !keys?.auth) {
        res.status(400).json({ error: 'Valid PushSubscription endpoint and keys are required.' });
        return;
      }
      const snap = await getSnapshotForContext(ctx);
      const userAgent = req.get('user-agent') || '';
      const subRecord = {
        endpoint,
        p256dh: keys.p256dh,
        auth: keys.auth,
        businessId: snap.business.id,
        userId: ctx.mode === 'supabase' ? ctx.user.id : 'demo-user-001',
        userAgent,
        deviceLabel: (deviceLabel || deriveDeviceLabel(userAgent)).slice(0, 120),
        updatedAt: new Date().toISOString(),
      };
      if (ctx.mode === 'demo') {
        saveLocalPushSubscription(subRecord);
      } else {
        await db.dbSavePushSubscription(ctx.user, subRecord, ctx.businessId);
      }
      res.status(201).json({ subscribed: true });
    } catch (err) {
      sendRouteError(res, err, 400, 'Failed to save push subscription.');
    }
  });

  app.get('/api/push/devices', async (req, res) => {
    try {
      const ctx = await resolveContext(req, res);
      if (!ctx) return;
      const snap = await getSnapshotForContext(ctx);
      const devices =
        ctx.mode === 'demo'
          ? listLocalPushSubscriptionDevices(snap.business.id)
          : await db.dbListPushSubscriptionDevices(ctx.user, ctx.businessId);
      res.json({ devices });
    } catch (err) {
      sendRouteError(res, err, 500, 'Failed to list push devices.');
    }
  });

  app.delete('/api/push/devices/:id', async (req, res) => {
    try {
      const ctx = await resolveContext(req, res);
      if (!ctx) return;
      const snap = await getSnapshotForContext(ctx);
      const removed =
        ctx.mode === 'demo'
          ? removeLocalPushSubscriptionById(snap.business.id, req.params.id)
          : await db.dbRemovePushSubscriptionById(ctx.user, req.params.id, ctx.businessId);
      if (!removed) {
        res.status(404).json({ error: 'Registered push device not found.' });
        return;
      }
      res.json({ removed: true });
    } catch (err) {
      sendRouteError(res, err, 500, 'Failed to remove push device.');
    }
  });

  app.post('/api/push/unsubscribe', async (req, res) => {
    try {
      const ctx = await resolveContext(req, res);
      if (!ctx) return;
      const endpoint = String((req.body as { endpoint?: string }).endpoint || '').trim();
      if (!endpoint) {
        res.status(400).json({ error: 'Endpoint is required.' });
        return;
      }
      if (ctx.mode === 'demo') {
        removeLocalPushSubscription(endpoint);
      } else {
        await db.dbRemovePushSubscription(endpoint);
      }
      res.json({ unsubscribed: true });
    } catch (err) {
      sendRouteError(res, err, 400, 'Failed to unsubscribe push.');
    }
  });

  app.post('/api/push/test', async (req, res) => {
    try {
      const ctx = await resolveContext(req, res);
      if (!ctx) return;
      const pushDiag = getPushDiagnostics();
      if (pushDiag.status !== 'configured') {
        res.status(503).json({
          code: pushDiag.status === 'configuration_error' ? 'PUSH_CONFIG_ERROR' : 'PUSH_NOT_CONFIGURED',
          status: pushDiag.status,
          error:
            pushDiag.status === 'configuration_error'
              ? `Cannot send Web Push: ${pushDiag.error || 'Invalid VAPID configuration.'}`
              : 'Background Web Push is not configured on the server.',
        });
        return;
      }
      const snap = await getSnapshotForContext(ctx);
      const targets =
        ctx.mode === 'demo'
          ? listLocalPushSubscriptions(snap.business.id)
          : await db.dbListPushSubscriptionsForBusiness(snap.business.id);
      if (targets.length === 0) {
        res.status(400).json({ error: 'No active push subscription found on this device. Enable Web Push first.' });
        return;
      }
      const result = await sendPushNotificationToTargets(
        targets,
        {
          title: `${snap.business.name} — Alerts Active`,
          body: 'Background Web Push notifications are verified and working for your shop!',
          tag: 'vv-push-test',
          url: '/?module=notifications',
          businessName: snap.business.name,
          category: 'system',
          module: 'notifications',
        },
        ctx.mode === 'demo' ? removeLocalPushSubscription : db.dbRemovePushSubscription
      );
      res.json(result);
    } catch (err) {
      sendRouteError(res, err, 500, 'Failed to send test push notification.');
    }
  });

  // Business Card & Mini Storefront
  app.put('/api/business-card', async (req, res) => {
    try {
      const ctx = await resolveContext(req, res);
      if (!ctx) return;
      const body = (req.body || {}) as Record<string, unknown>;
      const sanitizedPatch = { ...body } as Record<string, unknown>;
      if (typeof body.logoUrl === 'string') {
        sanitizedPatch.logoUrl = sanitizeOptionalUrl(body.logoUrl) ?? '';
      }
      if (typeof body.coverImageUrl === 'string') {
        sanitizedPatch.coverImageUrl = sanitizeOptionalUrl(body.coverImageUrl) ?? '';
      }
      if (typeof body.websiteUrl === 'string') {
        sanitizedPatch.websiteUrl = body.websiteUrl.trim() ? sanitizeOptionalUrl(body.websiteUrl) ?? '' : '';
      }
      if (typeof body.instagramUrl === 'string') {
        sanitizedPatch.instagramUrl = body.instagramUrl.trim() ? sanitizeOptionalUrl(body.instagramUrl) ?? '' : '';
      }
      if (typeof body.facebookUrl === 'string') {
        sanitizedPatch.facebookUrl = body.facebookUrl.trim() ? sanitizeOptionalUrl(body.facebookUrl) ?? '' : '';
      }
      const snapshot =
        ctx.mode === 'demo'
          ? demoUpsertBusinessCard(sanitizedPatch)
          : await db.dbUpsertBusinessCard(ctx.user, sanitizedPatch, ctx.businessId);
      res.json({ snapshot });
    } catch (err) {
      sendRouteError(res, err, 400, 'Failed to update digital business card.');
    }
  });

  app.post('/api/business-card/ai-draft', async (req, res) => {
    try {
      const ctx = await resolveContext(req, res);
      if (!ctx) return;
      const { promptText, language } = req.body as { promptText: string; language?: LanguageCode };
      if (!promptText?.trim()) {
        res.status(400).json({ error: 'Please describe your shop style or message.' });
        return;
      }
      const lang: LanguageCode = language && VALID_LANGS.includes(language) ? language : 'en';
      const snapshot = await getSnapshotForContext(ctx);
      const draft = await designBusinessCardWithGemini(promptText.trim(), snapshot, lang);
      res.json({ draft });
    } catch (err) {
      const status = err instanceof GeminiApiError ? err.statusCode : 500;
      const code = err instanceof GeminiApiError ? err.code : undefined;
      res.status(status).json({
        ...(code ? { code } : {}),
        error: err instanceof Error ? err.message : 'AI card designer failed.',
      });
    }
  });

  // Feedback & Issue Reports
  app.post('/api/feedback', async (req, res) => {
    try {
      const ctx = await resolveContext(req, res);
      if (!ctx) return;
      const { title, description, category, priority } = req.body as {
        title: string;
        description: string;
        category?: string;
        priority?: 'low' | 'medium' | 'high';
      };
      if (!title?.trim() || !description?.trim()) {
        res.status(400).json({ error: 'Title and description are required.' });
        return;
      }
      const result =
        ctx.mode === 'demo'
          ? demoCreateFeedback({ title, description, category, priority })
          : await db.dbCreateFeedback(ctx.user, { title, description, category, priority }, ctx.businessId);
      await notifHub
        .notifySupportSubmitted({
          mode: ctx.mode,
          snapshot: result.snapshot,
          kind: 'feedback',
          referenceCode: result.referenceCode,
          title,
          fallbackUserId: ctx.mode === 'supabase' ? ctx.user.id : undefined,
        })
        .catch(() => {});
      res.status(201).json({ referenceCode: result.referenceCode, snapshot: result.snapshot });
    } catch (err) {
      sendRouteError(res, err, 400, 'Failed to submit feedback.');
    }
  });

  app.post('/api/issues', async (req, res) => {
    try {
      const ctx = await resolveContext(req, res);
      if (!ctx) return;
      const { title, severity, description, category } = req.body as {
        title: string;
        severity?: 'low' | 'medium' | 'high';
        description: string;
        category?: string;
      };
      if (!title?.trim() || !description?.trim()) {
        res.status(400).json({ error: 'Title and issue description are required.' });
        return;
      }
      const payload = { title, severity: severity || 'medium', description, category };
      const result =
        ctx.mode === 'demo'
          ? demoCreateIssueReport(payload)
          : await db.dbCreateIssueReport(ctx.user, payload, ctx.businessId);
      await notifHub
        .notifySupportSubmitted({
          mode: ctx.mode,
          snapshot: result.snapshot,
          kind: 'issue',
          referenceCode: result.referenceCode,
          title,
          fallbackUserId: ctx.mode === 'supabase' ? ctx.user.id : undefined,
        })
        .catch(() => {});
      res.status(201).json({ referenceCode: result.referenceCode, snapshot: result.snapshot });
    } catch (err) {
      sendRouteError(res, err, 400, 'Failed to submit issue report.');
    }
  });

  // Admin Support Inbox (server-verified ADMIN_EMAILS or ADMIN_SUPPORT_PASSCODE)
  app.post('/api/admin/login', (req, res) => {
    const configured = (process.env.ADMIN_SUPPORT_PASSCODE || '').trim();
    if (!configured) {
      res.status(503).json({
        code: 'ADMIN_PASSCODE_NOT_SET',
        error: 'ADMIN_SUPPORT_PASSCODE is not configured on the server.',
      });
      return;
    }
    const supplied =
      typeof (req.body as { passcode?: string })?.passcode === 'string'
        ? (req.body as { passcode: string }).passcode.trim()
        : '';
    const digestA = crypto.createHash('sha256').update(supplied, 'utf8').digest();
    const digestB = crypto.createHash('sha256').update(configured, 'utf8').digest();
    if (!supplied || !crypto.timingSafeEqual(digestA, digestB)) {
      res.status(401).json({
        code: 'INVALID_ADMIN_PASSCODE',
        error: 'Invalid admin support passcode.',
      });
      return;
    }
    res.json(createSignedAdminToken('support-admin'));
  });

  app.get('/api/admin/support', async (req, res) => {
    try {
      const admin = await verifyAdminAccess(req, res);
      if (!admin) return;
      const statusFilter = typeof req.query.status === 'string' ? req.query.status.trim().toLowerCase() : '';
      const kindFilter = typeof req.query.kind === 'string' ? req.query.kind.trim().toLowerCase() : '';
      const searchFilter = typeof req.query.search === 'string' ? req.query.search.trim().toLowerCase() : '';

      const combined: SupportTicketItem[] = [];
      if (isDbConfiguredFn()) {
        const dbTickets = await db.dbListAllSupportTickets();
        combined.push(...dbTickets);
      }
      const demoTickets = demoListAllSupportTickets();
      for (const dt of demoTickets) {
        if (!combined.some((t) => t.id === dt.id && t.kind === dt.kind)) {
          combined.push(dt);
        }
      }

      const filtered = combined
        .filter((t) => (!statusFilter || statusFilter === 'all' ? true : t.status.toLowerCase() === statusFilter))
        .filter((t) => (!kindFilter || kindFilter === 'all' ? true : t.kind === kindFilter))
        .filter((t) => {
          if (!searchFilter) return true;
          return (
            t.title.toLowerCase().includes(searchFilter) ||
            t.description.toLowerCase().includes(searchFilter) ||
            t.referenceCode.toLowerCase().includes(searchFilter) ||
            (t.businessName || '').toLowerCase().includes(searchFilter) ||
            (t.userEmail || '').toLowerCase().includes(searchFilter)
          );
        })
        .sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));

      res.json({ tickets: filtered, adminActor: admin.actor });
    } catch (err) {
      sendRouteError(res, err, 500, 'Failed to load admin support inbox.');
    }
  });

  app.patch('/api/admin/support/:kind/:id', async (req, res) => {
    try {
      const admin = await verifyAdminAccess(req, res);
      if (!admin) return;
      const kind = req.params.kind === 'issue' ? 'issue' : req.params.kind === 'feedback' ? 'feedback' : null;
      const id = String(req.params.id || '').trim();
      if (!kind || !id) {
        res.status(400).json({ error: 'Valid ticket kind (feedback or issue) and ID are required.' });
        return;
      }
      const body = req.body as {
        status?: string;
        priority?: string;
        adminResponse?: string;
        internalNote?: string;
      };
      const VALID_STATUSES: SupportTicketItem['status'][] = ['Submitted', 'Under Review', 'In Progress', 'Resolved'];
      const VALID_PRIORITIES: SupportTicketItem['priority'][] = ['low', 'medium', 'high'];
      const statusRaw = typeof body.status === 'string' ? body.status.trim() : '';
      const priorityRaw = typeof body.priority === 'string' ? body.priority.trim().toLowerCase() : '';
      const updates = {
        status: VALID_STATUSES.includes(statusRaw as SupportTicketItem['status'])
          ? (statusRaw as SupportTicketItem['status'])
          : undefined,
        priority: VALID_PRIORITIES.includes(priorityRaw as SupportTicketItem['priority'])
          ? (priorityRaw as SupportTicketItem['priority'])
          : undefined,
        adminResponse: typeof body.adminResponse === 'string' ? body.adminResponse.trim().slice(0, 2000) : undefined,
        internalNote: typeof body.internalNote === 'string' ? body.internalNote.trim().slice(0, 2000) : undefined,
      };

      let updated: SupportTicketItem | null = null;
      let ticketMode: 'demo' | 'supabase' = 'demo';
      if (isDbConfiguredFn()) {
        updated = await db.dbUpdateSupportTicket(kind, id, updates);
        if (updated) ticketMode = 'supabase';
      }
      if (!updated) {
        updated = demoUpdateSupportTicket(kind, id, updates);
        ticketMode = 'demo';
      }
      if (!updated) {
        res.status(404).json({ error: 'Support ticket not found.' });
        return;
      }
      await notifHub.notifySupportTicketUpdated({ mode: ticketMode, ticket: updated }).catch(() => {});
      res.json({ ticket: updated });
    } catch (err) {
      sendRouteError(res, err, 400, 'Failed to update support ticket.');
    }
  });

  // Voice Transcription (Gemini 3.5 Transcribe)
  app.post('/api/voice/transcribe', async (req, res) => {
    try {
      const ctx = await resolveContext(req, res);
      if (!ctx) return;
      const { audioBase64, mimeType, language } = req.body as {
        audioBase64: string;
        mimeType?: string;
        language?: LanguageCode;
      };
      if (!audioBase64) {
        res.status(400).json({ error: 'Audio data is required.' });
        return;
      }
      const lang: LanguageCode = language && VALID_LANGS.includes(language) ? language : 'en';
      const transcript = await transcribeAudioWithGemini(audioBase64, mimeType || 'audio/webm', lang);
      res.json({ transcript });
    } catch (err) {
      const status = err instanceof GeminiApiError ? err.statusCode : 500;
      const code = err instanceof GeminiApiError ? err.code : undefined;
      res.status(status).json({
        ...(code ? { code } : {}),
        error: err instanceof Error ? err.message : 'Failed to transcribe audio.',
      });
    }
  });

  // Voice Command Analysis + Confirmed Execution
  app.post('/api/voice/command', async (req, res) => {
    try {
      const ctx = await resolveContext(req, res);
      if (!ctx) return;
      const body = req.body as {
        transcript: string;
        language?: LanguageCode;
        previewOnly?: boolean;
        confirmedCommand?: ParsedVoiceCommand;
        idempotencyKey?: string;
      };
      const { transcript, language, previewOnly, confirmedCommand } = body;
      if (!transcript?.trim() && !confirmedCommand) {
        res.status(400).json({ error: 'Voice or text command cannot be empty.' });
        return;
      }

      const idempotencyKey = extractIdempotencyKey(req, body);
      const prefLang: LanguageCode = language && VALID_LANGS.includes(language) ? language : 'en';
      const currentSnap = await getSnapshotForContext(ctx);
      const parsed: ParsedVoiceCommand =
        !previewOnly && confirmedCommand && confirmedCommand.intent
          ? {
              ...confirmedCommand,
              needsClarification: false,
              detectedLanguage: confirmedCommand.detectedLanguage || prefLang,
              replyText:
                confirmedCommand.replyText ||
                `Confirmed ${confirmedCommand.intent} entry.`,
            }
          : await parseVoiceCommandFn(transcript.trim(), prefLang, currentSnap);

      if (parsed.needsClarification || previewOnly) {
        res.json({
          preview: parsed,
          requiresConfirmation: true,
          snapshot: currentSnap,
        });
        return;
      }

      let undoToken: string | undefined;
      let actionSummary = '';
      let queryReport: VoiceActionResult['queryReport'];
      let updatedSnap = currentSnap;

      if (ctx.mode === 'demo') {
        undoToken = createDemoUndoSnapshot();
      }

      if (parsed.intent === 'RECORD_SALE') {
        const matched =
          ctx.mode === 'demo'
            ? demoFindProduct(parsed.itemName)
            : currentSnap.products.find(
                (p) =>
                  p.name.toLowerCase() === (parsed.itemName || '').toLowerCase() ||
                  p.name.toLowerCase().includes((parsed.itemName || '').toLowerCase())
              );
        const qty = parsed.quantity && parsed.quantity > 0 ? parsed.quantity : 1;
        const computedAmount =
          parsed.amount && parsed.amount > 0
            ? parsed.amount
            : matched && qty
              ? matched.sellingPrice * qty
              : 0;

        if (computedAmount > 0) {
          const paymentMode: PaymentMode =
            parsed.paymentMode === 'UPI' || parsed.paymentMode === 'Udhaar' || parsed.paymentMode === 'Mixed'
              ? parsed.paymentMode
              : 'Cash';
          if ((paymentMode === 'Udhaar' || paymentMode === 'Mixed') && !parsed.customerName?.trim()) {
            res.status(400).json({
              error: 'Customer name is required for Udhaar or Mixed credit sales.',
            });
            return;
          }
          const unitPrice = parsed.unitPrice && parsed.unitPrice > 0 ? parsed.unitPrice : computedAmount / qty;
          const saleInput: CreateSaleInput = {
            customerName: parsed.customerName?.trim() || undefined,
            paymentMode,
            discountAmount: parsed.discountAmount || 0,
            source: 'voice',
            voiceTranscript: transcript.trim(),
            notes: parsed.title || 'Voice recorded sale',
            ...(idempotencyKey ? { idempotencyKey } : {}),
            items: [
              {
                productId: matched?.id,
                productName: matched?.name || parsed.itemName || parsed.title || 'Counter Sale',
                quantity: qty,
                unit: matched?.unit || parsed.unit || 'pcs',
                unitPrice,
              },
            ],
          };
          updatedSnap =
            ctx.mode === 'demo'
              ? demoCreateSale(saleInput).snapshot
              : await db.dbCreateSale(ctx.user, saleInput, ctx.businessId);
          await notifHub
            .notifySaleCreated({
              mode: ctx.mode,
              previousProducts: currentSnap.products,
              snapshot: updatedSnap,
              fallbackUserId: ctx.mode === 'supabase' ? ctx.user.id : undefined,
            })
            .catch(() => {});
          actionSummary = `Recorded Sale: ${saleInput.items[0].productName} · ₹${computedAmount.toLocaleString('en-IN')} (${paymentMode})`;
        } else {
          res.status(400).json({ error: 'A positive Rupee amount is needed before saving this sale.' });
          return;
        }
      } else if (parsed.intent === 'RECORD_EXPENSE') {
        if (parsed.amount && parsed.amount > 0) {
          const expInput = {
            title: parsed.title || parsed.itemName || 'Shop Expense',
            category: parsed.category || 'Operating Expense',
            amount: parsed.amount,
            paymentMode: (parsed.paymentMode === 'UPI' ? 'UPI' : 'Cash') as 'Cash' | 'UPI',
            source: 'voice' as const,
            ...(idempotencyKey ? { idempotencyKey } : {}),
          };
          updatedSnap =
            ctx.mode === 'demo'
              ? demoCreateExpense(expInput).snapshot
              : await db.dbCreateExpense(ctx.user, expInput, ctx.businessId);
          await notifHub
            .notifyExpenseCreated({
              mode: ctx.mode,
              snapshot: updatedSnap,
              fallbackUserId: ctx.mode === 'supabase' ? ctx.user.id : undefined,
            })
            .catch(() => {});
          actionSummary = `Recorded Expense: ${expInput.title} · ₹${expInput.amount.toLocaleString('en-IN')}`;
        } else {
          actionSummary = 'Amount is needed before saving this expense.';
        }
      } else if (parsed.intent === 'RECORD_UDHAAR_GIVE') {
        if (parsed.customerName && parsed.amount && parsed.amount > 0) {
          const crInput = {
            customerName: parsed.customerName,
            entryType: 'credit_given' as const,
            amount: parsed.amount,
            note: parsed.title || parsed.itemName || 'Credit purchase (Voice)',
            source: 'voice' as const,
            createSale: true,
            ...(idempotencyKey ? { idempotencyKey } : {}),
          };
          updatedSnap =
            ctx.mode === 'demo'
              ? demoRecordCredit(crInput).snapshot
              : await db.dbRecordCredit(ctx.user, crInput, ctx.businessId);
          await notifHub
            .notifyCreditRecorded({
              mode: ctx.mode,
              snapshot: updatedSnap,
              customerName: parsed.customerName,
              fallbackUserId: ctx.mode === 'supabase' ? ctx.user.id : undefined,
            })
            .catch(() => {});
          actionSummary = `Recorded Udhaar: ${parsed.customerName} · +₹${parsed.amount.toLocaleString('en-IN')}`;
        } else {
          actionSummary = 'Customer name and amount are needed for Udhaar.';
        }
      } else if (parsed.intent === 'RECORD_UDHAAR_PAYMENT') {
        if (parsed.customerName && parsed.amount && parsed.amount > 0) {
          const payInput = {
            customerName: parsed.customerName,
            amount: parsed.amount,
            paymentMode: (parsed.paymentMode === 'UPI' ? 'UPI' : 'Cash') as 'Cash' | 'UPI',
            note: parsed.title || 'Udhaar payment received (Voice)',
            source: 'voice' as const,
            ...(idempotencyKey ? { idempotencyKey } : {}),
          };
          updatedSnap =
            ctx.mode === 'demo'
              ? demoRecordPayment(payInput).snapshot
              : await db.dbRecordPayment(ctx.user, payInput, ctx.businessId);
          await notifHub
            .notifyPaymentRecorded({
              mode: ctx.mode,
              snapshot: updatedSnap,
              customerName: parsed.customerName,
              fallbackUserId: ctx.mode === 'supabase' ? ctx.user.id : undefined,
            })
            .catch(() => {});
          actionSummary = `Payment Received: ${parsed.customerName} · ₹${parsed.amount.toLocaleString('en-IN')}`;
        } else {
          actionSummary = 'Customer name and amount are needed for payment.';
        }
      } else if (parsed.intent === 'UPDATE_INVENTORY') {
        if (parsed.itemName && parsed.quantity !== undefined) {
          const op =
            parsed.stockOperation === 'set' || parsed.stockOperation === 'subtract' ? parsed.stockOperation : 'add';
          const prodInput = {
            name: parsed.itemName,
            availableStock: Math.abs(parsed.quantity),
            unit: parsed.unit,
            sellingPrice: parsed.unitPrice,
            category: parsed.category,
            mode: op as 'set' | 'add' | 'subtract',
          };
          updatedSnap =
            ctx.mode === 'demo'
              ? demoUpsertProduct(prodInput).snapshot
              : await db.dbUpsertProduct(ctx.user, prodInput, ctx.businessId);
          await notifHub
            .evaluateProductStockNotifications({
              mode: ctx.mode,
              previousProducts: currentSnap.products,
              snapshot: updatedSnap,
              fallbackUserId: ctx.mode === 'supabase' ? ctx.user.id : undefined,
            })
            .catch(() => {});
          actionSummary = `Updated Inventory: ${parsed.itemName} (${op} ${parsed.quantity})`;
        } else {
          actionSummary = 'Product name and quantity are needed to update inventory.';
        }
      } else if (parsed.intent === 'CREATE_REMINDER') {
        const remInput = {
          title: parsed.title || transcript.trim(),
          category: parsed.reminderCategory || 'General',
          dueDate: parsed.reminderDate || new Date().toISOString().slice(0, 10),
          dueTime: parsed.reminderTime,
          source: 'voice' as const,
        };
        updatedSnap =
          ctx.mode === 'demo'
            ? demoCreateReminder(remInput).snapshot
            : await db.dbCreateReminder(ctx.user, remInput, ctx.businessId);
        await notifHub
          .notifyReminderCreated({
            mode: ctx.mode,
            snapshot: updatedSnap,
            fallbackUserId: ctx.mode === 'supabase' ? ctx.user.id : undefined,
          })
          .catch(() => {});
        actionSummary = `Reminder Created: ${remInput.title} (${remInput.dueDate})`;
      } else if (parsed.intent === 'QUERY_REPORT') {
        queryReport = {
          salesToday: currentSnap.todayMetrics.sales,
          expensesToday: currentSnap.todayMetrics.expenses,
          profitToday: currentSnap.todayMetrics.profit,
          pendingUdhaar: currentSnap.pendingUdhaarTotal,
          lowStockItems: currentSnap.lowStockProducts.map((p) => `${p.name} (${p.availableStock} ${p.unit})`),
        };
        actionSummary = `Summary: Today's Sales ₹${currentSnap.todayMetrics.sales.toLocaleString('en-IN')} · Pending Udhaar ₹${currentSnap.pendingUdhaarTotal.toLocaleString('en-IN')}`;
      } else {
        actionSummary = 'Analyzed query — no ledger mutation performed.';
      }

      const result: VoiceActionResult = {
        intent: parsed.intent,
        transcript: transcript.trim(),
        replyText: parsed.replyText,
        language: parsed.detectedLanguage || prefLang,
        actionSummary,
        undoToken,
        queryReport,
      };

      res.json({ result, snapshot: updatedSnap });
    } catch (err) {
      if (err instanceof GeminiApiError) {
        res.status(err.statusCode).json({
          ...(err.code ? { code: err.code } : {}),
          error: err.message,
        });
        return;
      }
      sendRouteError(res, err, 500, 'Failed to process voice command.');
    }
  });

  // Undo Demo Voice Command
  app.post('/api/voice/undo', async (req, res) => {
    const ctx = await resolveContext(req, res);
    if (!ctx) return;
    const { undoToken } = req.body as { undoToken: string };
    if (ctx.mode !== 'demo' || !undoToken || !restoreDemoUndoSnapshot(undoToken)) {
      res.status(400).json({ error: 'Undo is available for recent Demo Mode voice actions only.' });
      return;
    }
    res.json({ snapshot: getDemoWorkspaceSnapshot() });
  });

  // Speech Synthesis (Gemini 3.8 Flash Lite TTS)
  app.post('/api/voice/speak', async (req, res) => {
    try {
      const ctx = await resolveContext(req, res);
      if (!ctx) return;
      const { text, language } = req.body as { text: string; language?: LanguageCode };
      if (!text?.trim()) {
        res.status(400).json({ error: 'Text is required.' });
        return;
      }
      const lang: LanguageCode = language && VALID_LANGS.includes(language) ? language : 'en';
      const { audioBase64, mimeType } = await synthesizeSpeechWithGemini(text.trim(), lang);
      res.json({ audioBase64, mimeType });
    } catch (err) {
      const status = err instanceof GeminiApiError ? err.statusCode : 500;
      const code = err instanceof GeminiApiError ? err.code : undefined;
      res.status(status).json({
        ...(code ? { code } : {}),
        error: err instanceof Error ? err.message : 'Failed to synthesize speech.',
      });
    }
  });

  // AI Business Co-Pilot Q&A + Persistent Conversations
  app.get('/api/copilot/conversations', async (req, res) => {
    try {
      const ctx = await resolveContext(req, res);
      if (!ctx) return;
      const conversations =
        ctx.mode === 'demo'
          ? demoListConversations()
          : await db.dbListConversations(ctx.user, ctx.businessId);
      res.json({ conversations });
    } catch (err) {
      sendRouteError(res, err, 500, 'Failed to load AI Co-Pilot conversations.');
    }
  });

  app.post('/api/copilot/conversations', async (req, res) => {
    try {
      const ctx = await resolveContext(req, res);
      if (!ctx) return;
      const title = String((req.body as { title?: string }).title || 'New Co-Pilot Chat').trim();
      const conversation =
        ctx.mode === 'demo'
          ? demoCreateConversation(title)
          : await db.dbCreateConversation(ctx.user, title, ctx.businessId);
      res.status(201).json({ conversation });
    } catch (err) {
      sendRouteError(res, err, 400, 'Failed to create conversation.');
    }
  });

  app.patch('/api/copilot/conversations/:id', async (req, res) => {
    try {
      const ctx = await resolveContext(req, res);
      if (!ctx) return;
      const title = String((req.body as { title?: string }).title || '').trim();
      if (!title) {
        res.status(400).json({ error: 'Conversation title is required.' });
        return;
      }
      const conversation =
        ctx.mode === 'demo'
          ? demoRenameConversation(req.params.id, title)
          : await db.dbRenameConversation(ctx.user, req.params.id, title, ctx.businessId);
      if (!conversation) {
        res.status(404).json({ error: 'Conversation not found.' });
        return;
      }
      res.json({ conversation });
    } catch (err) {
      sendRouteError(res, err, 400, 'Failed to rename conversation.');
    }
  });

  app.delete('/api/copilot/conversations/:id', async (req, res) => {
    try {
      const ctx = await resolveContext(req, res);
      if (!ctx) return;
      const deleted =
        ctx.mode === 'demo'
          ? demoDeleteConversation(req.params.id)
          : await db.dbDeleteConversation(ctx.user, req.params.id, ctx.businessId);
      if (!deleted) {
        res.status(404).json({ error: 'Conversation not found.' });
        return;
      }
      res.json({ deleted: true });
    } catch (err) {
      sendRouteError(res, err, 500, 'Failed to delete conversation.');
    }
  });

  app.delete('/api/copilot/conversations', async (req, res) => {
    try {
      const ctx = await resolveContext(req, res);
      if (!ctx) return;
      if (ctx.mode === 'demo') {
        demoClearAllConversations();
      } else {
        await db.dbClearAllConversations(ctx.user, ctx.businessId);
      }
      res.json({ cleared: true });
    } catch (err) {
      sendRouteError(res, err, 500, 'Failed to clear conversations.');
    }
  });

  app.post('/api/copilot', async (req, res) => {
    try {
      const ctx = await resolveContext(req, res);
      if (!ctx) return;
      const { question, language, languageMode, conversationId, history } = req.body as {
        question: string;
        language?: LanguageCode;
        languageMode?: 'auto' | 'manual';
        conversationId?: string;
        history?: Array<{ role: 'user' | 'assistant'; text: string }>;
      };
      if (!question?.trim()) {
        res.status(400).json({ error: 'Question cannot be empty.' });
        return;
      }
      const lang: LanguageCode = language && VALID_LANGS.includes(language) ? language : 'en';
      const mode: 'auto' | 'manual' = languageMode === 'manual' ? 'manual' : 'auto';
      const cleanHistory = Array.isArray(history)
        ? history
            .filter(
              (h) =>
                h &&
                (h.role === 'user' || h.role === 'assistant') &&
                typeof h.text === 'string' &&
                h.text.trim().length > 0
            )
            .slice(-8)
        : [];
      const snapshot = await getSnapshotForContext(ctx);
      const result = await askBusinessCopilotWithGemini(question.trim(), snapshot, lang, cleanHistory, mode);

      let conversation = null;
      try {
        conversation =
          ctx.mode === 'demo'
            ? demoAppendConversationTurn(
                conversationId || '',
                question.trim(),
                result.answer,
                result.detectedLanguage,
                mode
              )
            : await db.dbAppendConversationTurn(
                ctx.user,
                conversationId,
                question.trim(),
                result.answer,
                result.detectedLanguage,
                mode,
                ctx.businessId
              );
      } catch {
        // Non-fatal if user DB hasn't created ai_conversations table yet; answer is still returned
      }

      res.json({
        answer: result.answer,
        detectedLanguage: result.detectedLanguage,
        conversation,
      });
    } catch (err) {
      const status = err instanceof GeminiApiError ? err.statusCode : 500;
      const code = err instanceof GeminiApiError ? err.code : undefined;
      res.status(status).json({
        ...(code ? { code } : {}),
        error: err instanceof Error ? err.message : 'AI Co-Pilot error.',
      });
    }
  });

  // AI Business Insights (7-Area Structured Advice)
  app.post('/api/reports/insights', async (req, res) => {
    try {
      const ctx = await resolveContext(req, res);
      if (!ctx) return;
      const { language } = req.body as { language?: LanguageCode };
      const lang: LanguageCode = language && VALID_LANGS.includes(language) ? language : 'en';
      const snapshot = await getSnapshotForContext(ctx);
      const insights = await generateBusinessInsightsWithGemini(snapshot, lang);
      await notifHub
        .notifyAiReportReady({
          mode: ctx.mode,
          snapshot,
          userId: ctx.mode === 'demo' ? 'demo-user-001' : ctx.user.id,
          reportType: 'insights',
        })
        .catch(() => {});
      res.json({ insights });
    } catch (err) {
      const status = err instanceof GeminiApiError ? err.statusCode : 500;
      const code = err instanceof GeminiApiError ? err.code : undefined;
      res.status(status).json({
        ...(code ? { code } : {}),
        error: err instanceof Error ? err.message : 'Failed to generate AI advice.',
      });
    }
  });

  // AI Daily Briefing
  app.post('/api/reports/briefing', async (req, res) => {
    try {
      const ctx = await resolveContext(req, res);
      if (!ctx) return;
      const { language } = req.body as { language?: LanguageCode };
      const lang: LanguageCode = language && VALID_LANGS.includes(language) ? language : 'en';
      const snapshot = await getSnapshotForContext(ctx);
      const briefing = await generateDailyBriefingWithGemini(snapshot, lang);
      await notifHub
        .notifyAiReportReady({
          mode: ctx.mode,
          snapshot,
          userId: ctx.mode === 'demo' ? 'demo-user-001' : ctx.user.id,
          reportType: 'briefing',
        })
        .catch(() => {});
      res.json({ briefing });
    } catch (err) {
      const status = err instanceof GeminiApiError ? err.statusCode : 500;
      const code = err instanceof GeminiApiError ? err.code : undefined;
      res.status(status).json({
        ...(code ? { code } : {}),
        error: err instanceof Error ? err.message : 'Failed to generate daily briefing.',
      });
    }
  });

  if (options.mountApi404 !== false) {
    // Ensure unknown /api/* routes always return JSON (never fall through to SPA HTML)
    app.use('/api', (req, res) => {
      res.status(404).json({
        code: 'API_NOT_FOUND',
        error: `API endpoint not found: ${req.method} ${req.originalUrl}`,
      });
    });
  }

  // Express JSON error middleware (handles invalid JSON bodies, oversized payloads, or unhandled errors cleanly)
  app.use((err: unknown, req: Request, res: Response, next: express.NextFunction) => {
    if (res.headersSent) {
      next(err);
      return;
    }
    const errObj = err as { status?: number; statusCode?: number; type?: string; message?: string };
    const status = errObj?.status || errObj?.statusCode || (errObj?.type === 'entity.parse.failed' ? 400 : 500);
    const message =
      errObj?.type === 'entity.parse.failed'
        ? 'Invalid JSON request payload.'
        : errObj?.message || 'Unexpected internal server error.';

    if (req.originalUrl.startsWith('/api') || req.accepts('json')) {
      res.status(status).json({
        code: errObj?.type === 'entity.parse.failed' ? 'INVALID_JSON_BODY' : 'SERVER_ERROR',
        error: message,
      });
      return;
    }
    res.status(status).json({ error: message });
  });

  return app;
}

export { isViteHmrDisabled };
