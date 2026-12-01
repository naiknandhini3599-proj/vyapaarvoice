import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import QRCode from 'qrcode';
import { PNG } from 'pngjs';
import jsQR from 'jsqr';
import type { User } from '@supabase/supabase-js';
import { createApp } from '../server/app.ts';
import { createMongoRepository } from '../server/db/mongoRepository.ts';
import { ensureMongoCollectionsAndIndexes, MONGO_COLLECTIONS } from '../server/db/mongodb.ts';
import {
  demoCreatePublicStorefrontOrder,
  demoUpdateOrderStatus,
  demoUpsertBusinessCard,
  getDemoWorkspaceSnapshot,
} from '../server/demoStore.ts';
import {
  allocatePgInvoiceNumber,
  dbCreateSaleWithDeps,
  dbRecordCreditWithDeps,
  dbRecordPaymentWithDeps,
  dbUpdateOrderStatusWithDeps,
  extractPgCheckConstraintName,
  ForbiddenBusinessError,
  isPgMissingFunctionError,
  isPgStatusCheckViolation,
  mapPgCheckConstraintError,
} from '../server/db.ts';
import type { BusinessProfile, BusinessWorkspaceSnapshot } from '../shared/types.ts';
import { InMemoryMongoHarness } from './helpers/inMemoryMongo.ts';
import { resolvePublicStorefrontOrigin } from '../server/supabase.ts';
import { canTransitionOrderStatus, getNextAllowedStatuses } from '../shared/orders.ts';
import { ApiRequestError, apiFetchJson, isServerStartingHtml } from '../src/lib/api.ts';
import { createPrintPortalClone, printTargetOnly } from '../src/utils/pdfPrint.ts';

function makeSupabaseUser(id: string, email: string, fullName = 'Shop Owner'): User {
  return {
    id,
    email,
    app_metadata: { provider: 'email' },
    user_metadata: { full_name: fullName },
    aud: 'authenticated',
    created_at: '2026-11-30T00:00:00.000Z',
  } as unknown as User;
}

async function withTestServer(
  app: ReturnType<typeof createApp>,
  fn: (baseUrl: string) => Promise<void>
) {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  try {
    await fn(baseUrl);
  } finally {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }
}

