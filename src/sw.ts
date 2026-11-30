import { cleanupOutdatedCaches, createHandlerBoundToURL, precacheAndRoute } from 'workbox-precaching';
import { NavigationRoute, registerRoute } from 'workbox-routing';
import { CacheFirst, NetworkFirst, NetworkOnly, StaleWhileRevalidate } from 'workbox-strategies';
import { ExpirationPlugin } from 'workbox-expiration';
import { CacheableResponsePlugin } from 'workbox-cacheable-response';

interface SwGlobalScope {
  __WB_MANIFEST: Array<{ url: string; revision: string | null } | string>;
  skipWaiting: () => Promise<void>;
  clients: {
    claim: () => Promise<void>;
    matchAll: (options?: { type?: string; includeUncontrolled?: boolean }) => Promise<Array<{
      url: string;
      focus?: () => Promise<unknown>;
      navigate?: (url: string) => Promise<unknown>;
      postMessage?: (data: unknown) => void;
    }>>;
    openWindow: (url: string) => Promise<unknown>;
  };
  registration: {
    showNotification: (title: string, options?: NotificationOptions) => Promise<void>;
  };
  caches: CacheStorage;
  location: Location;
  addEventListener: (type: string, listener: (event: any) => void) => void;
}

declare const self: SwGlobalScope;
const sw = self;

const SW_CACHE_VERSION = 'v3';
const PAGES_CACHE = `vv-pages-${SW_CACHE_VERSION}`;
const FONTS_CACHE = `vv-google-fonts-${SW_CACHE_VERSION}`;
const IMAGES_CACHE = `vv-images-${SW_CACHE_VERSION}`;
const ALLOWED_RUNTIME_CACHES = new Set([PAGES_CACHE, FONTS_CACHE, IMAGES_CACHE]);

const appBasePath = new URL('./', sw.location.href).pathname;
const appShellPath = `${appBasePath}index.html`;

const manifestEntries = self.__WB_MANIFEST || [];
precacheAndRoute(manifestEntries);
cleanupOutdatedCaches();

// Strictly keep API endpoints, OAuth callbacks, Service Worker scripts, and external auth/AI APIs network-only
registerRoute(
  ({ url }) =>
    url.pathname.startsWith(`${appBasePath}api/`) ||
    url.pathname.startsWith('/api/') ||
    url.pathname.startsWith('/auth/') ||
    url.pathname.startsWith('/__/auth/') ||
    url.pathname.endsWith('/sw.js') ||
    url.pathname.endsWith('/dev-sw.js') ||
    url.hostname.endsWith('.supabase.co') ||
    url.hostname === 'generativelanguage.googleapis.com',
  new NetworkOnly()
);

// App shell / SPA Navigation route (denylisting API, auth, SW scripts, manifest, and static assets)
const hasPrecachedIndex = manifestEntries.some((entry) => {
  const url = typeof entry === 'string' ? entry : entry.url;
  return url === appShellPath || url === '/index.html' || url === 'index.html' || url.endsWith('/index.html');
});

registerRoute(
  new NavigationRoute(
    hasPrecachedIndex
      ? createHandlerBoundToURL(appShellPath)
      : new NetworkFirst({ cacheName: PAGES_CACHE }),
    {
      denylist: [
        /\/api(?:\/|$)/,
        /\/auth(?:\/|$)/,
        /\/__\/auth(?:\/|$)/,
        /\/sw\.js$/,
        /\/dev-sw\.js/,
        /\/manifest\.webmanifest$/,
        /\/assets\//,
      ],
    }
  )
);

// Google Fonts caching
registerRoute(
  ({ url }) => url.origin === 'https://fonts.googleapis.com' || url.origin === 'https://fonts.gstatic.com',
  new CacheFirst({
    cacheName: FONTS_CACHE,
    plugins: [
      new CacheableResponsePlugin({ statuses: [0, 200] }),
      new ExpirationPlugin({ maxEntries: 20, maxAgeSeconds: 60 * 60 * 24 * 365 }),
    ],
  })
);

// Same-origin static images & icons only (never cache dynamic API responses)
registerRoute(
  ({ request, url }) =>
    url.origin === sw.location.origin &&
    request.destination === 'image' &&
    !url.pathname.startsWith('/api/') &&
    !url.pathname.startsWith(`${appBasePath}api/`),
  new StaleWhileRevalidate({
    cacheName: IMAGES_CACHE,
    plugins: [
      new CacheableResponsePlugin({ statuses: [0, 200] }),
      new ExpirationPlugin({ maxEntries: 60, maxAgeSeconds: 60 * 60 * 24 * 30 }),
    ],
  })
);

