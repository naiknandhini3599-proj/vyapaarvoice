import type {
  AppNotificationRecord,
  NotificationCategory,
  NotificationPreferences,
  PushSubscriptionDevice,
} from '../../shared/types.ts';
import { apiFetchJson, resolveApiRequestUrl } from './api.ts';

export async function fetchNotifications(
  apiHeaders: Record<string, string>,
  params?: {
    status?: 'all' | 'unread' | 'read';
    category?: NotificationCategory | 'all';
    search?: string;
    since?: string;
    limit?: number;
  }
): Promise<{ notifications: AppNotificationRecord[]; unreadCount: number }> {
  const qs = new URLSearchParams();
  if (params?.status && params.status !== 'all') qs.set('status', params.status);
  if (params?.category && params.category !== 'all') qs.set('category', params.category);
  if (params?.search) qs.set('search', params.search);
  if (params?.since) qs.set('since', params.since);
  if (params?.limit) qs.set('limit', String(params.limit));
  const queryStr = qs.toString();
  return apiFetchJson<{ notifications: AppNotificationRecord[]; unreadCount: number }>(
    `/api/notifications${queryStr ? `?${queryStr}` : ''}`,
    { headers: { ...apiHeaders } }
  );
}

export async function markNotificationRead(
  apiHeaders: Record<string, string>,
  id: string
): Promise<{ notification: AppNotificationRecord }> {
  return apiFetchJson<{ notification: AppNotificationRecord }>(`/api/notifications/${encodeURIComponent(id)}/read`, {
    method: 'PATCH',
    headers: { ...apiHeaders },
  });
}

export async function markAllNotificationsRead(
  apiHeaders: Record<string, string>
): Promise<{ updatedCount: number }> {
  return apiFetchJson<{ updatedCount: number }>('/api/notifications/read-all', {
    method: 'PATCH',
    headers: { ...apiHeaders },
  });
}

export async function deleteNotificationRecord(
  apiHeaders: Record<string, string>,
  id: string
): Promise<{ deleted: boolean }> {
  return apiFetchJson<{ deleted: boolean }>(`/api/notifications/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    headers: { ...apiHeaders },
  });
}

export async function fetchNotificationPreferences(
  apiHeaders: Record<string, string>
): Promise<{ preferences: NotificationPreferences }> {
  return apiFetchJson<{ preferences: NotificationPreferences }>('/api/notification-preferences', {
    headers: { ...apiHeaders },
  });
}

export async function updateNotificationPreferences(
  apiHeaders: Record<string, string>,
  patch: Partial<NotificationPreferences>
): Promise<{ preferences: NotificationPreferences }> {
  return apiFetchJson<{ preferences: NotificationPreferences }>('/api/notification-preferences', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', ...apiHeaders },
    body: JSON.stringify(patch),
  });
}

export async function triggerTestNotification(
  apiHeaders: Record<string, string>,
  payload?: { title?: string; description?: string; sendPush?: boolean }
): Promise<{ notification: AppNotificationRecord | null; created: boolean }> {
  return apiFetchJson<{ notification: AppNotificationRecord | null; created: boolean }>('/api/notifications/test', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...apiHeaders },
    body: JSON.stringify(payload || {}),
  });
}

export async function fetchPushDevices(
  apiHeaders: Record<string, string>
): Promise<{ devices: PushSubscriptionDevice[] }> {
  return apiFetchJson<{ devices: PushSubscriptionDevice[] }>('/api/push/devices', {
    headers: { ...apiHeaders },
  });
}

export async function removePushDevice(
  apiHeaders: Record<string, string>,
  id: string
): Promise<{ removed: boolean }> {
  return apiFetchJson<{ removed: boolean }>(`/api/push/devices/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    headers: { ...apiHeaders },
  });
}

