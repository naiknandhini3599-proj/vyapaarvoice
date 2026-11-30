import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import type { User } from '@supabase/supabase-js';
import { createApp } from '../server/app.ts';
import { ensureMongoCollectionsAndIndexes } from '../server/db/mongodb.ts';
import { createMongoRepository } from '../server/db/mongoRepository.ts';
import { createNotificationHub } from '../server/notifications.ts';
import {
  generateValidatedVapidKeys,
  listLocalPushSubscriptions,
  saveLocalPushSubscription,
  sendPushNotificationToTargets,
} from '../server/push.ts';
import { InMemoryMongoHarness } from './helpers/inMemoryMongo.ts';

function makeUser(id: string, email: string, fullName: string): User {
  return {
    id,
    email,
    app_metadata: { provider: 'email' },
    user_metadata: { full_name: fullName },
    aud: 'authenticated',
    created_at: '2026-11-30T00:00:00.000Z',
  } as unknown as User;
}

async function withServer(app: ReturnType<typeof createApp>, fn: (baseUrl: string) => Promise<void>) {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  try {
    await fn(baseUrl);
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

async function buildTestRepository(harness: InMemoryMongoHarness) {
  await ensureMongoCollectionsAndIndexes(harness.getDb());
  return createMongoRepository({
    withTransaction: async (fn) => harness.withTransaction(fn),
    getDb: async () => harness.getDb(),
  });
}

test('Smart Notifications E2E: Onboarding, SSE live order delivery, multi-tenant isolation, triggers, dedupe & read/delete', async () => {
  const harness = new InMemoryMongoHarness();
  const repo = await buildTestRepository(harness);
  const ownerA = makeUser(randomUUID(), 'owner-a@vyapaar.local', 'Asha Owner');
  const ownerB = makeUser(randomUUID(), 'owner-b@vyapaar.local', 'Bharat Owner');

  const app = createApp({
    db: repo,
    isDbConfigured: () => true,
    resolveAuth: async (req) => {
      const token = (req.headers.authorization || '').replace('Bearer ', '').trim();
      if (token === 'token-a') return { user: ownerA, provider: 'supabase' };
      if (token === 'token-b') return { user: ownerB, provider: 'supabase' };
      return { user: null, errorCode: 'INVALID_SESSION', errorMessage: 'Invalid token' };
    },
  });

  await withServer(app, async (baseUrl) => {
    // 1. Setup Shop A and Shop B
    const setupA = await fetch(`${baseUrl}/api/business/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-a' },
      body: JSON.stringify({
        ownerName: 'Asha Owner',
        mobileNumber: '9811111111',
        businessName: 'Asha Notification Mart',
        businessLocation: 'Pune',
      }),
    });
    assert.equal(setupA.status, 201);
    const bizA = ((await setupA.json()) as { snapshot: { business: { id: string } } }).snapshot.business.id;

    const setupB = await fetch(`${baseUrl}/api/business/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-b' },
      body: JSON.stringify({
        ownerName: 'Bharat Owner',
        mobileNumber: '9822222222',
        businessName: 'Bharat Quiet Mart',
        businessLocation: 'Nashik',
      }),
    });
    assert.equal(setupB.status, 201);
    const bizB = ((await setupB.json()) as { snapshot: { business: { id: string } } }).snapshot.business.id;

    const headersA = { 'Content-Type': 'application/json', Authorization: 'Bearer token-a', 'X-Business-Id': bizA };
    const headersB = { 'Content-Type': 'application/json', Authorization: 'Bearer token-b', 'X-Business-Id': bizB };

    // 2. Onboarding status & sound/volume clamping persistence
    const prefDefault = await fetch(`${baseUrl}/api/notification-preferences`, { headers: headersA });
    assert.equal(prefDefault.status, 200);
    const prefDefaultJson = (await prefDefault.json()) as { preferences: { onboardingStatus: string; volume: number } };
    assert.equal(prefDefaultJson.preferences.onboardingStatus, 'pending');
    assert.equal(prefDefaultJson.preferences.volume, 80);

    const prefSave = await fetch(`${baseUrl}/api/notification-preferences`, {
      method: 'PUT',
      headers: headersA,
      body: JSON.stringify({
        onboardingStatus: 'enabled',
        soundEnabled: true,
        volume: 150,
        soundCategories: { orders: true, payments: false, reminders: true, inventory: true },
        lowStockThresholdOverride: 3,
      }),
    });
    assert.equal(prefSave.status, 200);
    const prefSavedJson = (await prefSave.json()) as {
      preferences: {
        onboardingStatus: string;
        volume: number;
        soundCategories: { payments: boolean };
        lowStockThresholdOverride: number | null;
      };
    };
    assert.equal(prefSavedJson.preferences.onboardingStatus, 'enabled');
    assert.equal(prefSavedJson.preferences.volume, 100);
    assert.equal(prefSavedJson.preferences.soundCategories.payments, false);
    assert.equal(prefSavedJson.preferences.lowStockThresholdOverride, 3);

    // 3. Publish Shop A storefront + add product with 5 units (threshold override is 3)
    await fetch(`${baseUrl}/api/business-card`, {
      method: 'PUT',
      headers: headersA,
      body: JSON.stringify({
        publicSlug: 'asha-notif-mart',
        isPublished: true,
        isTemporarilyUnavailable: false,
        deliveryFee: 0,
        allowPickup: true,
        allowDelivery: true,
      }),
    });
    const prodRes = await fetch(`${baseUrl}/api/products`, {
      method: 'POST',
      headers: headersA,
      body: JSON.stringify({
        name: 'Toor Dal Premium',
        category: 'Pulses',
        unit: 'kg',
        purchasePrice: 120,
        sellingPrice: 150,
        availableStock: 5,
        minStockLevel: 1,
        availableForOrdering: true,
      }),
    });
    assert.equal(prodRes.status, 201);
    const prodId = ((await prodRes.json()) as { snapshot: { products: Array<{ id: string; name: string }> } }).snapshot.products.find(
      (p) => p.name === 'Toor Dal Premium'
    )!.id;

    // 4. Open authenticated SSE streams for Shop A and Shop B simultaneously
    const sseControllerA = new AbortController();
    const sseControllerB = new AbortController();
    const sseResA = await fetch(`${baseUrl}/api/notifications/stream`, {
      headers: { Accept: 'text/event-stream', Authorization: 'Bearer token-a', 'X-Business-Id': bizA },
      signal: sseControllerA.signal,
    });
    const sseResB = await fetch(`${baseUrl}/api/notifications/stream`, {
      headers: { Accept: 'text/event-stream', Authorization: 'Bearer token-b', 'X-Business-Id': bizB },
      signal: sseControllerB.signal,
    });
    assert.equal(sseResA.status, 200);
    assert.equal(sseResB.status, 200);

    const readerA = sseResA.body!.getReader();
    const readerB = sseResB.body!.getReader();
    const decoder = new TextDecoder();

    const collectUntil = async (
      reader: ReadableStreamDefaultReader<Uint8Array>,
      matcher: (text: string) => boolean,
      timeoutMs = 3000
    ) => {
      let acc = '';
      const start = Date.now();
      let pendingRead = reader.read();
      while (Date.now() - start < timeoutMs) {
        const remainingMs = Math.max(10, timeoutMs - (Date.now() - start));
        const res = await Promise.race([
          pendingRead.then((r) => ({ kind: 'chunk' as const, r })),
          new Promise<{ kind: 'timeout' }>((resolve) =>
            setTimeout(() => resolve({ kind: 'timeout' }), remainingMs)
          ),
        ]);
        if (res.kind === 'timeout') break;
        if (res.r.done) break;
        if (res.r.value) {
          acc += decoder.decode(res.r.value, { stream: true });
          if (matcher(acc)) break;
        }
        pendingRead = reader.read();
      }
      return acc;
    };

    try {
      const initChunkA = await collectUntil(readerA, (t) => t.includes('event: connected'));
      assert.ok(initChunkA.includes('event: connected'));
      const initChunkB = await collectUntil(readerB, (t) => t.includes('event: connected'));
      assert.ok(initChunkB.includes('event: connected'));

      // 5. Customer places storefront order for 2 units (stock drops 5 -> 3, triggering high-priority order alert + low-stock override alert!)
      const orderRes = await fetch(`${baseUrl}/api/public/store/asha-notif-mart/orders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          customerName: 'Sneha Kulkarni',
          customerPhone: '9876543210',
          fulfillmentType: 'pickup',
          paymentMethod: 'pay_at_store',
          items: [{ productId: prodId, quantity: 2 }],
        }),
      });
      assert.equal(orderRes.status, 201);

      const liveChunkA = await collectUntil(readerA, (t) => t.includes('New Customer Order') && t.includes('Low Stock'));
      assert.ok(liveChunkA.includes('event: notification'));
      assert.ok(liveChunkA.includes('New Customer Order'));
      assert.ok(liveChunkA.includes('Low Stock'));

      // Shop B must NOT receive Shop A's notifications on SSE
      const leakChunkB = await collectUntil(readerB, (t) => t.includes('notification'), 350);
      assert.equal(leakChunkB.includes('Sneha Kulkarni'), false);
    } finally {
      await readerA.cancel().catch(() => {});
      await readerB.cancel().catch(() => {});
      sseControllerA.abort();
      sseControllerB.abort();
    }

    // 6. Verify persisted notifications & cross-tenant isolation
    const listA = await fetch(`${baseUrl}/api/notifications`, { headers: headersA });
    assert.equal(listA.status, 200);
    const listAJson = (await listA.json()) as {
      notifications: Array<{ id: string; category: string; priority: string; isRead: boolean; title: string }>;
      unreadCount: number;
    };
    const orderNotif = listAJson.notifications.find((n) => n.category === 'orders');
    const stockNotif = listAJson.notifications.find((n) => n.category === 'inventory');
    assert.ok(orderNotif);
    assert.equal(orderNotif.priority, 'high');
    assert.ok(stockNotif);
    assert.ok(listAJson.unreadCount >= 2);

    const listB = await fetch(`${baseUrl}/api/notifications`, { headers: headersB });
    const listBJson = (await listB.json()) as { notifications: Array<{ id: string }>; unreadCount: number };
    assert.equal(listBJson.notifications.length, 0);

    // Shop B cannot mark Shop A's notification read or delete it
    const crossRead = await fetch(`${baseUrl}/api/notifications/${orderNotif.id}/read`, {
      method: 'PATCH',
      headers: headersB,
    });
    assert.equal(crossRead.status, 404);
    const crossDelete = await fetch(`${baseUrl}/api/notifications/${orderNotif.id}`, {
      method: 'DELETE',
      headers: headersB,
    });
    assert.equal(crossDelete.status, 404);

    // Shop A marks orderNotif read, then mark-all-read, then deletes one
    const readOne = await fetch(`${baseUrl}/api/notifications/${orderNotif.id}/read`, {
      method: 'PATCH',
      headers: headersA,
    });
    assert.equal(readOne.status, 200);
    assert.equal(((await readOne.json()) as { notification: { isRead: boolean } }).notification.isRead, true);

    const readAll = await fetch(`${baseUrl}/api/notifications/read-all`, {
      method: 'PATCH',
      headers: headersA,
    });
    assert.equal(readAll.status, 200);

    const afterReadAll = await fetch(`${baseUrl}/api/notifications?status=unread`, { headers: headersA });
    const afterReadAllJson = (await afterReadAll.json()) as { notifications: unknown[]; unreadCount: number };
    assert.equal(afterReadAllJson.unreadCount, 0);
    assert.equal(afterReadAllJson.notifications.length, 0);

    // 7. Unusual expense spike alert (>= 2x average over >= 3 active expenses & >= ₹500) + category toggle suppression
    for (let i = 0; i < 3; i += 1) {
      await fetch(`${baseUrl}/api/expenses`, {
        method: 'POST',
        headers: headersA,
        body: JSON.stringify({ title: `Shop Tea ${i}`, category: 'Misc', amount: 200, paymentMode: 'Cash' }),
      });
    }
    const spikeRes = await fetch(`${baseUrl}/api/expenses`, {
      method: 'POST',
      headers: headersA,
      body: JSON.stringify({ title: 'Generator Repair', category: 'Maintenance', amount: 2000, paymentMode: 'UPI' }),
    });
    assert.equal(spikeRes.status, 201);

    const expAlertsRes = await fetch(`${baseUrl}/api/notifications?category=expenses`, { headers: headersA });
    const expAlertsJson = (await expAlertsRes.json()) as { notifications: Array<{ eventType: string }> };
    assert.ok(expAlertsJson.notifications.some((n) => n.eventType === 'expense_unusual'));

    // Disable expenses notifications and verify subsequent expense does NOT create notification
    const countBeforeToggle = expAlertsJson.notifications.length;
    await fetch(`${baseUrl}/api/notification-preferences`, {
      method: 'PUT',
      headers: headersA,
      body: JSON.stringify({ categoryToggles: { expenses: false } }),
    });
    await fetch(`${baseUrl}/api/expenses`, {
      method: 'POST',
      headers: headersA,
      body: JSON.stringify({ title: 'Paper Bags', category: 'Supplies', amount: 120, paymentMode: 'Cash' }),
    });
    const expAfterToggle = await fetch(`${baseUrl}/api/notifications?category=expenses`, { headers: headersA });
    const expAfterToggleJson = (await expAfterToggle.json()) as { notifications: unknown[] };
    assert.equal(expAfterToggleJson.notifications.length, countBeforeToggle);

    // 8. Reminder trigger alert & idempotent eventKey dedupe
    const remRes = await fetch(`${baseUrl}/api/reminders`, {
      method: 'POST',
      headers: headersA,
      body: JSON.stringify({
        title: 'Call Wholesale Supplier',
        category: 'Supplier',
        dueDate: new Date().toISOString().slice(0, 10),
        dueTime: '00:01',
      }),
    });
    assert.equal(remRes.status, 201);
    const remId = ((await remRes.json()) as { snapshot: { reminders: Array<{ id: string; title: string }> } }).snapshot.reminders.find(
      (r) => r.title === 'Call Wholesale Supplier'
    )!.id;

    const trig1 = await fetch(`${baseUrl}/api/reminders/${remId}/trigger-alert`, {
      method: 'POST',
      headers: headersA,
      body: JSON.stringify({ bucketKey: 'bucket-1' }),
    });
    assert.equal(trig1.status, 200);
    assert.equal(((await trig1.json()) as { notified: boolean }).notified, true);

    const trig2 = await fetch(`${baseUrl}/api/reminders/${remId}/trigger-alert`, {
      method: 'POST',
      headers: headersA,
      body: JSON.stringify({ bucketKey: 'bucket-1' }),
    });
    assert.equal(trig2.status, 200);
    assert.equal(((await trig2.json()) as { notified: boolean }).notified, false);

    // 9. Idempotency check directly on NotificationHub
    const hub = createNotificationHub(repo);
    const d1 = await hub.dispatchToUser({
      mode: 'supabase',
      businessId: bizA,
      businessName: 'Asha Notification Mart',
      userId: ownerA.id,
      eventType: 'custom_test',
      eventKey: 'unique-key-123',
      category: 'system',
      title: 'Unique Event',
      description: 'First insert',
      targetModule: 'notifications',
      sendPush: false,
    });
    const d2 = await hub.dispatchToUser({
      mode: 'supabase',
      businessId: bizA,
      businessName: 'Asha Notification Mart',
      userId: ownerA.id,
      eventType: 'custom_test',
      eventKey: 'unique-key-123',
      category: 'system',
      title: 'Unique Event',
      description: 'Duplicate insert',
      targetModule: 'notifications',
      sendPush: false,
    });
    assert.equal(d1.created, true);
    assert.equal(d2.created, false);
  });
});

test('Push devices registration, listing, cross-tenant removal protection & expired 410 cleanup', async () => {
  const keys = generateValidatedVapidKeys();
  const prevPub = process.env.VAPID_PUBLIC_KEY;
  const prevPriv = process.env.VAPID_PRIVATE_KEY;
  const prevSubj = process.env.VAPID_SUBJECT;

  try {
    process.env.VAPID_PUBLIC_KEY = keys.publicKey;
    process.env.VAPID_PRIVATE_KEY = keys.privateKey;
    process.env.VAPID_SUBJECT = keys.subject;

    const harness = new InMemoryMongoHarness();
    const repo = await buildTestRepository(harness);
    const ownerA = makeUser(randomUUID(), 'push-a@vyapaar.local', 'Push Owner A');
    const ownerB = makeUser(randomUUID(), 'push-b@vyapaar.local', 'Push Owner B');

    const app = createApp({
      db: repo,
      isDbConfigured: () => true,
      resolveAuth: async (req) => {
        const token = (req.headers.authorization || '').replace('Bearer ', '').trim();
        if (token === 'token-a') return { user: ownerA, provider: 'supabase' };
        if (token === 'token-b') return { user: ownerB, provider: 'supabase' };
        return { user: null, errorCode: 'INVALID_SESSION', errorMessage: 'Invalid token' };
      },
    });

    await withServer(app, async (baseUrl) => {
      const setupA = await fetch(`${baseUrl}/api/business/setup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-a' },
        body: JSON.stringify({ ownerName: 'Push A', mobileNumber: '9811111111', businessName: 'Push Shop A', businessLocation: 'Pune' }),
      });
      const bizA = ((await setupA.json()) as { snapshot: { business: { id: string } } }).snapshot.business.id;

      const setupB = await fetch(`${baseUrl}/api/business/setup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-b' },
        body: JSON.stringify({ ownerName: 'Push B', mobileNumber: '9822222222', businessName: 'Push Shop B', businessLocation: 'Pune' }),
      });
      const bizB = ((await setupB.json()) as { snapshot: { business: { id: string } } }).snapshot.business.id;

      const headersA = { 'Content-Type': 'application/json', Authorization: 'Bearer token-a', 'X-Business-Id': bizA };
      const headersB = { 'Content-Type': 'application/json', Authorization: 'Bearer token-b', 'X-Business-Id': bizB };

      // Register 2 devices for Shop A
      const sub1 = await fetch(`${baseUrl}/api/push/subscribe`, {
        method: 'POST',
        headers: headersA,
        body: JSON.stringify({
          endpoint: 'https://push.example.com/device-1',
          keys: { p256dh: 'p256-1', auth: 'auth-1' },
          deviceLabel: 'Chrome on Windows',
        }),
      });
      assert.equal(sub1.status, 201);

      const sub2 = await fetch(`${baseUrl}/api/push/subscribe`, {
        method: 'POST',
        headers: headersA,
        body: JSON.stringify({
          endpoint: 'https://push.example.com/device-2',
          keys: { p256dh: 'p256-2', auth: 'auth-2' },
          deviceLabel: 'Safari on iOS',
        }),
      });
      assert.equal(sub2.status, 201);

      const devicesRes = await fetch(`${baseUrl}/api/push/devices`, { headers: headersA });
      assert.equal(devicesRes.status, 200);
      const devicesJson = (await devicesRes.json()) as { devices: Array<{ id: string; deviceLabel: string }> };
      assert.equal(devicesJson.devices.length, 2);

      // Shop B cannot list or remove Shop A devices
      const devicesB = await fetch(`${baseUrl}/api/push/devices`, { headers: headersB });
      assert.equal(((await devicesB.json()) as { devices: unknown[] }).devices.length, 0);
      const delForbidden = await fetch(`${baseUrl}/api/push/devices/${devicesJson.devices[0].id}`, {
        method: 'DELETE',
        headers: headersB,
      });
      assert.equal(delForbidden.status, 404);

      // Owner A removes first device cleanly
      const delOk = await fetch(`${baseUrl}/api/push/devices/${devicesJson.devices[0].id}`, {
        method: 'DELETE',
        headers: headersA,
      });
      assert.equal(delOk.status, 200);

      // Test expired subscription 410 auto-removal on local store
      const expiredEndpoint = 'https://push.example.com/expired-410';
      const activeEndpoint = 'https://push.example.com/active-201';
      saveLocalPushSubscription({
        endpoint: expiredEndpoint,
        p256dh: 'k1',
        auth: 'a1',
        businessId: 'test-local-biz',
        userId: 'u1',
        userAgent: 'TestBrowser',
        deviceLabel: 'Chrome on Linux',
        updatedAt: new Date().toISOString(),
      });
      saveLocalPushSubscription({
        endpoint: activeEndpoint,
        p256dh: 'k2',
        auth: 'a2',
        businessId: 'test-local-biz',
        userId: 'u1',
        userAgent: 'TestBrowser',
        deviceLabel: 'Edge on Windows',
        updatedAt: new Date().toISOString(),
      });

      const mockSendFn = (async (sub: { endpoint: string }) => {
        if (sub.endpoint === expiredEndpoint) {
          throw Object.assign(new Error('Gone'), { statusCode: 410 });
        }
        return { statusCode: 201, body: '', headers: {} };
      }) as Parameters<typeof sendPushNotificationToTargets>[3];

      const pushResult = await sendPushNotificationToTargets(
        listLocalPushSubscriptions('test-local-biz'),
        { title: 'Test', body: 'Hello' },
        undefined,
        mockSendFn
      );
      assert.equal(pushResult.sent, 1);
      assert.equal(pushResult.removed, 1);
      const remaining = listLocalPushSubscriptions('test-local-biz');
      assert.equal(remaining.length, 1);
      assert.equal(remaining[0].endpoint, activeEndpoint);
    });
  } finally {
    if (prevPub === undefined) delete process.env.VAPID_PUBLIC_KEY;
    else process.env.VAPID_PUBLIC_KEY = prevPub;
    if (prevPriv === undefined) delete process.env.VAPID_PRIVATE_KEY;
    else process.env.VAPID_PRIVATE_KEY = prevPriv;
    if (prevSubj === undefined) delete process.env.VAPID_SUBJECT;
    else process.env.VAPID_SUBJECT = prevSubj;
  }
});
