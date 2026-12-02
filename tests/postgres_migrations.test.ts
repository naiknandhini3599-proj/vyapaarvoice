import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';

const MIGRATIONS_DIR = path.resolve(process.cwd(), 'supabase', 'migrations');

function readMigration(filename: string): string {
  return fs.readFileSync(path.join(MIGRATIONS_DIR, filename), 'utf8');
}

async function createSupabaseHarness(): Promise<PGlite> {
  const db = new PGlite({
    extensions: { pgcrypto },
  });

  // Minimal Supabase auth / storage / role emulation inside PGlite PostgreSQL.
  // Limitations: no real GoTrue JWT service, no real PostgREST HTTP schema-cache daemon,
  // and single-connection WASM execution (cannot run parallel concurrent PG sessions).
  await db.exec(`
    DO $$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
        CREATE ROLE anon NOLOGIN;
      END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
        CREATE ROLE authenticated NOLOGIN;
      END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
        CREATE ROLE service_role NOLOGIN BYPASSRLS;
      END IF;
    END $$;

    CREATE SCHEMA IF NOT EXISTS auth;
    CREATE SCHEMA IF NOT EXISTS storage;

    CREATE TABLE IF NOT EXISTS auth.users (
      id UUID PRIMARY KEY,
      email TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE OR REPLACE FUNCTION auth.uid()
    RETURNS UUID
    LANGUAGE sql
    STABLE
    AS $$
      SELECT NULLIF(current_setting('request.jwt.claim.sub', true), '')::uuid;
    $$;

    CREATE OR REPLACE FUNCTION auth.role()
    RETURNS TEXT
    LANGUAGE sql
    STABLE
    AS $$
      SELECT COALESCE(
        NULLIF(current_setting('request.jwt.claim.role', true), ''),
        NULLIF(current_setting('role', true), ''),
        ''
      );
    $$;

    CREATE TABLE IF NOT EXISTS storage.buckets (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      public BOOLEAN NOT NULL DEFAULT FALSE,
      file_size_limit BIGINT,
      allowed_mime_types TEXT[]
    );

    CREATE TABLE IF NOT EXISTS storage.objects (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      bucket_id TEXT NOT NULL,
      name TEXT NOT NULL
    );

    GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;
    GRANT EXECUTE ON FUNCTION auth.uid() TO anon, authenticated, service_role;
    GRANT EXECUTE ON FUNCTION auth.role() TO anon, authenticated, service_role;
    GRANT USAGE ON SCHEMA storage TO authenticated, service_role;
  `);

  return db;
}

async function applyMigrations001To005(db: PGlite) {
  for (const file of [
    '001_initial_schema.sql',
    '002_storefront_orders_storage.sql',
    '003_card_cover_socials_image_source.sql',
    '004_smart_notifications_system.sql',
    '005_order_delivery_workflow.sql',
  ]) {
    await db.exec(readMigration(file));
  }
}

