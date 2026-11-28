import { getApps, initializeApp, type FirebaseApp } from 'firebase/app';
import {
  GoogleAuthProvider,
  browserLocalPersistence,
  getAuth,
  getRedirectResult,
  onIdTokenChanged,
  setPersistence,
  signInWithPopup,
  signInWithRedirect,
  signOut,
  type Auth,
  type User,
} from 'firebase/auth';
import firebaseAppletConfig from '../../firebase-applet-config.json';

export interface FirebaseWebConfig {
  projectId: string;
  appId: string;
  apiKey: string;
  authDomain: string;
  storageBucket?: string;
  messagingSenderId?: string;
  measurementId?: string;
}

const FIREBASE_APP_NAME = 'vyapaarvoice-web-auth';
const REDIRECT_PENDING_KEY = 'vv_fb_redirect_pending';

function isValidConfig(cfg: Partial<FirebaseWebConfig> | null | undefined): cfg is FirebaseWebConfig {
  if (!cfg) return false;
  const projectId = String(cfg.projectId || '').trim();
  const apiKey = String(cfg.apiKey || '').trim();
  const authDomain = String(cfg.authDomain || '').trim();
  const appId = String(cfg.appId || '').trim();
  return Boolean(
    projectId &&
      apiKey &&
      authDomain &&
      appId &&
      !projectId.startsWith('remixed-') &&
      !apiKey.startsWith('remixed-')
  );
}

function readInitialConfig(): FirebaseWebConfig | null {
  const metaEnv = (import.meta as unknown as { env?: Record<string, string | undefined> }).env || {};
  const envCfg: Partial<FirebaseWebConfig> = {
    projectId: metaEnv.VITE_FIREBASE_PROJECT_ID?.trim(),
    apiKey: metaEnv.VITE_FIREBASE_API_KEY?.trim(),
    authDomain: metaEnv.VITE_FIREBASE_AUTH_DOMAIN?.trim(),
    appId: metaEnv.VITE_FIREBASE_APP_ID?.trim(),
    storageBucket: metaEnv.VITE_FIREBASE_STORAGE_BUCKET?.trim(),
    messagingSenderId: metaEnv.VITE_FIREBASE_MESSAGING_SENDER_ID?.trim(),
    measurementId: metaEnv.VITE_FIREBASE_MEASUREMENT_ID?.trim(),
  };
  if (isValidConfig(envCfg)) {
    return envCfg;
  }
  const bundled = firebaseAppletConfig as Partial<FirebaseWebConfig>;
  if (isValidConfig(bundled)) {
    return {
      projectId: bundled.projectId.trim(),
      appId: bundled.appId.trim(),
      apiKey: bundled.apiKey.trim(),
      authDomain: bundled.authDomain.trim(),
      storageBucket: bundled.storageBucket?.trim() || undefined,
      messagingSenderId: bundled.messagingSenderId?.trim() || undefined,
      measurementId: bundled.measurementId?.trim() || undefined,
    };
  }
  return null;
}

let runtimeFirebaseConfig: FirebaseWebConfig | null = readInitialConfig();
let configInitPromise: Promise<void> | null = null;
let cachedFirebaseApp: FirebaseApp | null = null;
let cachedFirebaseAuth: Auth | null = null;
let persistencePromise: Promise<void> | null = null;
let redirectResultPromise: Promise<{ user: User | null; error: unknown | null }> | null = null;
let inFlightSignInPromise: Promise<{ mode: 'popup' | 'redirect'; user: User | null }> | null = null;

export function isFirebaseClientConfigured(): boolean {
  return isValidConfig(runtimeFirebaseConfig);
}

export async function initFirebaseRuntimeConfig(): Promise<void> {
  if (isFirebaseClientConfigured()) return;
  if (configInitPromise) return configInitPromise;

  configInitPromise = (async () => {
    try {
      const res = await fetch('/api/public-config', { cache: 'no-store' });
      if (!res.ok) return;
      const cfg = (await res.json()) as { firebaseConfig?: Partial<FirebaseWebConfig> | null };
      if (isValidConfig(cfg.firebaseConfig)) {
        runtimeFirebaseConfig = cfg.firebaseConfig;
      }
    } catch {
      // Non-fatal fallback
    }
  })();

  return configInitPromise;
}

export function getFirebaseAuthClient(): Auth | null {
  if (!isValidConfig(runtimeFirebaseConfig)) return null;
  if (!cachedFirebaseApp) {
    const existing = getApps().find((a) => a.name === FIREBASE_APP_NAME);
    cachedFirebaseApp = existing || initializeApp(runtimeFirebaseConfig, FIREBASE_APP_NAME);
  }
  if (!cachedFirebaseAuth) {
    cachedFirebaseAuth = getAuth(cachedFirebaseApp);
  }
  if (!persistencePromise && cachedFirebaseAuth) {
    persistencePromise = setPersistence(cachedFirebaseAuth, browserLocalPersistence).catch(() => {});
  }
  return cachedFirebaseAuth;
}

