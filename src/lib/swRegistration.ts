import { registerSW } from 'virtual:pwa-register';

export type SwLifecyclePhase =
  | 'idle'
  | 'dev-disabled'
  | 'unsupported'
  | 'registering'
  | 'installing'
  | 'registered'
  | 'active'
  | 'error';

export interface SwRegistrationStatus {
  phase: SwLifecyclePhase;
  scriptUrl: string;
  scope: string;
  offlineReady: boolean;
  updateAvailable: boolean;
  error: string | null;
  updatedAt: string;
}

function resolveBaseScope(): string {
  const rawBase = import.meta.env.BASE_URL || '/';
  const withLead = rawBase.startsWith('/') ? rawBase : `/${rawBase}`;
  return withLead.endsWith('/') ? withLead : `${withLead}/`;
}

const initialScope = resolveBaseScope();
let currentStatus: SwRegistrationStatus = {
  phase: 'idle',
  scriptUrl: `${initialScope}sw.js`,
  scope: initialScope,
  offlineReady: false,
  updateAvailable: false,
  error: null,
  updatedAt: new Date().toISOString(),
};

let initialized = false;
let updateSwTrigger: ((reloadPage?: boolean) => Promise<void>) | null = null;
let updateCheckInterval: number | null = null;

function publishStatus(patch: Partial<SwRegistrationStatus>) {
  currentStatus = {
    ...currentStatus,
    ...patch,
    updatedAt: new Date().toISOString(),
  };
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent<SwRegistrationStatus>('vv-sw-status', { detail: currentStatus }));
  }
}

export function getSwRegistrationStatus(): SwRegistrationStatus {
  return currentStatus;
}

export async function applyPendingSwUpdate(): Promise<void> {
  if (updateSwTrigger) {
    await updateSwTrigger(true);
  }
}

async function cleanupStaleDevServiceWorkers(): Promise<void> {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
  try {
    const registrations = await navigator.serviceWorker.getRegistrations();
    await Promise.all(
      registrations.map(async (reg) => {
        const urls = [reg.active?.scriptURL, reg.waiting?.scriptURL, reg.installing?.scriptURL].filter(
          (u): u is string => Boolean(u)
        );
        if (urls.some((u) => u.includes('dev-sw.js'))) {
          await reg.unregister();
        }
      })
    );
  } catch {
    // Ignore inability to enumerate registrations in restricted contexts
  }
}