async function seedTwoTenants(db: PGlite) {
  const ownerA = randomUUID();
  const ownerB = randomUUID();
  const staffA = randomUUID();
  const bizA = randomUUID();
  const bizB = randomUUID();
  const prodA = randomUUID();
  const prodZero = randomUUID();
  const prodB = randomUUID();
  const custA = randomUUID();
  const custB = randomUUID();

  await db.query(
    `INSERT INTO auth.users (id, email) VALUES ($1, 'owner-a@example.com'), ($2, 'owner-b@example.com'), ($3, 'staff-a@example.com')`,
    [ownerA, ownerB, staffA]
  );

  await db.query(
    `INSERT INTO public.businesses (id, owner_id, name, owner_name, slug)
     VALUES
       ($1, $2, 'Asha Kirana', 'Asha Patel', 'asha-kirana'),
       ($3, $4, 'Vikram Mart', 'Vikram Verma', 'vikram-mart')`,
    [bizA, ownerA, bizB, ownerB]
  );

  await db.query(
    `INSERT INTO public.business_members (business_id, user_id, role)
     VALUES
       ($1, $2, 'owner'),
       ($1, $3, 'staff'),
       ($4, $5, 'owner')`,
    [bizA, ownerA, staffA, bizB, ownerB]
  );

  await db.query(
    `INSERT INTO public.products (id, business_id, name, unit, purchase_price, selling_price, opening_stock, available_stock)
     VALUES
       ($1, $2, 'Toor Dal 1kg', 'kg', 120, 150, 50, 50),
       ($3, $2, 'Free Promo Sample', 'pcs', 0, 0, 25, 25),
       ($4, $5, 'Basmati Rice 1kg', 'kg', 90, 120, 40, 40)`,
    [prodA, bizA, prodZero, prodB, bizB]
  );

  await db.query(
    `INSERT INTO public.customers (id, business_id, name, phone)
     VALUES
       ($1, $2, 'Ramesh Customer', '9811122233'),
       ($3, $4, 'Suresh TenantB', '9899900011')`,
    [custA, bizA, custB, bizB]
  );

  return { ownerA, ownerB, staffA, bizA, bizB, prodA, prodZero, prodB, custA, custB };
}

async function execAsServiceRole<T>(
  db: PGlite,
  fn: (tx: Parameters<Parameters<PGlite['transaction']>[0]>[0]) => Promise<T>
): Promise<T> {
  return db.transaction(async (tx) => {
    await tx.exec(`
      SET LOCAL ROLE service_role;
      SELECT set_config('request.jwt.claim.role', 'service_role', true);
      SELECT set_config('request.jwt.claim.sub', '', true);
    `);
    return fn(tx);
  });
}

async function execAsAuthenticated<T>(
  db: PGlite,
  userId: string,
  fn: (tx: Parameters<Parameters<PGlite['transaction']>[0]>[0]) => Promise<T>
): Promise<T> {
  return db.transaction(async (tx) => {
    await tx.query(
      `SELECT set_config('request.jwt.claim.role', 'authenticated', true),
              set_config('request.jwt.claim.sub', $1, true)`,
      [userId]
    );
    await tx.exec(`SET LOCAL ROLE authenticated;`);
    return fn(tx);
  });
}

