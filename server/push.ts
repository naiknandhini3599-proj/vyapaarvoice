import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { generateVAPIDKeys, sendNotification, setVapidDetails } from 'web-push';
import { deriveDeviceLabel } from '../shared/notifications.ts';
import type { BusinessReminderRecord, PushSubscriptionDevice } from '../shared/types.ts';

export interface StoredPushSubscription {
  id?: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  businessId: string;
  userId?: string;
  userAgent?: string;
  deviceLabel?: string;
  createdAt?: string;
  lastUsedAt?: string | null;
  isActive?: boolean;
  updatedAt: string;
}

export type PushConfigStatus = 'configured' | 'not_configured' | 'configuration_error';
export type ReminderSchedulerStatus =
  | 'running'
  | 'disabled_not_configured'
  | 'disabled_config_error';

export interface VapidValidationResult {
  status: PushConfigStatus;
  configured: boolean;
  publicKeyConfigured: boolean;
  subjectConfigured: boolean;
  publicKey: string | null;
  subject: string;
  error?: string;
}

export interface PushDiagnostics {
  status: PushConfigStatus;
  configured: boolean;
  publicKeyConfigured: boolean;
  schedulerStatus: ReminderSchedulerStatus;
  subjectConfigured: boolean;
  error?: string;
}

interface ValidatedVapidInternal {
  publicKey: string;
  privateKey: string;
  subject: string;
}

const DEFAULT_VAPID_SUBJECT = 'mailto:support@vyapaarvoice.local';
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const BARE_EMAIL_RE = /^[^\s@:/]+@[^\s@:/]+\.[^\s@:/]+$/;
const PLACEHOLDER_RE = /(?:your[-_]|placeholder|example|changeme|replace[-_]?me|<vapid)/i;

let cachedSignature: string | null = null;
let cachedValidation: VapidValidationResult | null = null;
let cachedInternalKeys: ValidatedVapidInternal | null = null;

const localSubscriptions = new Map<string, StoredPushSubscription>();
const sentReminderNotificationMap = new Map<string, number>();
let schedulerTimer: NodeJS.Timeout | null = null;

function getDataDirectory(): string {
  const configured = process.env.DATA_DIR?.trim();
  return configured || path.join(process.cwd(), 'data');
}

function getPushStoreFilePath(): string {
  return path.join(getDataDirectory(), 'push-subscriptions.json');
}

function hydrateLocalSubscriptions() {
  if (process.env.LOCAL_PERSISTENCE === 'false') return;
  try {
    const file = getPushStoreFilePath();
    if (!fs.existsSync(file)) return;
    const raw = fs.readFileSync(file, 'utf8');
    if (!raw.trim()) return;
    const rows = JSON.parse(raw) as StoredPushSubscription[];
    if (Array.isArray(rows)) {
      for (const r of rows) {
        if (r?.endpoint && r?.p256dh && r?.auth) {
          localSubscriptions.set(r.endpoint, r);
        }
      }
    }
  } catch {
    // Ignore unreadable local cache
  }
}

function persistLocalSubscriptions() {
  if (process.env.LOCAL_PERSISTENCE === 'false') return;
  try {
    const file = getPushStoreFilePath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify([...localSubscriptions.values()], null, 2), 'utf8');
    fs.renameSync(tmp, file);
  } catch {
    // Non-fatal in ephemeral containers
  }
}

hydrateLocalSubscriptions();

function normalizeEnvSecret(raw: string | undefined, varName: string): { value: string; error?: string } {
  if (raw === undefined || raw === null) return { value: '' };
  let trimmed = String(raw).trim();
  if (!trimmed) return { value: '' };

  const startsQuote = trimmed[0] === '"' || trimmed[0] === "'";
  const endsQuote = trimmed[trimmed.length - 1] === '"' || trimmed[trimmed.length - 1] === "'";

  if (startsQuote && endsQuote && trimmed.length >= 2) {
    if (trimmed[0] !== trimmed[trimmed.length - 1]) {
      return { value: '', error: `${varName} has mismatched surrounding quotation marks.` };
    }
    trimmed = trimmed.slice(1, -1).trim();
  } else if (startsQuote || endsQuote) {
    return { value: '', error: `${varName} has an unmatched quotation mark.` };
  }

  return { value: trimmed };
}

