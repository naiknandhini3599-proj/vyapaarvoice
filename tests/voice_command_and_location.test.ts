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

test('Temporary network egress endpoint and UI trigger are completely removed', async () => {
  const opsViewSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/views/CardStorefrontOpsView.tsx'),
    'utf8'
  );
  assert.equal(/network-egress|handleRunTemporaryNetworkCheck|Check Server Network Egress/i.test(opsViewSrc), false);
  assert.ok(opsViewSrc.includes('Recheck Services'));

  const serverSrc = fs.readFileSync(path.resolve(process.cwd(), 'server.ts'), 'utf8');
  assert.ok(serverSrc.includes("dns.setDefaultResultOrder?.('ipv4first')"));

  const app = createApp({ isDbConfigured: () => false, mountApi404: true });
  await withServer(app, async (baseUrl) => {
    const res = await fetch(`${baseUrl}/api/debug/network-egress`);
    assert.equal(res.status, 404);
    const body = (await res.json()) as { code?: string };
    assert.equal(body.code, 'API_NOT_FOUND');
  });
});

test('formatGeminiError handles timeout (504) and 404 model fallback cleanly alongside validation', async () => {
  const { validateAndNormalizeParsedVoiceCommand } = await import('../server/gemini.ts');

  const timeoutErr = Object.assign(new Error('Request timed out after 25000ms'), {
    name: 'APIConnectionTimeoutError',
  });
  const mappedTimeout = formatGeminiError(timeoutErr);
  assert.equal(mappedTimeout.status, 504);
  assert.equal(mappedTimeout.code, 'GEMINI_TIMEOUT');
  assert.equal(mappedTimeout.retryable, true);
  assert.equal(mappedTimeout.modelUnavailable, true);

  const notFoundErr = new Error(
    JSON.stringify({ error: { code: 404, message: 'models/old-model is not found', status: 'NOT_FOUND' } })
  );
  const mapped404 = formatGeminiError(notFoundErr);
  assert.equal(mapped404.status, 404);
  assert.equal(mapped404.code, 'GEMINI_MODEL_NOT_FOUND');
  assert.equal(mapped404.retryable, true);

  // Mixed split normalization: ₹2,500 groceries with ₹500 Ramesh udhaar => ₹2,000 paidNow
  const normalized = validateAndNormalizeParsedVoiceCommand(
    {
      intent: 'RECORD_SALE',
      itemName: 'Groceries',
      amount: 2500,
      creditAmount: 500,
      paymentMode: 'Mixed',
      customerName: 'Ramesh',
      detectedLanguage: 'en',
      replyText: 'Sold groceries for ₹2,500 (₹2,000 paid, ₹500 Udhaar for Ramesh).',
    },
    'en'
  );
  assert.equal(normalized.intent, 'RECORD_SALE');
  assert.equal(normalized.amount, 2500);
  assert.equal(normalized.creditAmount, 500);
  assert.equal(normalized.paidAmount, 2000);
  assert.equal(normalized.paymentMode, 'Mixed');

  // Invalid intent / negative amount rejected cleanly
  assert.throws(
    () =>
      validateAndNormalizeParsedVoiceCommand(
        { intent: 'DELETE_DATABASE', detectedLanguage: 'en', replyText: 'bad' },
        'en'
      ),
    (err: unknown) => err instanceof GeminiApiError && err.code === 'GEMINI_INVALID_RESPONSE'
  );
  assert.throws(
    () =>
      validateAndNormalizeParsedVoiceCommand(
        { intent: 'RECORD_SALE', amount: -100, detectedLanguage: 'en', replyText: 'bad' },
        'en'
      ),
    (err: unknown) => err instanceof GeminiApiError && err.code === 'GEMINI_INVALID_RESPONSE'
  );
});

