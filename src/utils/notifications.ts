import type { BusinessReminderRecord } from '../../shared/types.ts';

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

export async function playReminderChime(ignoreMute = false): Promise<boolean> {
  if (!ignoreMute && isReminderSoundMuted()) return false;
  if (typeof window === 'undefined') return false;
  try {
    const AudioCtx =
      window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return false;
    const ctx = new AudioCtx();
    if (ctx.state === 'suspended') {
      await ctx.resume();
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
    return true;
  } catch {
    return false;
  }
}

export async function ensureNotificationServiceWorker(): Promise<ServiceWorkerRegistration | null> {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return null;
  try {
    return await navigator.serviceWorker.register('/sw.js');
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

export async function showReminderNotification(title: string, body: string, tag: string): Promise<boolean> {
  if (typeof window === 'undefined' || !('Notification' in window)) return false;
  if (window.Notification.permission !== 'granted') return false;
  try {
    const reg = await ensureNotificationServiceWorker();
    if (reg && 'showNotification' in reg) {
      await reg.showNotification(title, {
        body,
        tag,
        data: { url: '/' },
      });
      return true;
    }
    new window.Notification(title, { body, tag });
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
