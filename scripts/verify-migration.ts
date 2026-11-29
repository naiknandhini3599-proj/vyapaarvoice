import { pathToFileURL } from 'node:url';
import type { Document } from 'mongodb';
import { calculateOutstandingCredit, roundCurrency, roundQty } from '../shared/finance.ts';
import { getSupabaseAdminClient } from '../server/supabase.ts';
import {
  closeMongoConnection,
  getMongoDb,
  MONGO_COLLECTIONS,
  type MongoCollectionName,
  type PostgresTableName,
} from '../server/db/mongodb.ts';
import { MIGRATION_TABLE_ORDER, transformPostgresRow } from './migrate-postgres-to-mongo.ts';

function num(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

export interface CollectionCountComparison {
  table: PostgresTableName;
  collection: MongoCollectionName;
  postgresCount: number;
  mongoCount: number;
  missingInMongo: number;
  extraInMongo: number;
  matched: boolean;
}

export interface FinancialTotalsSnapshot {
  totalInventoryAvailableStock: number;
  totalCustomerCredit: number;
  totalCustomerPaid: number;
  totalCustomerAdjustments: number;
  totalCustomerOutstanding: number;
  totalActiveSalesGross: number;
  totalActiveSalesNet: number;
  totalActiveSalesPaid: number;
  totalActiveExpenses: number;
  totalIncomingPayments: number;
  totalOutgoingRefunds: number;
  totalStorefrontOrders: number;
}

export interface MigrationVerificationReport {
  allMatched: boolean;
  collections: CollectionCountComparison[];
  postgresTotals: FinancialTotalsSnapshot;
  mongoTotals: FinancialTotalsSnapshot;
  metricMismatches: Array<{
    metric: keyof FinancialTotalsSnapshot;
    postgresValue: number;
    mongoValue: number;
  }>;
}

export function computeFinancialTotalsFromMongoDocs(datasets: {
  products: Document[];
  customers: Document[];
  sales: Document[];
  expenses: Document[];
  payments: Document[];
  orders: Document[];
}): FinancialTotalsSnapshot {
  let totalInventoryAvailableStock = 0;
  for (const p of datasets.products) {
    totalInventoryAvailableStock = roundQty(totalInventoryAvailableStock + num(p.availableStock));
  }

  let totalCustomerCredit = 0;
  let totalCustomerPaid = 0;
  let totalCustomerAdjustments = 0;
  let totalCustomerOutstanding = 0;
  for (const c of datasets.customers) {
    const credit = roundCurrency(num(c.totalCredit));
    const paid = roundCurrency(num(c.totalPaid));
    const adj = roundCurrency(num(c.totalAdjustments));
    const out =
      c.outstandingBalance !== undefined
        ? roundCurrency(num(c.outstandingBalance))
        : calculateOutstandingCredit({
            creditGiven: credit,
            paymentsReceived: paid,
            validAdjustments: adj,
          });
    totalCustomerCredit = roundCurrency(totalCustomerCredit + credit);
    totalCustomerPaid = roundCurrency(totalCustomerPaid + paid);
    totalCustomerAdjustments = roundCurrency(totalCustomerAdjustments + adj);
    totalCustomerOutstanding = roundCurrency(totalCustomerOutstanding + out);
  }

  let totalActiveSalesGross = 0;
  let totalActiveSalesNet = 0;
  let totalActiveSalesPaid = 0;
  for (const s of datasets.sales) {
    if (s.status === 'cancelled') continue;
    totalActiveSalesGross = roundCurrency(totalActiveSalesGross + num(s.grossAmount));
    totalActiveSalesNet = roundCurrency(totalActiveSalesNet + num(s.netAmount));
    totalActiveSalesPaid = roundCurrency(totalActiveSalesPaid + num(s.paidAmount));
  }

  let totalActiveExpenses = 0;
  for (const e of datasets.expenses) {
    if (e.status === 'active') {
      totalActiveExpenses = roundCurrency(totalActiveExpenses + num(e.amount));
    }
  }

  let totalIncomingPayments = 0;
  let totalOutgoingRefunds = 0;
  for (const p of datasets.payments) {
    if (p.paymentDirection === 'outgoing_refund') {
      totalOutgoingRefunds = roundCurrency(totalOutgoingRefunds + num(p.amount));
    } else {
      totalIncomingPayments = roundCurrency(totalIncomingPayments + num(p.amount));
    }
  }

  let totalStorefrontOrders = 0;
  for (const o of datasets.orders) {
    if (o.status !== 'cancelled' && o.status !== 'rejected') {
      totalStorefrontOrders = roundCurrency(totalStorefrontOrders + num(o.totalAmount));
    }
  }

  return {
    totalInventoryAvailableStock,
    totalCustomerCredit,
    totalCustomerPaid,
    totalCustomerAdjustments,
    totalCustomerOutstanding,
    totalActiveSalesGross,
    totalActiveSalesNet,
    totalActiveSalesPaid,
    totalActiveExpenses,
    totalIncomingPayments,
    totalOutgoingRefunds,
    totalStorefrontOrders,
  };
}

export function compareMigrationDatasets(
  pgTransformedByTable: Record<PostgresTableName, Document[]>,
  mongoDocsByCollection: Record<MongoCollectionName, Document[]>
): MigrationVerificationReport {
  const collections: CollectionCountComparison[] = [];

  for (const table of MIGRATION_TABLE_ORDER) {
    const collection = MONGO_COLLECTIONS[table];
    const pgDocs = pgTransformedByTable[table] || [];
    const mongoDocs = mongoDocsByCollection[collection] || [];

    const pgIds = new Set(pgDocs.map((d) => String(d.id)));
    const mongoIds = new Set(mongoDocs.map((d) => String(d.id)));

    let missingInMongo = 0;
    for (const id of pgIds) {
      if (!mongoIds.has(id)) missingInMongo += 1;
    }
    let extraInMongo = 0;
    for (const id of mongoIds) {
      if (!pgIds.has(id)) extraInMongo += 1;
    }

    const matched = pgDocs.length === mongoDocs.length && missingInMongo === 0 && extraInMongo === 0;
    collections.push({
      table,
      collection,
      postgresCount: pgDocs.length,
      mongoCount: mongoDocs.length,
      missingInMongo,
      extraInMongo,
      matched,
    });
  }

  const postgresTotals = computeFinancialTotalsFromMongoDocs({
    products: pgTransformedByTable.products || [],
    customers: pgTransformedByTable.customers || [],
    sales: pgTransformedByTable.sales || [],
    expenses: pgTransformedByTable.expenses || [],
    payments: pgTransformedByTable.payments || [],
    orders: pgTransformedByTable.storefront_orders || [],
  });

  const mongoTotals = computeFinancialTotalsFromMongoDocs({
    products: mongoDocsByCollection[MONGO_COLLECTIONS.products] || [],
    customers: mongoDocsByCollection[MONGO_COLLECTIONS.customers] || [],
    sales: mongoDocsByCollection[MONGO_COLLECTIONS.sales] || [],
    expenses: mongoDocsByCollection[MONGO_COLLECTIONS.expenses] || [],
    payments: mongoDocsByCollection[MONGO_COLLECTIONS.payments] || [],
    orders: mongoDocsByCollection[MONGO_COLLECTIONS.storefront_orders] || [],
  });

  const metricMismatches: MigrationVerificationReport['metricMismatches'] = [];
  for (const key of Object.keys(postgresTotals) as Array<keyof FinancialTotalsSnapshot>) {
    if (Math.abs(postgresTotals[key] - mongoTotals[key]) > 0.001) {
      metricMismatches.push({
        metric: key,
        postgresValue: postgresTotals[key],
        mongoValue: mongoTotals[key],
      });
    }
  }

  const allMatched = collections.every((c) => c.matched) && metricMismatches.length === 0;
  return {
    allMatched,
    collections,
    postgresTotals,
    mongoTotals,
    metricMismatches,
  };
}

async function fetchAllPostgresRows(table: PostgresTableName): Promise<Record<string, unknown>[]> {
  const supabase = getSupabaseAdminClient();
  if (!supabase) {
    throw new Error('Supabase server admin client is not configured (SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY missing).');
  }

  const all: Record<string, unknown>[] = [];
  const pageSize = 1000;
  let offset = 0;

  while (true) {
    const { data, error } = await supabase
      .from(table)
      .select('*')
      .order('id', { ascending: true })
      .range(offset, offset + pageSize - 1);

    if (error) {
      if (/relation .* does not exist|schema cache/i.test(error.message)) {
        return [];
      }
      throw new Error(`Failed reading PostgreSQL table "${table}": ${error.message}`);
    }
    const rows = (data || []) as Record<string, unknown>[];
    all.push(...rows);
    if (rows.length < pageSize) break;
    offset += pageSize;
  }

  return all;
}

export async function verifyPostgresToMongoMigration(): Promise<MigrationVerificationReport> {
  const db = await getMongoDb({ skipBootstrap: true });
  const pgTransformedByTable = {} as Record<PostgresTableName, Document[]>;
  const mongoDocsByCollection = {} as Record<MongoCollectionName, Document[]>;

  for (const table of MIGRATION_TABLE_ORDER) {
    const collection = MONGO_COLLECTIONS[table];
    const [pgRows, mongoDocs] = await Promise.all([
      fetchAllPostgresRows(table),
      db.collection(collection).find({}).toArray(),
    ]);
    pgTransformedByTable[table] = pgRows.map((r) => transformPostgresRow(table, r));
    mongoDocsByCollection[collection] = mongoDocs;
  }

  return compareMigrationDatasets(pgTransformedByTable, mongoDocsByCollection);
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    console.log(
      [
        'VyapaarVoice PostgreSQL vs MongoDB Migration Verification',
        '',
        'Usage:',
        '  npx tsx scripts/verify-migration.ts',
        '',
        'Compares row counts across all 22 entities, UUID ID parity, inventory quantities,',
        'customer credit/payment balances, sales totals, expenses, and storefront orders.',
      ].join('\n')
    );
    return;
  }

  try {
    const report = await verifyPostgresToMongoMigration();
    console.log('=== Collection Count Parity (22 Entities) ===');
    for (const c of report.collections) {
      const status = c.matched ? 'PASS' : 'FAIL';
      console.log(
        `[${status}] ${c.table.padEnd(24)} -> ${c.collection.padEnd(20)} | pg=${c.postgresCount} mongo=${c.mongoCount} missing=${c.missingInMongo} extra=${c.extraInMongo}`
      );
    }

    console.log('\n=== Inventory & Financial Parity ===');
    for (const key of Object.keys(report.postgresTotals) as Array<keyof FinancialTotalsSnapshot>) {
      const pgVal = report.postgresTotals[key];
      const mgVal = report.mongoTotals[key];
      const ok = Math.abs(pgVal - mgVal) <= 0.001;
      console.log(`[${ok ? 'PASS' : 'FAIL'}] ${key.padEnd(32)} | pg=${pgVal} mongo=${mgVal}`);
    }

    if (!report.allMatched) {
      console.error('\nVerification FAILED: Mismatches detected between PostgreSQL and MongoDB.');
      process.exitCode = 1;
    } else {
      console.log('\nVerification PASSED: 100% parity across all 22 entities and financial aggregates.');
    }
  } finally {
    await closeMongoConnection();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error('[verify] Fatal error:', err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
