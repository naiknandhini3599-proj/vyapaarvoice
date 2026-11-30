import type {
  AppModuleId,
  BusinessReminderRecord,
  NotificationCategory,
  NotificationPreferences,
  NotificationPriority,
} from '../../shared/types.ts';
import { deriveDeviceLabel } from '../../shared/notifications.ts';
import { apiFetchJson } from '../lib/api.ts';

const SOUND_MUTE_KEY = 'vv_reminder_sound_muted';
const SNOOZED_MAP_KEY = 'vv_reminder_snoozed';
const NOTIFIED_SET_KEY = 'vv_reminder_notified';

const playedNotificationIds = new Set<string>();

export function isReminderSoundMuted(): boolean {
  if (typeof window === 'undefined') return false;
  return window.localStorage.getItem(SOUND_MUTE_KEY) === 'true';
}

export function setReminderSoundMuted(muted: boolean): void {
  if (typeof window === 'undefined') return;
  window.localStorage.setItem(SOUND_MUTE_KEY, muted ? 'true' : 'false');
}

export function getSnoozedMap(): Record<string, number> {
  if (typeof window === 'undefined') return {};
  try {
    return JSON.parse(window.localStorage.getItem(SNOOZED_MAP_KEY) || '{}') as Record<string, number>;
  } catch {
    return {};
  }
}

export function snoozeReminderForMinutes(reminderId: string, minutes = 10): void {
  if (typeof window === 'undefined') return;
  const current = getSnoozedMap();
  current[reminderId] = Date.now() + minutes * 60 * 1000;
  window.localStorage.setItem(SNOOZED_MAP_KEY, JSON.stringify(current));
}

export function getNotifiedKeys(): Set<string> {
  if (typeof window === 'undefined') return new Set();
  try {
    const arr = JSON.parse(window.localStorage.getItem(NOTIFIED_SET_KEY) || '[]') as string[];
    return new Set(arr.slice(-100));
  } catch {
    return new Set();
  }
}

export function markReminderNotified(key: string): void {
  if (typeof window === 'undefined') return;
  const set = getNotifiedKeys();
  set.add(key);
  window.localStorage.setItem(NOTIFIED_SET_KEY, JSON.stringify(Array.from(set).slice(-100)));
}

function shouldPlayCategorySound(
  category: NotificationCategory | undefined,
  prefs?: NotificationPreferences | null
): boolean {
  if (!prefs) return true;
  if (!prefs.soundEnabled) return false;
  if (prefs.volume <= 0) return false;
  if (!category) return true;
  if (category === 'orders') return prefs.soundCategories.orders;
  if (category === 'payments') return prefs.soundCategories.payments;
  if (category === 'reminders') return prefs.soundCategories.reminders;
  if (category === 'inventory') return prefs.soundCategories.inventory;
  return true;
}

