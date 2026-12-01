import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import zlib from 'node:zlib';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import type { User } from '@supabase/supabase-js';
import { createApp, extractIdempotencyKey } from '../server/app.ts';
import {
  buildProductImageGallery,
  resolveProductPrimaryImage,
} from '../shared/productImageCatalog.ts';
import {
  DatabaseBackendConfigError,
  getDatabaseBackendSafe,
  resolveDatabaseBackend,
} from '../server/db/backend.ts';
import {
  getActiveRepository,
  getRepositoryForBackend,
  isActiveDatabaseConfigured,
  mapDatabaseAvailabilityError,
} from '../server/db/index.ts';
import {
  checkMongoHealth,
  closeMongoConnection,
  ensureMongoCollectionsAndIndexes,
  MONGO_COLLECTIONS,
  MongoConfigError,
  MongoUnavailableError,
  withMongoTransaction,
} from '../server/db/mongodb.ts';
import {
  createMongoRepository,
  ForbiddenBusinessError as MongoForbiddenBusinessError,
} from '../server/db/mongoRepository.ts';
import { ForbiddenBusinessError as PgForbiddenBusinessError } from '../server/db.ts';
import {
  clearPublicUrlReachabilityCache,
  clearSystemDiagnosticsCache,
  getSystemDiagnostics,
  isPublicStorefrontOrigin,
  resolvePublicStorefrontOrigin,
  verifyPublicStorefrontReachability,
} from '../server/supabase.ts';
import { isPublicHttpsOrigin, isTemporaryPreviewOrigin } from '../src/lib/authHelpers.ts';
import { InMemoryMongoHarness } from './helpers/inMemoryMongo.ts';