test('PGlite runtime: migrations 006 and 007 execute cleanly on confirmed live legacy storefront_orders schema (sales_id, no payment_status)', async () => {
  const db = await createSupabaseHarness();
  try {
    // Apply 001 only, then reshape storefront_orders to match confirmed live schema:
    // has sales_id (plural), NO sale_id, NO payment_status, NO 002/005 columns, old status check.
    await db.exec(readMigration('001_initial_schema.sql'));
    await db.exec(`
      ALTER TABLE public.storefront_orders RENAME COLUMN sale_id TO sales_id;
      ALTER TABLE public.storefront_orders DROP CONSTRAINT IF EXISTS storefront_orders_status_check;
      ALTER TABLE public.storefront_orders ADD CONSTRAINT storefront_orders_status_check
        CHECK (status IN ('pending', 'accepted', 'preparing', 'ready', 'completed', 'rejected', 'cancelled'));
    `);

    const { ownerA, bizA, custA } = await seedTwoTenants(db);

    const legacyPaidSaleId = randomUUID();
    await db.query(
      `INSERT INTO public.sales (
         id, business_id, customer_id, invoice_number, sale_date,
         gross_amount, discount_amount, tax_amount, net_amount, paid_amount,
         payment_mode, status, source, notes, created_by
       ) VALUES ($1, $2, $3, 'VV-2026-0004', CURRENT_DATE, 200, 0, 0, 200, 200, 'Cash', 'completed', 'manual', 'Legacy linked sale', $4)`,
      [legacyPaidSaleId, bizA, custA, ownerA]
    );

    const legacyCompletedOrderId = randomUUID();
    const legacyCodReadyOrderId = randomUUID();
    await db.query(
      `INSERT INTO public.storefront_orders (
         id, business_id, order_code, customer_name, customer_phone, customer_address,
         fulfillment_type, payment_method, status, total_amount, sales_id
       ) VALUES
         ($1, $2, 'ORD-100001', 'Ramesh Customer', '9811122233', 'Pune', 'pickup', 'pay_at_store', 'completed', 200, $3),
         ($4, $2, 'ORD-100002', 'Ramesh Customer', '9811122233', 'Pune', 'delivery', 'cash_on_delivery', 'ready', 350, NULL)`,
      [legacyCompletedOrderId, bizA, legacyPaidSaleId, legacyCodReadyOrderId]
    );

    // Run 006 then 007 verbatim against legacy live schema
    await db.exec(readMigration('006_fix_order_status_and_invoice_sequence.sql'));
    await db.exec(readMigration('007_atomic_create_sale.sql'));

    // Verify sales_id preserved and sale_id reconciled + payment_status backfilled accurately
    const ordersRes = await db.query<{
      id: string;
      sale_id: string | null;
      sales_id: string | null;
      payment_status: string;
      subtotal_amount: string;
    }>(
      `SELECT id, sale_id, sales_id, payment_status, subtotal_amount
       FROM public.storefront_orders
       ORDER BY order_code ASC`
    );
    assert.equal(ordersRes.rows.length, 2);
    assert.equal(ordersRes.rows[0].sale_id, legacyPaidSaleId);
    assert.equal(ordersRes.rows[0].sales_id, legacyPaidSaleId);
    assert.equal(ordersRes.rows[0].payment_status, 'paid');
    assert.equal(Number(ordersRes.rows[0].subtotal_amount), 200);

    // Unlinked cash_on_delivery order MUST stay 'unpaid' (never assumed paid from payment_method)
    assert.equal(ordersRes.rows[1].sale_id, null);
    assert.equal(ordersRes.rows[1].sales_id, null);
    assert.equal(ordersRes.rows[1].payment_status, 'unpaid');
    assert.equal(Number(ordersRes.rows[1].subtotal_amount), 350);

    // Transition legacy 'ready' order to 'out_for_delivery' -> 'delivered' via atomic RPC
    const outRes = await execAsServiceRole(db, (tx) =>
      tx.query<{ res: { status: string } }>(
        `SELECT public.update_storefront_order_status_atomic($1, $2, 'out_for_delivery', $3, 'Asha Patel', 'Dispatched') AS res`,
        [bizA, legacyCodReadyOrderId, ownerA]
      )
    );
    assert.equal(outRes.rows[0].res.status, 'out_for_delivery');

    const delRes = await execAsServiceRole(db, (tx) =>
      tx.query<{ res: { status: string; saleId: string } }>(
        `SELECT public.update_storefront_order_status_atomic($1, $2, 'delivered', $3, 'Asha Patel', 'Delivered') AS res`,
        [bizA, legacyCodReadyOrderId, ownerA]
      )
    );
    assert.equal(delRes.rows[0].res.status, 'delivered');
    assert.ok(delRes.rows[0].res.saleId);

    // Verify both sale_id and legacy sales_id are synced on completion
    const updatedCod = await db.query<{ sale_id: string; sales_id: string; payment_status: string }>(
      `SELECT sale_id, sales_id, payment_status FROM public.storefront_orders WHERE id = $1`,
      [legacyCodReadyOrderId]
    );
    assert.equal(updatedCod.rows[0].sale_id, delRes.rows[0].res.saleId);
    assert.equal(updatedCod.rows[0].sales_id, delRes.rows[0].res.saleId);
    assert.equal(updatedCod.rows[0].payment_status, 'paid');

    // Existing invoice VV-2026-0004 must cause next 'VV' invoice to be >= VV-2026-0005 without collision
    const nextInv = await execAsServiceRole(db, (tx) =>
      tx.query<{ inv: string }>(
        `SELECT public.allocate_business_invoice_number($1, 'VV', 2026, $2) AS inv`,
        [bizA, ownerA]
      )
    );
    assert.equal(nextInv.rows[0].inv, 'VV-2026-0005');
  } finally {
    await db.close();
  }
});

