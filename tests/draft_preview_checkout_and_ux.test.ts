import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { User } from '@supabase/supabase-js';
import {
  buildDraftPreviewTestOrder,
  clearPreviewTestOrders,
  findPreviewTestOrder,
  isPreviewTestOrder,
  isPreviewTestOrderCode,
  loadPreviewTestOrders,
  savePreviewTestOrder,
  validateStorefrontCheckoutInput,
  type PreviewStorageLike,
} from '../shared/storefrontPreviewOrder.ts';
import { createApp } from '../server/app.ts';
import { createMongoRepository } from '../server/db/mongoRepository.ts';
import { ensureMongoCollectionsAndIndexes } from '../server/db/mongodb.ts';
import { InMemoryMongoHarness } from './helpers/inMemoryMongo.ts';

function makeMemoryStorage(): PreviewStorageLike {
  const map = new Map<string, string>();
  return {
    getItem(key: string) {
      return map.has(key) ? map.get(key)! : null;
    },
    setItem(key: string, value: string) {
      map.set(key, value);
    },
    removeItem(key: string) {
      map.delete(key);
    },
  };
}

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

test('Draft preview checkout validation matches live checkout field rules', () => {
  assert.match(
    validateStorefrontCheckoutInput({
      itemCount: 0,
      customerName: 'Asha',
      customerPhone: '9820011223',
      fulfillmentType: 'pickup',
    }) || '',
    /add at least one/i
  );

  assert.match(
    validateStorefrontCheckoutInput({
      itemCount: 1,
      customerName: 'A',
      customerPhone: '9820011223',
      fulfillmentType: 'pickup',
    }) || '',
    /full name/i
  );

  assert.match(
    validateStorefrontCheckoutInput({
      itemCount: 1,
      customerName: 'Ramesh Patil',
      customerPhone: '123',
      fulfillmentType: 'pickup',
    }) || '',
    /mobile number/i
  );

  assert.match(
    validateStorefrontCheckoutInput({
      itemCount: 1,
      customerName: 'Ramesh Patil',
      customerPhone: '9820011223',
      customerEmail: 'bad-email',
      fulfillmentType: 'pickup',
    }) || '',
    /email address/i
  );

  assert.match(
    validateStorefrontCheckoutInput({
      itemCount: 1,
      customerName: 'Ramesh Patil',
      customerPhone: '9820011223',
      fulfillmentType: 'delivery',
      customerAddress: 'ab',
    }) || '',
    /delivery address/i
  );

  assert.equal(
    validateStorefrontCheckoutInput({
      itemCount: 2,
      customerName: 'Ramesh Patil',
      customerPhone: '9820011223',
      customerEmail: 'ramesh@example.com',
      fulfillmentType: 'delivery',
      customerAddress: 'Flat 12, MG Road, Pune',
      allowDelivery: true,
    }),
    null
  );
});

