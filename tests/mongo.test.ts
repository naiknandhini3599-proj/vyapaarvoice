import test from 'node:test';
import assert from 'node:assert/strict';
import type { User } from '@supabase/supabase-js';
import type { Document } from 'mongodb';
import {
  ALL_MONGO_COLLECTION_NAMES,
  checkMongoHealth,
  closeMongoConnection,
  ensureMongoCollectionsAndIndexes,
  getMongoConfig,
  MONGO_COLLECTION_VALIDATORS,
  MONGO_COLLECTIONS,
  MONGO_INDEX_DEFINITIONS,
  MongoConfigError,
  type MongoCollectionName,
  type PostgresTableName,
} from '../server/db/mongodb.ts';
import {
  BusinessOnboardingRequiredError,
  createMongoRepository,
  ForbiddenBusinessError,
} from '../server/db/mongoRepository.ts';
import { MIGRATION_TABLE_ORDER, transformPostgresRow } from '../scripts/migrate-postgres-to-mongo.ts';
import { compareMigrationDatasets } from '../scripts/verify-migration.ts';
import { InMemoryMongoHarness } from './helpers/inMemoryMongo.ts';

function makeSupabaseUser(id: string, email: string, meta: Record<string, unknown> = {}): User {
  return {
    id,
    email,
    app_metadata: { provider: 'email' },
    user_metadata: meta,
    aud: 'authenticated',
    created_at: '2026-11-29T00:00:00.000Z',
  } as unknown as User;
}

test('MongoDB configuration rejects missing or invalid MONGODB_URI clearly', async () => {
  const prevUri = process.env.MONGODB_URI;
  const prevDb = process.env.MONGODB_DB_NAME;

  try {
    delete process.env.MONGODB_URI;
    assert.throws(() => getMongoConfig(), MongoConfigError);
    const missingHealth = await checkMongoHealth();
    assert.equal(missingHealth.configured, false);
    assert.equal(missingHealth.connected, false);
    assert.match(missingHealth.error || '', /MONGODB_URI/i);

    process.env.MONGODB_URI = 'https://not-a-mongo-uri.example.com';
    assert.throws(() => getMongoConfig(), MongoConfigError);
  } finally {
    if (prevUri === undefined) delete process.env.MONGODB_URI;
    else process.env.MONGODB_URI = prevUri;
    if (prevDb === undefined) delete process.env.MONGODB_DB_NAME;
    else process.env.MONGODB_DB_NAME = prevDb;
  }
});

test('All 22 PostgreSQL tables have mapped MongoDB schemas, validators, and indexes', async () => {
  assert.equal(MIGRATION_TABLE_ORDER.length, 22);
  assert.equal(Object.keys(MONGO_COLLECTIONS).length, 22);
  assert.equal(ALL_MONGO_COLLECTION_NAMES.length, 22);

  for (const colName of ALL_MONGO_COLLECTION_NAMES) {
    assert.ok(MONGO_COLLECTION_VALIDATORS[colName]?.$jsonSchema, `Missing $jsonSchema for ${colName}`);
    const indexes = MONGO_INDEX_DEFINITIONS[colName];
    assert.ok(Array.isArray(indexes) && indexes.length >= 1, `Missing index spec for ${colName}`);
    assert.ok(
      indexes.some((idx) => Boolean(idx.options?.unique)),
      `Expected at least one unique index for ${colName}`
    );
  }

  const harness = new InMemoryMongoHarness();
  const db = harness.getDb();
  const res1 = await ensureMongoCollectionsAndIndexes(db);
  assert.equal(res1.collectionsEnsured, 22);
  assert.ok(res1.indexesEnsured >= 40);

  // Re-running bootstrap is completely idempotent
  const res2 = await ensureMongoCollectionsAndIndexes(db);
  assert.equal(res2.collectionsEnsured, 0);
});