export async function playNotificationChime(options?: {
  priority?: NotificationPriority;
  category?: NotificationCategory;
  prefs?: NotificationPreferences | null;
  force?: boolean;
  notificationId?: string;
}): Promise<{ played: boolean; blockedByAutoplay: boolean; skipped?: boolean; reason?: string }> {
  const force = Boolean(options?.force);
  const notifId = options?.notificationId;
  if (notifId && !force) {
    if (playedNotificationIds.has(notifId)) {
      return { played: false, blockedByAutoplay: false, skipped: true, reason: 'duplicate' };
    }
    playedNotificationIds.add(notifId);
    if (playedNotificationIds.size > 300) {
      const oldest = playedNotificationIds.values().next().value;
      if (oldest) playedNotificationIds.delete(oldest);
    }
  }

  if (!force) {
    if (options?.prefs) {
      if (!shouldPlayCategorySound(options.category, options.prefs)) {
        return { played: false, blockedByAutoplay: false, skipped: true, reason: 'muted_by_preferences' };
      }
    } else if (isReminderSoundMuted()) {
      return { played: false, blockedByAutoplay: false, skipped: true, reason: 'muted' };
    }
  }

  if (typeof window === 'undefined') {
    return { played: false, blockedByAutoplay: false, reason: 'no_window' };
  }

  try {
    const AudioCtx =
      window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) {
      return { played: false, blockedByAutoplay: false, reason: 'unsupported' };
    }
    const ctx = new AudioCtx();
    if (ctx.state === 'suspended') {
      await ctx.resume();
    }
    if (ctx.state !== 'running') {
      await ctx.close().catch(() => {});
      return {
        played: false,
        blockedByAutoplay: true,
        reason: 'Browser paused audio until you interact with the page.',
      };
    }

    const volumePct = typeof options?.prefs?.volume === 'number' ? options.prefs.volume : 80;
    const clampedPct = Math.max(5, Math.min(100, volumePct));
    const peakGain = (clampedPct / 100) * 0.22;

    const now = ctx.currentTime;
    const playTone = (freq: number, start: number, duration: number, type: OscillatorType = 'sine') => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = type;
      osc.frequency.setValueAtTime(freq, start);
      gain.gain.setValueAtTime(0.001, start);
      gain.gain.exponentialRampToValueAtTime(Math.max(0.01, peakGain), start + 0.025);
      gain.gain.exponentialRampToValueAtTime(0.001, start + duration);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(start);
      osc.stop(start + duration);
    };

    if (options?.priority === 'high') {
      // Bright urgent three-tone alert chime (G5 -> B5 -> D6)
      playTone(783.99, now, 0.16, 'triangle');
      playTone(987.77, now + 0.14, 0.18, 'triangle');
      playTone(1174.66, now + 0.29, 0.34, 'sine');
    } else {
      // Warm gentle two-tone chime (E5 -> A5)
      playTone(659.25, now, 0.2, 'sine');
      playTone(880.0, now + 0.18, 0.32, 'sine');
    }

    window.setTimeout(() => {
      ctx.close().catch(() => {});
    }, 950);
    return { played: true, blockedByAutoplay: false };
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Autoplay blocked';
    return { played: false, blockedByAutoplay: true, reason: msg };
  }
}

export async function playReminderChimeDetailed(
  ignoreMute = false
): Promise<{ played: boolean; blockedByAutoplay: boolean; reason?: string }> {
  return playNotificationChime({
    priority: 'normal',
    category: 'reminders',
    force: ignoreMute,
  });
}

export async function playReminderChime(ignoreMute = false): Promise<boolean> {
  const res = await playReminderChimeDetailed(ignoreMute);
  return res.played;
}

export async function ensureNotificationServiceWorker(): Promise<ServiceWorkerRegistration | null> {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return null;
  try {
    const existing = await navigator.serviceWorker.getRegistration();
    if (existing) return existing;
    return await Promise.race<ServiceWorkerRegistration | null>([
      navigator.serviceWorker.ready,
      new Promise<null>((resolve) => {
        setTimeout(() => resolve(null), 2500);
      }),
    ]);
  } catch {
    return null;
  }
}

export function getBrowserNotificationPermission(): NotificationPermission | 'unsupported' {
  if (typeof window === 'undefined' || !('Notification' in window)) return 'unsupported';
  return window.Notification.permission;
}

export interface NotificationPermissionUiState {
  permission: NotificationPermission | 'unsupported';
  label:
    | 'Notifications Enabled'
    | 'Notifications Not Yet Enabled'
    | 'Notifications Blocked by Browser'
    | 'Browser Notifications Not Supported';
  description: string;
}

export function getNotificationPermissionUiState(): NotificationPermissionUiState {
  const permission = getBrowserNotificationPermission();
  if (permission === 'granted') {
    return {
      permission,
      label: 'Notifications Enabled',
      description: 'Your browser allows native alerts from VyapaarVoice when important updates happen.',
    };
  }
  if (permission === 'denied') {
    return {
      permission,
      label: 'Notifications Blocked by Browser',
      description:
        'Browser notifications are currently blocked. You can enable them from your browser\'s site settings.',
    };
  }
  if (permission === 'default') {
    return {
      permission,
      label: 'Notifications Not Yet Enabled',
      description: 'Allow notifications to get instant order, payment, reminder, and low-stock desktop/mobile alerts.',
    };
  }
  return {
    permission: 'unsupported',
    label: 'Browser Notifications Not Supported',
    description:
      'This browser or window does not support native Notification APIs. In-app alerts and sound chimes still work.',
  };
}

