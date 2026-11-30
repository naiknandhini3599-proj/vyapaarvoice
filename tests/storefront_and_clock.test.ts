import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import type { User } from '@supabase/supabase-js';
import { createApp } from '../server/app.ts';
import { createMongoRepository } from '../server/db/mongoRepository.ts';
import { ensureMongoCollectionsAndIndexes } from '../server/db/mongodb.ts';
import { InMemoryMongoHarness } from './helpers/inMemoryMongo.ts';
import {
  normalizeStorefrontCardConfig,
  normalizeStorefrontPayload,
} from '../shared/storefront.ts';
import {
  formatDisplayClockTime,
  formatTime24,
  getDialAngleDegrees,
  normalizeTime24,
  parseTime24,
  pointerOffsetToClockValue,
  to12HourParts,
  to24Hour,
} from '../src/utils/clockTime.ts';
import { isReminderDueNow } from '../src/utils/notifications.ts';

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

test('normalizeStorefrontCardConfig initializes safe defaults without clobbering saved preferences', () => {
  const defaulted = normalizeStorefrontCardConfig(undefined, {
    id: 'biz-1',
    name: 'Niddhi Kirana',
    slug: 'niddhi-2b3e16',
    phone: '+91 9800000001',
    location: 'Pune',
  });
  assert.equal(defaulted.allowPickup, true);
  assert.equal(defaulted.allowDelivery, true);
  assert.equal(defaulted.deliveryFee, 0);
  assert.equal(defaulted.publicSlug, 'niddhi-2b3e16');
  assert.equal(defaulted.isPublished, false);

  const preserved = normalizeStorefrontCardConfig(
    {
      allowPickup: false,
      allowDelivery: true,
      deliveryFee: 45,
      isPublished: true,
      publicSlug: 'custom-slug',
    },
    { id: 'biz-1', name: 'Niddhi Kirana' }
  );
  assert.equal(preserved.allowPickup, false);
  assert.equal(preserved.allowDelivery, true);
  assert.equal(preserved.deliveryFee, 45);
  assert.equal(preserved.isPublished, true);
  assert.equal(preserved.publicSlug, 'custom-slug');
});

test('normalizeStorefrontPayload validates malformed responses and backfills missing card cleanly', () => {
  assert.equal(normalizeStorefrontPayload(null), null);
  assert.equal(normalizeStorefrontPayload({}), null);
  assert.equal(normalizeStorefrontPayload({ business: { name: '' } }), null);

  const normalized = normalizeStorefrontPayload(
    {
      business: { name: 'Niddhi Stores', slug: 'niddhi-2b3e16' },
      // Intentionally omit card & products to verify safe defaults
      isPreview: true,
      previewStatus: 'draft',
    },
    'niddhi-2b3e16'
  );
  assert.ok(normalized);
  assert.equal(normalized.card.allowPickup, true);
  assert.equal(normalized.card.allowDelivery, true);
  assert.equal(normalized.card.deliveryFee, 0);
  assert.deepEqual(normalized.products, []);
  assert.equal(normalized.isPreview, true);
  assert.equal(normalized.previewStatus, 'draft');
});