test('Tenant isolation & RBAC block cross-business access and enforce role permissions', async () => {
  const harness = new InMemoryMongoHarness();
  const db = harness.getDb();
  await ensureMongoCollectionsAndIndexes(db);

  const repo = createMongoRepository({
    getDb: async () => harness.getDb(),
    withTransaction: (fn) => harness.withTransaction(fn),
  });

  const userA = makeSupabaseUser('11111111-1111-4111-8111-111111111111', 'ownerA@shop.in', {
    full_name: 'Owner A',
  });
  const userB = makeSupabaseUser('22222222-2222-4222-8222-222222222222', 'ownerB@shop.in', {
    full_name: 'Owner B',
  });
  const staffA = makeSupabaseUser('33333333-3333-4333-8333-333333333333', 'staffA@shop.in', {
    full_name: 'Staff A',
  });

  // Without business setup or metadata, BusinessOnboardingRequiredError is thrown
  await assert.rejects(() => repo.ensureUserBusiness(userA), BusinessOnboardingRequiredError);

  const snapA = await repo.dbCompleteBusinessSetup(userA, {
    ownerName: 'Owner A',
    mobileNumber: '9800000001',
    businessName: 'A Kirana Store',
    businessLocation: 'Pune',
  });
  const snapB = await repo.dbCompleteBusinessSetup(userB, {
    ownerName: 'Owner B',
    mobileNumber: '9800000002',
    businessName: 'B Fresh Mart',
    businessLocation: 'Nashik',
  });

  const bizAId = snapA.business.id;
  const bizBId = snapB.business.id;
  assert.notEqual(bizAId, bizBId);

  // User A cannot view or mutate Business B even if client passes bizBId
  await assert.rejects(() => repo.fetchWorkspaceSnapshot(userA, bizBId), ForbiddenBusinessError);
  await assert.rejects(
    () =>
      repo.dbUpsertProduct(
        userA,
        { name: 'Tamper Item', availableStock: 10, sellingPrice: 50 },
        bizBId
      ),
    ForbiddenBusinessError
  );

  // NoSQL operator injection payload is rejected cleanly
  await assert.rejects(
    () => repo.fetchWorkspaceSnapshot(userA, { $ne: null } as unknown as string),
    /Invalid identifier/i
  );

  // Add Staff A to Business A with role 'staff'
  await harness.getDb().collection(MONGO_COLLECTIONS.profiles).insertOne({
    id: staffA.id,
    supabaseUserId: staffA.id,
    fullName: 'Staff A',
    email: staffA.email,
    mobileNumber: '9800000003',
    preferredLanguage: 'en',
    avatarUrl: null,
    createdAt: '2026-11-29T00:00:00.000Z',
    updatedAt: '2026-11-29T00:00:00.000Z',
  });
  await harness.getDb().collection(MONGO_COLLECTIONS.business_members).insertOne({
    id: '44444444-4444-4444-8444-444444444444',
    businessId: bizAId,
    supabaseUserId: staffA.id,
    role: 'staff',
    status: 'active',
    createdAt: '2026-11-29T00:00:00.000Z',
  });

  // Staff A can view Business A and create a product, but cannot update business settings or delete products
  const staffSnap = await repo.dbUpsertProduct(
    staffA,
    { name: 'Poha', availableStock: 10, sellingPrice: 45, purchasePrice: 35 },
    bizAId
  );
  const pohaId = staffSnap.products[0].id;

  await assert.rejects(
    () => repo.dbUpdateBusiness(staffA, { name: 'Hijacked Name' }, bizAId),
    ForbiddenBusinessError
  );
  await assert.rejects(() => repo.dbDeleteProduct(staffA, pohaId, bizAId), ForbiddenBusinessError);

  // Owner A CAN update business & delete product, and Business B's workspace stays untouched
  await repo.dbUpdateBusiness(userA, { location: 'Kothrud, Pune' }, bizAId);
  const afterDelete = await repo.dbDeleteProduct(userA, pohaId, bizAId);
  assert.equal(afterDelete?.products.length, 0);

  const bWorkspace = await repo.fetchWorkspaceSnapshot(userB, bizBId);
  assert.equal(bWorkspace.business.id, bizBId);
  assert.equal(bWorkspace.products.length, 0);
});