export interface BrowserInstructionItem {
  browser: string;
  steps: string[];
}

export function getBrowserEnableNotificationSteps(): BrowserInstructionItem[] {
  return [
    {
      browser: 'Chrome / Edge (Desktop)',
      steps: [
        'Click the Lock or Tune (Site Information) icon on the left side of the address bar.',
        'Find "Notifications" in the permissions list and change it from "Block" to "Allow".',
        'Reload or return to this tab — VyapaarVoice will detect the updated permission automatically.',
      ],
    },
    {
      browser: 'Safari (macOS)',
      steps: [
        'Open Safari → Settings (or Preferences) → Websites tab → Notifications.',
        'Locate this site in the list and switch its permission from "Deny" to "Allow".',
      ],
    },
    {
      browser: 'Firefox (Desktop)',
      steps: [
        'Click the Lock / Shield icon in the address bar next to the URL.',
        'Click the "x" next to "Blocked" beside Notifications, then refresh and click Enable Notifications.',
      ],
    },
    {
      browser: 'Mobile Chrome / Android PWA',
      steps: [
        'Tap the Tune / Lock icon in Chrome\'s address bar → Permissions → Notifications → Allow.',
        'If using an installed app icon, open Android App Info → Notifications → Enable All VyapaarVoice notifications.',
      ],
    },
  ];
}

export async function requestNotificationPermission(): Promise<NotificationPermission | 'unsupported'> {
  if (typeof window === 'undefined' || !('Notification' in window)) return 'unsupported';
  await ensureNotificationServiceWorker();
  return window.Notification.requestPermission();
}

export async function showBrowserAlertNotification(options: {
  title: string;
  body: string;
  tag: string;
  url?: string;
  notificationId?: string;
  module?: AppModuleId;
  relatedRecordId?: string | null;
  reminderId?: string | null;
}): Promise<boolean> {
  if (typeof window === 'undefined' || !('Notification' in window)) return false;
  if (window.Notification.permission !== 'granted') return false;
  const targetModule = options.module || (options.reminderId ? 'reminders' : 'notifications');
  const targetUrl =
    options.url ||
    (options.reminderId
      ? `/?module=reminders&reminderId=${encodeURIComponent(options.reminderId)}`
      : `/?module=${encodeURIComponent(targetModule)}${
          options.relatedRecordId ? `&recordId=${encodeURIComponent(options.relatedRecordId)}` : ''
        }`);

  try {
    const reg = await ensureNotificationServiceWorker();
    if (reg && 'showNotification' in reg) {
      await reg.showNotification(options.title, {
        body: options.body,
        tag: options.tag,
        icon: '/pwa-192x192.png',
        badge: '/pwa-192x192.png',
        data: {
          url: targetUrl,
          module: targetModule,
          notificationId: options.notificationId || null,
          reminderId: options.reminderId || null,
          relatedRecordId: options.relatedRecordId || null,
        },
      });
      return true;
    }
    const notif = new window.Notification(options.title, {
      body: options.body,
      tag: options.tag,
      icon: '/pwa-192x192.png',
    });
    notif.onclick = () => {
      window.focus();
      window.history.pushState({}, '', targetUrl);
      window.dispatchEvent(
        new CustomEvent('vv-navigate-notification', {
          detail: {
            url: targetUrl,
            module: targetModule,
            notificationId: options.notificationId || null,
            reminderId: options.reminderId || null,
            recordId: options.relatedRecordId || null,
          },
        })
      );
    };
    return true;
  } catch {
    return false;
  }
}