test('Owner private storefront preview works for Draft stores without publishing and enforces tenant isolation', async () => {
  const harness = new InMemoryMongoHarness();
  await ensureMongoCollectionsAndIndexes(harness.getDb());
  const repo = createMongoRepository({
    getDb: async () => harness.getDb(),
    withTransaction: (fn) => harness.withTransaction(fn),
  });

  const owner = makeSupabaseUser(randomUUID(), 'owner@niddhi.test', 'Niddhi Owner');
  const outsider = makeSupabaseUser(randomUUID(), 'outsider@other.test', 'Other Owner');

  await repo.dbCompleteBusinessSetup(owner, {
    businessName: 'Niddhi Store',
    ownerName: 'Niddhi Owner',
    businessType: 'Kirana & General Store',
    businessLocation: 'Pune',
    mobileNumber: '+91 9811111111',
  });
  await repo.dbCompleteBusinessSetup(outsider, {
    businessName: 'Outsider Mart',
    ownerName: 'Other Owner',
    businessType: 'Kirana & General Store',
    businessLocation: 'Mumbai',
    mobileNumber: '+91 9822222222',
  });
  const ownerSnap = await repo.fetchWorkspaceSnapshot(owner);
  const slug = ownerSnap.businessCard?.publicSlug || ownerSnap.business.slug;
  assert.ok(slug);

  // Set custom delivery settings while remaining unpublished (Draft)
  await repo.dbUpsertBusinessCard(
    owner,
    {
      ...ownerSnap.businessCard,
      businessId: ownerSnap.business.id,
      templateId: 'golden-3d',
      primaryColor: '#EA580C',
      accentColor: '#F59E0B',
      isPublished: false,
      isTemporarilyUnavailable: false,
      allowPickup: false,
      allowDelivery: true,
      deliveryFee: 35,
      publicSlug: slug,
    },
    ownerSnap.business.id
  );

  const app = createApp({
    db: repo,
    isDbConfigured: () => true,
    resolveAuth: async (req) => {
      const auth = req.headers.authorization || '';
      if (auth === 'Bearer owner-token') return { user: owner };
      if (auth === 'Bearer outsider-token') return { user: outsider };
      return { user: null, errorCode: 'INVALID_SESSION', errorMessage: 'Invalid token' };
    },
  });

  await withTestServer(app, async (baseUrl) => {
    // 1. Unauthenticated preview must be rejected
    const unauthPreview = await fetch(`${baseUrl}/api/storefront/preview/${encodeURIComponent(slug)}`);
    assert.equal(unauthPreview.status, 401);

    // 2. Public route must keep Draft hidden (503)
    const publicDraft = await fetch(`${baseUrl}/api/public/store/${encodeURIComponent(slug)}`);
    assert.equal(publicDraft.status, 503);

    // 3. Outsider authenticated user must be forbidden (403)
    const outsiderPreview = await fetch(
      `${baseUrl}/api/storefront/preview/${encodeURIComponent(slug)}`,
      { headers: { Authorization: 'Bearer outsider-token' } }
    );
    assert.equal(outsiderPreview.status, 403);

    // 4. Owner receives Draft private preview with 0 products & preserved delivery preferences
    const ownerPreviewRes = await fetch(
      `${baseUrl}/api/storefront/preview/${encodeURIComponent(slug)}`,
      { headers: { Authorization: 'Bearer owner-token' } }
    );
    assert.equal(ownerPreviewRes.status, 200);
    const previewBody = (await ownerPreviewRes.json()) as Record<string, unknown>;
    const normalized = normalizeStorefrontPayload(previewBody, slug);
    assert.ok(normalized);
    assert.equal(normalized.isPreview, true);
    assert.equal(normalized.previewStatus, 'draft');
    assert.equal(normalized.products.length, 0);
    assert.equal(normalized.card.isPublished, false);
    assert.equal(normalized.card.allowPickup, false);
    assert.equal(normalized.card.allowDelivery, true);
    assert.equal(normalized.card.deliveryFee, 35);

    // 5. Confirm preview NEVER auto-published the Draft store
    const publicStillHidden = await fetch(`${baseUrl}/api/public/store/${encodeURIComponent(slug)}`);
    assert.equal(publicStillHidden.status, 503);
  });
});