export async function triggerReminderAlert(
  apiHeaders: Record<string, string>,
  reminderId: string,
  bucketKey?: string
): Promise<{ notified: boolean; notifications: AppNotificationRecord[] }> {
  return apiFetchJson<{ notified: boolean; notifications: AppNotificationRecord[] }>(
    `/api/reminders/${encodeURIComponent(reminderId)}/trigger-alert`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...apiHeaders },
      body: JSON.stringify(bucketKey ? { bucketKey } : {}),
    }
  );
}

export interface NotificationStreamHandlers {
  apiHeaders: Record<string, string>;
  onConnected?: (info: { businessId: string; unreadCount: number; ts: string; isReconnect: boolean }) => void;
  onNotification: (notification: AppNotificationRecord) => void;
  onError?: (err: unknown) => void;
}

export function connectNotificationStream(handlers: NotificationStreamHandlers): { close: () => void } {
  let closed = false;
  let reconnectTimer: number | null = null;
  let currentController: AbortController | null = null;
  let attempt = 0;
  let hasConnectedOnce = false;

  const scheduleReconnect = () => {
    if (closed) return;
    const delayMs = Math.min(15000, Math.round(1500 * Math.pow(1.6, attempt)));
    attempt += 1;
    reconnectTimer = window.setTimeout(() => {
      void start();
    }, delayMs);
  };

  const processFrame = (rawFrame: string) => {
    const lines = rawFrame.split(/\r?\n/);
    let eventName = 'message';
    const dataLines: string[] = [];

    for (const line of lines) {
      if (!line || line.startsWith(':')) continue;
      if (line.startsWith('event:')) {
        eventName = line.slice(6).trim();
      } else if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trimStart());
      }
    }

    if (dataLines.length === 0) return;
    const rawData = dataLines.join('\n');
    try {
      const parsed = JSON.parse(rawData) as unknown;
      if (eventName === 'connected') {
        const info = parsed as { businessId: string; unreadCount: number; ts: string };
        const isReconnect = hasConnectedOnce;
        hasConnectedOnce = true;
        handlers.onConnected?.({ ...info, isReconnect });
      } else if (eventName === 'notification' && parsed && typeof parsed === 'object') {
        handlers.onNotification(parsed as AppNotificationRecord);
      }
    } catch {
      // Ignore malformed SSE event payload
    }
  };

  const start = async () => {
    if (closed) return;
    currentController = new AbortController();
    try {
      const response = await fetch(resolveApiRequestUrl('/api/notifications/stream'), {
        method: 'GET',
        headers: {
          Accept: 'text/event-stream',
          ...handlers.apiHeaders,
        },
        signal: currentController.signal,
        cache: 'no-store',
      });

      if (!response.ok || !response.body) {
        throw new Error(`SSE stream returned status ${response.status}`);
      }

      attempt = 0;
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      while (!closed) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        let boundaryIdx = buffer.indexOf('\n\n');
        let crlfIdx = buffer.indexOf('\r\n\r\n');
        while (boundaryIdx !== -1 || crlfIdx !== -1) {
          let splitAt: number;
          let skipLen: number;
          if (boundaryIdx !== -1 && (crlfIdx === -1 || boundaryIdx < crlfIdx)) {
            splitAt = boundaryIdx;
            skipLen = 2;
          } else {
            splitAt = crlfIdx;
            skipLen = 4;
          }
          const frame = buffer.slice(0, splitAt);
          buffer = buffer.slice(splitAt + skipLen);
          if (frame.trim()) {
            processFrame(frame);
          }
          boundaryIdx = buffer.indexOf('\n\n');
          crlfIdx = buffer.indexOf('\r\n\r\n');
        }
      }

      if (!closed) {
        scheduleReconnect();
      }
    } catch (err) {
      if (closed || (err instanceof Error && err.name === 'AbortError')) {
        return;
      }
      handlers.onError?.(err);
      scheduleReconnect();
    }
  };

  void start();

  return {
    close: () => {
      closed = true;
      if (reconnectTimer !== null) {
        window.clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      currentController?.abort();
      currentController = null;
    },
  };
}
