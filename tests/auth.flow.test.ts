import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createClient, type User } from '@supabase/supabase-js';
import { createApp } from '../server/app.ts';
import { getSystemDiagnostics, registerSupabaseUserWithoutEmail } from '../server/supabase.ts';
import { createMongoRepository } from '../server/db/mongoRepository.ts';
import { ensureMongoCollectionsAndIndexes, MONGO_COLLECTIONS } from '../server/db/mongodb.ts';
import { InMemoryMongoHarness } from './helpers/inMemoryMongo.ts';
import {
  buildAppRoutePath,
  clearIntendedDestination,
  consumeIntendedDestination,
  GOOGLE_SIGN_IN_ENABLED,
  isTerminalRefreshTokenError,
  isTransientAuthNetworkError,
  mapAuthError,
  parseAppRoute,
  saveIntendedDestination,
} from '../src/lib/authHelpers.ts';
import { AuthScreen } from '../src/components/AuthScreen.tsx';
import { LandingPage } from '../src/components/LandingPage.tsx';

function installMockSessionStorage() {
  const store = new Map<string, string>();
  const mockStorage = {
    getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
    setItem: (k: string, v: string) => {
      store.set(k, String(v));
    },
    removeItem: (k: string) => {
      store.delete(k);
    },
    clear: () => store.clear(),
  };
  (globalThis as unknown as { window?: unknown }).window = {
    sessionStorage: mockStorage,
    location: {
      origin: 'https://vyapaarvoice.in',
      pathname: '/',
      search: '',
      hash: '',
      href: 'https://vyapaarvoice.in/',
    },
  };
  return () => {
    delete (globalThis as unknown as { window?: unknown }).window;
  };
}

function makeTestUser(
  id: string,
  email: string,
  metadata: Record<string, unknown> = {}
): User {
  return {
    id,
    email,
    app_metadata: { provider: 'email' },
    user_metadata: metadata,
    aud: 'authenticated',
    created_at: '2026-11-29T00:00:00.000Z',
  } as unknown as User;
}

