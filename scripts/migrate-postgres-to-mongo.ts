import { pathToFileURL } from 'node:url';
import type { Document } from 'mongodb';
import { calculateOutstandingCredit, roundCurrency, roundQty } from '../shared/finance.ts';
import { getSupabaseAdminClient } from '../server/supabase.ts';
import {
  closeMongoConnection,
  ensureMongoCollectionsAndIndexes,
  getMongoDb,
  MONGO_COLLECTIONS,
  type MongoCollectionName,
  type PostgresTableName,
} from '../server/db/mongodb.ts';

export const MIGRATION_TABLE_ORDER: PostgresTableName[] = [
  'profiles',
  'businesses',
  'business_members',
  'customers',
  'products',
  'sales',
  'sale_items',
  'expenses',
  'credit_transactions',
  'payments',
  'sales_returns',
  'stock_movements',
  'business_reminders',
  'business_cards',
  'feedback_requests',
  'issue_reports',
  'audit_logs',
  'ai_conversations',
  'ai_messages',
  'storefront_orders',
  'storefront_order_items',
  'push_subscriptions',
];

function num(v: unknown, fallback = 0): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function iso(v: unknown, fallback = new Date(0).toISOString()): string {
  if (!v) return fallback;
  const s = String(v).trim();
  if (!s) return fallback;
  const parsed = new Date(s);
  return Number.isNaN(parsed.getTime()) ? s : parsed.toISOString();
}

function dateStr(v: unknown): string {
  if (!v) return new Date(0).toISOString().slice(0, 10);
  return String(v).slice(0, 10);
}

function nullableStr(v: unknown): string | null {
  if (v === undefined || v === null) return null;
  const s = String(v).trim();
  return s ? s : null;
}