function makeSupabaseUser(id: string, email: string, fullName = 'Test Owner'): User {
  return {
    id,
    email,
    app_metadata: { provider: 'email' },
    user_metadata: { full_name: fullName },
    aud: 'authenticated',
    created_at: '2026-11-29T00:00:00.000Z',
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

test('Database backend switch defaults cleanly to postgres and switches safely to mongodb', () => {
  const prevBackend = process.env.DB_BACKEND;
  try {
    delete process.env.DB_BACKEND;
    assert.equal(resolveDatabaseBackend(), 'postgres');
    assert.equal(resolveDatabaseBackend(''), 'postgres');
    assert.equal(resolveDatabaseBackend('postgres'), 'postgres');
    assert.equal(resolveDatabaseBackend('PostgreSQL'), 'postgres');
    assert.equal(resolveDatabaseBackend('mongodb'), 'mongodb');
    assert.equal(resolveDatabaseBackend('MONGO'), 'mongodb');

    assert.throws(() => resolveDatabaseBackend('mysql'), DatabaseBackendConfigError);
    const safeInvalid = getDatabaseBackendSafe('invalid_db');
    assert.equal(safeInvalid.backend, 'postgres');
    assert.ok(safeInvalid.error instanceof DatabaseBackendConfigError);
    assert.equal(safeInvalid.error.statusCode, 503);

    // Repository router strictly selects one backend (never dual-writes)
    const pgRepo = getRepositoryForBackend('postgres');
    const mongoRepo = getRepositoryForBackend('mongodb');
    assert.notEqual(pgRepo.dbCreateSale, mongoRepo.dbCreateSale);

    process.env.DB_BACKEND = 'postgres';
    assert.equal(getActiveRepository().dbCreateSale, pgRepo.dbCreateSale);
    process.env.DB_BACKEND = 'mongodb';
    assert.equal(getActiveRepository().dbCreateSale, mongoRepo.dbCreateSale);
  } finally {
    if (prevBackend === undefined) delete process.env.DB_BACKEND;
    else process.env.DB_BACKEND = prevBackend;
  }
});

test('isActiveDatabaseConfigured inspects active backend independently', () => {
  const prevUri = process.env.MONGODB_URI;
  const prevSupaUrl = process.env.SUPABASE_URL;
  const prevSupaKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  try {
    process.env.MONGODB_URI = 'mongodb+srv://user:pass@cluster.example.mongodb.net/vyapaarvoice';
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    assert.equal(isActiveDatabaseConfigured('mongodb'), true);
    assert.equal(isActiveDatabaseConfigured('postgres'), false);

    delete process.env.MONGODB_URI;
    assert.equal(isActiveDatabaseConfigured('mongodb'), false);
  } finally {
    if (prevUri === undefined) delete process.env.MONGODB_URI;
    else process.env.MONGODB_URI = prevUri;
    if (prevSupaUrl === undefined) delete process.env.SUPABASE_URL;
    else process.env.SUPABASE_URL = prevSupaUrl;
    if (prevSupaKey === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    else process.env.SUPABASE_SERVICE_ROLE_KEY = prevSupaKey;
  }
});

test('Error mapping cleanly maps MongoDB config/availability, backend errors, and PG schema errors to 503', () => {
  const cfg = mapDatabaseAvailabilityError(new MongoConfigError());
  assert.equal(cfg?.statusCode, 503);
  assert.equal(cfg?.code, 'MONGODB_NOT_CONFIGURED');

  const unavail = mapDatabaseAvailabilityError(new MongoUnavailableError('Atlas unreachable'));
  assert.equal(unavail?.statusCode, 503);
  assert.equal(unavail?.code, 'MONGODB_UNAVAILABLE');

  const driverErr = Object.assign(new Error('Server selection timed out'), {
    name: 'MongoServerSelectionError',
  });
  const driverMapped = mapDatabaseAvailabilityError(driverErr);
  assert.equal(driverMapped?.statusCode, 503);
  assert.equal(driverMapped?.code, 'MONGODB_UNAVAILABLE');

  const backendErr = mapDatabaseAvailabilityError(new DatabaseBackendConfigError('bad'));
  assert.equal(backendErr?.statusCode, 503);
  assert.equal(backendErr?.code, 'INVALID_DB_BACKEND');

  const pgSchemaErr = mapDatabaseAvailabilityError(new Error('Could not find the table public.sales in schema cache'));
  assert.equal(pgSchemaErr?.statusCode, 503);
  assert.equal(pgSchemaErr?.code, 'SCHEMA_NOT_READY');

  // Business domain errors must NOT be masked as 503
  assert.equal(mapDatabaseAvailabilityError(new Error('Insufficient stock for Basmati Rice')), null);
});

test('getSystemDiagnostics and HTTP /api/health & /api/diagnostics follow active DB_BACKEND while preserving Supabase Auth', async () => {
  const prevUrl = process.env.SUPABASE_URL;
  const prevAnon = process.env.SUPABASE_ANON_KEY;
  const prevSvc = process.env.SUPABASE_SERVICE_ROLE_KEY;
  try {
    process.env.SUPABASE_URL = 'https://demo-auth.supabase.co';
    process.env.SUPABASE_ANON_KEY = 'anon-key-placeholder';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'service-role-placeholder';

    // 1. PostgreSQL backend diagnostics (schema ready)
    const pgDiag = await getSystemDiagnostics({
      dbBackendRaw: 'postgres',
      checkPostgresSchema: async () => ({ ready: true, missingTables: [] }),
      checkSupabaseAuth: async () => ({ reachable: true, googleEnabled: true }),
    });
    assert.equal(pgDiag.activeDatabaseBackend, 'postgres');
    assert.equal(pgDiag.databaseReady, true);
    assert.equal(pgDiag.supabaseSchemaReady, true);
    assert.equal(pgDiag.supabaseAuthReachable, true);
    assert.equal(pgDiag.googleAuthEnabled, true);
    assert.equal(pgDiag.mongodb, undefined);

    // 2. MongoDB backend diagnostics (connected)
    const mongoHealthyDiag = await getSystemDiagnostics({
      dbBackendRaw: 'mongodb',
      checkPostgresSchema: async () => {
        throw new Error('Should not query PostgreSQL schema tables when DB_BACKEND=mongodb');
      },
      checkMongo: async () => ({
        configured: true,
        connected: true,
        dbName: 'vyapaarvoice',
        latencyMs: 12,
        collectionsCount: 22,
      }),
      checkSupabaseAuth: async () => ({ reachable: true, googleEnabled: true }),
    });
    assert.equal(mongoHealthyDiag.activeDatabaseBackend, 'mongodb');
    assert.equal(mongoHealthyDiag.databaseReady, true);
    assert.equal(mongoHealthyDiag.supabaseSchemaReady, true);
    assert.equal(mongoHealthyDiag.supabaseAuthReachable, true);
    assert.equal(mongoHealthyDiag.googleAuthEnabled, true);
    assert.equal(mongoHealthyDiag.mongodb?.connected, true);
    assert.equal(mongoHealthyDiag.mongodb?.collectionsCount, 22);

    // 3. MongoDB backend diagnostics (unavailable -> /api/health returns 503, /api/diagnostics returns 200)
    const mongoDownDiag = await getSystemDiagnostics({
      dbBackendRaw: 'mongodb',
      checkMongo: async () => ({
        configured: true,
        connected: false,
        dbName: 'vyapaarvoice',
        error: 'ECONNREFUSED',
      }),
      checkSupabaseAuth: async () => ({ reachable: true, googleEnabled: true }),
    });
    assert.equal(mongoDownDiag.activeDatabaseBackend, 'mongodb');
    assert.equal(mongoDownDiag.databaseReady, false);
    assert.equal(mongoDownDiag.schemaError, 'ECONNREFUSED');

    const appDown = createApp({ getDiagnostics: async () => mongoDownDiag });
    await withTestServer(appDown, async (baseUrl) => {
      const healthRes = await fetch(`${baseUrl}/api/health`);
      assert.equal(healthRes.status, 503);
      const healthJson = (await healthRes.json()) as { status: string; databaseBackend: string };
      assert.equal(healthJson.status, 'unavailable');
      assert.equal(healthJson.databaseBackend, 'mongodb');

      const diagRes = await fetch(`${baseUrl}/api/diagnostics`);
      assert.equal(diagRes.status, 200);
      const diagJson = (await diagRes.json()) as { databaseReady: boolean; mongodb?: { connected: boolean } };
      assert.equal(diagJson.databaseReady, false);
      assert.equal(diagJson.mongodb?.connected, false);
    });

    const appHealthy = createApp({ getDiagnostics: async () => mongoHealthyDiag });
    await withTestServer(appHealthy, async (baseUrl) => {
      const healthRes = await fetch(`${baseUrl}/api/health`);
      assert.equal(healthRes.status, 200);
      const healthJson = (await healthRes.json()) as { status: string; databaseBackend: string };
      assert.equal(healthJson.status, 'ok');
      assert.equal(healthJson.databaseBackend, 'mongodb');
    });
  } finally {
    if (prevUrl === undefined) delete process.env.SUPABASE_URL;
    else process.env.SUPABASE_URL = prevUrl;
    if (prevAnon === undefined) delete process.env.SUPABASE_ANON_KEY;
    else process.env.SUPABASE_ANON_KEY = prevAnon;
    if (prevSvc === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    else process.env.SUPABASE_SERVICE_ROLE_KEY = prevSvc;
  }
});

test('HTTP route integration: Idempotency-Key forwarding across all mutation routes & 401/403/503 status codes', async () => {
  const harness = new InMemoryMongoHarness();
  await ensureMongoCollectionsAndIndexes(harness.getDb());
  const mongoRepo = createMongoRepository({
    getDb: async () => harness.getDb(),
    withTransaction: (fn) => harness.withTransaction(fn),
  });

  const owner = makeSupabaseUser('11111111-1111-4111-8111-111111111111', 'owner@kirana.in', 'Rajesh');
  const otherUser = makeSupabaseUser('22222222-2222-4222-8222-222222222222', 'other@kirana.in', 'Other');

  let throwErrorOnFetch: unknown = null;
  const wrappedRepo = {
    ...mongoRepo,
    async fetchWorkspaceSnapshot(user: User, reqBizId?: string) {
      if (throwErrorOnFetch) throw throwErrorOnFetch;
      return mongoRepo.fetchWorkspaceSnapshot(user, reqBizId);
    },
  };

  process.env.ADMIN_SUPPORT_PASSCODE = 'test-passcode-123';
  const app = createApp({
    db: wrappedRepo,
    isDbConfigured: () => true,
    resolveAuth: async (req) => {
      const token = (req.headers.authorization || '').replace('Bearer ', '').trim();
      if (token === 'valid-owner-token') return { user: owner, provider: 'supabase' };
      if (token === 'valid-other-token') return { user: otherUser, provider: 'supabase' };
      return { user: null, errorCode: 'INVALID_SESSION', errorMessage: 'Invalid or expired token.' };
    },
  });

  try {
    await withTestServer(app, async (baseUrl) => {
      // 1. 401 Auth Required & 401 Invalid Session
      const noAuthRes = await fetch(`${baseUrl}/api/workspace`);
      assert.equal(noAuthRes.status, 401);
      const noAuthJson = (await noAuthRes.json()) as { code: string };
      assert.equal(noAuthJson.code, 'AUTH_REQUIRED');

      const badAuthRes = await fetch(`${baseUrl}/api/workspace`, {
        headers: { Authorization: 'Bearer expired-token' },
      });
      assert.equal(badAuthRes.status, 401);
      const badAuthJson = (await badAuthRes.json()) as { code: string };
      assert.equal(badAuthJson.code, 'INVALID_SESSION');

      // 2. Onboarding & setup for owner and otherUser
      const setupOwner = await fetch(`${baseUrl}/api/business/setup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-owner-token' },
        body: JSON.stringify({
          ownerName: 'Rajesh Sharma',
          mobileNumber: '9823000001',
          businessName: 'Sharma Kirana',
          businessLocation: 'Pune',
        }),
      });
      assert.equal(setupOwner.status, 201);
      const ownerSnap = ((await setupOwner.json()) as { snapshot: { business: { id: string } } }).snapshot;
      const bizId = ownerSnap.business.id;

      await fetch(`${baseUrl}/api/business/setup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-other-token' },
        body: JSON.stringify({
          ownerName: 'Other Owner',
          mobileNumber: '9823000002',
          businessName: 'Other Store',
          businessLocation: 'Mumbai',
        }),
      });

      // 3. 403 Forbidden Business Access when otherUser supplies owner's X-Business-Id
      const forbiddenRes = await fetch(`${baseUrl}/api/workspace`, {
        headers: {
          Authorization: 'Bearer valid-other-token',
          'X-Business-Id': bizId,
        },
      });
      assert.equal(forbiddenRes.status, 403);
      const forbiddenJson = (await forbiddenRes.json()) as { code: string };
      assert.equal(forbiddenJson.code, 'FORBIDDEN_BUSINESS_ACCESS');

      // Verify PG ForbiddenBusinessError & Mongo ForbiddenBusinessError both map to 403
      throwErrorOnFetch = new PgForbiddenBusinessError('PG Forbidden');
      const pgForbRes = await fetch(`${baseUrl}/api/workspace`, {
        headers: { Authorization: 'Bearer valid-owner-token' },
      });
      assert.equal(pgForbRes.status, 403);

      throwErrorOnFetch = new MongoForbiddenBusinessError('Mongo Forbidden');
      const mongoForbRes = await fetch(`${baseUrl}/api/workspace`, {
        headers: { Authorization: 'Bearer valid-owner-token' },
      });
      assert.equal(mongoForbRes.status, 403);

      // 4. 503 mapping for MongoConfigError, MongoUnavailableError & DatabaseBackendConfigError
      throwErrorOnFetch = new MongoConfigError();
      const cfg503 = await fetch(`${baseUrl}/api/workspace`, {
        headers: { Authorization: 'Bearer valid-owner-token' },
      });
      assert.equal(cfg503.status, 503);
      assert.equal(((await cfg503.json()) as { code: string }).code, 'MONGODB_NOT_CONFIGURED');

      throwErrorOnFetch = new MongoUnavailableError('Primary stepped down');
      const unavail503 = await fetch(`${baseUrl}/api/workspace`, {
        headers: { Authorization: 'Bearer valid-owner-token' },
      });
      assert.equal(unavail503.status, 503);
      assert.equal(((await unavail503.json()) as { code: string }).code, 'MONGODB_UNAVAILABLE');

      throwErrorOnFetch = new DatabaseBackendConfigError('bogus');
      const backend503 = await fetch(`${baseUrl}/api/workspace`, {
        headers: { Authorization: 'Bearer valid-owner-token' },
      });
      assert.equal(backend503.status, 503);
      assert.equal(((await backend503.json()) as { code: string }).code, 'INVALID_DB_BACKEND');
      throwErrorOnFetch = null;

      // 5. Create product, publish storefront card, and test Idempotency-Key forwarding end-to-end
      const prodRes = await fetch(`${baseUrl}/api/products`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer valid-owner-token',
          'X-Business-Id': bizId,
        },
        body: JSON.stringify({
          name: 'Indrayani Rice',
          unit: 'kg',
          purchasePrice: 55,
          sellingPrice: 70,
          availableStock: 50,
          showInStorefront: true,
        }),
      });
      assert.equal(prodRes.status, 201);
      const prodData = (await prodRes.json()) as { snapshot: { products: Array<{ id: string }> } };
      const prodId = prodData.snapshot.products[0].id;

      await fetch(`${baseUrl}/api/business-card`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer valid-owner-token',
          'X-Business-Id': bizId,
        },
        body: JSON.stringify({ publicSlug: 'sharma-idemp-store', isPublished: true }),
      });

      // 5a. POST /api/sales with Idempotency-Key header replayed twice -> single sale & single stock deduction
      const saleBody = {
        customerName: 'Suresh Kale',
        paymentMode: 'Udhaar',
        items: [{ productId: prodId, productName: 'Indrayani Rice', quantity: 2, unitPrice: 70 }],
      };
      const sale1 = await fetch(`${baseUrl}/api/sales`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer valid-owner-token',
          'X-Business-Id': bizId,
          'Idempotency-Key': 'http-sale-idem-001',
        },
        body: JSON.stringify(saleBody),
      });
      assert.equal(sale1.status, 201);
      const sale2 = await fetch(`${baseUrl}/api/sales`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer valid-owner-token',
          'X-Business-Id': bizId,
          'Idempotency-Key': 'http-sale-idem-001',
        },
        body: JSON.stringify(saleBody),
      });
      assert.equal(sale2.status, 201);
      const sale2Json = (await sale2.json()) as {
        snapshot: {
          sales: Array<{ id: string; items: Array<{ id: string }> }>;
          products: Array<{ availableStock: number }>;
          customers: Array<{ id: string; outstandingBalance: number }>;
        };
      };
      assert.equal(sale2Json.snapshot.sales.length, 1);
      assert.equal(sale2Json.snapshot.products[0].availableStock, 48);
      const saleId = sale2Json.snapshot.sales[0].id;
      const saleItemId = sale2Json.snapshot.sales[0].items[0].id;
      const custId = sale2Json.snapshot.customers[0].id;

      // 5b. POST /api/sales/:id/return with Idempotency-Key header replayed twice -> single return
      for (let i = 0; i < 2; i++) {
        const retRes = await fetch(`${baseUrl}/api/sales/${saleId}/return`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer valid-owner-token',
            'X-Business-Id': bizId,
            'Idempotency-Key': 'http-return-idem-001',
          },
          body: JSON.stringify({
            saleItemId,
            returnedQuantity: 1,
            refundMode: 'Cash',
            reason: 'Damaged pack',
          }),
        });
        assert.equal(retRes.status, 201);
      }

      // 5c. POST /api/expenses with Idempotency-Key header replayed twice -> single expense
      for (let i = 0; i < 2; i++) {
        const expRes = await fetch(`${baseUrl}/api/expenses`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer valid-owner-token',
            'X-Business-Id': bizId,
            'Idempotency-Key': 'http-exp-idem-001',
          },
          body: JSON.stringify({ title: 'Shop Tea', amount: 120, paymentMode: 'Cash' }),
        });
        assert.equal(expRes.status, 201);
      }

      // 5d. POST /api/credit with Idempotency-Key header replayed twice -> single credit entry
      for (let i = 0; i < 2; i++) {
        const crRes = await fetch(`${baseUrl}/api/credit`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer valid-owner-token',
            'X-Business-Id': bizId,
            'Idempotency-Key': 'http-credit-idem-001',
          },
          body: JSON.stringify({ customerId: custId, customerName: 'Suresh Kale', amount: 100 }),
        });
        assert.equal(crRes.status, 201);
      }

      // 5e. POST /api/payments with Idempotency-Key header replayed twice -> single payment
      for (let i = 0; i < 2; i++) {
        const payRes = await fetch(`${baseUrl}/api/payments`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer valid-owner-token',
            'X-Business-Id': bizId,
            'Idempotency-Key': 'http-pay-idem-001',
          },
          body: JSON.stringify({ customerId: custId, amount: 60, paymentMode: 'UPI' }),
        });
        assert.equal(payRes.status, 201);
      }

      // 5f. POST /api/public/store/:slug/orders with Idempotency-Key header replayed twice -> single order
      for (let i = 0; i < 2; i++) {
        const ordRes = await fetch(`${baseUrl}/api/public/store/sharma-idemp-store/orders`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Idempotency-Key': 'http-store-order-idem-001',
          },
          body: JSON.stringify({
            customerName: 'Online Buyer',
            customerPhone: '9876543210',
            fulfillmentType: 'pickup',
            paymentMethod: 'cash_on_pickup',
            items: [{ productId: prodId, quantity: 3 }],
          }),
        });
        assert.equal(ordRes.status, 201);
      }

      // Verify final aggregated workspace state reflects strictly 1 of each deduplicated mutation!
      const finalWs = await fetch(`${baseUrl}/api/workspace`, {
        headers: { Authorization: 'Bearer valid-owner-token', 'X-Business-Id': bizId },
      });
      assert.equal(finalWs.status, 200);
      const wsJson = (await finalWs.json()) as {
        snapshot: {
          sales: unknown[];
          salesReturns: unknown[];
          expenses: unknown[];
          creditTransactions: unknown[];
          payments: unknown[];
          orders: unknown[];
          products: Array<{ availableStock: number }>;
          customers: Array<{ outstandingBalance: number }>;
        };
      };
      assert.equal(wsJson.snapshot.sales.length, 1);
      assert.equal(wsJson.snapshot.salesReturns.length, 1);
      assert.equal(wsJson.snapshot.expenses.length, 1);
      // 1 from Udhaar sale + 1 from /api/credit
      assert.equal(wsJson.snapshot.creditTransactions.length, 2);
      // 1 incoming + 1 outgoing refund from sales return
      assert.equal(wsJson.snapshot.payments.length, 2);
      assert.equal(wsJson.snapshot.orders.length, 1);
      // Stock: 50 - 2 (sale) + 1 (return) - 3 (storefront order) = 46
      assert.equal(wsJson.snapshot.products[0].availableStock, 46);
      // Customer balance: 140 (sale) + 100 (credit) - 60 (payment) = 180
      assert.equal(wsJson.snapshot.customers[0].outstandingBalance, 180);

      // 6. Admin Support Inbox routes work with MongoDB via isDbConfiguredFn
      const fbRes = await fetch(`${baseUrl}/api/feedback`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-owner-token', 'X-Business-Id': bizId },
        body: JSON.stringify({ title: 'Dark mode request', description: 'Please add high-contrast theme' }),
      });
      assert.equal(fbRes.status, 201);

      const loginAdmin = await fetch(`${baseUrl}/api/admin/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ passcode: 'test-passcode-123' }),
      });
      assert.equal(loginAdmin.status, 200);
      const { adminToken } = (await loginAdmin.json()) as { adminToken: string };

      const ticketsRes = await fetch(`${baseUrl}/api/admin/support`, {
        headers: { 'X-Admin-Token': adminToken },
      });
      assert.equal(ticketsRes.status, 200);
      const ticketsJson = (await ticketsRes.json()) as { tickets: Array<{ id: string; kind: string; title: string }> };
      const fbTicket = ticketsJson.tickets.find((t) => t.title === 'Dark mode request');
      assert.ok(fbTicket);

      const patchTicket = await fetch(`${baseUrl}/api/admin/support/feedback/${fbTicket.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'X-Admin-Token': adminToken },
        body: JSON.stringify({ status: 'In Progress', adminResponse: 'Scheduled for next release' }),
      });
      assert.equal(patchTicket.status, 200);
    });
  } finally {
    delete process.env.ADMIN_SUPPORT_PASSCODE;
  }
});