test('buildDraftPreviewTestOrder and session storage stay isolated per storefront slug', () => {
  const mem = makeMemoryStorage();

  const pickupOrder = buildDraftPreviewTestOrder({
    slug: 'kirana-draft-shop',
    businessId: 'biz_1',
    customerName: 'Neha Kulkarni',
    customerPhone: '9876543210',
    fulfillmentType: 'pickup',
    paymentMethod: 'pay_at_store',
    deliveryFee: 40,
    notes: 'Pack gently',
    items: [
      {
        productId: 'prod_rice',
        productName: 'Basmati Rice',
        quantity: 2,
        unit: 'kg',
        unitPrice: 120,
        lineTotal: 240,
      },
    ],
    randomSuffix: '882104',
  });

  assert.equal(pickupOrder.orderCode, 'TEST-ORD-882104');
  assert.equal(isPreviewTestOrderCode(pickupOrder.orderCode), true);
  assert.equal(isPreviewTestOrder(pickupOrder), true);
  assert.equal(pickupOrder.subtotalAmount, 240);
  assert.equal(pickupOrder.deliveryFee, 0);
  assert.equal(pickupOrder.totalAmount, 240);
  assert.equal(pickupOrder.saleId, null);
  assert.match(pickupOrder.statusHistory?.[0]?.note || '', /not written to live database/i);

  const deliveryOrder = buildDraftPreviewTestOrder({
    slug: 'kirana-draft-shop',
    businessId: 'biz_1',
    customerName: 'Neha Kulkarni',
    customerPhone: '9876543210',
    customerAddress: 'Shop 4, FC Road, Pune',
    fulfillmentType: 'delivery',
    paymentMethod: 'cash_on_delivery',
    deliveryFee: 35,
    items: [
      {
        productId: 'prod_oil',
        productName: 'Groundnut Oil',
        quantity: 1,
        unit: 'ltr',
        unitPrice: 195,
        lineTotal: 195,
      },
    ],
    randomSuffix: '991233',
  });

  assert.equal(deliveryOrder.orderCode, 'TEST-ORD-991233');
  assert.equal(deliveryOrder.subtotalAmount, 195);
  assert.equal(deliveryOrder.deliveryFee, 35);
  assert.equal(deliveryOrder.totalAmount, 230);

  savePreviewTestOrder('kirana-draft-shop', pickupOrder, mem);
  savePreviewTestOrder('kirana-draft-shop', deliveryOrder, mem);

  assert.equal(loadPreviewTestOrders('kirana-draft-shop', mem).length, 2);
  assert.equal(loadPreviewTestOrders('other-shop', mem).length, 0);

  const byPhone = findPreviewTestOrder('kirana-draft-shop', 'TEST-ORD-882104', '3210', undefined, mem);
  assert.equal(byPhone?.id, pickupOrder.id);

  const wrongPhone = findPreviewTestOrder('kirana-draft-shop', 'TEST-ORD-882104', '9999', undefined, mem);
  assert.equal(wrongPhone, null);

  const byToken = findPreviewTestOrder(
    'kirana-draft-shop',
    'TEST-ORD-991233',
    '',
    deliveryOrder.trackingToken,
    mem
  );
  assert.equal(byToken?.id, deliveryOrder.id);

  clearPreviewTestOrders('kirana-draft-shop', mem);
  assert.equal(loadPreviewTestOrders('kirana-draft-shop', mem).length, 0);
});