test('POST /api/voice/command handles Mixed split sale preview -> confirm without double-save and surfaces timeout/DB errors', async () => {
  const sampleMixedCommand = 'Today I sold groceries worth ₹2,500, and Ramesh owes me ₹500.';

  // 1. Real preview -> confirm flow in Demo Mode with undo cleanup
  const appDemo = createApp({
    isDbConfigured: () => false,
    parseVoiceCommand: async (transcript, prefLang) => ({
      intent: 'RECORD_SALE',
      itemName: 'Groceries',
      amount: 2500,
      paidAmount: 2000,
      creditAmount: 500,
      paymentMode: 'Mixed',
      customerName: 'Ramesh Patil',
      detectedLanguage: prefLang,
      replyText: `Preview: ${transcript}`,
    }),
  });

  await withServer(appDemo, async (baseUrl) => {
    const beforeSnap = getDemoWorkspaceSnapshot();
    const initialSalesCount = beforeSnap.sales.length;
    const rameshBefore = beforeSnap.customers.find((c) => c.name === 'Ramesh Patil')?.outstandingBalance ?? 0;

    // Preview must NOT save any transaction
    const previewRes = await fetch(`${baseUrl}/api/voice/command`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Demo-Mode': 'true' },
      body: JSON.stringify({ transcript: sampleMixedCommand, language: 'en', previewOnly: true }),
    });
    assert.equal(previewRes.status, 200);
    const previewJson = (await previewRes.json()) as {
      requiresConfirmation?: boolean;
      preview?: {
        intent?: string;
        amount?: number;
        paidAmount?: number;
        creditAmount?: number;
        paymentMode?: string;
        customerName?: string;
      };
    };
    assert.equal(previewJson.requiresConfirmation, true);
    assert.equal(previewJson.preview?.amount, 2500);
    assert.equal(previewJson.preview?.paidAmount, 2000);
    assert.equal(previewJson.preview?.creditAmount, 500);
    assert.equal(previewJson.preview?.paymentMode, 'Mixed');
    assert.equal(getDemoWorkspaceSnapshot().sales.length, initialSalesCount);

    // Confirm with idempotencyKey saves ONCE with paidAmount=2000 & +500 Ramesh balance
    const idemKey = `voice-mixed-test-${Date.now()}`;
    const confirmRes1 = await fetch(`${baseUrl}/api/voice/command`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Demo-Mode': 'true' },
      body: JSON.stringify({
        transcript: sampleMixedCommand,
        language: 'en',
        previewOnly: false,
        idempotencyKey: idemKey,
        confirmedCommand: previewJson.preview,
      }),
    });
    assert.equal(confirmRes1.status, 200);
    const confirmJson1 = (await confirmRes1.json()) as {
      result?: { actionSummary?: string; undoToken?: string };
      snapshot?: { sales: Array<{ netAmount: number; paidAmount: number; paymentMode: string }>; customers: Array<{ name: string; outstandingBalance: number }> };
    };
    assert.ok(confirmJson1.result?.actionSummary?.includes('Paid ₹2,000'));
    assert.ok(confirmJson1.result?.actionSummary?.includes('Udhaar ₹500'));
    assert.equal(confirmJson1.snapshot?.sales.length, initialSalesCount + 1);
    assert.equal(confirmJson1.snapshot?.sales[0]?.netAmount, 2500);
    assert.equal(confirmJson1.snapshot?.sales[0]?.paidAmount, 2000);
    assert.equal(confirmJson1.snapshot?.sales[0]?.paymentMode, 'Mixed');
    const rameshAfter = confirmJson1.snapshot?.customers.find((c) => c.name === 'Ramesh Patil')?.outstandingBalance ?? 0;
    assert.equal(rameshAfter, rameshBefore + 500);

    // Retry with SAME idempotencyKey must NOT create a duplicate sale or credit entry
    const confirmRes2 = await fetch(`${baseUrl}/api/voice/command`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Demo-Mode': 'true' },
      body: JSON.stringify({
        transcript: sampleMixedCommand,
        language: 'en',
        previewOnly: false,
        idempotencyKey: idemKey,
        confirmedCommand: previewJson.preview,
      }),
    });
    assert.equal(confirmRes2.status, 200);
    assert.equal(getDemoWorkspaceSnapshot().sales.length, initialSalesCount + 1);
    const rameshAfterRetry =
      getDemoWorkspaceSnapshot().customers.find((c) => c.name === 'Ramesh Patil')?.outstandingBalance ?? 0;
    assert.equal(rameshAfterRetry, rameshBefore + 500);

    // Restore demo store cleanly via undo endpoint
    if (confirmJson1.result?.undoToken) {
      const undoRes = await fetch(`${baseUrl}/api/voice/undo`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Demo-Mode': 'true' },
        body: JSON.stringify({ undoToken: confirmJson1.result.undoToken }),
      });
      assert.equal(undoRes.status, 200);
    }
  });

  // 2. Timeout, DB failure, and invalid session errors surface cleanly
  const appFailure = createApp({
    isDbConfigured: () => true,
    resolveAuth: async (req) => {
      if (req.headers.authorization === 'Bearer valid-owner') {
        return { user: { id: 'owner-1', email: 'owner@test.local' } as never, provider: 'supabase' };
      }
      return { user: null, provider: 'supabase', errorCode: 'INVALID_SESSION', errorMessage: 'Session expired.' };
    },
    db: {
      fetchWorkspaceSnapshot: async () => getDemoWorkspaceSnapshot(),
      dbCreateSale: async () => {
        throw new Error('Database insert failed: connection reset');
      },
    },
    parseVoiceCommand: async () => {
      throw new GeminiApiError(
        'AI service timed out while processing your request. Please try again.',
        504,
        'GEMINI_TIMEOUT'
      );
    },
  });

  await withServer(appFailure, async (baseUrl) => {
    const badAuthRes = await fetch(`${baseUrl}/api/voice/command`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer expired' },
      body: JSON.stringify({ transcript: sampleMixedCommand, previewOnly: true }),
    });
    assert.equal(badAuthRes.status, 401);

    const timeoutRes = await fetch(`${baseUrl}/api/voice/command`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-owner' },
      body: JSON.stringify({ transcript: sampleMixedCommand, previewOnly: true }),
    });
    assert.equal(timeoutRes.status, 504);
    assert.equal(((await timeoutRes.json()) as { code?: string }).code, 'GEMINI_TIMEOUT');

    const dbErrRes = await fetch(`${baseUrl}/api/voice/command`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-owner' },
      body: JSON.stringify({
        transcript: sampleMixedCommand,
        previewOnly: false,
        confirmedCommand: {
          intent: 'RECORD_SALE',
          itemName: 'Groceries',
          amount: 2500,
          paidAmount: 2000,
          creditAmount: 500,
          paymentMode: 'Mixed',
          customerName: 'Ramesh',
          detectedLanguage: 'en',
          replyText: 'Confirmed',
        },
      }),
    });
    assert.equal(dbErrRes.status, 500);
    const dbErrJson = (await dbErrRes.json()) as { error?: string };
    assert.ok(dbErrJson.error?.includes('Database insert failed'));
  });
});