test('extractIdempotencyKey handles body precedence, header string/array, and trimming', () => {
  const reqHeaderOnly = { headers: { 'idempotency-key': '  hdr-key-123  ' } } as unknown as Parameters<
    typeof extractIdempotencyKey
  >[0];
  assert.equal(extractIdempotencyKey(reqHeaderOnly, {}), 'hdr-key-123');
  assert.equal(extractIdempotencyKey(reqHeaderOnly, { idempotencyKey: '  body-key-456 ' }), 'body-key-456');

  const reqEmpty = { headers: {} } as unknown as Parameters<typeof extractIdempotencyKey>[0];
  assert.equal(extractIdempotencyKey(reqEmpty, {}), undefined);
});

test('In-memory transaction rollback guarantees zero partial writes when multi-document transaction aborts', async () => {
  const harness = new InMemoryMongoHarness();
  await ensureMongoCollectionsAndIndexes(harness.getDb());

  const auditCol = harness.getDb().collection(MONGO_COLLECTIONS.audit_logs);
  const probeId = `tx-probe-${randomUUID()}`;

  await assert.rejects(
    () =>
      harness.withTransaction(async ({ db, session }) => {
        await db.collection(MONGO_COLLECTIONS.audit_logs).insertOne(
          {
            id: probeId,
            businessId: 'biz-tx-test',
            entityType: 'test',
            action: 'rollback_probe',
            createdAt: new Date().toISOString(),
          },
          { session }
        );
        throw new Error('INTENTIONAL_TX_ROLLBACK');
      }),
    /INTENTIONAL_TX_ROLLBACK/
  );

  assert.equal(await auditCol.countDocuments({ id: probeId }), 0);
});