async function withServer(app: ReturnType<typeof createApp>, fn: (baseUrl: string) => Promise<void>) {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as AddressInfo;
  try {
    await fn(`http://127.0.0.1:${addr.port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test('Google Sign-In is temporarily disabled in UI and authHelpers while preserving routes & email auth', () => {
  assert.equal(GOOGLE_SIGN_IN_ENABLED, false);

  const landingHtml = renderToStaticMarkup(
    React.createElement(LandingPage, {
      language: 'en',
      onLanguageChange: () => {},
      onGetStarted: () => {},
      onSignIn: () => {},
      onExploreDemo: () => {},
    })
  );
  assert.match(landingHtml, /Sign In/);
  assert.match(landingHtml, /Get Started|Create/i);

  const loginHtml = renderToStaticMarkup(
    React.createElement(AuthScreen, {
      language: 'en',
      onLanguageChange: () => {},
      diagnostics: null,
      initialView: 'login',
      onBackToLanding: () => {},
      onAuthenticated: () => {},
    })
  );
  assert.doesNotMatch(loginHtml, /Continue with Google/i);
  assert.doesNotMatch(loginHtml, /or with email/i);
  assert.doesNotMatch(loginHtml, /Resend verification email/i);
  assert.doesNotMatch(loginHtml, /verify your email/i);
  assert.match(loginHtml, /role="tab"[^>]*>Sign In</);
  assert.match(loginHtml, /role="tab"[^>]*>Create Account</);
  assert.match(loginHtml, /Forgot password\?/);
  assert.match(loginHtml, /aria-label="Show password"/);

  const registerHtml = renderToStaticMarkup(
    React.createElement(AuthScreen, {
      language: 'en',
      onLanguageChange: () => {},
      diagnostics: null,
      initialView: 'register',
      onBackToLanding: () => {},
      onAuthenticated: () => {},
    })
  );
  assert.doesNotMatch(registerHtml, /Continue with Google/i);
  assert.doesNotMatch(registerHtml, /Resend verification email/i);
  assert.doesNotMatch(registerHtml, /confirmation link/i);
  assert.match(registerHtml, /Full Name/);
  assert.match(registerHtml, /Confirm Password/);
  assert.match(registerHtml, /aria-label="Show confirm password"/);
  assert.match(registerHtml, /Shop Details \(optional now/);

  const forgotHtml = renderToStaticMarkup(
    React.createElement(AuthScreen, {
      language: 'en',
      onLanguageChange: () => {},
      diagnostics: null,
      initialView: 'forgot',
      onBackToLanding: () => {},
      onAuthenticated: () => {},
    })
  );
  assert.match(forgotHtml, /Send Password Reset Link/i);

  const recoveryHtml = renderToStaticMarkup(
    React.createElement(AuthScreen, {
      language: 'en',
      onLanguageChange: () => {},
      diagnostics: null,
      initialView: 'recovery',
      onBackToLanding: () => {},
      onAuthenticated: () => {},
    })
  );
  assert.match(recoveryHtml, /New Password/);
  assert.match(recoveryHtml, /Update Password/);
});

test('Intended destination persistence restores protected dashboard module cleanly after login', () => {
  const cleanup = installMockSessionStorage();
  try {
    saveIntendedDestination({ module: 'sales' });
    assert.deepEqual(consumeIntendedDestination(), { module: 'sales' });
    // Consuming clears storage so stale destinations do not replay on later logins
    assert.equal(consumeIntendedDestination(), null);

    saveIntendedDestination({ module: 'reminders', reminderId: 'rem-42' });
    clearIntendedDestination();
    assert.equal(consumeIntendedDestination(), null);

    assert.deepEqual(parseAppRoute('/dashboard'), { route: 'dashboard' });
    assert.equal(buildAppRoutePath('login'), '/login');
    assert.equal(buildAppRoutePath('signup'), '/signup');
    assert.equal(buildAppRoutePath('forgot-password'), '/forgot-password');
    assert.equal(buildAppRoutePath('reset-password'), '/reset-password');
    assert.equal(buildAppRoutePath('dashboard'), '/dashboard');
  } finally {
    cleanup();
  }
});

test('Auth error mappings handle duplicate account, wrong password, unverified email, and expired tokens accurately', () => {
  assert.equal(
    mapAuthError('User already registered', 'register'),
    'An account with this email already exists. Please sign in or reset your password.'
  );
  // Login context must NEVER display the duplicate-account registration error
  assert.doesNotMatch(
    mapAuthError('User already registered', 'login'),
    /already exists/i
  );
  assert.equal(
    mapAuthError('Invalid login credentials', 'login'),
    'Incorrect email or password. Please check your credentials and try again.'
  );
  assert.match(
    mapAuthError('Email not confirmed', 'login'),
    /unconfirmed|Confirm email/i
  );
  assert.match(
    mapAuthError({ code: 'otp_expired', message: 'Email link is invalid or has expired' }, 'recovery'),
    /expired/i
  );
});

test('Backend onboarding, profile/business restoration, and strict multi-user isolation work end-to-end', async () => {
  const harness = new InMemoryMongoHarness();
  await ensureMongoCollectionsAndIndexes(harness.getDb());
  const mongoRepo = createMongoRepository({
    getDb: async () => harness.getDb(),
    withTransaction: (fn) => harness.withTransaction(fn),
  });

  // User A registered without business details (first-time onboarding flow)
  const userA = makeTestUser('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'usera@vyapaar.in', {
    full_name: 'Asha Patel',
    preferred_language: 'en',
  });
  // User B registered with complete business details
  const userB = makeTestUser('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'userb@vyapaar.in', {
    full_name: 'Vikram Rao',
    business_name: 'Rao Traders',
    business_location: 'Bengaluru',
    preferred_language: 'en',
  });

  const app = createApp({
    db: mongoRepo,
    isDbConfigured: () => true,
    resolveAuth: async (req) => {
      const token = (req.headers.authorization || '').replace('Bearer ', '').trim();
      if (token === 'token-a') return { user: userA, provider: 'supabase' };
      if (token === 'token-b') return { user: userB, provider: 'supabase' };
      return { user: null, errorCode: 'INVALID_SESSION', errorMessage: 'Invalid or expired token.' };
    },
  });

  await withServer(app, async (baseUrl) => {
    // 1. Unauthenticated /api/workspace returns 401
    const unauthRes = await fetch(`${baseUrl}/api/workspace`);
    assert.equal(unauthRes.status, 401);

    // 2. First-time User A without shop details gets needsBusinessSetup: true
    const setupCheckRes = await fetch(`${baseUrl}/api/workspace`, {
      headers: { Authorization: 'Bearer token-a' },
    });
    assert.equal(setupCheckRes.status, 200);
    const setupCheckJson = (await setupCheckRes.json()) as {
      needsBusinessSetup?: boolean;
      suggestedProfile?: { ownerName?: string };
    };
    assert.equal(setupCheckJson.needsBusinessSetup, true);
    assert.equal(setupCheckJson.suggestedProfile?.ownerName, 'Asha Patel');

    // 3. Completing Business Setup creates User A business and returns clean workspace snapshot
    const completeSetupRes = await fetch(`${baseUrl}/api/business/setup`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer token-a',
      },
      body: JSON.stringify({
        ownerName: 'Asha Patel',
        mobileNumber: '9822001122',
        businessName: 'Patel Super Mart',
        businessType: 'Kirana & General Store',
        businessLocation: 'Surat, Gujarat',
        preferredLanguage: 'en',
      }),
    });
    assert.equal(completeSetupRes.status, 201);
    const completeSetupJson = (await completeSetupRes.json()) as {
      snapshot: { business: { id: string; name: string } };
    };
    const userABizId = completeSetupJson.snapshot.business.id;
    assert.equal(completeSetupJson.snapshot.business.name, 'Patel Super Mart');

    // 4. Subsequent sign-in / refresh for User A restores the exact business without duplicate creation
    const restoreARes = await fetch(`${baseUrl}/api/workspace`, {
      headers: { Authorization: 'Bearer token-a' },
    });
    assert.equal(restoreARes.status, 200);
    const restoreAJson = (await restoreARes.json()) as {
      needsBusinessSetup?: boolean;
      snapshot: { business: { id: string; name: string }; authorizedBusinesses: Array<{ id: string }> };
    };
    assert.equal(restoreAJson.needsBusinessSetup, undefined);
    assert.equal(restoreAJson.snapshot.business.id, userABizId);
    assert.equal(restoreAJson.snapshot.authorizedBusinesses.length, 1);

    // 5. User B gets own business and CANNOT access User A business via stale X-Business-Id header
    const userBWorkspaceRes = await fetch(`${baseUrl}/api/workspace`, {
      headers: { Authorization: 'Bearer token-b' },
    });
    assert.equal(userBWorkspaceRes.status, 200);
    const userBJson = (await userBWorkspaceRes.json()) as {
      snapshot: { business: { id: string; name: string } };
    };
    assert.notEqual(userBJson.snapshot.business.id, userABizId);
    assert.equal(userBJson.snapshot.business.name, 'Rao Traders');

    const crossTenantRes = await fetch(`${baseUrl}/api/workspace`, {
      headers: {
        Authorization: 'Bearer token-b',
        'X-Business-Id': userABizId,
      },
    });
    assert.equal(crossTenantRes.status, 403);
  });
});

test('Transient auth network errors preserve session while terminal refresh errors trigger re-login', () => {
  assert.equal(isTransientAuthNetworkError({ name: 'AuthRetryableFetchError', status: 0, message: 'Failed to fetch' }), true);
  assert.equal(isTransientAuthNetworkError({ status: 503, message: 'Service Unavailable' }), true);
  assert.equal(isTerminalRefreshTokenError({ name: 'AuthRetryableFetchError', status: 0, message: 'Failed to fetch' }), false);

  assert.equal(isTerminalRefreshTokenError({ code: 'refresh_token_not_found', message: 'Invalid Refresh Token' }), true);
  assert.equal(isTerminalRefreshTokenError({ code: 'invalid_grant', message: 'Already used', status: 400 }), true);
  assert.equal(isTransientAuthNetworkError({ code: 'invalid_grant', status: 400, message: 'Invalid Refresh Token' }), false);
});

test('Persistent login lifecycle across close/reopen, token refresh, explicit logout, re-login, and 2 users (Scenarios 1-9)', async () => {
  const harness = new InMemoryMongoHarness();
  await ensureMongoCollectionsAndIndexes(harness.getDb());
  const mongoRepo = createMongoRepository({
    getDb: async () => harness.getDb(),
    withTransaction: (fn) => harness.withTransaction(fn),
  });

  // In-memory Supabase Auth backend + persistent browser storage map (simulates closing & reopening browser)
  const usersByEmail = new Map<string, { user: User; password: string }>();
  const activeTokens = new Map<string, User>();
  const refreshTokens = new Map<string, { user: User; refreshToken: string }>();
  let tokenSeq = 1;

  const makeAuthResponse = (user: User, expiresIn = 3600) => {
    const accessToken = `jwt-${user.id}-${tokenSeq++}`;
    const refreshToken = `rt-${user.id}-${tokenSeq++}`;
    activeTokens.set(accessToken, user);
    refreshTokens.set(refreshToken, { user, refreshToken });
    return {
      access_token: accessToken,
      token_type: 'bearer',
      expires_in: expiresIn,
      expires_at: Math.floor(Date.now() / 1000) + expiresIn,
      refresh_token: refreshToken,
      user,
    };
  };

  const mockSupabaseFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method || 'GET').toUpperCase();
    const rawBody = typeof init?.body === 'string' ? init.body : '';
    const body = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};

    if (url.endsWith('/auth/v1/signup') && method === 'POST') {
      const email = String(body.email || '').toLowerCase();
      const password = String(body.password || '');
      if (usersByEmail.has(email)) {
        return new Response(JSON.stringify({ code: 'user_already_exists', msg: 'User already registered' }), {
          status: 422,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      const id = email.includes('user1')
        ? '11111111-1111-4111-8111-111111111111'
        : '22222222-2222-4222-8222-222222222222';
      const user = makeTestUser(id, email, (body.data as Record<string, unknown>) || {});
      usersByEmail.set(email, { user, password });
      return new Response(JSON.stringify(makeAuthResponse(user)), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (url.includes('/auth/v1/token') && method === 'POST') {
      const grantType = new URL(url).searchParams.get('grant_type');
      if (grantType === 'password') {
        const email = String(body.email || '').toLowerCase();
        const password = String(body.password || '');
        const entry = usersByEmail.get(email);
        if (!entry || entry.password !== password) {
          return new Response(JSON.stringify({ code: 'invalid_credentials', msg: 'Invalid login credentials' }), {
            status: 400,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(JSON.stringify(makeAuthResponse(entry.user)), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (grantType === 'refresh_token') {
        const rt = String(body.refresh_token || '');
        const entry = refreshTokens.get(rt);
        if (!entry) {
          return new Response(JSON.stringify({ code: 'refresh_token_not_found', msg: 'Invalid Refresh Token' }), {
            status: 400,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        refreshTokens.delete(rt);
        return new Response(JSON.stringify(makeAuthResponse(entry.user)), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
    }

    if (url.includes('/auth/v1/logout') && method === 'POST') {
      const authHdr =
        (init?.headers instanceof Headers ? init.headers.get('Authorization') : (init?.headers as Record<string, string> | undefined)?.Authorization) ||
        '';
      const jwt = authHdr.replace(/^Bearer\s+/i, '').trim();
      const user = activeTokens.get(jwt);
      if (user) {
        for (const [k, v] of refreshTokens.entries()) {
          if (v.user.id === user.id) refreshTokens.delete(k);
        }
      }
      activeTokens.delete(jwt);
      return new Response(null, { status: 204 });
    }

    return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
  };

  const persistentBrowserStorage = new Map<string, string>();
  const makeBrowserStorage = () => ({
    getItem: (key: string) => (persistentBrowserStorage.has(key) ? persistentBrowserStorage.get(key)! : null),
    setItem: (key: string, value: string) => {
      persistentBrowserStorage.set(key, value);
    },
    removeItem: (key: string) => {
      persistentBrowserStorage.delete(key);
    },
  });

  const makeClientInstance = () =>
    createClient('https://mock-auth.supabase.co', 'mock-anon-key', {
      global: { fetch: mockSupabaseFetch },
      auth: {
        persistSession: true,
        autoRefreshToken: true,
        detectSessionInUrl: false,
        storage: makeBrowserStorage(),
      },
    });

  const app = createApp({
    db: mongoRepo,
    isDbConfigured: () => true,
    resolveAuth: async (req) => {
      const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
      const user = activeTokens.get(token) || null;
      if (!user) {
        return { user: null, errorCode: 'INVALID_SESSION', errorMessage: 'Invalid or expired token.' };
      }
      return { user, provider: 'supabase' };
    },
  });

  await withServer(app, async (baseUrl) => {
    // --- USER 1 ---
    // 1. Register new user 1 and create initial business + customer record
    const u1Client1 = makeClientInstance();
    const u1Reg = await u1Client1.auth.signUp({
      email: 'user1@kirana.in',
      password: 'Password123!',
      options: {
        data: {
          full_name: 'Owner One',
          business_name: 'One Kirana Mart',
          business_location: 'Pune',
          preferred_language: 'en',
        },
      },
    });
    assert.ok(u1Reg.data.session?.access_token);

    // Ensure no password is saved inside browser storage
    const serializedStorage = Array.from(persistentBrowserStorage.values()).join(' ');
    assert.equal(serializedStorage.includes('Password123!'), false);

    const ws1Res = await fetch(`${baseUrl}/api/workspace`, {
      headers: { Authorization: `Bearer ${u1Reg.data.session.access_token}` },
    });
    assert.equal(ws1Res.status, 200);
    const ws1Json = (await ws1Res.json()) as { snapshot: { business: { id: string; name: string } } };
    const u1BizId = ws1Json.snapshot.business.id;
    assert.equal(ws1Json.snapshot.business.name, 'One Kirana Mart');

    const custRes = await fetch(`${baseUrl}/api/customers`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${u1Reg.data.session.access_token}`,
        'X-Business-Id': u1BizId,
      },
      body: JSON.stringify({ name: 'Ramesh Customer', phone: '9822000011' }),
    });
    assert.equal(custRes.status, 201);

    // 2 & 3. Simulate closing application & reopening with expired access token in storage
    const storedKey = Array.from(persistentBrowserStorage.keys()).find((k) => k.includes('auth-token'))!;
    assert.ok(storedKey);
    const storedSession = JSON.parse(persistentBrowserStorage.get(storedKey)!) as { expires_at: number };
    storedSession.expires_at = Math.floor(Date.now() / 1000) - 120; // expired 2 mins ago
    persistentBrowserStorage.set(storedKey, JSON.stringify(storedSession));

    const u1Client2 = makeClientInstance(); // brand new instance after "reopening app"
    await u1Client2.auth.initialize();
    const restored1 = await u1Client2.auth.getSession();
    assert.ok(restored1.data.session?.access_token, 'Session must restore across close/reopen and auto-refresh');
    assert.equal(restored1.data.session?.user.id, '11111111-1111-4111-8111-111111111111');

    // 4. Refresh / repeat workspace load restores exact business & customer without duplicate profile/business
    const ws1ReopenRes = await fetch(`${baseUrl}/api/workspace`, {
      headers: { Authorization: `Bearer ${restored1.data.session.access_token}` },
    });
    assert.equal(ws1ReopenRes.status, 200);
    const ws1ReopenJson = (await ws1ReopenRes.json()) as {
      snapshot: { business: { id: string }; authorizedBusinesses: Array<{ id: string }>; customers: Array<{ name: string }> };
    };
    assert.equal(ws1ReopenJson.snapshot.business.id, u1BizId);
    assert.equal(ws1ReopenJson.snapshot.authorizedBusinesses.length, 1);
    assert.equal(ws1ReopenJson.snapshot.customers.some((c) => c.name === 'Ramesh Customer'), true);

    // 5 & 6. Explicit Logout clears active session; reopening confirms no session remains
    await u1Client2.auth.signOut();
    const u1Client3 = makeClientInstance();
    await u1Client3.auth.initialize();
    const afterLogout = await u1Client3.auth.getSession();
    assert.equal(afterLogout.data.session, null);

    // 7 & 8. Sign in again using registered email & password -> restores original dashboard & data
    const u1Login = await u1Client3.auth.signInWithPassword({
      email: 'user1@kirana.in',
      password: 'Password123!',
    });
    assert.ok(u1Login.data.session?.access_token);
    const ws1ReloginRes = await fetch(`${baseUrl}/api/workspace`, {
      headers: { Authorization: `Bearer ${u1Login.data.session.access_token}` },
    });
    assert.equal(ws1ReloginRes.status, 200);
    const ws1ReloginJson = (await ws1ReloginRes.json()) as {
      snapshot: { business: { id: string }; authorizedBusinesses: Array<{ id: string }>; customers: Array<{ name: string }> };
    };
    assert.equal(ws1ReloginJson.snapshot.business.id, u1BizId);
    assert.equal(ws1ReloginJson.snapshot.authorizedBusinesses.length, 1);
    assert.equal(ws1ReloginJson.snapshot.customers.some((c) => c.name === 'Ramesh Customer'), true);

    // Sign out User 1 before User 2 registers on the same device
    await u1Client3.auth.signOut();

    // --- USER 2 (Scenario 9) ---
    const u2Client1 = makeClientInstance();
    const u2Reg = await u2Client1.auth.signUp({
      email: 'user2@kirana.in',
      password: 'Password456!',
      options: {
        data: {
          full_name: 'Owner Two',
          business_name: 'Two General Store',
          business_location: 'Nagpur',
          preferred_language: 'en',
        },
      },
    });
    assert.ok(u2Reg.data.session?.access_token);

    const u2Client2 = makeClientInstance(); // close & reopen for User 2
    await u2Client2.auth.initialize();
    const restored2 = await u2Client2.auth.getSession();
    assert.equal(restored2.data.session?.user.id, '22222222-2222-4222-8222-222222222222');

    const ws2Res = await fetch(`${baseUrl}/api/workspace`, {
      headers: { Authorization: `Bearer ${restored2.data.session!.access_token}` },
    });
    assert.equal(ws2Res.status, 200);
    const ws2Json = (await ws2Res.json()) as {
      snapshot: { business: { id: string; name: string }; customers: Array<{ name: string }> };
    };
    assert.notEqual(ws2Json.snapshot.business.id, u1BizId);
    assert.equal(ws2Json.snapshot.business.name, 'Two General Store');
    assert.equal(ws2Json.snapshot.customers.length, 0);

    // Cross-tenant isolation: User 2 cannot access User 1 business
    const crossRes = await fetch(`${baseUrl}/api/workspace`, {
      headers: {
        Authorization: `Bearer ${restored2.data.session!.access_token}`,
        'X-Business-Id': u1BizId,
      },
    });
    assert.equal(crossRes.status, 403);

    // Wrong password & unregistered email fail with invalid credentials (never duplicate-account error)
    const wrongPassRes = await u2Client2.auth.signInWithPassword({
      email: 'user1@kirana.in',
      password: 'WrongPassword!',
    });
    assert.ok(wrongPassRes.error);
    assert.match(mapAuthError(wrongPassRes.error, 'login'), /Incorrect email or password/i);
    assert.doesNotMatch(mapAuthError(wrongPassRes.error, 'login'), /already exists/i);

    const unknownEmailRes = await u2Client2.auth.signInWithPassword({
      email: 'notregistered@kirana.in',
      password: 'Password123!',
    });
    assert.ok(unknownEmailRes.error);
    assert.match(mapAuthError(unknownEmailRes.error, 'login'), /Incorrect email or password/i);

    // Repeated registration of User 1 triggers duplicate error ONLY in register context
    const dupRegRes = await u2Client2.auth.signUp({
      email: 'user1@kirana.in',
      password: 'Password123!',
    });
    assert.ok(dupRegRes.error);
    assert.equal(
      mapAuthError(dupRegRes.error, 'register'),
      'An account with this email already exists. Please sign in or reset your password.'
    );

    // Trimmed & case-normalized email signs into User 1 cleanly with exact password
    const normalizedLogin = await makeClientInstance().auth.signInWithPassword({
      email: '  User1@Kirana.IN  '.trim().toLowerCase(),
      password: 'Password123!',
    });
    assert.ok(normalizedLogin.data.session?.access_token);
    assert.equal(normalizedLogin.data.user?.id, '11111111-1111-4111-8111-111111111111');

    // Verify no duplicate profiles or businesses were created in DB across all logins & reopens
    assert.equal(await harness.getDb().collection(MONGO_COLLECTIONS.profiles).countDocuments({}), 2);
    assert.equal(await harness.getDb().collection(MONGO_COLLECTIONS.businesses).countDocuments({}), 2);
    assert.equal(await harness.getDb().collection(MONGO_COLLECTIONS.business_members).countDocuments({}), 2);
  });
});