test('End-to-end transactional storefront order, idempotency, oversell guard, sale cancel, return & udhaar balance', async () => {
  const harness = new InMemoryMongoHarness();
  await ensureMongoCollectionsAndIndexes(harness.getDb());
  const repo = createMongoRepository({
    getDb: async () => harness.getDb(),
    withTransaction: (fn) => harness.withTransaction(fn),
  });

  const owner = makeSupabaseUser('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'sharma@kirana.in');
  const setupSnap = await repo.dbCompleteBusinessSetup(owner, {
    ownerName: 'Rajesh Sharma',
    mobileNumber: '9823000000',
    businessName: 'Sharma Kirana Store',
    businessLocation: 'Pune',
  });
  const bizId = setupSnap.business.id;

  // 1. Create product & adjust stock
  const snapWithProd = await repo.dbUpsertProduct(
    owner,
    {
      name: 'Basmati Rice',
      barcode: '8901234567890',
      sku: 'RICE-01',
      category: 'Grains & Staples',
      unit: 'kg',
      purchasePrice: 68,
      sellingPrice: 85.5,
      availableStock: 10,
      minStockLevel: 3,
      showInStorefront: true,
    },
    bizId
  );
  const prod = snapWithProd.products[0];
  assert.equal(prod.availableStock, 10);

  const barcodeHit = await repo.dbFindProductByBarcode(owner, '8901234567890', bizId);
  assert.equal(barcodeHit?.id, prod.id);

  const afterAdjust = await repo.dbAdjustStock(owner, prod.id, 5, bizId);
  assert.equal(afterAdjust?.products[0].availableStock, 15);

  // 2. Publish business card & verify public storefront
  const snapPublished = await repo.dbUpsertBusinessCard(
    owner,
    { publicSlug: 'sharma-kirana-pune', isPublished: true, tagline: 'Fresh Daily Groceries' },
    bizId
  );
  assert.equal(snapPublished.businessCard.isPublished, true);

  const storefront = await repo.dbFetchPublicStorefront('sharma-kirana-pune');
  assert.ok(storefront);
  assert.equal(storefront.products.length, 1);
  assert.equal(storefront.products[0].availableStock, 15);

  // 3. Atomic storefront order placement + idempotency key deduplication
  const order1 = await repo.dbCreatePublicStorefrontOrder('sharma-kirana-pune', {
    customerName: 'Anita Kulkarni',
    customerPhone: '9876543210',
    fulfillmentType: 'pickup',
    paymentMethod: 'cash_on_pickup',
    idempotencyKey: 'order-idem-001',
    items: [{ productId: prod.id, quantity: 4 }],
  });
  assert.ok(order1);
  assert.equal(order1.totalAmount, 342);

  // Duplicate retry with same idempotencyKey returns original order without deducting stock twice
  const order1Dup = await repo.dbCreatePublicStorefrontOrder('sharma-kirana-pune', {
    customerName: 'Anita Kulkarni',
    customerPhone: '9876543210',
    fulfillmentType: 'pickup',
    paymentMethod: 'cash_on_pickup',
    idempotencyKey: 'order-idem-001',
    items: [{ productId: prod.id, quantity: 4 }],
  });
  assert.equal(order1Dup?.id, order1.id);

  // Remaining stock is 11; trying to order 12 rolls back atomically and rejects oversell
  await assert.rejects(
    () =>
      repo.dbCreatePublicStorefrontOrder('sharma-kirana-pune', {
        customerName: 'Late Buyer',
        customerPhone: '9811111111',
        fulfillmentType: 'pickup',
        paymentMethod: 'pay_at_store',
        items: [{ productId: prod.id, quantity: 12 }],
      }),
    /Insufficient stock/i
  );

  // Public order status check
  const tracked = await repo.dbFetchPublicStorefrontOrderStatus('sharma-kirana-pune', order1.orderCode, '3210');
  assert.equal(tracked?.status, 'pending');

  // 4. Owner accepts & completes order -> creates linked Sale + Payment
  await repo.dbUpdateOrderStatus(owner, order1.id, 'accepted', bizId);
  const completedSnap = await repo.dbUpdateOrderStatus(owner, order1.id, 'completed', bizId);
  assert.ok(completedSnap);
  assert.equal(completedSnap.orders?.[0].status, 'completed');
  assert.ok(completedSnap.orders?.[0].saleId);
  assert.equal(completedSnap.sales.length, 1);
  assert.equal(completedSnap.products[0].availableStock, 11);

  // Place order2 (qty 3 -> stock 8) then reject -> stock restored to 11
  const order2 = await repo.dbCreatePublicStorefrontOrder('sharma-kirana-pune', {
    customerName: 'Cancel Customer',
    customerPhone: '9822222222',
    fulfillmentType: 'pickup',
    paymentMethod: 'pay_at_store',
    items: [{ productId: prod.id, quantity: 3 }],
  });
  assert.ok(order2);
  const afterReject = await repo.dbUpdateOrderStatus(owner, order2.id, 'rejected', bizId);
  assert.equal(afterReject?.products[0].availableStock, 11);

  // 5. Partial POS Udhaar/Mixed sale, partial return, full cancel reversal & payment precision
  const afterMixedSale = await repo.dbCreateSale(
    owner,
    {
      customerName: 'Ramesh Patil',
      paymentMode: 'Mixed',
      paidAmount: 100.25,
      idempotencyKey: 'sale-idem-001',
      items: [{ productId: prod.id, productName: 'Basmati Rice', quantity: 2, unitPrice: 85.5 }],
    },
    bizId
  );
  // Total = 171, paid = 100.25 -> credit due = 70.75, stock = 9
  const ramesh = afterMixedSale.customers.find((c) => c.name === 'Ramesh Patil');
  assert.equal(ramesh?.outstandingBalance, 70.75);
  assert.equal(afterMixedSale.products[0].availableStock, 9);

  // Record return of 1 kg on Cash -> stock becomes 10
  const mixedSale = afterMixedSale.sales.find((s) => s.paymentMode === 'Mixed')!;
  const afterReturn = await repo.dbRecordSalesReturn(
    owner,
    {
      saleId: mixedSale.id,
      saleItemId: mixedSale.items[0].id,
      returnedQuantity: 1,
      refundMode: 'Cash',
      reason: 'Damaged bag',
    },
    bizId
  );
  assert.equal(afterReturn.products[0].availableStock, 10);

  // Cancel remaining sale -> restores remaining 1 kg (stock=11) & reverses Ramesh's 70.75 credit
  const afterCancel = await repo.dbCancelSale(owner, mixedSale.id, bizId);
  assert.ok(afterCancel);
  assert.equal(afterCancel.products[0].availableStock, 11);
  const rameshAfterCancel = afterCancel.customers.find((c) => c.name === 'Ramesh Patil');
  assert.equal(rameshAfterCancel?.outstandingBalance, 0);

  // Record direct Udhaar + partial payment
  await repo.dbRecordCredit(
    owner,
    { customerId: ramesh!.id, customerName: 'Ramesh Patil', amount: 250.5, note: 'Monthly ration' },
    bizId
  );
  const afterPay = await repo.dbRecordPayment(
    owner,
    { customerId: ramesh!.id, amount: 100.25, paymentMode: 'UPI' },
    bizId
  );
  const rameshFinal = afterPay.customers.find((c) => c.id === ramesh!.id);
  assert.equal(rameshFinal?.outstandingBalance, 150.25);

  // 6. Bulk import, AI Co-Pilot conversation persistence & Push Subscriptions
  const bulkRes = await repo.dbBulkImportProducts(
    owner,
    [
      { name: 'Toor Dal', quantity: 20, purchasePrice: 118, sellingPrice: 145, unit: 'kg' },
      { name: '', quantity: 5 },
    ],
    'add_stock',
    'Initial upload',
    bizId
  );
  assert.equal(bulkRes.result.importedCount, 1);
  assert.equal(bulkRes.result.errors.length, 1);

  const conv = await repo.dbCreateConversation(owner, 'Daily Profit Check', bizId);
  const updatedConv = await repo.dbAppendConversationTurn(
    owner,
    conv.id,
    'Aaj ki kamai kya hai?',
    'Aaj aapki total sales ₹342 hai.',
    'hinglish',
    'auto',
    bizId
  );
  assert.equal(updatedConv.messages.length, 2);

  await repo.dbSavePushSubscription(
    owner,
    { endpoint: 'https://push.example.com/sub-1', p256dh: 'key1', auth: 'auth1' },
    bizId
  );
  await repo.dbCreateReminder(
    owner,
    { title: 'Collect Udhaar from Ramesh', category: 'Payment', dueDate: '2026-11-29', dueTime: '18:00' },
    bizId
  );
  const dueJobs = await repo.dbListDuePushJobs();
  assert.equal(dueJobs.length, 1);
  assert.equal(dueJobs[0].subscriptions.length, 1);
  assert.ok(dueJobs[0].reminders.length >= 1);
});

test('PostgreSQL -> MongoDB row transformation & parity verification detect matches and mismatches across all 22 entities', () => {
  const samplePgByTable = {
    profiles: [
      {
        id: 'u-1',
        full_name: 'Rajesh Sharma',
        email: 'rajesh@kirana.in',
        mobile_number: '9823000000',
        preferred_language: 'hi',
        created_at: '2026-11-28T10:00:00Z',
        updated_at: '2026-11-28T10:00:00Z',
      },
    ],
    businesses: [
      {
        id: 'b-1',
        owner_id: 'u-1',
        name: 'Sharma Kirana',
        owner_name: 'Rajesh Sharma',
        business_type: 'Kirana & General Store',
        location: 'Pune',
        address: 'Shop 14',
        phone: '9823000000',
        logo_url: '',
        currency: 'INR',
        preferred_language: 'hi',
        gst_registered: false,
        slug: 'sharma-kirana-u1',
        created_at: '2026-11-28T10:00:00Z',
        updated_at: '2026-11-28T10:00:00Z',
      },
    ],
    business_members: [
      { id: 'bm-1', business_id: 'b-1', user_id: 'u-1', role: 'owner', created_at: '2026-11-28T10:00:00Z' },
    ],
    customers: [
      {
        id: 'c-1',
        business_id: 'b-1',
        name: 'Ramesh',
        phone: '9800000001',
        total_credit: '500.50',
        total_paid: '200.25',
        total_adjustments: '0',
        outstanding_balance: '300.25',
        created_at: '2026-11-28T10:00:00Z',
        updated_at: '2026-11-28T10:00:00Z',
      },
    ],
    products: [
      {
        id: 'p-1',
        business_id: 'b-1',
        name: 'Sugar',
        aliases: ['cheeni'],
        category: 'Grains',
        unit: 'kg',
        purchase_price: '38',
        selling_price: '46',
        opening_stock: '25',
        available_stock: '20.5',
        min_stock_level: '5',
        is_active: true,
        show_in_storefront: true,
        created_at: '2026-11-28T10:00:00Z',
        updated_at: '2026-11-28T10:00:00Z',
      },
    ],
    sales: [
      {
        id: 's-1',
        business_id: 'b-1',
        customer_id: 'c-1',
        invoice_number: 'VV-2026-001',
        sale_date: '2026-11-28',
        gross_amount: '207',
        discount_amount: '0',
        tax_amount: '0',
        net_amount: '207',
        paid_amount: '207',
        payment_mode: 'Cash',
        status: 'completed',
        source: 'manual',
        created_at: '2026-11-28T11:00:00Z',
        updated_at: '2026-11-28T11:00:00Z',
      },
    ],
    sale_items: [
      {
        id: 'si-1',
        business_id: 'b-1',
        sale_id: 's-1',
        product_id: 'p-1',
        product_name: 'Sugar',
        quantity: '4.5',
        returned_quantity: '0',
        unit: 'kg',
        unit_price: '46',
        cost_price_snapshot: '38',
        discount_amount: '0',
        line_total: '207',
        created_at: '2026-11-28T11:00:00Z',
      },
    ],
    expenses: [
      {
        id: 'e-1',
        business_id: 'b-1',
        title: 'Electricity Bill',
        category: 'Utilities',
        expense_date: '2026-11-28',
        amount: '450',
        payment_mode: 'UPI',
        source: 'manual',
        status: 'active',
        created_at: '2026-11-28T12:00:00Z',
        updated_at: '2026-11-28T12:00:00Z',
      },
    ],
    credit_transactions: [],
    payments: [],
    sales_returns: [],
    stock_movements: [],
    business_reminders: [],
    business_cards: [],
    feedback_requests: [],
    issue_reports: [],
    audit_logs: [],
    ai_conversations: [],
    ai_messages: [],
    storefront_orders: [],
    storefront_order_items: [],
    push_subscriptions: [],
  } as unknown as Record<PostgresTableName, Record<string, unknown>[]>;

  const pgTransformed = {} as Record<PostgresTableName, Document[]>;
  const mongoDocs = {} as Record<MongoCollectionName, Document[]>;
  for (const table of MIGRATION_TABLE_ORDER) {
    const colName = MONGO_COLLECTIONS[table];
    const docs = (samplePgByTable[table] || []).map((row) => transformPostgresRow(table, row));
    pgTransformed[table] = docs;
    mongoDocs[colName] = structuredClone(docs);
  }

  const matchedReport = compareMigrationDatasets(pgTransformed, mongoDocs);
  assert.equal(matchedReport.allMatched, true);
  assert.equal(matchedReport.postgresTotals.totalInventoryAvailableStock, 20.5);
  assert.equal(matchedReport.postgresTotals.totalCustomerOutstanding, 300.25);
  assert.equal(matchedReport.postgresTotals.totalActiveSalesNet, 207);

  // Introduce intentional stock drift and missing record in MongoDB -> verifier catches both!
  mongoDocs[MONGO_COLLECTIONS.products][0].availableStock = 18.5;
  mongoDocs[MONGO_COLLECTIONS.expenses] = [];
  const mismatchReport = compareMigrationDatasets(pgTransformed, mongoDocs);
  assert.equal(mismatchReport.allMatched, false);
  assert.ok(mismatchReport.metricMismatches.some((m) => m.metric === 'totalInventoryAvailableStock'));
  assert.ok(mismatchReport.metricMismatches.some((m) => m.metric === 'totalActiveExpenses'));
  const expenseComp = mismatchReport.collections.find((c) => c.table === 'expenses');
  assert.equal(expenseComp?.matched, false);
  assert.equal(expenseComp?.missingInMongo, 1);
});

test('Live MongoDB Atlas check runs only when MONGODB_URI is configured', async (t) => {
  if (!process.env.MONGODB_URI) {
    t.skip('MONGODB_URI is not configured in this environment; live MongoDB Atlas test skipped.');
    return;
  }
  const health = await checkMongoHealth();
  assert.equal(health.configured, true);
  assert.equal(health.connected, true);
  await closeMongoConnection();
});