test('Live MongoDB Atlas transaction rollback & graceful closeMongoConnection cleanup (when MONGODB_URI is configured)', async (t) => {
  if (!process.env.MONGODB_URI) {
    t.skip('MONGODB_URI is not configured in this environment; live MongoDB Atlas rollback check skipped.');
    return;
  }

  const probeId = `live-rollback-probe-${randomUUID()}`;
  const healthBefore = await checkMongoHealth();
  assert.equal(healthBefore.connected, true);

  await assert.rejects(
    () =>
      withMongoTransaction(async ({ db, session }) => {
        const auditCol = db.collection(MONGO_COLLECTIONS.audit_logs);
        await auditCol.insertOne(
          {
            id: probeId,
            businessId: '__tx_rollback_test__',
            actorSupabaseUserId: null,
            entityType: 'system_probe',
            entityId: probeId,
            action: 'pre_cutover_tx_rollback_test',
            createdAt: new Date().toISOString(),
          },
          { session }
        );
        const insideTx = await auditCol.findOne({ id: probeId }, { session });
        assert.ok(insideTx, 'Probe document should exist inside uncommitted transaction session');
        throw new Error('INTENTIONAL_ATLAS_ROLLBACK_TEST');
      }),
    /INTENTIONAL_ATLAS_ROLLBACK_TEST/
  );

  // Confirm zero persisted writes after transaction abort
  await withMongoTransaction(async ({ db, session }) => {
    const countAfter = await db.collection(MONGO_COLLECTIONS.audit_logs).countDocuments({ id: probeId }, { session });
    assert.equal(countAfter, 0);
  });

  await closeMongoConnection();
  // Calling closeMongoConnection twice is safely idempotent
  await closeMongoConnection();
});

test('Mini Store, Digital Card, Image Upload, Multi-Shop Isolation & Order Lifecycle Integration', async () => {
  const harness = new InMemoryMongoHarness();
  await ensureMongoCollectionsAndIndexes(harness.getDb());
  const mongoRepo = createMongoRepository({
    getDb: async () => harness.getDb(),
    withTransaction: (fn) => harness.withTransaction(fn),
  });

  const shopAOwner = makeSupabaseUser('aaaa1111-1111-4111-8111-111111111111', 'shopa@kirana.in', 'Shop A Owner');
  const shopBOwner = makeSupabaseUser('bbbb2222-2222-4222-8222-222222222222', 'shopb@kirana.in', 'Shop B Owner');

  const app = createApp({
    db: mongoRepo,
    isDbConfigured: () => true,
    resolveAuth: async (req) => {
      const token = (req.headers.authorization || '').replace('Bearer ', '').trim();
      if (token === 'token-a') return { user: shopAOwner, provider: 'supabase' };
      if (token === 'token-b') return { user: shopBOwner, provider: 'supabase' };
      return { user: null, errorCode: 'INVALID_SESSION', errorMessage: 'Invalid token' };
    },
  });

  await withTestServer(app, async (baseUrl) => {
    // 1. Setup Shop A and Shop B separately
    const setupA = await fetch(`${baseUrl}/api/business/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-a' },
      body: JSON.stringify({
        ownerName: 'Asha Traders',
        mobileNumber: '9811111111',
        businessName: 'Asha Mart',
        businessLocation: 'Pune',
      }),
    });
    assert.equal(setupA.status, 201);
    const bizA = ((await setupA.json()) as { snapshot: { business: { id: string } } }).snapshot.business.id;

    const setupB = await fetch(`${baseUrl}/api/business/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-b' },
      body: JSON.stringify({
        ownerName: 'Bharat Dairy',
        mobileNumber: '9822222222',
        businessName: 'Bharat Dairy',
        businessLocation: 'Nashik',
      }),
    });
    assert.equal(setupB.status, 201);
    const bizB = ((await setupB.json()) as { snapshot: { business: { id: string } } }).snapshot.business.id;

    // 2. Storage upload checks (1x1 PNG valid, SVG rejected 400, >2MB rejected 413, cross-tenant delete 403)
    const tinyPngBase64 =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=';
    const upOk = await fetch(`${baseUrl}/api/storage/upload`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-a', 'X-Business-Id': bizA },
      body: JSON.stringify({ kind: 'product', mimeType: 'image/png', fileBase64: tinyPngBase64, fileName: 'item.png' }),
    });
    assert.equal(upOk.status, 201);
    const upOkJson = (await upOk.json()) as { url: string; path: string };
    assert.ok(upOkJson.url.startsWith('/api/storage/file/'));

    const upSvg = await fetch(`${baseUrl}/api/storage/upload`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-a', 'X-Business-Id': bizA },
      body: JSON.stringify({
        kind: 'logo',
        mimeType: 'image/svg+xml',
        fileBase64: Buffer.from('<svg></svg>').toString('base64'),
      }),
    });
    assert.equal(upSvg.status, 400);

    const bigBuffer = Buffer.alloc(2 * 1024 * 1024 + 64, 1);
    const upTooBig = await fetch(`${baseUrl}/api/storage/upload`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-a', 'X-Business-Id': bizA },
      body: JSON.stringify({ kind: 'product', mimeType: 'image/jpeg', fileBase64: bigBuffer.toString('base64') }),
    });
    assert.equal(upTooBig.status, 413);

    // Cross-tenant delete by Shop B on Shop A asset -> 403
    const delForbidden = await fetch(`${baseUrl}/api/storage/asset`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-b', 'X-Business-Id': bizB },
      body: JSON.stringify({ url: upOkJson.url }),
    });
    assert.equal(delForbidden.status, 403);

    // Fetch uploaded asset then owner deletes it cleanly
    const assetFetch = await fetch(`${baseUrl}${upOkJson.url}`);
    assert.equal(assetFetch.status, 200);
    const delOwner = await fetch(`${baseUrl}/api/storage/asset`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-a', 'X-Business-Id': bizA },
      body: JSON.stringify({ url: upOkJson.url }),
    });
    assert.equal(delOwner.status, 200);

    // 3. Publish Shop A & Shop B cards with distinct slugs and deliveryFee
    const cardA = await fetch(`${baseUrl}/api/business-card`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-a', 'X-Business-Id': bizA },
      body: JSON.stringify({
        publicSlug: 'asha-mart-pune',
        isPublished: true,
        isTemporarilyUnavailable: false,
        deliveryFee: 30,
        whatsappNumber: '9811111111',
        openingHours: '8:00 AM - 9:00 PM',
        allowPickup: true,
        allowDelivery: true,
      }),
    });
    assert.equal(cardA.status, 200);
    const cardB = await fetch(`${baseUrl}/api/business-card`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-b', 'X-Business-Id': bizB },
      body: JSON.stringify({
        publicSlug: 'bharat-dairy-nashik',
        isPublished: true,
        deliveryFee: 20,
      }),
    });
    assert.equal(cardB.status, 200);

    // Add orderable product (stock 1) and view-only (availableForOrdering: false) product in Shop A
    const prodA1Res = await fetch(`${baseUrl}/api/products`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-a', 'X-Business-Id': bizA },
      body: JSON.stringify({
        name: 'Indrayani Rice',
        category: 'Grains & Staples',
        unit: 'kg',
        purchasePrice: 60,
        sellingPrice: 80,
        originalPrice: 95,
        availableStock: 1,
        availableForOrdering: true,
      }),
    });
    const prodA1Id = ((await prodA1Res.json()) as { snapshot: { products: Array<{ id: string; name: string }> } }).snapshot.products.find(
      (p) => p.name === 'Indrayani Rice'
    )!.id;

    const prodAViewOnlyRes = await fetch(`${baseUrl}/api/products`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-a', 'X-Business-Id': bizA },
      body: JSON.stringify({
        name: 'Store Only Oil',
        category: 'Cooking Oil',
        unit: 'ltr',
        sellingPrice: 150,
        availableStock: 5,
        availableForOrdering: false,
      }),
    });
    const prodAViewOnlyId = ((await prodAViewOnlyRes.json()) as {
      snapshot: { products: Array<{ id: string; name: string }> };
    }).snapshot.products.find((p) => p.name === 'Store Only Oil')!.id;

    // Add distinct product to Shop B
    await fetch(`${baseUrl}/api/products`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-b', 'X-Business-Id': bizB },
      body: JSON.stringify({
        name: 'Fresh Paneer',
        category: 'Dairy',
        unit: 'pkt',
        sellingPrice: 90,
        availableStock: 10,
      }),
    });

    // 4. Verify Multi-shop isolation & 404 unknown store
    const missingStore = await fetch(`${baseUrl}/api/public/store/non-existent-shop-xyz`);
    assert.equal(missingStore.status, 404);

    const storeA = await fetch(`${baseUrl}/api/public/store/asha-mart-pune`);
    assert.equal(storeA.status, 200);
    const storeAJson = (await storeA.json()) as { products: Array<{ name: string }> };
    assert.equal(storeAJson.products.some((p) => p.name === 'Indrayani Rice'), true);
    assert.equal(storeAJson.products.some((p) => p.name === 'Fresh Paneer'), false);

    // 5. Temporarily Unavailable returns 503 with business contact, then restore
    await fetch(`${baseUrl}/api/business-card`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-a', 'X-Business-Id': bizA },
      body: JSON.stringify({ isTemporarilyUnavailable: true }),
    });
    const pausedRes = await fetch(`${baseUrl}/api/public/store/asha-mart-pune`);
    assert.equal(pausedRes.status, 503);
    const pausedJson = (await pausedRes.json()) as { unavailable: boolean; business: { phone: string } };
    assert.equal(pausedJson.unavailable, true);
    assert.equal(pausedJson.business.phone, '9811111111');

    await fetch(`${baseUrl}/api/business-card`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-a', 'X-Business-Id': bizA },
      body: JSON.stringify({ isTemporarilyUnavailable: false }),
    });

    // 6. Reject ordering item with availableForOrdering: false
    const viewOnlyOrderRes = await fetch(`${baseUrl}/api/public/store/asha-mart-pune/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        customerName: 'Kiran',
        customerPhone: '9800000001',
        fulfillmentType: 'pickup',
        paymentMethod: 'pay_at_store',
        items: [{ productId: prodAViewOnlyId, quantity: 1 }],
      }),
    });
    assert.equal(viewOnlyOrderRes.status, 400);

    // 7. Concurrent checkout race condition on last 1 unit: only 1 succeeds, 1 fails cleanly
    const [race1, race2] = await Promise.all([
      fetch(`${baseUrl}/api/public/store/asha-mart-pune/orders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          customerName: 'Buyer One',
          customerPhone: '9812345670',
          customerAddress: '12 MG Road',
          landmark: 'Near Metro',
          fulfillmentType: 'delivery',
          paymentMethod: 'cash_on_delivery',
          items: [{ productId: prodA1Id, quantity: 1 }],
        }),
      }),
      fetch(`${baseUrl}/api/public/store/asha-mart-pune/orders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          customerName: 'Buyer Two',
          customerPhone: '9812345679',
          customerAddress: '14 MG Road',
          fulfillmentType: 'delivery',
          paymentMethod: 'cash_on_delivery',
          items: [{ productId: prodA1Id, quantity: 1 }],
        }),
      }),
    ]);
    const statuses = [race1.status, race2.status].sort((a, b) => a - b);
    assert.deepEqual(statuses, [201, 400]);

    const winningOrderJson = (await (race1.status === 201 ? race1 : race2).json()) as {
      order: {
        id: string;
        orderCode: string;
        subtotalAmount: number;
        deliveryFee: number;
        totalAmount: number;
        trackingToken: string;
      };
    };
    const winningOrder = winningOrderJson.order;
    assert.equal(winningOrder.subtotalAmount, 80);
    assert.equal(winningOrder.deliveryFee, 30);
    assert.equal(winningOrder.totalAmount, 110);
    assert.ok(winningOrder.trackingToken.length >= 16);

    // 8. Public order tracking isolation: wrong phone 404, valid token 200, Shop B cannot fetch Shop A order
    const wrongTrack = await fetch(
      `${baseUrl}/api/public/store/asha-mart-pune/orders/${winningOrder.orderCode}?phone=0000`
    );
    assert.equal(wrongTrack.status, 404);
    const otherShopTrack = await fetch(
      `${baseUrl}/api/public/store/bharat-dairy-nashik/orders/${winningOrder.orderCode}?token=${winningOrder.trackingToken}`
    );
    assert.equal(otherShopTrack.status, 404);
    const okTrack = await fetch(
      `${baseUrl}/api/public/store/asha-mart-pune/orders/${winningOrder.orderCode}?token=${winningOrder.trackingToken}`
    );
    assert.equal(okTrack.status, 200);

    // 9. Delivery workflow transitions: pending -> accepted -> preparing -> ready -> out_for_delivery -> delivered without double stock deduction
    for (const [nextStatus, note] of [
      ['accepted', 'Accepted by shopkeeper'],
      ['preparing', 'Packing rice'],
      ['ready', 'Packed and ready for dispatch'],
      ['out_for_delivery', 'Rider dispatched'],
    ] as const) {
      const stepRes = await fetch(`${baseUrl}/api/orders/${winningOrder.id}/status`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-a', 'X-Business-Id': bizA },
        body: JSON.stringify({ status: nextStatus, note }),
      });
      assert.equal(stepRes.status, 200);
    }

    const toDone = await fetch(`${baseUrl}/api/orders/${winningOrder.id}/status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-a', 'X-Business-Id': bizA },
      body: JSON.stringify({ status: 'delivered', note: 'Delivered & paid cash' }),
    });
    assert.equal(toDone.status, 200);
    const donePayload = (await toDone.json()) as {
      order: {
        id: string;
        status: string;
        paymentStatus: string;
        deliveredAt?: string | null;
      };
      snapshot: {
        sales: Array<{ netAmount: number }>;
        products: Array<{ id: string; availableStock: number }>;
      };
    };
    assert.equal(donePayload.order.status, 'delivered');
    assert.equal(donePayload.order.paymentStatus, 'paid');
    assert.ok(donePayload.order.deliveredAt);
    const doneSnap = donePayload.snapshot;
    // Delivery total (80 + 30 = 110) recorded cleanly; rice stock remains 0 (not -1!)
    assert.equal(doneSnap.sales.length, 1);
    assert.equal(doneSnap.sales[0].netAmount, 110);
    assert.equal(doneSnap.products.find((p) => p.id === prodA1Id)?.availableStock, 0);

    // Finalized order cannot be mutated to another status, while retrying identical delivered status is idempotent
    const mutateFinal = await fetch(`${baseUrl}/api/orders/${winningOrder.id}/status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-a', 'X-Business-Id': bizA },
      body: JSON.stringify({ status: 'cancelled' }),
    });
    assert.equal(mutateFinal.status, 400);

    const repeatDelivered = await fetch(`${baseUrl}/api/orders/${winningOrder.id}/status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-a', 'X-Business-Id': bizA },
      body: JSON.stringify({ status: 'delivered' }),
    });
    assert.equal(repeatDelivered.status, 200);
    const repeatPayload = (await repeatDelivered.json()) as {
      order: { id: string; status: string; saleId?: string | null };
      snapshot: { sales: Array<{ id: string }>; payments: Array<{ id: string }> };
    };
    assert.equal(repeatPayload.order.status, 'delivered');
    assert.equal(repeatPayload.snapshot.sales.length, 1);
    assert.equal(repeatPayload.snapshot.payments.length, 1);
  });
});

