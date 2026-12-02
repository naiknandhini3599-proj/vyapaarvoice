import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { GoogleGenAI } from '@google/genai';
import { createApp } from '../server/app.ts';
import {
  formatGeminiError,
  GeminiApiError,
  parseVoiceCommandWithGemini,
  setGeminiClientFactoryForTests,
} from '../server/gemini.ts';
import { getDemoWorkspaceSnapshot } from '../server/demoStore.ts';

async function withServer(app: ReturnType<typeof createApp>, fn: (baseUrl: string) => Promise<void>) {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  try {
    await fn(baseUrl);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test('Voice Assistant frontend has zero browser geolocation dependencies', () => {
  const viewSource = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/views/VoiceCopilotInsightsView.tsx'),
    'utf8'
  );
  assert.equal(/navigator\.geolocation/i.test(viewSource), false);
  assert.equal(/getCurrentPosition|watchPosition/i.test(viewSource), false);
});

test('formatGeminiError classifies FAILED_PRECONDITION location errors cleanly without blaming user GPS', () => {
  const locationErr = new Error(
    JSON.stringify({
      error: {
        code: 400,
        message: 'User location is not supported for the API use.',
        status: 'FAILED_PRECONDITION',
      },
    })
  );
  const mapped = formatGeminiError(locationErr);
  assert.equal(mapped.status, 503);
  assert.equal(mapped.code, 'GEMINI_LOCATION_UNSUPPORTED');
  assert.equal(mapped.retryable, false);
  assert.equal(mapped.modelUnavailable, true);
  assert.ok(mapped.message.includes('backend server hosting region'));
  assert.notEqual(mapped.message, 'User location is not supported for the API use.');

  const apiKeyErr = formatGeminiError(
    new Error(JSON.stringify({ error: { code: 400, message: 'API_KEY_INVALID', status: 'INVALID_ARGUMENT' } }))
  );
  assert.equal(apiKeyErr.status, 400);
  assert.equal(apiKeyErr.code, 'GEMINI_INVALID_API_KEY');
  assert.equal(apiKeyErr.modelUnavailable, false);
});

test('parseVoiceCommandWithGemini falls back from primary model on location error and surfaces clear error if all models fail', async () => {
  const snap = getDemoWorkspaceSnapshot();
  const seenModels: string[] = [];

  try {
    // 1. Primary model geo-restricted, fallback model succeeds cleanly
    setGeminiClientFactoryForTests(() => ({
      models: {
        generateContent: async (params: { model: string }) => {
          seenModels.push(params.model);
          if (params.model === 'gemini-4-hydrogen') {
            throw new Error(
              JSON.stringify({
                error: {
                  code: 400,
                  message: 'User location is not supported for the API use.',
                  status: 'FAILED_PRECONDITION',
                },
              })
            );
          }
          return {
            text: JSON.stringify({
              intent: 'RECORD_SALE',
              itemName: 'Basmati Rice',
              quantity: 5,
              unit: 'kg',
              amount: 425,
              paymentMode: 'UPI',
              detectedLanguage: 'en',
              replyText: 'Preview ready: 5 kg Basmati Rice sale of ₹425 via UPI.',
            }),
          };
        },
      },
    } as unknown as GoogleGenAI));

    const recovered = await parseVoiceCommandWithGemini(
      'Sold 5 kg Basmati Rice for 425 on UPI',
      'en',
      snap
    );
    assert.deepEqual(seenModels, ['gemini-4-hydrogen', 'gemini-3.1-flash-lite']);
    assert.equal(recovered.intent, 'RECORD_SALE');
    assert.equal(recovered.amount, 425);
    assert.equal(recovered.paymentMode, 'UPI');

    // 2. Both primary and fallback models fail with FAILED_PRECONDITION -> honest GeminiApiError (never fake AI output)
    seenModels.length = 0;
    setGeminiClientFactoryForTests(() => ({
      models: {
        generateContent: async (params: { model: string }) => {
          seenModels.push(params.model);
          throw new Error(
            JSON.stringify({
              error: {
                code: 400,
                message: 'User location is not supported for the API use.',
                status: 'FAILED_PRECONDITION',
              },
            })
          );
        },
      },
    } as unknown as GoogleGenAI));

    await assert.rejects(
      () => parseVoiceCommandWithGemini('Add 500 udhaar for Ramesh Patil', 'en', snap),
      (err: unknown) => {
        assert.ok(err instanceof GeminiApiError);
        assert.equal(err.statusCode, 503);
        assert.equal(err.code, 'GEMINI_LOCATION_UNSUPPORTED');
        assert.ok(err.message.includes('backend server hosting region'));
        return true;
      }
    );
    assert.deepEqual(seenModels, ['gemini-4-hydrogen', 'gemini-3.1-flash-lite']);
  } finally {
    setGeminiClientFactoryForTests(null);
  }
});

test('POST /api/voice/command Analyze & Preview works for sample commands without GPS and propagates GEMINI_LOCATION_UNSUPPORTED cleanly', async () => {
  const sampleCommands = [
    'Sold 5 kg Basmati Rice for 425 on UPI',
    'Add 500 udhaar for Ramesh Patil',
    'Paid 350 cash for tempo delivery',
    "What is today's sales, profit, and low stock?",
  ];

  // 1. Success path for all sample commands with previewOnly: true (no GPS/location payload required)
  const appOk = createApp({
    isDbConfigured: () => false,
    parseVoiceCommand: async (transcript, prefLang) => ({
      intent: transcript.includes('udhaar')
        ? 'RECORD_UDHAAR_GIVE'
        : transcript.includes('tempo')
          ? 'RECORD_EXPENSE'
          : transcript.includes('sales, profit')
            ? 'QUERY_REPORT'
            : 'RECORD_SALE',
      amount: transcript.includes('425') ? 425 : transcript.includes('500') ? 500 : 350,
      paymentMode: transcript.includes('UPI') ? 'UPI' : transcript.includes('udhaar') ? 'Udhaar' : 'Cash',
      detectedLanguage: prefLang,
      replyText: `Parsed sample command: ${transcript}`,
    }),
  });

  await withServer(appOk, async (baseUrl) => {
    // Unauthenticated request rejected cleanly
    const unauth = await fetch(`${baseUrl}/api/voice/command`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ transcript: sampleCommands[0], language: 'en', previewOnly: true }),
    });
    assert.equal(unauth.status, 401);

    for (const cmd of sampleCommands) {
      const res = await fetch(`${baseUrl}/api/voice/command`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Demo-Mode': 'true',
        },
        body: JSON.stringify({
          transcript: cmd,
          language: 'en',
          previewOnly: true,
        }),
      });
      assert.equal(res.status, 200);
      const body = (await res.json()) as {
        requiresConfirmation?: boolean;
        preview?: { intent?: string; replyText?: string };
      };
      assert.equal(body.requiresConfirmation, true);
      assert.ok(body.preview?.intent);
      assert.ok(body.preview?.replyText?.includes(cmd));
    }
  });

  // 2. Upstream location error path returns structured 503 with GEMINI_LOCATION_UNSUPPORTED (never raw 400 "User location is not supported for the API use.")
  const appGeoErr = createApp({
    isDbConfigured: () => false,
    parseVoiceCommand: async () => {
      throw new GeminiApiError(
        'AI voice service is unavailable from the backend server hosting region (Gemini API rejected the server location). Move the backend server to a supported region (e.g., US or Singapore), enable Gemini API billing, or configure GEMINI_API_BASE_URL. Manual entry remains available.',
        503,
        'GEMINI_LOCATION_UNSUPPORTED'
      );
    },
  });

  await withServer(appGeoErr, async (baseUrl) => {
    const res = await fetch(`${baseUrl}/api/voice/command`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Demo-Mode': 'true',
      },
      body: JSON.stringify({
        transcript: sampleCommands[0],
        language: 'en',
        previewOnly: true,
      }),
    });
    assert.equal(res.status, 503);
    const body = (await res.json()) as { code?: string; error?: string };
    assert.equal(body.code, 'GEMINI_LOCATION_UNSUPPORTED');
    assert.ok(body.error?.includes('backend server hosting region'));
    assert.notEqual(body.error, 'User location is not supported for the API use.');
  });
});

