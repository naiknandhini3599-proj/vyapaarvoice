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