test('apiFetchJson enforces request timeouts cleanly without retrying non-idempotent POST', async () => {
  const { apiFetchJson, ApiRequestError } = await import('../src/lib/api.ts');
  let postHits = 0;

  const hangingServer = http.createServer((req, res) => {
    if (req.method === 'POST') {
      postHits += 1;
      // Intentionally delay response past client timeoutMs
      setTimeout(() => {
        if (!res.headersSent) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end('{"ok":true}');
        }
      }, 400);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{"ok":true}');
  });

  await new Promise<void>((resolve) => hangingServer.listen(0, '127.0.0.1', () => resolve()));
  const addr = hangingServer.address() as AddressInfo;
  try {
    await assert.rejects(
      () =>
        apiFetchJson(`http://127.0.0.1:${addr.port}/api/voice/command`, {
          method: 'POST',
          timeoutMs: 60,
          body: JSON.stringify({ previewOnly: true }),
        }),
      (err: unknown) => err instanceof ApiRequestError && err.status === 504 && err.code === 'REQUEST_TIMEOUT'
    );
    assert.equal(postHits, 1);
  } finally {
    await new Promise<void>((resolve) => hangingServer.close(() => resolve()));
  }
});

test('server.ts configures ipv4first DNS before app initialization and safe Gemini error logging redacts secrets', async () => {
  const dns = await import('node:dns');
  const prevOrder = dns.getDefaultResultOrder();
  try {
    dns.setDefaultResultOrder('ipv4first');
    assert.equal(dns.getDefaultResultOrder(), 'ipv4first');
  } finally {
    dns.setDefaultResultOrder(prevOrder);
  }

  const serverSrc = fs.readFileSync(path.resolve(process.cwd(), 'server.ts'), 'utf8');
  const dnsCallIdx = serverSrc.indexOf("dns.setDefaultResultOrder?.('ipv4first')");
  const createAppIdx = serverSrc.indexOf('const app = createApp(');
  assert.ok(dnsCallIdx > 0 && createAppIdx > dnsCallIdx);
  assert.ok(serverSrc.includes('dnsOrder=${dns.getDefaultResultOrder()}'));

  const { buildSafeGeminiLogEntry } = await import('../server/gemini.ts');

  // 1. Captures HTTP status from SDK error.status, Google error status, message, and model without secrets
  const sdkStyleErr = Object.assign(
    new Error(
      'Request failed for ?key=AIzaSyDummySecretValue1234567890 with Bearer secret.jwt.token and x-goog-api-key: AIzaSyAnotherSecret9876543210 {"error":{"status":"FAILED_PRECONDITION","message":"User location is not supported for the API use. key=AIzaSyEmbeddedKey1234567890"}}'
    ),
    { status: 400 }
  );
  const info = formatGeminiError(sdkStyleErr);
  const safeLog = buildSafeGeminiLogEntry('parseVoiceCommand', 'gemini-3.1-flash-lite', sdkStyleErr, info);
  const serialized = JSON.stringify(safeLog);

  assert.equal(safeLog.httpStatus, 400);
  assert.equal(safeLog.googleStatus, 'FAILED_PRECONDITION');
  assert.equal(safeLog.model, 'gemini-3.1-flash-lite');
  assert.ok(safeLog.upstreamMessage.includes('User location is not supported for the API use.'));
  assert.equal(/AIzaSy|DummySecretValue|AnotherSecret|secret\.jwt\.token/i.test(serialized), false);
  assert.ok(serialized.includes('[REDACTED'));

  // 2. Verify live call path emits safe [gemini] upstream request failed log on console.error
  const capturedLogs: unknown[][] = [];
  const origConsoleError = console.error;
  console.error = (...args: unknown[]) => {
    capturedLogs.push(args);
  };
  try {
    setGeminiClientFactoryForTests(() => ({
      models: {
        generateContent: async () => {
          throw sdkStyleErr;
        },
      },
    } as unknown as GoogleGenAI));

    await assert.rejects(
      () => parseVoiceCommandWithGemini('Sold 2 kg sugar', 'en', getDemoWorkspaceSnapshot()),
      (err: unknown) => err instanceof GeminiApiError && err.code === 'GEMINI_LOCATION_UNSUPPORTED'
    );

    const geminiLogs = capturedLogs.filter((entry) => entry[0] === '[gemini] upstream request failed');
    assert.ok(geminiLogs.length >= 1);
    const firstPayload = geminiLogs[0]?.[1] as Record<string, unknown>;
    assert.equal(firstPayload?.httpStatus, 400);
    assert.equal(firstPayload?.googleStatus, 'FAILED_PRECONDITION');
    assert.ok(typeof firstPayload?.model === 'string' && firstPayload.model.length > 0);
    assert.equal(/AIzaSy|DummySecretValue|secret\.jwt\.token/i.test(JSON.stringify(geminiLogs)), false);
  } finally {
    console.error = origConsoleError;
    setGeminiClientFactoryForTests(null);
  }
});