export async function showReminderNotification(
  title: string,
  body: string,
  tag: string,
  reminderId?: string
): Promise<boolean> {
  return showBrowserAlertNotification({
    title,
    body,
    tag,
    module: 'reminders',
    reminderId: reminderId || null,
  });
}

export function isReminderDueNow(reminder: BusinessReminderRecord, nowMs = Date.now()): boolean {
  if (reminder.isCompleted) return false;
  const dateStr = (reminder.dueDate || '').trim();
  if (!dateStr) return false;
  const timeStr = (reminder.dueTime || '09:00').trim();
  const normalizedTime = /^\d{2}:\d{2}/.test(timeStr) ? timeStr.slice(0, 5) : '09:00';
  const target = new Date(`${dateStr}T${normalizedTime}:00`);
  if (Number.isNaN(target.getTime())) return false;
  return target.getTime() <= nowMs;
}

export function isPushSupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    'serviceWorker' in navigator &&
    'PushManager' in window &&
    'Notification' in window
  );
}

function urlBase64ToUint8Array(base64String: string): Uint8Array {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = window.atob(base64);
  const outputArray = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; ++i) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

export async function getExistingPushSubscription(): Promise<PushSubscription | null> {
  if (!isPushSupported()) return null;
  try {
    const reg = await ensureNotificationServiceWorker();
    if (!reg) return null;
    return await reg.pushManager.getSubscription();
  } catch {
    return null;
  }
}

export async function subscribeBrowserToPush(apiHeaders: Record<string, string>): Promise<{
  subscribed: boolean;
  permission: NotificationPermission | 'unsupported';
  error?: string;
}> {
  if (!isPushSupported()) {
    return {
      subscribed: false,
      permission: 'unsupported',
      error: 'Web Push is not supported in this browser or context.',
    };
  }
  const permission = await requestNotificationPermission();
  if (permission !== 'granted') {
    return {
      subscribed: false,
      permission,
      error:
        permission === 'denied'
          ? 'Browser notifications are blocked. Allow Notifications in Site Settings first.'
          : 'Notification permission was dismissed.',
    };
  }
  try {
    const keyRes = await apiFetchJson<{ publicKey?: string }>('/api/push/vapid-public-key');
    if (!keyRes.publicKey) {
      return { subscribed: false, permission, error: 'Server VAPID public key is unavailable.' };
    }
    const reg = await ensureNotificationServiceWorker();
    if (!reg) {
      return {
        subscribed: false,
        permission,
        error:
          'Production Service Worker (/sw.js) is not active yet. Open the built production app to enable Background Web Push.',
      };
    }
    let sub = await reg.pushManager.getSubscription();
    if (!sub) {
      const appServerKey = urlBase64ToUint8Array(keyRes.publicKey);
      sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: appServerKey.buffer as ArrayBuffer,
      });
    }
    const subJson = sub.toJSON();
    await apiFetchJson('/api/push/subscribe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...apiHeaders },
      body: JSON.stringify({
        endpoint: sub.endpoint,
        keys: subJson.keys,
        deviceLabel: deriveDeviceLabel(typeof navigator !== 'undefined' ? navigator.userAgent : ''),
      }),
    });
    return { subscribed: true, permission };
  } catch (err) {
    return {
      subscribed: false,
      permission,
      error: err instanceof Error ? err.message : 'Unable to register background push notifications.',
    };
  }
}

export async function unsubscribeBrowserPush(apiHeaders: Record<string, string>): Promise<boolean> {
  try {
    const sub = await getExistingPushSubscription();
    if (!sub) return true;
    await apiFetchJson('/api/push/unsubscribe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...apiHeaders },
      body: JSON.stringify({ endpoint: sub.endpoint }),
    }).catch(() => {});
    await sub.unsubscribe().catch(() => {});
    return true;
  } catch {
    return false;
  }
}

export async function sendTestPushNotification(apiHeaders: Record<string, string>): Promise<{
  sent: number;
  failed: number;
}> {
  return apiFetchJson<{ sent: number; failed: number }>('/api/push/test', {
    method: 'POST',
    headers: { ...apiHeaders },
  });
}