test('Circular clock time helpers handle 12h/24h conversions, geometry, and reminder due matching', () => {
  assert.deepEqual(parseTime24('19:30'), { hour24: 19, minute: 30 });
  assert.deepEqual(parseTime24('invalid', '08:15'), { hour24: 8, minute: 15 });
  assert.equal(formatTime24(19, 30), '19:30');
  assert.equal(normalizeTime24('9:5', '09:00'), '09:00');
  assert.equal(normalizeTime24('07:05'), '07:05');

  assert.deepEqual(to12HourParts(0), { hour12: 12, meridiem: 'AM' });
  assert.deepEqual(to12HourParts(12), { hour12: 12, meridiem: 'PM' });
  assert.deepEqual(to12HourParts(19), { hour12: 7, meridiem: 'PM' });
  assert.equal(to24Hour(12, 'AM'), 0);
  assert.equal(to24Hour(12, 'PM'), 12);
  assert.equal(to24Hour(7, 'PM'), 19);

  assert.equal(formatDisplayClockTime('19:30', '12h'), '7:30 PM');
  assert.equal(formatDisplayClockTime('19:30', '24h'), '19:30');
  assert.equal(getDialAngleDegrees(3, 'hour', '12h'), 90);
  assert.equal(getDialAngleDegrees(15, 'minute', '12h'), 90);

  // Pointer geometry: top (dx=0, dy=-90), right (dx=90, dy=0), inner bottom (dx=0, dy=40)
  assert.equal(pointerOffsetToClockValue(0, -90, 'hour', '12h', 'AM', 100), 0); // 12 AM
  assert.equal(pointerOffsetToClockValue(0, -90, 'hour', '12h', 'PM', 100), 12); // 12 PM
  assert.equal(pointerOffsetToClockValue(90, 0, 'hour', '12h', 'PM', 100), 15); // 3 PM
  assert.equal(pointerOffsetToClockValue(90, 0, 'hour', '24h', 'AM', 100), 3); // Outer ring 3
  assert.equal(pointerOffsetToClockValue(40, 0, 'hour', '24h', 'AM', 100), 15); // Inner ring 15
  assert.equal(pointerOffsetToClockValue(0, 90, 'minute', '12h', 'AM', 100), 30);

  // Verify due-reminder evaluation matches HH:mm output emitted by CircularClockTimePicker
  const pickedTime = formatTime24(to24Hour(7, 'PM'), 30); // "19:30"
  const reminder = {
    id: 'rem-1',
    businessId: 'biz-1',
    title: 'Call supplier',
    dueDate: '2026-11-30',
    dueTime: pickedTime,
    reminderType: 'payment' as const,
    isCompleted: false,
    createdAt: '2026-11-30T08:00:00.000Z',
  };
  const beforeDue = new Date('2026-11-30T19:29:59').getTime();
  const atDue = new Date('2026-11-30T19:30:01').getTime();
  assert.equal(isReminderDueNow(reminder, beforeDue), false);
  assert.equal(isReminderDueNow(reminder, atDue), true);
});

test('Production CORS, security headers, and health endpoint behave safely behind HTTPS reverse proxy', async () => {
  const prevPublicUrl = process.env.PUBLIC_APP_URL;
  process.env.PUBLIC_APP_URL = 'https://custom-allowed.example.com';

  const app = createApp({
    isDbConfigured: () => false,
  });

  try {
    await withTestServer(app, async (baseUrl) => {
      // Proxy same-origin HTTPS request
      const proxiedRes = await fetch(`${baseUrl}/api/health`, {
        headers: {
          Origin: 'https://shop.vyapaarvoice.in',
          'X-Forwarded-Proto': 'https',
          'X-Forwarded-Host': 'shop.vyapaarvoice.in',
        },
      });
      assert.equal(proxiedRes.status, 200);
      assert.equal(proxiedRes.headers.get('access-control-allow-origin'), 'https://shop.vyapaarvoice.in');
      assert.equal(proxiedRes.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(proxiedRes.headers.get('referrer-policy'), 'strict-origin-when-cross-origin');
      assert.equal(proxiedRes.headers.get('x-powered-by'), null);

      // Configured PUBLIC_APP_URL origin allowed; unknown origin rejected from ACAO header
      const allowedOriginRes = await fetch(`${baseUrl}/api/health`, {
        headers: { Origin: 'https://custom-allowed.example.com' },
      });
      assert.equal(
        allowedOriginRes.headers.get('access-control-allow-origin'),
        'https://custom-allowed.example.com'
      );

      const unknownOriginRes = await fetch(`${baseUrl}/api/health`, {
        headers: { Origin: 'https://evil-untrusted.example.org' },
      });
      assert.equal(unknownOriginRes.headers.get('access-control-allow-origin'), null);
    });
  } finally {
    if (prevPublicUrl === undefined) delete process.env.PUBLIC_APP_URL;
    else process.env.PUBLIC_APP_URL = prevPublicUrl;
  }
});