test('parseVoiceCommandWithGemini skips 429 rate-limited primary model immediately and preserves 429 quota error if fallback hits location restriction', async () => {
  const snap = getDemoWorkspaceSnapshot();
  const seenModels: string[] = [];

  const rateLimitErr = Object.assign(
    new Error(
      JSON.stringify({
        error: {
          code: 429,
          message: 'Quota exceeded for quota metric "Generate Content API requests per day" (limit: 20).',
          status: 'RESOURCE_EXHAUSTED',
        },
      })
    ),
    { status: 429 }
  );
  const locationErr = Object.assign(
    new Error(
      JSON.stringify({
        error: {
          code: 400,
          message: 'User location is not supported for the API use.',
          status: 'FAILED_PRECONDITION',
        },
      })
    ),
    { status: 400 }
  );

  try {
    // 1. Primary hits 429 -> skips duplicate retry on primary and succeeds immediately on fallback
    setGeminiClientFactoryForTests(() => ({
      models: {
        generateContent: async (params: { model: string }) => {
          seenModels.push(params.model);
          if (params.model === 'gemini-4-hydrogen') {
            throw rateLimitErr;
          }
          return {
            text: JSON.stringify({
              intent: 'RECORD_SALE',
              itemName: 'Sugar',
              quantity: 2,
              unit: 'kg',
              amount: 92,
              paymentMode: 'Cash',
              detectedLanguage: 'en',
              replyText: 'Preview ready: 2 kg Sugar sale of ₹92 in Cash.',
            }),
          };
        },
      },
    } as unknown as GoogleGenAI));

    const recovered = await parseVoiceCommandWithGemini('Sold 2 kg sugar for 92 cash', 'en', snap);
    assert.deepEqual(seenModels, ['gemini-4-hydrogen', 'gemini-3.1-flash-lite']);
    assert.equal(recovered.intent, 'RECORD_SALE');
    assert.equal(recovered.amount, 92);

    // 2. Primary hits 429 and fallback hits location error -> skips primary retry AND preserves 429 GEMINI_RATE_LIMITED
    seenModels.length = 0;
    setGeminiClientFactoryForTests(() => ({
      models: {
        generateContent: async (params: { model: string }) => {
          seenModels.push(params.model);
          if (params.model === 'gemini-4-hydrogen') {
            throw rateLimitErr;
          }
          throw locationErr;
        },
      },
    } as unknown as GoogleGenAI));

    await assert.rejects(
      () => parseVoiceCommandWithGemini('Sold 2 kg sugar for 92 cash', 'en', snap),
      (err: unknown) => {
        assert.ok(err instanceof GeminiApiError);
        assert.equal(err.statusCode, 429);
        assert.equal(err.code, 'GEMINI_RATE_LIMITED');
        return true;
      }
    );
    assert.deepEqual(seenModels, ['gemini-4-hydrogen', 'gemini-3.1-flash-lite']);
  } finally {
    setGeminiClientFactoryForTests(null);
  }
});