export function transformPostgresRow(table: PostgresTableName, row: Record<string, unknown>): Document {
  const nowFallback = new Date().toISOString();
  switch (table) {
    case 'profiles': {
      const id = String(row.id);
      return {
        id,
        supabaseUserId: id,
        fullName: String(row.full_name || ''),
        email: row.email !== undefined && row.email !== null ? String(row.email) : null,
        mobileNumber: row.mobile_number !== undefined && row.mobile_number !== null ? String(row.mobile_number) : null,
        preferredLanguage: String(row.preferred_language || 'en'),
        avatarUrl: row.avatar_url !== undefined && row.avatar_url !== null ? String(row.avatar_url) : null,
        createdAt: iso(row.created_at, nowFallback),
        updatedAt: iso(row.updated_at, iso(row.created_at, nowFallback)),
      };
    }
    case 'businesses':
      return {
        id: String(row.id),
        ownerSupabaseUserId: String(row.owner_id),
        name: String(row.name || 'VyapaarVoice Store'),
        ownerName: String(row.owner_name || ''),
        businessType: String(row.business_type || 'Kirana & General Store'),
        location: String(row.location || ''),
        address: String(row.address || ''),
        phone: String(row.phone || ''),
        logoUrl: String(row.logo_url || ''),
        currency: String(row.currency || 'INR'),
        preferredLanguage: String(row.preferred_language || 'en'),
        gstRegistered: Boolean(row.gst_registered),
        gstin: nullableStr(row.gstin),
        slug: nullableStr(row.slug),
        createdAt: iso(row.created_at, nowFallback),
        updatedAt: iso(row.updated_at, iso(row.created_at, nowFallback)),
      };
    case 'business_members':
      return {
        id: String(row.id),
        businessId: String(row.business_id),
        supabaseUserId: String(row.user_id),
        role: String(row.role || 'owner'),
        status: 'active',
        createdAt: iso(row.created_at, nowFallback),
      };
    case 'customers': {
      const totalCredit = roundCurrency(num(row.total_credit));
      const totalPaid = roundCurrency(num(row.total_paid));
      const totalAdjustments = roundCurrency(num(row.total_adjustments));
      const outstandingBalance =
        row.outstanding_balance !== undefined && row.outstanding_balance !== null
          ? roundCurrency(num(row.outstanding_balance))
          : calculateOutstandingCredit({
              creditGiven: totalCredit,
              paymentsReceived: totalPaid,
              validAdjustments: totalAdjustments,
            });
      return {
        id: String(row.id),
        businessId: String(row.business_id),
        name: String(row.name || ''),
        phone: String(row.phone || ''),
        address: String(row.address || ''),
        notes: String(row.notes || ''),
        totalCredit,
        totalPaid,
        totalAdjustments,
        outstandingBalance,
        createdAt: iso(row.created_at, nowFallback),
        updatedAt: iso(row.updated_at, iso(row.created_at, nowFallback)),
      };
    }
    case 'products':
      return {
        id: String(row.id),
        businessId: String(row.business_id),
        name: String(row.name || ''),
        brand: String(row.brand || ''),
        sku: String(row.sku || ''),
        barcode: String(row.barcode || ''),
        aliases: Array.isArray(row.aliases) ? row.aliases.map(String) : [],
        category: String(row.category || 'General Groceries'),
        unit: String(row.unit || 'pcs'),
        purchasePrice: roundCurrency(num(row.purchase_price)),
        sellingPrice: roundCurrency(num(row.selling_price)),
        openingStock: roundQty(num(row.opening_stock)),
        availableStock: roundQty(num(row.available_stock)),
        minStockLevel: roundQty(num(row.min_stock_level, 5)),
        isActive: row.is_active !== false,
        description: String(row.description || ''),
        imageUrl: String(row.image_url || ''),
        showInStorefront: row.show_in_storefront !== false,
        createdAt: iso(row.created_at, nowFallback),
        updatedAt: iso(row.updated_at, iso(row.created_at, nowFallback)),
      };
    case 'sales':
      return {
        id: String(row.id),
        businessId: String(row.business_id),
        customerId: nullableStr(row.customer_id),
        invoiceNumber: String(row.invoice_number),
        saleDate: dateStr(row.sale_date),
        grossAmount: roundCurrency(num(row.gross_amount)),
        discountAmount: roundCurrency(num(row.discount_amount)),
        taxAmount: roundCurrency(num(row.tax_amount)),
        netAmount: roundCurrency(num(row.net_amount)),
        paidAmount: roundCurrency(num(row.paid_amount)),
        paymentMode: String(row.payment_mode || 'Cash'),
        status: String(row.status || 'completed'),
        source: String(row.source || 'manual'),
        voiceTranscript: nullableStr(row.voice_transcript),
        notes: String(row.notes || ''),
        idempotencyKey: nullableStr(row.idempotency_key),
        createdBy: nullableStr(row.created_by),
        createdAt: iso(row.created_at, nowFallback),
        updatedAt: iso(row.updated_at, iso(row.created_at, nowFallback)),
      };
    case 'sale_items':
      return {
        id: String(row.id),
        businessId: String(row.business_id),
        saleId: String(row.sale_id),
        productId: nullableStr(row.product_id),
        productName: String(row.product_name || ''),
        quantity: roundQty(num(row.quantity)),
        returnedQuantity: roundQty(num(row.returned_quantity)),
        unit: String(row.unit || 'pcs'),
        unitPrice: roundCurrency(num(row.unit_price)),
        costPriceSnapshot: roundCurrency(num(row.cost_price_snapshot)),
        discountAmount: roundCurrency(num(row.discount_amount)),
        lineTotal: roundCurrency(num(row.line_total)),
        createdAt: iso(row.created_at, nowFallback),
      };
    case 'expenses':
      return {
        id: String(row.id),
        businessId: String(row.business_id),
        title: String(row.title || ''),
        category: String(row.category || 'Operating Expense'),
        expenseDate: dateStr(row.expense_date),
        amount: roundCurrency(num(row.amount)),
        paymentMode: String(row.payment_mode || 'Cash'),
        notes: String(row.notes || ''),
        source: String(row.source || 'manual'),
        voiceTranscript: nullableStr(row.voice_transcript),
        status: String(row.status || 'active'),
        idempotencyKey: nullableStr(row.idempotency_key),
        createdBy: nullableStr(row.created_by),
        createdAt: iso(row.created_at, nowFallback),
        updatedAt: iso(row.updated_at, iso(row.created_at, nowFallback)),
      };
    case 'credit_transactions':
      return {
        id: String(row.id),
        businessId: String(row.business_id),
        customerId: String(row.customer_id),
        saleId: nullableStr(row.sale_id),
        entryType: String(row.entry_type || 'credit_given'),
        amount: roundCurrency(num(row.amount)),
        transactionDate: dateStr(row.transaction_date),
        note: String(row.note || ''),
        source: String(row.source || 'manual'),
        idempotencyKey: nullableStr(row.idempotency_key),
        createdBy: nullableStr(row.created_by),
        createdAt: iso(row.created_at, nowFallback),
      };
    case 'payments':
      return {
        id: String(row.id),
        businessId: String(row.business_id),
        customerId: nullableStr(row.customer_id),
        saleId: nullableStr(row.sale_id),
        paymentDirection: String(row.payment_direction || 'incoming'),
        amount: roundCurrency(num(row.amount)),
        paymentMode: String(row.payment_mode || 'Cash'),
        paymentDate: dateStr(row.payment_date),
        referenceNumber: String(row.reference_number || ''),
        note: String(row.note || ''),
        source: String(row.source || 'manual'),
        idempotencyKey: nullableStr(row.idempotency_key),
        createdBy: nullableStr(row.created_by),
        createdAt: iso(row.created_at, nowFallback),
      };
    case 'sales_returns':
      return {
        id: String(row.id),
        businessId: String(row.business_id),
        saleId: String(row.sale_id),
        saleItemId: nullableStr(row.sale_item_id),
        productId: nullableStr(row.product_id),
        customerId: nullableStr(row.customer_id),
        returnedQuantity: roundQty(num(row.returned_quantity)),
        returnAmount: roundCurrency(num(row.return_amount)),
        refundMode: String(row.refund_mode || 'Cash'),
        reason: String(row.reason || ''),
        returnDate: dateStr(row.return_date),
        idempotencyKey: nullableStr(row.idempotency_key),
        createdBy: nullableStr(row.created_by),
        createdAt: iso(row.created_at, nowFallback),
      };
    case 'stock_movements':
      return {
        id: String(row.id),
        businessId: String(row.business_id),
        productId: String(row.product_id),
        movementType: String(row.movement_type || 'adjustment'),
        quantityDelta: roundQty(num(row.quantity_delta)),
        balanceAfter: roundQty(num(row.balance_after)),
        referenceType: nullableStr(row.reference_type),
        referenceId: nullableStr(row.reference_id),
        note: String(row.note || ''),
        createdBy: nullableStr(row.created_by),
        createdAt: iso(row.created_at, nowFallback),
      };
    case 'business_reminders':
      return {
        id: String(row.id),
        businessId: String(row.business_id),
        title: String(row.title || ''),
        category: String(row.category || 'General'),
        dueDate: dateStr(row.due_date),
        dueTime: nullableStr(row.due_time),
        customerId: nullableStr(row.customer_id),
        isCompleted: Boolean(row.is_completed),
        source: String(row.source || 'manual'),
        lastNotifiedAt: row.last_notified_at ? iso(row.last_notified_at) : null,
        createdAt: iso(row.created_at, nowFallback),
        updatedAt: iso(row.updated_at, iso(row.created_at, nowFallback)),
      };
    case 'business_cards':
      return {
        id: String(row.id),
        businessId: String(row.business_id),
        templateId: String(row.template_id || 'golden-3d'),
        primaryColor: String(row.primary_color || '#EA580C'),
        accentColor: String(row.accent_color || '#F59E0B'),
        tagline: String(row.tagline || ''),
        description: String(row.description || ''),
        openingHours: String(row.opening_hours || '9:00 AM - 9:00 PM'),
        address: String(row.address || ''),
        contactNumber: String(row.contact_number || ''),
        websiteUrl: String(row.website_url || ''),
        categories: Array.isArray(row.categories) ? row.categories.map(String) : [],
        isPublished: Boolean(row.is_published),
        publicSlug: String(row.public_slug || `vyapaar-${String(row.business_id).slice(0, 8)}`),
        allowPickup: row.allow_pickup !== false,
        allowDelivery: row.allow_delivery !== false,
        createdAt: iso(row.created_at, nowFallback),
        updatedAt: iso(row.updated_at, iso(row.created_at, nowFallback)),
      };
    case 'feedback_requests':
      return {
        id: String(row.id),
        businessId: String(row.business_id),
        userId: String(row.user_id),
        referenceCode: nullableStr(row.reference_code),
        category: String(row.category || 'Feature'),
        priority: String(row.priority || 'medium'),
        title: String(row.title || ''),
        description: String(row.description || ''),
        status: String(row.status || 'Submitted'),
        adminResponse: nullableStr(row.admin_response),
        internalNote: nullableStr(row.internal_note),
        businessName: nullableStr(row.business_name),
        userEmail: nullableStr(row.user_email),
        createdAt: iso(row.created_at, nowFallback),
        updatedAt: iso(row.updated_at, iso(row.created_at, nowFallback)),
      };
    case 'issue_reports':
      return {
        id: String(row.id),
        businessId: String(row.business_id),
        userId: String(row.user_id),
        referenceCode: nullableStr(row.reference_code),
        title: String(row.title || ''),
        severity: String(row.severity || 'medium'),
        description: String(row.description || ''),
        contextDetails:
          row.context_details && typeof row.context_details === 'object' ? row.context_details : {},
        status: String(row.status || 'Submitted'),
        adminResponse: nullableStr(row.admin_response),
        internalNote: nullableStr(row.internal_note),
        businessName: nullableStr(row.business_name),
        userEmail: nullableStr(row.user_email),
        createdAt: iso(row.created_at, nowFallback),
        updatedAt: iso(row.updated_at, iso(row.created_at, nowFallback)),
      };
    case 'audit_logs':
      return {
        id: String(row.id),
        businessId: String(row.business_id),
        actorSupabaseUserId: nullableStr(row.actor_user_id),
        entityType: String(row.entity_type || ''),
        entityId: nullableStr(row.entity_id),
        action: String(row.action || ''),
        beforeData: row.before_data ?? null,
        afterData: row.after_data ?? null,
        createdAt: iso(row.created_at, nowFallback),
      };
    case 'ai_conversations':
      return {
        id: String(row.id),
        businessId: String(row.business_id),
        supabaseUserId: String(row.user_id),
        title: String(row.title || 'New Co-Pilot Chat'),
        createdAt: iso(row.created_at, nowFallback),
        updatedAt: iso(row.updated_at, iso(row.created_at, nowFallback)),
      };
    case 'ai_messages':
      return {
        id: String(row.id),
        conversationId: String(row.conversation_id),
        businessId: String(row.business_id),
        role: String(row.role || 'user'),
        content: String(row.content || ''),
        detectedLanguage: nullableStr(row.detected_language),
        languageMode: String(row.language_mode || 'auto'),
        createdAt: iso(row.created_at, nowFallback),
      };
    case 'storefront_orders':
      return {
        id: String(row.id),
        businessId: String(row.business_id),
        orderCode: String(row.order_code),
        customerName: String(row.customer_name || ''),
        customerPhone: String(row.customer_phone || ''),
        customerAddress: String(row.customer_address || ''),
        fulfillmentType: String(row.fulfillment_type || 'pickup'),
        paymentMethod: String(row.payment_method || 'cash_on_pickup'),
        notes: String(row.notes || ''),
        status: String(row.status || 'pending'),
        totalAmount: roundCurrency(num(row.total_amount)),
        saleId: nullableStr(row.sale_id),
        idempotencyKey: nullableStr(row.idempotency_key),
        createdAt: iso(row.created_at, nowFallback),
        updatedAt: iso(row.updated_at, iso(row.created_at, nowFallback)),
      };
    case 'storefront_order_items':
      return {
        id: String(row.id),
        orderId: String(row.order_id),
        businessId: String(row.business_id),
        productId: nullableStr(row.product_id),
        productName: String(row.product_name || ''),
        quantity: roundQty(num(row.quantity)),
        unit: String(row.unit || 'pcs'),
        unitPrice: roundCurrency(num(row.unit_price)),
        lineTotal: roundCurrency(num(row.line_total)),
        createdAt: iso(row.created_at, nowFallback),
      };
    case 'push_subscriptions':
      return {
        id: String(row.id),
        businessId: String(row.business_id),
        supabaseUserId: nullableStr(row.user_id),
        endpoint: String(row.endpoint),
        p256dh: String(row.p256dh),
        auth: String(row.auth),
        userAgent: String(row.user_agent || '').slice(0, 250),
        createdAt: iso(row.created_at, nowFallback),
        updatedAt: iso(row.updated_at, iso(row.created_at, nowFallback)),
      };
  }
}

