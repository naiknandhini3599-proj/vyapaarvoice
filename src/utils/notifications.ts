import type { BusinessReminderRecord } from '../../shared/types.ts';
import { apiFetchJson } from '../lib/api.ts';

const SOUND_MUTE_KEY = 'vv_reminder_sound_muted';
const SNOOZED_MAP_KEY = 'vv_reminder_snoozed';
const NOTIFIED_SET_KEY = 'vv_reminder_notified';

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

export async function playReminderChimeDetailed(
  ignoreMute = false
): Promise<{ played: boolean; blockedByAutoplay: boolean; reason?: string }> {
  if (!ignoreMute && isReminderSoundMuted()) {
    return { played: false, blockedByAutoplay: false, reason: 'muted' };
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
    const now = ctx.currentTime;
    const playTone = (freq: number, start: number, duration: number) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, start);
      gain.gain.setValueAtTime(0.001, start);
      gain.gain.exponentialRampToValueAtTime(0.18, start + 0.03);
      gain.gain.exponentialRampToValueAtTime(0.001, start + duration);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(start);
      osc.stop(start + duration);
    };
    playTone(659.25, now, 0.22); // E5
    playTone(880.0, now + 0.2, 0.35); // A5
    window.setTimeout(() => {
      ctx.close().catch(() => {});
    }, 900);
    return { played: true, blockedByAutoplay: false };
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Autoplay blocked';
    return { played: false, blockedByAutoplay: true, reason: msg };
  }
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

export async function requestNotificationPermission(): Promise<NotificationPermission | 'unsupported'> {
  if (typeof window === 'undefined' || !('Notification' in window)) return 'unsupported';
  await ensureNotificationServiceWorker();
  return window.Notification.requestPermission();
}

export async function showReminderNotification(
  title: string,
  body: string,
  tag: string,
  reminderId?: string
): Promise<boolean> {
  if (typeof window === 'undefined' || !('Notification' in window)) return false;
  if (window.Notification.permission !== 'granted') return false;
  const targetUrl = reminderId
    ? `/?module=reminders&reminderId=${encodeURIComponent(reminderId)}`
    : '/?module=reminders';
  try {
    const reg = await ensureNotificationServiceWorker();
    if (reg && 'showNotification' in reg) {
      await reg.showNotification(title, {
        body,
        tag,
        icon: '/pwa-192x192.png',
        badge: '/pwa-192x192.png',
        data: { url: targetUrl, reminderId: reminderId || null },
      });
      return true;
    }
    const notif = new window.Notification(title, { body, tag, icon: '/pwa-192x192.png' });
    notif.onclick = () => {
      window.focus();
      window.history.pushState({}, '', targetUrl);
      window.dispatchEvent(new CustomEvent('vv-navigate-reminder', { detail: { reminderId: reminderId || null } }));
    };
    return true;
  } catch {
    return false;
  }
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
        error: 'Production Service Worker (/sw.js) is not active yet. Open the built production app to enable Background Web Push.',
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

