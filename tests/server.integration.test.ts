import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import type { User } from '@supabase/supabase-js';
import { createApp, extractIdempotencyKey } from '../server/app.ts';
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
import { getSystemDiagnostics } from '../server/supabase.ts';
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