export function isMobileBrowser(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  if (/Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(ua)) {
    return true;
  }
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    const coarse = window.matchMedia('(pointer: coarse)').matches;
    const narrow = window.innerWidth <= 768;
    return coarse && narrow;
  }
  return false;
}

function buildGoogleProvider(): GoogleAuthProvider {
  const provider = new GoogleAuthProvider();
  provider.addScope('email');
  provider.addScope('profile');
  provider.setCustomParameters({
    prompt: 'select_account',
  });
  return provider;
}

export function hasPendingFirebaseRedirect(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    const raw = window.sessionStorage.getItem(REDIRECT_PENDING_KEY);
    if (!raw) return false;
    const ts = Number(raw);
    if (!Number.isFinite(ts) || Date.now() - ts > 5 * 60 * 1000) {
      window.sessionStorage.removeItem(REDIRECT_PENDING_KEY);
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function clearPendingFirebaseRedirect(): void {
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.removeItem(REDIRECT_PENDING_KEY);
  } catch {
    // Ignore storage restriction
  }
}

function markPendingFirebaseRedirect(): void {
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.setItem(REDIRECT_PENDING_KEY, String(Date.now()));
  } catch {
    // Ignore storage restriction
  }
}

export async function consumeFirebaseRedirectResult(): Promise<{ user: User | null; error: unknown | null }> {
  if (redirectResultPromise) return redirectResultPromise;

  redirectResultPromise = (async () => {
    const auth = getFirebaseAuthClient();
    if (!auth) {
      clearPendingFirebaseRedirect();
      return { user: null, error: null };
    }
    if (persistencePromise) {
      await persistencePromise;
    }
    try {
      const result = await getRedirectResult(auth);
      clearPendingFirebaseRedirect();
      return { user: result?.user || null, error: null };
    } catch (err) {
      clearPendingFirebaseRedirect();
      return { user: null, error: err };
    }
  })();

  return redirectResultPromise;
}

export async function signInWithFirebaseGoogle(options?: {
  preferRedirect?: boolean;
}): Promise<{ mode: 'popup' | 'redirect'; user: User | null }> {
  if (inFlightSignInPromise) {
    return inFlightSignInPromise;
  }

  inFlightSignInPromise = (async () => {
    await initFirebaseRuntimeConfig();
    const auth = getFirebaseAuthClient();
    if (!auth) {
      throw new Error('Firebase Google Sign-In is not configured for this application.');
    }
    if (persistencePromise) {
      await persistencePromise;
    }

    const provider = buildGoogleProvider();
    const shouldUseRedirect = Boolean(options?.preferRedirect) || isMobileBrowser();

    if (shouldUseRedirect) {
      markPendingFirebaseRedirect();
      try {
        await signInWithRedirect(auth, provider);
        return { mode: 'redirect', user: null };
      } catch (err) {
        clearPendingFirebaseRedirect();
        throw err;
      }
    }

    try {
      const credential = await signInWithPopup(auth, provider);
      clearPendingFirebaseRedirect();
      return { mode: 'popup', user: credential.user };
    } catch (err) {
      const code = typeof (err as { code?: unknown })?.code === 'string' ? (err as { code: string }).code : '';
      if (
        code === 'auth/popup-blocked' ||
        code === 'auth/operation-not-supported-in-this-environment'
      ) {
        markPendingFirebaseRedirect();
        try {
          await signInWithRedirect(auth, provider);
          return { mode: 'redirect', user: null };
        } catch (redirErr) {
          clearPendingFirebaseRedirect();
          throw redirErr;
        }
      }
      throw err;
    }
  })();

  try {
    return await inFlightSignInPromise;
  } finally {
    inFlightSignInPromise = null;
  }
}

export function subscribeFirebaseIdToken(callback: (user: User | null) => void): () => void {
  const auth = getFirebaseAuthClient();
  if (!auth) return () => {};
  return onIdTokenChanged(auth, callback);
}

export async function getFreshFirebaseIdToken(forceRefresh = false): Promise<string | null> {
  const auth = getFirebaseAuthClient();
  if (!auth?.currentUser) return null;
  try {
    return await auth.currentUser.getIdToken(forceRefresh);
  } catch {
    return null;
  }
}

export async function firebaseSignOut(): Promise<void> {
  clearPendingFirebaseRedirect();
  const auth = getFirebaseAuthClient();
  if (!auth) return;
  await signOut(auth);
}