test('GET /api/ready reflects active database readiness without leaking secrets', async () => {
  const harness = new InMemoryMongoHarness();
  await ensureMongoCollectionsAndIndexes(harness.getDb());
  const mongoRepo = createMongoRepository({
    getDb: async () => harness.getDb(),
    withTransaction: (fn) => harness.withTransaction(fn),
  });

  const prevSecret = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const prevMongoUri = process.env.MONGODB_URI;
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'super-secret-service-role-key-value';
  process.env.MONGODB_URI = 'mongodb+srv://secretuser:secretpass@cluster.example.com/db';

  try {
    // 1. Unconfigured / DB not ready -> 503 JSON
    const notReadyApp = createApp({
      db: mongoRepo,
      isDbConfigured: () => false,
      getDiagnostics: async () => ({
        supabaseConfigured: false,
        supabaseAuthReady: false,
        supabaseSchemaReady: false,
        geminiConfigured: false,
        googleAuthEnabled: false,
        storageBucketReady: false,
        activeDatabaseBackend: 'postgres',
        databaseReady: false,
        missingTables: ['profiles', 'storefront_orders'],
        schemaError: 'Schema incomplete',
      }),
    });

    await withTestServer(notReadyApp, async (baseUrl) => {
      const res = await fetch(`${baseUrl}/api/ready`);
      assert.equal(res.status, 503);
      assert.match(res.headers.get('content-type') || '', /application\/json/i);
      const rawText = await res.text();
      assert.ok(!rawText.includes('super-secret-service-role-key-value'));
      assert.ok(!rawText.includes('secretpass'));
      const json = JSON.parse(rawText) as {
        ready: boolean;
        status: string;
        databaseConfigured: boolean;
        databaseReady: boolean;
        missingTablesCount: number;
      };
      assert.equal(json.ready, false);
      assert.equal(json.status, 'not_ready');
      assert.equal(json.databaseConfigured, false);
      assert.equal(json.databaseReady, false);
      assert.equal(json.missingTablesCount, 2);
    });

    // 2. Configured & ready -> 200 JSON
    const readyApp = createApp({
      db: mongoRepo,
      isDbConfigured: () => true,
      getDiagnostics: async () => ({
        supabaseConfigured: true,
        supabaseAuthReady: true,
        supabaseSchemaReady: true,
        geminiConfigured: true,
        googleAuthEnabled: false,
        storageBucketReady: true,
        activeDatabaseBackend: 'mongodb',
        databaseReady: true,
        mongoConfigured: true,
        mongoConnected: true,
        missingTables: [],
        schemaError: null,
      }),
    });

    await withTestServer(readyApp, async (baseUrl) => {
      const [healthRes, readyRes] = await Promise.all([
        fetch(`${baseUrl}/api/health`),
        fetch(`${baseUrl}/api/ready`),
      ]);
      assert.equal(healthRes.status, 200);
      assert.equal(readyRes.status, 200);
      assert.match(readyRes.headers.get('content-type') || '', /application\/json/i);
      const rawText = await readyRes.text();
      assert.ok(!rawText.includes('super-secret-service-role-key-value'));
      assert.ok(!rawText.includes('secretpass'));
      const json = JSON.parse(rawText) as { ready: boolean; status: string; databaseBackend: string };
      assert.equal(json.ready, true);
      assert.equal(json.status, 'ready');
      assert.equal(json.databaseBackend, 'mongodb');
    });
  } finally {
    if (prevSecret === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    else process.env.SUPABASE_SERVICE_ROLE_KEY = prevSecret;
    if (prevMongoUri === undefined) delete process.env.MONGODB_URI;
    else process.env.MONGODB_URI = prevMongoUri;
  }
});

test('apiFetchJson detects Starting Server HTML, retries transient GET boot pages, and surfaces descriptive errors', async () => {
  const originalFetch = globalThis.fetch;
  try {
    assert.equal(isServerStartingHtml('<!doctype html><html><title>Starting Server...</title></html>'), true);
    assert.equal(isServerStartingHtml('{"orders":[]}'), false);

    // 1. Transient "Starting Server..." HTML followed by JSON recovers on GET
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      if (calls < 3) {
        return new Response('<!doctype html><html><head><title>Starting Server...</title></head><body>Starting Server...</body></html>', {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        });
      }
      return new Response(JSON.stringify({ orders: [{ id: 'ord-1' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    const recovered = await apiFetchJson<{ orders: Array<{ id: string }> }>('/api/orders');
    assert.equal(calls, 3);
    assert.equal(recovered.orders[0]?.id, 'ord-1');

    // 2. Persistent "Starting Server..." HTML fails after 3 attempts with code SERVER_STARTING
    let persistentCalls = 0;
    globalThis.fetch = (async () => {
      persistentCalls += 1;
      return new Response('<html><title>Starting Server...</title></html>', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      });
    }) as typeof fetch;

    await assert.rejects(
      () => apiFetchJson('/api/orders'),
      (err: unknown) =>
        err instanceof ApiRequestError &&
        err.code === 'SERVER_STARTING' &&
        /starting up/i.test(err.message)
    );
    assert.equal(persistentCalls, 3);

    // 3. Non-idempotent PATCH never retries blindly on non-JSON
    let patchCalls = 0;
    globalThis.fetch = (async () => {
      patchCalls += 1;
      return new Response('<html><body>Bad Gateway</body></html>', {
        status: 502,
        headers: { 'content-type': 'text/html' },
      });
    }) as typeof fetch;

    await assert.rejects(
      () => apiFetchJson('/api/orders/123/status', { method: 'PATCH', body: JSON.stringify({ status: 'delivered' }) }),
      (err: unknown) => err instanceof ApiRequestError && err.code === 'HTML_INSTEAD_OF_JSON'
    );
    assert.equal(patchCalls, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Public Storefront URL guard blocks preview/localhost hosts and real QR pixels decode exact HTTPS store link', async () => {
  const prevPublic = process.env.PUBLIC_APP_URL;
  const prevApp = process.env.APP_URL;
  const prevVitePublic = process.env.VITE_PUBLIC_APP_URL;

  try {
    // Reject localhost and AI Studio ais-dev preview URLs
    process.env.PUBLIC_APP_URL = 'http://localhost:3000';
    delete process.env.APP_URL;
    delete process.env.VITE_PUBLIC_APP_URL;
    assert.equal(resolvePublicStorefrontOrigin().isPublicHost, false);

    process.env.PUBLIC_APP_URL = 'https://ais-dev-demo123.us-west1.run.app';
    assert.equal(resolvePublicStorefrontOrigin().isPublicHost, false);

    // Accept verified production HTTPS origin
    process.env.PUBLIC_APP_URL = 'https://shop.vyapaarvoice.com/';
    const resolved = resolvePublicStorefrontOrigin();
    assert.equal(resolved.isPublicHost, true);
    assert.equal(resolved.url, 'https://shop.vyapaarvoice.com');

    const slug = 'asha-kirana-pune';
    const expectedStoreUrl = `${resolved.url}/store/${encodeURIComponent(slug)}`;
    const qrPngBuffer = await QRCode.toBuffer(expectedStoreUrl, {
      width: 320,
      margin: 2,
      errorCorrectionLevel: 'M',
    });
    const decodedPng = PNG.sync.read(qrPngBuffer);
    const decodedQr = jsQR(
      new Uint8ClampedArray(decodedPng.data.buffer, decodedPng.data.byteOffset, decodedPng.data.byteLength),
      decodedPng.width,
      decodedPng.height
    );
    assert.ok(decodedQr, 'QR PNG must decode cleanly with jsQR');
    assert.equal(decodedQr.data, expectedStoreUrl);
  } finally {
    if (prevPublic === undefined) delete process.env.PUBLIC_APP_URL;
    else process.env.PUBLIC_APP_URL = prevPublic;
    if (prevApp === undefined) delete process.env.APP_URL;
    else process.env.APP_URL = prevApp;
    if (prevVitePublic === undefined) delete process.env.VITE_PUBLIC_APP_URL;
    else process.env.VITE_PUBLIC_APP_URL = prevVitePublic;
  }
});

test('Order state machine enforces pickup vs delivery transitions cleanly', () => {
  // Delivery cannot complete via 'completed' or jump pending -> delivered
  assert.equal(canTransitionOrderStatus('pending', 'delivered', 'delivery'), false);
  assert.equal(canTransitionOrderStatus('accepted', 'delivered', 'delivery'), false);
  assert.equal(canTransitionOrderStatus('preparing', 'delivered', 'delivery'), false);
  assert.equal(canTransitionOrderStatus('out_for_delivery', 'completed', 'delivery'), false);
  assert.equal(canTransitionOrderStatus('ready', 'out_for_delivery', 'delivery'), true);
  assert.equal(canTransitionOrderStatus('out_for_delivery', 'delivered', 'delivery'), true);
  assert.equal(canTransitionOrderStatus('delivered', 'delivered', 'delivery'), false);
  assert.equal(canTransitionOrderStatus('delivered', 'cancelled', 'delivery'), false);
  assert.deepEqual(getNextAllowedStatuses('delivered', 'delivery'), []);

  // Pickup cannot use delivery statuses
  assert.equal(canTransitionOrderStatus('ready', 'out_for_delivery', 'pickup'), false);
  assert.equal(canTransitionOrderStatus('ready', 'delivered', 'pickup'), false);
  assert.equal(canTransitionOrderStatus('ready', 'completed', 'pickup'), true);
  assert.equal(canTransitionOrderStatus('completed', 'completed', 'pickup'), false);
  assert.deepEqual(getNextAllowedStatuses('completed', 'pickup'), []);
});

test('End-to-end API JSON contract, Draft/Paused/Live storefront, full delivery & pickup lifecycles, stock accounting & tenant security', async () => {
  const harness = new InMemoryMongoHarness();
  await ensureMongoCollectionsAndIndexes(harness.getDb());
  const mongoRepo = createMongoRepository({
    getDb: async () => harness.getDb(),
    withTransaction: (fn) => harness.withTransaction(fn),
  });

  const ownerA = makeSupabaseUser(randomUUID(), 'owner-a@kirana.in', 'Asha Patel');
  const ownerB = makeSupabaseUser(randomUUID(), 'owner-b@kirana.in', 'Vikram Verma');

  const app = createApp({
    db: mongoRepo,
    isDbConfigured: () => true,
    resolveAuth: async (req) => {
      const token = (req.headers.authorization || '').replace('Bearer ', '').trim();
      if (token === 'tok-a') return { user: ownerA, provider: 'supabase' };
      if (token === 'tok-b') return { user: ownerB, provider: 'supabase' };
      return null;
    },
  });

  // Mount dummy SPA fallback AFTER /api middleware to verify unknown /api/* still returns JSON 404
  app.use((_req, res) => {
    res.status(200).type('text/html').send('<!doctype html><html><body>SPA Shell</body></html>');
  });

  await withTestServer(app, async (baseUrl) => {
    // 1. Setup Business A and Business B
    const setupA = await fetch(`${baseUrl}/api/business/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-a' },
      body: JSON.stringify({
        ownerName: 'Asha Patel',
        mobileNumber: '9820011223',
        businessName: 'Asha Supermart',
        businessType: 'Kirana & General Store',
        businessLocation: 'Pune',
        preferredLanguage: 'en',
      }),
    });
    assert.equal(setupA.status, 201);
    const bizA = ((await setupA.json()) as { snapshot: { business: { id: string } } }).snapshot.business.id;

    const setupB = await fetch(`${baseUrl}/api/business/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-b' },
      body: JSON.stringify({
        ownerName: 'Vikram Verma',
        mobileNumber: '9820099887',
        businessName: 'Vikram Mart',
        businessType: 'Grocery',
        businessLocation: 'Nashik',
        preferredLanguage: 'en',
      }),
    });
    assert.equal(setupB.status, 201);
    const bizB = ((await setupB.json()) as { snapshot: { business: { id: string } } }).snapshot.business.id;

    // 2. Unknown /api/* returns JSON 404 (not SPA HTML), unauth /api/orders returns 401 JSON
    const unknownApiRes = await fetch(`${baseUrl}/api/nonexistent-endpoint`);
    assert.equal(unknownApiRes.status, 404);
    assert.match(unknownApiRes.headers.get('content-type') || '', /application\/json/i);
    const unknownApiJson = (await unknownApiRes.json()) as { code: string };
    assert.equal(unknownApiJson.code, 'API_NOT_FOUND');

    const unauthOrdersRes = await fetch(`${baseUrl}/api/orders`);
    assert.equal(unauthOrdersRes.status, 401);
    assert.match(unauthOrdersRes.headers.get('content-type') || '', /application\/json/i);

    // 3. Add product with initial stock 10
    const prodRes = await fetch(`${baseUrl}/api/products`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-a', 'X-Business-Id': bizA },
      body: JSON.stringify({
        name: 'Toor Dal 1kg',
        category: 'Grains & Staples',
        sellingPrice: 150,
        purchasePrice: 120,
        availableStock: 10,
        unit: 'kg',
      }),
    });
    assert.equal(prodRes.status, 201);
    const prodJson = (await prodRes.json()) as { snapshot: { products: Array<{ id: string; availableStock: number }> } };
    const productId = prodJson.snapshot.products[0].id;

    // 4. Draft storefront returns 503; Published returns 200; Paused returns 503; re-Published returns 200
    const slug = 'asha-supermart-live';
    const draftCardRes = await fetch(`${baseUrl}/api/business-card`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-a', 'X-Business-Id': bizA },
      body: JSON.stringify({
        publicSlug: slug,
        storeTitle: 'Asha Supermart',
        isPublished: false,
        allowPickup: true,
        allowDelivery: true,
        deliveryFee: 25,
      }),
    });
    assert.equal(draftCardRes.status, 200);

    const draftFetch = await fetch(`${baseUrl}/api/public/store/${slug}`);
    assert.equal(draftFetch.status, 503);

    const publishRes = await fetch(`${baseUrl}/api/business-card`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-a', 'X-Business-Id': bizA },
      body: JSON.stringify({
        publicSlug: slug,
        storeTitle: 'Asha Supermart',
        isPublished: true,
        allowPickup: true,
        allowDelivery: true,
        deliveryFee: 25,
      }),
    });
    assert.equal(publishRes.status, 200);

    const liveFetch = await fetch(`${baseUrl}/api/public/store/${slug}`);
    assert.equal(liveFetch.status, 200);

    // Pause briefly and verify 503, then re-publish
    await fetch(`${baseUrl}/api/business-card`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-a', 'X-Business-Id': bizA },
      body: JSON.stringify({
        publicSlug: slug,
        storeTitle: 'Asha Supermart',
        isPublished: false,
        allowPickup: true,
        allowDelivery: true,
        deliveryFee: 25,
      }),
    });
    assert.equal((await fetch(`${baseUrl}/api/public/store/${slug}`)).status, 503);

    await fetch(`${baseUrl}/api/business-card`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-a', 'X-Business-Id': bizA },
      body: JSON.stringify({
        publicSlug: slug,
        storeTitle: 'Asha Supermart',
        isPublished: true,
        allowPickup: true,
        allowDelivery: true,
        deliveryFee: 25,
      }),
    });
    assert.equal((await fetch(`${baseUrl}/api/public/store/${slug}`)).status, 200);

    // 5. Place Delivery Order (qty 2 * 150 + 25 delivery = 325, remaining stock = 8)
    const deliveryOrderRes = await fetch(`${baseUrl}/api/public/store/${slug}/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        customerName: 'Ramesh Rao',
        customerPhone: '9811122233',
        customerAddress: 'Flat 402, MG Road, Pune',
        fulfillmentType: 'delivery',
        paymentMethod: 'cash_on_delivery',
        items: [{ productId, quantity: 2 }],
      }),
    });
    assert.equal(deliveryOrderRes.status, 201);
    const deliveryOrder = ((await deliveryOrderRes.json()) as {
      order: { id: string; orderCode: string; trackingToken: string; totalAmount: number };
    }).order;
    assert.equal(deliveryOrder.totalAmount, 325);

    // 6. Place Pickup Order (qty 1 * 150 = 150, remaining stock = 7)
    const pickupOrderRes = await fetch(`${baseUrl}/api/public/store/${slug}/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        customerName: 'Sita Kulkarni',
        customerPhone: '9811122244',
        fulfillmentType: 'pickup',
        paymentMethod: 'cash_on_pickup',
        items: [{ productId, quantity: 1 }],
      }),
    });
    assert.equal(pickupOrderRes.status, 201);
    const pickupOrder = ((await pickupOrderRes.json()) as { order: { id: string } }).order;

    // 7. Place third order and cancel it to verify stock restoration (qty 2: 7 -> 5 -> restored to 7)
    const cancelOrderRes = await fetch(`${baseUrl}/api/public/store/${slug}/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        customerName: 'Mohan Joshi',
        customerPhone: '9811122255',
        fulfillmentType: 'pickup',
        paymentMethod: 'cash_on_pickup',
        items: [{ productId, quantity: 2 }],
      }),
    });
    assert.equal(cancelOrderRes.status, 201);
    const cancelOrder = ((await cancelOrderRes.json()) as { order: { id: string } }).order;

    const cancelledRes = await fetch(`${baseUrl}/api/orders/${cancelOrder.id}/status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-a', 'X-Business-Id': bizA },
      body: JSON.stringify({ status: 'rejected', note: 'Duplicate request' }),
    });
    assert.equal(cancelledRes.status, 200);
    const cancelledSnap = ((await cancelledRes.json()) as {
      snapshot: { products: Array<{ id: string; availableStock: number }> };
    }).snapshot;
    assert.equal(cancelledSnap.products.find((p) => p.id === productId)?.availableStock, 7);

    // 8. GET /api/orders pagination, status filtering, and GET /api/orders/:id tenant isolation
    const listPage1 = await fetch(`${baseUrl}/api/orders?status=pending&limit=1&offset=0`, {
      headers: { Authorization: 'Bearer tok-a', 'X-Business-Id': bizA },
    });
    assert.equal(listPage1.status, 200);
    assert.match(listPage1.headers.get('content-type') || '', /application\/json/i);
    const page1Json = (await listPage1.json()) as {
      orders: Array<{ id: string }>;
      total: number;
      limit: number;
      offset: number;
      hasMore: boolean;
    };
    assert.equal(page1Json.total, 2);
    assert.equal(page1Json.orders.length, 1);
    assert.equal(page1Json.hasMore, true);

    const ownOrderRes = await fetch(`${baseUrl}/api/orders/${deliveryOrder.id}`, {
      headers: { Authorization: 'Bearer tok-a', 'X-Business-Id': bizA },
    });
    assert.equal(ownOrderRes.status, 200);

    // Tenant B cannot read or mutate Tenant A's order
    const crossRead = await fetch(`${baseUrl}/api/orders/${deliveryOrder.id}`, {
      headers: { Authorization: 'Bearer tok-b', 'X-Business-Id': bizB },
    });
    assert.equal(crossRead.status, 404);

    const crossMutate = await fetch(`${baseUrl}/api/orders/${deliveryOrder.id}/status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-b', 'X-Business-Id': bizB },
      body: JSON.stringify({ status: 'accepted' }),
    });
    assert.equal(crossMutate.status, 404);

    // Unauthenticated customer cannot mutate order status
    const unauthMutate = await fetch(`${baseUrl}/api/orders/${deliveryOrder.id}/status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'accepted' }),
    });
    assert.equal(unauthMutate.status, 401);

    // 9. Delivery order invalid jumps blocked, then full lifecycle -> delivered
    const jumpToDelivered = await fetch(`${baseUrl}/api/orders/${deliveryOrder.id}/status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-a', 'X-Business-Id': bizA },
      body: JSON.stringify({ status: 'delivered' }),
    });
    assert.equal(jumpToDelivered.status, 400);

    for (const st of ['accepted', 'preparing', 'ready', 'out_for_delivery'] as const) {
      const res = await fetch(`${baseUrl}/api/orders/${deliveryOrder.id}/status`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-a', 'X-Business-Id': bizA },
        body: JSON.stringify({ status: st }),
      });
      assert.equal(res.status, 200);
    }

    // Delivery order cannot transition out_for_delivery -> completed
    const wrongTerminal = await fetch(`${baseUrl}/api/orders/${deliveryOrder.id}/status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-a', 'X-Business-Id': bizA },
      body: JSON.stringify({ status: 'completed' }),
    });
    assert.equal(wrongTerminal.status, 400);

    const deliveredRes = await fetch(`${baseUrl}/api/orders/${deliveryOrder.id}/status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-a', 'X-Business-Id': bizA },
      body: JSON.stringify({ status: 'delivered', note: 'Handed to customer' }),
    });
    assert.equal(deliveredRes.status, 200);
    const deliveredData = (await deliveredRes.json()) as {
      order: {
        status: string;
        paymentStatus: string;
        deliveredAt?: string | null;
        deliveredBy?: string | null;
        deliveredByName?: string | null;
        saleId?: string | null;
      };
      snapshot: {
        sales: Array<{ id: string; netAmount: number }>;
        payments: Array<{ id: string; amount: number }>;
        products: Array<{ id: string; availableStock: number }>;
      };
    };
    assert.equal(deliveredData.order.status, 'delivered');
    assert.equal(deliveredData.order.paymentStatus, 'paid');
    assert.ok(deliveredData.order.deliveredAt);
    assert.equal(deliveredData.order.deliveredBy, ownerA.id);
    assert.equal(deliveredData.order.deliveredByName, 'Asha Patel');
    assert.ok(deliveredData.order.saleId);
    assert.equal(deliveredData.snapshot.sales.length, 1);
    assert.equal(deliveredData.snapshot.sales[0].netAmount, 325);
    assert.equal(deliveredData.snapshot.payments.length, 1);
    assert.equal(deliveredData.snapshot.payments[0].amount, 325);
    assert.equal(deliveredData.snapshot.products.find((p) => p.id === productId)?.availableStock, 7);

    // Duplicate delivered -> delivered must be idempotent (200, same saleId, zero duplicate sales/payments)
    const duplicateDelivered = await fetch(`${baseUrl}/api/orders/${deliveryOrder.id}/status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-a', 'X-Business-Id': bizA },
      body: JSON.stringify({ status: 'delivered' }),
    });
    assert.equal(duplicateDelivered.status, 200);
    const dupDeliveredJson = (await duplicateDelivered.json()) as {
      order: { status: string; saleId?: string | null };
      snapshot: { sales: Array<{ id: string }>; payments: Array<{ id: string }> };
    };
    assert.equal(dupDeliveredJson.order.status, 'delivered');
    assert.equal(dupDeliveredJson.order.saleId, deliveredData.order.saleId);
    assert.equal(dupDeliveredJson.snapshot.sales.length, 1);
    assert.equal(dupDeliveredJson.snapshot.payments.length, 1);

    // Mutating delivered -> cancelled must still fail cleanly (400)
    const cancelAfterDelivered = await fetch(`${baseUrl}/api/orders/${deliveryOrder.id}/status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-a', 'X-Business-Id': bizA },
      body: JSON.stringify({ status: 'cancelled' }),
    });
    assert.equal(cancelAfterDelivered.status, 400);

    // Public tracker exposes delivered + deliveredAt cleanly without leaking internal deliveredBy user ID
    const trackRes = await fetch(
      `${baseUrl}/api/public/store/${slug}/orders/${deliveryOrder.orderCode}?token=${deliveryOrder.trackingToken}`
    );
    assert.equal(trackRes.status, 200);
    const trackJson = (await trackRes.json()) as {
      order: { status: string; deliveredAt?: string | null; deliveredBy?: unknown };
    };
    assert.equal(trackJson.order.status, 'delivered');
    assert.ok(trackJson.order.deliveredAt);
    assert.equal(trackJson.order.deliveredBy, undefined);

    // 10. Pickup order blocks out_for_delivery / delivered and succeeds on completed
    for (const st of ['accepted', 'preparing', 'ready'] as const) {
      const res = await fetch(`${baseUrl}/api/orders/${pickupOrder.id}/status`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-a', 'X-Business-Id': bizA },
        body: JSON.stringify({ status: st }),
      });
      assert.equal(res.status, 200);
    }

    const pickupOutBad = await fetch(`${baseUrl}/api/orders/${pickupOrder.id}/status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-a', 'X-Business-Id': bizA },
      body: JSON.stringify({ status: 'out_for_delivery' }),
    });
    assert.equal(pickupOutBad.status, 400);

    const pickupDeliveredBad = await fetch(`${baseUrl}/api/orders/${pickupOrder.id}/status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-a', 'X-Business-Id': bizA },
      body: JSON.stringify({ status: 'delivered' }),
    });
    assert.equal(pickupDeliveredBad.status, 400);

    const pickupCompleted = await fetch(`${baseUrl}/api/orders/${pickupOrder.id}/status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-a', 'X-Business-Id': bizA },
      body: JSON.stringify({ status: 'completed', note: 'Picked up at counter' }),
    });
    assert.equal(pickupCompleted.status, 200);
    const pickupDoneData = (await pickupCompleted.json()) as {
      order: { status: string; paymentStatus: string; saleId?: string | null };
      snapshot: {
        sales: Array<{ netAmount: number }>;
        products: Array<{ id: string; availableStock: number }>;
      };
    };
    assert.equal(pickupDoneData.order.status, 'completed');
    assert.equal(pickupDoneData.order.paymentStatus, 'paid');
    assert.ok(pickupDoneData.order.saleId);
    assert.equal(pickupDoneData.snapshot.sales.length, 2);
    // Stock remains 7 (no double deduction on either delivered or completed)
    assert.equal(pickupDoneData.snapshot.products.find((p) => p.id === productId)?.availableStock, 7);

    // Duplicate completed -> completed on pickup order is idempotent (200, same saleId, zero duplicate sales)
    const repeatPickupCompleted = await fetch(`${baseUrl}/api/orders/${pickupOrder.id}/status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-a', 'X-Business-Id': bizA },
      body: JSON.stringify({ status: 'completed' }),
    });
    assert.equal(repeatPickupCompleted.status, 200);
    const repeatPickupJson = (await repeatPickupCompleted.json()) as {
      order: { status: string; saleId?: string | null };
      snapshot: { sales: Array<{ id: string }>; payments: Array<{ id: string }> };
    };
    assert.equal(repeatPickupJson.order.status, 'completed');
    assert.equal(repeatPickupJson.order.saleId, pickupDoneData.order.saleId);
    assert.equal(repeatPickupJson.snapshot.sales.length, 2);
    assert.equal(repeatPickupJson.snapshot.payments.length, 2);
  });
});

test('Migration 006 SQL enforces SECURITY DEFINER auth, idempotency before finalized rejection, narrow status constraint drop & atomic invoice sequence', () => {
  const sql = fs.readFileSync(
    path.resolve(process.cwd(), 'supabase/migrations/006_fix_order_status_and_invoice_sequence.sql'),
    'utf8'
  );

  for (const status of [
    'pending',
    'accepted',
    'confirmed',
    'preparing',
    'ready',
    'out_for_delivery',
    'delivered',
    'completed',
    'rejected',
    'cancelled',
  ]) {
    assert.ok(sql.includes(`'${status}'`), `Migration 006 must allow status '${status}'`);
  }

  // Transaction wrapper & non-destructive rollback docs
  assert.match(sql, /^BEGIN;/m);
  assert.match(sql, /^COMMIT;/m);
  assert.match(sql, /ROLLBACK STRATEGY/i);

  // Narrow constraint replacement via conkey on attname='status', preserving payment_status
  assert.match(sql, /attname = 'status'/i);
  assert.match(sql, /conkey = ARRAY\[v_status_attnum\]/i);
  assert.match(sql, /ADD CONSTRAINT storefront_orders_status_check/i);
  assert.doesNotMatch(sql, /DROP CONSTRAINT[^\n]*payment_status/i);
  assert.doesNotMatch(sql, /DROP CONSTRAINT[^\n]*sales_business_id_invoice_number_key/i);

  // Authorization checks & execution permissions on both SECURITY DEFINER functions
  assert.match(sql, /SET search_path = public, auth/i);
  assert.match(sql, /DROP FUNCTION IF EXISTS public\.allocate_business_invoice_number\(UUID, TEXT, INTEGER\)/i);
  assert.match(sql, /auth\.uid\(\)/i);
  assert.match(sql, /public\.is_business_member\(p_business_id\)/i);
  assert.match(sql, /bm\.role IN \('owner', 'manager', 'staff'\)/i);
  assert.match(sql, /ERRCODE = '42501'/i);
  assert.match(
    sql,
    /REVOKE ALL ON FUNCTION public\.allocate_business_invoice_number\(UUID, TEXT, INTEGER, UUID\) FROM PUBLIC, anon;/i
  );
  assert.match(
    sql,
    /GRANT EXECUTE ON FUNCTION public\.allocate_business_invoice_number\(UUID, TEXT, INTEGER, UUID\) TO authenticated, service_role;/i
  );
  assert.match(
    sql,
    /REVOKE ALL ON FUNCTION public\.update_storefront_order_status_atomic\(UUID, UUID, TEXT, UUID, TEXT, TEXT\) FROM PUBLIC, anon;/i
  );
  assert.match(
    sql,
    /GRANT EXECUTE ON FUNCTION public\.update_storefront_order_status_atomic\(UUID, UUID, TEXT, UUID, TEXT, TEXT\) TO authenticated, service_role;/i
  );

  // Idempotent retry check MUST appear before finalized order rejection inside update_storefront_order_status_atomic
  const fnStart = sql.indexOf('CREATE OR REPLACE FUNCTION public.update_storefront_order_status_atomic');
  assert.ok(fnStart >= 0);
  const fnBody = sql.slice(fnStart);
  const idempIdx = fnBody.indexOf('IF v_order.status = v_next_status THEN');
  const finalizedIdx = fnBody.indexOf("IF v_order.status IN ('delivered', 'completed', 'rejected', 'cancelled') THEN");
  assert.ok(idempIdx > 0 && finalizedIdx > 0, 'Both idempotency check and finalized check must exist');
  assert.ok(idempIdx < finalizedIdx, 'Idempotent retry check must run BEFORE finalized order rejection');

  // Invoice sequence table, hashtextextended advisory lock, zero-amount payment guard, MAX+COUNT seeding, and idempotent insert guards
  assert.match(sql, /CREATE TABLE IF NOT EXISTS public\.business_invoice_counters/i);
  assert.match(sql, /PRIMARY KEY \(business_id, prefix, fiscal_year\)/i);
  assert.match(
    sql,
    /pg_advisory_xact_lock\(\s*hashtextextended\('vv_inv:'\s*\|\|\s*p_business_id::text\s*\|\|\s*':'\s*\|\|\s*v_prefix\s*\|\|\s*':'\s*\|\|\s*v_year::text,\s*0\)\s*\)/i
  );
  assert.doesNotMatch(sql, /::bit\(64\)/i);
  assert.match(sql, /IF COALESCE\(v_order\.total_amount,\s*0\)\s*>\s*0\s+THEN/i);
  assert.match(sql, /'storefront-order:'\s*\|\|\s*v_order\.id::text/i);
  assert.match(sql, /ON CONFLICT \(business_id, idempotency_key\) DO NOTHING/i);
});

test('Concurrent order completions, confirmed status alias, manual sales & orphaned sale reconciliation never trigger duplicate invoice errors', async () => {
  const harness = new InMemoryMongoHarness();
  const db = harness.getDb();
  await ensureMongoCollectionsAndIndexes(db);
  const mongoRepo = createMongoRepository({
    getDb: async () => db,
    withTransaction: (fn) => harness.withTransaction(fn),
  });

  const ownerA = makeSupabaseUser(randomUUID(), 'owner-concurrent-a@kirana.in', 'Asha Patel');
  const ownerB = makeSupabaseUser(randomUUID(), 'owner-concurrent-b@kirana.in', 'Vikram Verma');

  const app = createApp({
    db: mongoRepo,
    isDbConfigured: () => true,
    resolveAuth: async (req) => {
      const token = (req.headers.authorization || '').replace('Bearer ', '').trim();
      if (token === 'tok-a') return { user: ownerA, provider: 'supabase' };
      if (token === 'tok-b') return { user: ownerB, provider: 'supabase' };
      return null;
    },
  });

  await withTestServer(app, async (baseUrl) => {
    const setupA = await fetch(`${baseUrl}/api/business/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-a' },
      body: JSON.stringify({
        ownerName: 'Asha Patel',
        mobileNumber: '9820011223',
        businessName: 'Asha Mart',
        businessType: 'Grocery',
        businessLocation: 'Pune',
        preferredLanguage: 'en',
      }),
    });
    assert.equal(setupA.status, 201);
    const bizA = ((await setupA.json()) as { snapshot: { business: { id: string } } }).snapshot.business.id;

    const setupB = await fetch(`${baseUrl}/api/business/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-b' },
      body: JSON.stringify({
        ownerName: 'Vikram Verma',
        mobileNumber: '9820099887',
        businessName: 'Vikram Mart',
        businessType: 'Grocery',
        businessLocation: 'Nashik',
        preferredLanguage: 'en',
      }),
    });
    assert.equal(setupB.status, 201);
    const bizB = ((await setupB.json()) as { snapshot: { business: { id: string } } }).snapshot.business.id;

    const slugA = 'asha-concurrent-mart';
    const slugB = 'vikram-concurrent-mart';

    await fetch(`${baseUrl}/api/business-card`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-a', 'X-Business-Id': bizA },
      body: JSON.stringify({
        publicSlug: slugA,
        storeTitle: 'Asha Mart',
        isPublished: true,
        allowPickup: true,
        allowDelivery: true,
        deliveryFee: 15,
      }),
    });
    await fetch(`${baseUrl}/api/business-card`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-b', 'X-Business-Id': bizB },
      body: JSON.stringify({
        publicSlug: slugB,
        storeTitle: 'Vikram Mart',
        isPublished: true,
        allowPickup: true,
        allowDelivery: true,
        deliveryFee: 10,
      }),
    });

    const prodARes = await fetch(`${baseUrl}/api/products`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-a', 'X-Business-Id': bizA },
      body: JSON.stringify({ name: 'Sugar 1kg', sellingPrice: 50, purchasePrice: 40, availableStock: 100, unit: 'kg' }),
    });
    const prodA = ((await prodARes.json()) as { snapshot: { products: Array<{ id: string }> } }).snapshot.products[0].id;

    const prodBRes = await fetch(`${baseUrl}/api/products`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-b', 'X-Business-Id': bizB },
      body: JSON.stringify({ name: 'Rice 1kg', sellingPrice: 80, purchasePrice: 65, availableStock: 100, unit: 'kg' }),
    });
    const prodB = ((await prodBRes.json()) as { snapshot: { products: Array<{ id: string }> } }).snapshot.products[0].id;

    // Create 5 delivery orders for Business A and 2 for Business B
    const ordersA: Array<{ id: string; orderCode: string }> = [];
    for (let i = 0; i < 5; i += 1) {
      const r = await fetch(`${baseUrl}/api/public/store/${slugA}/orders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          customerName: `Customer A${i}`,
          customerPhone: `981000000${i}`,
          customerAddress: `Street ${i}, Pune`,
          fulfillmentType: 'delivery',
          paymentMethod: 'cash_on_delivery',
          items: [{ productId: prodA, quantity: 1 }],
        }),
      });
      assert.equal(r.status, 201);
      ordersA.push(((await r.json()) as { order: { id: string; orderCode: string } }).order);
    }

    const ordersB: Array<{ id: string; orderCode: string }> = [];
    for (let i = 0; i < 2; i += 1) {
      const r = await fetch(`${baseUrl}/api/public/store/${slugB}/orders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          customerName: `Customer B${i}`,
          customerPhone: `982000000${i}`,
          customerAddress: `Road ${i}, Nashik`,
          fulfillmentType: 'delivery',
          paymentMethod: 'cash_on_delivery',
          items: [{ productId: prodB, quantity: 1 }],
        }),
      });
      assert.equal(r.status, 201);
      ordersB.push(((await r.json()) as { order: { id: string; orderCode: string } }).order);
    }

    // Advance Business A orders using 'confirmed' alias first -> 'out_for_delivery'
    for (const ord of ordersA) {
      const confirmRes = await fetch(`${baseUrl}/api/orders/${ord.id}/status`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-a', 'X-Business-Id': bizA },
        body: JSON.stringify({ status: 'confirmed' }),
      });
      assert.equal(confirmRes.status, 200);
      const confirmData = (await confirmRes.json()) as { order: { status: string } };
      assert.equal(confirmData.order.status, 'accepted');

      const outRes = await fetch(`${baseUrl}/api/orders/${ord.id}/status`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-a', 'X-Business-Id': bizA },
        body: JSON.stringify({ status: 'out_for_delivery' }),
      });
      assert.equal(outRes.status, 200);
    }

    // Advance Business B orders to out_for_delivery too
    for (const ord of ordersB) {
      const res = await fetch(`${baseUrl}/api/orders/${ord.id}/status`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-b', 'X-Business-Id': bizB },
        body: JSON.stringify({ status: 'out_for_delivery' }),
      });
      assert.equal(res.status, 200);
    }

    // Simulate a legacy pre-existing orphaned sale (sale_id was still null on orderA[0], but sale exists with notes)
    const orphanSaleId = randomUUID();
    const orphanInvoice = `VV-ORD-${ordersA[0].orderCode.replace(/^ORD-/, '')}`;
    await db.collection(MONGO_COLLECTIONS.sales).insertOne({
      id: orphanSaleId,
      businessId: bizA,
      customerId: null,
      invoiceNumber: orphanInvoice,
      saleDate: '2026-11-30',
      grossAmount: 65,
      discountAmount: 0,
      taxAmount: 0,
      netAmount: 65,
      paidAmount: 65,
      paymentMode: 'Cash',
      status: 'completed',
      source: 'manual',
      notes: `Online Storefront Order ${ordersA[0].orderCode}`,
      idempotencyKey: null,
      createdBy: ownerA.id,
      createdAt: '2026-11-30T10:00:00.000Z',
      updatedAt: '2026-11-30T10:00:00.000Z',
    });

    // Concurrently deliver all 5 orders for A, both orders for B, plus 2 concurrent manual sales for A
    const concurrentResponses = await Promise.all([
      ...ordersA.map((ord) =>
        fetch(`${baseUrl}/api/orders/${ord.id}/status`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-a', 'X-Business-Id': bizA },
          body: JSON.stringify({ status: 'delivered' }),
        })
      ),
      ...ordersB.map((ord) =>
        fetch(`${baseUrl}/api/orders/${ord.id}/status`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-b', 'X-Business-Id': bizB },
          body: JSON.stringify({ status: 'delivered' }),
        })
      ),
      ...[1, 2].map((idx) =>
        fetch(`${baseUrl}/api/sales`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-a', 'X-Business-Id': bizA },
          body: JSON.stringify({
            customerName: `Walk-in ${idx}`,
            paymentMode: 'Cash',
            items: [{ productId: prodA, productName: 'Sugar 1kg', quantity: 1, unitPrice: 50 }],
          }),
        })
      ),
    ]);

    for (const r of concurrentResponses) {
      assert.ok(r.status === 200 || r.status === 201, `Expected 200/201 on concurrent completion/sale, got ${r.status}`);
    }

    // Verify Business A has 5 order sales (including reconciled orphanSaleId) + 2 manual sales = 7 unique invoices
    const salesA = await db.collection(MONGO_COLLECTIONS.sales).find({ businessId: bizA }).toArray();
    assert.equal(salesA.length, 7);
    const invoicesA = salesA.map((s) => String(s.invoiceNumber));
    assert.equal(new Set(invoicesA).size, 7, `Duplicate invoices found for Business A: ${invoicesA.join(', ')}`);

    const order0Row = await db.collection(MONGO_COLLECTIONS.storefront_orders).findOne({ id: ordersA[0].id });
    assert.equal(String(order0Row?.saleId), orphanSaleId, 'Existing orphaned sale must be reconciled cleanly');
    assert.equal(String(order0Row?.status), 'delivered');

    // Verify Business B has 2 unique invoices cleanly isolated
    const salesB = await db.collection(MONGO_COLLECTIONS.sales).find({ businessId: bizB }).toArray();
    assert.equal(salesB.length, 2);
    assert.equal(new Set(salesB.map((s) => String(s.invoiceNumber))).size, 2);
  });
});

test('Demo store normalizes confirmed alias and prevents duplicate invoices on order completion', () => {
  const beforeSnap = getDemoWorkspaceSnapshot();
  const slug = beforeSnap.businessCard.publicSlug || 'vyapaar-demo-store';
  demoUpsertBusinessCard({
    publicSlug: slug,
    isPublished: true,
    allowDelivery: true,
    allowPickup: true,
  });

  const prod = getDemoWorkspaceSnapshot().products.find((p) => p.availableStock >= 2);
  assert.ok(prod, 'Demo workspace must have an in-stock product');

  const created = demoCreatePublicStorefrontOrder(slug, {
    customerName: 'Demo Buyer',
    customerPhone: '9898989898',
    customerAddress: 'MG Road',
    fulfillmentType: 'delivery',
    paymentMethod: 'cash_on_delivery',
    items: [{ productId: prod.id, quantity: 1 }],
  });
  assert.ok(created, 'Demo order should be created');

  const confirmedSnap = demoUpdateOrderStatus(created.id, 'confirmed' as unknown as 'accepted');
  assert.ok(confirmedSnap);
  assert.equal(confirmedSnap.orders.find((o) => o.id === created.id)?.status, 'accepted');

  const outSnap = demoUpdateOrderStatus(created.id, 'out_for_delivery');
  assert.equal(outSnap?.orders.find((o) => o.id === created.id)?.status, 'out_for_delivery');

  const deliveredSnap = demoUpdateOrderStatus(created.id, 'delivered');
  assert.ok(deliveredSnap);
  const completedOrder = deliveredSnap.orders.find((o) => o.id === created.id);
  assert.equal(completedOrder?.status, 'delivered');
  assert.ok(completedOrder?.saleId);
  const invoices = deliveredSnap.sales.map((s) => s.invoiceNumber);
  assert.equal(new Set(invoices).size, invoices.length, 'Demo sales must have strictly unique invoice numbers');

  // Repeating identical delivered transition in demo mode is idempotent
  const repeatDemoSnap = demoUpdateOrderStatus(created.id, 'delivered');
  assert.ok(repeatDemoSnap);
  assert.equal(repeatDemoSnap.sales.length, deliveredSnap.sales.length);
  assert.equal(repeatDemoSnap.orders.find((o) => o.id === created.id)?.saleId, completedOrder?.saleId);
});

test('TypeScript PostgreSQL adapter calls authorized atomic RPCs, propagates 42501 auth errors, handles idempotent retries & duplicate online order races', async () => {
  const biz: BusinessProfile = {
    id: 'biz-pg-1',
    name: 'Kirana Express',
    ownerName: 'Asha Patel',
    businessType: 'Grocery',
    location: 'Pune',
    phone: '9820011223',
    currency: 'INR',
    preferredLanguage: 'en',
    gstRegistered: false,
    slug: 'kirana-express',
  };
  const user = makeSupabaseUser('user-pg-1', 'asha@kirana.in', 'Asha Patel');
  const fakeSnapshot = { business: biz, orders: [], sales: [] } as unknown as BusinessWorkspaceSnapshot;

  // 1. allocatePgInvoiceNumber passes p_actor_user_id, p_year & p_prefix and propagates 42501 without falling back
  const rpcCalls: Array<{ fn: string; args: Record<string, unknown> }> = [];
  const authDeniedAdmin = {
    rpc: async (fn: string, args: Record<string, unknown>) => {
      rpcCalls.push({ fn, args });
      return { data: null, error: { code: '42501', message: 'Forbidden: caller is not authorized for this business.' } };
    },
  } as unknown as Parameters<typeof allocatePgInvoiceNumber>[0];

  await assert.rejects(
    () => allocatePgInvoiceNumber(authDeniedAdmin, biz.id, user.id, 'VV-ORD', 0),
    (err: unknown) => err instanceof ForbiddenBusinessError && /not authorized/i.test(err.message)
  );
  assert.equal(rpcCalls[0].fn, 'allocate_business_invoice_number');
  assert.equal(rpcCalls[0].args.p_business_id, biz.id);
  assert.equal(rpcCalls[0].args.p_prefix, 'VV-ORD');
  assert.equal(rpcCalls[0].args.p_actor_user_id, user.id);
  assert.equal(typeof rpcCalls[0].args.p_year, 'number');

  // 2. dbUpdateOrderStatusWithDeps invokes update_storefront_order_status_atomic, handles idempotent noOp & notFound & 42501
  const statusCalls: Array<{ fn: string; args: Record<string, unknown> }> = [];
  const atomicSuccessAdmin = {
    rpc: async (fn: string, args: Record<string, unknown>) => {
      statusCalls.push({ fn, args });
      if (args.p_order_id === 'missing-order') {
        return { data: { notFound: true }, error: null };
      }
      if (args.p_next_status === 'delivered') {
        return {
          data: {
            notFound: false,
            noOp: true,
            idempotent: true,
            orderId: args.p_order_id,
            saleId: 'sale-existing-1',
            status: 'delivered',
          },
          error: null,
        };
      }
      return {
        data: { notFound: false, noOp: false, idempotent: false, orderId: args.p_order_id, saleId: null, status: args.p_next_status },
        error: null,
      };
    },
  } as unknown as Parameters<typeof dbUpdateOrderStatusWithDeps>[0]['admin'];

  // 'confirmed' normalizes to 'accepted'
  const confirmedSnap = await dbUpdateOrderStatusWithDeps({
    admin: atomicSuccessAdmin,
    user,
    biz,
    orderId: 'ord-1',
    requestedStatus: 'confirmed' as unknown as 'accepted',
    note: 'Confirmed by owner',
    fetchSnapshot: async () => fakeSnapshot,
  });
  assert.equal(confirmedSnap, fakeSnapshot);
  assert.equal(statusCalls[0].fn, 'update_storefront_order_status_atomic');
  assert.equal(statusCalls[0].args.p_next_status, 'accepted');
  assert.equal(statusCalls[0].args.p_actor_user_id, user.id);
  assert.equal(statusCalls[0].args.p_business_id, biz.id);

  // Repeated 'delivered' returning { noOp: true, idempotent: true } succeeds cleanly
  const idempotentSnap = await dbUpdateOrderStatusWithDeps({
    admin: atomicSuccessAdmin,
    user,
    biz,
    orderId: 'ord-1',
    requestedStatus: 'delivered',
    fetchSnapshot: async () => fakeSnapshot,
  });
  assert.equal(idempotentSnap, fakeSnapshot);

  // Missing order returning { notFound: true } maps to null
  const missingSnap = await dbUpdateOrderStatusWithDeps({
    admin: atomicSuccessAdmin,
    user,
    biz,
    orderId: 'missing-order',
    requestedStatus: 'accepted',
    fetchSnapshot: async () => fakeSnapshot,
  });
  assert.equal(missingSnap, null);

  // Forbidden error (42501) from RPC propagates as ForbiddenBusinessError (HTTP 403)
  await assert.rejects(
    () =>
      dbUpdateOrderStatusWithDeps({
        admin: authDeniedAdmin as unknown as Parameters<typeof dbUpdateOrderStatusWithDeps>[0]['admin'],
        user,
        biz,
        orderId: 'ord-1',
        requestedStatus: 'delivered',
        fetchSnapshot: async () => fakeSnapshot,
      }),
    (err: unknown) => err instanceof ForbiddenBusinessError
  );

  // 2b. Pre-migration 42883 fallback reconciles repeated 'delivered' safely without creating duplicate sales
  let fallbackSaleInsertCalls = 0;
  let fallbackOrderUpdateCalls = 0;
  const fallbackIdemAdmin = {
    rpc: async () => ({ data: null, error: { code: '42883', message: 'function update_storefront_order_status_atomic does not exist' } }),
    from: (table: string) => ({
      select: () => ({
        eq: () => ({
          eq: () => ({
            maybeSingle: async () =>
              table === 'storefront_orders'
                ? {
                    data: {
                      id: 'ord-done',
                      business_id: biz.id,
                      order_code: 'ORD-555111',
                      status: 'delivered',
                      sale_id: null,
                      fulfillment_type: 'delivery',
                    },
                    error: null,
                  }
                : { data: null, error: null },
          }),
          or: () => ({
            limit: () => ({
              maybeSingle: async () => ({ data: { id: 'sale-orphan-555' }, error: null }),
            }),
          }),
        }),
      }),
      insert: async () => {
        if (table === 'sales') fallbackSaleInsertCalls += 1;
        return { data: null, error: null };
      },
      update: () => ({
        eq: () => ({
          eq: async () => {
            if (table === 'storefront_orders') fallbackOrderUpdateCalls += 1;
            return { error: null };
          },
        }),
      }),
    }),
  } as unknown as Parameters<typeof dbUpdateOrderStatusWithDeps>[0]['admin'];

  const fallbackIdemSnap = await dbUpdateOrderStatusWithDeps({
    admin: fallbackIdemAdmin,
    user,
    biz,
    orderId: 'ord-done',
    requestedStatus: 'delivered',
    fetchSnapshot: async () => fakeSnapshot,
  });
  assert.equal(fallbackIdemSnap, fakeSnapshot);
  assert.equal(fallbackSaleInsertCalls, 0, 'Repeated delivered fallback must never insert another sale');
  assert.equal(fallbackOrderUpdateCalls, 1, 'Orphaned sale_id must be linked cleanly');

  // 3. Concurrent duplicate online-order completion requests in HTTP API create only ONE sale & payment
  const harness = new InMemoryMongoHarness();
  const db = harness.getDb();
  await ensureMongoCollectionsAndIndexes(db);
  const mongoRepo = createMongoRepository({
    getDb: async () => db,
    withTransaction: (fn) => harness.withTransaction(fn),
  });
  const owner = makeSupabaseUser(randomUUID(), 'dup-order@kirana.in', 'Asha Patel');
  const app = createApp({
    db: mongoRepo,
    isDbConfigured: () => true,
    resolveAuth: async (req) => {
      const token = (req.headers.authorization || '').replace('Bearer ', '').trim();
      if (token === 'tok-dup') return { user: owner, provider: 'supabase' };
      return null;
    },
  });

  await withTestServer(app, async (baseUrl) => {
    const setupRes = await fetch(`${baseUrl}/api/business/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-dup' },
      body: JSON.stringify({
        ownerName: 'Asha Patel',
        mobileNumber: '9820011223',
        businessName: 'Dup Guard Kirana',
        businessType: 'Grocery',
        businessLocation: 'Pune',
        preferredLanguage: 'en',
      }),
    });
    const bizId = ((await setupRes.json()) as { snapshot: { business: { id: string } } }).snapshot.business.id;
    const slug = 'dup-guard-kirana';
    await fetch(`${baseUrl}/api/business-card`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-dup', 'X-Business-Id': bizId },
      body: JSON.stringify({ publicSlug: slug, storeTitle: 'Dup Guard', isPublished: true, allowPickup: true, allowDelivery: true }),
    });
    const prodRes = await fetch(`${baseUrl}/api/products`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-dup', 'X-Business-Id': bizId },
      body: JSON.stringify({ name: 'Atta 5kg', sellingPrice: 220, purchasePrice: 180, availableStock: 20, unit: 'bag' }),
    });
    const prodId = ((await prodRes.json()) as { snapshot: { products: Array<{ id: string }> } }).snapshot.products[0].id;

    // Concurrent duplicate checkout with same Idempotency-Key creates only 1 order & deducts stock once
    const idem = `idem-order-${randomUUID()}`;
    const [o1, o2] = await Promise.all([
      fetch(`${baseUrl}/api/public/store/${slug}/orders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': idem },
        body: JSON.stringify({
          customerName: 'Neha Sharma',
          customerPhone: '9812345678',
          customerAddress: 'Lane 4',
          fulfillmentType: 'delivery',
          paymentMethod: 'cash_on_delivery',
          items: [{ productId: prodId, quantity: 2 }],
        }),
      }),
      fetch(`${baseUrl}/api/public/store/${slug}/orders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': idem },
        body: JSON.stringify({
          customerName: 'Neha Sharma',
          customerPhone: '9812345678',
          customerAddress: 'Lane 4',
          fulfillmentType: 'delivery',
          paymentMethod: 'cash_on_delivery',
          items: [{ productId: prodId, quantity: 2 }],
        }),
      }),
    ]);
    assert.equal(o1.status, 201);
    assert.equal(o2.status, 201);
    const j1 = (await o1.json()) as { order: { id: string } };
    const j2 = (await o2.json()) as { order: { id: string } };
    assert.equal(j1.order.id, j2.order.id);

    await fetch(`${baseUrl}/api/orders/${j1.order.id}/status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-dup', 'X-Business-Id': bizId },
      body: JSON.stringify({ status: 'out_for_delivery' }),
    });

    // Concurrent duplicate 'delivered' updates both succeed idempotently with exactly 1 sale & 1 payment
    const [d1, d2] = await Promise.all([
      fetch(`${baseUrl}/api/orders/${j1.order.id}/status`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-dup', 'X-Business-Id': bizId },
        body: JSON.stringify({ status: 'delivered' }),
      }),
      fetch(`${baseUrl}/api/orders/${j1.order.id}/status`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-dup', 'X-Business-Id': bizId },
        body: JSON.stringify({ status: 'delivered' }),
      }),
    ]);
    assert.equal(d1.status, 200);
    assert.equal(d2.status, 200);
    const sales = await db.collection(MONGO_COLLECTIONS.sales).find({ businessId: bizId }).toArray();
    const payments = await db.collection(MONGO_COLLECTIONS.payments).find({ businessId: bizId }).toArray();
    assert.equal(sales.length, 1);
    assert.equal(payments.length, 1);
  });
});

test('GET /api/setup/schema-sql includes migrations 001 through 007 in exact chronological order', async () => {
  const app = createApp({ mountApi404: true });
  await withTestServer(app, async (baseUrl) => {
    const res = await fetch(`${baseUrl}/api/setup/schema-sql`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as { sql: string };
    assert.ok(typeof body.sql === 'string' && body.sql.length > 1000);

    const idx1 = body.sql.indexOf('-- Migration: 001_initial_schema.sql');
    const idx2 = body.sql.indexOf('-- Migration 002:');
    const idx3 = body.sql.indexOf('-- Migration 003:');
    const idx4 = body.sql.indexOf('-- Migration 004:');
    const idx5 = body.sql.indexOf('-- Migration 005:');
    const idx6 = body.sql.indexOf('-- Migration 006:');
    const idx7 = body.sql.indexOf('-- Migration 007:');

    assert.ok(idx1 >= 0, 'Migration 001 must be present');
    assert.ok(idx2 > idx1, 'Migration 002 must follow 001');
    assert.ok(idx3 > idx2, 'Migration 003 must follow 002');
    assert.ok(idx4 > idx3, 'Migration 004 must follow 003');
    assert.ok(idx5 > idx4, 'Migration 005 must follow 004');
    assert.ok(idx6 > idx5, 'Migration 006 must follow 005');
    assert.ok(idx7 > idx6, 'Migration 007 must follow 006');
    assert.match(body.sql, /CREATE OR REPLACE FUNCTION public\.update_storefront_order_status_atomic/i);
    assert.match(body.sql, /CREATE OR REPLACE FUNCTION public\.allocate_business_invoice_number/i);
    assert.match(body.sql, /CREATE OR REPLACE FUNCTION public\.create_sale_atomic/i);
  });
});

test('dbRecordCreditWithDeps forwards idempotencyKey to dbCreateSaleWithDeps and credit_transactions inserts', async () => {
  const biz: BusinessProfile = {
    id: 'biz-cred-1',
    name: 'Kirana Credit Mart',
    ownerName: 'Asha Patel',
    businessType: 'Grocery',
    location: 'Pune',
    phone: '9820011223',
    currency: 'INR',
    preferredLanguage: 'en',
    gstRegistered: false,
    slug: 'kirana-credit-mart',
  };
  const user = makeSupabaseUser('user-cred-1', 'asha@kirana.in', 'Asha Patel');
  const fakeSnapshot = { business: biz, orders: [], sales: [] } as unknown as BusinessWorkspaceSnapshot;

  // 1. Voice Udhaar with createSale=true forwards idempotencyKey to create_sale_atomic RPC
  const rpcArgsList: Array<{ fn: string; args: Record<string, unknown> }> = [];
  const saleRpcAdmin = {
    from: (table: string) => ({
      select: () => ({
        eq: async () => (table === 'products' ? { data: [], error: null } : { data: [], error: null }),
      }),
    }),
    rpc: async (fn: string, args: Record<string, unknown>) => {
      rpcArgsList.push({ fn, args });
      return { data: { saleId: 'sale-udhaar-1', invoiceNumber: 'VV-2026-0001', idempotent: false }, error: null };
    },
  } as unknown as Parameters<typeof dbRecordCreditWithDeps>[0]['admin'];

  await dbRecordCreditWithDeps({
    admin: saleRpcAdmin,
    user,
    biz,
    input: {
      customerId: 'cust-1',
      customerName: 'Ramesh',
      entryType: 'credit_given',
      amount: 350,
      note: 'Sugar and tea',
      source: 'voice',
      createSale: true,
      idempotencyKey: '  voice-udhaar-idem-001  ',
    },
    fetchSnapshot: async () => fakeSnapshot,
  });

  assert.equal(rpcArgsList.length, 1);
  assert.equal(rpcArgsList[0].fn, 'create_sale_atomic');
  assert.equal(rpcArgsList[0].args.p_idempotency_key, 'voice-udhaar-idem-001');
  assert.equal(rpcArgsList[0].args.p_payment_mode, 'Udhaar');

  // 2. Direct credit_transactions insert forwards idempotency_key and skips customer increment on 23505 duplicate retry
  const insertedPayloads: Array<Record<string, unknown>> = [];
  let customerUpdateCalls = 0;
  let dupAttempt = 0;
  const creditAdmin = {
    from: (table: string) => ({
      select: () => ({
        eq: () => ({
          eq: () => ({
            maybeSingle: async () => ({ data: null, error: null }),
            single: async () => ({ data: { total_credit: 100, total_adjustments: 0 }, error: null }),
          }),
        }),
      }),
      insert: (payload: Record<string, unknown>) => {
        if (table === 'credit_transactions') {
          insertedPayloads.push(payload);
        }
        return {
          select: () => ({
            single: async () => {
              dupAttempt += 1;
              if (dupAttempt === 1) {
                return { data: { id: 'ct-1' }, error: null };
              }
              return {
                data: null,
                error: {
                  code: '23505',
                  message: 'duplicate key value violates unique constraint "credit_transactions_business_id_idempotency_key_key"',
                },
              };
            },
          }),
        };
      },
      update: () => ({
        eq: () => ({
          eq: async () => {
            if (table === 'customers') customerUpdateCalls += 1;
            return { error: null };
          },
        }),
      }),
    }),
  } as unknown as Parameters<typeof dbRecordCreditWithDeps>[0]['admin'];

  await dbRecordCreditWithDeps({
    admin: creditAdmin,
    user,
    biz,
    input: {
      customerId: 'cust-1',
      customerName: 'Ramesh',
      entryType: 'credit_given',
      amount: 200,
      source: 'voice',
      createSale: false,
      idempotencyKey: 'voice-credit-idem-99',
    },
    fetchSnapshot: async () => fakeSnapshot,
  });
  assert.equal(insertedPayloads[0]?.idempotency_key, 'voice-credit-idem-99');
  assert.equal(customerUpdateCalls, 1);

  // Concurrent duplicate hitting 23505 returns snapshot cleanly without updating customer credit a second time
  await dbRecordCreditWithDeps({
    admin: creditAdmin,
    user,
    biz,
    input: {
      customerId: 'cust-1',
      customerName: 'Ramesh',
      entryType: 'credit_given',
      amount: 200,
      source: 'voice',
      createSale: false,
      idempotencyKey: 'voice-credit-idem-99',
    },
    fetchSnapshot: async () => fakeSnapshot,
  });
  assert.equal(customerUpdateCalls, 1, 'Duplicate credit_transactions insert must not double-increment customer total_credit');
});

test('Migration 007 defines transactional create_sale_atomic and dbCreateSaleWithDeps rolls back cleanly on fallback partial failure', async () => {
  const migration007Path = path.resolve(process.cwd(), 'supabase/migrations/007_atomic_create_sale.sql');
  const sql7 = fs.readFileSync(migration007Path, 'utf8');
  assert.match(sql7, /^BEGIN;/m);
  assert.match(sql7, /^COMMIT;/m);
  assert.match(sql7, /CREATE OR REPLACE FUNCTION public\.create_sale_atomic/i);
  assert.match(sql7, /SET search_path = public, auth/i);
  assert.match(sql7, /ERRCODE = '42501'/i);
  assert.match(sql7, /public\.allocate_business_invoice_number\(/i);
  assert.match(
    sql7,
    /pg_advisory_xact_lock\(\s*hashtextextended\('vv_sale_idem:'\s*\|\|\s*p_business_id::text\s*\|\|\s*':'\s*\|\|\s*v_clean_idem,\s*0\)\s*\)/i
  );
  assert.doesNotMatch(sql7, /::bit\(64\)/i);
  assert.match(sql7, /ON CONFLICT \(business_id, idempotency_key\) DO NOTHING/i);
  assert.match(sql7, /REVOKE ALL ON FUNCTION public\.create_sale_atomic\(/i);
  assert.match(sql7, /GRANT EXECUTE ON FUNCTION public\.create_sale_atomic\(/i);

  const biz: BusinessProfile = {
    id: 'biz-sale-1',
    name: 'Kirana Atomic Mart',
    ownerName: 'Asha Patel',
    businessType: 'Grocery',
    location: 'Pune',
    phone: '9820011223',
    currency: 'INR',
    preferredLanguage: 'en',
    gstRegistered: false,
    slug: 'kirana-atomic-mart',
  };
  const user = makeSupabaseUser('user-sale-1', 'asha@kirana.in', 'Asha Patel');
  const fakeSnapshot = { business: biz, orders: [], sales: [] } as unknown as BusinessWorkspaceSnapshot;

  // 1. Authorization 42501 from create_sale_atomic propagates as ForbiddenBusinessError without fallback
  const deniedAdmin = {
    from: () => ({
      select: () => ({
        eq: async () => ({ data: [], error: null }),
      }),
    }),
    rpc: async () => ({
      data: null,
      error: { code: '42501', message: 'Forbidden: caller is not authorized for this business.' },
    }),
  } as unknown as Parameters<typeof dbCreateSaleWithDeps>[0]['admin'];

  await assert.rejects(
    () =>
      dbCreateSaleWithDeps({
        admin: deniedAdmin,
        user,
        biz,
        input: {
          paymentMode: 'Cash',
          items: [{ productName: 'Sugar', quantity: 1, unitPrice: 50 }],
        },
        fetchSnapshot: async () => fakeSnapshot,
      }),
    (err: unknown) => err instanceof ForbiddenBusinessError
  );

  // 2. Pre-007 fallback rolls back sales, sale_items, stock_movements, payments, and product stock when customer credit update fails
  const state = {
    sales: [{ id: 'sale-new-1' }] as Array<{ id: string }>,
    saleItemsCount: 0,
    productStock: 10,
    stockMovementsCount: 0,
    paymentsCount: 0,
    creditTxCount: 0,
    customerCredit: 100,
  };
  const deletedTables: string[] = [];

  const rollbackAdmin = {
    rpc: async (fn: string) => {
      if (fn === 'create_sale_atomic') {
        return { data: null, error: { code: '42883', message: 'function create_sale_atomic does not exist' } };
      }
      if (fn === 'allocate_business_invoice_number') {
        return { data: 'VV-2026-0009', error: null };
      }
      return { data: null, error: null };
    },
    from: (table: string) => {
      const makeDeleteChain = () => {
        const node: Record<string, unknown> = {
          eq: () => node,
          then: (resolve: (val: { error: null }) => void) => {
            deletedTables.push(table);
            if (table === 'sales') state.sales = [];
            if (table === 'sale_items') state.saleItemsCount = 0;
            if (table === 'stock_movements') state.stockMovementsCount = 0;
            if (table === 'payments') state.paymentsCount = 0;
            if (table === 'credit_transactions') state.creditTxCount = 0;
            return Promise.resolve({ error: null }).then(resolve);
          },
        };
        return node;
      };

      return {
        select: () => ({
          eq: () => {
            if (table === 'products') {
              return Promise.resolve({
                data: [{ id: 'prod-1', name: 'Rice 1kg', unit: 'kg', purchase_price: 40, available_stock: state.productStock, aliases: [] }],
                error: null,
              });
            }
            return {
              eq: () => ({
                single: async () =>
                  table === 'customers'
                    ? { data: { total_credit: state.customerCredit }, error: null }
                    : { data: null, error: null },
                maybeSingle: async () => ({ data: null, error: null }),
              }),
            };
          },
        }),
        insert: (payload: unknown) => {
          if (table === 'sales') {
            return {
              select: () => ({
                single: async () => ({ data: { id: 'sale-new-1' }, error: null }),
              }),
            };
          }
          if (table === 'sale_items') {
            state.saleItemsCount = Array.isArray(payload) ? payload.length : 1;
            return Promise.resolve({ error: null });
          }
          if (table === 'stock_movements') {
            state.stockMovementsCount += 1;
            return Promise.resolve({ error: null });
          }
          if (table === 'payments') {
            state.paymentsCount += 1;
            return Promise.resolve({ error: null });
          }
          if (table === 'credit_transactions') {
            state.creditTxCount += 1;
            return Promise.resolve({ error: null });
          }
          return Promise.resolve({ error: null });
        },
        update: (patch: Record<string, unknown>) => ({
          eq: () => ({
            eq: async () => {
              if (table === 'products' && typeof patch.available_stock === 'number') {
                state.productStock = patch.available_stock;
                return { error: null };
              }
              if (table === 'customers') {
                return {
                  error: {
                    code: '23514',
                    message: 'new row for relation "customers" violates check constraint "customers_total_credit_check"',
                  },
                };
              }
              return { error: null };
            },
          }),
        }),
        delete: () => makeDeleteChain(),
      };
    },
  } as unknown as Parameters<typeof dbCreateSaleWithDeps>[0]['admin'];

  await assert.rejects(
    () =>
      dbCreateSaleWithDeps({
        admin: rollbackAdmin,
        user,
        biz,
        input: {
          customerId: 'cust-1',
          paymentMode: 'Mixed',
          paidAmount: 20,
          items: [{ productId: 'prod-1', productName: 'Rice 1kg', quantity: 2, unitPrice: 50 }],
        },
        fetchSnapshot: async () => fakeSnapshot,
      }),
    /customers_total_credit_check/i
  );

  assert.equal(state.productStock, 10, 'Product stock must be restored on downstream partial failure');
  assert.equal(state.sales.length, 0, 'Orphaned sale row must be rolled back');
  assert.equal(state.saleItemsCount, 0, 'Sale items must be rolled back');
  assert.equal(state.stockMovementsCount, 0, 'Stock movements must be rolled back');
  assert.equal(state.paymentsCount, 0, 'Payments must be rolled back');
  assert.equal(state.creditTxCount, 0, 'Credit transactions must be rolled back');
  assert.ok(deletedTables.includes('credit_transactions'));
  assert.ok(deletedTables.includes('payments'));
  assert.ok(deletedTables.includes('stock_movements'));
  assert.ok(deletedTables.includes('sale_items'));
  assert.ok(deletedTables.includes('sales'));
});

test('SQLSTATE 23514 check constraint handling maps specific constraints without mislabeling unrelated checks', async () => {
  const statusErr = {
    code: '23514',
    message: 'new row for relation "storefront_orders" violates check constraint "storefront_orders_status_check"',
  };
  const paymentStatusErr = {
    code: '23514',
    message: 'new row for relation "storefront_orders" violates check constraint "storefront_orders_payment_status_check"',
  };
  const stockErr = {
    code: '23514',
    message: 'new row for relation "products" violates check constraint "products_available_stock_check"',
  };
  const genericCheckErr = {
    code: '23514',
    message: 'new row for relation "sales" violates check constraint "sales_net_amount_check"',
  };

  assert.equal(extractPgCheckConstraintName(statusErr), 'storefront_orders_status_check');
  assert.equal(extractPgCheckConstraintName(paymentStatusErr), 'storefront_orders_payment_status_check');
  assert.equal(isPgStatusCheckViolation(statusErr), true);
  assert.equal(isPgStatusCheckViolation(paymentStatusErr), false);
  assert.equal(isPgStatusCheckViolation(stockErr), false);
  assert.equal(isPgStatusCheckViolation(genericCheckErr), false);

  const mappedStatus = mapPgCheckConstraintError(statusErr, { status: 'out_for_delivery' });
  assert.match(mappedStatus?.message || '', /storefront_orders_status_check/i);
  assert.match(mappedStatus?.message || '', /out_for_delivery/i);

  const mappedPayStatus = mapPgCheckConstraintError(paymentStatusErr, { status: 'delivered' });
  assert.match(mappedPayStatus?.message || '', /storefront_orders_payment_status_check/i);
  assert.doesNotMatch(mappedPayStatus?.message || '', /storefront_orders_status_check/i);

  const mappedStock = mapPgCheckConstraintError(stockErr);
  assert.match(mappedStock?.message || '', /products_available_stock_check/i);

  const mappedSaleAmt = mapPgCheckConstraintError(genericCheckErr);
  assert.match(mappedSaleAmt?.message || '', /sales_net_amount_check/i);

  // Verify dbUpdateOrderStatusWithDeps preserves payment_status check error instead of reporting storefront_orders_status_check
  const biz: BusinessProfile = {
    id: 'biz-chk-1',
    name: 'Check Mart',
    ownerName: 'Owner',
    businessType: 'Grocery',
    location: 'Pune',
    phone: '9820011223',
    currency: 'INR',
    preferredLanguage: 'en',
    gstRegistered: false,
    slug: 'check-mart',
  };
  const user = makeSupabaseUser('user-chk-1', 'owner@checkmart.in', 'Owner');
  const payCheckRpcAdmin = {
    rpc: async () => ({ data: null, error: paymentStatusErr }),
  } as unknown as Parameters<typeof dbUpdateOrderStatusWithDeps>[0]['admin'];

  await assert.rejects(
    () =>
      dbUpdateOrderStatusWithDeps({
        admin: payCheckRpcAdmin,
        user,
        biz,
        orderId: 'ord-chk-1',
        requestedStatus: 'delivered',
      }),
    (err: unknown) =>
      err instanceof Error &&
      /storefront_orders_payment_status_check/i.test(err.message) &&
      !/storefront_orders_status_check/i.test(err.message)
  );
});

test('Migration 006 reconciles legacy sales_id safely, derives payment_status only from verified sales/payments, and pre-validates statuses', () => {
  const sql = fs.readFileSync(
    path.resolve(process.cwd(), 'supabase/migrations/006_fix_order_status_and_invoice_sequence.sql'),
    'utf8'
  );

  // Ensures sale_id is added if missing and reconciles legacy sales_id without dropping sales_id
  assert.match(sql, /ADD COLUMN IF NOT EXISTS sale_id UUID REFERENCES public\.sales\(id\) ON DELETE SET NULL/i);
  assert.match(sql, /column_name = 'sales_id'/i);
  assert.match(sql, /conflicting sales_id and sale_id values/i);
  assert.match(sql, /reference a missing or cross-business sales_id/i);
  assert.match(sql, /SET sale_id = sales_id/i);
  assert.match(sql, /SET sales_id = sale_id/i);
  assert.doesNotMatch(sql, /DROP COLUMN[^\n]*sales_id/i);
  assert.doesNotMatch(sql, /RENAME COLUMN\s+sales_id/i);

  // Preserves pre-002 subtotal_amount and never assumes payment_method means payment_status
  assert.match(sql, /SET subtotal_amount = total_amount/i);
  assert.match(sql, /FROM public\.sales s/i);
  assert.match(sql, /s\.paid_amount >= s\.net_amount/i);
  assert.doesNotMatch(sql, /SET payment_status\s*=[^\n]*payment_method/i);
  assert.doesNotMatch(sql, /WHERE[^\n]*payment_method\s*(IN|=)/i);

  // Pre-validates existing statuses and supports both sale_id and sales_id inside update_storefront_order_status_atomic
  assert.match(sql, /unexpected existing status value\(s\)/i);
  assert.match(sql, /COALESCE\(v_order\.sale_id, NULLIF\(to_jsonb\(v_order\)->>'sales_id', ''\)::uuid\)/i);
});

test('dbRecordPaymentWithDeps enforces idempotencyKey deduplication and rolls back payment when customer total_paid update fails', async () => {
  const biz: BusinessProfile = {
    id: 'biz-pay-1',
    name: 'Pay Mart',
    ownerName: 'Owner',
    businessType: 'Grocery',
    location: 'Pune',
    phone: '9820011223',
    currency: 'INR',
    preferredLanguage: 'en',
    gstRegistered: false,
    slug: 'pay-mart',
  };
  const user = makeSupabaseUser('user-pay-1', 'owner@paymart.in', 'Owner');
  const fakeSnapshot = { business: biz, orders: [], sales: [] } as unknown as BusinessWorkspaceSnapshot;

  // 1. Forwards idempotency_key and prevents duplicate customer total_paid increment on 23505 retry
  const insertedPayloads: Array<Record<string, unknown>> = [];
  let customerUpdates = 0;
  let insertAttempt = 0;
  const idemPayAdmin = {
    from: (table: string) => ({
      select: () => ({
        eq: () => ({
          eq: () => ({
            maybeSingle: async () => ({ data: null, error: null }),
            single: async () => ({ data: { total_paid: 500 }, error: null }),
          }),
        }),
      }),
      insert: (payload: Record<string, unknown>) => {
        if (table === 'payments') insertedPayloads.push(payload);
        return {
          select: () => ({
            single: async () => {
              insertAttempt += 1;
              if (insertAttempt === 1) {
                return { data: { id: 'pay-1', ...payload }, error: null };
              }
              return {
                data: null,
                error: {
                  code: '23505',
                  message: 'duplicate key value violates unique constraint "payments_business_id_idempotency_key_key"',
                },
              };
            },
          }),
        };
      },
      update: () => ({
        eq: () => ({
          eq: async () => {
            if (table === 'customers') customerUpdates += 1;
            return { error: null };
          },
        }),
      }),
    }),
  } as unknown as Parameters<typeof dbRecordPaymentWithDeps>[0]['admin'];

  await dbRecordPaymentWithDeps({
    admin: idemPayAdmin,
    user,
    biz,
    input: {
      customerId: 'cust-1',
      amount: 150,
      paymentMode: 'UPI',
      idempotencyKey: '  pay-idem-001  ',
    },
    fetchSnapshot: async () => fakeSnapshot,
  });
  assert.equal(insertedPayloads[0]?.idempotency_key, 'pay-idem-001');
  assert.equal(customerUpdates, 1);

  await dbRecordPaymentWithDeps({
    admin: idemPayAdmin,
    user,
    biz,
    input: {
      customerId: 'cust-1',
      amount: 150,
      paymentMode: 'UPI',
      idempotencyKey: 'pay-idem-001',
    },
    fetchSnapshot: async () => fakeSnapshot,
  });
  assert.equal(customerUpdates, 1, 'Duplicate payment retry must not double-increment customer total_paid');

  // 2. Rolls back newly inserted payment when customer update fails
  let deletedPaymentId: string | null = null;
  const rollbackPayAdmin = {
    from: (table: string) => ({
      select: () => ({
        eq: () => ({
          eq: () => ({
            maybeSingle: async () => ({ data: null, error: null }),
            single: async () => ({ data: { total_paid: 500 }, error: null }),
          }),
        }),
      }),
      insert: (payload: Record<string, unknown>) => ({
        select: () => ({
          single: async () => ({ data: { id: 'pay-rollback-1', ...payload }, error: null }),
        }),
      }),
      update: () => ({
        eq: () => ({
          eq: async () => ({
            error: {
              code: '23514',
              message: 'new row for relation "customers" violates check constraint "customers_total_paid_check"',
            },
          }),
        }),
      }),
      delete: () => ({
        eq: (_col: string, val: string) => ({
          eq: async () => {
            if (table === 'payments') deletedPaymentId = val;
            return { error: null };
          },
        }),
      }),
    }),
  } as unknown as Parameters<typeof dbRecordPaymentWithDeps>[0]['admin'];

  await assert.rejects(
    () =>
      dbRecordPaymentWithDeps({
        admin: rollbackPayAdmin,
        user,
        biz,
        input: {
          customerId: 'cust-1',
          amount: 150,
          paymentMode: 'Cash',
        },
        fetchSnapshot: async () => fakeSnapshot,
      }),
    /customers_total_paid_check/i
  );
  assert.equal(deletedPaymentId, 'pay-rollback-1', 'Failed customer total_paid update must roll back inserted payment');
});

test('dbUpdateOrderStatusWithDeps fallback handles legacy sales_id without duplicate sales and rolls back on partial failure', async () => {
  const biz: BusinessProfile = {
    id: 'biz-leg-1',
    name: 'Legacy Mart',
    ownerName: 'Owner',
    businessType: 'Grocery',
    location: 'Pune',
    phone: '9820011223',
    currency: 'INR',
    preferredLanguage: 'en',
    gstRegistered: false,
    slug: 'legacy-mart',
  };
  const user = makeSupabaseUser('user-leg-1', 'owner@legacymart.in', 'Owner');
  const fakeSnapshot = { business: biz, orders: [], sales: [] } as unknown as BusinessWorkspaceSnapshot;

  // 1. Order already linked via live legacy sales_id (no sale_id/payment_status columns) does not insert a duplicate sale
  let saleInsertCount = 0;
  const orderUpdates: Array<Record<string, unknown>> = [];
  const legacySalesIdAdmin = {
    rpc: async () => ({ data: null, error: { code: '42883', message: 'function update_storefront_order_status_atomic does not exist' } }),
    from: (table: string) => ({
      select: () => ({
        eq: () => ({
          eq: () => ({
            maybeSingle: async () => {
              if (table === 'storefront_orders') {
                return {
                  data: {
                    id: 'ord-leg-1',
                    business_id: biz.id,
                    order_code: 'ORD-100200',
                    status: 'out_for_delivery',
                    fulfillment_type: 'delivery',
                    sales_id: 'existing-sale-via-sales-id',
                    total_amount: 120,
                    customer_name: 'Riya',
                    customer_phone: '9876543210',
                  },
                  error: null,
                };
              }
              if (table === 'sales') {
                return {
                  data: { id: 'existing-sale-via-sales-id', paid_amount: 120, net_amount: 120, status: 'completed' },
                  error: null,
                };
              }
              return { data: null, error: null };
            },
          }),
          then: (resolve: (v: { data: unknown[]; error: null }) => void) =>
            Promise.resolve({ data: [], error: null }).then(resolve),
        }),
      }),
      insert: async () => {
        if (table === 'sales') saleInsertCount += 1;
        return { data: null, error: null };
      },
      update: (patch: Record<string, unknown>) => ({
        eq: () => ({
          eq: async () => {
            if (table === 'storefront_orders') {
              orderUpdates.push(patch);
              if ('payment_status' in patch) {
                return { error: { message: 'column "payment_status" of relation "storefront_orders" does not exist' } };
              }
              if ('sale_id' in patch) {
                return { error: { message: 'column "sale_id" of relation "storefront_orders" does not exist' } };
              }
            }
            return { error: null };
          },
        }),
      }),
    }),
  } as unknown as Parameters<typeof dbUpdateOrderStatusWithDeps>[0]['admin'];

  await dbUpdateOrderStatusWithDeps({
    admin: legacySalesIdAdmin,
    user,
    biz,
    orderId: 'ord-leg-1',
    requestedStatus: 'delivered',
    fetchSnapshot: async () => fakeSnapshot,
  });

  assert.equal(saleInsertCount, 0, 'Existing sales_id link must prevent duplicate sale creation');
  const finalPatch = orderUpdates[orderUpdates.length - 1];
  assert.equal(finalPatch?.status, 'delivered');
  assert.equal(finalPatch?.sales_id, 'existing-sale-via-sales-id');
  assert.equal('sale_id' in (finalPatch || {}), false);

  // 2. Partial failure during payments.insert rolls back newly created sale_items and sales rows
  const rolledBack: string[] = [];
  const partialOrderFailAdmin = {
    rpc: async (fn: string) => {
      if (fn === 'update_storefront_order_status_atomic') {
        return { data: null, error: { code: '42883', message: 'function does not exist' } };
      }
      if (fn === 'allocate_business_invoice_number') {
        return { data: 'VV-ORD-2026-0042', error: null };
      }
      return { data: null, error: null };
    },
    from: (table: string) => {
      const deleteChain = () => {
        const node: Record<string, unknown> = {
          eq: () => node,
          then: (resolve: (v: { error: null }) => void) => {
            rolledBack.push(table);
            return Promise.resolve({ error: null }).then(resolve);
          },
        };
        return node;
      };
      return {
        select: () => ({
          eq: () => {
            if (table === 'customers' || table === 'products') {
              return Promise.resolve({
                data: table === 'customers' ? [{ id: 'cust-leg-1', name: 'Riya', phone: '9876543210' }] : [],
                error: null,
              });
            }
            return {
              eq: () => ({
                maybeSingle: async () =>
                  table === 'storefront_orders'
                    ? {
                        data: {
                          id: 'ord-fail-1',
                          business_id: biz.id,
                          order_code: 'ORD-777888',
                          status: 'out_for_delivery',
                          fulfillment_type: 'delivery',
                          sale_id: null,
                          total_amount: 240,
                          customer_name: 'Riya',
                          customer_phone: '9876543210',
                        },
                        error: null,
                      }
                    : { data: null, error: null },
                or: () => ({
                  limit: () => ({
                    maybeSingle: async () => ({ data: null, error: null }),
                  }),
                }),
              }),
              or: () => ({
                limit: () => ({
                  maybeSingle: async () => ({ data: null, error: null }),
                }),
              }),
              then: (resolve: (v: { data: unknown[]; error: null }) => void) =>
                Promise.resolve({
                  data:
                    table === 'storefront_order_items'
                      ? [{ product_id: null, product_name: 'Atta', quantity: 1, unit: 'bag', unit_price: 240, line_total: 240 }]
                      : [],
                  error: null,
                }).then(resolve),
            };
          },
        }),
        insert: () => {
          if (table === 'sales') {
            return {
              select: () => ({
                single: async () => ({ data: { id: 'sale-ord-rollback-1' }, error: null }),
              }),
            };
          }
          if (table === 'payments') {
            return Promise.resolve({
              error: {
                code: '23514',
                message: 'new row for relation "payments" violates check constraint "payments_amount_check"',
              },
            });
          }
          return Promise.resolve({ error: null });
        },
        delete: () => deleteChain(),
      };
    },
  } as unknown as Parameters<typeof dbUpdateOrderStatusWithDeps>[0]['admin'];

  await assert.rejects(
    () =>
      dbUpdateOrderStatusWithDeps({
        admin: partialOrderFailAdmin,
        user,
        biz,
        orderId: 'ord-fail-1',
        requestedStatus: 'delivered',
        fetchSnapshot: async () => fakeSnapshot,
      }),
    /payments_amount_check/i
  );
  assert.ok(rolledBack.includes('payments'));
  assert.ok(rolledBack.includes('sale_items'));
  assert.ok(rolledBack.includes('sales'));
});

test('Zero-amount storefront order skips payments insert while positive-amount order still records payment', async () => {
  const biz: BusinessProfile = {
    id: 'biz-zero-pay-1',
    name: 'Zero Promo Mart',
    ownerName: 'Owner',
    businessType: 'Grocery',
    location: 'Pune',
    phone: '9820011223',
    currency: 'INR',
    preferredLanguage: 'en',
    gstRegistered: false,
    slug: 'zero-promo-mart',
  };
  const user = makeSupabaseUser('user-zero-1', 'owner@zeropromo.in', 'Owner');
  const fakeSnapshot = { business: biz, orders: [], sales: [] } as unknown as BusinessWorkspaceSnapshot;

  const runCompletionForAmount = async (totalAmount: number) => {
    const paymentInserts: Array<Record<string, unknown>> = [];
    const orderUpdates: Array<Record<string, unknown>> = [];
    let saleInserted = false;

    const mockAdmin = {
      rpc: async (fn: string) => {
        if (fn === 'update_storefront_order_status_atomic') {
          return {
            data: null,
            error: {
              code: 'PGRST202',
              message: 'Could not find the function public.update_storefront_order_status_atomic(...) in the schema cache',
            },
          };
        }
        if (fn === 'allocate_business_invoice_number') {
          return { data: `VV-ORD-2026-010${totalAmount}`, error: null };
        }
        return { data: null, error: null };
      },
      from: (table: string) => ({
        select: () => ({
          eq: () => {
            if (table === 'customers' || table === 'products') {
              return Promise.resolve({
                data: table === 'customers' ? [{ id: 'cust-z-1', name: 'Promo Buyer', phone: '9876543210' }] : [],
                error: null,
              });
            }
            return {
              eq: () => ({
                maybeSingle: async () =>
                  table === 'storefront_orders'
                    ? {
                        data: {
                          id: `ord-amt-${totalAmount}`,
                          business_id: biz.id,
                          order_code: `ORD-Z-${totalAmount}`,
                          status: 'out_for_delivery',
                          fulfillment_type: 'delivery',
                          sale_id: null,
                          total_amount: totalAmount,
                          payment_status: 'unpaid',
                          customer_name: 'Promo Buyer',
                          customer_phone: '9876543210',
                        },
                        error: null,
                      }
                    : { data: null, error: null },
                or: () => ({
                  limit: () => ({
                    maybeSingle: async () => ({ data: null, error: null }),
                  }),
                }),
              }),
              or: () => ({
                limit: () => ({
                  maybeSingle: async () => ({ data: null, error: null }),
                }),
              }),
              then: (resolve: (v: { data: unknown[]; error: null }) => void) =>
                Promise.resolve({
                  data:
                    table === 'storefront_order_items'
                      ? [
                          {
                            product_id: null,
                            product_name: 'Promo Sample',
                            quantity: 1,
                            unit: 'pcs',
                            unit_price: totalAmount,
                            line_total: totalAmount,
                          },
                        ]
                      : [],
                  error: null,
                }).then(resolve),
            };
          },
        }),
        insert: (payload: Record<string, unknown>) => {
          if (table === 'sales') {
            saleInserted = true;
            return {
              select: () => ({
                single: async () => ({ data: { id: `sale-amt-${totalAmount}` }, error: null }),
              }),
            };
          }
          if (table === 'payments') {
            paymentInserts.push(payload);
            if (Number(payload.amount) <= 0) {
              return Promise.resolve({
                error: {
                  code: '23514',
                  message: 'new row for relation "payments" violates check constraint "payments_amount_check"',
                },
              });
            }
          }
          return Promise.resolve({ error: null });
        },
        update: (patch: Record<string, unknown>) => ({
          eq: () => ({
            eq: async () => {
              if (table === 'storefront_orders') orderUpdates.push(patch);
              return { error: null };
            },
          }),
        }),
      }),
    } as unknown as Parameters<typeof dbUpdateOrderStatusWithDeps>[0]['admin'];

    const snap = await dbUpdateOrderStatusWithDeps({
      admin: mockAdmin,
      user,
      biz,
      orderId: `ord-amt-${totalAmount}`,
      requestedStatus: 'delivered',
      fetchSnapshot: async () => fakeSnapshot,
    });
    return { snap, saleInserted, paymentInserts, orderUpdates };
  };

  // ₹0 order completes cleanly without inserting a zero-value payment row
  const zeroRes = await runCompletionForAmount(0);
  assert.equal(zeroRes.snap, fakeSnapshot);
  assert.equal(zeroRes.saleInserted, true);
  assert.equal(zeroRes.paymentInserts.length, 0, '₹0 order must NOT insert a 0-amount payment');
  assert.equal(zeroRes.orderUpdates[0]?.status, 'delivered');
  assert.equal(zeroRes.orderUpdates[0]?.payment_status, 'paid');

  // Positive-amount order still inserts payment normally
  const posRes = await runCompletionForAmount(250);
  assert.equal(posRes.snap, fakeSnapshot);
  assert.equal(posRes.saleInserted, true);
  assert.equal(posRes.paymentInserts.length, 1);
  assert.equal(posRes.paymentInserts[0]?.amount, 250);
});

test('isPgMissingFunctionError triggers fallback only for missing functions and surfaces 42P01/42703 schema errors', async () => {
  // Genuine missing-function errors
  assert.equal(isPgMissingFunctionError({ code: '42883', message: 'function public.foo() does not exist' }), true);
  assert.equal(isPgMissingFunctionError({ code: '42883', message: 'function does not exist' }), true);
  assert.equal(
    isPgMissingFunctionError({
      code: 'PGRST202',
      message: 'Could not find the function public.create_sale_atomic(...) in the schema cache',
    }),
    true
  );
  assert.equal(
    isPgMissingFunctionError({
      message: 'Could not find the function public.update_storefront_order_status_atomic(p_business_id) in the schema cache',
    }),
    true
  );

  // Missing-table & missing-column errors must NOT match
  assert.equal(isPgMissingFunctionError({ code: '42P01', message: 'relation "public.business_invoice_counters" does not exist' }), false);
  assert.equal(isPgMissingFunctionError({ message: 'relation "public.order_status_history" does not exist' }), false);
  assert.equal(isPgMissingFunctionError({ code: '42703', message: 'column "payment_status" does not exist' }), false);
  assert.equal(isPgMissingFunctionError({ message: 'column "sale_id" of relation "storefront_orders" does not exist' }), false);
  assert.equal(isPgMissingFunctionError({ code: 'PGRST204', message: "Could not find the 'payment_status' column in the schema cache" }), false);
  assert.equal(isPgMissingFunctionError({ code: 'PGRST205', message: "Could not find the table 'public.storefront_orders' in the schema cache" }), false);

  const biz: BusinessProfile = {
    id: 'biz-rpc-guard-1',
    name: 'Guard Mart',
    ownerName: 'Owner',
    businessType: 'Grocery',
    location: 'Pune',
    phone: '9820011223',
    currency: 'INR',
    preferredLanguage: 'en',
    gstRegistered: false,
    slug: 'guard-mart',
  };
  const user = makeSupabaseUser('user-guard-1', 'owner@guardmart.in', 'Owner');
  const fakeSnapshot = { business: biz, orders: [], sales: [] } as unknown as BusinessWorkspaceSnapshot;

  // Missing-table (42P01) inside update_storefront_order_status_atomic must NOT trigger fallback
  let fallbackQueried = false;
  const tableErrAdmin = {
    rpc: async () => ({
      data: null,
      error: { code: '42P01', message: 'relation "public.business_invoice_counters" does not exist' },
    }),
    from: () => {
      fallbackQueried = true;
      return { select: () => ({ eq: async () => ({ data: [], error: null }) }) };
    },
  } as unknown as Parameters<typeof dbUpdateOrderStatusWithDeps>[0]['admin'];

  await assert.rejects(
    () =>
      dbUpdateOrderStatusWithDeps({
        admin: tableErrAdmin,
        user,
        biz,
        orderId: 'ord-1',
        requestedStatus: 'delivered',
        fetchSnapshot: async () => fakeSnapshot,
      }),
    /business_invoice_counters/i
  );
  assert.equal(fallbackQueried, false, '42P01 missing-table error must surface instead of triggering fallback');

  // Missing-column (42703) inside create_sale_atomic must NOT trigger fallback
  let saleFallbackQueried = false;
  const colErrSaleAdmin = {
    rpc: async () => ({
      data: null,
      error: { code: '42703', message: 'column "idempotency_key" does not exist' },
    }),
    from: (table: string) => {
      if (table !== 'products') saleFallbackQueried = true;
      return {
        select: () => ({
          eq: async () => ({ data: [], error: null }),
        }),
      };
    },
  } as unknown as Parameters<typeof dbCreateSaleWithDeps>[0]['admin'];

  await assert.rejects(
    () =>
      dbCreateSaleWithDeps({
        admin: colErrSaleAdmin,
        user,
        biz,
        input: {
          paymentMode: 'Cash',
          items: [{ productName: 'Milk', quantity: 1, unitPrice: 30 }],
        },
        fetchSnapshot: async () => fakeSnapshot,
      }),
    /idempotency_key/i
  );
  assert.equal(saleFallbackQueried, false, '42703 missing-column error must surface instead of triggering fallback');

  // Genuine PGRST202 missing-function triggers fallback cleanly in dbCreateSaleWithDeps
  let fallbackSaleCalled = false;
  const missingSaleRpcAdmin = {
    rpc: async (fn: string) => {
      if (fn === 'create_sale_atomic') {
        return {
          data: null,
          error: {
            code: 'PGRST202',
            message: 'Could not find the function public.create_sale_atomic in the schema cache',
          },
        };
      }
      if (fn === 'allocate_business_invoice_number') {
        return { data: 'VV-2026-0077', error: null };
      }
      return { data: null, error: null };
    },
    from: (table: string) => ({
      select: () => ({
        eq: () =>
          table === 'products'
            ? Promise.resolve({ data: [], error: null })
            : { eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }) },
      }),
      insert: () => {
        if (table === 'sales') {
          fallbackSaleCalled = true;
          return {
            select: () => ({
              single: async () => ({ data: { id: 'sale-fallback-ok' }, error: null }),
            }),
          };
        }
        return Promise.resolve({ error: null });
      },
    }),
  } as unknown as Parameters<typeof dbCreateSaleWithDeps>[0]['admin'];

  const fallbackSaleSnap = await dbCreateSaleWithDeps({
    admin: missingSaleRpcAdmin,
    user,
    biz,
    input: {
      paymentMode: 'Cash',
      items: [{ productName: 'Bread', quantity: 1, unitPrice: 40 }],
    },
    fetchSnapshot: async () => fakeSnapshot,
  });
  assert.equal(fallbackSaleSnap, fakeSnapshot);
  assert.equal(fallbackSaleCalled, true, 'Genuine PGRST202 missing RPC must use fallback');
});

test('Delivery dispatch from accepted/preparing -> out_for_delivery -> delivered syncs public tracker & preserves delivered_at when optional columns are missing', async () => {
  // 1. Live Express route test for accepted -> out_for_delivery -> delivered & public tracker sync
  const harness = new InMemoryMongoHarness();
  await ensureMongoCollectionsAndIndexes(harness.getDb());
  const mongoRepo = createMongoRepository({
    getDb: async () => harness.getDb(),
    withTransaction: (fn) => harness.withTransaction(fn),
  });
  const owner = makeSupabaseUser(randomUUID(), 'dispatch@kirana.in', 'Rohan Mehta');

  const app = createApp({
    db: mongoRepo,
    isDbConfigured: () => true,
    resolveAuth: async (req) => {
      const token = (req.headers.authorization || '').replace('Bearer ', '').trim();
      return token === 'tok-dispatch' ? { user: owner, provider: 'supabase' } : null;
    },
  });

  await withTestServer(app, async (baseUrl) => {
    const setupRes = await fetch(`${baseUrl}/api/business/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-dispatch' },
      body: JSON.stringify({
        ownerName: 'Rohan Mehta',
        mobileNumber: '9820011223',
        businessName: 'Mehta Store',
        businessType: 'Grocery',
        businessLocation: 'Pune',
        preferredLanguage: 'en',
      }),
    });
    assert.equal(setupRes.status, 201);
    const bizId = ((await setupRes.json()) as { snapshot: { business: { id: string } } }).snapshot.business.id;

    const slug = 'mehta-store-track';
    await fetch(`${baseUrl}/api/business-card`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-dispatch', 'X-Business-Id': bizId },
      body: JSON.stringify({
        publicSlug: slug,
        storeTitle: 'Mehta Store',
        isPublished: true,
        allowPickup: true,
        allowDelivery: true,
        deliveryFee: 20,
      }),
    });

    const prodRes = await fetch(`${baseUrl}/api/products`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-dispatch', 'X-Business-Id': bizId },
      body: JSON.stringify({ name: 'Basmati Rice 5kg', sellingPrice: 450, purchasePrice: 380, availableStock: 20, unit: 'bag' }),
    });
    const productId = ((await prodRes.json()) as { snapshot: { products: Array<{ id: string }> } }).snapshot.products[0].id;

    const createOrderRes = await fetch(`${baseUrl}/api/public/store/${slug}/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        customerName: 'Neha Sharma',
        customerPhone: '9890011223',
        customerAddress: '14 Baner Road, Pune',
        fulfillmentType: 'delivery',
        paymentMethod: 'cash_on_delivery',
        items: [{ productId, quantity: 1 }],
      }),
    });
    assert.equal(createOrderRes.status, 201);
    const createdOrder = ((await createOrderRes.json()) as {
      order: { id: string; orderCode: string; trackingToken: string };
    }).order;

    // Confirm order then immediately dispatch Out for Delivery (without intermediate preparing/ready)
    const confirmRes = await fetch(`${baseUrl}/api/orders/${createdOrder.id}/status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-dispatch', 'X-Business-Id': bizId },
      body: JSON.stringify({ status: 'accepted' }),
    });
    assert.equal(confirmRes.status, 200);

    const outRes = await fetch(`${baseUrl}/api/orders/${createdOrder.id}/status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-dispatch', 'X-Business-Id': bizId },
      body: JSON.stringify({ status: 'out_for_delivery', note: 'Rider dispatched' }),
    });
    assert.equal(outRes.status, 200);

    const trackOutRes = await fetch(
      `${baseUrl}/api/public/store/${slug}/orders/${createdOrder.orderCode}?token=${createdOrder.trackingToken}`
    );
    assert.equal(trackOutRes.status, 200);
    const trackOut = ((await trackOutRes.json()) as {
      order: { status: string; deliveredAt?: string | null; items: Array<{ productName: string; quantity: number }>; statusHistory: Array<{ status: string }> };
    }).order;
    assert.equal(trackOut.status, 'out_for_delivery');
    assert.equal(trackOut.deliveredAt || null, null);
    assert.equal(trackOut.items[0]?.productName, 'Basmati Rice 5kg');
    assert.ok(trackOut.statusHistory.some((h) => h.status === 'out_for_delivery'));

    // Mark as Delivered -> persists deliveredAt and syncs public tracking view
    const deliveredRes = await fetch(`${baseUrl}/api/orders/${createdOrder.id}/status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-dispatch', 'X-Business-Id': bizId },
      body: JSON.stringify({ status: 'delivered', note: 'Delivered at gate' }),
    });
    assert.equal(deliveredRes.status, 200);

    const trackDelRes = await fetch(
      `${baseUrl}/api/public/store/${slug}/orders/${createdOrder.orderCode}?token=${createdOrder.trackingToken}`
    );
    assert.equal(trackDelRes.status, 200);
    const trackDel = ((await trackDelRes.json()) as {
      order: { status: string; deliveredAt?: string | null; totalAmount: number; statusHistory: Array<{ status: string }> };
    }).order;
    assert.equal(trackDel.status, 'delivered');
    assert.ok(trackDel.deliveredAt, 'Public tracker must expose deliveredAt timestamp');
    assert.equal(trackDel.totalAmount, 470);
    assert.ok(trackDel.statusHistory.some((h) => h.status === 'delivered'));
  });

  // 2. Verify updateOrderRowSafe only strips the missing column (delivered_by_name), keeping delivered_at intact
  const biz: BusinessProfile = {
    id: 'biz-col-preserve',
    name: 'Col Preserve Mart',
    ownerName: 'Owner',
    businessType: 'Grocery',
    location: 'Pune',
    phone: '9820011223',
    currency: 'INR',
    preferredLanguage: 'en',
    gstRegistered: false,
    slug: 'col-preserve',
  };
  const fakeSnapshot = { business: biz, orders: [], sales: [] } as unknown as BusinessWorkspaceSnapshot;
  const capturedUpdates: Array<Record<string, unknown>> = [];

  const selectiveMissingColAdmin = {
    rpc: async (fn: string) => {
      if (fn === 'update_storefront_order_status_atomic') {
        return { data: null, error: { code: '42883', message: 'function does not exist' } };
      }
      if (fn === 'allocate_business_invoice_number') {
        return { data: 'VV-ORD-2026-0999', error: null };
      }
      return { data: null, error: null };
    },
    from: (table: string) => ({
      select: () => ({
        eq: () => {
          if (table === 'customers' || table === 'products') {
            return Promise.resolve({
              data: table === 'customers' ? [{ id: 'cust-sel-1', name: 'Kiran', phone: '9800001111' }] : [],
              error: null,
            });
          }
          return {
            eq: () => ({
              maybeSingle: async () =>
                table === 'storefront_orders'
                  ? {
                      data: {
                        id: 'ord-sel-1',
                        business_id: biz.id,
                        order_code: 'ORD-555111',
                        status: 'out_for_delivery',
                        fulfillment_type: 'delivery',
                        sale_id: null,
                        total_amount: 100,
                        customer_name: 'Kiran',
                        customer_phone: '9800001111',
                      },
                      error: null,
                    }
                  : { data: null, error: null },
              or: () => ({ limit: () => ({ maybeSingle: async () => ({ data: null, error: null }) }) }),
            }),
            or: () => ({ limit: () => ({ maybeSingle: async () => ({ data: null, error: null }) }) }),
            then: (resolve: (v: { data: unknown[]; error: null }) => void) =>
              Promise.resolve({ data: [], error: null }).then(resolve),
          };
        },
      }),
      insert: () => {
        if (table === 'sales') {
          return { select: () => ({ single: async () => ({ data: { id: 'sale-sel-1' }, error: null }) }) };
        }
        return Promise.resolve({ error: null });
      },
      update: (patch: Record<string, unknown>) => ({
        eq: () => ({
          eq: async () => {
            if (table === 'storefront_orders') {
              capturedUpdates.push({ ...patch });
              if ('delivered_by_name' in patch) {
                return { error: { code: '42703', message: 'column "delivered_by_name" of relation "storefront_orders" does not exist' } };
              }
            }
            return { error: null };
          },
        }),
      }),
    }),
  } as unknown as Parameters<typeof dbUpdateOrderStatusWithDeps>[0]['admin'];

  await dbUpdateOrderStatusWithDeps({
    admin: selectiveMissingColAdmin,
    user: owner,
    biz,
    orderId: 'ord-sel-1',
    requestedStatus: 'delivered',
    fetchSnapshot: async () => fakeSnapshot,
  });

  const finalUpdate = capturedUpdates[capturedUpdates.length - 1] || {};
  assert.equal(finalUpdate.status, 'delivered');
  assert.ok(typeof finalUpdate.delivered_at === 'string' && finalUpdate.delivered_at.length > 0, 'delivered_at must be preserved');
  assert.ok(typeof finalUpdate.updated_at === 'string' && finalUpdate.updated_at.length > 0, 'updated_at must be set');
  assert.equal('delivered_by_name' in finalUpdate, false, 'Only missing delivered_by_name column should be stripped');
});