function validateVapidKeyString(
  key: string,
  varName: 'VAPID_PUBLIC_KEY' | 'VAPID_PRIVATE_KEY',
  expectedBytes: 65 | 32
): { buffer?: Buffer; error?: string } {
  if (PLACEHOLDER_RE.test(key)) {
    return {
      error: `${varName} appears to contain a placeholder value. Generate a real key pair with "npm run vapid:generate".`,
    };
  }
  if (/\s/.test(key)) {
    return {
      error: `${varName} contains internal whitespace or newlines. Remove all spaces/line breaks.`,
    };
  }
  if (/[+/=]/.test(key)) {
    return {
      error: `${varName} must use unpadded Base64URL encoding (- and _ instead of + and /, with no = padding).`,
    };
  }
  if (!BASE64URL_RE.test(key)) {
    return {
      error: `${varName} contains invalid characters; expected unpadded Base64URL.`,
    };
  }

  const decoded = Buffer.from(key, 'base64url');
  if (decoded.toString('base64url') !== key) {
    return {
      error: `${varName} is not a canonical Base64URL string.`,
    };
  }

  if (decoded.length !== expectedBytes) {
    if (expectedBytes === 65 && decoded.length === 32) {
      return {
        error: `VAPID_PUBLIC_KEY decoded to 32 bytes (looks like a private key); expected 65 bytes for an uncompressed P-256 public key.`,
      };
    }
    if (expectedBytes === 32 && decoded.length === 65) {
      return {
        error: `VAPID_PRIVATE_KEY decoded to 65 bytes (looks like a public key); expected 32 bytes for a P-256 private key.`,
      };
    }
    return {
      error: `${varName} decoded to ${decoded.length} bytes; expected ${expectedBytes} bytes.`,
    };
  }

  if (expectedBytes === 65 && decoded[0] !== 0x04) {
    return {
      error: `VAPID_PUBLIC_KEY must represent an uncompressed EC P-256 point (leading byte 0x04).`,
    };
  }

  return { buffer: decoded };
}

function normalizeAndValidateSubject(rawSubject: string | undefined): {
  subject: string;
  configured: boolean;
  error?: string;
} {
  const norm = normalizeEnvSecret(rawSubject, 'VAPID_SUBJECT');
  if (norm.error) {
    return { subject: DEFAULT_VAPID_SUBJECT, configured: false, error: norm.error };
  }
  if (!norm.value) {
    return { subject: DEFAULT_VAPID_SUBJECT, configured: false };
  }
  const candidate = BARE_EMAIL_RE.test(norm.value) ? `mailto:${norm.value}` : norm.value;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'mailto:' && parsed.protocol !== 'https:') {
      return {
        subject: DEFAULT_VAPID_SUBJECT,
        configured: true,
        error: `VAPID_SUBJECT must use a mailto: or https: URL (received protocol "${parsed.protocol}").`,
      };
    }
    return { subject: candidate, configured: true };
  } catch {
    return {
      subject: DEFAULT_VAPID_SUBJECT,
      configured: true,
      error: 'VAPID_SUBJECT is not a valid mailto: or https: URL.',
    };
  }
}