test('parseVoiceCommandWithGemini handles 503 UNAVAILABLE without duplicate primary retry, recovers via fallback, and returns clear user-friendly message when both fail', async () => {
  const snap = getDemoWorkspaceSnapshot();
  const seenModels: string[] = [];

  const unavailableErr = Object.assign(
    new Error(
      JSON.stringify({
        error: {
          code: 503,
          message: 'This model is currently experiencing high demand. Spikes in demand are usually temporary. Please try again later.',
          status: 'UNAVAILABLE',
        },
      })
    ),
    { status: 503 }
  );

  const mapped503 = formatGeminiError(unavailableErr);
  assert.equal(mapped503.status, 503);
  assert.equal(mapped503.code, 'GEMINI_UNAVAILABLE');
  assert.equal(mapped503.modelUnavailable, true);
  assert.ok(mapped503.message.includes('high demand'));
  assert.ok(mapped503.message.includes('Manual entry remains available'));
  assert.equal(mapped503.message.includes('This model is currently'), false);

  try {
    // 1. Primary returns 503 -> skips duplicate primary retry and recovers immediately via fallback
    setGeminiClientFactoryForTests(() => ({
      models: {
        generateContent: async (params: { model: string }) => {
          seenModels.push(params.model);
          if (params.model === 'gemini-4-hydrogen') {
            throw unavailableErr;
          }
          return {
            text: JSON.stringify({
              intent: 'RECORD_SALE',
              itemName: 'Toor Dal',
              quantity: 1,
              unit: 'kg',
              amount: 145,
              paymentMode: 'UPI',
              detectedLanguage: 'en',
              replyText: 'Preview ready: 1 kg Toor Dal sale of ₹145 via UPI.',
            }),
          };
        },
      },
    } as unknown as GoogleGenAI));

    const recovered = await parseVoiceCommandWithGemini('Sold 1 kg Toor Dal for 145 UPI', 'en', snap);
    assert.deepEqual(seenModels, ['gemini-4-hydrogen', 'gemini-3.1-flash-lite']);
    assert.equal(recovered.intent, 'RECORD_SALE');
    assert.equal(recovered.amount, 145);

    // 2. Both primary and fallback return 503 -> tries each model once (no repeated loop) and surfaces friendly 503 message
    seenModels.length = 0;
    setGeminiClientFactoryForTests(() => ({
      models: {
        generateContent: async (params: { model: string }) => {
          seenModels.push(params.model);
          throw unavailableErr;
        },
      },
    } as unknown as GoogleGenAI));

    await assert.rejects(
      () => parseVoiceCommandWithGemini('Sold 1 kg Toor Dal for 145 UPI', 'en', snap),
      (err: unknown) => {
        assert.ok(err instanceof GeminiApiError);
        assert.equal(err.statusCode, 503);
        assert.equal(err.code, 'GEMINI_UNAVAILABLE');
        assert.ok(err.message.includes('temporarily unavailable due to high demand'));
        assert.ok(err.message.includes('Manual entry remains available'));
        return true;
      }
    );
    assert.deepEqual(seenModels, ['gemini-4-hydrogen', 'gemini-3.1-flash-lite']);
  } finally {
    setGeminiClientFactoryForTests(null);
  }
});