export interface TableMigrationResult {
  table: PostgresTableName;
  collection: MongoCollectionName;
  postgresCount: number;
  insertedCount: number;
  existingOrSkippedCount: number;
  updatedCount: number;
  errors: string[];
}

export async function runPostgresToMongoMigration(options: {
  dryRun?: boolean;
  overwrite?: boolean;
  batchSize?: number;
} = {}): Promise<TableMigrationResult[]> {
  const dryRun = Boolean(options.dryRun);
  const overwrite = Boolean(options.overwrite);
  const batchSize = Math.max(10, Math.min(2000, options.batchSize || 500));

  const supabase = getSupabaseAdminClient();
  if (!supabase) {
    throw new Error('Supabase server admin client is not configured (SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY missing).');
  }

  const db = dryRun ? null : await getMongoDb({ skipBootstrap: true });
  if (db) {
    await ensureMongoCollectionsAndIndexes(db);
  }

  const results: TableMigrationResult[] = [];

  for (const table of MIGRATION_TABLE_ORDER) {
    const collection = MONGO_COLLECTIONS[table];
    const tableResult: TableMigrationResult = {
      table,
      collection,
      postgresCount: 0,
      insertedCount: 0,
      existingOrSkippedCount: 0,
      updatedCount: 0,
      errors: [],
    };

    let offset = 0;
    while (true) {
      const { data, error } = await supabase
        .from(table)
        .select('*')
        .order('id', { ascending: true })
        .range(offset, offset + batchSize - 1);

      if (error) {
        if (/relation .* does not exist|schema cache/i.test(error.message)) {
          tableResult.errors.push(`Skipped missing PostgreSQL table "${table}": ${error.message}`);
          break;
        }
        throw new Error(`Failed reading "${table}" at offset ${offset}: ${error.message}`);
      }

      const rows = (data || []) as Record<string, unknown>[];
      if (rows.length === 0) break;

      tableResult.postgresCount += rows.length;
      const docs = rows.map((row) => transformPostgresRow(table, row));

      if (dryRun) {
        tableResult.insertedCount += docs.length;
      } else if (db) {
        const col = db.collection(collection);
        const ops = docs.map((doc) => ({
          updateOne: {
            filter: { id: doc.id },
            update: overwrite ? { $set: doc } : { $setOnInsert: doc },
            upsert: true,
          },
        }));
        const writeRes = await col.bulkWrite(ops, { ordered: false });
        tableResult.insertedCount += writeRes.upsertedCount;
        tableResult.updatedCount += writeRes.modifiedCount;
        tableResult.existingOrSkippedCount += docs.length - writeRes.upsertedCount - writeRes.modifiedCount;
      }

      if (rows.length < batchSize) break;
      offset += batchSize;
    }

    results.push(tableResult);
  }

  return results;
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    console.log(
      [
        'VyapaarVoice PostgreSQL -> MongoDB Atlas Idempotent Migration',
        '',
        'Usage:',
        '  npx tsx scripts/migrate-postgres-to-mongo.ts [--dry-run] [--overwrite] [--batch-size=500]',
        '',
        'Options:',
        '  --dry-run        Read and transform PostgreSQL records without writing to MongoDB',
        '  --overwrite      Update existing MongoDB documents (default uses $setOnInsert to preserve newer data)',
        '  --batch-size=N   Rows fetched and upserted per batch (default: 500)',
      ].join('\n')
    );
    return;
  }

  const dryRun = args.includes('--dry-run');
  const overwrite = args.includes('--overwrite');
  const batchArg = args.find((a) => a.startsWith('--batch-size='));
  const batchSize = batchArg ? Number(batchArg.split('=')[1]) : 500;

  try {
    console.log(
      `[migrate] Starting PostgreSQL -> MongoDB migration (dryRun=${dryRun}, overwrite=${overwrite}, batchSize=${batchSize})`
    );
    const summary = await runPostgresToMongoMigration({ dryRun, overwrite, batchSize });
    for (const row of summary) {
      console.log(
        `[migrate] ${row.table.padEnd(24)} -> ${row.collection.padEnd(20)} | pg=${row.postgresCount} inserted=${row.insertedCount} updated=${row.updatedCount} existing/skipped=${row.existingOrSkippedCount}${
          row.errors.length ? ` errors=${row.errors.join('; ')}` : ''
        }`
      );
    }
    const totalErrors = summary.reduce((acc, s) => acc + s.errors.length, 0);
    if (totalErrors > 0) {
      process.exitCode = 1;
    }
  } finally {
    await closeMongoConnection();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error('[migrate] Fatal error:', err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