export function validateVapidConfig(input?: {
  publicKey?: string;
  privateKey?: string;
  subject?: string;
}): { validation: VapidValidationResult; internal: ValidatedVapidInternal | null } {
  const rawPub = input ? input.publicKey : process.env.VAPID_PUBLIC_KEY;
  const rawPriv = input ? input.privateKey : process.env.VAPID_PRIVATE_KEY;
  const rawSub = input ? input.subject : process.env.VAPID_SUBJECT;

  const subjectCheck = normalizeAndValidateSubject(rawSub);
  const pubNorm = normalizeEnvSecret(rawPub, 'VAPID_PUBLIC_KEY');
  const privNorm = normalizeEnvSecret(rawPriv, 'VAPID_PRIVATE_KEY');

  if (pubNorm.error) {
    return {
      validation: {
        status: 'configuration_error',
        configured: false,
        publicKeyConfigured: false,
        subjectConfigured: subjectCheck.configured,
        publicKey: null,
        subject: subjectCheck.subject,
        error: pubNorm.error,
      },
      internal: null,
    };
  }
  if (privNorm.error) {
    return {
      validation: {
        status: 'configuration_error',
        configured: false,
        publicKeyConfigured: false,
        subjectConfigured: subjectCheck.configured,
        publicKey: null,
        subject: subjectCheck.subject,
        error: privNorm.error,
      },
      internal: null,
    };
  }

  const pub = pubNorm.value;
  const priv = privNorm.value;

  if (!pub && !priv) {
    return {
      validation: {
        status: 'not_configured',
        configured: false,
        publicKeyConfigured: false,
        subjectConfigured: subjectCheck.configured,
        publicKey: null,
        subject: subjectCheck.subject,
      },
      internal: null,
    };
  }

  if (!pub && priv) {
    return {
      validation: {
        status: 'configuration_error',
        configured: false,
        publicKeyConfigured: false,
        subjectConfigured: subjectCheck.configured,
        publicKey: null,
        subject: subjectCheck.subject,
        error: 'VAPID_PUBLIC_KEY is missing while VAPID_PRIVATE_KEY is set.',
      },
      internal: null,
    };
  }

  if (pub && !priv) {
    return {
      validation: {
        status: 'configuration_error',
        configured: false,
        publicKeyConfigured: false,
        subjectConfigured: subjectCheck.configured,
        publicKey: null,
        subject: subjectCheck.subject,
        error: 'VAPID_PRIVATE_KEY is missing while VAPID_PUBLIC_KEY is set.',
      },
      internal: null,
    };
  }

  const pubDecoded = validateVapidKeyString(pub, 'VAPID_PUBLIC_KEY', 65);
  if (pubDecoded.error || !pubDecoded.buffer) {
    return {
      validation: {
        status: 'configuration_error',
        configured: false,
        publicKeyConfigured: false,
        subjectConfigured: subjectCheck.configured,
        publicKey: null,
        subject: subjectCheck.subject,
        error: pubDecoded.error || 'VAPID_PUBLIC_KEY is invalid.',
      },
      internal: null,
    };
  }

  const privDecoded = validateVapidKeyString(priv, 'VAPID_PRIVATE_KEY', 32);
  if (privDecoded.error || !privDecoded.buffer) {
    return {
      validation: {
        status: 'configuration_error',
        configured: false,
        publicKeyConfigured: false,
        subjectConfigured: subjectCheck.configured,
        publicKey: null,
        subject: subjectCheck.subject,
        error: privDecoded.error || 'VAPID_PRIVATE_KEY is invalid.',
      },
      internal: null,
    };
  }

  try {
    const ecdh = crypto.createECDH('prime256v1');
    ecdh.setPrivateKey(privDecoded.buffer);
    const derivedPublic = ecdh.getPublicKey();
    if (derivedPublic.length !== 65 || Buffer.compare(derivedPublic, pubDecoded.buffer) !== 0) {
      return {
        validation: {
          status: 'configuration_error',
          configured: false,
          publicKeyConfigured: false,
          subjectConfigured: subjectCheck.configured,
          publicKey: null,
          subject: subjectCheck.subject,
          error: 'VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY do not belong to the same EC P-256 key pair.',
        },
        internal: null,
      };
    }
  } catch {
    return {
      validation: {
        status: 'configuration_error',
        configured: false,
        publicKeyConfigured: false,
        subjectConfigured: subjectCheck.configured,
        publicKey: null,
        subject: subjectCheck.subject,
        error: 'VAPID_PRIVATE_KEY is not a valid EC P-256 private scalar.',
      },
      internal: null,
    };
  }

  if (subjectCheck.error) {
    return {
      validation: {
        status: 'configuration_error',
        configured: false,
        publicKeyConfigured: false,
        subjectConfigured: subjectCheck.configured,
        publicKey: null,
        subject: subjectCheck.subject,
        error: subjectCheck.error,
      },
      internal: null,
    };
  }

  return {
    validation: {
      status: 'configured',
      configured: true,
      publicKeyConfigured: true,
      subjectConfigured: subjectCheck.configured,
      publicKey: pub,
      subject: subjectCheck.subject,
    },
    internal: {
      publicKey: pub,
      privateKey: priv,
      subject: subjectCheck.subject,
    },
  };
}

function evaluateCurrentEnvAndApply(): VapidValidationResult {
  const sig = `${process.env.VAPID_PUBLIC_KEY ?? ''}\0${process.env.VAPID_PRIVATE_KEY ?? ''}\0${process.env.VAPID_SUBJECT ?? ''}`;
  if (cachedSignature === sig && cachedValidation) {
    return cachedValidation;
  }

  const { validation, internal } = validateVapidConfig();
  if (validation.status === 'configured' && internal) {
    try {
      setVapidDetails(internal.subject, internal.publicKey, internal.privateKey);
      cachedInternalKeys = internal;
      cachedValidation = validation;
      cachedSignature = sig;
      return validation;
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to apply VAPID details.';
      const failed: VapidValidationResult = {
        status: 'configuration_error',
        configured: false,
        publicKeyConfigured: false,
        subjectConfigured: validation.subjectConfigured,
        publicKey: null,
        subject: validation.subject,
        error: msg,
      };
      cachedInternalKeys = null;
      cachedValidation = failed;
      cachedSignature = sig;
      return failed;
    }
  }

  cachedInternalKeys = null;
  cachedValidation = validation;
  cachedSignature = sig;
  return validation;
}