export function initVyapaarVoiceServiceWorker(): void {
  if (initialized || typeof window === 'undefined') return;
  initialized = true;

  const scope = resolveBaseScope();
  const scriptUrl = `${scope}sw.js`;
  const devPwaEnabled = import.meta.env.VITE_PWA_DEV === 'true';
  const isProdBuild = typeof __VV_IS_PROD_BUILD__ !== 'undefined' ? __VV_IS_PROD_BUILD__ : import.meta.env.PROD;

  if (!isProdBuild && !devPwaEnabled) {
    void cleanupStaleDevServiceWorkers();
    publishStatus({
      phase: 'dev-disabled',
      scriptUrl,
      scope,
      offlineReady: false,
      error: null,
    });
    return;
  }

  if (!('serviceWorker' in navigator)) {
    const msg = 'Service Worker API is not supported in this browser.';
    console.warn(`[VyapaarVoice PWA] ${msg}`);
    publishStatus({
      phase: 'unsupported',
      scriptUrl,
      scope,
      error: msg,
    });
    return;
  }

  if (!window.isSecureContext) {
    const msg = 'Service Worker requires a secure origin (HTTPS or localhost).';
    console.warn(`[VyapaarVoice PWA] ${msg}`);
    publishStatus({
      phase: 'unsupported',
      scriptUrl,
      scope,
      error: msg,
    });
    return;
  }

  publishStatus({
    phase: 'registering',
    scriptUrl,
    scope,
    error: null,
  });

  // Ensure any leftover development-mode dev-sw registration cannot compete with /sw.js
  void cleanupStaleDevServiceWorkers();

  const attachWorkerLifecycle = (reg: ServiceWorkerRegistration, resolvedUrl: string) => {
    const trackWorker = (worker: ServiceWorker | null) => {
      if (!worker) return;
      const handleState = () => {
        if (worker.state === 'installing') {
          publishStatus({ phase: 'installing', scriptUrl: resolvedUrl, scope: reg.scope, error: null });
        } else if (worker.state === 'activated') {
          console.info(`[VyapaarVoice PWA] Production Service Worker activated (scope: ${reg.scope}).`);
          publishStatus({
            phase: 'active',
            scriptUrl: resolvedUrl,
            scope: reg.scope,
            offlineReady: true,
            error: null,
          });
        }
      };
      worker.addEventListener('statechange', handleState);
      handleState();
    };

    if (reg.active) {
      console.info(`[VyapaarVoice PWA] Production Service Worker active (scope: ${reg.scope}).`);
      publishStatus({
        phase: 'active',
        scriptUrl: resolvedUrl,
        scope: reg.scope,
        offlineReady: true,
        error: null,
      });
    } else if (reg.installing) {
      trackWorker(reg.installing);
    } else if (reg.waiting) {
      publishStatus({ phase: 'registered', scriptUrl: resolvedUrl, scope: reg.scope, error: null });
      trackWorker(reg.waiting);
    }

    reg.addEventListener('updatefound', () => {
      trackWorker(reg.installing);
    });
  };

  try {
    updateSwTrigger = registerSW({
      immediate: true,
      onRegisteredSW(registeredScriptUrl, registration) {
        if (!registration) {
          const msg = `Service Worker registration for "${registeredScriptUrl || scriptUrl}" returned no registration handle.`;
          console.error(`[VyapaarVoice PWA] ${msg}`);
          publishStatus({
            phase: 'error',
            scriptUrl: registeredScriptUrl || scriptUrl,
            scope,
            error: msg,
          });
          return;
        }

        const resolvedUrl =
          registration.active?.scriptURL ||
          registration.waiting?.scriptURL ||
          registration.installing?.scriptURL ||
          registeredScriptUrl ||
          scriptUrl;

        console.info(
          `[VyapaarVoice PWA] Production Service Worker registered (${resolvedUrl}, scope: ${registration.scope}).`
        );
        publishStatus({
          phase: registration.active ? 'active' : 'registered',
          scriptUrl: resolvedUrl,
          scope: registration.scope,
          offlineReady: Boolean(registration.active),
          error: null,
        });

        attachWorkerLifecycle(registration, resolvedUrl);

        if (updateCheckInterval !== null) {
          window.clearInterval(updateCheckInterval);
        }
        updateCheckInterval = window.setInterval(() => {
          void registration.update().catch(() => {});
        }, 60 * 60 * 1000);
      },
      onOfflineReady() {
        console.info('[VyapaarVoice PWA] Offline application shell cache is ready.');
        publishStatus({
          phase: 'active',
          offlineReady: true,
          error: null,
        });
      },
      onNeedRefresh() {
        console.info('[VyapaarVoice PWA] New Service Worker version available; applying update.');
        publishStatus({ updateAvailable: true });
        if (updateSwTrigger) {
          void updateSwTrigger(true);
        }
      },
      onRegisterError(err) {
        const message =
          err instanceof Error
            ? err.message
            : typeof err === 'string'
              ? err
              : 'Unknown Service Worker registration error.';
        console.error('[VyapaarVoice PWA] Production Service Worker registration failed:', {
          scriptUrl,
          scope,
          error: err,
        });
        publishStatus({
          phase: 'error',
          scriptUrl,
          scope,
          offlineReady: false,
          error: message,
        });
      },
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Service Worker initialization failed.';
    console.error('[VyapaarVoice PWA] Production Service Worker initialization threw:', err);
    publishStatus({
      phase: 'error',
      scriptUrl,
      scope,
      offlineReady: false,
      error: message,
    });
  }
}