test('PGlite runtime: invoice allocation, sales creation, idempotency, ₹0 vs positive payments, rollbacks & tenant isolation', async () => {
  const db = await createSupabaseHarness();
  try {
    // 1. Run full migration sequence 001..005, then 006, then 007
    await applyMigrations001To005(db);
    await db.exec(readMigration('006_fix_order_status_and_invoice_sequence.sql'));
    await db.exec(readMigration('007_atomic_create_sale.sql'));

    const { ownerA, ownerB, bizA, bizB, prodA, prodZero, custA, custB } = await seedTwoTenants(db);
    const year = new Date().getFullYear();

    // 2 & 3. Invoice allocation + uniqueness across multiple sequential/queued calls & tenant isolation
    const allocatedA: string[] = [];
    for (let i = 0; i < 6; i += 1) {
      const r = await execAsServiceRole(db, (tx) =>
        tx.query<{ inv: string }>(
          `SELECT public.allocate_business_invoice_number($1, 'VV', $2, $3) AS inv`,
          [bizA, year, ownerA]
        )
      );
      allocatedA.push(r.rows[0].inv);
    }
    assert.deepEqual(allocatedA, [
      `VV-${year}-0001`,
      `VV-${year}-0002`,
      `VV-${year}-0003`,
      `VV-${year}-0004`,
      `VV-${year}-0005`,
      `VV-${year}-0006`,
    ]);
    assert.equal(new Set(allocatedA).size, 6);

    // Independent prefix 'VV-ORD' and independent tenant bizB
    const ordInvA = await execAsServiceRole(db, (tx) =>
      tx.query<{ inv: string }>(
        `SELECT public.allocate_business_invoice_number($1, 'VV-ORD', $2, $3) AS inv`,
        [bizA, year, ownerA]
      )
    );
    assert.equal(ordInvA.rows[0].inv, `VV-ORD-${year}-0001`);

    const invB = await execAsAuthenticated(db, ownerB, (tx) =>
      tx.query<{ inv: string }>(
        `SELECT public.allocate_business_invoice_number($1, 'VV', $2, $3) AS inv`,
        [bizB, year, ownerB]
      )
    );
    assert.equal(invB.rows[0].inv, `VV-${year}-0001`);

    // 4 & 5. Sale creation via create_sale_atomic & repeated idempotency key deduplication
    const saleItemsJson = JSON.stringify([
      {
        productId: prodA,
        productName: 'Toor Dal 1kg',
        quantity: 2,
        unit: 'kg',
        unitPrice: 150,
        costPriceSnapshot: 120,
        discountAmount: 0,
        lineTotal: 300,
      },
    ]);

    const sale1 = await execAsServiceRole(db, (tx) =>
      tx.query<{ res: { saleId: string; invoiceNumber: string; idempotent: boolean } }>(
        `SELECT public.create_sale_atomic(
           $1, $2, $3, 'Ramesh Customer', CURRENT_DATE,
           300, 0, 0, 300, 100, 'Mixed', 'voice', '2 kg toor dal mixed', 'Voice test sale',
           'sale-idem-key-1', $4::jsonb
         ) AS res`,
        [bizA, ownerA, custA, saleItemsJson]
      )
    );
    assert.equal(sale1.rows[0].res.idempotent, false);
    assert.equal(sale1.rows[0].res.invoiceNumber, `VV-${year}-0007`);

    // Repeat exact same idempotency_key: must NOT duplicate sale, payment, credit_tx, or deduct stock again
    const sale1Retry = await execAsServiceRole(db, (tx) =>
      tx.query<{ res: { saleId: string; invoiceNumber: string; idempotent: boolean } }>(
        `SELECT public.create_sale_atomic(
           $1, $2, $3, 'Ramesh Customer', CURRENT_DATE,
           300, 0, 0, 300, 100, 'Mixed', 'voice', '2 kg toor dal mixed', 'Voice test sale',
           'sale-idem-key-1', $4::jsonb
         ) AS res`,
        [bizA, ownerA, custA, saleItemsJson]
      )
    );
    assert.equal(sale1Retry.rows[0].res.idempotent, true);
    assert.equal(sale1Retry.rows[0].res.saleId, sale1.rows[0].res.saleId);
    assert.equal(sale1Retry.rows[0].res.invoiceNumber, sale1.rows[0].res.invoiceNumber);

    const saleCounts = await db.query<{
      sales_cnt: string;
      pay_cnt: string;
      cred_cnt: string;
      stock: string;
      cust_credit: string;
    }>(
      `SELECT
         (SELECT COUNT(*) FROM public.sales WHERE business_id = $1) AS sales_cnt,
         (SELECT COUNT(*) FROM public.payments WHERE business_id = $1) AS pay_cnt,
         (SELECT COUNT(*) FROM public.credit_transactions WHERE business_id = $1) AS cred_cnt,
         (SELECT available_stock FROM public.products WHERE id = $2) AS stock,
         (SELECT total_credit FROM public.customers WHERE id = $3) AS cust_credit`,
      [bizA, prodA, custA]
    );
    assert.equal(Number(saleCounts.rows[0].sales_cnt), 1);
    assert.equal(Number(saleCounts.rows[0].pay_cnt), 1);
    assert.equal(Number(saleCounts.rows[0].cred_cnt), 1);
    assert.equal(Number(saleCounts.rows[0].stock), 48); // 50 - 2 once
    assert.equal(Number(saleCounts.rows[0].cust_credit), 200); // 300 - 100 once

    // Transaction rollback in create_sale_atomic on invalid item quantity (CHECK quantity > 0)
    await assert.rejects(
      () =>
        execAsServiceRole(db, (tx) =>
          tx.query(
            `SELECT public.create_sale_atomic(
               $1, $2, $3, 'Ramesh Customer', CURRENT_DATE,
               150, 0, 0, 150, 150, 'Cash', 'manual', NULL, 'Bad qty rollback',
               'sale-idem-rollback-1', $4::jsonb
             )`,
            [
              bizA,
              ownerA,
              custA,
              JSON.stringify([
                { productId: prodA, productName: 'Toor Dal 1kg', quantity: 0, unit: 'kg', unitPrice: 150, lineTotal: 0 },
              ]),
            ]
          )
        ),
      (err: unknown) => (err as { code?: string }).code === '23514'
    );
    const postRollbackSales = await db.query<{ cnt: string }>(
      `SELECT COUNT(*) AS cnt FROM public.sales WHERE business_id = $1`,
      [bizA]
    );
    assert.equal(Number(postRollbackSales.rows[0].cnt), 1);

    // 6, 7 & 8. Storefront order completion: ₹0 order skips payments insert; positive order inserts payment
    const zeroOrderId = randomUUID();
    const posOrderId = randomUUID();
    await db.query(
      `INSERT INTO public.storefront_orders (
         id, business_id, order_code, customer_name, customer_phone, customer_address,
         fulfillment_type, payment_method, status, subtotal_amount, delivery_fee, total_amount
       ) VALUES
         ($1, $2, 'ORD-ZERO01', 'Ramesh Customer', '9811122233', 'Pune', 'delivery', 'cash_on_delivery', 'pending', 0, 0, 0),
         ($3, $2, 'ORD-POS001', 'Ramesh Customer', '9811122233', 'Pune', 'delivery', 'cash_on_delivery', 'pending', 300, 25, 325)`,
      [zeroOrderId, bizA, posOrderId]
    );
    await db.query(
      `INSERT INTO public.storefront_order_items (order_id, business_id, product_id, product_name, quantity, unit, unit_price, line_total)
       VALUES
         ($1, $2, $3, 'Free Promo Sample', 1, 'pcs', 0, 0),
         ($4, $2, $5, 'Toor Dal 1kg', 2, 'kg', 150, 300)`,
      [zeroOrderId, bizA, prodZero, posOrderId, prodA]
    );

    // Walk ₹0 order through full lifecycle including 'confirmed' alias & 'out_for_delivery' -> 'delivered'
    for (const nextSt of ['confirmed', 'preparing', 'ready', 'out_for_delivery', 'delivered']) {
      const r = await execAsServiceRole(db, (tx) =>
        tx.query<{ res: { status: string; saleId: string | null } }>(
          `SELECT public.update_storefront_order_status_atomic($1, $2, $3, $4, 'Asha Patel', '') AS res`,
          [bizA, zeroOrderId, nextSt, ownerA]
        )
      );
      assert.equal(r.rows[0].res.status, nextSt === 'confirmed' ? 'accepted' : nextSt);
    }

    const zeroOrderRow = await db.query<{ status: string; payment_status: string; sale_id: string }>(
      `SELECT status, payment_status, sale_id FROM public.storefront_orders WHERE id = $1`,
      [zeroOrderId]
    );
    assert.equal(zeroOrderRow.rows[0].status, 'delivered');
    assert.equal(zeroOrderRow.rows[0].payment_status, 'paid');
    assert.ok(zeroOrderRow.rows[0].sale_id);

    const zeroOrderPayments = await db.query<{ cnt: string }>(
      `SELECT COUNT(*) AS cnt FROM public.payments WHERE sale_id = $1`,
      [zeroOrderRow.rows[0].sale_id]
    );
    assert.equal(Number(zeroOrderPayments.rows[0].cnt), 0, '₹0 order must NOT insert a zero-amount payment row');

    // Retrying 'delivered' on finalized ₹0 order must be idempotent and return existing saleId
    const zeroRetry = await execAsServiceRole(db, (tx) =>
      tx.query<{ res: { noOp: boolean; idempotent: boolean; saleId: string; status: string } }>(
        `SELECT public.update_storefront_order_status_atomic($1, $2, 'delivered', $3, 'Asha Patel', '') AS res`,
        [bizA, zeroOrderId, ownerA]
      )
    );
    assert.equal(zeroRetry.rows[0].res.noOp, true);
    assert.equal(zeroRetry.rows[0].res.idempotent, true);
    assert.equal(zeroRetry.rows[0].res.saleId, zeroOrderRow.rows[0].sale_id);

    // Complete positive ₹325 order and verify payment record IS inserted with amount = 325
    for (const nextSt of ['accepted', 'out_for_delivery', 'delivered']) {
      await execAsServiceRole(db, (tx) =>
        tx.query(
          `SELECT public.update_storefront_order_status_atomic($1, $2, $3, $4, 'Asha Patel', '')`,
          [bizA, posOrderId, nextSt, ownerA]
        )
      );
    }
    const posOrderRow = await db.query<{ sale_id: string; payment_status: string }>(
      `SELECT sale_id, payment_status FROM public.storefront_orders WHERE id = $1`,
      [posOrderId]
    );
    assert.equal(posOrderRow.rows[0].payment_status, 'paid');
    const posPaymentRow = await db.query<{ amount: string; payment_direction: string }>(
      `SELECT amount, payment_direction FROM public.payments WHERE sale_id = $1`,
      [posOrderRow.rows[0].sale_id]
    );
    assert.equal(posPaymentRow.rows.length, 1);
    assert.equal(Number(posPaymentRow.rows[0].amount), 325);
    assert.equal(posPaymentRow.rows[0].payment_direction, 'incoming');

    // 9. Tenant isolation, SECURITY DEFINER authorization & RLS
    // 9a. anon cannot execute any of the 3 RPCs (REVOKE ALL FROM PUBLIC, anon)
    for (const callSql of [
      `SELECT public.allocate_business_invoice_number('${bizA}', 'VV', ${year}, NULL)`,
      `SELECT public.update_storefront_order_status_atomic('${bizA}', '${posOrderId}', 'delivered', NULL, 'Anon', '')`,
      `SELECT public.create_sale_atomic('${bizA}', NULL, NULL, NULL, CURRENT_DATE, 10, 0, 0, 10, 10, 'Cash', 'manual', NULL, '', NULL, '[]'::jsonb)`,
    ]) {
      await assert.rejects(
        () =>
          db.transaction(async (tx) => {
            await tx.exec(`SET LOCAL ROLE anon;`);
            await tx.exec(callSql);
          }),
        (err: unknown) => (err as { code?: string }).code === '42501'
      );
    }

    // 9b. Authenticated ownerB cannot mutate bizA via any RPC (42501)
    await assert.rejects(
      () =>
        execAsAuthenticated(db, ownerB, (tx) =>
          tx.query(`SELECT public.allocate_business_invoice_number($1, 'VV', $2, $3)`, [bizA, year, ownerB])
        ),
      (err: unknown) => (err as { code?: string }).code === '42501'
    );
    await assert.rejects(
      () =>
        execAsAuthenticated(db, ownerB, (tx) =>
          tx.query(`SELECT public.update_storefront_order_status_atomic($1, $2, 'accepted', $3, 'Hacker', '')`, [
            bizA,
            posOrderId,
            ownerB,
          ])
        ),
      (err: unknown) => (err as { code?: string }).code === '42501'
    );
    await assert.rejects(
      () =>
        execAsAuthenticated(db, ownerB, (tx) =>
          tx.query(
            `SELECT public.create_sale_atomic($1, $2, $3, NULL, CURRENT_DATE, 50, 0, 0, 50, 50, 'Cash', 'manual', NULL, '', NULL, $4::jsonb)`,
            [bizA, ownerB, custA, saleItemsJson]
          )
        ),
      (err: unknown) => (err as { code?: string }).code === '42501'
    );

    // 9c. service_role with NULL p_actor_user_id or cross-tenant actor fails with 42501
    await assert.rejects(
      () =>
        execAsServiceRole(db, (tx) =>
          tx.query(`SELECT public.allocate_business_invoice_number($1, 'VV', $2, NULL)`, [bizA, year])
        ),
      (err: unknown) => (err as { code?: string }).code === '42501'
    );
    await assert.rejects(
      () =>
        execAsServiceRole(db, (tx) =>
          tx.query(`SELECT public.allocate_business_invoice_number($1, 'VV', $2, $3)`, [bizA, year, ownerB])
        ),
      (err: unknown) => (err as { code?: string }).code === '42501'
    );

    // 9d. Cross-business customer_id rejected in create_sale_atomic (42501)
    await assert.rejects(
      () =>
        execAsServiceRole(db, (tx) =>
          tx.query(
            `SELECT public.create_sale_atomic($1, $2, $3, NULL, CURRENT_DATE, 300, 0, 0, 300, 300, 'Cash', 'manual', NULL, '', NULL, $4::jsonb)`,
            [bizA, ownerA, custB, saleItemsJson]
          )
        ),
      (err: unknown) => (err as { code?: string }).code === '42501'
    );

    // 9e. RLS isolation on business_invoice_counters and order_status_history when queried directly as authenticated ownerB
    await db.exec(`GRANT SELECT ON TABLE public.business_invoice_counters, public.order_status_history TO authenticated;`);
    const rlsVisible = await execAsAuthenticated(db, ownerB, async (tx) => {
      const counters = await tx.query<{ business_id: string }>(`SELECT business_id FROM public.business_invoice_counters`);
      const history = await tx.query<{ business_id: string }>(`SELECT business_id FROM public.order_status_history`);
      return { counters: counters.rows, history: history.rows };
    });
    assert.ok(rlsVisible.counters.every((r) => r.business_id === bizB));
    assert.ok(rlsVisible.history.every((r) => r.business_id === bizB));
  } finally {
    await db.close();
  }
});