test('Part 13: Product image-assist, card cover/socials persistence, imageSource tracking & preview URL guard', async () => {
  // 1. Temporary Preview vs Stable Public Domain Origin detection
  assert.equal(isTemporaryPreviewOrigin('http://localhost:3000'), true);
  assert.equal(isTemporaryPreviewOrigin('http://127.0.0.1:3000'), true);
  assert.equal(isTemporaryPreviewOrigin('https://ais-dev-abc123.us-west1.run.app'), true);
  assert.equal(isTemporaryPreviewOrigin('https://aistudio.google.com/apps'), true);
  assert.equal(isTemporaryPreviewOrigin('https://mykirana.in'), false);
  assert.equal(isTemporaryPreviewOrigin('https://shop.vyapaarvoice.com'), false);

  const harness = new InMemoryMongoHarness();
  const mongoRepo = createMongoRepository({
    getDb: async () => harness.getDb(),
    withTransaction: (fn) => harness.withTransaction(fn),
  });
  const owner = makeSupabaseUser('cccc3333-3333-4333-8333-333333333333', 'part13@kirana.in', 'Part 13 Owner');

  const app = createApp({
    db: mongoRepo,
    isDbConfigured: () => true,
    resolveAuth: async (req) => {
      const token = (req.headers.authorization || '').replace('Bearer ', '').trim();
      if (token === 'token-p13') return { user: owner, provider: 'supabase' };
      return { user: null, errorCode: 'INVALID_SESSION', errorMessage: 'Invalid token' };
    },
  });

  await withTestServer(app, async (baseUrl) => {
    const setupRes = await fetch(`${baseUrl}/api/business/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-p13' },
      body: JSON.stringify({
        ownerName: 'Ramesh Kirana',
        mobileNumber: '9833333333',
        businessName: 'Ramesh Supermart',
        businessLocation: 'Jaipur',
      }),
    });
    assert.equal(setupRes.status, 201);
    const bizId = ((await setupRes.json()) as { snapshot: { business: { id: string } } }).snapshot.business.id;

    // 2. POST /api/products/image-assist auth check (401), validation check (400), and curated library match
    const unauthAssist = await fetch(`${baseUrl}/api/products/image-assist`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ productName: 'Basmati Rice' }),
    });
    assert.equal(unauthAssist.status, 401);

    const blankAssist = await fetch(`${baseUrl}/api/products/image-assist`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-p13', 'X-Business-Id': bizId },
      body: JSON.stringify({ productName: '   ' }),
    });
    assert.equal(blankAssist.status, 400);

    const riceAssistRes = await fetch(`${baseUrl}/api/products/image-assist`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-p13', 'X-Business-Id': bizId },
      body: JSON.stringify({ productName: 'Basmati Rice 5kg', category: 'Grains', useAi: false }),
    });
    assert.equal(riceAssistRes.status, 200);
    const riceAssist = (await riceAssistRes.json()) as {
      suggestion: { imageUrl: string; imageSource: string };
      library: Array<{ id: string; imageUrl: string }>;
      disclaimer: string;
    };
    assert.equal(riceAssist.suggestion.imageUrl, '/product-library/rice.svg');
    assert.equal(riceAssist.suggestion.imageSource, 'library');
    assert.equal(riceAssist.library.length, 16);
    assert.ok(riceAssist.disclaimer.toLowerCase().includes('illustrative'));

    // 3. Cover upload via /api/storage/upload (kind: 'cover') + card coverImageUrl & social links persistence
    const tinyPngBase64 =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=';
    const coverUpload = await fetch(`${baseUrl}/api/storage/upload`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-p13', 'X-Business-Id': bizId },
      body: JSON.stringify({ kind: 'cover', mimeType: 'image/png', fileBase64: tinyPngBase64, fileName: 'banner.png' }),
    });
    assert.equal(coverUpload.status, 201);
    const coverUrl = ((await coverUpload.json()) as { url: string }).url;

    const cardPut = await fetch(`${baseUrl}/api/business-card`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-p13', 'X-Business-Id': bizId },
      body: JSON.stringify({
        publicSlug: 'ramesh-supermart-jaipur',
        isPublished: true,
        coverImageUrl: coverUrl,
        instagramUrl: 'https://instagram.com/rameshsupermart',
        facebookUrl: 'https://facebook.com/rameshsupermart',
      }),
    });
    assert.equal(cardPut.status, 200);
    const cardPutSnap = ((await cardPut.json()) as {
      snapshot: {
        businessCard: {
          coverImageUrl?: string;
          instagramUrl?: string;
          facebookUrl?: string;
        };
      };
    }).snapshot;
    assert.equal(cardPutSnap.businessCard.coverImageUrl, coverUrl);
    assert.equal(cardPutSnap.businessCard.instagramUrl, 'https://instagram.com/rameshsupermart');
    assert.equal(cardPutSnap.businessCard.facebookUrl, 'https://facebook.com/rameshsupermart');

    // 4. Persist product with imageSource: 'library' and product with uploaded imageUrl
    const libProdRes = await fetch(`${baseUrl}/api/products`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-p13', 'X-Business-Id': bizId },
      body: JSON.stringify({
        name: 'Royal Basmati Rice',
        category: 'Grains & Staples',
        unit: 'kg',
        sellingPrice: 120,
        availableStock: 10,
        imageUrl: '/product-library/rice.svg',
        imageSource: 'library',
        showInStorefront: true,
      }),
    });
    assert.equal(libProdRes.status, 201);

    const upProdRes = await fetch(`${baseUrl}/api/products`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-p13', 'X-Business-Id': bizId },
      body: JSON.stringify({
        name: 'Pure Farm Honey',
        category: 'Grains & Staples',
        unit: 'jar',
        sellingPrice: 250,
        availableStock: 6,
        imageUrl: coverUrl,
        imageSource: 'uploaded',
        showInStorefront: true,
      }),
    });
    assert.equal(upProdRes.status, 201);

    // 5. Public storefront response reflects coverImageUrl, social links, and imageSource flags
    const storeRes = await fetch(`${baseUrl}/api/public/store/ramesh-supermart-jaipur`);
    assert.equal(storeRes.status, 200);
    const storeJson = (await storeRes.json()) as {
      card: { coverImageUrl?: string; instagramUrl?: string; facebookUrl?: string };
      products: Array<{ name: string; imageUrl?: string; imageSource?: string }>;
    };
    assert.equal(storeJson.card.coverImageUrl, coverUrl);
    assert.equal(storeJson.card.instagramUrl, 'https://instagram.com/rameshsupermart');
    assert.equal(storeJson.card.facebookUrl, 'https://facebook.com/rameshsupermart');
    const savedRice = storeJson.products.find((p) => p.name === 'Royal Basmati Rice');
    const savedHoney = storeJson.products.find((p) => p.name === 'Pure Farm Honey');
    assert.equal(savedRice?.imageSource, 'library');
    assert.equal(savedRice?.imageUrl, '/product-library/rice.svg');
    assert.equal(savedHoney?.imageSource, 'uploaded');
    assert.equal(savedHoney?.imageUrl, coverUrl);
  });
});

test('Public storefront origin guard rejects preview/local/private URLs and /api/public/url-status verifies external HTTPS access', async () => {
  // Reject localhost, private LAN IPs, ais-dev, ais-pre, and HTTP for public QR codes
  assert.equal(isTemporaryPreviewOrigin('https://ais-pre-abc123.asia-northeast1.run.app'), true);
  assert.equal(isTemporaryPreviewOrigin('http://192.168.1.45:3000'), true);
  assert.equal(isTemporaryPreviewOrigin('http://10.0.0.12:3000'), true);
  assert.equal(isTemporaryPreviewOrigin('http://172.16.4.8:3000'), true);
  assert.equal(isPublicHttpsOrigin('http://mykirana.in'), false);
  assert.equal(isPublicHttpsOrigin('https://ais-dev-abc123.asia-northeast1.run.app'), false);
  assert.equal(isPublicHttpsOrigin('https://ais-pre-abc123.asia-northeast1.run.app'), false);
  assert.equal(isPublicHttpsOrigin('https://vyapaarvoice.example.run.app'), true);

  assert.equal(isPublicStorefrontOrigin('https://ais-pre-abc123.asia-northeast1.run.app'), false);
  assert.equal(isPublicStorefrontOrigin('https://192.168.1.10'), false);
  assert.equal(isPublicStorefrontOrigin('https://vyapaarvoice.example.run.app'), true);

  const origPublicAppUrl = process.env.PUBLIC_APP_URL;
  const origAppUrl = process.env.APP_URL;
  try {
    clearPublicUrlReachabilityCache();
    process.env.PUBLIC_APP_URL = 'https://ais-pre-xyz.asia-northeast1.run.app';
    process.env.APP_URL = 'https://ais-dev-xyz.asia-northeast1.run.app';

    const rejectedPreview = resolvePublicStorefrontOrigin();
    assert.equal(rejectedPreview.isPublicHost, false);
    assert.equal(rejectedPreview.url, '');
    assert.match(rejectedPreview.reason, /require Google AI Studio login/i);

    const previewReachability = await verifyPublicStorefrontReachability();
    assert.equal(previewReachability.externallyAccessible, false);
    assert.equal(previewReachability.publicAppUrl, '');

    // When PUBLIC_APP_URL is a real HTTPS domain behind an auth redirect (302 -> __cookie_check), mark inaccessible
    process.env.PUBLIC_APP_URL = 'https://gated.vyapaarvoice.example';
    const gatedResult = await verifyPublicStorefrontReachability(undefined, {
      bypassCache: true,
      fetchFn: (async () =>
        new Response('', {
          status: 302,
          headers: { location: '/__cookie_check.html?return_url=https%3A%2F%2Fgated.vyapaarvoice.example' },
        })) as unknown as typeof fetch,
    });
    assert.equal(gatedResult.isPublicHost, true);
    assert.equal(gatedResult.externallyAccessible, false);
    assert.match(gatedResult.reason, /authentication gate/i);

    // When PUBLIC_APP_URL serves VyapaarVoice /api/health directly with 200 OK JSON, mark externally accessible
    process.env.PUBLIC_APP_URL = 'https://shop-prod.vyapaarvoice.example';
    const okResult = await verifyPublicStorefrontReachability(undefined, {
      bypassCache: true,
      fetchFn: (async () =>
        new Response(JSON.stringify({ status: 'ok', service: 'vyapaarvoice' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })) as unknown as typeof fetch,
    });
    assert.equal(okResult.isPublicHost, true);
    assert.equal(okResult.externallyAccessible, true);
    assert.equal(okResult.publicAppUrl, 'https://shop-prod.vyapaarvoice.example');

    // Verify HTTP /api/public-config and /api/public/url-status integration
    const app = createApp({
      isDbConfigured: () => true,
      probePublicUrl: async () => okResult,
    });
    await withTestServer(app, async (baseUrl) => {
      const cfgRes = await fetch(`${baseUrl}/api/public-config`);
      assert.equal(cfgRes.status, 200);
      const cfgJson = (await cfgRes.json()) as { publicAppUrl?: string; publicUrlSource?: string };
      assert.equal(cfgJson.publicAppUrl, 'https://shop-prod.vyapaarvoice.example');
      assert.equal(cfgJson.publicUrlSource, 'PUBLIC_APP_URL');

      const stRes = await fetch(`${baseUrl}/api/public/url-status?refresh=1`);
      assert.equal(stRes.status, 200);
      const stJson = (await stRes.json()) as {
        publicAppUrl?: string;
        externallyAccessible?: boolean;
      };
      assert.equal(stJson.publicAppUrl, 'https://shop-prod.vyapaarvoice.example');
      assert.equal(stJson.externallyAccessible, true);
    });
  } finally {
    clearPublicUrlReachabilityCache();
    if (origPublicAppUrl === undefined) delete process.env.PUBLIC_APP_URL;
    else process.env.PUBLIC_APP_URL = origPublicAppUrl;
    if (origAppUrl === undefined) delete process.env.APP_URL;
    else process.env.APP_URL = origAppUrl;
  }
});

test('Add Gallery image upload connects to product record, persists across reload, preserves existing images, and renders in storefront & orders', async () => {
  // 1. Verify priority helper directly:
  // Owner-uploaded > library/AI > empty placeholder
  assert.deepEqual(
    resolveProductPrimaryImage({
      imageUrl: '/product-library/rice.svg',
      imageSource: 'library',
      additionalImages: ['/api/storage/file/biz1/photo1.png'],
    }),
    { url: '/api/storage/file/biz1/photo1.png', source: 'uploaded' }
  );
  assert.deepEqual(
    resolveProductPrimaryImage({
      imageUrl: '/api/storage/file/biz1/primary.png',
      imageSource: 'uploaded',
      additionalImages: ['/api/storage/file/biz1/gallery2.png'],
    }),
    { url: '/api/storage/file/biz1/primary.png', source: 'uploaded' }
  );
  assert.deepEqual(
    resolveProductPrimaryImage({
      imageUrl: '',
      imageSource: 'placeholder',
      additionalImages: [],
    }),
    { url: '', source: 'placeholder' }
  );
  assert.deepEqual(
    buildProductImageGallery({
      imageUrl: '',
      imageSource: 'placeholder',
      additionalImages: ['/api/storage/file/biz1/a.png', '/api/storage/file/biz1/b.png'],
    }),
    ['/api/storage/file/biz1/a.png', '/api/storage/file/biz1/b.png']
  );

  // 2. Full HTTP flow against InMemoryMongoHarness
  const harness = new InMemoryMongoHarness();
  const mongoRepo = createMongoRepository({
    getDb: async () => harness.getDb(),
    withTransaction: (fn) => harness.withTransaction(fn),
  });
  const owner = makeSupabaseUser('dddd4444-4444-4444-8444-444444444444', 'gallery@kirana.in', 'Gallery Owner');
  const app = createApp({
    db: mongoRepo,
    isDbConfigured: () => true,
    resolveAuth: async (req) => {
      const token = (req.headers.authorization || '').replace('Bearer ', '').trim();
      if (token === 'token-gallery') return { user: owner, provider: 'supabase' };
      return { user: null, errorCode: 'INVALID_SESSION', errorMessage: 'Invalid token' };
    },
  });

  await withTestServer(app, async (baseUrl) => {
    const setupRes = await fetch(`${baseUrl}/api/business/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-gallery' },
      body: JSON.stringify({
        ownerName: 'Suresh Grains',
        mobileNumber: '9844444444',
        businessName: 'Suresh Kirana',
        businessLocation: 'Nagpur',
      }),
    });
    assert.equal(setupRes.status, 201);
    const bizId = ((await setupRes.json()) as { snapshot: { business: { id: string } } }).snapshot.business.id;

    await fetch(`${baseUrl}/api/business-card`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-gallery', 'X-Business-Id': bizId },
      body: JSON.stringify({ publicSlug: 'suresh-kirana-nagpur', isPublished: true }),
    });

    const tinyPngBase64 =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=';

    const up1 = await fetch(`${baseUrl}/api/storage/upload`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-gallery', 'X-Business-Id': bizId },
      body: JSON.stringify({ kind: 'product', mimeType: 'image/png', fileBase64: tinyPngBase64, fileName: 'basmati1.png' }),
    });
    assert.equal(up1.status, 201);
    const imgUrl1 = ((await up1.json()) as { url: string }).url;

    const up2 = await fetch(`${baseUrl}/api/storage/upload`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-gallery', 'X-Business-Id': bizId },
      body: JSON.stringify({ kind: 'product', mimeType: 'image/png', fileBase64: tinyPngBase64, fileName: 'basmati2.png' }),
    });
    assert.equal(up2.status, 201);
    const imgUrl2 = ((await up2.json()) as { url: string }).url;

    // Fetch uploaded asset publicly (as storefront customers do)
    const assetFetch = await fetch(`${baseUrl}${imgUrl1}`);
    assert.equal(assetFetch.status, 200);
    assert.equal(assetFetch.headers.get('content-type'), 'image/png');

    // Save Basmati Rice with Add Gallery payload (even if primary imageUrl was blank/placeholder)
    const riceCreateRes = await fetch(`${baseUrl}/api/products`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-gallery', 'X-Business-Id': bizId },
      body: JSON.stringify({
        name: 'Basmati Rice',
        category: 'Grains & Staples',
        unit: 'kg',
        purchasePrice: 85,
        sellingPrice: 110,
        availableStock: 25,
        description: 'Aged long-grain basmati rice',
        imageUrl: '',
        imageSource: 'placeholder',
        additionalImages: [imgUrl1],
        showInStorefront: true,
        availableForOrdering: true,
      }),
    });
    assert.equal(riceCreateRes.status, 201);
    const riceProd = ((await riceCreateRes.json()) as {
      snapshot: { products: Array<{ id: string; name: string; imageUrl?: string; imageSource?: string; additionalImages?: string[] }> };
    }).snapshot.products.find((p) => p.name === 'Basmati Rice')!;
    assert.equal(riceProd.imageUrl, imgUrl1);
    assert.equal(riceProd.imageSource, 'uploaded');
    assert.deepEqual(riceProd.additionalImages, [imgUrl1]);

    // Save a second product with NO uploaded image -> keeps empty placeholder for fallback icon
    const saltCreateRes = await fetch(`${baseUrl}/api/products`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-gallery', 'X-Business-Id': bizId },
      body: JSON.stringify({
        name: 'Plain Rock Salt',
        category: 'Grains & Staples',
        unit: 'kg',
        sellingPrice: 30,
        availableStock: 10,
        showInStorefront: true,
      }),
    });
    assert.equal(saltCreateRes.status, 201);

    // Add a second gallery photo on edit without overwriting the first primary image
    const riceEditRes = await fetch(`${baseUrl}/api/products`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-gallery', 'X-Business-Id': bizId },
      body: JSON.stringify({
        id: riceProd.id,
        name: 'Basmati Rice',
        availableStock: 25,
        additionalImages: [imgUrl1, imgUrl2],
      }),
    });
    assert.equal(riceEditRes.status, 201);

    // Simulate application reload via GET /api/workspace
    const reloadRes = await fetch(`${baseUrl}/api/workspace`, {
      headers: { Authorization: 'Bearer token-gallery', 'X-Business-Id': bizId },
    });
    assert.equal(reloadRes.status, 200);
    const reloadJson = (await reloadRes.json()) as {
      snapshot: { products: Array<{ id: string; name: string; imageUrl?: string; imageSource?: string; additionalImages?: string[] }> };
    };
    const reloadedRice = reloadJson.snapshot.products.find((p) => p.name === 'Basmati Rice')!;
    const reloadedSalt = reloadJson.snapshot.products.find((p) => p.name === 'Plain Rock Salt')!;
    assert.equal(reloadedRice.imageUrl, imgUrl1);
    assert.equal(reloadedRice.imageSource, 'uploaded');
    assert.deepEqual(reloadedRice.additionalImages, [imgUrl1, imgUrl2]);
    assert.equal(reloadedSalt.imageUrl, '');
    assert.equal(reloadedSalt.imageSource, 'placeholder');

    // Public Storefront shows Basmati Rice uploaded photo + gallery and leaves Plain Rock Salt with placeholder
    const storeRes = await fetch(`${baseUrl}/api/public/store/suresh-kirana-nagpur`);
    assert.equal(storeRes.status, 200);
    const storeJson = (await storeRes.json()) as {
      products: Array<{ id: string; name: string; imageUrl?: string; imageSource?: string; additionalImages?: string[] }>;
    };
    const storeRice = storeJson.products.find((p) => p.name === 'Basmati Rice')!;
    const storeSalt = storeJson.products.find((p) => p.name === 'Plain Rock Salt')!;
    assert.equal(storeRice.imageUrl, imgUrl1);
    assert.equal(storeRice.imageSource, 'uploaded');
    assert.deepEqual(storeRice.additionalImages, [imgUrl1, imgUrl2]);
    assert.equal(storeSalt.imageUrl, '');
    assert.equal(storeSalt.imageSource, 'placeholder');

    // Order placement snapshots the uploaded image URL on order items
    const orderRes = await fetch(`${baseUrl}/api/public/store/suresh-kirana-nagpur/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        customerName: 'Asha Buyer',
        customerPhone: '9855555555',
        fulfillmentType: 'pickup',
        paymentMethod: 'pay_at_store',
        items: [{ productId: riceProd.id, quantity: 2 }],
      }),
    });
    assert.equal(orderRes.status, 201);
    const orderJson = (await orderRes.json()) as {
      order: { items: Array<{ productName: string; imageUrl?: string }> };
    };
    assert.equal(orderJson.order.items[0]?.productName, 'Basmati Rice');
    assert.equal(orderJson.order.items[0]?.imageUrl, imgUrl1);

    // Clean up test uploaded files
    await fetch(`${baseUrl}/api/storage/asset`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-gallery', 'X-Business-Id': bizId },
      body: JSON.stringify({ url: imgUrl1 }),
    });
    await fetch(`${baseUrl}/api/storage/asset`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-gallery', 'X-Business-Id': bizId },
      body: JSON.stringify({ url: imgUrl2 }),
    });
  });
});

test('getSystemDiagnostics TTL cache, clearSystemDiagnosticsCache, and /api/diagnostics?refresh=1 bypass', async () => {
  clearSystemDiagnosticsCache();
  try {
    // Same-key non-override calls hit short-TTL cache and return identical snapshot reference
    const d1 = await getSystemDiagnostics();
    const d2 = await getSystemDiagnostics();
    assert.equal(d1, d2);

    // Explicit bypassCache computes a fresh diagnostics object
    const d3 = await getSystemDiagnostics({ bypassCache: true });
    assert.notEqual(d3, d1);
    assert.equal(d3.activeDatabaseBackend, d1.activeDatabaseBackend);

    clearSystemDiagnosticsCache();
    const d4 = await getSystemDiagnostics();
    assert.notEqual(d4, d3);

    // HTTP /api/diagnostics, /api/health, and /api/ready forward refresh=1 / refresh=true as bypassCache=true
    const bypassCalls: Array<boolean | undefined> = [];
    const app = createApp({
      isDbConfigured: () => true,
      getDiagnostics: async (bypassCache) => {
        bypassCalls.push(bypassCache);
        return d4;
      },
    });
    await withTestServer(app, async (baseUrl) => {
      const rNormal = await fetch(`${baseUrl}/api/diagnostics`);
      assert.equal(rNormal.status, 200);
      const rRefresh = await fetch(`${baseUrl}/api/diagnostics?refresh=1`);
      assert.equal(rRefresh.status, 200);
      const hRefresh = await fetch(`${baseUrl}/api/health?refresh=true`);
      assert.equal(hRefresh.status, d4.activeDatabaseBackend === 'mongodb' && !d4.databaseReady ? 503 : 200);
      const readyRefresh = await fetch(`${baseUrl}/api/ready?refresh=1`);
      assert.equal(readyRefresh.status, d4.databaseReady ? 200 : 503);
    });
    assert.deepEqual(bypassCalls, [false, true, true, true]);
  } finally {
    clearSystemDiagnosticsCache();
  }
});

test('/api JSON gzip compression compresses payloads >= 1KB while leaving SSE streams uncompressed', async () => {
  const harness = new InMemoryMongoHarness();
  await ensureMongoCollectionsAndIndexes(harness.getDb());
  const mongoRepo = createMongoRepository({
    getDb: async () => harness.getDb(),
    withTransaction: (fn) => harness.withTransaction(fn),
  });
  const owner = makeSupabaseUser('eeee5555-5555-4555-8555-555555555555', 'gzip@kirana.in', 'Gzip Owner');
  const app = createApp({
    db: mongoRepo,
    isDbConfigured: () => true,
    resolveAuth: async (req) => {
      const token = (req.headers.authorization || '').replace('Bearer ', '').trim();
      if (token === 'token-gzip') return { user: owner, provider: 'supabase' };
      return { user: null, errorCode: 'INVALID_SESSION', errorMessage: 'Invalid token' };
    },
  });

  await withTestServer(app, async (baseUrl) => {
    const setupRes = await fetch(`${baseUrl}/api/business/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-gzip' },
      body: JSON.stringify({
        ownerName: 'Gzip Store Owner',
        mobileNumber: '9866666666',
        businessName: 'Gzip Mart With Very Long Business Description Name',
        businessLocation: 'Bengaluru',
      }),
    });
    assert.equal(setupRes.status, 201);
    const bizId = ((await setupRes.json()) as { snapshot: { business: { id: string } } }).snapshot.business.id;

    // Issue raw HTTP request with Accept-Encoding: gzip so we can inspect wire headers & gunzip bytes directly
    const rawCompressed = await new Promise<{
      status: number;
      headers: http.IncomingHttpHeaders;
      body: Buffer;
    }>((resolve, reject) => {
      const url = new URL(`${baseUrl}/api/workspace`);
      const req = http.get(
        {
          hostname: url.hostname,
          port: url.port,
          path: url.pathname,
          headers: {
            Authorization: 'Bearer token-gzip',
            'X-Business-Id': bizId,
            'Accept-Encoding': 'gzip, deflate',
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () =>
            resolve({
              status: res.statusCode || 0,
              headers: res.headers,
              body: Buffer.concat(chunks),
            })
          );
        }
      );
      req.on('error', reject);
    });

    assert.equal(rawCompressed.status, 200);
    assert.equal(rawCompressed.headers['content-encoding'], 'gzip');
    const decompressed = zlib.gunzipSync(rawCompressed.body).toString('utf8');
    const parsed = JSON.parse(decompressed) as { snapshot: { business: { id: string } } };
    assert.equal(parsed.snapshot.business.id, bizId);

    // SSE notification stream must remain uncompressed text/event-stream even with Accept-Encoding: gzip
    const sseHeaders = await new Promise<http.IncomingHttpHeaders>((resolve, reject) => {
      const url = new URL(`${baseUrl}/api/notifications/stream`);
      const req = http.get(
        {
          hostname: url.hostname,
          port: url.port,
          path: url.pathname,
          headers: {
            Authorization: 'Bearer token-gzip',
            'X-Business-Id': bizId,
            'Accept-Encoding': 'gzip',
          },
        },
        (res) => {
          resolve(res.headers);
          res.destroy();
        }
      );
      req.on('error', reject);
    });
    assert.match(String(sseHeaders['content-type'] || ''), /text\/event-stream/i);
    assert.equal(sseHeaders['content-encoding'], undefined);
  });
});