test('printTargetOnly isolates target element via #vv-print-portal, strips .no-print, prevents blank/fallback print, and handles errors', () => {
  type Listener = (...args: unknown[]) => void;

  class MockElement {
    id = '';
    className = '';
    attributes = new Map<string, string>();
    children: MockElement[] = [];
    parentNode: MockElement | null = null;
    tagName: string;
    private _text = '';

    constructor(tagName: string, text = '') {
      this.tagName = tagName;
      this._text = text;
    }

    get classList() {
      return {
        add: (...cls: string[]) => {
          const set = new Set(this.className.split(/\s+/).filter(Boolean));
          cls.forEach((c) => set.add(c));
          this.className = Array.from(set).join(' ');
        },
        remove: (...cls: string[]) => {
          const set = new Set(this.className.split(/\s+/).filter(Boolean));
          cls.forEach((c) => set.delete(c));
          this.className = Array.from(set).join(' ');
        },
        contains: (c: string) => this.className.split(/\s+/).filter(Boolean).includes(c),
      };
    }

    get textContent(): string {
      return [this._text, ...this.children.map((c) => c.textContent)].join(' ').trim();
    }
    set textContent(val: string) {
      this._text = val;
    }

    setAttribute(k: string, v: string) {
      if (k === 'id') this.id = v;
      this.attributes.set(k, v);
    }
    getAttribute(k: string): string | null {
      if (k === 'id') return this.id || null;
      return this.attributes.get(k) ?? null;
    }
    removeAttribute(k: string) {
      if (k === 'id') this.id = '';
      this.attributes.delete(k);
    }

    appendChild(child: MockElement): MockElement {
      child.parentNode = this;
      this.children.push(child);
      return child;
    }
    removeChild(child: MockElement): MockElement {
      this.children = this.children.filter((c) => c !== child);
      child.parentNode = null;
      return child;
    }
    remove() {
      this.parentNode?.removeChild(this);
    }

    cloneNode(deep = false): MockElement {
      const copy = new MockElement(this.tagName, this._text);
      copy.id = this.id;
      copy.className = this.className;
      for (const [k, v] of this.attributes.entries()) copy.attributes.set(k, v);
      if (deep) {
        for (const ch of this.children) copy.appendChild(ch.cloneNode(true));
      }
      return copy;
    }

    querySelectorAll(selector: string): MockElement[] {
      const results: MockElement[] = [];
      const walk = (node: MockElement) => {
        for (const ch of node.children) {
          if (selector === '.no-print' && ch.classList.contains('no-print')) {
            results.push(ch);
          } else if (selector.includes(ch.tagName.toLowerCase())) {
            results.push(ch);
          }
          walk(ch);
        }
      };
      walk(this);
      return results;
    }
  }

  const body = new MockElement('body');
  const sidebar = new MockElement('aside', 'Sidebar Nav');
  body.appendChild(sidebar);

  const invoiceCard = new MockElement('div', 'Invoice #INV-101');
  invoiceCard.setAttribute('id', 'vv-invoice-print');
  const printBtn = new MockElement('button', 'Print Button');
  printBtn.classList.add('no-print');
  invoiceCard.appendChild(printBtn);
  body.appendChild(invoiceCard);

  const emptyDiv = new MockElement('div', '   ');
  emptyDiv.setAttribute('id', 'vv-empty-print');
  body.appendChild(emptyDiv);

  const listeners = new Map<string, Set<Listener>>();
  let printCalls = 0;
  let shouldThrowOnPrint = false;

  const prevDoc = (globalThis as Record<string, unknown>).document;
  const prevWin = (globalThis as Record<string, unknown>).window;

  const findById = (node: MockElement, id: string): MockElement | null => {
    if (node.id === id) return node;
    for (const ch of node.children) {
      const found = findById(ch, id);
      if (found) return found;
    }
    return null;
  };

  (globalThis as Record<string, unknown>).document = {
    body,
    getElementById: (id: string) => findById(body, id),
    createElement: (tag: string) => new MockElement(tag),
  };
  (globalThis as Record<string, unknown>).window = {
    print: () => {
      printCalls += 1;
      if (shouldThrowOnPrint) throw new Error('Print dialog blocked');
    },
    addEventListener: (ev: string, fn: Listener) => {
      if (!listeners.has(ev)) listeners.set(ev, new Set());
      listeners.get(ev)?.add(fn);
    },
    removeEventListener: (ev: string, fn: Listener) => {
      listeners.get(ev)?.delete(fn);
    },
    matchMedia: () => ({
      matches: false,
      addEventListener: () => {},
      removeEventListener: () => {},
    }),
  };

  try {
    // 1. Missing target returns explicit error and NEVER calls window.print()
    const missingRes = printTargetOnly('vv-nonexistent-print');
    assert.equal(missingRes.ok, false);
    assert.ok(missingRes.error);
    assert.equal(printCalls, 0);

    // 2. Empty target returns explicit error and NEVER calls window.print()
    const emptyRes = printTargetOnly('vv-empty-print');
    assert.equal(emptyRes.ok, false);
    assert.ok(emptyRes.error);
    assert.equal(printCalls, 0);

    // 3. Clone helper strips .no-print & replaces duplicate id with data-vv-print-source-id
    const cloned = createPrintPortalClone(invoiceCard as unknown as HTMLElement) as unknown as MockElement;
    assert.equal(cloned.getAttribute('id'), null);
    assert.equal(cloned.getAttribute('data-vv-print-source-id'), 'vv-invoice-print');
    assert.equal(cloned.querySelectorAll('.no-print').length, 0);
    assert.match(cloned.textContent, /Invoice #INV-101/);
    assert.doesNotMatch(cloned.textContent, /Print Button/);

    // 4. printTargetOnly mounts #vv-print-portal directly on document.body and cleans up on afterprint
    const okRes = printTargetOnly('vv-invoice-print');
    assert.equal(okRes.ok, true);
    assert.equal(printCalls, 1);
    assert.equal(body.classList.contains('vv-printing-target'), true);
    const portal = findById(body, 'vv-print-portal');
    assert.ok(portal, '#vv-print-portal must be mounted directly inside body');
    assert.equal(portal?.children.length, 1);

    // Simulate closing Print Preview -> afterprint fires
    for (const fn of listeners.get('afterprint') || []) fn();
    assert.equal(body.classList.contains('vv-printing-target'), false);
    assert.equal(findById(body, 'vv-print-portal'), null);

    // 5. Failing window.print cleans up portal and returns explicit error
    shouldThrowOnPrint = true;
    const errRes = printTargetOnly('vv-invoice-print');
    assert.equal(errRes.ok, false);
    assert.match(errRes.error || '', /Print dialog blocked/);
    assert.equal(body.classList.contains('vv-printing-target'), false);
    assert.equal(findById(body, 'vv-print-portal'), null);
  } finally {
    if (prevDoc === undefined) delete (globalThis as Record<string, unknown>).document;
    else (globalThis as Record<string, unknown>).document = prevDoc;
    if (prevWin === undefined) delete (globalThis as Record<string, unknown>).window;
    else (globalThis as Record<string, unknown>).window = prevWin;
  }
});

test('Out for Delivery & Mark as Delivered: repeated clicks are idempotent, ₹0 orders skip invalid payments, tenant isolation & fallback deduplication hold', async () => {
  const harness = new InMemoryMongoHarness();
  await ensureMongoCollectionsAndIndexes(harness.getDb());
  const mongoRepo = createMongoRepository({
    getDb: async () => harness.getDb(),
    withTransaction: (fn) => harness.withTransaction(fn),
  });
  const ownerA = makeSupabaseUser(randomUUID(), 'owner-a-del@kirana.in', 'Asha Store');
  const ownerB = makeSupabaseUser(randomUUID(), 'owner-b-del@kirana.in', 'Other Store');

  const app = createApp({
    db: mongoRepo,
    isDbConfigured: () => true,
    resolveAuth: async (req) => {
      const token = (req.headers.authorization || '').replace('Bearer ', '').trim();
      if (token === 'tok-a') return { user: ownerA, provider: 'supabase' };
      if (token === 'tok-b') return { user: ownerB, provider: 'supabase' };
      return null;
    },
  });

  await withTestServer(app, async (baseUrl) => {
    const setupA = await fetch(`${baseUrl}/api/business/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-a' },
      body: JSON.stringify({
        ownerName: 'Asha Store',
        mobileNumber: '9820011223',
        businessName: 'Asha Mart',
        businessType: 'Grocery',
        businessLocation: 'Pune',
        preferredLanguage: 'en',
      }),
    });
    const bizA = ((await setupA.json()) as { snapshot: { business: { id: string } } }).snapshot.business.id;

    const setupB = await fetch(`${baseUrl}/api/business/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-b' },
      body: JSON.stringify({
        ownerName: 'Other Store',
        mobileNumber: '9820099887',
        businessName: 'Other Mart',
        businessType: 'Grocery',
        businessLocation: 'Mumbai',
        preferredLanguage: 'en',
      }),
    });
    const bizB = ((await setupB.json()) as { snapshot: { business: { id: string } } }).snapshot.business.id;

    const slug = 'asha-mart-delivery';
    await fetch(`${baseUrl}/api/business-card`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-a', 'X-Business-Id': bizA },
      body: JSON.stringify({
        publicSlug: slug,
        storeTitle: 'Asha Mart',
        isPublished: true,
        allowPickup: true,
        allowDelivery: true,
        deliveryFee: 0,
      }),
    });

    const prodRes = await fetch(`${baseUrl}/api/products`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-a', 'X-Business-Id': bizA },
      body: JSON.stringify({ name: 'Sugar 1kg', sellingPrice: 50, purchasePrice: 40, availableStock: 10, unit: 'kg' }),
    });
    const prodId = ((await prodRes.json()) as { snapshot: { products: Array<{ id: string }> } }).snapshot.products[0].id;

    const freeProdRes = await fetch(`${baseUrl}/api/products`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-a', 'X-Business-Id': bizA },
      body: JSON.stringify({ name: 'Free Sample Pack', sellingPrice: 0, purchasePrice: 0, availableStock: 5, unit: 'pcs' }),
    });
    const freeProdId = ((await freeProdRes.json()) as { snapshot: { products: Array<{ id: string }> } }).snapshot.products[0].id;

    const ordRes = await fetch(`${baseUrl}/api/public/store/${slug}/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        customerName: 'Meera',
        customerPhone: '9812345678',
        customerAddress: '10 MG Road',
        fulfillmentType: 'delivery',
        paymentMethod: 'cash_on_delivery',
        items: [{ productId: prodId, quantity: 2 }],
      }),
    });
    const orderId = ((await ordRes.json()) as { order: { id: string } }).order.id;

    // Cross-tenant attempt must fail cleanly
    const crossTenant = await fetch(`${baseUrl}/api/orders/${orderId}/status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-b', 'X-Business-Id': bizB },
      body: JSON.stringify({ status: 'out_for_delivery' }),
    });
    assert.equal(crossTenant.status, 404);

    // Accept -> Out for Delivery twice (idempotent repeat)
    await fetch(`${baseUrl}/api/orders/${orderId}/status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-a', 'X-Business-Id': bizA },
      body: JSON.stringify({ status: 'accepted' }),
    });
    const out1 = await fetch(`${baseUrl}/api/orders/${orderId}/status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-a', 'X-Business-Id': bizA },
      body: JSON.stringify({ status: 'out_for_delivery' }),
    });
    assert.equal(out1.status, 200);
    const out2 = await fetch(`${baseUrl}/api/orders/${orderId}/status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-a', 'X-Business-Id': bizA },
      body: JSON.stringify({ status: 'out_for_delivery' }),
    });
    assert.equal(out2.status, 200);

    // Mark as Delivered twice (must create only 1 sale & 1 payment)
    const del1 = await fetch(`${baseUrl}/api/orders/${orderId}/status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-a', 'X-Business-Id': bizA },
      body: JSON.stringify({ status: 'delivered' }),
    });
    assert.equal(del1.status, 200);
    const del2 = await fetch(`${baseUrl}/api/orders/${orderId}/status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-a', 'X-Business-Id': bizA },
      body: JSON.stringify({ status: 'delivered' }),
    });
    assert.equal(del2.status, 200);
    const del2Snap = ((await del2.json()) as { snapshot: BusinessWorkspaceSnapshot }).snapshot;
    assert.equal(del2Snap.sales.length, 1);
    assert.equal(del2Snap.payments.length, 1);
    assert.equal(del2Snap.orders.find((o) => o.id === orderId)?.status, 'delivered');

    // Zero-amount delivery order marked delivered must create sale but skip ₹0 payment
    const freeOrdRes = await fetch(`${baseUrl}/api/public/store/${slug}/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        customerName: 'Raju',
        customerPhone: '9812345679',
        customerAddress: '11 MG Road',
        fulfillmentType: 'delivery',
        paymentMethod: 'cash_on_delivery',
        items: [{ productId: freeProdId, quantity: 1 }],
      }),
    });
    const freeOrderId = ((await freeOrdRes.json()) as { order: { id: string } }).order.id;
    await fetch(`${baseUrl}/api/orders/${freeOrderId}/status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-a', 'X-Business-Id': bizA },
      body: JSON.stringify({ status: 'out_for_delivery' }),
    });
    const freeDel = await fetch(`${baseUrl}/api/orders/${freeOrderId}/status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-a', 'X-Business-Id': bizA },
      body: JSON.stringify({ status: 'delivered' }),
    });
    assert.equal(freeDel.status, 200);
    const freeSnap = ((await freeDel.json()) as { snapshot: BusinessWorkspaceSnapshot }).snapshot;
    assert.equal(freeSnap.sales.length, 2);
    assert.equal(freeSnap.payments.length, 1, 'Zero-amount delivery order must not create ₹0 payment');
  });

  // PG fallback deduplication with suffixed legacy notes + PGRST204 handling
  const biz: BusinessProfile = {
    id: 'biz-fallback-dedup',
    name: 'Fallback Mart',
    ownerName: 'Owner',
    businessType: 'Grocery',
    location: 'Pune',
    phone: '9820011223',
    currency: 'INR',
    preferredLanguage: 'en',
    gstRegistered: false,
    slug: 'fallback-mart',
  };
  let insertedSales = 0;
  let orFilterSeen = '';
  const fallbackAdmin = {
    rpc: async () => ({ data: null, error: { code: 'PGRST202', message: 'missing fn' } }),
    from: (table: string) => ({
      select: () => ({
        eq: () => ({
          eq: () => ({
            maybeSingle: async () =>
              table === 'storefront_orders'
                ? {
                    data: {
                      id: 'ord-suf-1',
                      business_id: biz.id,
                      order_code: 'ORD-777888',
                      status: 'out_for_delivery',
                      fulfillment_type: 'delivery',
                      sale_id: null,
                      total_amount: 150,
                      customer_name: 'Lata',
                      customer_phone: '9800002222',
                    },
                    error: null,
                  }
                : { data: null, error: null },
          }),
          or: (expr: string) => {
            orFilterSeen = expr;
            return {
              limit: () => ({
                maybeSingle: async () => ({
                  data: { id: 'existing-suffixed-sale', paid_amount: 150, net_amount: 150, status: 'completed' },
                  error: null,
                }),
              }),
            };
          },
          then: (resolve: (v: { data: unknown[]; error: null }) => void) =>
            Promise.resolve({ data: [], error: null }).then(resolve),
        }),
      }),
      insert: () => {
        if (table === 'sales') insertedSales += 1;
        return Promise.resolve({ error: null });
      },
      update: (patch: Record<string, unknown>) => ({
        eq: () => ({
          eq: async () => {
            if (table === 'storefront_orders' && 'delivered_by_name' in patch) {
              return { error: { code: 'PGRST204', message: "Could not find the 'delivered_by_name' column" } };
            }
            return { error: null };
          },
        }),
      }),
    }),
  } as unknown as Parameters<typeof dbUpdateOrderStatusWithDeps>[0]['admin'];

  await dbUpdateOrderStatusWithDeps({
    admin: fallbackAdmin,
    user: ownerA,
    biz,
    orderId: 'ord-suf-1',
    requestedStatus: 'delivered',
    fetchSnapshot: async () => ({ business: biz, orders: [], sales: [] } as unknown as BusinessWorkspaceSnapshot),
  });
  assert.equal(insertedSales, 0, 'Pre-existing suffixed-note sale must prevent duplicate sale creation');
  assert.match(orFilterSeen, /notes\.like\."Online Storefront Order ORD-777888 \(%"/);
});