sw.addEventListener('install', (event: { waitUntil: (p: Promise<unknown>) => void }) => {
  event.waitUntil(sw.skipWaiting());
});

sw.addEventListener('message', (event: { data?: { type?: string } }) => {
  if (event?.data?.type === 'SKIP_WAITING') {
    void sw.skipWaiting();
  }
});

sw.addEventListener('activate', (event: { waitUntil: (p: Promise<unknown>) => void }) => {
  event.waitUntil(
    (async () => {
      if ('caches' in sw) {
        const keys = await sw.caches.keys();
        await Promise.all(
          keys
            .filter((key) => key.startsWith('vv-') && !ALLOWED_RUNTIME_CACHES.has(key))
            .map((staleKey) => sw.caches.delete(staleKey))
        );
      }
      await sw.clients.claim();
    })()
  );
});

// Real VAPID Web Push notification handler
sw.addEventListener('push', (event: {
  data?: { json: () => any; text: () => string };
  waitUntil: (p: Promise<unknown>) => void;
}) => {
  let payload: {
    title?: string;
    body?: string;
    tag?: string;
    url?: string;
    reminderId?: string;
    notificationId?: string;
    businessName?: string;
    category?: string;
    module?: string;
    relatedRecordId?: string;
    relatedRecordType?: string;
  } = {};

  try {
    if (event.data) {
      payload = event.data.json();
    }
  } catch {
    payload = { body: event.data?.text() || 'New VyapaarVoice alert' };
  }

  const baseTitle = payload.title || 'VyapaarVoice Alert';
  const title =
    payload.businessName && !baseTitle.includes(payload.businessName)
      ? `${baseTitle} — ${payload.businessName}`
      : baseTitle;
  const body = payload.body || 'You have an important business update.';
  const targetModule = payload.module || (payload.reminderId ? 'reminders' : 'notifications');
  const fallbackQuery = payload.reminderId
    ? `/?module=reminders&reminderId=${encodeURIComponent(payload.reminderId)}`
    : `/?module=${encodeURIComponent(targetModule)}${
        payload.relatedRecordId ? `&recordId=${encodeURIComponent(payload.relatedRecordId)}` : ''
      }`;
  const targetUrl = payload.url || fallbackQuery;

  event.waitUntil(
    sw.registration.showNotification(title, {
      body,
      tag:
        payload.tag ||
        (payload.notificationId
          ? `vv-notif-${payload.notificationId}`
          : payload.reminderId
            ? `vv-rem-${payload.reminderId}`
            : 'vv-alert'),
      icon: '/pwa-192x192.png',
      badge: '/pwa-192x192.png',
      data: {
        url: targetUrl,
        module: targetModule,
        notificationId: payload.notificationId || null,
        reminderId: payload.reminderId || null,
        relatedRecordId: payload.relatedRecordId || null,
        relatedRecordType: payload.relatedRecordType || null,
        category: payload.category || null,
      },
    })
  );
});

sw.addEventListener('notificationclick', (event: {
  notification: {
    close: () => void;
    data?: {
      url?: string;
      module?: string;
      notificationId?: string | null;
      reminderId?: string | null;
      relatedRecordId?: string | null;
      relatedRecordType?: string | null;
    };
  };
  waitUntil: (p: Promise<unknown>) => void;
}) => {
  event.notification.close();
  const data = event.notification.data || {};
  const relativeTarget =
    data.url ||
    (data.reminderId
      ? `/?module=reminders&reminderId=${encodeURIComponent(data.reminderId)}`
      : `/?module=${encodeURIComponent(data.module || 'notifications')}`);
  const fullTarget = new URL(relativeTarget, sw.location.origin).href;

  event.waitUntil(
    sw.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(async (clientList) => {
      for (const client of clientList) {
        if ('focus' in client && client.focus) {
          await client.focus();
          client.postMessage?.({
            type: 'VV_NOTIFICATION_CLICK',
            url: relativeTarget,
            module: data.module || (data.reminderId ? 'reminders' : 'notifications'),
            notificationId: data.notificationId || null,
            reminderId: data.reminderId || null,
            recordId: data.relatedRecordId || null,
            recordType: data.relatedRecordType || null,
          });
          if ('navigate' in client && client.navigate) {
            try {
              await client.navigate(fullTarget);
            } catch {
              // postMessage already delivered deep link
            }
          }
          return;
        }
      }
      await sw.clients.openWindow(fullTarget);
    })
  );
});