test('Pre-mutation product routes use lightweight dbListProductsForBusiness instead of full fetchWorkspaceSnapshot', async () => {
  const harness = new InMemoryMongoHarness();
  await ensureMongoCollectionsAndIndexes(harness.getDb());
  const mongoRepo = createMongoRepository({
    getDb: async () => harness.getDb(),
    withTransaction: (fn) => harness.withTransaction(fn),
  });
  const owner = makeSupabaseUser('ffff6666-6666-4666-8666-666666666666', 'light@kirana.in', 'Light Owner');

  let snapshotFetchCount = 0;
  let listProductsCount = 0;
  const spyRepo = {
    ...mongoRepo,
    async fetchWorkspaceSnapshot(user: User, reqBizId?: string) {
      snapshotFetchCount += 1;
      return mongoRepo.fetchWorkspaceSnapshot(user, reqBizId);
    },
    async dbListProductsForBusiness(businessId: string) {
      listProductsCount += 1;
      return mongoRepo.dbListProductsForBusiness(businessId);
    },
  };

  const app = createApp({
    db: spyRepo,
    isDbConfigured: () => true,
    resolveAuth: async (req) => {
      const token = (req.headers.authorization || '').replace('Bearer ', '').trim();
      if (token === 'token-light') return { user: owner, provider: 'supabase' };
      return { user: null, errorCode: 'INVALID_SESSION', errorMessage: 'Invalid token' };
    },
  });

  await withTestServer(app, async (baseUrl) => {
    const setupRes = await fetch(`${baseUrl}/api/business/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-light' },
      body: JSON.stringify({
        ownerName: 'Light Owner',
        mobileNumber: '9877777777',
        businessName: 'Light Kirana',
        businessLocation: 'Jaipur',
      }),
    });
    assert.equal(setupRes.status, 201);
    const bizId = ((await setupRes.json()) as { snapshot: { business: { id: string } } }).snapshot.business.id;

    // Seed one product
    const prodRes = await fetch(`${baseUrl}/api/products`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-light', 'X-Business-Id': bizId },
      body: JSON.stringify({
        name: 'Moong Dal',
        unit: 'kg',
        purchasePrice: 90,
        sellingPrice: 120,
        availableStock: 20,
      }),
    });
    assert.equal(prodRes.status, 201);
    const prodId = ((await prodRes.json()) as { snapshot: { products: Array<{ id: string }> } }).snapshot.products[0].id;

    // Reset counters and execute POST /api/sales + PATCH /api/products/:id/adjust
    snapshotFetchCount = 0;
    listProductsCount = 0;

    const saleRes = await fetch(`${baseUrl}/api/sales`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-light', 'X-Business-Id': bizId },
      body: JSON.stringify({
        paymentMode: 'Cash',
        items: [{ productId: prodId, productName: 'Moong Dal', quantity: 2, unitPrice: 120 }],
      }),
    });
    assert.equal(saleRes.status, 201);
    assert.equal(listProductsCount, 1);
    // POST /api/sales reads products via dbListProductsForBusiness pre-mutation and returns snapshot from dbCreateSale directly
    assert.equal(snapshotFetchCount, 0);

    const adjRes = await fetch(`${baseUrl}/api/products/${prodId}/adjust`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-light', 'X-Business-Id': bizId },
      body: JSON.stringify({ delta: 5 }),
    });
    assert.equal(adjRes.status, 200);
    assert.equal(listProductsCount, 2);
    assert.equal(snapshotFetchCount, 0);
  });
});