test('PGlite runtime: pre-005/006 database allows out_for_delivery, rejects delivered (23514), and 006 fixes Mark as Delivered cleanly', async () => {
  const db = await createSupabaseHarness();
  try {
    // Apply 001..004 only (simulating production DB before 005/006)
    for (const file of [
      '001_initial_schema.sql',
      '002_storefront_orders_storage.sql',
      '003_card_cover_socials_image_source.sql',
      '004_smart_notifications_system.sql',
    ]) {
      await db.exec(readMigration(file));
    }

    const { ownerA, bizA } = await seedTwoTenants(db);
    const ordId = randomUUID();

    // Order placed and marked out_for_delivery works on 002 schema
    await db.query(
      `INSERT INTO public.storefront_orders (
         id, business_id, order_code, customer_name, customer_phone, customer_address,
         fulfillment_type, payment_method, status, subtotal_amount, delivery_fee, total_amount
       ) VALUES ($1, $2, 'ORD-DEL999', 'Sita Devi', '9811100022', 'Pune', 'delivery', 'cash_on_delivery', 'out_for_delivery', 240, 20, 260)`,
      [ordId, bizA]
    );

    // Pre-006: direct update to 'delivered' is rejected by 23514 check constraint
    await assert.rejects(
      () => db.query(`UPDATE public.storefront_orders SET status = 'delivered' WHERE id = $1`, [ordId]),
      (err: unknown) => (err as { code?: string }).code === '23514'
    );

    // Apply migration 006 (idempotently even when 005 was skipped)
    await db.exec(readMigration('006_fix_order_status_and_invoice_sequence.sql'));

    // Also verify singular storefront_order_status_check is cleaned up if a DB ever had it
    await db.exec(`
      ALTER TABLE public.storefront_orders DROP CONSTRAINT IF EXISTS storefront_orders_status_check;
      ALTER TABLE public.storefront_orders ADD CONSTRAINT storefront_order_status_check
        CHECK (status IN ('pending', 'accepted', 'preparing', 'ready', 'out_for_delivery', 'completed', 'rejected', 'cancelled'));
    `);
    await db.exec(readMigration('006_fix_order_status_and_invoice_sequence.sql'));

    // Now Mark as Delivered succeeds atomically on the existing out_for_delivery order
    const delRes = await execAsServiceRole(db, (tx) =>
      tx.query<{ res: { status: string; saleId: string; notFound: boolean } }>(
        `SELECT public.update_storefront_order_status_atomic($1, $2, 'delivered', $3, 'Owner A', 'Handed over') AS res`,
        [bizA, ordId, ownerA]
      )
    );
    assert.equal(delRes.rows[0].res.notFound, false);
    assert.equal(delRes.rows[0].res.status, 'delivered');
    assert.ok(delRes.rows[0].res.saleId);

    const checkRow = await db.query<{
      status: string;
      payment_status: string;
      delivered_at: string | null;
      sale_id: string | null;
    }>(
      `SELECT status, payment_status, delivered_at, sale_id FROM public.storefront_orders WHERE id = $1`,
      [ordId]
    );
    assert.equal(checkRow.rows[0].status, 'delivered');
    assert.equal(checkRow.rows[0].payment_status, 'paid');
    assert.ok(checkRow.rows[0].delivered_at);
    assert.equal(checkRow.rows[0].sale_id, delRes.rows[0].res.saleId);

    const histRow = await db.query<{ status: string }>(
      `SELECT status FROM public.order_status_history WHERE order_id = $1`,
      [ordId]
    );
    assert.deepEqual(histRow.rows.map((r) => r.status), ['delivered']);
  } finally {
    await db.close();
  }
});