export function resetPushServiceCacheForTests(): void {
  cachedSignature = null;
  cachedValidation = null;
  cachedInternalKeys = null;
}

export function initPushService(): PushDiagnostics {
  evaluateCurrentEnvAndApply();
  return getPushDiagnostics();
}

export function getPushDiagnostics(): PushDiagnostics {
  const res = evaluateCurrentEnvAndApply();
  const schedulerStatus: ReminderSchedulerStatus =
    schedulerTimer && res.status === 'configured'
      ? 'running'
      : res.status === 'configuration_error'
        ? 'disabled_config_error'
        : 'disabled_not_configured';

  return {
    status: res.status,
    configured: res.configured,
    publicKeyConfigured: res.publicKeyConfigured,
    schedulerStatus,
    subjectConfigured: res.subjectConfigured,
    error: res.error,
  };
}

export function getVapidPublicKey(): string | null {
  const res = evaluateCurrentEnvAndApply();
  return res.status === 'configured' ? res.publicKey : null;
}

export function generateValidatedVapidKeys(): {
  publicKey: string;
  privateKey: string;
  subject: string;
} {
  const generated = generateVAPIDKeys();
  const checked = validateVapidConfig({
    publicKey: generated.publicKey,
    privateKey: generated.privateKey,
    subject: DEFAULT_VAPID_SUBJECT,
  });
  if (checked.validation.status !== 'configured' || !checked.internal) {
    throw new Error(checked.validation.error || 'Generated VAPID keys failed cryptographic validation.');
  }
  return checked.internal;
}

export function saveLocalPushSubscription(sub: StoredPushSubscription) {
  const existing = localSubscriptions.get(sub.endpoint);
  const now = new Date().toISOString();
  localSubscriptions.set(sub.endpoint, {
    ...sub,
    id: sub.id || existing?.id || crypto.randomUUID(),
    deviceLabel: sub.deviceLabel || deriveDeviceLabel(sub.userAgent),
    createdAt: sub.createdAt || existing?.createdAt || now,
    lastUsedAt: sub.lastUsedAt ?? existing?.lastUsedAt ?? null,
    isActive: sub.isActive !== false,
    updatedAt: sub.updatedAt || now,
  });
  persistLocalSubscriptions();
}

export function removeLocalPushSubscription(endpoint: string) {
  localSubscriptions.delete(endpoint);
  persistLocalSubscriptions();
}

export function removeLocalPushSubscriptionById(businessId: string, id: string, userId?: string): boolean {
  for (const [ep, sub] of localSubscriptions.entries()) {
    if (sub.businessId !== businessId) continue;
    if (userId && sub.userId && sub.userId !== userId) continue;
    if ((sub.id || '') === id) {
      localSubscriptions.delete(ep);
      persistLocalSubscriptions();
      return true;
    }
  }
  return false;
}

export function listLocalPushSubscriptions(businessId?: string): StoredPushSubscription[] {
  const all = [...localSubscriptions.values()];
  return businessId ? all.filter((s) => s.businessId === businessId) : all;
}

export function listLocalPushSubscriptionDevices(businessId: string, userId?: string): PushSubscriptionDevice[] {
  return [...localSubscriptions.values()]
    .filter((s) => s.businessId === businessId && (!userId || !s.userId || s.userId === userId))
    .map((s) => ({
      id: s.id || crypto.createHash('sha256').update(s.endpoint).digest('hex').slice(0, 16),
      businessId: s.businessId,
      userId: s.userId || null,
      endpoint: s.endpoint,
      userAgent: s.userAgent || '',
      deviceLabel: s.deviceLabel || deriveDeviceLabel(s.userAgent),
      createdAt: s.createdAt || s.updatedAt,
      lastUsedAt: s.lastUsedAt ?? null,
      isActive: s.isActive !== false,
    }));
}

export interface WebPushPayload {
  title: string;
  body: string;
  tag?: string;
  url?: string;
  reminderId?: string;
  notificationId?: string;
  businessName?: string;
  category?: string;
  relatedRecordId?: string | null;
  relatedRecordType?: string | null;
  module?: string;
}

