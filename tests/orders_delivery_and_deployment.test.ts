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
import { InMemoryMongoHarness } from './helpers/inMemoryMongo.ts';
import { resolvePublicStorefrontOrigin } from '../server/supabase.ts';
import { canTransitionOrderStatus, getNextAllowedStatuses } from '../shared/orders.ts';
import { ApiRequestError, apiFetchJson, isServerStartingHtml } from '../src/lib/api.ts';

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

    // Duplicate delivered -> delivered must fail cleanly
    const duplicateDelivered = await fetch(`${baseUrl}/api/orders/${deliveryOrder.id}/status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-a', 'X-Business-Id': bizA },
      body: JSON.stringify({ status: 'delivered' }),
    });
    assert.equal(duplicateDelivered.status, 400);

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
  });
});

test('Migration 006 SQL safely widens storefront_orders_status_check and preserves sales unique constraint with atomic invoice allocation', () => {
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

  assert.match(sql, /ADD CONSTRAINT storefront_orders_status_check/i);
  assert.match(sql, /ADD CONSTRAINT storefront_orders_payment_status_check/i);
  assert.match(sql, /pg_get_constraintdef\(oid\)\s*!~\*\s*'payment_status'/i);
  assert.match(sql, /CREATE TABLE IF NOT EXISTS public\.order_status_history/i);
  assert.match(sql, /CREATE TABLE IF NOT EXISTS public\.business_invoice_counters/i);
  assert.match(sql, /CREATE OR REPLACE FUNCTION public\.allocate_business_invoice_number/i);
  assert.match(sql, /pg_advisory_xact_lock/i);
  assert.match(sql, /CREATE OR REPLACE FUNCTION public\.update_storefront_order_status_atomic/i);
  assert.match(sql, /FOR UPDATE/i);
  assert.match(sql, /'storefront-order:'\s*\|\|\s*v_order\.id::text/i);
  assert.doesNotMatch(sql, /DROP CONSTRAINT[^\n]*sales_business_id_invoice_number_key/i);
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
});