test('Immediate sign-in after registration (auto-confirm on) & legacy unverified account handling', async () => {
  const diagAutoConfirmOff = await getSystemDiagnostics({
    dbBackendRaw: 'postgres',
    checkPostgresSchema: async () => ({ ready: true, missingTables: [] }),
    checkSupabaseAuth: async () => ({ reachable: true, googleEnabled: true, emailConfirmationRequired: true }),
  });
  assert.equal(diagAutoConfirmOff.emailConfirmationRequired, true);

  const diagAutoConfirmOn = await getSystemDiagnostics({
    dbBackendRaw: 'postgres',
    checkPostgresSchema: async () => ({ ready: true, missingTables: [] }),
    checkSupabaseAuth: async () => ({ reachable: true, googleEnabled: true, emailConfirmationRequired: false }),
  });
  assert.equal(diagAutoConfirmOn.emailConfirmationRequired, false);

  // Simulate legacy unverified account created before confirmation was turned off,
  // plus a brand-new registration after mailer_autoconfirm: true is enabled.
  const accounts = new Map<string, { user: User; password: string; confirmed: boolean }>();
  accounts.set('legacy-unverified@shop.in', {
    user: makeTestUser('33333333-3333-4333-8333-333333333333', 'legacy-unverified@shop.in', {
      full_name: 'Legacy Owner',
    }),
    password: 'LegacyPassword123',
    confirmed: false,
  });

  const mockFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method || 'GET').toUpperCase();
    const rawBody = typeof init?.body === 'string' ? init.body : '';
    const body = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};

    if (url.endsWith('/auth/v1/signup') && method === 'POST') {
      const email = String(body.email || '').toLowerCase();
      const password = String(body.password || '');
      if (accounts.has(email)) {
        return new Response(JSON.stringify({ code: 'user_already_exists', msg: 'User already registered' }), {
          status: 422,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      const user = {
        ...makeTestUser('44444444-4444-4444-8444-444444444444', email, (body.data as Record<string, unknown>) || {}),
        email_confirmed_at: '2026-11-29T10:00:00.000Z',
      } as unknown as User;
      accounts.set(email, { user, password, confirmed: true });
      return new Response(
        JSON.stringify({
          access_token: 'jwt-new-user',
          token_type: 'bearer',
          expires_in: 3600,
          expires_at: Math.floor(Date.now() / 1000) + 3600,
          refresh_token: 'rt-new-user',
          user,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    if (url.includes('/auth/v1/token') && method === 'POST') {
      const email = String(body.email || '').toLowerCase();
      const password = String(body.password || '');
      const entry = accounts.get(email);
      if (!entry || entry.password !== password) {
        return new Response(JSON.stringify({ code: 'invalid_credentials', msg: 'Invalid login credentials' }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (!entry.confirmed) {
        return new Response(JSON.stringify({ code: 'email_not_confirmed', msg: 'Email not confirmed' }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(
        JSON.stringify({
          access_token: 'jwt-signed-in',
          token_type: 'bearer',
          expires_in: 3600,
          expires_at: Math.floor(Date.now() / 1000) + 3600,
          refresh_token: 'rt-signed-in',
          user: entry.user,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    if (url.includes('/auth/v1/logout') && method === 'POST') {
      return new Response(null, { status: 204 });
    }

    return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
  };

  const client = createClient('https://mock-auth.supabase.co', 'mock-anon-key', {
    global: { fetch: mockFetch },
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });

  // 1. New user registers with auto-confirm enabled -> session issued immediately, no email verification wait
  const regRes = await client.auth.signUp({
    email: 'fresh-user@shop.in',
    password: 'FreshPassword123',
    options: { data: { full_name: 'Fresh Owner', business_name: 'Fresh Mart', business_location: 'Indore' } },
  });
  assert.equal(regRes.error, null);
  assert.ok(regRes.data.session?.access_token);
  assert.ok(regRes.data.user?.email_confirmed_at);

  // 2. Immediate signInWithPassword with the exact same credentials succeeds cleanly
  const signInRes = await client.auth.signInWithPassword({
    email: 'fresh-user@shop.in',
    password: 'FreshPassword123',
  });
  assert.equal(signInRes.error, null);
  assert.ok(signInRes.data.session?.access_token);

  // 3. Existing unverified account is NOT bypassed or falsely marked verified; duplicate signup is rejected without deletion
  const legacyLogin = await client.auth.signInWithPassword({
    email: 'legacy-unverified@shop.in',
    password: 'LegacyPassword123',
  });
  assert.ok(legacyLogin.error);
  assert.match(legacyLogin.error.message, /Email not confirmed/i);
  assert.equal(accounts.get('legacy-unverified@shop.in')?.confirmed, false);

  const legacyDupSignup = await client.auth.signUp({
    email: 'legacy-unverified@shop.in',
    password: 'LegacyPassword123',
  });
  assert.ok(legacyDupSignup.error);
  assert.equal(
    mapAuthError(legacyDupSignup.error, 'register'),
    'An account with this email already exists. Please sign in or reset your password.'
  );
  assert.equal(accounts.size, 2);
});

test('Server-side email-free registration (/api/auth/register) + immediate login + 2-user persistence without email calls', async () => {
  const harness = new InMemoryMongoHarness();
  await ensureMongoCollectionsAndIndexes(harness.getDb());
  const mongoRepo = createMongoRepository({
    getDb: async () => harness.getDb(),
    withTransaction: (fn) => harness.withTransaction(fn),
  });

  const adminUsersByEmail = new Map<string, { user: User; password: string }>();
  const activeTokens = new Map<string, User>();
  const refreshTokens = new Map<string, User>();
  let tokenCounter = 1;
  let emailSendingEndpointsCalled = 0;

  const mockAdminClient = {
    auth: {
      admin: {
        createUser: async (params: {
          email: string;
          password: string;
          email_confirm?: boolean;
          user_metadata?: Record<string, unknown>;
        }) => {
          const email = params.email.toLowerCase();
          if (adminUsersByEmail.has(email)) {
            return {
              data: { user: null },
              error: { code: 'email_exists', message: 'A user with this email address has already been registered' },
            };
          }
          const id = email.includes('owner1')
            ? '55555555-5555-4555-8555-555555555555'
            : '66666666-6666-4666-8666-666666666666';
          const user = makeTestUser(id, email, params.user_metadata || {});
          adminUsersByEmail.set(email, { user, password: params.password });
          return { data: { user }, error: null };
        },
      },
    },
  } as unknown as Parameters<typeof registerSupabaseUserWithoutEmail>[1];

  const issueTokens = (user: User) => {
    const accessToken = `srv-jwt-${user.id}-${tokenCounter++}`;
    const refreshToken = `srv-rt-${user.id}-${tokenCounter++}`;
    activeTokens.set(accessToken, user);
    refreshTokens.set(refreshToken, user);
    return {
      access_token: accessToken,
      token_type: 'bearer',
      expires_in: 3600,
      expires_at: Math.floor(Date.now() / 1000) + 3600,
      refresh_token: refreshToken,
      user,
    };
  };

  const mockGoTrueFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method || 'GET').toUpperCase();
    const rawBody = typeof init?.body === 'string' ? init.body : '';
    const body = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};

    if (url.includes('/auth/v1/signup') || url.includes('/auth/v1/resend') || url.includes('/auth/v1/recover')) {
      emailSendingEndpointsCalled += 1;
      return new Response(JSON.stringify({ code: 'over_email_send_rate_limit', msg: 'Email rate limit exceeded' }), {
        status: 429,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (url.includes('/auth/v1/token') && method === 'POST') {
      const grantType = new URL(url).searchParams.get('grant_type');
      if (grantType === 'password') {
        const email = String(body.email || '').toLowerCase();
        const password = String(body.password || '');
        const rec = adminUsersByEmail.get(email);
        if (!rec || rec.password !== password) {
          return new Response(JSON.stringify({ code: 'invalid_credentials', msg: 'Invalid login credentials' }), {
            status: 400,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(JSON.stringify(issueTokens(rec.user)), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (grantType === 'refresh_token') {
        const rt = String(body.refresh_token || '');
        const user = refreshTokens.get(rt);
        if (!user) {
          return new Response(JSON.stringify({ code: 'refresh_token_not_found', msg: 'Invalid Refresh Token' }), {
            status: 400,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        refreshTokens.delete(rt);
        return new Response(JSON.stringify(issueTokens(user)), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
    }

    if (url.includes('/auth/v1/logout') && method === 'POST') {
      return new Response(null, { status: 204 });
    }

    return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
  };

  const browserStorage = new Map<string, string>();
  const makeClient = () =>
    createClient('https://mock-auth.supabase.co', 'mock-anon-key', {
      global: { fetch: mockGoTrueFetch },
      auth: {
        persistSession: true,
        autoRefreshToken: true,
        detectSessionInUrl: false,
        storage: {
          getItem: (k) => (browserStorage.has(k) ? browserStorage.get(k)! : null),
          setItem: (k, v) => {
            browserStorage.set(k, v);
          },
          removeItem: (k) => {
            browserStorage.delete(k);
          },
        },
      },
    });

  const app = createApp({
    db: mongoRepo,
    isDbConfigured: () => true,
    registerUser: (input) => registerSupabaseUserWithoutEmail(input, mockAdminClient),
    resolveAuth: async (req) => {
      const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
      const user = activeTokens.get(token) || null;
      if (!user) {
        return { user: null, errorCode: 'INVALID_SESSION', errorMessage: 'Invalid or expired token.' };
      }
      return { user, provider: 'supabase' };
    },
  });

  await withServer(app, async (baseUrl) => {
    // Input validation rejects bad fields cleanly with 400
    const badReq = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ownerName: 'A', email: 'bad-email', password: '123' }),
    });
    assert.equal(badReq.status, 400);

    // 1 & 2. User 1 registers without confirmation email, then immediately signs in via signInWithPassword
    const reg1 = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ownerName: 'Owner One',
        email: 'owner1@shop.in',
        password: 'Password123!',
        businessName: 'One Super Store',
        businessLocation: 'Jaipur',
      }),
    });
    assert.equal(reg1.status, 201);

    // Duplicate registration returns 409 without overwriting existing user
    const dup1 = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ownerName: 'Owner One',
        email: 'owner1@shop.in',
        password: 'Password123!',
      }),
    });
    assert.equal(dup1.status, 409);

    const client1 = makeClient();
    const login1 = await client1.auth.signInWithPassword({
      email: 'owner1@shop.in',
      password: 'Password123!',
    });
    assert.equal(login1.error, null);
    assert.ok(login1.data.session?.access_token);

    // 3. Dashboard workspace loads & creates business once
    const ws1 = await fetch(`${baseUrl}/api/workspace`, {
      headers: { Authorization: `Bearer ${login1.data.session.access_token}` },
    });
    assert.equal(ws1.status, 200);
    const ws1Json = (await ws1.json()) as { snapshot: { business: { id: string; name: string } } };
    const biz1Id = ws1Json.snapshot.business.id;
    assert.equal(ws1Json.snapshot.business.name, 'One Super Store');

    // 4. Wrong password returns invalid login credentials without duplicate error
    const wrongPass = await makeClient().auth.signInWithPassword({
      email: 'owner1@shop.in',
      password: 'WrongPassword!',
    });
    assert.ok(wrongPass.error);
    assert.match(mapAuthError(wrongPass.error, 'login'), /Incorrect email or password/i);
    assert.doesNotMatch(mapAuthError(wrongPass.error, 'login'), /already exists/i);

    // 5 & 6. Restart/reopen restores session automatically via refresh_token
    const authStorageKey = Array.from(browserStorage.keys()).find((k) => k.includes('auth-token'))!;
    const saved = JSON.parse(browserStorage.get(authStorageKey)!) as { expires_at: number };
    saved.expires_at = Math.floor(Date.now() / 1000) - 60;
    browserStorage.set(authStorageKey, JSON.stringify(saved));

    const reopened1 = makeClient();
    await reopened1.auth.initialize();
    const restored1 = await reopened1.auth.getSession();
    assert.ok(restored1.data.session?.access_token);
    assert.equal(restored1.data.session?.user.id, '55555555-5555-4555-8555-555555555555');

    // 7 & 8. Explicit logout clears session; subsequent login restores exact business
    await reopened1.auth.signOut();
    const afterOut = await makeClient();
    await afterOut.auth.initialize();
    assert.equal((await afterOut.auth.getSession()).data.session, null);

    const relogin1 = await afterOut.auth.signInWithPassword({
      email: 'owner1@shop.in',
      password: 'Password123!',
    });
    assert.ok(relogin1.data.session?.access_token);
    const ws1Again = await fetch(`${baseUrl}/api/workspace`, {
      headers: { Authorization: `Bearer ${relogin1.data.session.access_token}` },
    });
    const ws1AgainJson = (await ws1Again.json()) as { snapshot: { business: { id: string } } };
    assert.equal(ws1AgainJson.snapshot.business.id, biz1Id);
    await afterOut.auth.signOut();

    // 9. Second independent user account + isolation check
    const reg2 = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ownerName: 'Owner Two',
        email: 'owner2@shop.in',
        password: 'Password456!',
        businessName: 'Two General Store',
        businessLocation: 'Kochi',
      }),
    });
    assert.equal(reg2.status, 201);

    const client2 = makeClient();
    const login2 = await client2.auth.signInWithPassword({
      email: 'owner2@shop.in',
      password: 'Password456!',
    });
    assert.ok(login2.data.session?.access_token);

    const ws2 = await fetch(`${baseUrl}/api/workspace`, {
      headers: { Authorization: `Bearer ${login2.data.session.access_token}` },
    });
    assert.equal(ws2.status, 200);
    const ws2Json = (await ws2.json()) as { snapshot: { business: { id: string; name: string } } };
    assert.notEqual(ws2Json.snapshot.business.id, biz1Id);
    assert.equal(ws2Json.snapshot.business.name, 'Two General Store');

    const forbiddenCross = await fetch(`${baseUrl}/api/workspace`, {
      headers: {
        Authorization: `Bearer ${login2.data.session.access_token}`,
        'X-Business-Id': biz1Id,
      },
    });
    assert.equal(forbiddenCross.status, 403);

    // 10. Confirm zero automatic verification or recovery email calls occurred
    assert.equal(emailSendingEndpointsCalled, 0);
    assert.equal(await harness.getDb().collection(MONGO_COLLECTIONS.profiles).countDocuments({}), 2);
    assert.equal(await harness.getDb().collection(MONGO_COLLECTIONS.businesses).countDocuments({}), 2);
  });
});

test('Existing-account state diagnostics detect OAuth-only, unconfirmed, disabled, and idempotent MongoDB profile lookup', async () => {
  const existingUsers = [
    {
      id: 'oauth-only-1',
      email: 'googleonly@example.com',
      email_confirmed_at: '2026-11-27T15:52:17.499Z',
      identities: [{ provider: 'google' }],
      app_metadata: { provider: 'google', providers: ['google'] },
    },
    {
      id: 'unconfirmed-1',
      email: 'pending@example.com',
      email_confirmed_at: null,
      identities: [{ provider: 'email' }],
      app_metadata: { provider: 'email', providers: ['email'] },
    },
    {
      id: 'disabled-1',
      email: 'banned@example.com',
      email_confirmed_at: '2026-11-27T15:52:17.499Z',
      banned_until: '2099-01-01T00:00:00.000Z',
      identities: [{ provider: 'email' }],
      app_metadata: { provider: 'email', providers: ['email'] },
    },
  ];

  const fakeAdmin = {
    auth: {
      admin: {
        createUser: async () => ({
          data: { user: null },
          error: { code: 'email_exists', message: 'A user with this email address has already been registered' },
        }),
        listUsers: async () => ({
          data: { users: existingUsers },
          error: null,
        }),
      },
    },
  } as unknown as Parameters<typeof registerSupabaseUserWithoutEmail>[1];

  await assert.rejects(
    () =>
      registerSupabaseUserWithoutEmail(
        { ownerName: 'Google User', email: 'googleonly@example.com', password: 'Password123!' },
        fakeAdmin
      ),
    (err: unknown) =>
      err instanceof Error &&
      (err as { code?: string; statusCode?: number }).statusCode === 409 &&
      (err as { code?: string }).code === 'USER_EXISTS_OAUTH_ONLY' &&
      /Google Sign-In/i.test(err.message)
  );

  await assert.rejects(
    () =>
      registerSupabaseUserWithoutEmail(
        { ownerName: 'Pending User', email: 'pending@example.com', password: 'Password123!' },
        fakeAdmin
      ),
    (err: unknown) =>
      err instanceof Error &&
      (err as { code?: string }).code === 'USER_EXISTS_UNCONFIRMED' &&
      /unconfirmed/i.test(err.message)
  );

  await assert.rejects(
    () =>
      registerSupabaseUserWithoutEmail(
        { ownerName: 'Banned User', email: 'banned@example.com', password: 'Password123!' },
        fakeAdmin
      ),
    (err: unknown) =>
      err instanceof Error &&
      (err as { code?: string }).code === 'USER_EXISTS_DISABLED'
  );

  // MongoDB profile lookup remains idempotent under concurrent ensureUserBusiness calls without duplicating profiles
  const harness = new InMemoryMongoHarness();
  await ensureMongoCollectionsAndIndexes(harness.getDb());
  const mongoRepo = createMongoRepository({
    getDb: async () => harness.getDb(),
    withTransaction: (fn) => harness.withTransaction(fn),
  });
  const concurrentUser = makeTestUser('99999999-9999-4999-8999-999999999999', 'concurrent@shop.in', {
    full_name: 'Concurrent Owner',
    business_name: 'Concurrent Kirana',
    business_location: 'Pune',
  });
  const [res1, res2] = await Promise.all([
    mongoRepo.ensureUserBusiness(concurrentUser),
    mongoRepo.ensureUserBusiness(concurrentUser),
  ]);
  assert.equal(res1.business.id, res2.business.id);
  assert.equal(await harness.getDb().collection(MONGO_COLLECTIONS.profiles).countDocuments({}), 1);
  assert.equal(await harness.getDb().collection(MONGO_COLLECTIONS.businesses).countDocuments({}), 1);
});