export async function sendPushNotificationToTargets(
  targets: Array<{ endpoint: string; p256dh: string; auth: string }>,
  payload: WebPushPayload,
  onInvalidEndpoint?: (endpoint: string) => Promise<void> | void,
  sendFn: typeof sendNotification = sendNotification
): Promise<{ sent: number; failed: number; removed: number }> {
  const status = evaluateCurrentEnvAndApply();
  if (status.status !== 'configured' || !cachedInternalKeys) {
    throw new Error(
      status.error || 'Web Push notifications are not configured on the server.'
    );
  }
  if (targets.length === 0) {
    return { sent: 0, failed: 0, removed: 0 };
  }

  let sent = 0;
  let failed = 0;
  let removed = 0;

  await Promise.all(
    targets.map(async (sub) => {
      try {
        await sendFn(
          {
            endpoint: sub.endpoint,
            keys: { p256dh: sub.p256dh, auth: sub.auth },
          },
          JSON.stringify(payload),
          { TTL: 3600 }
        );
        sent += 1;
      } catch (err) {
        const statusCode = (err as { statusCode?: number })?.statusCode;
        if (statusCode === 404 || statusCode === 410) {
          removed += 1;
          removeLocalPushSubscription(sub.endpoint);
          if (onInvalidEndpoint) {
            await onInvalidEndpoint(sub.endpoint);
          }
        } else {
          failed += 1;
        }
      }
    })
  );

  return { sent, failed, removed };
}

export function isReminderDueForPush(r: BusinessReminderRecord, now = new Date()): boolean {
  if (r.isCompleted || !r.dueDate) return false;
  const dueTime = r.dueTime && /^\d{2}:\d{2}/.test(r.dueTime) ? r.dueTime.slice(0, 5) : '09:00';
  const dueMs = new Date(`${r.dueDate}T${dueTime}:00`).getTime();
  if (!Number.isFinite(dueMs)) return false;
  return dueMs <= now.getTime();
}

export function startReminderPushScheduler(
  fetchJobs: () => Promise<
    Array<{
      businessId: string;
      businessName: string;
      reminders: BusinessReminderRecord[];
      subscriptions: Array<{ endpoint: string; p256dh: string; auth: string }>;
      onExpired?: (endpoint: string) => Promise<void> | void;
      onNotified?: (reminderId: string) => Promise<void> | void;
    }>
  >,
  onReminderDue?: (job: { businessId: string; businessName: string }, reminder: BusinessReminderRecord) => Promise<void>
): PushDiagnostics {
  const status = evaluateCurrentEnvAndApply();
  if (status.status !== 'configured') {
    stopReminderPushScheduler();
    if (status.status === 'configuration_error') {
      console.warn(`[push] Web Push disabled (configuration_error): ${status.error || 'Invalid VAPID configuration.'}`);
    } else {
      console.info('[push] Web Push not_configured (VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY unset); reminder push scheduler skipped.');
    }
    return getPushDiagnostics();
  }

  if (schedulerTimer) return getPushDiagnostics();

  const runTick = async () => {
    try {
      const current = evaluateCurrentEnvAndApply();
      if (current.status !== 'configured') return;
      const jobs = await fetchJobs();
      const nowMs = Date.now();
      for (const job of jobs) {
        if (!job.subscriptions.length || !job.reminders.length) continue;
        for (const rem of job.reminders) {
          if (!isReminderDueForPush(rem)) continue;
          const prevSentMs = sentReminderNotificationMap.get(rem.id) || 0;
          // Suppress duplicate push alerts for the same reminder within 4 hours
          if (nowMs - prevSentMs < 4 * 60 * 60 * 1000) continue;

          sentReminderNotificationMap.set(rem.id, nowMs);
          if (onReminderDue) {
            await onReminderDue({ businessId: job.businessId, businessName: job.businessName }, rem).catch(() => {});
          }
          await sendPushNotificationToTargets(
            job.subscriptions,
            {
              title: `${job.businessName} — Reminder Due`,
              body: `${rem.title} (${rem.category})`,
              tag: `vv-reminder-${rem.id}`,
              reminderId: rem.id,
              relatedRecordId: rem.id,
              relatedRecordType: 'reminder',
              category: 'reminders',
              businessName: job.businessName,
              module: 'reminders',
              url: `/?module=reminders&reminderId=${encodeURIComponent(rem.id)}`,
            },
            job.onExpired
          );
          if (job.onNotified) {
            await job.onNotified(rem.id);
          }
        }
      }
    } catch {
      // Never crash scheduler loop on transient network/DB errors
    }
  };

  schedulerTimer = setInterval(() => {
    void runTick();
  }, 60_000);
  schedulerTimer.unref?.();
  console.info('[push] Reminder Web Push scheduler started.');
  return getPushDiagnostics();
}

export function stopReminderPushScheduler() {
  if (schedulerTimer) {
    clearInterval(schedulerTimer);
    schedulerTimer = null;
  }
}