test('Draft storefront remains private & blocks live orders while owner preview works, then live checkout works once published', async () => {
  const harness = new InMemoryMongoHarness();
  await ensureMongoCollectionsAndIndexes(harness.getDb());
  const mongoRepo = createMongoRepository({
    getDb: async () => harness.getDb(),
    withTransaction: (fn) => harness.withTransaction(fn),
  });

  const owner = makeSupabaseUser('owner-preview-1', 'owner-preview@vyapaarvoice.in', 'Meena Shah');
  const app = createApp({
    db: mongoRepo,
    isDbConfigured: () => true,
    resolveAuth: async (req) => {
      const token = (req.headers.authorization || '').replace('Bearer ', '').trim();
      if (token === 'tok-owner') return { user: owner, provider: 'supabase' };
      return null;
    },
  });

  await withTestServer(app, async (baseUrl) => {
    const setupRes = await fetch(`${baseUrl}/api/business/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-owner' },
      body: JSON.stringify({
        ownerName: 'Meena Shah',
        mobileNumber: '9811122334',
        businessName: 'Meena Dry Fruits',
        businessType: 'Grocery',
        businessLocation: 'Surat',
        preferredLanguage: 'en',
      }),
    });
    assert.equal(setupRes.status, 201);
    const bizId = ((await setupRes.json()) as { snapshot: { business: { id: string } } }).snapshot.business.id;

    const prodRes = await fetch(`${baseUrl}/api/products`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-owner', 'X-Business-Id': bizId },
      body: JSON.stringify({
        name: 'California Almonds 500g',
        category: 'Dry Fruits',
        sellingPrice: 450,
        purchasePrice: 360,
        availableStock: 12,
        unit: 'pack',
      }),
    });
    assert.equal(prodRes.status, 201);
    const prodId = (
      (await prodRes.json()) as { snapshot: { products: Array<{ id: string }> } }
    ).snapshot.products[0].id;

    const slug = 'meena-dry-fruits-draft';
    const saveDraftRes = await fetch(`${baseUrl}/api/business-card`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-owner', 'X-Business-Id': bizId },
      body: JSON.stringify({
        publicSlug: slug,
        storeTitle: 'Meena Dry Fruits',
        isPublished: false,
        allowPickup: true,
        allowDelivery: true,
        deliveryFee: 30,
      }),
    });
    assert.equal(saveDraftRes.status, 200);

    // 1. Public customer access and public checkout remain blocked while in Draft
    const publicStoreRes = await fetch(`${baseUrl}/api/public/store/${slug}`);
    assert.equal(publicStoreRes.status, 503);

    const blockedOrderRes = await fetch(`${baseUrl}/api/public/store/${slug}/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        customerName: 'Sneha',
        customerPhone: '9800011223',
        fulfillmentType: 'pickup',
        paymentMethod: 'pay_at_store',
        items: [{ productId: prodId, quantity: 2 }],
      }),
    });
    assert.equal(blockedOrderRes.status, 503);

    // 2. Owner Preview endpoint loads full draft payload for isolated client-side Test Checkout
    const ownerPreviewRes = await fetch(`${baseUrl}/api/storefront/preview/${slug}`, {
      headers: { Authorization: 'Bearer tok-owner', 'X-Business-Id': bizId },
    });
    assert.equal(ownerPreviewRes.status, 200);
    const previewJson = (await ownerPreviewRes.json()) as {
      isPreview?: boolean;
      card: { isPublished: boolean };
      products: Array<{ id: string; availableStock: number }>;
    };
    assert.equal(previewJson.isPreview, true);
    assert.equal(previewJson.card.isPublished, false);
    assert.equal(previewJson.products[0].availableStock, 12);

    // Verify zero real orders, zero sales, and full stock intact
    const ordersWhileDraftRes = await fetch(`${baseUrl}/api/orders`, {
      headers: { Authorization: 'Bearer tok-owner', 'X-Business-Id': bizId },
    });
    const ordersWhileDraft = (await ordersWhileDraftRes.json()) as { orders: unknown[] };
    assert.equal(ordersWhileDraft.orders.length, 0);

    // 3. Publishing enables genuine live customer orders
    const publishRes = await fetch(`${baseUrl}/api/business-card`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-owner', 'X-Business-Id': bizId },
      body: JSON.stringify({
        publicSlug: slug,
        storeTitle: 'Meena Dry Fruits',
        isPublished: true,
        allowPickup: true,
        allowDelivery: true,
        deliveryFee: 30,
      }),
    });
    assert.equal(publishRes.status, 200);

    const liveOrderRes = await fetch(`${baseUrl}/api/public/store/${slug}/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        customerName: 'Kiran Desai',
        customerPhone: '9822334455',
        fulfillmentType: 'delivery',
        customerAddress: '201, Parle Point, Surat',
        paymentMethod: 'cash_on_delivery',
        items: [{ productId: prodId, quantity: 2 }],
      }),
    });
    assert.equal(liveOrderRes.status, 201);
    const liveOrderJson = (await liveOrderRes.json()) as {
      order: { orderCode: string; totalAmount: number; trackingToken?: string };
    };
    assert.match(liveOrderJson.order.orderCode, /^ORD-/);
    assert.equal(liveOrderJson.order.totalAmount, 930);

    const trackRes = await fetch(
      `${baseUrl}/api/public/store/${slug}/orders/${encodeURIComponent(liveOrderJson.order.orderCode)}?token=${encodeURIComponent(liveOrderJson.order.trackingToken || '')}`
    );
    assert.equal(trackRes.status, 200);
  });
});