// TEMPORARY NETWORK DIAGNOSTIC TESTS — REMOVE WITH ENDPOINT AFTER VERIFICATION
test('GET /api/debug/network-egress enforces owner/admin auth, rejects unauthenticated & Demo Mode, and exposes zero secrets', async () => {
  const prevAdminEmails = process.env.ADMIN_EMAILS;
  const prevPasscode = process.env.ADMIN_SUPPORT_PASSCODE;
  process.env.ADMIN_EMAILS = 'admin@vyapaar.test';
  process.env.ADMIN_SUPPORT_PASSCODE = 'test-passcode-123';

  try {
    let probeCalls = 0;
    const ownerUser = { id: 'owner-user-1', email: 'owner@vyapaar.test' };
    const staffUser = { id: 'staff-user-2', email: 'staff@vyapaar.test' };
    const adminUser = { id: 'admin-user-3', email: 'admin@vyapaar.test' };

    const app = createApp({
      isDbConfigured: () => false,
      resolveAuth: async (req) => {
        const auth = req.headers.authorization || '';
        if (auth === 'Bearer owner-token') return { user: ownerUser as never, provider: 'supabase' };
        if (auth === 'Bearer staff-token') return { user: staffUser as never, provider: 'supabase' };
        if (auth === 'Bearer admin-token') return { user: adminUser as never, provider: 'supabase' };
        return {
          user: null,
          provider: 'supabase',
          errorCode: 'INVALID_SESSION',
          errorMessage: 'Invalid or expired authentication session.',
        };
      },
      db: {
        ensureUserBusiness: async (user) => {
          if (user.id === ownerUser.id) {
            return {
              business: {
                id: 'biz-1',
                ownerId: ownerUser.id,
                name: 'Owner Store',
                ownerName: 'Owner',
                businessType: 'Kirana',
                location: 'Mumbai',
                address: 'Addr',
                phone: '9999999999',
                gstRegistered: false,
                slug: 'owner-store',
                preferredLanguage: 'en',
                createdAt: new Date().toISOString(),
              },
              authorizedBusinesses: [
                { id: 'biz-1', name: 'Owner Store', businessType: 'Kirana', role: 'owner' },
              ],
            };
          }
          return {
            business: {
              id: 'biz-1',
              ownerId: ownerUser.id,
              name: 'Owner Store',
              ownerName: 'Owner',
              businessType: 'Kirana',
              location: 'Mumbai',
              address: 'Addr',
              phone: '9999999999',
              gstRegistered: false,
              slug: 'owner-store',
              preferredLanguage: 'en',
              createdAt: new Date().toISOString(),
            },
            authorizedBusinesses: [
              { id: 'biz-1', name: 'Owner Store', businessType: 'Kirana', role: 'staff' },
            ],
          };
        },
      },
      probeNetworkEgress: async () => {
        probeCalls += 1;
        return {
          nodeVersion: 'v22.23.5',
          dnsDefaultResultOrder: 'verbatim',
          geminiHostDns: [
            { address: '2001:4860:4844:400::', family: 6 },
            { address: '172.217.119.4', family: 4 },
          ],
          outboundIpv4: {
            reachable: true,
            ip: '203.0.113.10',
            city: 'Singapore',
            region: 'Singapore',
            country: 'SG',
            org: 'AS0000 Test',
          },
          outboundIpv6: {
            reachable: false,
            errorCode: 'ENETUNREACH',
            error: 'No IPv6 egress',
          },
        };
      },
    });

    await withServer(app, async (baseUrl) => {
      // 1. Unauthenticated request rejected (401)
      const unauth = await fetch(`${baseUrl}/api/debug/network-egress`);
      assert.equal(unauth.status, 401);
      assert.equal(((await unauth.json()) as { code?: string }).code, 'AUTH_REQUIRED');

      // 2. Demo Mode request rejected (401)
      const demoRes = await fetch(`${baseUrl}/api/debug/network-egress`, {
        headers: { 'X-Demo-Mode': 'true' },
      });
      assert.equal(demoRes.status, 401);
      assert.equal(((await demoRes.json()) as { code?: string }).code, 'DEMO_MODE_REJECTED');

      // 2b. Demo Mode combined with forged/invalid admin or Bearer headers still rejected (401)
      const demoForged = await fetch(`${baseUrl}/api/debug/network-egress`, {
        headers: { 'X-Demo-Mode': 'true', Authorization: 'Bearer bad-token' },
      });
      assert.equal(demoForged.status, 401);
      const demoBadAdmin = await fetch(`${baseUrl}/api/debug/network-egress`, {
        headers: { 'X-Demo-Mode': 'true', 'x-admin-token': 'forged.token' },
      });
      assert.equal(demoBadAdmin.status, 401);

      // UI trigger strictly requires owner/admin role (hidden in Demo Mode & non-owner staff)
      const opsViewSrc = fs.readFileSync(
        path.resolve(process.cwd(), 'src/components/views/CardStorefrontOpsView.tsx'),
        'utf8'
      );
      assert.ok(opsViewSrc.includes('isOwnerOrAdminAuthorized'));
      assert.ok(opsViewSrc.includes("activeBusinessRole === 'owner' || activeBusinessRole === 'admin'"));

      // 3. Invalid Bearer token rejected (401)
      const badToken = await fetch(`${baseUrl}/api/debug/network-egress`, {
        headers: { Authorization: 'Bearer bad-token' },
      });
      assert.equal(badToken.status, 401);
      assert.equal(((await badToken.json()) as { code?: string }).code, 'INVALID_SESSION');

      // 4. Non-owner / non-admin authenticated user rejected (403)
      const staffRes = await fetch(`${baseUrl}/api/debug/network-egress`, {
        headers: { Authorization: 'Bearer staff-token' },
      });
      assert.equal(staffRes.status, 403);
      assert.equal(((await staffRes.json()) as { code?: string }).code, 'OWNER_OR_ADMIN_REQUIRED');
      assert.equal(probeCalls, 0);

      // 5. Authenticated business owner succeeds (200)
      const ownerRes = await fetch(`${baseUrl}/api/debug/network-egress`, {
        headers: { Authorization: 'Bearer owner-token' },
      });
      assert.equal(ownerRes.status, 200);
      assert.equal(ownerRes.headers.get('cache-control'), 'no-store');
      const ownerBodyText = await ownerRes.text();
      const ownerBody = JSON.parse(ownerBodyText) as {
        temporaryDiagnostic?: boolean;
        authorizedAs?: string;
        dnsDefaultResultOrder?: string;
        geminiHostDns?: Array<{ address: string; family: number }>;
        outboundIpv4?: { reachable: boolean; country?: string };
        outboundIpv6?: { reachable: boolean; errorCode?: string };
      };
      assert.equal(ownerBody.temporaryDiagnostic, true);
      assert.equal(ownerBody.authorizedAs, 'owner');
      assert.equal(ownerBody.dnsDefaultResultOrder, 'verbatim');
      assert.equal(ownerBody.geminiHostDns?.length, 2);
      assert.equal(ownerBody.outboundIpv4?.country, 'SG');
      assert.equal(ownerBody.outboundIpv6?.reachable, false);
      assert.equal(/GEMINI_API_KEY|SUPABASE_|SERVICE_ROLE|PASSCODE/i.test(ownerBodyText), false);

      // 6a. Authenticated administrator via ADMIN_EMAILS Bearer succeeds (200)
      const adminEmailRes = await fetch(`${baseUrl}/api/debug/network-egress`, {
        headers: { Authorization: 'Bearer admin-token' },
      });
      assert.equal(adminEmailRes.status, 200);
      assert.equal(((await adminEmailRes.json()) as { authorizedAs?: string }).authorizedAs, 'admin');

      // 6b. Authenticated administrator via /api/admin/login x-admin-token succeeds (200)
      const loginRes = await fetch(`${baseUrl}/api/admin/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ passcode: 'test-passcode-123' }),
      });
      assert.equal(loginRes.status, 200);
      const { adminToken } = (await loginRes.json()) as { adminToken: string };
      const adminTokenRes = await fetch(`${baseUrl}/api/debug/network-egress`, {
        headers: { 'x-admin-token': adminToken },
      });
      assert.equal(adminTokenRes.status, 200);
      assert.equal(((await adminTokenRes.json()) as { authorizedAs?: string }).authorizedAs, 'admin');
      assert.equal(probeCalls, 3);
    });
  } finally {
    if (prevAdminEmails === undefined) delete process.env.ADMIN_EMAILS;
    else process.env.ADMIN_EMAILS = prevAdminEmails;
    if (prevPasscode === undefined) delete process.env.ADMIN_SUPPORT_PASSCODE;
    else process.env.ADMIN_SUPPORT_PASSCODE = prevPasscode;
  }
});
