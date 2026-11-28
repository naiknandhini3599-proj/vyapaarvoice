import fs from 'node:fs';
import path from 'node:path';
import { generateVAPIDKeys, sendNotification, setVapidDetails } from 'web-push';
import type { BusinessReminderRecord } from '../shared/types.ts';

export interface StoredPushSubscription {
  endpoint: string;
  p256dh: string;
  auth: string;
  businessId: string;
  userId?: string;
  userAgent?: string;
  updatedAt: string;
}

interface VapidKeyPair {
  publicKey: string;
  privateKey: string;
  subject: string;
}

let cachedVapidKeys: VapidKeyPair | null = null;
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

function getVapidKeysFilePath(): string {
  return path.join(getDataDirectory(), 'vapid-keys.json');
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

function ensureVapidConfigured(): VapidKeyPair {
  if (cachedVapidKeys) return cachedVapidKeys;

  const envPub = process.env.VAPID_PUBLIC_KEY?.trim();
  const envPriv = process.env.VAPID_PRIVATE_KEY?.trim();
  const subject = (process.env.VAPID_SUBJECT || 'mailto:support@vyapaarvoice.local').trim();

  if (envPub && envPriv) {
    cachedVapidKeys = { publicKey: envPub, privateKey: envPriv, subject };
  } else {
    let loaded: VapidKeyPair | null = null;
    try {
      const file = getVapidKeysFilePath();
      if (fs.existsSync(file)) {
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<VapidKeyPair>;
        if (parsed.publicKey && parsed.privateKey) {
          loaded = {
            publicKey: parsed.publicKey,
            privateKey: parsed.privateKey,
            subject: parsed.subject || subject,
          };
        }
      }
    } catch {
      loaded = null;
    }

    if (!loaded) {
      const generated = generateVAPIDKeys();
      loaded = {
        publicKey: generated.publicKey,
        privateKey: generated.privateKey,
        subject,
      };
      try {
        const file = getVapidKeysFilePath();
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, JSON.stringify(loaded, null, 2), 'utf8');
      } catch {
        // Ephemeral filesystem fallback — keys remain active in memory for this process
      }
    }
    cachedVapidKeys = loaded;
  }

  setVapidDetails(cachedVapidKeys.subject, cachedVapidKeys.publicKey, cachedVapidKeys.privateKey);
  return cachedVapidKeys;
}

export function getVapidPublicKey(): string {
  return ensureVapidConfigured().publicKey;
}

export function saveLocalPushSubscription(sub: StoredPushSubscription) {
  localSubscriptions.set(sub.endpoint, sub);
  persistLocalSubscriptions();
}

export function removeLocalPushSubscription(endpoint: string) {
  localSubscriptions.delete(endpoint);
  persistLocalSubscriptions();
}

export function listLocalPushSubscriptions(businessId?: string): StoredPushSubscription[] {
  const all = [...localSubscriptions.values()];
  return businessId ? all.filter((s) => s.businessId === businessId) : all;
}

export async function sendPushNotificationToTargets(
  targets: Array<{ endpoint: string; p256dh: string; auth: string }>,
  payload: {
    title: string;
    body: string;
    tag?: string;
    url?: string;
    reminderId?: string;
  },
  onInvalidEndpoint?: (endpoint: string) => Promise<void> | void
): Promise<{ sent: number; failed: number; removed: number }> {
  if (targets.length === 0) {
    return { sent: 0, failed: 0, removed: 0 };
  }
  ensureVapidConfigured();

  let sent = 0;
  let failed = 0;
  let removed = 0;

  await Promise.all(
    targets.map(async (sub) => {
      try {
        await sendNotification(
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
  >
) {
  if (schedulerTimer) return;
  ensureVapidConfigured();

  const runTick = async () => {
    try {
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
          await sendPushNotificationToTargets(
            job.subscriptions,
            {
              title: `${job.businessName} — Reminder Due`,
              body: `${rem.title} (${rem.category})`,
              tag: `vv-reminder-${rem.id}`,
              reminderId: rem.id,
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
}

export function stopReminderPushScheduler() {
  if (schedulerTimer) {
    clearInterval(schedulerTimer);
    schedulerTimer = null;
  }
}
