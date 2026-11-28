import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getApp, getApps, initializeApp, type App } from 'firebase-admin/app';
import { getAuth, type DecodedIdToken } from 'firebase-admin/auth';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export interface FirebasePublicConfig {
  projectId: string;
  appId: string;
  apiKey: string;
  authDomain: string;
  storageBucket?: string;
  messagingSenderId?: string;
  measurementId?: string;
}

interface RawFirebaseAppletConfig {
  projectId?: string;
  appId?: string;
  apiKey?: string;
  authDomain?: string;
  storageBucket?: string;
  messagingSenderId?: string;
  measurementId?: string;
}

let cachedFileConfig: RawFirebaseAppletConfig | null | undefined;

function readFirebaseAppletConfigFile(): RawFirebaseAppletConfig | null {
  if (cachedFileConfig !== undefined) return cachedFileConfig;
  const candidatePaths = [
    path.join(__dirname, '..', 'firebase-applet-config.json'),
    path.join(process.cwd(), 'firebase-applet-config.json'),
  ];
  for (const configPath of candidatePaths) {
    try {
      if (!fs.existsSync(configPath)) continue;
      const raw = fs.readFileSync(configPath, 'utf8');
      const parsed = JSON.parse(raw) as RawFirebaseAppletConfig;
      if (parsed && parsed.projectId && !parsed.projectId.startsWith('remixed-')) {
        cachedFileConfig = parsed;
        return cachedFileConfig;
      }
    } catch {
      // Ignore missing/malformed config and try next path
    }
  }
  cachedFileConfig = null;
  return null;
}

export function getFirebasePublicConfig(): FirebasePublicConfig | null {
  const fileCfg = readFirebaseAppletConfigFile();
  const projectId = (
    process.env.FIREBASE_PROJECT_ID ||
    process.env.VITE_FIREBASE_PROJECT_ID ||
    fileCfg?.projectId ||
    ''
  ).trim();
  const apiKey = (
    process.env.FIREBASE_WEB_API_KEY ||
    process.env.VITE_FIREBASE_API_KEY ||
    fileCfg?.apiKey ||
    ''
  ).trim();
  const authDomain = (
    process.env.FIREBASE_WEB_AUTH_DOMAIN ||
    process.env.VITE_FIREBASE_AUTH_DOMAIN ||
    fileCfg?.authDomain ||
    (projectId ? `${projectId}.firebaseapp.com` : '')
  ).trim();
  const appId = (
    process.env.FIREBASE_WEB_APP_ID ||
    process.env.VITE_FIREBASE_APP_ID ||
    fileCfg?.appId ||
    ''
  ).trim();

  if (!projectId || !apiKey || !authDomain || !appId || projectId.startsWith('remixed-')) {
    return null;
  }

  return {
    projectId,
    apiKey,
    authDomain,
    appId,
    storageBucket: (process.env.VITE_FIREBASE_STORAGE_BUCKET || fileCfg?.storageBucket || '').trim() || undefined,
    messagingSenderId:
      (process.env.VITE_FIREBASE_MESSAGING_SENDER_ID || fileCfg?.messagingSenderId || '').trim() || undefined,
    measurementId: (process.env.VITE_FIREBASE_MEASUREMENT_ID || fileCfg?.measurementId || '').trim() || undefined,
  };
}

export function getFirebaseProjectId(): string {
  const cfg = getFirebasePublicConfig();
  if (cfg?.projectId) return cfg.projectId;
  const envProjectId = (
    process.env.FIREBASE_PROJECT_ID ||
    process.env.VITE_FIREBASE_PROJECT_ID ||
    readFirebaseAppletConfigFile()?.projectId ||
    ''
  ).trim();
  if (!envProjectId || envProjectId.startsWith('remixed-')) return '';
  return envProjectId;
}

export function isFirebaseAuthConfigured(): boolean {
  return Boolean(getFirebasePublicConfig());
}

const FIREBASE_ADMIN_APP_NAME = 'vyapaarvoice-firebase-auth';

function getFirebaseAdminApp(): App | null {
  const projectId = getFirebaseProjectId();
  if (!projectId) return null;
  const existing = getApps().find((a) => a.name === FIREBASE_ADMIN_APP_NAME);
  if (existing) return existing;
  return initializeApp({ projectId }, FIREBASE_ADMIN_APP_NAME);
}

/**
 * Inspects unverified JWT claims solely to distinguish a Firebase Auth ID token
 * from a Supabase Auth session JWT before full cryptographic verification.
 */
export function looksLikeFirebaseIdToken(token: string): boolean {
  const parts = token.split('.');
  if (parts.length !== 3) return false;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as {
      iss?: string;
      aud?: string;
    };
    const projectId = getFirebaseProjectId();
    if (typeof payload.iss === 'string' && payload.iss.startsWith('https://securetoken.google.com/')) {
      return true;
    }
    if (projectId && payload.aud === projectId) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export interface FirebaseVerificationResult {
  decoded: DecodedIdToken | null;
  errorCode?: string;
  errorMessage?: string;
}

export async function verifyFirebaseIdToken(idToken: string): Promise<FirebaseVerificationResult> {
  const cleanToken = idToken.trim();
  if (!cleanToken) {
    return { decoded: null, errorCode: 'MISSING_TOKEN', errorMessage: 'Authentication token is empty.' };
  }

  const projectId = getFirebaseProjectId();
  const adminApp = getFirebaseAdminApp();
  if (!projectId || !adminApp) {
    return {
      decoded: null,
      errorCode: 'FIREBASE_NOT_CONFIGURED',
      errorMessage: 'Firebase authentication is not configured on the server.',
    };
  }

  try {
    const decoded = await getAuth(adminApp).verifyIdToken(cleanToken);
    const expectedIssuer = `https://securetoken.google.com/${projectId}`;

    if (decoded.aud !== projectId || decoded.iss !== expectedIssuer || !decoded.uid) {
      return {
        decoded: null,
        errorCode: 'INVALID_FIREBASE_CLAIMS',
        errorMessage: 'Firebase authentication token claims did not match this application.',
      };
    }

    return { decoded };
  } catch (err) {
    const code = typeof (err as { code?: unknown })?.code === 'string' ? (err as { code: string }).code : '';
    const message = err instanceof Error ? err.message : 'Firebase token verification failed.';
    if (code === 'auth/id-token-expired' || /expired/i.test(message)) {
      return {
        decoded: null,
        errorCode: 'FIREBASE_TOKEN_EXPIRED',
        errorMessage: 'Your Google sign-in session expired. Please sign in again.',
      };
    }
    return {
      decoded: null,
      errorCode: 'INVALID_FIREBASE_TOKEN',
      errorMessage: 'Invalid or expired Firebase authentication token.',
    };
  }
}
