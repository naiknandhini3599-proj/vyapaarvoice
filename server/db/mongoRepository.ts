import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { User } from '@supabase/supabase-js';
import type { ClientSession, Db, Document, Filter, FindOptions, Sort, UpdateFilter } from 'mongodb';
import type {
  AiConversationRecord,
  AiMessageRecord,
  AppModuleId,
  AppNotificationRecord,
  AuditLogRecord,
  AuthorizedBusinessSummary,
  BulkImportResult,
  BulkProductImportRow,
  BusinessCardRecord,
  BusinessProfile,
  BusinessReminderRecord,
  BusinessWorkspaceSnapshot,
  CreditTransactionRecord,
  CustomerRecord,
  ExpenseRecord,
  FeedbackRequestRecord,
  IssueReportRecord,
  LanguageCode,
  NotificationCategory,
  NotificationDeliveryStatus,
  NotificationPreferences,
  NotificationPriority,
  PaymentRecord,
  ProductRecord,
  PublicStorefrontPayload,
  PublicStorefrontUnavailablePayload,
  PushSubscriptionDevice,
  SaleItemRecord,
  SaleRecord,
  SalesReturnRecord,
  StockMovementRecord,
  StorefrontOrderItemRecord,
  StorefrontOrderRecord,
  StorefrontOrderStatus,
  StorefrontOrderStatusHistoryEntry,
  SupportTicketItem,
} from '../../shared/types.ts';
import {
  buildDefaultNotificationPreferences,
  deriveDeviceLabel,
  normalizeNotificationPreferences,
} from '../../shared/notifications.ts';
import {
  normalizeStorefrontCardConfig,
  type StorefrontPayloadWithPreview,
} from '../../shared/storefront.ts';
import {
  canTransitionOrderStatus,
  isTerminalOrderStatus,
} from '../../shared/orders.ts';
import type { CreateAppNotificationInput, ListNotificationsOptions } from '../db.ts';
import {
  calculateLineTotal,
  calculateOutstandingCredit,
  detectAccountingIssues,
  roundCurrency,
  roundQty,
} from '../../shared/finance.ts';
import { buildSnapshotFromRaw, type CreateSaleInput } from '../demoStore.ts';
import { resolveProductPrimaryImage } from '../../shared/productImageCatalog.ts';
import {
  ensureNotificationCollectionsAndIndexes,
  getMongoDb,
  MONGO_COLLECTIONS,
  NOTIFICATION_MONGO_COLLECTIONS,
  withMongoTransaction,
  type MongoCollectionName,
} from './mongodb.ts';

export type BusinessRole = 'owner' | 'manager' | 'staff';

const SUPPORTED_LANGUAGES: LanguageCode[] = ['en', 'hi', 'mr', 'gu', 'kn', 'te', 'ta', 'hinglish'];

export class ForbiddenBusinessError extends Error {
  statusCode = 403;
  code = 'FORBIDDEN_BUSINESS_ACCESS';
  constructor(message = 'You do not have permission to access this business account.') {
    super(message);
    this.name = 'ForbiddenBusinessError';
  }
}

export class BusinessOnboardingRequiredError extends Error {
  code = 'BUSINESS_SETUP_REQUIRED';
  suggestedProfile: {
    ownerName: string;
    mobileNumber: string;
    preferredLanguage: LanguageCode;
    email: string;
  };
  constructor(suggestedProfile: {
    ownerName: string;
    mobileNumber: string;
    preferredLanguage: LanguageCode;
    email: string;
  }) {
    super('Complete your business profile to activate your workspace.');
    this.name = 'BusinessOnboardingRequiredError';
    this.suggestedProfile = suggestedProfile;
  }
}

export interface MongoTxContext {
  db: Db;
  session?: ClientSession;
}

export interface MongoRepositoryDeps {
  getDb: () => Promise<Db>;
  withTransaction: <T>(fn: (ctx: MongoTxContext) => Promise<T>) => Promise<T>;
  nowIso?: () => string;
  generateId?: () => string;
}

function defaultDeps(): MongoRepositoryDeps {
  return {
    getDb: () => getMongoDb(),
    withTransaction: (fn) => withMongoTransaction(({ db, session }) => fn({ db, session })),
    nowIso: () => new Date().toISOString(),
    generateId: () => randomUUID(),
  };
}

function num(v: unknown, fallback = 0): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function makeSlug(name: string, idSuffix: string): string {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 32);
  return `${base || 'vyapaar-store'}-${idSuffix.slice(0, 6)}`;
}

function assertPlainString(val: unknown, fieldName: string): string {
  if (typeof val !== 'string') {
    throw new Error(`Invalid ${fieldName}.`);
  }
  const trimmed = val.trim();
  if (!trimmed || trimmed.startsWith('$') || trimmed.includes('\0')) {
    throw new Error(`Invalid ${fieldName}.`);
  }
  return trimmed;
}

function optionalPlainString(val: unknown): string | undefined {
  if (val === undefined || val === null) return undefined;
  if (typeof val !== 'string') {
    throw new Error('Invalid identifier parameter.');
  }
  const trimmed = val.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith('$') || trimmed.includes('\0')) {
    throw new Error('Invalid identifier parameter.');
  }
  return trimmed;
}

function normalizeRole(raw: unknown): BusinessRole {
  return raw === 'manager' || raw === 'staff' ? raw : 'owner';
}

function requireRole(role: BusinessRole, allowed: BusinessRole[], actionDescription: string) {
  if (!allowed.includes(role)) {
    throw new ForbiddenBusinessError(
      `Access denied: role "${role}" cannot ${actionDescription}.`
    );
  }
}

function sessionOpts(session?: ClientSession) {
  return session ? { session } : undefined;
}

function col(db: Db, name: MongoCollectionName) {
  return db.collection<Document>(name);
}

async function findManySorted(
  db: Db,
  name: MongoCollectionName,
  filter: Filter<Document>,
  sort: Sort,
  limit = 0,
  session?: ClientSession
): Promise<Document[]> {
  const opts: FindOptions = { sort };
  if (limit > 0) opts.limit = limit;
  if (session) opts.session = session;
  return col(db, name).find(filter, opts).toArray();
}

export function createMongoRepository(customDeps?: Partial<MongoRepositoryDeps>) {
  const base = defaultDeps();
  const deps: MongoRepositoryDeps = {
    getDb: customDeps?.getDb || base.getDb,
    withTransaction: customDeps?.withTransaction || base.withTransaction,
    nowIso: customDeps?.nowIso || base.nowIso,
    generateId: customDeps?.generateId || base.generateId,
  };
  const nowIso = () => deps.nowIso!();
  const newId = () => deps.generateId!();
  const bootstrappedNotifDbs = new WeakSet<Db>();

  async function ensureNotifCollections(db: Db) {
    if (bootstrappedNotifDbs.has(db)) return;
    await ensureNotificationCollectionsAndIndexes(db);
    bootstrappedNotifDbs.add(db);
  }

  async function allocateUniqueMongoInvoiceNumber(
    db: Db,
    businessId: string,
    prefix: 'VV' | 'VV-ORD',
    session?: ClientSession,
    preferredSuffix?: string
  ): Promise<string> {
    const year = new Date().getFullYear();
    const existingCount = await col(db, MONGO_COLLECTIONS.sales).countDocuments(
      { businessId },
      sessionOpts(session)
    );
    let seq = existingCount + 1;

    if (preferredSuffix) {
      const cleanPreferred = `${prefix}-${preferredSuffix.replace(/^ORD-/, '')}`;
      const taken = await col(db, MONGO_COLLECTIONS.sales).findOne(
        { businessId, invoiceNumber: cleanPreferred },
        sessionOpts(session)
      );
      if (!taken) return cleanPreferred;
    }

    for (let attempt = 0; attempt < 25; attempt += 1) {
      const candidate =
        attempt === 0
          ? `${prefix}-${year}-${String(seq).padStart(4, '0')}`
          : `${prefix}-${year}-${String(seq + attempt).padStart(4, '0')}-${randomBytes(2).toString('hex').toUpperCase()}`;
      const taken = await col(db, MONGO_COLLECTIONS.sales).findOne(
        { businessId, invoiceNumber: candidate },
        sessionOpts(session)
      );
      if (!taken) return candidate;
      seq += 1;
    }

    return `${prefix}-${year}-${randomBytes(4).toString('hex').toUpperCase()}`;
  }

  function mapMongoNotification(doc: Document): AppNotificationRecord {
    return {
      id: String(doc.id),
      userId: String(doc.userId),
      businessId: String(doc.businessId),
      eventType: String(doc.eventType),
      eventKey: String(doc.eventKey),
      category: (doc.category || 'system') as NotificationCategory,
      title: String(doc.title),
      description: String(doc.description || ''),
      relatedRecordId: doc.relatedRecordId ? String(doc.relatedRecordId) : null,
      relatedRecordType: doc.relatedRecordType ? String(doc.relatedRecordType) : null,
      targetModule: (doc.targetModule || 'overview') as AppModuleId,
      priority: (doc.priority === 'high' || doc.priority === 'low' ? doc.priority : 'normal') as NotificationPriority,
      isRead: Boolean(doc.isRead),
      createdAt: String(doc.createdAt),
      readAt: doc.readAt ? String(doc.readAt) : null,
      deliveryStatus: (doc.deliveryStatus === 'push_sent' || doc.deliveryStatus === 'push_failed'
        ? doc.deliveryStatus
        : 'in_app') as NotificationDeliveryStatus,
      metadata:
        doc.metadata && typeof doc.metadata === 'object' && !Array.isArray(doc.metadata)
          ? (doc.metadata as Record<string, unknown>)
          : {},
    };
  }

  async function ensureProfileRow(db: Db, user: User, session?: ClientSession) {
    const supabaseUserId = assertPlainString(user.id, 'user id');
    const meta = (user.user_metadata || {}) as Record<string, unknown>;
    const fullName = String(meta.full_name || meta.name || user.email?.split('@')[0] || 'Shop Owner').trim();
    const mobile = String(meta.mobile_number || '').trim();
    const prefLang = (
      SUPPORTED_LANGUAGES.includes(String(meta.preferred_language) as LanguageCode)
        ? String(meta.preferred_language)
        : 'en'
    ) as LanguageCode;
    const now = nowIso();

    const profilesCol = col(db, MONGO_COLLECTIONS.profiles);
    const existing = await profilesCol.findOne(
      { $or: [{ supabaseUserId }, { id: supabaseUserId }] },
      sessionOpts(session)
    );
    if (!existing) {
      try {
        await profilesCol.updateOne(
          { supabaseUserId },
          {
            $setOnInsert: {
              id: supabaseUserId,
              supabaseUserId,
              fullName,
              email: user.email || '',
              mobileNumber: mobile,
              preferredLanguage: prefLang,
              avatarUrl: typeof meta.avatar_url === 'string' ? meta.avatar_url : null,
              createdAt: now,
              updatedAt: now,
            },
          },
          { upsert: true, ...(sessionOpts(session) || {}) }
        );
      } catch (err) {
        const dup = await profilesCol.findOne(
          { $or: [{ supabaseUserId }, { id: supabaseUserId }] },
          sessionOpts(session)
        );
        if (!dup) throw err;
      }
    }

    return {
      fullName: existing && typeof existing.fullName === 'string' && existing.fullName.trim() ? existing.fullName.trim() : fullName,
      mobile: existing && typeof existing.mobileNumber === 'string' ? existing.mobileNumber.trim() : mobile,
      prefLang:
        existing && SUPPORTED_LANGUAGES.includes(String(existing.preferredLanguage) as LanguageCode)
          ? (String(existing.preferredLanguage) as LanguageCode)
          : prefLang,
      meta,
    };
  }

  const userProvisioningTails = new Map<string, Promise<void>>();

  async function withUserProvisioningLock<T>(supabaseUserId: string, fn: () => Promise<T>): Promise<T> {
    const prev = userProvisioningTails.get(supabaseUserId) || Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = prev.then(() => current, () => current);
    userProvisioningTails.set(supabaseUserId, chained);
    await prev.catch(() => undefined);
    try {
      return await fn();
    } finally {
      release();
      if (userProvisioningTails.get(supabaseUserId) === chained) {
        userProvisioningTails.delete(supabaseUserId);
      }
    }
  }

  function isMongoDuplicateKeyError(err: unknown): boolean {
    if (!err || typeof err !== 'object') return false;
    const code = (err as { code?: unknown }).code;
    if (code === 11000) return true;
    const msg = err instanceof Error ? err.message : String(err);
    return /E11000/i.test(msg);
  }

  async function ensureOwnerMembershipAndCard(
    db: Db,
    businessId: string,
    supabaseUserId: string,
    params: {
      ownerName: string;
      mobileNumber: string;
      businessName: string;
      businessLocation: string;
      slug: string;
    },
    session?: ClientSession
  ): Promise<void> {
    const now = nowIso();
    await col(db, MONGO_COLLECTIONS.business_members).updateOne(
      { businessId, supabaseUserId },
      {
        $setOnInsert: {
          id: newId(),
          businessId,
          supabaseUserId,
          role: 'owner',
          status: 'active',
          createdAt: now,
        },
      },
      { upsert: true, ...(sessionOpts(session) || {}) }
    );

    await col(db, MONGO_COLLECTIONS.business_cards).updateOne(
      { businessId },
      {
        $setOnInsert: {
          id: newId(),
          businessId,
          templateId: 'golden-3d',
          primaryColor: '#EA580C',
          accentColor: '#F59E0B',
          tagline: `Welcome to ${params.businessName.trim()}`,
          description: '',
          openingHours: '9:00 AM - 9:00 PM',
          address: params.businessLocation.trim(),
          contactNumber: params.mobileNumber.trim(),
          whatsappNumber: params.mobileNumber.trim(),
          shopkeeperName: params.ownerName.trim(),
          logoUrl: '',
          websiteUrl: '',
          categories: [],
          isPublished: false,
          isTemporarilyUnavailable: false,
          deliveryFee: 0,
          publicSlug: params.slug,
          allowPickup: true,
          allowDelivery: true,
          createdAt: now,
          updatedAt: now,
        },
      },
      { upsert: true, ...(sessionOpts(session) || {}) }
    );
  }

  async function createBusinessForUser(
    db: Db,
    user: User,
    params: {
      ownerName: string;
      mobileNumber: string;
      businessName: string;
      businessType: string;
      businessLocation: string;
      preferredLanguage: LanguageCode;
    },
    session?: ClientSession
  ): Promise<string> {
    const supabaseUserId = assertPlainString(user.id, 'user id');
    const bizCol = col(db, MONGO_COLLECTIONS.businesses);
    let businessId = newId();
    let slug = makeSlug(params.businessName, supabaseUserId);
    const now = nowIso();

    const buildBusinessDoc = (id: string, bizSlug: string) => ({
      id,
      ownerSupabaseUserId: supabaseUserId,
      name: params.businessName.trim(),
      ownerName: params.ownerName.trim(),
      businessType: params.businessType.trim() || 'Kirana & General Store',
      location: params.businessLocation.trim(),
      address: '',
      phone: params.mobileNumber.trim(),
      whatsappNumber: params.mobileNumber.trim(),
      logoUrl: '',
      currency: 'INR',
      preferredLanguage: params.preferredLanguage,
      gstRegistered: false,
      gstin: null,
      slug: bizSlug,
      createdAt: now,
      updatedAt: now,
    });

    try {
      await bizCol.insertOne(buildBusinessDoc(businessId, slug), sessionOpts(session));
    } catch (err) {
      if (!isMongoDuplicateKeyError(err) || session) {
        throw err;
      }
      const existingOwned = await bizCol.findOne(
        { ownerSupabaseUserId: supabaseUserId },
        sessionOpts(session)
      );
      if (existingOwned?.id) {
        const existingId = String(existingOwned.id);
        await ensureOwnerMembershipAndCard(
          db,
          existingId,
          supabaseUserId,
          {
            ownerName: params.ownerName,
            mobileNumber: params.mobileNumber,
            businessName: params.businessName,
            businessLocation: params.businessLocation,
            slug: String(existingOwned.slug || slug),
          },
          session
        );
        return existingId;
      }
      // Cross-user slug collision: retry once with a unique random suffix
      businessId = newId();
      slug = makeSlug(params.businessName, `${supabaseUserId.slice(0, 6)}-${randomBytes(3).toString('hex')}`);
      await bizCol.insertOne(buildBusinessDoc(businessId, slug), sessionOpts(session));
    }

    await ensureOwnerMembershipAndCard(
      db,
      businessId,
      supabaseUserId,
      {
        ownerName: params.ownerName,
        mobileNumber: params.mobileNumber,
        businessName: params.businessName,
        businessLocation: params.businessLocation,
        slug,
      },
      session
    );

    return businessId;
  }

  async function resolveBusinessContext(
    db: Db,
    user: User,
    requestedBusinessId?: string,
    session?: ClientSession
  ): Promise<{
    business: BusinessProfile;
    authorizedBusinesses: AuthorizedBusinessSummary[];
    activeRole: BusinessRole;
  }> {
    const supabaseUserId = assertPlainString(user.id, 'user id');
    const safeRequestedId = optionalPlainString(requestedBusinessId);
    const { fullName, mobile, prefLang, meta } = await ensureProfileRow(db, user, session);

    const membershipsCol = col(db, MONGO_COLLECTIONS.business_members);
    const bizCol = col(db, MONGO_COLLECTIONS.businesses);

    const memList = await membershipsCol
      .find({ supabaseUserId }, sessionOpts(session))
      .toArray();

    // Filter out suspended memberships from active access
    const activeMemberships: Document[] = memList.filter((m) => m.status !== 'suspended');

    if (memList.length === 0) {
      const provisionOwnedOrCreate = async () => {
        const recheckedMemberships = await membershipsCol
          .find({ supabaseUserId }, sessionOpts(session))
          .toArray();
        const activeRechecked = recheckedMemberships.filter((m) => m.status !== 'suspended');
        if (recheckedMemberships.length > 0) {
          activeMemberships.push(...activeRechecked);
          return;
        }

        const ownedList = await bizCol
          .find({ ownerSupabaseUserId: supabaseUserId }, sessionOpts(session))
          .toArray();

        if (ownedList.length > 0) {
          const now = nowIso();
          for (const b of ownedList) {
            const doc = {
              id: newId(),
              businessId: String(b.id),
              supabaseUserId,
              role: 'owner' as BusinessRole,
              status: 'active',
              createdAt: now,
            };
            await membershipsCol.updateOne(
              { businessId: String(b.id), supabaseUserId },
              { $setOnInsert: doc },
              { upsert: true, ...(sessionOpts(session) || {}) }
            );
            activeMemberships.push(doc);
          }
          return;
        }

        const metaBizName = String(meta.business_name || '').trim();
        if (!metaBizName) {
          throw new BusinessOnboardingRequiredError({
            ownerName: fullName,
            mobileNumber: mobile,
            preferredLanguage: prefLang,
            email: user.email || '',
          });
        }

        const createdId = await createBusinessForUser(
          db,
          user,
          {
            ownerName: fullName,
            mobileNumber: mobile,
            businessName: metaBizName,
            businessType: String(meta.business_type || 'Kirana & General Store').trim(),
            businessLocation: String(meta.business_location || '').trim(),
            preferredLanguage: prefLang,
          },
          session
        );
        activeMemberships.push({
          businessId: createdId,
          supabaseUserId,
          role: 'owner',
          status: 'active',
        });
      };

      if (session) {
        await provisionOwnedOrCreate();
      } else {
        await withUserProvisioningLock(supabaseUserId, provisionOwnedOrCreate);
      }
    }

    if (activeMemberships.length === 0) {
      throw new ForbiddenBusinessError('Your membership to this business account is suspended or inactive.');
    }

    const authorizedIds = activeMemberships.map((m) => String(m.businessId));
    if (safeRequestedId && !authorizedIds.includes(safeRequestedId)) {
      throw new ForbiddenBusinessError('Access denied: you are not a member of the requested business.');
    }

    const targetBusinessId = safeRequestedId || authorizedIds[0];
    const allBizRows = await bizCol
      .find({ id: { $in: authorizedIds } }, sessionOpts(session))
      .toArray();

    if (allBizRows.length === 0) {
      throw new Error('Unable to load business profile: Not found');
    }

    const roleMap = new Map(activeMemberships.map((m) => [String(m.businessId), normalizeRole(m.role)]));
    const authorizedBusinesses: AuthorizedBusinessSummary[] = allBizRows.map((b) => ({
      id: String(b.id),
      name: String(b.name),
      businessType: String(b.businessType || 'Kirana & General Store'),
      role: roleMap.get(String(b.id)) || 'owner',
    }));

    const bizRow = allBizRows.find((b) => String(b.id) === targetBusinessId) || allBizRows[0];
    const activeRole = roleMap.get(String(bizRow.id)) || 'owner';

    return {
      business: {
        id: String(bizRow.id),
        ownerId: String(bizRow.ownerSupabaseUserId),
        name: String(bizRow.name),
        ownerName: String(bizRow.ownerName || fullName),
        businessType: String(bizRow.businessType || 'Kirana & General Store'),
        location: String(bizRow.location || ''),
        address: String(bizRow.address || ''),
        phone: String(bizRow.phone || ''),
        whatsappNumber: String(bizRow.whatsappNumber || bizRow.phone || ''),
        preferredLanguage: (bizRow.preferredLanguage || prefLang) as LanguageCode,
        currency: String(bizRow.currency || 'INR'),
        gstRegistered: Boolean(bizRow.gstRegistered),
        gstin: bizRow.gstin ? String(bizRow.gstin) : '',
        logoUrl: String(bizRow.logoUrl || ''),
        slug: String(bizRow.slug || makeSlug(String(bizRow.name), String(bizRow.id))),
      },
      authorizedBusinesses,
      activeRole,
    };
  }

  async function logAudit(
    db: Db,
    bizId: string,
    userId: string | null,
    entityType: string,
    entityId: string | null,
    action: string,
    beforeData?: unknown,
    afterData?: unknown,
    session?: ClientSession
  ) {
    await col(db, MONGO_COLLECTIONS.audit_logs).insertOne(
      {
        id: newId(),
        businessId: bizId,
        actorSupabaseUserId: userId,
        entityType,
        entityId,
        action,
        beforeData: beforeData ?? null,
        afterData: afterData ?? null,
        createdAt: nowIso(),
      },
      sessionOpts(session)
    );
  }

  async function findOrCreateCustomer(
    db: Db,
    bizId: string,
    name: string,
    phone = '',
    session?: ClientSession
  ): Promise<string> {
    const clean = name.trim();
    if (!clean) {
      throw new Error('Customer name is required.');
    }
    const existingList = await col(db, MONGO_COLLECTIONS.customers)
      .find({ businessId: bizId }, sessionOpts(session))
      .toArray();
    const q = clean.toLowerCase();
    const phoneDigits = phone.replace(/\D/g, '');
    const match =
      (phoneDigits.length >= 6
        ? existingList.find((c) => String(c.phone || '').replace(/\D/g, '') === phoneDigits)
        : undefined) ||
      existingList.find((c) => String(c.name || '').trim().toLowerCase() === q);
    if (match) return String(match.id);

    const id = newId();
    const now = nowIso();
    await col(db, MONGO_COLLECTIONS.customers).insertOne(
      {
        id,
        businessId: bizId,
        name: clean,
        phone: phone.trim(),
        address: '',
        notes: '',
        totalCredit: 0,
        totalPaid: 0,
        totalAdjustments: 0,
        outstandingBalance: 0,
        createdAt: now,
        updatedAt: now,
      },
      sessionOpts(session)
    );
    return id;
  }

  async function updateCustomerTotals(
    db: Db,
    bizId: string,
    customerId: string,
    deltas: { creditDelta?: number; paidDelta?: number; adjustmentDelta?: number },
    session?: ClientSession
  ) {
    const cust = await col(db, MONGO_COLLECTIONS.customers).findOne(
      { id: customerId, businessId: bizId },
      sessionOpts(session)
    );
    if (!cust) return;
    const totalCredit = Math.max(0, roundCurrency(num(cust.totalCredit) + num(deltas.creditDelta)));
    const totalPaid = Math.max(0, roundCurrency(num(cust.totalPaid) + num(deltas.paidDelta)));
    const totalAdjustments = Math.max(0, roundCurrency(num(cust.totalAdjustments) + num(deltas.adjustmentDelta)));
    const outstandingBalance = calculateOutstandingCredit({
      creditGiven: totalCredit,
      paymentsReceived: totalPaid,
      validAdjustments: totalAdjustments,
    });
    await col(db, MONGO_COLLECTIONS.customers).updateOne(
      { id: customerId, businessId: bizId },
      {
        $set: {
          totalCredit,
          totalPaid,
          totalAdjustments,
          outstandingBalance,
          updatedAt: nowIso(),
        },
      },
      sessionOpts(session)
    );
  }

  async function buildSnapshotFromDb(
    db: Db,
    user: User,
    requestedBusinessId?: string,
    session?: ClientSession
  ): Promise<BusinessWorkspaceSnapshot> {
    const { business, authorizedBusinesses } = await resolveBusinessContext(db, user, requestedBusinessId, session);
    const bizId = business.id;
    const userId = assertPlainString(user.id, 'user id');

    const [
      customerRows,
      productRows,
      saleRows,
      saleItemRows,
      expenseRows,
      creditRows,
      paymentRows,
      returnRows,
      movementRows,
      reminderRows,
      cardRow,
      feedbackRows,
      issueRows,
      auditRows,
      orderRows,
      orderItemRows,
      convRows,
      msgRows,
    ] = await Promise.all([
      findManySorted(db, MONGO_COLLECTIONS.customers, { businessId: bizId }, { updatedAt: -1 }, 0, session),
      findManySorted(db, MONGO_COLLECTIONS.products, { businessId: bizId }, { updatedAt: -1 }, 0, session),
      findManySorted(db, MONGO_COLLECTIONS.sales, { businessId: bizId }, { createdAt: -1 }, 250, session),
      findManySorted(db, MONGO_COLLECTIONS.sale_items, { businessId: bizId }, { createdAt: -1 }, 1000, session),
      findManySorted(db, MONGO_COLLECTIONS.expenses, { businessId: bizId }, { createdAt: -1 }, 250, session),
      findManySorted(db, MONGO_COLLECTIONS.credit_transactions, { businessId: bizId }, { createdAt: -1 }, 250, session),
      findManySorted(db, MONGO_COLLECTIONS.payments, { businessId: bizId }, { createdAt: -1 }, 250, session),
      findManySorted(db, MONGO_COLLECTIONS.sales_returns, { businessId: bizId }, { createdAt: -1 }, 200, session),
      findManySorted(db, MONGO_COLLECTIONS.stock_movements, { businessId: bizId }, { createdAt: -1 }, 250, session),
      findManySorted(db, MONGO_COLLECTIONS.business_reminders, { businessId: bizId }, { dueDate: 1 }, 0, session),
      col(db, MONGO_COLLECTIONS.business_cards).findOne({ businessId: bizId }, sessionOpts(session)),
      findManySorted(db, MONGO_COLLECTIONS.feedback_requests, { userId }, { createdAt: -1 }, 0, session),
      findManySorted(db, MONGO_COLLECTIONS.issue_reports, { userId }, { createdAt: -1 }, 0, session),
      findManySorted(db, MONGO_COLLECTIONS.audit_logs, { businessId: bizId }, { createdAt: -1 }, 120, session),
      findManySorted(db, MONGO_COLLECTIONS.storefront_orders, { businessId: bizId }, { createdAt: -1 }, 150, session),
      findManySorted(db, MONGO_COLLECTIONS.storefront_order_items, { businessId: bizId }, { createdAt: 1 }, 600, session),
      findManySorted(db, MONGO_COLLECTIONS.ai_conversations, { businessId: bizId, supabaseUserId: userId }, { updatedAt: -1 }, 40, session),
      findManySorted(db, MONGO_COLLECTIONS.ai_messages, { businessId: bizId }, { createdAt: 1 }, 800, session),
    ]);

    const customers: CustomerRecord[] = customerRows.map((c) => {
      const totalCredit = num(c.totalCredit);
      const totalPaid = num(c.totalPaid);
      const totalAdjustments = num(c.totalAdjustments);
      return {
        id: String(c.id),
        businessId: String(c.businessId),
        name: String(c.name),
        phone: String(c.phone || ''),
        address: String(c.address || ''),
        notes: String(c.notes || ''),
        totalCredit,
        totalPaid,
        totalAdjustments,
        outstandingBalance:
          c.outstandingBalance !== undefined
            ? num(c.outstandingBalance)
            : calculateOutstandingCredit({
                creditGiven: totalCredit,
                paymentsReceived: totalPaid,
                validAdjustments: totalAdjustments,
              }),
        createdAt: String(c.createdAt),
        updatedAt: String(c.updatedAt),
      };
    });

    const customerNameMap = new Map(customers.map((c) => [c.id, c.name]));

    const products: ProductRecord[] = productRows.map((p) => {
      const rawAdditional = Array.isArray(p.additionalImages)
        ? p.additionalImages.filter((x): x is string => typeof x === 'string')
        : [];
      const resolvedImg = resolveProductPrimaryImage({
        imageUrl: typeof p.imageUrl === 'string' ? p.imageUrl : '',
        imageSource: (typeof p.imageSource === 'string' ? p.imageSource : undefined) as ProductRecord['imageSource'],
        additionalImages: rawAdditional,
      });
      return {
        id: String(p.id),
        businessId: String(p.businessId),
        name: String(p.name),
        brand: typeof p.brand === 'string' ? p.brand : '',
        sku: typeof p.sku === 'string' ? p.sku : '',
        barcode: typeof p.barcode === 'string' ? p.barcode : '',
        aliases: Array.isArray(p.aliases) ? p.aliases.map(String) : [],
        category: String(p.category || 'General Groceries'),
        unit: String(p.unit || 'pcs'),
        purchasePrice: num(p.purchasePrice),
        sellingPrice: num(p.sellingPrice),
        originalPrice: p.originalPrice !== undefined && p.originalPrice !== null ? num(p.originalPrice) : undefined,
        openingStock: num(p.openingStock),
        availableStock: num(p.availableStock),
        minStockLevel: num(p.minStockLevel),
        isActive: p.isActive !== false,
        description: typeof p.description === 'string' ? p.description : '',
        imageUrl: resolvedImg.url,
        imageSource: resolvedImg.source,
        additionalImages: rawAdditional,
        showInStorefront: p.showInStorefront !== false,
        availableForOrdering: p.availableForOrdering !== false,
        updatedAt: String(p.updatedAt),
      };
    });

    const productNameMap = new Map(products.map((p) => [p.id, p.name]));

    const itemsBySale = new Map<string, SaleItemRecord[]>();
    for (const si of saleItemRows) {
      const sid = String(si.saleId);
      const arr = itemsBySale.get(sid) || [];
      arr.push({
        id: String(si.id),
        saleId: sid,
        productId: si.productId ? String(si.productId) : null,
        productName: String(si.productName),
        quantity: num(si.quantity),
        returnedQuantity: num(si.returnedQuantity),
        unit: String(si.unit || 'pcs'),
        unitPrice: num(si.unitPrice),
        costPriceSnapshot: num(si.costPriceSnapshot),
        discountAmount: num(si.discountAmount),
        lineTotal: num(si.lineTotal),
      });
      itemsBySale.set(sid, arr);
    }

    const sales: SaleRecord[] = saleRows.map((s) => {
      const custId = s.customerId ? String(s.customerId) : null;
      return {
        id: String(s.id),
        businessId: String(s.businessId),
        customerId: custId,
        customerName: custId ? customerNameMap.get(custId) || 'Customer' : 'Walk-in Customer',
        invoiceNumber: String(s.invoiceNumber),
        saleDate: String(s.saleDate),
        grossAmount: num(s.grossAmount),
        discountAmount: num(s.discountAmount),
        taxAmount: num(s.taxAmount),
        netAmount: num(s.netAmount),
        paidAmount: num(s.paidAmount),
        paymentMode: s.paymentMode as SaleRecord['paymentMode'],
        status: s.status as SaleRecord['status'],
        source: s.source as SaleRecord['source'],
        voiceTranscript: s.voiceTranscript ? String(s.voiceTranscript) : undefined,
        notes: String(s.notes || ''),
        items: itemsBySale.get(String(s.id)) || [],
        createdAt: String(s.createdAt),
      };
    });

    const saleInvoiceMap = new Map(sales.map((s) => [s.id, s.invoiceNumber]));

    const expenses: ExpenseRecord[] = expenseRows.map((e) => ({
      id: String(e.id),
      businessId: String(e.businessId),
      title: String(e.title),
      category: String(e.category || 'Operating Expense'),
      expenseDate: String(e.expenseDate),
      amount: num(e.amount),
      paymentMode: e.paymentMode as ExpenseRecord['paymentMode'],
      notes: String(e.notes || ''),
      source: e.source as ExpenseRecord['source'],
      voiceTranscript: e.voiceTranscript ? String(e.voiceTranscript) : undefined,
      status: e.status as ExpenseRecord['status'],
      createdAt: String(e.createdAt),
    }));

    const creditTransactions: CreditTransactionRecord[] = creditRows.map((ct) => {
      const cid = String(ct.customerId);
      return {
        id: String(ct.id),
        businessId: String(ct.businessId),
        customerId: cid,
        customerName: customerNameMap.get(cid) || 'Customer',
        saleId: ct.saleId ? String(ct.saleId) : null,
        entryType: ct.entryType as CreditTransactionRecord['entryType'],
        amount: num(ct.amount),
        transactionDate: String(ct.transactionDate),
        note: String(ct.note || ''),
        source: ct.source as CreditTransactionRecord['source'],
        createdAt: String(ct.createdAt),
      };
    });

    const payments: PaymentRecord[] = paymentRows.map((p) => {
      const cid = p.customerId ? String(p.customerId) : null;
      const sid = p.saleId ? String(p.saleId) : null;
      return {
        id: String(p.id),
        businessId: String(p.businessId),
        customerId: cid,
        customerName: cid ? customerNameMap.get(cid) : undefined,
        saleId: sid,
        invoiceNumber: sid ? saleInvoiceMap.get(sid) : undefined,
        paymentDirection: p.paymentDirection as PaymentRecord['paymentDirection'],
        amount: num(p.amount),
        paymentMode: p.paymentMode as PaymentRecord['paymentMode'],
        paymentDate: String(p.paymentDate),
        referenceNumber: String(p.referenceNumber || ''),
        note: String(p.note || ''),
        source: p.source as PaymentRecord['source'],
        createdAt: String(p.createdAt),
      };
    });

    const salesReturns: SalesReturnRecord[] = returnRows.map((r) => {
      const sid = String(r.saleId);
      const pid = r.productId ? String(r.productId) : null;
      return {
        id: String(r.id),
        businessId: String(r.businessId),
        saleId: sid,
        invoiceNumber: saleInvoiceMap.get(sid),
        saleItemId: r.saleItemId ? String(r.saleItemId) : null,
        productId: pid,
        productName: pid ? productNameMap.get(pid) : undefined,
        customerId: r.customerId ? String(r.customerId) : null,
        returnedQuantity: num(r.returnedQuantity),
        returnAmount: num(r.returnAmount),
        refundMode: r.refundMode as SalesReturnRecord['refundMode'],
        reason: String(r.reason || ''),
        returnDate: String(r.returnDate),
        createdAt: String(r.createdAt),
      };
    });

    const stockMovements: StockMovementRecord[] = movementRows.map((m) => {
      const pid = String(m.productId);
      return {
        id: String(m.id),
        businessId: String(m.businessId),
        productId: pid,
        productName: productNameMap.get(pid) || 'Item',
        movementType: m.movementType as StockMovementRecord['movementType'],
        quantityDelta: num(m.quantityDelta),
        balanceAfter: num(m.balanceAfter),
        referenceType: m.referenceType ? String(m.referenceType) : undefined,
        referenceId: m.referenceId ? String(m.referenceId) : undefined,
        note: String(m.note || ''),
        createdAt: String(m.createdAt),
      };
    });

    const reminders: BusinessReminderRecord[] = reminderRows.map((r) => ({
      id: String(r.id),
      businessId: String(r.businessId),
      title: String(r.title),
      category: r.category as BusinessReminderRecord['category'],
      dueDate: String(r.dueDate),
      dueTime: r.dueTime ? String(r.dueTime) : undefined,
      customerId: r.customerId ? String(r.customerId) : null,
      isCompleted: Boolean(r.isCompleted),
      source: r.source as BusinessReminderRecord['source'],
      createdAt: String(r.createdAt),
    }));

    const businessCard: BusinessCardRecord = cardRow
      ? {
          id: String(cardRow.id),
          businessId: String(cardRow.businessId),
          templateId: String(cardRow.templateId || 'golden-3d') as BusinessCardRecord['templateId'],
          primaryColor: String(cardRow.primaryColor || '#EA580C'),
          accentColor: String(cardRow.accentColor || '#F59E0B'),
          tagline: String(cardRow.tagline || ''),
          description: String(cardRow.description || ''),
          openingHours: String(cardRow.openingHours || '9:00 AM - 9:00 PM'),
          address: String(cardRow.address || business.address || business.location),
          contactNumber: String(cardRow.contactNumber || business.phone),
          whatsappNumber: String(cardRow.whatsappNumber || business.whatsappNumber || ''),
          shopkeeperName: String(cardRow.shopkeeperName || business.ownerName || ''),
          logoUrl: String(cardRow.logoUrl || business.logoUrl || ''),
          coverImageUrl: typeof cardRow.coverImageUrl === 'string' ? cardRow.coverImageUrl : '',
          websiteUrl: String(cardRow.websiteUrl || ''),
          instagramUrl: typeof cardRow.instagramUrl === 'string' ? cardRow.instagramUrl : '',
          facebookUrl: typeof cardRow.facebookUrl === 'string' ? cardRow.facebookUrl : '',
          categories: Array.isArray(cardRow.categories) ? cardRow.categories.map(String) : [],
          isPublished: Boolean(cardRow.isPublished),
          isTemporarilyUnavailable: Boolean(cardRow.isTemporarilyUnavailable),
          deliveryFee: num(cardRow.deliveryFee, 0),
          publicSlug: String(cardRow.publicSlug || business.slug),
          allowPickup: cardRow.allowPickup !== false,
          allowDelivery: cardRow.allowDelivery !== false,
        }
      : {
          businessId: bizId,
          templateId: 'golden-3d',
          primaryColor: '#EA580C',
          accentColor: '#F59E0B',
          tagline: '',
          description: '',
          openingHours: '9:00 AM - 9:00 PM',
          address: business.address || business.location,
          contactNumber: business.phone,
          whatsappNumber: business.whatsappNumber || '',
          shopkeeperName: business.ownerName || '',
          logoUrl: business.logoUrl || '',
          coverImageUrl: '',
          websiteUrl: '',
          instagramUrl: '',
          facebookUrl: '',
          categories: [],
          isPublished: false,
          isTemporarilyUnavailable: false,
          deliveryFee: 0,
          publicSlug: business.slug,
          allowPickup: true,
          allowDelivery: true,
        };

    const feedbackRequests: FeedbackRequestRecord[] = feedbackRows.map((f) => ({
      id: String(f.id),
      businessId: String(f.businessId),
      userId: String(f.userId),
      referenceCode: f.referenceCode
        ? String(f.referenceCode)
        : `VV-FB-${String(f.id).slice(0, 6).toUpperCase()}`,
      category: String(f.category || 'Feature'),
      priority: String(f.priority || 'medium') as FeedbackRequestRecord['priority'],
      title: String(f.title),
      description: String(f.description),
      status: f.status as FeedbackRequestRecord['status'],
      adminResponse: f.adminResponse ? String(f.adminResponse) : null,
      internalNote: f.internalNote ? String(f.internalNote) : null,
      businessName: f.businessName ? String(f.businessName) : business.name,
      userEmail: f.userEmail ? String(f.userEmail) : user.email || '',
      createdAt: String(f.createdAt),
    }));

    const issueReports: IssueReportRecord[] = issueRows.map((i) => ({
      id: String(i.id),
      businessId: String(i.businessId),
      userId: String(i.userId),
      referenceCode: i.referenceCode
        ? String(i.referenceCode)
        : `VV-ISS-${String(i.id).slice(0, 6).toUpperCase()}`,
      title: String(i.title),
      severity: i.severity as IssueReportRecord['severity'],
      description: String(i.description),
      status: i.status as IssueReportRecord['status'],
      adminResponse: i.adminResponse ? String(i.adminResponse) : null,
      internalNote: i.internalNote ? String(i.internalNote) : null,
      businessName: i.businessName ? String(i.businessName) : business.name,
      userEmail: i.userEmail ? String(i.userEmail) : user.email || '',
      createdAt: String(i.createdAt),
    }));

    const auditLogs: AuditLogRecord[] = auditRows.map((a) => ({
      id: String(a.id),
      businessId: String(a.businessId),
      entityType: String(a.entityType),
      entityId: a.entityId ? String(a.entityId) : null,
      action: String(a.action),
      beforeData: a.beforeData ?? null,
      afterData: a.afterData ?? null,
      createdAt: String(a.createdAt),
    }));

    const orderItemsMap = new Map<string, StorefrontOrderItemRecord[]>();
    for (const oi of orderItemRows) {
      const oid = String(oi.orderId);
      const list = orderItemsMap.get(oid) || [];
      list.push({
        id: String(oi.id),
        orderId: oid,
        productId: oi.productId ? String(oi.productId) : null,
        productName: String(oi.productName),
        imageUrl: typeof oi.imageUrl === 'string' ? oi.imageUrl : '',
        quantity: num(oi.quantity),
        unit: String(oi.unit || 'pcs'),
        unitPrice: num(oi.unitPrice),
        lineTotal: num(oi.lineTotal),
      });
      orderItemsMap.set(oid, list);
    }

    const orders: StorefrontOrderRecord[] = orderRows.map((o) => ({
      id: String(o.id),
      businessId: String(o.businessId),
      orderCode: String(o.orderCode),
      customerName: String(o.customerName),
      customerPhone: String(o.customerPhone),
      customerEmail: String(o.customerEmail || ''),
      customerAddress: String(o.customerAddress || ''),
      landmark: String(o.landmark || ''),
      fulfillmentType: o.fulfillmentType as StorefrontOrderRecord['fulfillmentType'],
      paymentMethod: o.paymentMethod as StorefrontOrderRecord['paymentMethod'],
      paymentStatus: (o.paymentStatus || 'unpaid') as StorefrontOrderRecord['paymentStatus'],
      notes: String(o.notes || ''),
      status: o.status as StorefrontOrderRecord['status'],
      subtotalAmount:
        o.subtotalAmount !== undefined && o.subtotalAmount !== null
          ? num(o.subtotalAmount)
          : num(o.totalAmount),
      deliveryFee: num(o.deliveryFee, 0),
      totalAmount: num(o.totalAmount),
      saleId: o.saleId ? String(o.saleId) : null,
      trackingToken: String(o.trackingToken || ''),
      deliveredAt: o.deliveredAt ? String(o.deliveredAt) : null,
      deliveredBy: o.deliveredBy ? String(o.deliveredBy) : null,
      deliveredByName: o.deliveredByName ? String(o.deliveredByName) : null,
      statusHistory: Array.isArray(o.statusHistory) ? (o.statusHistory as StorefrontOrderStatusHistoryEntry[]) : [],
      items: orderItemsMap.get(String(o.id)) || [],
      createdAt: String(o.createdAt),
      updatedAt: String(o.updatedAt),
    }));

    const msgMap = new Map<string, AiMessageRecord[]>();
    for (const m of msgRows) {
      const cid = String(m.conversationId);
      const list = msgMap.get(cid) || [];
      list.push({
        id: String(m.id),
        conversationId: cid,
        role: m.role as AiMessageRecord['role'],
        content: String(m.content),
        detectedLanguage: m.detectedLanguage ? (String(m.detectedLanguage) as LanguageCode) : undefined,
        languageMode: (m.languageMode || 'auto') as 'auto' | 'manual',
        createdAt: String(m.createdAt),
      });
      msgMap.set(cid, list);
    }

    const conversations: AiConversationRecord[] = convRows.map((c) => ({
      id: String(c.id),
      businessId: String(c.businessId),
      title: String(c.title || 'Co-Pilot Chat'),
      messages: msgMap.get(String(c.id)) || [],
      createdAt: String(c.createdAt),
      updatedAt: String(c.updatedAt),
    }));

    const snap = buildSnapshotFromRaw('supabase', {
      business,
      customers,
      products,
      sales,
      expenses,
      creditTransactions,
      payments,
      salesReturns,
      stockMovements,
      reminders,
      businessCard,
      orders,
      conversations,
      feedbackRequests,
      issueReports,
      auditLogs,
    });

    return {
      ...snap,
      authorizedBusinesses,
    };
  }

  return {
    async dbCompleteBusinessSetup(
      user: User,
      input: {
        ownerName: string;
        mobileNumber: string;
        businessName: string;
        businessType?: string;
        businessLocation: string;
        preferredLanguage?: LanguageCode;
      }
    ): Promise<BusinessWorkspaceSnapshot> {
      const supabaseUserId = assertPlainString(user.id, 'user id');
      return deps.withTransaction(async ({ db, session }) => {
        const { prefLang } = await ensureProfileRow(db, user, session);
        const lang =
          input.preferredLanguage && SUPPORTED_LANGUAGES.includes(input.preferredLanguage)
            ? input.preferredLanguage
            : prefLang;

        await col(db, MONGO_COLLECTIONS.profiles).updateOne(
          { supabaseUserId },
          {
            $set: {
              fullName: input.ownerName.trim(),
              mobileNumber: input.mobileNumber.trim(),
              preferredLanguage: lang,
              updatedAt: nowIso(),
            },
          },
          sessionOpts(session)
        );

        const existingMem = await col(db, MONGO_COLLECTIONS.business_members).findOne(
          { supabaseUserId, status: { $ne: 'suspended' } },
          sessionOpts(session)
        );

        let businessId = existingMem ? String(existingMem.businessId) : undefined;
        if (!businessId) {
          const ownedBiz = await col(db, MONGO_COLLECTIONS.businesses).findOne(
            { ownerSupabaseUserId: supabaseUserId },
            sessionOpts(session)
          );
          if (ownedBiz?.id) {
            businessId = String(ownedBiz.id);
            await col(db, MONGO_COLLECTIONS.business_members).updateOne(
              { businessId, supabaseUserId },
              {
                $setOnInsert: {
                  id: newId(),
                  businessId,
                  supabaseUserId,
                  role: 'owner',
                  status: 'active',
                  createdAt: nowIso(),
                },
              },
              { upsert: true, ...(sessionOpts(session) || {}) }
            );
          } else {
            businessId = await createBusinessForUser(
              db,
              user,
              {
                ownerName: input.ownerName,
                mobileNumber: input.mobileNumber,
                businessName: input.businessName,
                businessType: input.businessType || 'Kirana & General Store',
                businessLocation: input.businessLocation,
                preferredLanguage: lang,
              },
              session
            );
          }
        }

        return buildSnapshotFromDb(db, user, businessId, session);
      });
    },

    async ensureUserBusiness(
      user: User,
      requestedBusinessId?: string
    ): Promise<{ business: BusinessProfile; authorizedBusinesses: AuthorizedBusinessSummary[] }> {
      const db = await deps.getDb();
      const { business, authorizedBusinesses } = await resolveBusinessContext(db, user, requestedBusinessId);
      return { business, authorizedBusinesses };
    },

    async fetchWorkspaceSnapshot(user: User, requestedBusinessId?: string): Promise<BusinessWorkspaceSnapshot> {
      const db = await deps.getDb();
      return buildSnapshotFromDb(db, user, requestedBusinessId);
    },

    async dbUpdateBusiness(user: User, patch: Partial<BusinessProfile>, requestedBusinessId?: string) {
      return deps.withTransaction(async ({ db, session }) => {
        const { business: biz, activeRole } = await resolveBusinessContext(db, user, requestedBusinessId, session);
        requireRole(activeRole, ['owner', 'manager'], 'update business profile settings');
        const supabaseUserId = assertPlainString(user.id, 'user id');

        const updates: Record<string, unknown> = {};
        if (patch.name?.trim()) updates.name = patch.name.trim();
        if (patch.ownerName !== undefined) updates.ownerName = patch.ownerName.trim();
        if (patch.businessType?.trim()) updates.businessType = patch.businessType.trim();
        if (patch.location !== undefined) updates.location = patch.location.trim();
        if (patch.address !== undefined) updates.address = patch.address.trim();
        if (patch.phone !== undefined) updates.phone = patch.phone.trim();
        if (patch.whatsappNumber !== undefined) updates.whatsappNumber = patch.whatsappNumber.trim();
        if (patch.preferredLanguage) updates.preferredLanguage = patch.preferredLanguage;
        if (typeof patch.gstRegistered === 'boolean') updates.gstRegistered = patch.gstRegistered;
        if (patch.gstin !== undefined) updates.gstin = patch.gstin.trim();
        if (patch.logoUrl !== undefined) updates.logoUrl = patch.logoUrl;

        if (Object.keys(updates).length > 0) {
          updates.updatedAt = nowIso();
          await col(db, MONGO_COLLECTIONS.businesses).updateOne(
            { id: biz.id },
            { $set: updates },
            sessionOpts(session)
          );
        }

        if (patch.preferredLanguage || patch.ownerName) {
          const profUpdates: Record<string, unknown> = { updatedAt: nowIso() };
          if (patch.preferredLanguage) profUpdates.preferredLanguage = patch.preferredLanguage;
          if (patch.ownerName) profUpdates.fullName = patch.ownerName.trim();
          await col(db, MONGO_COLLECTIONS.profiles).updateOne(
            { supabaseUserId },
            { $set: profUpdates },
            sessionOpts(session)
          );
        }

        await logAudit(db, biz.id, supabaseUserId, 'business', biz.id, 'business.updated', null, updates, session);
        return buildSnapshotFromDb(db, user, biz.id, session);
      });
    },

    async dbCreateSale(
      user: User,
      input: CreateSaleInput & { idempotencyKey?: string },
      requestedBusinessId?: string
    ) {
      return deps.withTransaction(async ({ db, session }) => {
        const { business: biz } = await resolveBusinessContext(db, user, requestedBusinessId, session);
        const supabaseUserId = assertPlainString(user.id, 'user id');
        const safeIdemKey = optionalPlainString(input.idempotencyKey);

        if (safeIdemKey) {
          const existing = await col(db, MONGO_COLLECTIONS.sales).findOne(
            { businessId: biz.id, idempotencyKey: safeIdemKey },
            sessionOpts(session)
          );
          if (existing) {
            return buildSnapshotFromDb(db, user, biz.id, session);
          }
        }

        const saleDate = input.saleDate || nowIso().slice(0, 10);
        let customerId: string | null = optionalPlainString(input.customerId) || null;
        if (customerId) {
          const custExists = await col(db, MONGO_COLLECTIONS.customers).findOne(
            { id: customerId, businessId: biz.id },
            sessionOpts(session)
          );
          if (!custExists) {
            throw new ForbiddenBusinessError('Customer record does not belong to this business.');
          }
        } else if (input.customerName?.trim()) {
          customerId = await findOrCreateCustomer(db, biz.id, input.customerName.trim(), '', session);
        }

        const products = await col(db, MONGO_COLLECTIONS.products)
          .find({ businessId: biz.id }, sessionOpts(session))
          .toArray();

        const preparedItems = input.items.map((it) => {
          const q = it.productName.trim().toLowerCase();
          const pid = optionalPlainString(it.productId);
          const matched =
            (pid ? products.find((p) => String(p.id) === pid) : undefined) ||
            products.find((p) => {
              const pname = String(p.name || '').toLowerCase();
              const aliases = Array.isArray(p.aliases) ? p.aliases.map((a) => String(a).toLowerCase()) : [];
              return pname === q || pname.includes(q) || aliases.some((a) => a === q);
            });
          const qty = roundQty(Number(it.quantity));
          const unitPrice = roundCurrency(Number(it.unitPrice));
          const itemDiscount = roundCurrency(Number(it.discountAmount || 0));
          const lineTotal = calculateLineTotal({ quantity: qty, unitPrice, discountAmount: itemDiscount });
          return {
            matched,
            productId: matched ? String(matched.id) : null,
            productName: matched ? String(matched.name) : it.productName.trim(),
            quantity: qty,
            unit: matched ? String(matched.unit || 'pcs') : it.unit || 'pcs',
            unitPrice,
            costPriceSnapshot: num(matched?.purchasePrice, 0),
            discountAmount: itemDiscount,
            lineTotal,
          };
        });

        const grossAmount = roundCurrency(preparedItems.reduce((s, x) => s + x.lineTotal, 0));
        const discountAmount = roundCurrency(Number(input.discountAmount || 0));
        const taxAmount = roundCurrency(Number(input.taxAmount || 0));
        const netAmount = roundCurrency(Math.max(0, grossAmount - discountAmount + taxAmount));
        const paidAmount =
          input.paymentMode === 'Udhaar'
            ? roundCurrency(Number(input.paidAmount || 0))
            : input.paymentMode === 'Mixed'
              ? roundCurrency(Math.min(netAmount, Number(input.paidAmount || 0)))
              : netAmount;

        const creditDueCheck = roundCurrency(Math.max(0, netAmount - paidAmount));
        if ((input.paymentMode === 'Udhaar' || creditDueCheck > 0) && !customerId) {
          throw new Error('Customer selection or customer name is required for Udhaar / credit sales.');
        }

        const now = nowIso();
        const saleId = newId();
        let invoiceNumber = '';
        for (let attempt = 0; attempt < 6; attempt += 1) {
          invoiceNumber = await allocateUniqueMongoInvoiceNumber(db, biz.id, 'VV', session);
          try {
            await col(db, MONGO_COLLECTIONS.sales).insertOne(
              {
                id: saleId,
                businessId: biz.id,
                customerId,
                invoiceNumber,
                saleDate,
                grossAmount,
                discountAmount,
                taxAmount,
                netAmount,
                paidAmount,
                paymentMode: input.paymentMode,
                status: 'completed',
                source: input.source || 'manual',
                voiceTranscript: input.voiceTranscript || null,
                notes: input.notes || '',
                idempotencyKey: safeIdemKey || null,
                createdBy: supabaseUserId,
                createdAt: now,
                updatedAt: now,
              },
              sessionOpts(session)
            );
            break;
          } catch (err) {
            const msg = err instanceof Error ? err.message : '';
            if (safeIdemKey && /uq_sales_biz_idem/i.test(msg)) {
              return buildSnapshotFromDb(db, user, biz.id, session);
            }
            if (/E11000|uq_sales_biz_invoice/i.test(msg) && attempt < 5) {
              continue;
            }
            throw err;
          }
        }

        const itemDocs = preparedItems.map((it) => ({
          id: newId(),
          businessId: biz.id,
          saleId,
          productId: it.productId,
          productName: it.productName,
          quantity: it.quantity,
          returnedQuantity: 0,
          unit: it.unit,
          unitPrice: it.unitPrice,
          costPriceSnapshot: it.costPriceSnapshot,
          discountAmount: it.discountAmount,
          lineTotal: it.lineTotal,
          createdAt: now,
        }));
        if (itemDocs.length > 0) {
          await col(db, MONGO_COLLECTIONS.sale_items).insertMany(itemDocs, sessionOpts(session));
        }

        for (const it of preparedItems) {
          if (it.matched) {
            const prodDoc = await col(db, MONGO_COLLECTIONS.products).findOne(
              { id: String(it.matched.id), businessId: biz.id },
              sessionOpts(session)
            );
            const current = num(prodDoc?.availableStock ?? it.matched.availableStock);
            const nextStock = Math.max(0, roundQty(current - it.quantity));
            const delta = roundQty(nextStock - current);
            await col(db, MONGO_COLLECTIONS.products).updateOne(
              { id: String(it.matched.id), businessId: biz.id },
              { $set: { availableStock: nextStock, updatedAt: nowIso() } },
              sessionOpts(session)
            );
            await col(db, MONGO_COLLECTIONS.stock_movements).insertOne(
              {
                id: newId(),
                businessId: biz.id,
                productId: String(it.matched.id),
                movementType: 'sale',
                quantityDelta: delta,
                balanceAfter: nextStock,
                referenceType: 'sale',
                referenceId: saleId,
                note: `Invoice ${invoiceNumber}`,
                createdBy: supabaseUserId,
                createdAt: nowIso(),
              },
              sessionOpts(session)
            );
          }
        }

        if (paidAmount > 0 && input.paymentMode !== 'Udhaar') {
          await col(db, MONGO_COLLECTIONS.payments).insertOne(
            {
              id: newId(),
              businessId: biz.id,
              customerId,
              saleId,
              paymentDirection: 'incoming',
              amount: paidAmount,
              paymentMode: input.paymentMode === 'UPI' ? 'UPI' : 'Cash',
              paymentDate: saleDate,
              referenceNumber: '',
              note: `Payment for ${invoiceNumber}`,
              source: input.source || 'manual',
              idempotencyKey: null,
              createdBy: supabaseUserId,
              createdAt: nowIso(),
            },
            sessionOpts(session)
          );
        }

        const creditDue = roundCurrency(Math.max(0, netAmount - paidAmount));
        if (creditDue > 0 && customerId) {
          await col(db, MONGO_COLLECTIONS.credit_transactions).insertOne(
            {
              id: newId(),
              businessId: biz.id,
              customerId,
              saleId,
              entryType: 'credit_given',
              amount: creditDue,
              transactionDate: saleDate,
              note: `Invoice ${invoiceNumber} (${input.paymentMode})`,
              source: input.source || 'manual',
              idempotencyKey: null,
              createdBy: supabaseUserId,
              createdAt: nowIso(),
            },
            sessionOpts(session)
          );
          await updateCustomerTotals(db, biz.id, customerId, { creditDelta: creditDue }, session);
        }

        await logAudit(
          db,
          biz.id,
          supabaseUserId,
          'sale',
          saleId,
          'sale.created',
          null,
          { invoiceNumber, netAmount, paymentMode: input.paymentMode },
          session
        );

        return buildSnapshotFromDb(db, user, biz.id, session);
      });
    },

    async dbCancelSale(user: User, saleId: string, requestedBusinessId?: string) {
      const safeSaleId = assertPlainString(saleId, 'saleId');
      return deps.withTransaction(async ({ db, session }) => {
        const { business: biz } = await resolveBusinessContext(db, user, requestedBusinessId, session);
        const supabaseUserId = assertPlainString(user.id, 'user id');

        const sale = await col(db, MONGO_COLLECTIONS.sales).findOne(
          { id: safeSaleId, businessId: biz.id },
          sessionOpts(session)
        );
        if (!sale || sale.status === 'cancelled') return null;

        await col(db, MONGO_COLLECTIONS.sales).updateOne(
          { id: safeSaleId, businessId: biz.id },
          { $set: { status: 'cancelled', updatedAt: nowIso() } },
          sessionOpts(session)
        );

        const items = await col(db, MONGO_COLLECTIONS.sale_items)
          .find({ saleId: safeSaleId, businessId: biz.id }, sessionOpts(session))
          .toArray();

        for (const item of items) {
          if (item.productId) {
            const productId = String(item.productId);
            const restoreQty = Math.max(0, roundQty(num(item.quantity) - num(item.returnedQuantity)));
            const prod = await col(db, MONGO_COLLECTIONS.products).findOne(
              { id: productId, businessId: biz.id },
              sessionOpts(session)
            );
            if (prod && restoreQty > 0) {
              const next = roundQty(num(prod.availableStock) + restoreQty);
              await col(db, MONGO_COLLECTIONS.products).updateOne(
                { id: productId, businessId: biz.id },
                { $set: { availableStock: next, updatedAt: nowIso() } },
                sessionOpts(session)
              );
              await col(db, MONGO_COLLECTIONS.stock_movements).insertOne(
                {
                  id: newId(),
                  businessId: biz.id,
                  productId,
                  movementType: 'adjustment',
                  quantityDelta: restoreQty,
                  balanceAfter: next,
                  referenceType: 'sale_cancelled',
                  referenceId: safeSaleId,
                  note: `Cancelled ${String(sale.invoiceNumber)}`,
                  createdBy: supabaseUserId,
                  createdAt: nowIso(),
                },
                sessionOpts(session)
              );
            }
          }
        }

        const creditRows = await col(db, MONGO_COLLECTIONS.credit_transactions)
          .find({ saleId: safeSaleId, businessId: biz.id, entryType: 'credit_given' }, sessionOpts(session))
          .toArray();
        const creditToReverse =
          creditRows.length > 0
            ? roundCurrency(creditRows.reduce((s, r) => s + num(r.amount), 0))
            : roundCurrency(Math.max(0, num(sale.netAmount) - num(sale.paidAmount)));

        if (sale.customerId && creditToReverse > 0) {
          const customerId = String(sale.customerId);
          await updateCustomerTotals(db, biz.id, customerId, { adjustmentDelta: creditToReverse }, session);
          await col(db, MONGO_COLLECTIONS.credit_transactions).insertOne(
            {
              id: newId(),
              businessId: biz.id,
              customerId,
              saleId: safeSaleId,
              entryType: 'adjustment',
              amount: creditToReverse,
              transactionDate: nowIso().slice(0, 10),
              note: `Cancelled invoice ${String(sale.invoiceNumber)} — credit reversed`,
              source: 'manual',
              idempotencyKey: null,
              createdBy: supabaseUserId,
              createdAt: nowIso(),
            },
            sessionOpts(session)
          );
        }

        const incomingPays = await col(db, MONGO_COLLECTIONS.payments)
          .find({ saleId: safeSaleId, businessId: biz.id, paymentDirection: 'incoming' }, sessionOpts(session))
          .toArray();
        const paidToReverse = roundCurrency(incomingPays.reduce((s, p) => s + num(p.amount), 0));
        if (paidToReverse > 0) {
          await col(db, MONGO_COLLECTIONS.payments).insertOne(
            {
              id: newId(),
              businessId: biz.id,
              customerId: sale.customerId ? String(sale.customerId) : null,
              saleId: safeSaleId,
              paymentDirection: 'outgoing_refund',
              amount: paidToReverse,
              paymentMode: sale.paymentMode === 'UPI' ? 'UPI' : 'Cash',
              paymentDate: nowIso().slice(0, 10),
              referenceNumber: '',
              note: `Payment reversal for cancelled invoice ${String(sale.invoiceNumber)}`,
              source: 'manual',
              idempotencyKey: null,
              createdBy: supabaseUserId,
              createdAt: nowIso(),
            },
            sessionOpts(session)
          );
        }

        await logAudit(
          db,
          biz.id,
          supabaseUserId,
          'sale',
          safeSaleId,
          'sale.cancelled',
          { status: sale.status },
          { status: 'cancelled', creditReversed: creditToReverse, paymentReversed: paidToReverse },
          session
        );
        return buildSnapshotFromDb(db, user, biz.id, session);
      });
    },

    async dbRecordSalesReturn(
      user: User,
      input: {
        saleId: string;
        saleItemId: string;
        returnedQuantity: number;
        refundMode: 'Cash' | 'UPI' | 'CreditAdjustment';
        reason: string;
        idempotencyKey?: string;
      },
      requestedBusinessId?: string
    ) {
      const safeSaleId = assertPlainString(input.saleId, 'saleId');
      const safeSaleItemId = assertPlainString(input.saleItemId, 'saleItemId');
      const safeIdemKey = optionalPlainString(input.idempotencyKey);

      return deps.withTransaction(async ({ db, session }) => {
        const { business: biz } = await resolveBusinessContext(db, user, requestedBusinessId, session);
        const supabaseUserId = assertPlainString(user.id, 'user id');

        if (safeIdemKey) {
          const dup = await col(db, MONGO_COLLECTIONS.sales_returns).findOne(
            { businessId: biz.id, idempotencyKey: safeIdemKey },
            sessionOpts(session)
          );
          if (dup) {
            return buildSnapshotFromDb(db, user, biz.id, session);
          }
        }

        const sale = await col(db, MONGO_COLLECTIONS.sales).findOne(
          { id: safeSaleId, businessId: biz.id },
          sessionOpts(session)
        );
        if (!sale) throw new Error('Sale invoice not found.');
        if (sale.status === 'cancelled') throw new Error('Cannot return items from a cancelled invoice.');

        const item = await col(db, MONGO_COLLECTIONS.sale_items).findOne(
          { id: safeSaleItemId, saleId: safeSaleId, businessId: biz.id },
          sessionOpts(session)
        );
        if (!item) throw new Error('Invoice line item not found.');

        const remaining = roundQty(num(item.quantity) - num(item.returnedQuantity));
        if (input.returnedQuantity <= 0 || input.returnedQuantity > remaining) {
          throw new Error(`Return quantity must be between 0.001 and ${remaining} ${String(item.unit || 'pcs')}.`);
        }

        const returnAmount = roundCurrency((num(item.lineTotal) / num(item.quantity)) * input.returnedQuantity);
        const nextReturned = roundQty(num(item.returnedQuantity) + input.returnedQuantity);

        await col(db, MONGO_COLLECTIONS.sale_items).updateOne(
          { id: safeSaleItemId, businessId: biz.id },
          { $set: { returnedQuantity: nextReturned } },
          sessionOpts(session)
        );

        const allItems = await col(db, MONGO_COLLECTIONS.sale_items)
          .find({ saleId: safeSaleId, businessId: biz.id }, sessionOpts(session))
          .toArray();
        const allDone = allItems.every((x) => {
          const retQty = String(x.id) === safeSaleItemId ? nextReturned : num(x.returnedQuantity);
          return retQty >= num(x.quantity) - 0.0001;
        });
        if (allDone) {
          await col(db, MONGO_COLLECTIONS.sales).updateOne(
            { id: safeSaleId, businessId: biz.id },
            { $set: { status: 'returned', updatedAt: nowIso() } },
            sessionOpts(session)
          );
        }

        if (item.productId) {
          const productId = String(item.productId);
          const prod = await col(db, MONGO_COLLECTIONS.products).findOne(
            { id: productId, businessId: biz.id },
            sessionOpts(session)
          );
          if (prod) {
            const nextStock = roundQty(num(prod.availableStock) + input.returnedQuantity);
            await col(db, MONGO_COLLECTIONS.products).updateOne(
              { id: productId, businessId: biz.id },
              { $set: { availableStock: nextStock, updatedAt: nowIso() } },
              sessionOpts(session)
            );
            await col(db, MONGO_COLLECTIONS.stock_movements).insertOne(
              {
                id: newId(),
                businessId: biz.id,
                productId,
                movementType: 'sales_return',
                quantityDelta: input.returnedQuantity,
                balanceAfter: nextStock,
                referenceType: 'sales_return',
                referenceId: safeSaleId,
                note: `Return from ${String(sale.invoiceNumber)}`,
                createdBy: supabaseUserId,
                createdAt: nowIso(),
              },
              sessionOpts(session)
            );
          }
        }

        const returnDate = nowIso().slice(0, 10);
        const retDoc = {
          id: newId(),
          businessId: biz.id,
          saleId: safeSaleId,
          saleItemId: safeSaleItemId,
          productId: item.productId ? String(item.productId) : null,
          customerId: sale.customerId ? String(sale.customerId) : null,
          returnedQuantity: input.returnedQuantity,
          returnAmount,
          refundMode: input.refundMode,
          reason: input.reason || '',
          returnDate,
          idempotencyKey: safeIdemKey || null,
          createdBy: supabaseUserId,
          createdAt: nowIso(),
        };
        await col(db, MONGO_COLLECTIONS.sales_returns).insertOne(retDoc, sessionOpts(session));

        if (input.refundMode === 'CreditAdjustment' && sale.customerId) {
          const customerId = String(sale.customerId);
          await updateCustomerTotals(db, biz.id, customerId, { adjustmentDelta: returnAmount }, session);
          await col(db, MONGO_COLLECTIONS.credit_transactions).insertOne(
            {
              id: newId(),
              businessId: biz.id,
              customerId,
              saleId: safeSaleId,
              entryType: 'adjustment',
              amount: returnAmount,
              transactionDate: returnDate,
              note: `Sales return adjustment (${String(sale.invoiceNumber)})`,
              source: 'manual',
              idempotencyKey: null,
              createdBy: supabaseUserId,
              createdAt: nowIso(),
            },
            sessionOpts(session)
          );
        } else if (returnAmount > 0) {
          await col(db, MONGO_COLLECTIONS.payments).insertOne(
            {
              id: newId(),
              businessId: biz.id,
              customerId: sale.customerId ? String(sale.customerId) : null,
              saleId: safeSaleId,
              paymentDirection: 'outgoing_refund',
              amount: returnAmount,
              paymentMode: input.refundMode === 'UPI' ? 'UPI' : 'Cash',
              paymentDate: returnDate,
              referenceNumber: '',
              note: `Refund for return on ${String(sale.invoiceNumber)}`,
              source: 'manual',
              idempotencyKey: null,
              createdBy: supabaseUserId,
              createdAt: nowIso(),
            },
            sessionOpts(session)
          );
        }

        await logAudit(db, biz.id, supabaseUserId, 'sales_return', retDoc.id, 'sales_return.recorded', null, retDoc, session);
        return buildSnapshotFromDb(db, user, biz.id, session);
      });
    },

    async dbCreateExpense(
      user: User,
      input: {
        title: string;
        category: string;
        amount: number;
        paymentMode: 'Cash' | 'UPI' | 'Bank';
        expenseDate?: string;
        notes?: string;
        source?: 'voice' | 'manual';
        idempotencyKey?: string;
      },
      requestedBusinessId?: string
    ) {
      const safeIdemKey = optionalPlainString(input.idempotencyKey);
      return deps.withTransaction(async ({ db, session }) => {
        const { business: biz } = await resolveBusinessContext(db, user, requestedBusinessId, session);
        const supabaseUserId = assertPlainString(user.id, 'user id');

        if (safeIdemKey) {
          const dup = await col(db, MONGO_COLLECTIONS.expenses).findOne(
            { businessId: biz.id, idempotencyKey: safeIdemKey },
            sessionOpts(session)
          );
          if (dup) {
            return buildSnapshotFromDb(db, user, biz.id, session);
          }
        }

        const now = nowIso();
        const expDoc = {
          id: newId(),
          businessId: biz.id,
          title: input.title.trim(),
          category: input.category?.trim() || 'Operating Expense',
          expenseDate: input.expenseDate || now.slice(0, 10),
          amount: roundCurrency(Number(input.amount)),
          paymentMode: input.paymentMode || 'Cash',
          notes: input.notes || '',
          source: input.source || 'manual',
          voiceTranscript: null,
          status: 'active',
          idempotencyKey: safeIdemKey || null,
          createdBy: supabaseUserId,
          createdAt: now,
          updatedAt: now,
        };
        await col(db, MONGO_COLLECTIONS.expenses).insertOne(expDoc, sessionOpts(session));
        await logAudit(db, biz.id, supabaseUserId, 'expense', expDoc.id, 'expense.created', null, expDoc, session);
        return buildSnapshotFromDb(db, user, biz.id, session);
      });
    },

    async dbDeleteExpense(user: User, id: string, requestedBusinessId?: string) {
      const safeId = assertPlainString(id, 'expense id');
      return deps.withTransaction(async ({ db, session }) => {
        const { business: biz } = await resolveBusinessContext(db, user, requestedBusinessId, session);
        const supabaseUserId = assertPlainString(user.id, 'user id');
        const existing = await col(db, MONGO_COLLECTIONS.expenses).findOne(
          { id: safeId, businessId: biz.id },
          sessionOpts(session)
        );
        if (!existing) return null;

        await col(db, MONGO_COLLECTIONS.expenses).updateOne(
          { id: safeId, businessId: biz.id },
          { $set: { status: 'cancelled', updatedAt: nowIso() } },
          sessionOpts(session)
        );
        await logAudit(db, biz.id, supabaseUserId, 'expense', safeId, 'expense.cancelled', existing, { status: 'cancelled' }, session);
        return buildSnapshotFromDb(db, user, biz.id, session);
      });
    },

    async dbUpsertCustomer(
      user: User,
      input: { id?: string; name: string; phone?: string; address?: string; notes?: string },
      requestedBusinessId?: string
    ) {
      const db = await deps.getDb();
      const { business: biz } = await resolveBusinessContext(db, user, requestedBusinessId);
      const safeId = optionalPlainString(input.id);

      if (safeId) {
        const res = await col(db, MONGO_COLLECTIONS.customers).updateOne(
          { id: safeId, businessId: biz.id },
          {
            $set: {
              name: input.name.trim(),
              phone: input.phone?.trim() || '',
              address: input.address?.trim() || '',
              notes: input.notes?.trim() || '',
              updatedAt: nowIso(),
            },
          }
        );
        if (res.matchedCount === 0) {
          throw new Error('Customer record not found.');
        }
      } else {
        const now = nowIso();
        await col(db, MONGO_COLLECTIONS.customers).insertOne({
          id: newId(),
          businessId: biz.id,
          name: input.name.trim(),
          phone: input.phone?.trim() || '',
          address: input.address?.trim() || '',
          notes: input.notes?.trim() || '',
          totalCredit: 0,
          totalPaid: 0,
          totalAdjustments: 0,
          outstandingBalance: 0,
          createdAt: now,
          updatedAt: now,
        });
      }

      return buildSnapshotFromDb(db, user, biz.id);
    },

    async dbRecordCredit(
      user: User,
      input: {
        customerId?: string;
        customerName: string;
        phone?: string;
        entryType?: 'credit_given' | 'adjustment';
        amount: number;
        note?: string;
        source?: 'voice' | 'manual';
        createSale?: boolean;
        idempotencyKey?: string;
      },
      requestedBusinessId?: string
    ) {
      const entryType = input.entryType === 'adjustment' ? 'adjustment' : 'credit_given';
      const amount = roundCurrency(Number(input.amount));

      if (entryType === 'credit_given' && input.createSale) {
        const db = await deps.getDb();
        const { business: biz } = await resolveBusinessContext(db, user, requestedBusinessId);
        const cid =
          optionalPlainString(input.customerId) ||
          (await findOrCreateCustomer(db, biz.id, input.customerName, input.phone || ''));
        return this.dbCreateSale(
          user,
          {
            customerId: cid,
            customerName: input.customerName,
            paymentMode: 'Udhaar',
            source: input.source || 'manual',
            notes: input.note || 'Customer Udhaar sale',
            idempotencyKey: input.idempotencyKey,
            items: [
              { productName: input.note?.trim() || 'Credit Goods', quantity: 1, unit: 'order', unitPrice: amount },
            ],
          },
          biz.id
        );
      }

      const safeIdemKey = optionalPlainString(input.idempotencyKey);
      return deps.withTransaction(async ({ db, session }) => {
        const { business: biz } = await resolveBusinessContext(db, user, requestedBusinessId, session);
        const supabaseUserId = assertPlainString(user.id, 'user id');

        if (safeIdemKey) {
          const dup = await col(db, MONGO_COLLECTIONS.credit_transactions).findOne(
            { businessId: biz.id, idempotencyKey: safeIdemKey },
            sessionOpts(session)
          );
          if (dup) {
            return buildSnapshotFromDb(db, user, biz.id, session);
          }
        }

        let customerId = optionalPlainString(input.customerId);
        if (customerId) {
          const custExists = await col(db, MONGO_COLLECTIONS.customers).findOne(
            { id: customerId, businessId: biz.id },
            sessionOpts(session)
          );
          if (!custExists) {
            throw new ForbiddenBusinessError('Customer record does not belong to this business.');
          }
        } else {
          customerId = await findOrCreateCustomer(db, biz.id, input.customerName, input.phone || '', session);
        }

        await col(db, MONGO_COLLECTIONS.credit_transactions).insertOne(
          {
            id: newId(),
            businessId: biz.id,
            customerId,
            saleId: null,
            entryType,
            amount,
            transactionDate: nowIso().slice(0, 10),
            note: input.note || (entryType === 'credit_given' ? 'Udhaar given' : 'Credit adjustment'),
            source: input.source || 'manual',
            idempotencyKey: safeIdemKey || null,
            createdBy: supabaseUserId,
            createdAt: nowIso(),
          },
          sessionOpts(session)
        );

        if (entryType === 'credit_given') {
          await updateCustomerTotals(db, biz.id, customerId, { creditDelta: amount }, session);
        } else {
          await updateCustomerTotals(db, biz.id, customerId, { adjustmentDelta: amount }, session);
        }

        return buildSnapshotFromDb(db, user, biz.id, session);
      });
    },

    async dbRecordPayment(
      user: User,
      input: {
        customerId?: string;
        customerName?: string;
        saleId?: string;
        amount: number;
        paymentMode: 'Cash' | 'UPI' | 'Bank';
        paymentDate?: string;
        referenceNumber?: string;
        note?: string;
        source?: 'voice' | 'manual';
        idempotencyKey?: string;
      },
      requestedBusinessId?: string
    ) {
      const safeIdemKey = optionalPlainString(input.idempotencyKey);
      return deps.withTransaction(async ({ db, session }) => {
        const { business: biz } = await resolveBusinessContext(db, user, requestedBusinessId, session);
        const supabaseUserId = assertPlainString(user.id, 'user id');

        if (safeIdemKey) {
          const dup = await col(db, MONGO_COLLECTIONS.payments).findOne(
            { businessId: biz.id, idempotencyKey: safeIdemKey },
            sessionOpts(session)
          );
          if (dup) {
            return buildSnapshotFromDb(db, user, biz.id, session);
          }
        }

        let customerId: string | null = optionalPlainString(input.customerId) || null;
        if (customerId) {
          const custExists = await col(db, MONGO_COLLECTIONS.customers).findOne(
            { id: customerId, businessId: biz.id },
            sessionOpts(session)
          );
          if (!custExists) {
            throw new ForbiddenBusinessError('Customer record does not belong to this business.');
          }
        } else if (input.customerName?.trim()) {
          customerId = await findOrCreateCustomer(db, biz.id, input.customerName.trim(), '', session);
        }

        const amount = roundCurrency(Number(input.amount));
        const now = nowIso();
        const payDoc = {
          id: newId(),
          businessId: biz.id,
          customerId,
          saleId: optionalPlainString(input.saleId) || null,
          paymentDirection: 'incoming',
          amount,
          paymentMode: input.paymentMode || 'Cash',
          paymentDate: input.paymentDate || now.slice(0, 10),
          referenceNumber: input.referenceNumber || '',
          note: input.note || 'Payment received',
          source: input.source || 'manual',
          idempotencyKey: safeIdemKey || null,
          createdBy: supabaseUserId,
          createdAt: now,
        };
        await col(db, MONGO_COLLECTIONS.payments).insertOne(payDoc, sessionOpts(session));

        if (customerId) {
          await updateCustomerTotals(db, biz.id, customerId, { paidDelta: amount }, session);
        }

        await logAudit(db, biz.id, supabaseUserId, 'payment', payDoc.id, 'payment.recorded', null, payDoc, session);
        return buildSnapshotFromDb(db, user, biz.id, session);
      });
    },

    async dbUpsertProduct(
      user: User,
      input: {
        id?: string;
        name: string;
        brand?: string;
        sku?: string;
        barcode?: string;
        category?: string;
        unit?: string;
        purchasePrice?: number;
        sellingPrice?: number;
        originalPrice?: number;
        availableStock: number;
        minStockLevel?: number;
        description?: string;
        imageUrl?: string;
        imageSource?: 'uploaded' | 'library' | 'ai_illustration' | 'placeholder';
        additionalImages?: string[];
        showInStorefront?: boolean;
        availableForOrdering?: boolean;
        isActive?: boolean;
        mode?: 'set' | 'add' | 'subtract';
      },
      requestedBusinessId?: string
    ) {
      return deps.withTransaction(async ({ db, session }) => {
        const { business: biz } = await resolveBusinessContext(db, user, requestedBusinessId, session);
        const supabaseUserId = assertPlainString(user.id, 'user id');
        const safeId = optionalPlainString(input.id);

        const existingList = await col(db, MONGO_COLLECTIONS.products)
          .find({ businessId: biz.id }, sessionOpts(session))
          .toArray();
        const q = input.name.trim().toLowerCase();

        let existing = safeId ? existingList.find((p) => String(p.id) === safeId) : undefined;
        if (safeId && !existing) {
          throw new Error('Product not found.');
        }
        if (!safeId) {
          existing =
            (input.barcode?.trim()
              ? existingList.find((p) => String(p.barcode || '').trim() === input.barcode?.trim())
              : undefined) ||
            (input.sku?.trim()
              ? existingList.find((p) => String(p.sku || '').trim().toLowerCase() === input.sku?.trim().toLowerCase())
              : undefined) ||
            existingList.find((p) => String(p.name || '').toLowerCase() === q);
        }

        if (existing) {
          const prevStock = num(existing.availableStock);
          const nextStock =
            input.mode === 'add'
              ? roundQty(prevStock + input.availableStock)
              : input.mode === 'subtract'
                ? Math.max(0, roundQty(prevStock - input.availableStock))
                : Math.max(0, roundQty(input.availableStock));

          const updates: Record<string, unknown> = { availableStock: nextStock, updatedAt: nowIso() };
          if (input.name.trim()) {
            const cleanName = input.name.trim();
            updates.name = cleanName;
            const curAliases = Array.isArray(existing.aliases) ? existing.aliases.map(String) : [];
            if (!curAliases.includes(cleanName.toLowerCase())) {
              updates.aliases = [...curAliases, cleanName.toLowerCase()];
            }
          }
          if (input.brand !== undefined) updates.brand = input.brand.trim();
          if (input.sku !== undefined) updates.sku = input.sku.trim();
          if (input.barcode !== undefined) updates.barcode = input.barcode.trim();
          if (input.category?.trim()) updates.category = input.category.trim();
          if (input.unit?.trim()) updates.unit = input.unit.trim();
          if (input.purchasePrice !== undefined) updates.purchasePrice = roundCurrency(input.purchasePrice);
          if (input.sellingPrice !== undefined) updates.sellingPrice = roundCurrency(input.sellingPrice);
          if (input.originalPrice !== undefined) updates.originalPrice = roundCurrency(input.originalPrice);
          if (input.minStockLevel !== undefined) updates.minStockLevel = roundQty(input.minStockLevel);
          if (input.description !== undefined) updates.description = input.description.trim();
          const nextAdditionalImages = Array.isArray(input.additionalImages)
            ? input.additionalImages.filter(Boolean).slice(0, 5)
            : Array.isArray(existing.additionalImages)
              ? existing.additionalImages.filter((x): x is string => typeof x === 'string')
              : [];
          if (Array.isArray(input.additionalImages)) {
            updates.additionalImages = nextAdditionalImages;
          }
          if (
            input.imageUrl !== undefined ||
            input.imageSource !== undefined ||
            Array.isArray(input.additionalImages)
          ) {
            const candidateUrl =
              input.imageUrl !== undefined
                ? input.imageUrl.trim()
                : typeof existing.imageUrl === 'string'
                  ? existing.imageUrl
                  : '';
            const candidateSource = (input.imageSource ?? existing.imageSource) as ProductRecord['imageSource'];
            const resolvedImg = resolveProductPrimaryImage({
              imageUrl: candidateUrl,
              imageSource: candidateSource,
              additionalImages: nextAdditionalImages,
            });
            if (input.imageUrl !== undefined || resolvedImg.url) {
              updates.imageUrl = resolvedImg.url;
              updates.imageSource = resolvedImg.source;
            }
          }
          if (typeof input.showInStorefront === 'boolean') updates.showInStorefront = input.showInStorefront;
          if (typeof input.availableForOrdering === 'boolean') {
            updates.availableForOrdering = input.availableForOrdering;
          }
          if (typeof input.isActive === 'boolean') updates.isActive = input.isActive;

          await col(db, MONGO_COLLECTIONS.products).updateOne(
            { id: String(existing.id), businessId: biz.id },
            { $set: updates },
            sessionOpts(session)
          );

          const delta = roundQty(nextStock - prevStock);
          if (delta !== 0) {
            await col(db, MONGO_COLLECTIONS.stock_movements).insertOne(
              {
                id: newId(),
                businessId: biz.id,
                productId: String(existing.id),
                movementType: delta > 0 ? 'purchase' : 'adjustment',
                quantityDelta: delta,
                balanceAfter: nextStock,
                referenceType: null,
                referenceId: null,
                note: 'Manual stock update',
                createdBy: supabaseUserId,
                createdAt: nowIso(),
              },
              sessionOpts(session)
            );
          }
        } else {
          const stock = Math.max(0, roundQty(input.availableStock));
          const cleanAdditional = Array.isArray(input.additionalImages)
            ? input.additionalImages.filter(Boolean).slice(0, 5)
            : [];
          const resolvedImg = resolveProductPrimaryImage({
            imageUrl: input.imageUrl?.trim() || '',
            imageSource: input.imageSource,
            additionalImages: cleanAdditional,
          });
          const prodId = newId();
          const now = nowIso();
          await col(db, MONGO_COLLECTIONS.products).insertOne(
            {
              id: prodId,
              businessId: biz.id,
              name: input.name.trim(),
              brand: input.brand?.trim() || '',
              sku: input.sku?.trim() || '',
              barcode: input.barcode?.trim() || '',
              aliases: [input.name.trim().toLowerCase()],
              category: input.category?.trim() || 'General Groceries',
              unit: input.unit?.trim() || 'pcs',
              purchasePrice: roundCurrency(input.purchasePrice ?? 0),
              sellingPrice: roundCurrency(input.sellingPrice ?? 0),
              originalPrice: input.originalPrice !== undefined ? roundCurrency(input.originalPrice) : null,
              openingStock: stock,
              availableStock: stock,
              minStockLevel: roundQty(input.minStockLevel ?? 5),
              isActive: input.isActive !== false,
              description: input.description?.trim() || '',
              imageUrl: resolvedImg.url,
              imageSource: resolvedImg.source,
              additionalImages: cleanAdditional,
              showInStorefront: input.showInStorefront !== false,
              availableForOrdering: input.availableForOrdering !== false,
              createdAt: now,
              updatedAt: now,
            },
            sessionOpts(session)
          );

          await col(db, MONGO_COLLECTIONS.stock_movements).insertOne(
            {
              id: newId(),
              businessId: biz.id,
              productId: prodId,
              movementType: 'opening',
              quantityDelta: stock,
              balanceAfter: stock,
              referenceType: null,
              referenceId: null,
              note: 'Opening stock',
              createdBy: supabaseUserId,
              createdAt: now,
            },
            sessionOpts(session)
          );
        }

        return buildSnapshotFromDb(db, user, biz.id, session);
      });
    },

    async dbAdjustStock(user: User, productId: string, delta: number, requestedBusinessId?: string) {
      const safeProdId = assertPlainString(productId, 'productId');
      return deps.withTransaction(async ({ db, session }) => {
        const { business: biz } = await resolveBusinessContext(db, user, requestedBusinessId, session);
        const supabaseUserId = assertPlainString(user.id, 'user id');

        const prod = await col(db, MONGO_COLLECTIONS.products).findOne(
          { id: safeProdId, businessId: biz.id },
          sessionOpts(session)
        );
        if (!prod) return null;

        const prev = num(prod.availableStock);
        const next = Math.max(0, roundQty(prev + delta));
        const actualDelta = roundQty(next - prev);

        await col(db, MONGO_COLLECTIONS.products).updateOne(
          { id: safeProdId, businessId: biz.id },
          { $set: { availableStock: next, updatedAt: nowIso() } },
          sessionOpts(session)
        );
        await col(db, MONGO_COLLECTIONS.stock_movements).insertOne(
          {
            id: newId(),
            businessId: biz.id,
            productId: safeProdId,
            movementType: actualDelta >= 0 ? 'purchase' : 'adjustment',
            quantityDelta: actualDelta,
            balanceAfter: next,
            referenceType: null,
            referenceId: null,
            note: 'Quick stock adjustment',
            createdBy: supabaseUserId,
            createdAt: nowIso(),
          },
          sessionOpts(session)
        );

        return buildSnapshotFromDb(db, user, biz.id, session);
      });
    },

    async dbSetProductActive(
      user: User,
      productId: string,
      isActive: boolean,
      requestedBusinessId?: string
    ) {
      const safeProdId = assertPlainString(productId, 'productId');
      const db = await deps.getDb();
      const { business: biz } = await resolveBusinessContext(db, user, requestedBusinessId);
      const res = await col(db, MONGO_COLLECTIONS.products).updateOne(
        { id: safeProdId, businessId: biz.id },
        { $set: { isActive: Boolean(isActive), updatedAt: nowIso() } }
      );
      if (res.matchedCount === 0) return null;
      await logAudit(db, biz.id, user.id, 'product', safeProdId, isActive ? 'product.restored' : 'product.archived', null, {
        isActive: Boolean(isActive),
      });
      return buildSnapshotFromDb(db, user, biz.id);
    },

    async dbDeleteProduct(user: User, productId: string, requestedBusinessId?: string) {
      const safeProdId = assertPlainString(productId, 'productId');
      const db = await deps.getDb();
      const { business: biz, activeRole } = await resolveBusinessContext(db, user, requestedBusinessId);
      requireRole(activeRole, ['owner', 'manager'], 'delete inventory products');

      const res = await col(db, MONGO_COLLECTIONS.products).deleteOne({ id: safeProdId, businessId: biz.id });
      if (res.deletedCount === 0) return null;
      await logAudit(db, biz.id, user.id, 'product', safeProdId, 'product.deleted', null, null);
      return buildSnapshotFromDb(db, user, biz.id);
    },

    async dbApplyAccountingFix(user: User, issueId: string, requestedBusinessId?: string) {
      const safeIssueId = assertPlainString(issueId, 'issueId');
      return deps.withTransaction(async ({ db, session }) => {
        const { business: biz, activeRole } = await resolveBusinessContext(db, user, requestedBusinessId, session);
        requireRole(activeRole, ['owner', 'manager'], 'apply accounting reconciliation fixes');
        const supabaseUserId = assertPlainString(user.id, 'user id');

        const snap = await buildSnapshotFromDb(db, user, biz.id, session);
        const issues = detectAccountingIssues({
          sales: snap.sales,
          expenses: snap.expenses,
          customers: snap.customers,
          products: snap.products,
          payments: snap.payments,
          stockMovements: snap.stockMovements,
        });
        const issue = issues.find((i) => i.id === safeIssueId);
        if (!issue || !issue.canAutoFix) {
          throw new Error('This accounting issue requires manual review and cannot be auto-fixed.');
        }

        if (issue.issueType === 'incorrect_total') {
          const sale = snap.sales.find((s) => s.id === issue.entityId);
          if (sale) {
            const itemsSum = sale.items.reduce((acc, x) => acc + x.lineTotal, 0);
            const net = roundCurrency(Math.max(0, itemsSum - sale.discountAmount + sale.taxAmount));
            await col(db, MONGO_COLLECTIONS.sales).updateOne(
              { id: sale.id, businessId: snap.business.id },
              { $set: { grossAmount: roundCurrency(itemsSum), netAmount: net, updatedAt: nowIso() } },
              sessionOpts(session)
            );
          }
        } else if (issue.issueType === 'missing_payment') {
          const sale = snap.sales.find((s) => s.id === issue.entityId);
          if (sale) {
            await col(db, MONGO_COLLECTIONS.payments).insertOne(
              {
                id: newId(),
                businessId: snap.business.id,
                customerId: sale.customerId || null,
                saleId: sale.id,
                paymentDirection: 'incoming',
                amount: sale.netAmount,
                paymentMode: sale.paymentMode === 'UPI' ? 'UPI' : 'Cash',
                paymentDate: sale.saleDate,
                referenceNumber: '',
                note: `Auto-reconciled payment for ${sale.invoiceNumber}`,
                source: 'manual',
                idempotencyKey: null,
                createdBy: supabaseUserId,
                createdAt: nowIso(),
              },
              sessionOpts(session)
            );
          }
        } else if (issue.issueType === 'stock_mismatch') {
          const latest = snap.stockMovements.find((m) => m.productId === issue.entityId);
          if (latest) {
            await col(db, MONGO_COLLECTIONS.products).updateOne(
              { id: issue.entityId, businessId: snap.business.id },
              { $set: { availableStock: latest.balanceAfter, updatedAt: nowIso() } },
              sessionOpts(session)
            );
          }
        } else if (issue.issueType === 'customer_balance_mismatch') {
          const custCreditRows = await col(db, MONGO_COLLECTIONS.credit_transactions)
            .find({ businessId: snap.business.id, customerId: issue.entityId }, sessionOpts(session))
            .toArray();
          const custPayRows = await col(db, MONGO_COLLECTIONS.payments)
            .find(
              {
                businessId: snap.business.id,
                customerId: issue.entityId,
                paymentDirection: 'incoming',
                saleId: null,
              },
              sessionOpts(session)
            )
            .toArray();
          const totalCredit = roundCurrency(
            custCreditRows.filter((r) => r.entryType === 'credit_given').reduce((s, r) => s + num(r.amount), 0)
          );
          const totalAdj = roundCurrency(
            custCreditRows.filter((r) => r.entryType === 'adjustment').reduce((s, r) => s + num(r.amount), 0)
          );
          const totalPaid = roundCurrency(custPayRows.reduce((s, p) => s + num(p.amount), 0));
          const outstandingBalance = calculateOutstandingCredit({
            creditGiven: totalCredit,
            paymentsReceived: totalPaid,
            validAdjustments: totalAdj,
          });
          await col(db, MONGO_COLLECTIONS.customers).updateOne(
            { id: issue.entityId, businessId: snap.business.id },
            {
              $set: {
                totalCredit,
                totalPaid,
                totalAdjustments: totalAdj,
                outstandingBalance,
                updatedAt: nowIso(),
              },
            },
            sessionOpts(session)
          );
        }

        await logAudit(
          db,
          snap.business.id,
          supabaseUserId,
          issue.entityType,
          issue.entityId,
          `audit_fix.${issue.issueType}`,
          null,
          { issueId: safeIssueId, expectedValue: issue.expectedValue },
          session
        );

        return buildSnapshotFromDb(db, user, snap.business.id, session);
      });
    },

    async dbCreateReminder(
      user: User,
      input: {
        title: string;
        category: 'Payment' | 'Supplier' | 'Stock' | 'General';
        dueDate: string;
        dueTime?: string;
        customerId?: string;
        source?: 'voice' | 'manual';
      },
      requestedBusinessId?: string
    ) {
      const db = await deps.getDb();
      const { business: biz } = await resolveBusinessContext(db, user, requestedBusinessId);
      const now = nowIso();
      await col(db, MONGO_COLLECTIONS.business_reminders).insertOne({
        id: newId(),
        businessId: biz.id,
        title: input.title.trim(),
        category: input.category || 'General',
        dueDate: input.dueDate || now.slice(0, 10),
        dueTime: input.dueTime || null,
        customerId: optionalPlainString(input.customerId) || null,
        isCompleted: false,
        source: input.source || 'manual',
        lastNotifiedAt: null,
        createdAt: now,
        updatedAt: now,
      });
      return buildSnapshotFromDb(db, user, biz.id);
    },

    async dbToggleReminder(user: User, id: string, requestedBusinessId?: string) {
      const safeId = assertPlainString(id, 'reminder id');
      const db = await deps.getDb();
      const { business: biz } = await resolveBusinessContext(db, user, requestedBusinessId);
      const rem = await col(db, MONGO_COLLECTIONS.business_reminders).findOne({ id: safeId, businessId: biz.id });
      if (!rem) return null;
      await col(db, MONGO_COLLECTIONS.business_reminders).updateOne(
        { id: safeId, businessId: biz.id },
        { $set: { isCompleted: !rem.isCompleted, updatedAt: nowIso() } }
      );
      return buildSnapshotFromDb(db, user, biz.id);
    },

    async dbDeleteReminder(user: User, id: string, requestedBusinessId?: string) {
      const safeId = assertPlainString(id, 'reminder id');
      const db = await deps.getDb();
      const { business: biz } = await resolveBusinessContext(db, user, requestedBusinessId);
      await col(db, MONGO_COLLECTIONS.business_reminders).deleteOne({ id: safeId, businessId: biz.id });
      return buildSnapshotFromDb(db, user, biz.id);
    },

    async dbUpdateReminder(
      user: User,
      id: string,
      patch: {
        title?: string;
        category?: 'Payment' | 'Supplier' | 'Stock' | 'General';
        dueDate?: string;
        dueTime?: string;
        isCompleted?: boolean;
      },
      requestedBusinessId?: string
    ) {
      const safeId = assertPlainString(id, 'reminder id');
      const db = await deps.getDb();
      const { business: biz } = await resolveBusinessContext(db, user, requestedBusinessId);
      const updates: Record<string, unknown> = {};
      if (patch.title !== undefined && patch.title.trim()) updates.title = patch.title.trim();
      if (patch.category) updates.category = patch.category;
      if (patch.dueDate) updates.dueDate = patch.dueDate;
      if (patch.dueTime !== undefined) updates.dueTime = patch.dueTime || null;
      if (typeof patch.isCompleted === 'boolean') updates.isCompleted = patch.isCompleted;
      if (Object.keys(updates).length > 0) {
        updates.updatedAt = nowIso();
        const res = await col(db, MONGO_COLLECTIONS.business_reminders).updateOne(
          { id: safeId, businessId: biz.id },
          { $set: updates }
        );
        if (res.matchedCount === 0) return null;
      }
      return buildSnapshotFromDb(db, user, biz.id);
    },

    async dbUpsertBusinessCard(user: User, patch: Partial<BusinessCardRecord>, requestedBusinessId?: string) {
      const db = await deps.getDb();
      const { business: biz } = await resolveBusinessContext(db, user, requestedBusinessId);
      const existing = await col(db, MONGO_COLLECTIONS.business_cards).findOne({ businessId: biz.id });
      const slug = (patch.publicSlug || String(existing?.publicSlug || '') || biz.slug)
        .toLowerCase()
        .replace(/[^a-z0-9-]+/g, '-')
        .replace(/^-|-$/g, '');
      const now = nowIso();
      const payload: Record<string, unknown> = {
        publicSlug: slug || String(existing?.publicSlug || biz.slug),
        updatedAt: now,
      };
      if (patch.templateId) payload.templateId = patch.templateId;
      if (patch.primaryColor) payload.primaryColor = patch.primaryColor;
      if (patch.accentColor) payload.accentColor = patch.accentColor;
      if (patch.tagline !== undefined) payload.tagline = patch.tagline;
      if (patch.description !== undefined) payload.description = patch.description;
      if (patch.openingHours !== undefined) payload.openingHours = patch.openingHours;
      if (patch.address !== undefined) payload.address = patch.address;
      if (patch.contactNumber !== undefined) payload.contactNumber = patch.contactNumber;
      if (patch.whatsappNumber !== undefined) payload.whatsappNumber = patch.whatsappNumber;
      if (patch.shopkeeperName !== undefined) payload.shopkeeperName = patch.shopkeeperName;
      if (patch.logoUrl !== undefined) payload.logoUrl = patch.logoUrl;
      if (patch.coverImageUrl !== undefined) payload.coverImageUrl = patch.coverImageUrl;
      if (patch.websiteUrl !== undefined) payload.websiteUrl = patch.websiteUrl;
      if (patch.instagramUrl !== undefined) payload.instagramUrl = patch.instagramUrl;
      if (patch.facebookUrl !== undefined) payload.facebookUrl = patch.facebookUrl;
      if (Array.isArray(patch.categories)) payload.categories = patch.categories;
      if (typeof patch.isPublished === 'boolean') payload.isPublished = patch.isPublished;
      if (typeof patch.isTemporarilyUnavailable === 'boolean') {
        payload.isTemporarilyUnavailable = patch.isTemporarilyUnavailable;
      }
      if (patch.deliveryFee !== undefined && Number.isFinite(Number(patch.deliveryFee))) {
        payload.deliveryFee = Math.max(0, roundCurrency(Number(patch.deliveryFee)));
      }
      if (typeof patch.allowPickup === 'boolean') payload.allowPickup = patch.allowPickup;
      if (typeof patch.allowDelivery === 'boolean') payload.allowDelivery = patch.allowDelivery;

      if (existing) {
        await col(db, MONGO_COLLECTIONS.business_cards).updateOne({ businessId: biz.id }, { $set: payload });
      } else {
        await col(db, MONGO_COLLECTIONS.business_cards).insertOne({
          id: newId(),
          businessId: biz.id,
          templateId: 'golden-3d',
          primaryColor: '#EA580C',
          accentColor: '#F59E0B',
          tagline: '',
          description: '',
          openingHours: '9:00 AM - 9:00 PM',
          address: biz.address || biz.location,
          contactNumber: biz.phone,
          whatsappNumber: biz.whatsappNumber || '',
          shopkeeperName: biz.ownerName || '',
          logoUrl: biz.logoUrl || '',
          coverImageUrl: '',
          websiteUrl: '',
          instagramUrl: '',
          facebookUrl: '',
          categories: [],
          isPublished: false,
          isTemporarilyUnavailable: false,
          deliveryFee: 0,
          allowPickup: true,
          allowDelivery: true,
          createdAt: now,
          ...payload,
        });
      }

      const bizSync: Record<string, unknown> = {};
      if (patch.logoUrl !== undefined) bizSync.logoUrl = patch.logoUrl;
      if (patch.shopkeeperName !== undefined && patch.shopkeeperName.trim()) bizSync.ownerName = patch.shopkeeperName.trim();
      if (patch.whatsappNumber !== undefined) bizSync.whatsappNumber = patch.whatsappNumber.trim();
      if (Object.keys(bizSync).length > 0) {
        bizSync.updatedAt = now;
        await col(db, MONGO_COLLECTIONS.businesses).updateOne({ id: biz.id }, { $set: bizSync });
      }

      return buildSnapshotFromDb(db, user, biz.id);
    },

    async dbCreateFeedback(
      user: User,
      input: { title: string; description: string; category?: string; priority?: 'low' | 'medium' | 'high' },
      requestedBusinessId?: string
    ) {
      const db = await deps.getDb();
      const { business: biz } = await resolveBusinessContext(db, user, requestedBusinessId);
      const supabaseUserId = assertPlainString(user.id, 'user id');
      const referenceCode = `VV-FB-${Date.now().toString(36).toUpperCase().slice(-6)}`;
      const now = nowIso();
      await col(db, MONGO_COLLECTIONS.feedback_requests).insertOne({
        id: newId(),
        businessId: biz.id,
        userId: supabaseUserId,
        title: input.title.trim(),
        description: input.description.trim(),
        status: 'Submitted',
        adminResponse: null,
        referenceCode,
        category: input.category?.trim() || 'Feature',
        priority: input.priority || 'medium',
        internalNote: null,
        businessName: biz.name,
        userEmail: user.email || '',
        createdAt: now,
        updatedAt: now,
      });
      const snapshot = await buildSnapshotFromDb(db, user, biz.id);
      return { referenceCode, snapshot };
    },

    async dbCreateIssueReport(
      user: User,
      input: { title: string; severity: 'low' | 'medium' | 'high'; description: string },
      requestedBusinessId?: string
    ) {
      const db = await deps.getDb();
      const { business: biz } = await resolveBusinessContext(db, user, requestedBusinessId);
      const supabaseUserId = assertPlainString(user.id, 'user id');
      const referenceCode = `VV-ISS-${Date.now().toString(36).toUpperCase().slice(-6)}`;
      const now = nowIso();
      await col(db, MONGO_COLLECTIONS.issue_reports).insertOne({
        id: newId(),
        businessId: biz.id,
        userId: supabaseUserId,
        title: input.title.trim(),
        severity: input.severity || 'medium',
        description: input.description.trim(),
        contextDetails: {},
        status: 'Submitted',
        adminResponse: null,
        referenceCode,
        internalNote: null,
        businessName: biz.name,
        userEmail: user.email || '',
        createdAt: now,
        updatedAt: now,
      });
      const snapshot = await buildSnapshotFromDb(db, user, biz.id);
      return { referenceCode, snapshot };
    },

    async dbListAllSupportTickets(): Promise<SupportTicketItem[]> {
      const db = await deps.getDb();
      const [fbRows, issRows, bizRows] = await Promise.all([
        findManySorted(db, MONGO_COLLECTIONS.feedback_requests, {}, { createdAt: -1 }, 200),
        findManySorted(db, MONGO_COLLECTIONS.issue_reports, {}, { createdAt: -1 }, 200),
        col(db, MONGO_COLLECTIONS.businesses).find({}).toArray(),
      ]);
      const bizMap = new Map(bizRows.map((b) => [String(b.id), String(b.name)]));

      const fbItems: SupportTicketItem[] = fbRows.map((f) => ({
        kind: 'feedback',
        id: String(f.id),
        referenceCode: f.referenceCode
          ? String(f.referenceCode)
          : `VV-FB-${String(f.id).slice(0, 6).toUpperCase()}`,
        businessId: String(f.businessId),
        businessName: String(f.businessName || bizMap.get(String(f.businessId)) || 'Business Account'),
        userId: String(f.userId),
        userEmail: String(f.userEmail || ''),
        category: String(f.category || 'Feature'),
        priority: String(f.priority || 'medium') as SupportTicketItem['priority'],
        title: String(f.title),
        description: String(f.description),
        status: f.status as SupportTicketItem['status'],
        adminResponse: f.adminResponse ? String(f.adminResponse) : null,
        internalNote: f.internalNote ? String(f.internalNote) : null,
        createdAt: String(f.createdAt),
      }));

      const issItems: SupportTicketItem[] = issRows.map((i) => ({
        kind: 'issue',
        id: String(i.id),
        referenceCode: i.referenceCode
          ? String(i.referenceCode)
          : `VV-ISS-${String(i.id).slice(0, 6).toUpperCase()}`,
        businessId: String(i.businessId),
        businessName: String(i.businessName || bizMap.get(String(i.businessId)) || 'Business Account'),
        userId: String(i.userId),
        userEmail: String(i.userEmail || ''),
        category: 'Bug / Support',
        priority: String(i.severity || 'medium') as SupportTicketItem['priority'],
        title: String(i.title),
        description: String(i.description),
        status: i.status as SupportTicketItem['status'],
        adminResponse: i.adminResponse ? String(i.adminResponse) : null,
        internalNote: i.internalNote ? String(i.internalNote) : null,
        createdAt: String(i.createdAt),
      }));

      return [...fbItems, ...issItems].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    },

    async dbUpdateSupportTicket(
      kind: 'feedback' | 'issue',
      id: string,
      patch: {
        status?: SupportTicketItem['status'];
        priority?: 'low' | 'medium' | 'high';
        adminResponse?: string;
        internalNote?: string;
      }
    ): Promise<SupportTicketItem | null> {
      const safeId = assertPlainString(id, 'ticket id');
      const db = await deps.getDb();
      const targetCol = kind === 'feedback' ? MONGO_COLLECTIONS.feedback_requests : MONGO_COLLECTIONS.issue_reports;

      const updates: Record<string, unknown> = { updatedAt: nowIso() };
      if (patch.status) updates.status = patch.status;
      if (patch.adminResponse !== undefined) updates.adminResponse = patch.adminResponse;
      if (patch.internalNote !== undefined) updates.internalNote = patch.internalNote;
      if (patch.priority) {
        if (kind === 'feedback') updates.priority = patch.priority;
        else updates.severity = patch.priority;
      }

      const res = await col(db, targetCol).updateOne({ id: safeId }, { $set: updates });
      if (res.matchedCount === 0) return null;

      const all = await this.dbListAllSupportTickets();
      return all.find((t) => t.kind === kind && t.id === safeId) || null;
    },

    async dbFetchPublicStorefront(
      slug: string
    ): Promise<PublicStorefrontPayload | PublicStorefrontUnavailablePayload | null> {
      const safeSlug = assertPlainString(slug, 'slug');
      const db = await deps.getDb();
      const card = await col(db, MONGO_COLLECTIONS.business_cards).findOne({
        publicSlug: safeSlug,
      });
      if (!card) return null;

      const biz = await col(db, MONGO_COLLECTIONS.businesses).findOne({ id: String(card.businessId) });
      if (!biz) return null;

      if (card.isPublished !== true || card.isTemporarilyUnavailable === true) {
        return {
          unavailable: true,
          business: {
            name: String(biz.name),
            ownerName: String(card.shopkeeperName || biz.ownerName || ''),
            phone: String(card.contactNumber || biz.phone || ''),
            whatsappNumber: String(card.whatsappNumber || biz.whatsappNumber || ''),
            logoUrl: String(card.logoUrl || biz.logoUrl || ''),
            openingHours: String(card.openingHours || ''),
            address: String(card.address || biz.address || biz.location || ''),
          },
        };
      }

      const prods = await col(db, MONGO_COLLECTIONS.products)
        .find({ businessId: String(biz.id), isActive: true })
        .toArray();

      const normalizedCard = normalizeStorefrontCardConfig(
        {
          businessId: String(card.businessId),
          templateId: String(card.templateId || 'golden-3d') as BusinessCardRecord['templateId'],
          primaryColor: String(card.primaryColor || '#EA580C'),
          accentColor: String(card.accentColor || '#F59E0B'),
          tagline: String(card.tagline || ''),
          description: String(card.description || ''),
          openingHours: String(card.openingHours || ''),
          address: typeof card.address === 'string' ? card.address : undefined,
          contactNumber: typeof card.contactNumber === 'string' ? card.contactNumber : undefined,
          whatsappNumber: typeof card.whatsappNumber === 'string' ? card.whatsappNumber : undefined,
          shopkeeperName: typeof card.shopkeeperName === 'string' ? card.shopkeeperName : undefined,
          logoUrl: typeof card.logoUrl === 'string' ? card.logoUrl : undefined,
          coverImageUrl: typeof card.coverImageUrl === 'string' ? card.coverImageUrl : '',
          websiteUrl: String(card.websiteUrl || ''),
          instagramUrl: typeof card.instagramUrl === 'string' ? card.instagramUrl : '',
          facebookUrl: typeof card.facebookUrl === 'string' ? card.facebookUrl : '',
          categories: Array.isArray(card.categories) ? card.categories.map(String) : [],
          isPublished: true,
          isTemporarilyUnavailable: false,
          deliveryFee: num(card.deliveryFee, 0),
          publicSlug: String(card.publicSlug || biz.slug || safeSlug),
          allowPickup: card.allowPickup !== false,
          allowDelivery: card.allowDelivery !== false,
        },
        {
          id: String(biz.id),
          name: String(biz.name),
          ownerName: String(biz.ownerName || ''),
          phone: String(biz.phone || ''),
          whatsappNumber: String(biz.whatsappNumber || ''),
          address: String(biz.address || biz.location || ''),
          logoUrl: String(biz.logoUrl || ''),
          slug: String(biz.slug || safeSlug),
        },
        safeSlug
      );

      return {
        business: {
          name: String(biz.name),
          ownerName: normalizedCard.shopkeeperName || String(biz.ownerName || ''),
          businessType: String(biz.businessType || ''),
          location: String(biz.location || ''),
          phone: normalizedCard.contactNumber || String(biz.phone || ''),
          whatsappNumber: normalizedCard.whatsappNumber || String(biz.whatsappNumber || ''),
          address: normalizedCard.address || String(biz.address || biz.location || ''),
          logoUrl: normalizedCard.logoUrl || String(biz.logoUrl || ''),
          slug: String(biz.slug || safeSlug),
        },
        card: normalizedCard,
        onlinePaymentConfigured: false,
        products: prods
          .filter((p) => p.showInStorefront !== false)
          .map((p) => {
            const stock = num(p.availableStock);
            const rawAdditional = Array.isArray(p.additionalImages)
              ? p.additionalImages.filter((x): x is string => typeof x === 'string')
              : [];
            const resolvedImg = resolveProductPrimaryImage({
              imageUrl: typeof p.imageUrl === 'string' ? p.imageUrl : '',
              imageSource: (typeof p.imageSource === 'string'
                ? p.imageSource
                : undefined) as ProductRecord['imageSource'],
              additionalImages: rawAdditional,
            });
            return {
              id: String(p.id),
              name: String(p.name),
              brand: typeof p.brand === 'string' ? p.brand : '',
              description: typeof p.description === 'string' ? p.description : '',
              imageUrl: resolvedImg.url,
              imageSource: resolvedImg.source,
              additionalImages: rawAdditional,
              category: String(p.category || 'General Groceries'),
              unit: String(p.unit || 'pcs'),
              sellingPrice: num(p.sellingPrice),
              originalPrice:
                p.originalPrice !== undefined && p.originalPrice !== null ? num(p.originalPrice) : undefined,
              availableStock: stock,
              inStock: stock > 0,
              availableForOrdering: p.availableForOrdering !== false,
            };
          }),
      };
    },

    async dbFetchOwnerStorefrontPreview(
      user: User,
      slug: string,
      requestedBusinessId?: string
    ): Promise<StorefrontPayloadWithPreview | null> {
      const safeSlug = assertPlainString(slug, 'slug');
      const cleanSlug = safeSlug.trim().toLowerCase();
      if (!cleanSlug) return null;

      const { business, authorizedBusinesses } = await this.ensureUserBusiness(user, requestedBusinessId);
      let snap = await this.fetchWorkspaceSnapshot(user, business.id);

      const matchesSlug = (s: BusinessWorkspaceSnapshot) =>
        (s.businessCard.publicSlug || '').trim().toLowerCase() === cleanSlug ||
        (s.business.slug || '').trim().toLowerCase() === cleanSlug;

      if (!matchesSlug(snap)) {
        let matched: BusinessWorkspaceSnapshot | null = null;
        for (const candidate of authorizedBusinesses) {
          if (candidate.id === business.id) continue;
          const candidateSnap = await this.fetchWorkspaceSnapshot(user, candidate.id);
          if (matchesSlug(candidateSnap)) {
            matched = candidateSnap;
            break;
          }
        }
        if (!matched) {
          const db = await deps.getDb();
          const [otherCard, otherBiz] = await Promise.all([
            col(db, MONGO_COLLECTIONS.business_cards).findOne({ publicSlug: safeSlug }),
            col(db, MONGO_COLLECTIONS.businesses).findOne({ slug: safeSlug }),
          ]);
          if (otherCard || otherBiz) {
            throw new ForbiddenBusinessError('Access denied: you can only preview storefronts owned by your workspace.');
          }
          return null;
        }
        snap = matched;
      }

      const normalizedCard = normalizeStorefrontCardConfig(
        snap.businessCard,
        {
          id: snap.business.id,
          name: snap.business.name,
          ownerName: snap.business.ownerName,
          phone: snap.business.phone,
          whatsappNumber: snap.business.whatsappNumber,
          address: snap.business.address || snap.business.location,
          logoUrl: snap.business.logoUrl,
          slug: snap.business.slug,
        },
        safeSlug
      );

      const previewStatus = !normalizedCard.isPublished
        ? 'draft'
        : normalizedCard.isTemporarilyUnavailable
          ? 'paused'
          : 'live';

      return {
        business: {
          name: snap.business.name,
          ownerName: normalizedCard.shopkeeperName || snap.business.ownerName || '',
          businessType: snap.business.businessType,
          location: snap.business.location,
          phone: normalizedCard.contactNumber || snap.business.phone || '',
          whatsappNumber: normalizedCard.whatsappNumber || snap.business.whatsappNumber || '',
          address: normalizedCard.address || snap.business.address || snap.business.location || '',
          logoUrl: normalizedCard.logoUrl || snap.business.logoUrl || '',
          slug: snap.business.slug,
        },
        card: normalizedCard,
        onlinePaymentConfigured: false,
        products: snap.products
          .filter((p) => p.isActive && p.showInStorefront !== false)
          .map((p) => {
            const resolvedImg = resolveProductPrimaryImage(p);
            return {
              id: p.id,
              name: p.name,
              brand: p.brand || '',
              description: p.description || '',
              imageUrl: resolvedImg.url,
              imageSource: resolvedImg.source,
              additionalImages: Array.isArray(p.additionalImages) ? p.additionalImages : [],
              category: p.category,
              unit: p.unit,
              sellingPrice: p.sellingPrice,
              originalPrice: p.originalPrice,
              availableStock: p.availableStock,
              inStock: p.availableStock > 0,
              availableForOrdering: p.availableForOrdering !== false,
            };
          }),
        isPreview: true,
        previewStatus,
      };
    },

    async dbBulkImportProducts(
      user: User,
      rows: BulkProductImportRow[],
      duplicateMode: 'add_stock' | 'replace_stock' | 'skip' = 'add_stock',
      note = 'Bulk inventory import',
      requestedBusinessId?: string
    ): Promise<{ result: BulkImportResult; snapshot: BusinessWorkspaceSnapshot }> {
      return deps.withTransaction(async ({ db, session }) => {
        const { business: biz } = await resolveBusinessContext(db, user, requestedBusinessId, session);
        const supabaseUserId = assertPlainString(user.id, 'user id');
        const catalog: Document[] = await col(db, MONGO_COLLECTIONS.products)
          .find({ businessId: biz.id }, sessionOpts(session))
          .toArray();

        const errors: BulkImportResult['errors'] = [];
        let importedCount = 0;
        let updatedCount = 0;
        let skippedCount = 0;

        for (let idx = 0; idx < rows.length; idx++) {
          const raw = rows[idx];
          const cleanName = (raw.name || '').trim();
          const qty = roundQty(Number(raw.quantity ?? 0));
          const purchasePrice = roundCurrency(Number(raw.purchasePrice ?? 0));
          const sellingPrice = roundCurrency(Number(raw.sellingPrice ?? 0));

          if (!cleanName) {
            errors.push({ rowIndex: idx + 1, name: '(empty)', error: 'Product name is required.' });
            continue;
          }
          if (!Number.isFinite(qty) || qty < 0 || purchasePrice < 0 || sellingPrice < 0) {
            errors.push({ rowIndex: idx + 1, name: cleanName, error: 'Quantity and prices must be non-negative.' });
            continue;
          }

          const barcode = (raw.barcode || '').trim();
          const sku = (raw.sku || '').trim();
          const existing =
            (barcode ? catalog.find((p) => String(p.barcode || '').trim() === barcode) : undefined) ||
            (sku ? catalog.find((p) => String(p.sku || '').trim().toLowerCase() === sku.toLowerCase()) : undefined) ||
            catalog.find((p) => String(p.name || '').trim().toLowerCase() === cleanName.toLowerCase());

          if (existing) {
            if (duplicateMode === 'skip') {
              skippedCount += 1;
              continue;
            }
            const prev = num(existing.availableStock);
            const next = duplicateMode === 'replace_stock' ? qty : roundQty(prev + qty);
            const updates: Record<string, unknown> = { availableStock: next, updatedAt: nowIso() };
            if (raw.brand?.trim()) updates.brand = raw.brand.trim();
            if (sku) updates.sku = sku;
            if (barcode) updates.barcode = barcode;
            if (raw.category?.trim()) updates.category = raw.category.trim();
            if (raw.unit?.trim()) updates.unit = raw.unit.trim();
            if (purchasePrice > 0) updates.purchasePrice = purchasePrice;
            if (sellingPrice > 0) updates.sellingPrice = sellingPrice;
            if (raw.minStockLevel !== undefined && Number.isFinite(Number(raw.minStockLevel))) {
              updates.minStockLevel = roundQty(Math.max(0, Number(raw.minStockLevel)));
            }

            await col(db, MONGO_COLLECTIONS.products).updateOne(
              { id: String(existing.id), businessId: biz.id },
              { $set: updates },
              sessionOpts(session)
            );
            existing.availableStock = next;

            const delta = roundQty(next - prev);
            if (delta !== 0) {
              await col(db, MONGO_COLLECTIONS.stock_movements).insertOne(
                {
                  id: newId(),
                  businessId: biz.id,
                  productId: String(existing.id),
                  movementType: delta > 0 ? 'purchase' : 'adjustment',
                  quantityDelta: delta,
                  balanceAfter: next,
                  referenceType: null,
                  referenceId: null,
                  note,
                  createdBy: supabaseUserId,
                  createdAt: nowIso(),
                },
                sessionOpts(session)
              );
            }
            updatedCount += 1;
          } else {
            const prodId = newId();
            const now = nowIso();
            const doc = {
              id: prodId,
              businessId: biz.id,
              name: cleanName,
              brand: raw.brand?.trim() || '',
              sku,
              barcode,
              aliases: [cleanName.toLowerCase()],
              category: raw.category?.trim() || 'General Groceries',
              unit: raw.unit?.trim() || 'pcs',
              purchasePrice,
              sellingPrice,
              openingStock: qty,
              availableStock: qty,
              minStockLevel: roundQty(Math.max(0, Number(raw.minStockLevel ?? 5))),
              isActive: true,
              description: raw.description?.trim() || '',
              imageUrl: '',
              showInStorefront: raw.showInStorefront !== false,
              createdAt: now,
              updatedAt: now,
            };
            await col(db, MONGO_COLLECTIONS.products).insertOne(doc, sessionOpts(session));
            catalog.push(doc);
            await col(db, MONGO_COLLECTIONS.stock_movements).insertOne(
              {
                id: newId(),
                businessId: biz.id,
                productId: prodId,
                movementType: 'purchase',
                quantityDelta: qty,
                balanceAfter: qty,
                referenceType: null,
                referenceId: null,
                note,
                createdBy: supabaseUserId,
                createdAt: now,
              },
              sessionOpts(session)
            );
            importedCount += 1;
          }
        }

        await logAudit(
          db,
          biz.id,
          supabaseUserId,
          'product',
          null,
          'products.bulk_imported',
          null,
          { importedCount, updatedCount, skippedCount, errorCount: errors.length },
          session
        );

        const snapshot = await buildSnapshotFromDb(db, user, biz.id, session);
        return {
          result: { importedCount, updatedCount, skippedCount, errors },
          snapshot,
        };
      });
    },

    async dbFindProductByBarcode(
      user: User,
      code: string,
      requestedBusinessId?: string
    ): Promise<ProductRecord | null> {
      const db = await deps.getDb();
      const { business: biz } = await resolveBusinessContext(db, user, requestedBusinessId);
      const clean = code.trim();
      if (!clean) return null;
      const products = await col(db, MONGO_COLLECTIONS.products).find({ businessId: biz.id }).toArray();
      const lower = clean.toLowerCase();
      const hit = products.find(
        (p) =>
          String(p.barcode || '').trim().toLowerCase() === lower ||
          String(p.sku || '').trim().toLowerCase() === lower
      );
      if (!hit) return null;
      return {
        id: String(hit.id),
        businessId: String(hit.businessId),
        name: String(hit.name),
        brand: String(hit.brand || ''),
        sku: String(hit.sku || ''),
        barcode: String(hit.barcode || ''),
        aliases: Array.isArray(hit.aliases) ? hit.aliases.map(String) : [],
        category: String(hit.category || 'General Groceries'),
        unit: String(hit.unit || 'pcs'),
        purchasePrice: num(hit.purchasePrice),
        sellingPrice: num(hit.sellingPrice),
        openingStock: num(hit.openingStock),
        availableStock: num(hit.availableStock),
        minStockLevel: num(hit.minStockLevel),
        isActive: hit.isActive !== false,
        description: String(hit.description || ''),
        imageUrl: String(hit.imageUrl || ''),
        showInStorefront: hit.showInStorefront !== false,
        updatedAt: String(hit.updatedAt),
      };
    },

    async dbListConversations(user: User, requestedBusinessId?: string): Promise<AiConversationRecord[]> {
      const db = await deps.getDb();
      const { business: biz } = await resolveBusinessContext(db, user, requestedBusinessId);
      const supabaseUserId = assertPlainString(user.id, 'user id');

      const [convs, msgs] = await Promise.all([
        findManySorted(
          db,
          MONGO_COLLECTIONS.ai_conversations,
          { businessId: biz.id, supabaseUserId },
          { updatedAt: -1 },
          50
        ),
        findManySorted(db, MONGO_COLLECTIONS.ai_messages, { businessId: biz.id }, { createdAt: 1 }, 1000),
      ]);

      const msgMap = new Map<string, AiMessageRecord[]>();
      for (const m of msgs) {
        const cid = String(m.conversationId);
        const arr = msgMap.get(cid) || [];
        arr.push({
          id: String(m.id),
          conversationId: cid,
          role: m.role as AiMessageRecord['role'],
          content: String(m.content),
          detectedLanguage: m.detectedLanguage ? (String(m.detectedLanguage) as LanguageCode) : undefined,
          languageMode: (m.languageMode || 'auto') as 'auto' | 'manual',
          createdAt: String(m.createdAt),
        });
        msgMap.set(cid, arr);
      }

      return convs.map((c) => ({
        id: String(c.id),
        businessId: String(c.businessId),
        title: String(c.title || 'Co-Pilot Chat'),
        messages: msgMap.get(String(c.id)) || [],
        createdAt: String(c.createdAt),
        updatedAt: String(c.updatedAt),
      }));
    },

    async dbCreateConversation(
      user: User,
      title = 'New Co-Pilot Chat',
      requestedBusinessId?: string
    ): Promise<AiConversationRecord> {
      const db = await deps.getDb();
      const { business: biz } = await resolveBusinessContext(db, user, requestedBusinessId);
      const supabaseUserId = assertPlainString(user.id, 'user id');
      const now = nowIso();
      const doc = {
        id: newId(),
        businessId: biz.id,
        supabaseUserId,
        title: title.trim() || 'New Co-Pilot Chat',
        createdAt: now,
        updatedAt: now,
      };
      await col(db, MONGO_COLLECTIONS.ai_conversations).insertOne(doc);
      return {
        id: doc.id,
        businessId: doc.businessId,
        title: doc.title,
        messages: [],
        createdAt: doc.createdAt,
        updatedAt: doc.updatedAt,
      };
    },

    async dbAppendConversationTurn(
      user: User,
      conversationId: string | undefined,
      userMessage: string,
      assistantMessage: string,
      detectedLanguage: LanguageCode,
      languageMode: 'auto' | 'manual',
      requestedBusinessId?: string
    ): Promise<AiConversationRecord> {
      const db = await deps.getDb();
      const { business: biz } = await resolveBusinessContext(db, user, requestedBusinessId);
      const supabaseUserId = assertPlainString(user.id, 'user id');

      let convId = optionalPlainString(conversationId);
      let convRow: Document | null = null;
      if (convId) {
        convRow = await col(db, MONGO_COLLECTIONS.ai_conversations).findOne({
          id: convId,
          businessId: biz.id,
          supabaseUserId,
        });
      }

      const now = new Date();
      if (!convRow) {
        convId = newId();
        const createdDoc = {
          id: convId,
          businessId: biz.id,
          supabaseUserId,
          title: userMessage.trim().slice(0, 48) || 'Co-Pilot Chat',
          createdAt: now.toISOString(),
          updatedAt: now.toISOString(),
        };
        await col(db, MONGO_COLLECTIONS.ai_conversations).insertOne(createdDoc);
        convRow = createdDoc;
      } else if (convRow.title === 'New Co-Pilot Chat') {
        await col(db, MONGO_COLLECTIONS.ai_conversations).updateOne(
          { id: String(convRow.id), businessId: biz.id },
          { $set: { title: userMessage.trim().slice(0, 48) || 'Co-Pilot Chat' } }
        );
      }

      await col(db, MONGO_COLLECTIONS.ai_messages).insertMany([
        {
          id: newId(),
          conversationId: convId!,
          businessId: biz.id,
          role: 'user',
          content: userMessage,
          detectedLanguage,
          languageMode,
          createdAt: now.toISOString(),
        },
        {
          id: newId(),
          conversationId: convId!,
          businessId: biz.id,
          role: 'assistant',
          content: assistantMessage,
          detectedLanguage,
          languageMode,
          createdAt: new Date(now.getTime() + 10).toISOString(),
        },
      ]);

      await col(db, MONGO_COLLECTIONS.ai_conversations).updateOne(
        { id: convId!, businessId: biz.id },
        { $set: { updatedAt: nowIso() } }
      );

      const all = await this.dbListConversations(user, biz.id);
      return (
        all.find((c) => c.id === convId) || {
          id: convId!,
          businessId: biz.id,
          title: userMessage.slice(0, 48),
          messages: [],
          createdAt: now.toISOString(),
          updatedAt: now.toISOString(),
        }
      );
    },

    async dbRenameConversation(
      user: User,
      id: string,
      title: string,
      requestedBusinessId?: string
    ): Promise<AiConversationRecord | null> {
      const safeId = assertPlainString(id, 'conversation id');
      const db = await deps.getDb();
      const { business: biz } = await resolveBusinessContext(db, user, requestedBusinessId);
      const supabaseUserId = assertPlainString(user.id, 'user id');

      const res = await col(db, MONGO_COLLECTIONS.ai_conversations).updateOne(
        { id: safeId, businessId: biz.id, supabaseUserId },
        { $set: { title: title.trim() || 'Co-Pilot Chat', updatedAt: nowIso() } }
      );
      if (res.matchedCount === 0) return null;
      const all = await this.dbListConversations(user, biz.id);
      return all.find((c) => c.id === safeId) || null;
    },

    async dbDeleteConversation(user: User, id: string, requestedBusinessId?: string): Promise<boolean> {
      const safeId = assertPlainString(id, 'conversation id');
      const db = await deps.getDb();
      const { business: biz } = await resolveBusinessContext(db, user, requestedBusinessId);
      const supabaseUserId = assertPlainString(user.id, 'user id');

      const res = await col(db, MONGO_COLLECTIONS.ai_conversations).deleteOne({
        id: safeId,
        businessId: biz.id,
        supabaseUserId,
      });
      if (res.deletedCount > 0) {
        await col(db, MONGO_COLLECTIONS.ai_messages).deleteMany({ conversationId: safeId, businessId: biz.id });
        return true;
      }
      return false;
    },

    async dbClearAllConversations(user: User, requestedBusinessId?: string) {
      const db = await deps.getDb();
      const { business: biz } = await resolveBusinessContext(db, user, requestedBusinessId);
      const supabaseUserId = assertPlainString(user.id, 'user id');

      const owned = await col(db, MONGO_COLLECTIONS.ai_conversations)
        .find({ businessId: biz.id, supabaseUserId })
        .toArray();
      const convIds = owned.map((c) => String(c.id));
      await col(db, MONGO_COLLECTIONS.ai_conversations).deleteMany({ businessId: biz.id, supabaseUserId });
      if (convIds.length > 0) {
        await col(db, MONGO_COLLECTIONS.ai_messages).deleteMany({
          businessId: biz.id,
          conversationId: { $in: convIds },
        });
      }
    },

    async dbCreatePublicStorefrontOrder(
      slug: string,
      input: {
        customerName: string;
        customerPhone: string;
        customerEmail?: string;
        customerAddress?: string;
        landmark?: string;
        fulfillmentType: 'pickup' | 'delivery';
        paymentMethod: 'cash_on_pickup' | 'pay_at_store' | 'cash_on_delivery';
        notes?: string;
        idempotencyKey?: string;
        items: Array<{ productId: string; quantity: number }>;
      }
    ): Promise<StorefrontOrderRecord | null> {
      const safeSlug = assertPlainString(slug, 'slug');
      const safeIdemKey = optionalPlainString(input.idempotencyKey);

      return deps.withTransaction(async ({ db, session }) => {
        const card = await col(db, MONGO_COLLECTIONS.business_cards).findOne(
          { publicSlug: safeSlug },
          sessionOpts(session)
        );
        if (!card) return null;
        if (card.isPublished !== true || card.isTemporarilyUnavailable === true) {
          throw new Error('This store is currently unavailable for online orders.');
        }
        const bizId = String(card.businessId);

        if (safeIdemKey) {
          const dup = await col(db, MONGO_COLLECTIONS.storefront_orders).findOne(
            { businessId: bizId, idempotencyKey: safeIdemKey },
            sessionOpts(session)
          );
          if (dup) {
            const dupItems = await col(db, MONGO_COLLECTIONS.storefront_order_items)
              .find({ orderId: String(dup.id), businessId: bizId }, sessionOpts(session))
              .toArray();
            return {
              id: String(dup.id),
              businessId: String(dup.businessId),
              orderCode: String(dup.orderCode),
              customerName: String(dup.customerName),
              customerPhone: String(dup.customerPhone),
              customerEmail: String(dup.customerEmail || ''),
              customerAddress: String(dup.customerAddress || ''),
              landmark: String(dup.landmark || ''),
              fulfillmentType: dup.fulfillmentType as StorefrontOrderRecord['fulfillmentType'],
              paymentMethod: dup.paymentMethod as StorefrontOrderRecord['paymentMethod'],
              paymentStatus: (dup.paymentStatus || 'unpaid') as StorefrontOrderRecord['paymentStatus'],
              notes: String(dup.notes || ''),
              status: dup.status as StorefrontOrderRecord['status'],
              subtotalAmount:
                dup.subtotalAmount !== undefined && dup.subtotalAmount !== null
                  ? num(dup.subtotalAmount)
                  : num(dup.totalAmount),
              deliveryFee: num(dup.deliveryFee, 0),
              totalAmount: num(dup.totalAmount),
              saleId: dup.saleId ? String(dup.saleId) : null,
              trackingToken: String(dup.trackingToken || ''),
              statusHistory: Array.isArray(dup.statusHistory)
                ? (dup.statusHistory as StorefrontOrderStatusHistoryEntry[])
                : [],
              items: dupItems.map((oi) => ({
                id: String(oi.id),
                orderId: String(oi.orderId),
                productId: oi.productId ? String(oi.productId) : null,
                productName: String(oi.productName),
                imageUrl: typeof oi.imageUrl === 'string' ? oi.imageUrl : '',
                quantity: num(oi.quantity),
                unit: String(oi.unit),
                unitPrice: num(oi.unitPrice),
                lineTotal: num(oi.lineTotal),
              })),
              createdAt: String(dup.createdAt),
              updatedAt: String(dup.updatedAt),
            };
          }
        }

        if (input.fulfillmentType === 'pickup' && card.allowPickup === false) {
          throw new Error('Store pickup is disabled for this shop.');
        }
        if (input.fulfillmentType === 'delivery' && card.allowDelivery === false) {
          throw new Error('Home delivery is disabled for this shop.');
        }
        if (input.fulfillmentType === 'delivery' && !input.customerAddress?.trim()) {
          throw new Error('Delivery address is required for home delivery.');
        }

        if (!Array.isArray(input.items) || input.items.length === 0) {
          throw new Error('Cart cannot be empty.');
        }

        const prepared: Array<{
          product: Document;
          quantity: number;
          unitPrice: number;
          lineTotal: number;
          nextStock: number;
        }> = [];
        let subtotalAmount = 0;

        for (const item of input.items) {
          const pid = assertPlainString(item.productId, 'productId');
          const qty = roundQty(Number(item.quantity));
          if (!Number.isFinite(qty) || qty <= 0) {
            throw new Error('All cart quantities must be positive.');
          }

          const prod = await col(db, MONGO_COLLECTIONS.products).findOne(
            { id: pid, businessId: bizId, isActive: true, showInStorefront: { $ne: false } },
            sessionOpts(session)
          );
          if (!prod) {
            throw new Error('One or more products are unavailable in this storefront.');
          }
          if (prod.availableForOrdering === false) {
            throw new Error(`${String(prod.name)} is currently not available for online ordering.`);
          }

          const available = num(prod.availableStock);
          if (available < qty) {
            throw new Error(
              `Insufficient stock for ${String(prod.name)}. Only ${available} ${String(prod.unit || 'pcs')} available.`
            );
          }

          const nextStock = Math.max(0, roundQty(available - qty));
          const reserveRes = await col(db, MONGO_COLLECTIONS.products).updateOne(
            {
              id: pid,
              businessId: bizId,
              isActive: true,
              availableStock: { $gte: qty },
            } as Filter<Document>,
            {
              $set: { availableStock: nextStock, updatedAt: nowIso() },
            } as UpdateFilter<Document>,
            sessionOpts(session)
          );
          if (reserveRes.modifiedCount === 0) {
            throw new Error(`Insufficient stock for ${String(prod.name)}.`);
          }

          const unitPrice = roundCurrency(num(prod.sellingPrice));
          const lineTotal = roundCurrency(unitPrice * qty);
          subtotalAmount = roundCurrency(subtotalAmount + lineTotal);
          prepared.push({ product: prod, quantity: qty, unitPrice, lineTotal, nextStock });
        }

        const deliveryFee =
          input.fulfillmentType === 'delivery' ? Math.max(0, roundCurrency(num(card.deliveryFee, 0))) : 0;
        const totalAmount = roundCurrency(subtotalAmount + deliveryFee);
        const orderCode = `ORD-${Math.floor(100000 + Math.random() * 900000)}`;
        const trackingToken = randomBytes(16).toString('hex');
        const orderId = newId();
        const now = nowIso();
        const initialHistory: StorefrontOrderStatusHistoryEntry[] = [
          { status: 'pending', note: 'Order placed via Mini Store', changedAt: now, actor: 'customer' },
        ];
        const orderDoc = {
          id: orderId,
          businessId: bizId,
          orderCode,
          customerName: input.customerName.trim(),
          customerPhone: input.customerPhone.trim(),
          customerEmail: input.customerEmail?.trim() || '',
          customerAddress: input.customerAddress?.trim() || '',
          landmark: input.landmark?.trim() || '',
          fulfillmentType: input.fulfillmentType,
          paymentMethod: input.paymentMethod,
          paymentStatus: 'unpaid' as const,
          notes: input.notes?.trim() || '',
          status: 'pending' as StorefrontOrderStatus,
          subtotalAmount,
          deliveryFee,
          totalAmount,
          saleId: null,
          trackingToken,
          statusHistory: initialHistory,
          idempotencyKey: safeIdemKey || null,
          createdAt: now,
          updatedAt: now,
        };
        await col(db, MONGO_COLLECTIONS.storefront_orders).insertOne(orderDoc, sessionOpts(session));

        const itemDocs = prepared.map((p) => {
          const resolvedImg = resolveProductPrimaryImage({
            imageUrl: typeof p.product.imageUrl === 'string' ? p.product.imageUrl : '',
            imageSource: (typeof p.product.imageSource === 'string'
              ? p.product.imageSource
              : undefined) as ProductRecord['imageSource'],
            additionalImages: Array.isArray(p.product.additionalImages)
              ? p.product.additionalImages.filter((x): x is string => typeof x === 'string')
              : [],
          });
          return {
            id: newId(),
            orderId,
            businessId: bizId,
            productId: String(p.product.id),
            productName: String(p.product.name),
            imageUrl: resolvedImg.url,
            quantity: p.quantity,
            unit: String(p.product.unit || 'pcs'),
            unitPrice: p.unitPrice,
            lineTotal: p.lineTotal,
            createdAt: now,
          };
        });
        await col(db, MONGO_COLLECTIONS.storefront_order_items).insertMany(itemDocs, sessionOpts(session));

        for (const p of prepared) {
          await col(db, MONGO_COLLECTIONS.stock_movements).insertOne(
            {
              id: newId(),
              businessId: bizId,
              productId: String(p.product.id),
              movementType: 'sale',
              quantityDelta: -p.quantity,
              balanceAfter: p.nextStock,
              referenceType: 'storefront_order',
              referenceId: orderId,
              note: `Online Order ${orderCode} (${input.customerName.trim()})`,
              createdBy: null,
              createdAt: now,
            },
            sessionOpts(session)
          );
        }

        await col(db, MONGO_COLLECTIONS.business_reminders).insertOne(
          {
            id: newId(),
            businessId: bizId,
            title: `New online order ${orderCode} (₹${totalAmount.toLocaleString('en-IN')}) from ${input.customerName.trim()}`,
            category: 'General',
            dueDate: now.slice(0, 10),
            dueTime: now.slice(11, 16),
            customerId: null,
            isCompleted: false,
            source: 'manual',
            lastNotifiedAt: null,
            createdAt: now,
            updatedAt: now,
          },
          sessionOpts(session)
        );

        return {
          id: orderDoc.id,
          businessId: orderDoc.businessId,
          orderCode: orderDoc.orderCode,
          customerName: orderDoc.customerName,
          customerPhone: orderDoc.customerPhone,
          customerEmail: orderDoc.customerEmail,
          customerAddress: orderDoc.customerAddress,
          landmark: orderDoc.landmark,
          fulfillmentType: orderDoc.fulfillmentType,
          paymentMethod: orderDoc.paymentMethod,
          paymentStatus: orderDoc.paymentStatus,
          notes: orderDoc.notes,
          status: orderDoc.status,
          subtotalAmount: orderDoc.subtotalAmount,
          deliveryFee: orderDoc.deliveryFee,
          totalAmount: orderDoc.totalAmount,
          saleId: null,
          trackingToken: orderDoc.trackingToken,
          statusHistory: orderDoc.statusHistory,
          items: itemDocs.map((oi) => ({
            id: oi.id,
            orderId: oi.orderId,
            productId: oi.productId,
            productName: oi.productName,
            imageUrl: oi.imageUrl,
            quantity: oi.quantity,
            unit: oi.unit,
            unitPrice: oi.unitPrice,
            lineTotal: oi.lineTotal,
          })),
          deliveredAt: null,
          deliveredBy: null,
          deliveredByName: null,
          createdAt: orderDoc.createdAt,
          updatedAt: orderDoc.updatedAt,
        };
      });
    },

    async dbListOrders(
      user: User,
      options: { status?: string; limit?: number; offset?: number } = {},
      requestedBusinessId?: string
    ): Promise<{ orders: StorefrontOrderRecord[]; total: number; limit: number; offset: number; hasMore: boolean }> {
      const db = await deps.getDb();
      const { business: biz } = await resolveBusinessContext(db, user, requestedBusinessId);

      const rawLimit = Number(options.limit);
      const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(200, Math.floor(rawLimit)) : 150;
      const rawOffset = Number(options.offset);
      const offset = Number.isFinite(rawOffset) && rawOffset >= 0 ? Math.floor(rawOffset) : 0;

      const filter: Filter<Document> = { businessId: biz.id };
      const statusFilter = (options.status || '').trim().toLowerCase();
      if (statusFilter && statusFilter !== 'all') {
        if (statusFilter === 'active') {
          filter.status = { $in: ['accepted', 'preparing', 'ready'] };
        } else if (statusFilter === 'closed') {
          filter.status = { $in: ['rejected', 'cancelled'] };
        } else {
          filter.status = statusFilter;
        }
      }

      const ordersCol = col(db, MONGO_COLLECTIONS.storefront_orders);
      const total = await ordersCol.countDocuments(filter);
      const orderDocs = await ordersCol
        .find(filter)
        .sort({ createdAt: -1 })
        .skip(offset)
        .limit(limit)
        .toArray();

      if (orderDocs.length === 0) {
        return { orders: [], total, limit, offset, hasMore: false };
      }

      const orderIds = orderDocs.map((o) => String(o.id));
      const itemDocs = await col(db, MONGO_COLLECTIONS.storefront_order_items)
        .find({ businessId: biz.id, orderId: { $in: orderIds } })
        .sort({ createdAt: 1 })
        .toArray();

      const itemsMap = new Map<string, StorefrontOrderItemRecord[]>();
      for (const oi of itemDocs) {
        const oid = String(oi.orderId);
        const list = itemsMap.get(oid) || [];
        list.push({
          id: String(oi.id),
          orderId: oid,
          productId: oi.productId ? String(oi.productId) : null,
          productName: String(oi.productName),
          imageUrl: typeof oi.imageUrl === 'string' ? oi.imageUrl : '',
          quantity: num(oi.quantity),
          unit: String(oi.unit || 'pcs'),
          unitPrice: num(oi.unitPrice),
          lineTotal: num(oi.lineTotal),
        });
        itemsMap.set(oid, list);
      }

      const orders: StorefrontOrderRecord[] = orderDocs.map((o) => ({
        id: String(o.id),
        businessId: String(o.businessId),
        orderCode: String(o.orderCode),
        customerName: String(o.customerName),
        customerPhone: String(o.customerPhone),
        customerEmail: String(o.customerEmail || ''),
        customerAddress: String(o.customerAddress || ''),
        landmark: String(o.landmark || ''),
        fulfillmentType: o.fulfillmentType as StorefrontOrderRecord['fulfillmentType'],
        paymentMethod: o.paymentMethod as StorefrontOrderRecord['paymentMethod'],
        paymentStatus: (o.paymentStatus || 'unpaid') as StorefrontOrderRecord['paymentStatus'],
        notes: String(o.notes || ''),
        status: o.status as StorefrontOrderRecord['status'],
        subtotalAmount:
          o.subtotalAmount !== undefined && o.subtotalAmount !== null
            ? num(o.subtotalAmount)
            : num(o.totalAmount),
        deliveryFee: num(o.deliveryFee, 0),
        totalAmount: num(o.totalAmount),
        saleId: o.saleId ? String(o.saleId) : null,
        trackingToken: String(o.trackingToken || ''),
        deliveredAt: o.deliveredAt ? String(o.deliveredAt) : null,
        deliveredBy: o.deliveredBy ? String(o.deliveredBy) : null,
        deliveredByName: o.deliveredByName ? String(o.deliveredByName) : null,
        statusHistory: Array.isArray(o.statusHistory) ? (o.statusHistory as StorefrontOrderStatusHistoryEntry[]) : [],
        items: itemsMap.get(String(o.id)) || [],
        createdAt: String(o.createdAt),
        updatedAt: String(o.updatedAt),
      }));

      return {
        orders,
        total,
        limit,
        offset,
        hasMore: offset + orders.length < total,
      };
    },

    async dbFetchOrderById(
      user: User,
      orderId: string,
      requestedBusinessId?: string
    ): Promise<StorefrontOrderRecord | null> {
      const safeOrderId = assertPlainString(orderId, 'orderId');
      const db = await deps.getDb();
      const { business: biz } = await resolveBusinessContext(db, user, requestedBusinessId);
      const o = await col(db, MONGO_COLLECTIONS.storefront_orders).findOne({
        id: safeOrderId,
        businessId: biz.id,
      });
      if (!o) return null;
      const itemDocs = await col(db, MONGO_COLLECTIONS.storefront_order_items)
        .find({ businessId: biz.id, orderId: safeOrderId })
        .sort({ createdAt: 1 })
        .toArray();
      return {
        id: String(o.id),
        businessId: String(o.businessId),
        orderCode: String(o.orderCode),
        customerName: String(o.customerName),
        customerPhone: String(o.customerPhone),
        customerEmail: String(o.customerEmail || ''),
        customerAddress: String(o.customerAddress || ''),
        landmark: String(o.landmark || ''),
        fulfillmentType: o.fulfillmentType as StorefrontOrderRecord['fulfillmentType'],
        paymentMethod: o.paymentMethod as StorefrontOrderRecord['paymentMethod'],
        paymentStatus: (o.paymentStatus || 'unpaid') as StorefrontOrderRecord['paymentStatus'],
        notes: String(o.notes || ''),
        status: o.status as StorefrontOrderRecord['status'],
        subtotalAmount:
          o.subtotalAmount !== undefined && o.subtotalAmount !== null
            ? num(o.subtotalAmount)
            : num(o.totalAmount),
        deliveryFee: num(o.deliveryFee, 0),
        totalAmount: num(o.totalAmount),
        saleId: o.saleId ? String(o.saleId) : null,
        trackingToken: String(o.trackingToken || ''),
        deliveredAt: o.deliveredAt ? String(o.deliveredAt) : null,
        deliveredBy: o.deliveredBy ? String(o.deliveredBy) : null,
        deliveredByName: o.deliveredByName ? String(o.deliveredByName) : null,
        statusHistory: Array.isArray(o.statusHistory) ? (o.statusHistory as StorefrontOrderStatusHistoryEntry[]) : [],
        items: itemDocs.map((oi) => ({
          id: String(oi.id),
          orderId: String(oi.orderId),
          productId: oi.productId ? String(oi.productId) : null,
          productName: String(oi.productName),
          imageUrl: typeof oi.imageUrl === 'string' ? oi.imageUrl : '',
          quantity: num(oi.quantity),
          unit: String(oi.unit || 'pcs'),
          unitPrice: num(oi.unitPrice),
          lineTotal: num(oi.lineTotal),
        })),
        createdAt: String(o.createdAt),
        updatedAt: String(o.updatedAt),
      };
    },

    async dbFetchPublicStorefrontOrderStatus(
      slug: string,
      orderCode: string,
      phone?: string,
      token?: string
    ) {
      const safeSlug = assertPlainString(slug, 'slug');
      const cleanCode = assertPlainString(orderCode, 'orderCode').toUpperCase();
      const phoneDigits = String(phone || '').replace(/\D/g, '');
      const cleanToken = String(token || '').trim();
      if (!cleanToken && phoneDigits.length < 4) return null;

      const db = await deps.getDb();
      const card = await col(db, MONGO_COLLECTIONS.business_cards).findOne({
        publicSlug: safeSlug,
        isPublished: true,
      });
      if (!card) return null;

      const order = await col(db, MONGO_COLLECTIONS.storefront_orders).findOne({
        businessId: String(card.businessId),
        orderCode: cleanCode,
      });
      if (!order) return null;

      let matched = false;
      if (cleanToken && order.trackingToken) {
        const a = createHash('sha256').update(cleanToken, 'utf8').digest();
        const b = createHash('sha256').update(String(order.trackingToken), 'utf8').digest();
        matched = timingSafeEqual(a, b);
      } else if (phoneDigits.length >= 4) {
        const storedDigits = String(order.customerPhone || '').replace(/\D/g, '');
        matched =
          storedDigits === phoneDigits ||
          (phoneDigits.length >= 4 && storedDigits.endsWith(phoneDigits.slice(-4)));
      }
      if (!matched) return null;

      const [biz, items] = await Promise.all([
        col(db, MONGO_COLLECTIONS.businesses).findOne({ id: String(card.businessId) }),
        col(db, MONGO_COLLECTIONS.storefront_order_items)
          .find({ orderId: String(order.id), businessId: String(card.businessId) })
          .toArray(),
      ]);

      return {
        orderCode: String(order.orderCode),
        status: order.status as StorefrontOrderStatus,
        fulfillmentType: order.fulfillmentType as StorefrontOrderRecord['fulfillmentType'],
        paymentMethod: order.paymentMethod as StorefrontOrderRecord['paymentMethod'],
        paymentStatus: String(order.paymentStatus || 'unpaid'),
        subtotalAmount:
          order.subtotalAmount !== undefined && order.subtotalAmount !== null
            ? num(order.subtotalAmount)
            : num(order.totalAmount),
        deliveryFee: num(order.deliveryFee, 0),
        totalAmount: num(order.totalAmount),
        customerAddress: String(order.customerAddress || ''),
        landmark: String(order.landmark || ''),
        deliveredAt: order.deliveredAt ? String(order.deliveredAt) : null,
        statusHistory: Array.isArray(order.statusHistory) ? order.statusHistory : [],
        items: items.map((i) => ({
          productName: String(i.productName),
          imageUrl: typeof i.imageUrl === 'string' ? i.imageUrl : '',
          quantity: num(i.quantity),
          unit: String(i.unit),
          unitPrice: num(i.unitPrice),
          lineTotal: num(i.lineTotal),
        })),
        createdAt: String(order.createdAt),
        updatedAt: String(order.updatedAt),
        shopName: String(biz?.name || 'VyapaarVoice Store'),
        shopPhone: String(card.contactNumber || biz?.phone || ''),
        shopWhatsapp: String(card.whatsappNumber || biz?.whatsappNumber || ''),
      };
    },

    async dbUpdateOrderStatus(
      user: User,
      orderId: string,
      statusInput: StorefrontOrderStatus,
      requestedBusinessId?: string,
      note?: string
    ) {
      const safeOrderId = assertPlainString(orderId, 'orderId');
      const status = (
        String(statusInput).trim().toLowerCase() === 'confirmed' ? 'accepted' : statusInput
      ) as StorefrontOrderStatus;
      return deps.withTransaction(async ({ db, session }) => {
        const { business: biz, activeRole } = await resolveBusinessContext(db, user, requestedBusinessId, session);
        requireRole(activeRole, ['owner', 'manager', 'staff'], 'update storefront order status');
        const supabaseUserId = assertPlainString(user.id, 'user id');

        const order = await col(db, MONGO_COLLECTIONS.storefront_orders).findOne(
          { id: safeOrderId, businessId: biz.id },
          sessionOpts(session)
        );
        if (!order) return null;
        const rawCurrent = String(order.status || '').trim().toLowerCase();
        const currentStatus = (rawCurrent === 'confirmed' ? 'accepted' : rawCurrent) as StorefrontOrderStatus;
        if (currentStatus === status) {
          if ((status === 'delivered' || status === 'completed') && !order.saleId) {
            const orderSaleIdemKey = `storefront-order:${safeOrderId}`;
            const existingSale = await col(db, MONGO_COLLECTIONS.sales).findOne(
              {
                businessId: biz.id,
                $or: [
                  { idempotencyKey: orderSaleIdemKey },
                  { notes: `Online Storefront Order ${String(order.orderCode)}` },
                ],
              },
              sessionOpts(session)
            );
            if (existingSale?.id) {
              await col(db, MONGO_COLLECTIONS.storefront_orders).updateOne(
                { id: safeOrderId, businessId: biz.id },
                { $set: { saleId: String(existingSale.id), paymentStatus: 'paid', updatedAt: nowIso() } },
                sessionOpts(session)
              );
            }
          }
          return buildSnapshotFromDb(db, user, biz.id, session);
        }
        if (isTerminalOrderStatus(currentStatus)) {
          throw new Error(`Order ${String(order.orderCode)} is already finalized (${String(order.status)}).`);
        }
        const fulfillmentType = order.fulfillmentType === 'delivery' ? 'delivery' : 'pickup';
        if (status === 'out_for_delivery' && fulfillmentType === 'pickup') {
          throw new Error(`Order ${String(order.orderCode)} is a pickup order and cannot be marked out for delivery.`);
        }
        if (status === 'delivered' && fulfillmentType === 'pickup') {
          throw new Error(
            `Order ${String(order.orderCode)} is a store pickup order and should be marked completed when picked up.`
          );
        }
        if (!canTransitionOrderStatus(currentStatus, status, fulfillmentType)) {
          throw new Error(`Cannot transition order ${String(order.orderCode)} from ${currentStatus} to ${status}.`);
        }

        const orderItems = await col(db, MONGO_COLLECTIONS.storefront_order_items)
          .find({ orderId: safeOrderId, businessId: biz.id }, sessionOpts(session))
          .toArray();
        let linkedSaleId: string | null = order.saleId ? String(order.saleId) : null;
        let paymentStatus = String(order.paymentStatus || 'unpaid');

        if (status === 'rejected' || status === 'cancelled') {
          for (const oi of orderItems) {
            if (oi.productId) {
              const productId = String(oi.productId);
              const prod = await col(db, MONGO_COLLECTIONS.products).findOne(
                { id: productId, businessId: biz.id },
                sessionOpts(session)
              );
              if (prod) {
                const next = roundQty(num(prod.availableStock) + num(oi.quantity));
                await col(db, MONGO_COLLECTIONS.products).updateOne(
                  { id: productId, businessId: biz.id },
                  { $set: { availableStock: next, updatedAt: nowIso() } },
                  sessionOpts(session)
                );
                await col(db, MONGO_COLLECTIONS.stock_movements).insertOne(
                  {
                    id: newId(),
                    businessId: biz.id,
                    productId,
                    movementType: 'adjustment',
                    quantityDelta: num(oi.quantity),
                    balanceAfter: next,
                    referenceType: 'storefront_order_restored',
                    referenceId: safeOrderId,
                    note: `Restored stock from ${status} order ${String(order.orderCode)}`,
                    createdBy: supabaseUserId,
                    createdAt: nowIso(),
                  },
                  sessionOpts(session)
                );
              }
            }
          }
        } else if ((status === 'completed' || status === 'delivered') && !linkedSaleId) {
          paymentStatus = 'paid';
          const orderSaleIdemKey = `storefront-order:${safeOrderId}`;
          const existingSale = await col(db, MONGO_COLLECTIONS.sales).findOne(
            {
              businessId: biz.id,
              $or: [
                { idempotencyKey: orderSaleIdemKey },
                { notes: `Online Storefront Order ${String(order.orderCode)}` },
              ],
            },
            sessionOpts(session)
          );

          if (existingSale?.id) {
            linkedSaleId = String(existingSale.id);
          } else {
            const customerId = await findOrCreateCustomer(
              db,
              biz.id,
              String(order.customerName),
              String(order.customerPhone || ''),
              session
            );
            const total = num(order.totalAmount);
            const now = nowIso();
            linkedSaleId = newId();

            for (let attempt = 0; attempt < 6; attempt += 1) {
              const invoiceNumber = await allocateUniqueMongoInvoiceNumber(
                db,
                biz.id,
                'VV-ORD',
                session,
                attempt === 0 ? String(order.orderCode) : undefined
              );
              try {
                await col(db, MONGO_COLLECTIONS.sales).insertOne(
                  {
                    id: linkedSaleId,
                    businessId: biz.id,
                    customerId,
                    invoiceNumber,
                    saleDate: now.slice(0, 10),
                    grossAmount: total,
                    discountAmount: 0,
                    taxAmount: 0,
                    netAmount: total,
                    paidAmount: total,
                    paymentMode: 'Cash',
                    status: 'completed',
                    source: 'manual',
                    voiceTranscript: null,
                    notes: `Online Storefront Order ${String(order.orderCode)}`,
                    idempotencyKey: orderSaleIdemKey,
                    createdBy: supabaseUserId,
                    createdAt: now,
                    updatedAt: now,
                  },
                  sessionOpts(session)
                );
                break;
              } catch (err) {
                const msg = err instanceof Error ? err.message : '';
                if (/uq_sales_biz_idem/i.test(msg)) {
                  const winner = await col(db, MONGO_COLLECTIONS.sales).findOne(
                    { businessId: biz.id, idempotencyKey: orderSaleIdemKey },
                    sessionOpts(session)
                  );
                  if (winner?.id) {
                    linkedSaleId = String(winner.id);
                    break;
                  }
                }
                if (/E11000|uq_sales_biz_invoice/i.test(msg) && attempt < 5) {
                  continue;
                }
                throw err;
              }
            }

            const prodRows = await col(db, MONGO_COLLECTIONS.products)
              .find({ businessId: biz.id }, sessionOpts(session))
              .toArray();
            const costMap = new Map(prodRows.map((p) => [String(p.id), num(p.purchasePrice)]));

            if (orderItems.length > 0) {
              await col(db, MONGO_COLLECTIONS.sale_items).insertMany(
                orderItems.map((oi) => ({
                  id: newId(),
                  businessId: biz.id,
                  saleId: linkedSaleId!,
                  productId: oi.productId ? String(oi.productId) : null,
                  productName: String(oi.productName),
                  quantity: num(oi.quantity),
                  returnedQuantity: 0,
                  unit: String(oi.unit || 'pcs'),
                  unitPrice: num(oi.unitPrice),
                  costPriceSnapshot: oi.productId ? costMap.get(String(oi.productId)) || 0 : 0,
                  discountAmount: 0,
                  lineTotal: num(oi.lineTotal),
                  createdAt: now,
                })),
                sessionOpts(session)
              );
            }

            if (total > 0) {
              await col(db, MONGO_COLLECTIONS.payments).insertOne(
                {
                  id: newId(),
                  businessId: biz.id,
                  customerId,
                  saleId: linkedSaleId,
                  paymentDirection: 'incoming',
                  amount: total,
                  paymentMode: 'Cash',
                  paymentDate: now.slice(0, 10),
                  referenceNumber: String(order.orderCode),
                  note: `Settlement for Online Order ${String(order.orderCode)}`,
                  source: 'manual',
                  idempotencyKey: null,
                  createdBy: supabaseUserId,
                  createdAt: now,
                },
                sessionOpts(session)
              );
            }
          }
        }

        const now = nowIso();
        const userMeta = (user.user_metadata || {}) as Record<string, unknown>;
        const actorName =
          (typeof userMeta.full_name === 'string' && userMeta.full_name.trim()) ||
          user.email ||
          biz.ownerName ||
          'Shopkeeper';
        const prevHistory = Array.isArray(order.statusHistory)
          ? (order.statusHistory as StorefrontOrderStatusHistoryEntry[])
          : [];
        const cleanNote = note?.trim() || undefined;
        const nextHistory: StorefrontOrderStatusHistoryEntry[] = [
          ...prevHistory,
          {
            status,
            ...(cleanNote ? { note: cleanNote } : {}),
            changedAt: now,
            actor: 'shopkeeper',
            actorName,
          },
        ];

        await col(db, MONGO_COLLECTIONS.storefront_orders).updateOne(
          { id: safeOrderId, businessId: biz.id },
          {
            $set: {
              status,
              saleId: linkedSaleId,
              paymentStatus,
              statusHistory: nextHistory,
              updatedAt: now,
              ...(status === 'delivered'
                ? {
                    deliveredAt: now,
                    deliveredBy: supabaseUserId,
                    deliveredByName: actorName,
                  }
                : {}),
            },
          },
          sessionOpts(session)
        );

        await logAudit(
          db,
          biz.id,
          supabaseUserId,
          'storefront_order',
          safeOrderId,
          `order.${status}`,
          null,
          {
            orderCode: order.orderCode,
            status,
            note: cleanNote,
            ...(status === 'delivered' ? { deliveredAt: now, deliveredBy: supabaseUserId } : {}),
          },
          session
        );
        return buildSnapshotFromDb(db, user, biz.id, session);
      });
    },

    async dbSavePushSubscription(
      user: User,
      sub: { endpoint: string; p256dh: string; auth: string; userAgent?: string; deviceLabel?: string },
      requestedBusinessId?: string
    ) {
      const endpoint = assertPlainString(sub.endpoint, 'endpoint');
      const db = await deps.getDb();
      const { business: biz } = await resolveBusinessContext(db, user, requestedBusinessId);
      const supabaseUserId = assertPlainString(user.id, 'user id');
      const now = nowIso();
      const userAgent = (sub.userAgent || '').slice(0, 250);
      const deviceLabel = (sub.deviceLabel || deriveDeviceLabel(userAgent)).slice(0, 120);

      await col(db, MONGO_COLLECTIONS.push_subscriptions).updateOne(
        { endpoint },
        {
          $set: {
            businessId: biz.id,
            supabaseUserId,
            endpoint,
            p256dh: sub.p256dh,
            auth: sub.auth,
            userAgent,
            deviceLabel,
            isActive: true,
            lastUsedAt: now,
            updatedAt: now,
          },
          $setOnInsert: {
            id: newId(),
            createdAt: now,
          },
        },
        { upsert: true }
      );
      return biz.id;
    },

    async dbRemovePushSubscription(endpoint: string) {
      const safeEndpoint = assertPlainString(endpoint, 'endpoint');
      const db = await deps.getDb();
      await col(db, MONGO_COLLECTIONS.push_subscriptions).deleteOne({ endpoint: safeEndpoint });
    },

    async dbListPushSubscriptionsForBusiness(businessId: string) {
      const safeBizId = assertPlainString(businessId, 'businessId');
      const db = await deps.getDb();
      const rows = await col(db, MONGO_COLLECTIONS.push_subscriptions)
        .find({ businessId: safeBizId })
        .toArray();
      return rows.map((r) => ({
        endpoint: String(r.endpoint),
        p256dh: String(r.p256dh),
        auth: String(r.auth),
      }));
    },

    async dbListPushSubscriptionDevices(
      user: User,
      requestedBusinessId?: string
    ): Promise<PushSubscriptionDevice[]> {
      const db = await deps.getDb();
      const { business: biz } = await resolveBusinessContext(db, user, requestedBusinessId);
      const supabaseUserId = assertPlainString(user.id, 'user id');
      const rows = await col(db, MONGO_COLLECTIONS.push_subscriptions)
        .find({ businessId: biz.id }, { sort: { updatedAt: -1 } })
        .toArray();
      return rows
        .filter((r) => !r.supabaseUserId || String(r.supabaseUserId) === supabaseUserId)
        .map((r) => ({
          id: String(r.id),
          businessId: String(r.businessId),
          userId: r.supabaseUserId ? String(r.supabaseUserId) : null,
          endpoint: String(r.endpoint),
          userAgent: String(r.userAgent || ''),
          deviceLabel: String(r.deviceLabel || deriveDeviceLabel(String(r.userAgent || ''))),
          createdAt: String(r.createdAt || r.updatedAt || nowIso()),
          lastUsedAt: r.lastUsedAt ? String(r.lastUsedAt) : null,
          isActive: r.isActive !== false,
        }));
    },

    async dbRemovePushSubscriptionById(
      user: User,
      subscriptionId: string,
      requestedBusinessId?: string
    ): Promise<boolean> {
      const safeSubId = assertPlainString(subscriptionId, 'subscriptionId');
      const db = await deps.getDb();
      const { business: biz } = await resolveBusinessContext(db, user, requestedBusinessId);
      const supabaseUserId = assertPlainString(user.id, 'user id');
      const existing = await col(db, MONGO_COLLECTIONS.push_subscriptions).findOne({
        id: safeSubId,
        businessId: biz.id,
      });
      if (!existing) return false;
      if (existing.supabaseUserId && String(existing.supabaseUserId) !== supabaseUserId) {
        return false;
      }
      await col(db, MONGO_COLLECTIONS.push_subscriptions).deleteOne({
        id: safeSubId,
        businessId: biz.id,
      });
      return true;
    },

    async dbListBusinessRecipientUserIds(businessId: string): Promise<string[]> {
      const safeBizId = assertPlainString(businessId, 'businessId');
      const db = await deps.getDb();
      const [biz, memberships] = await Promise.all([
        col(db, MONGO_COLLECTIONS.businesses).findOne({ id: safeBizId }),
        col(db, MONGO_COLLECTIONS.business_members)
          .find({ businessId: safeBizId, status: { $ne: 'suspended' } })
          .toArray(),
      ]);
      const ids = new Set<string>();
      if (biz?.ownerSupabaseUserId) ids.add(String(biz.ownerSupabaseUserId));
      for (const m of memberships) {
        if (m.supabaseUserId) ids.add(String(m.supabaseUserId));
      }
      return [...ids];
    },

    async dbListNotifications(
      user: User,
      options: ListNotificationsOptions = {},
      requestedBusinessId?: string
    ): Promise<{ notifications: AppNotificationRecord[]; unreadCount: number }> {
      const db = await deps.getDb();
      await ensureNotifCollections(db);
      const { business: biz } = await resolveBusinessContext(db, user, requestedBusinessId);
      const supabaseUserId = assertPlainString(user.id, 'user id');
      const limit = Math.max(1, Math.min(200, Number(options.limit || 100)));
      const notifCol = db.collection<Document>(NOTIFICATION_MONGO_COLLECTIONS.appNotifications);

      const filter: Filter<Document> = { businessId: biz.id, userId: supabaseUserId };
      if (options.status === 'unread') filter.isRead = false;
      else if (options.status === 'read') filter.isRead = true;
      if (options.category && options.category !== 'all') filter.category = options.category;
      if (options.since) filter.createdAt = { $gt: options.since };

      const [rows, unreadRows] = await Promise.all([
        notifCol.find(filter, { sort: { createdAt: -1 }, limit }).toArray(),
        notifCol.find({ businessId: biz.id, userId: supabaseUserId, isRead: false }).toArray(),
      ]);

      let mapped = rows.map(mapMongoNotification);
      const searchTerm = (options.search || '').trim().toLowerCase();
      if (searchTerm) {
        mapped = mapped.filter(
          (n) =>
            n.title.toLowerCase().includes(searchTerm) ||
            n.description.toLowerCase().includes(searchTerm) ||
            n.category.toLowerCase().includes(searchTerm)
        );
      }

      return {
        notifications: mapped,
        unreadCount: unreadRows.length,
      };
    },

    async dbCreateNotification(
      input: CreateAppNotificationInput
    ): Promise<{ notification: AppNotificationRecord; created: boolean }> {
      const db = await deps.getDb();
      await ensureNotifCollections(db);
      const notifCol = db.collection<Document>(NOTIFICATION_MONGO_COLLECTIONS.appNotifications);

      const existing = await notifCol.findOne({
        businessId: input.businessId,
        userId: input.userId,
        eventKey: input.eventKey,
      });
      if (existing) {
        return { notification: mapMongoNotification(existing), created: false };
      }

      const now = nowIso();
      const doc: Document = {
        id: newId(),
        userId: input.userId,
        businessId: input.businessId,
        eventType: input.eventType,
        eventKey: input.eventKey,
        category: input.category,
        title: input.title,
        description: input.description,
        relatedRecordId: input.relatedRecordId || null,
        relatedRecordType: input.relatedRecordType || null,
        targetModule: input.targetModule,
        priority: input.priority,
        isRead: false,
        createdAt: now,
        readAt: null,
        deliveryStatus: input.deliveryStatus || 'in_app',
        metadata: input.metadata || {},
      };

      try {
        await notifCol.insertOne(doc);
        return { notification: mapMongoNotification(doc), created: true };
      } catch (err) {
        if (isMongoDuplicateKeyError(err)) {
          const dup = await notifCol.findOne({
            businessId: input.businessId,
            userId: input.userId,
            eventKey: input.eventKey,
          });
          if (dup) {
            return { notification: mapMongoNotification(dup), created: false };
          }
        }
        throw err;
      }
    },

    async dbUpdateNotificationDeliveryStatus(
      notificationId: string,
      status: NotificationDeliveryStatus
    ): Promise<void> {
      const db = await deps.getDb();
      await ensureNotifCollections(db);
      const notifCol = db.collection<Document>(NOTIFICATION_MONGO_COLLECTIONS.appNotifications);
      await notifCol.updateOne({ id: notificationId }, { $set: { deliveryStatus: status } });
    },

    async dbMarkNotificationRead(
      user: User,
      notificationId: string,
      requestedBusinessId?: string
    ): Promise<AppNotificationRecord | null> {
      const safeId = assertPlainString(notificationId, 'notificationId');
      const db = await deps.getDb();
      await ensureNotifCollections(db);
      const { business: biz } = await resolveBusinessContext(db, user, requestedBusinessId);
      const supabaseUserId = assertPlainString(user.id, 'user id');
      const notifCol = db.collection<Document>(NOTIFICATION_MONGO_COLLECTIONS.appNotifications);
      const existing = await notifCol.findOne({
        id: safeId,
        businessId: biz.id,
        userId: supabaseUserId,
      });
      if (!existing) return null;
      const readAt = existing.readAt ? String(existing.readAt) : nowIso();
      await notifCol.updateOne(
        { id: safeId, businessId: biz.id, userId: supabaseUserId },
        { $set: { isRead: true, readAt } }
      );
      const updated = await notifCol.findOne({ id: safeId, businessId: biz.id, userId: supabaseUserId });
      return updated ? mapMongoNotification(updated) : null;
    },

    async dbMarkAllNotificationsRead(
      user: User,
      requestedBusinessId?: string
    ): Promise<{ updatedCount: number }> {
      const db = await deps.getDb();
      await ensureNotifCollections(db);
      const { business: biz } = await resolveBusinessContext(db, user, requestedBusinessId);
      const supabaseUserId = assertPlainString(user.id, 'user id');
      const notifCol = db.collection<Document>(NOTIFICATION_MONGO_COLLECTIONS.appNotifications);
      const unread = await notifCol
        .find({ businessId: biz.id, userId: supabaseUserId, isRead: false })
        .toArray();
      if (unread.length === 0) return { updatedCount: 0 };
      const now = nowIso();
      await notifCol.updateMany(
        { businessId: biz.id, userId: supabaseUserId, isRead: false },
        { $set: { isRead: true, readAt: now } }
      );
      return { updatedCount: unread.length };
    },

    async dbDeleteNotification(
      user: User,
      notificationId: string,
      requestedBusinessId?: string
    ): Promise<boolean> {
      const safeId = assertPlainString(notificationId, 'notificationId');
      const db = await deps.getDb();
      await ensureNotifCollections(db);
      const { business: biz } = await resolveBusinessContext(db, user, requestedBusinessId);
      const supabaseUserId = assertPlainString(user.id, 'user id');
      const notifCol = db.collection<Document>(NOTIFICATION_MONGO_COLLECTIONS.appNotifications);
      const existing = await notifCol.findOne({
        id: safeId,
        businessId: biz.id,
        userId: supabaseUserId,
      });
      if (!existing) return false;
      await notifCol.deleteOne({ id: safeId, businessId: biz.id, userId: supabaseUserId });
      return true;
    },

    async dbGetNotificationPreferencesForRecipient(
      userId: string,
      businessId: string
    ): Promise<NotificationPreferences> {
      const db = await deps.getDb();
      await ensureNotifCollections(db);
      const prefCol = db.collection<Document>(NOTIFICATION_MONGO_COLLECTIONS.notificationPreferences);
      const existing = await prefCol.findOne({ businessId, userId });
      if (!existing) {
        return buildDefaultNotificationPreferences(userId, businessId);
      }
      return normalizeNotificationPreferences(
        {
          userId: String(existing.userId),
          businessId: String(existing.businessId),
          onboardingStatus: existing.onboardingStatus as NotificationPreferences['onboardingStatus'],
          soundEnabled: Boolean(existing.soundEnabled),
          volume: num(existing.volume, 80),
          soundCategories: existing.soundCategories as NotificationPreferences['soundCategories'],
          categoryToggles: existing.categoryToggles as NotificationPreferences['categoryToggles'],
          lowStockThresholdOverride:
            existing.lowStockThresholdOverride !== null && existing.lowStockThresholdOverride !== undefined
              ? num(existing.lowStockThresholdOverride)
              : null,
          updatedAt: String(existing.updatedAt || nowIso()),
        },
        userId,
        businessId
      );
    },

    async dbGetNotificationPreferences(
      user: User,
      requestedBusinessId?: string
    ): Promise<NotificationPreferences> {
      const db = await deps.getDb();
      const { business: biz } = await resolveBusinessContext(db, user, requestedBusinessId);
      const supabaseUserId = assertPlainString(user.id, 'user id');
      return this.dbGetNotificationPreferencesForRecipient(supabaseUserId, biz.id);
    },

    async dbUpsertNotificationPreferences(
      user: User,
      patch: Partial<NotificationPreferences>,
      requestedBusinessId?: string
    ): Promise<NotificationPreferences> {
      const db = await deps.getDb();
      await ensureNotifCollections(db);
      const { business: biz } = await resolveBusinessContext(db, user, requestedBusinessId);
      const supabaseUserId = assertPlainString(user.id, 'user id');
      const current = await this.dbGetNotificationPreferencesForRecipient(supabaseUserId, biz.id);
      const now = nowIso();
      const merged = normalizeNotificationPreferences(
        {
          ...current,
          ...patch,
          soundCategories: { ...current.soundCategories, ...(patch.soundCategories || {}) },
          categoryToggles: { ...current.categoryToggles, ...(patch.categoryToggles || {}) },
          updatedAt: now,
        },
        supabaseUserId,
        biz.id
      );

      const prefCol = db.collection<Document>(NOTIFICATION_MONGO_COLLECTIONS.notificationPreferences);
      await prefCol.updateOne(
        { businessId: biz.id, userId: supabaseUserId },
        {
          $set: {
            businessId: biz.id,
            userId: supabaseUserId,
            onboardingStatus: merged.onboardingStatus,
            soundEnabled: merged.soundEnabled,
            volume: merged.volume,
            soundCategories: merged.soundCategories,
            categoryToggles: merged.categoryToggles,
            lowStockThresholdOverride: merged.lowStockThresholdOverride ?? null,
            updatedAt: now,
          },
          $setOnInsert: {
            id: newId(),
            createdAt: now,
          },
        },
        { upsert: true }
      );
      return merged;
    },

    async dbListDuePushJobs() {
      const db = await deps.getDb();
      const subs = await col(db, MONGO_COLLECTIONS.push_subscriptions).find({}).toArray();
      if (subs.length === 0) return [];

      const subsByBiz = new Map<string, Array<{ endpoint: string; p256dh: string; auth: string }>>();
      for (const s of subs) {
        const bizId = String(s.businessId);
        const arr = subsByBiz.get(bizId) || [];
        arr.push({ endpoint: String(s.endpoint), p256dh: String(s.p256dh), auth: String(s.auth) });
        subsByBiz.set(bizId, arr);
      }

      const bizIds = [...subsByBiz.keys()];
      const [bizRows, remRows] = await Promise.all([
        col(db, MONGO_COLLECTIONS.businesses).find({ id: { $in: bizIds } }).toArray(),
        col(db, MONGO_COLLECTIONS.business_reminders)
          .find({ businessId: { $in: bizIds }, isCompleted: false })
          .toArray(),
      ]);

      const nameMap = new Map(bizRows.map((b) => [String(b.id), String(b.name)]));
      const remMap = new Map<string, BusinessReminderRecord[]>();
      for (const r of remRows) {
        const bizId = String(r.businessId);
        const arr = remMap.get(bizId) || [];
        arr.push({
          id: String(r.id),
          businessId: bizId,
          title: String(r.title),
          category: r.category as BusinessReminderRecord['category'],
          dueDate: String(r.dueDate),
          dueTime: r.dueTime ? String(r.dueTime) : undefined,
          customerId: r.customerId ? String(r.customerId) : null,
          isCompleted: Boolean(r.isCompleted),
          source: r.source as BusinessReminderRecord['source'],
          createdAt: String(r.createdAt),
        });
        remMap.set(bizId, arr);
      }

      return bizIds.map((businessId) => ({
        businessId,
        businessName: nameMap.get(businessId) || 'VyapaarVoice',
        reminders: remMap.get(businessId) || [],
        subscriptions: subsByBiz.get(businessId) || [],
        onExpired: async (endpoint: string) => {
          await this.dbRemovePushSubscription(endpoint);
        },
      }));
    },

    async dbListProductsForBusiness(businessId: string): Promise<ProductRecord[]> {
      const safeBizId = assertPlainString(businessId, 'businessId');
      const db = await deps.getDb();
      const rows = await col(db, MONGO_COLLECTIONS.products).find({ businessId: safeBizId }).toArray();
      return rows.map((p) => {
        const rawAdditional = Array.isArray(p.additionalImages)
          ? p.additionalImages.filter((x): x is string => typeof x === 'string')
          : [];
        const resolvedImg = resolveProductPrimaryImage({
          imageUrl: typeof p.imageUrl === 'string' ? p.imageUrl : '',
          imageSource: (typeof p.imageSource === 'string'
            ? p.imageSource
            : undefined) as ProductRecord['imageSource'],
          additionalImages: rawAdditional,
        });
        return {
          id: String(p.id),
          businessId: String(p.businessId),
          name: String(p.name),
          brand: typeof p.brand === 'string' ? p.brand : '',
          sku: typeof p.sku === 'string' ? p.sku : '',
          barcode: typeof p.barcode === 'string' ? p.barcode : '',
          aliases: Array.isArray(p.aliases) ? p.aliases.map(String) : [],
          category: String(p.category || 'General Groceries'),
          unit: String(p.unit || 'pcs'),
          purchasePrice: num(p.purchasePrice),
          sellingPrice: num(p.sellingPrice),
          originalPrice:
            p.originalPrice !== undefined && p.originalPrice !== null ? num(p.originalPrice) : undefined,
          openingStock: num(p.openingStock),
          availableStock: num(p.availableStock),
          minStockLevel: num(p.minStockLevel),
          isActive: p.isActive !== false,
          description: typeof p.description === 'string' ? p.description : '',
          imageUrl: resolvedImg.url,
          imageSource: resolvedImg.source,
          additionalImages: rawAdditional,
          showInStorefront: p.showInStorefront !== false,
          availableForOrdering: p.availableForOrdering !== false,
          updatedAt: String(p.updatedAt),
        };
      });
    },
  };
}

const defaultRepo = createMongoRepository();

export const dbCompleteBusinessSetup = defaultRepo.dbCompleteBusinessSetup.bind(defaultRepo);
export const ensureUserBusiness = defaultRepo.ensureUserBusiness.bind(defaultRepo);
export const fetchWorkspaceSnapshot = defaultRepo.fetchWorkspaceSnapshot.bind(defaultRepo);
export const dbUpdateBusiness = defaultRepo.dbUpdateBusiness.bind(defaultRepo);
export const dbCreateSale = defaultRepo.dbCreateSale.bind(defaultRepo);
export const dbCancelSale = defaultRepo.dbCancelSale.bind(defaultRepo);
export const dbRecordSalesReturn = defaultRepo.dbRecordSalesReturn.bind(defaultRepo);
export const dbCreateExpense = defaultRepo.dbCreateExpense.bind(defaultRepo);
export const dbDeleteExpense = defaultRepo.dbDeleteExpense.bind(defaultRepo);
export const dbUpsertCustomer = defaultRepo.dbUpsertCustomer.bind(defaultRepo);
export const dbRecordCredit = defaultRepo.dbRecordCredit.bind(defaultRepo);
export const dbRecordPayment = defaultRepo.dbRecordPayment.bind(defaultRepo);
export const dbUpsertProduct = defaultRepo.dbUpsertProduct.bind(defaultRepo);
export const dbAdjustStock = defaultRepo.dbAdjustStock.bind(defaultRepo);
export const dbSetProductActive = defaultRepo.dbSetProductActive.bind(defaultRepo);
export const dbDeleteProduct = defaultRepo.dbDeleteProduct.bind(defaultRepo);
export const dbApplyAccountingFix = defaultRepo.dbApplyAccountingFix.bind(defaultRepo);
export const dbCreateReminder = defaultRepo.dbCreateReminder.bind(defaultRepo);
export const dbToggleReminder = defaultRepo.dbToggleReminder.bind(defaultRepo);
export const dbDeleteReminder = defaultRepo.dbDeleteReminder.bind(defaultRepo);
export const dbUpsertBusinessCard = defaultRepo.dbUpsertBusinessCard.bind(defaultRepo);
export const dbCreateFeedback = defaultRepo.dbCreateFeedback.bind(defaultRepo);
export const dbCreateIssueReport = defaultRepo.dbCreateIssueReport.bind(defaultRepo);
export const dbListAllSupportTickets = defaultRepo.dbListAllSupportTickets.bind(defaultRepo);
export const dbUpdateSupportTicket = defaultRepo.dbUpdateSupportTicket.bind(defaultRepo);
export const dbFetchPublicStorefront = defaultRepo.dbFetchPublicStorefront.bind(defaultRepo);
export const dbFetchOwnerStorefrontPreview = defaultRepo.dbFetchOwnerStorefrontPreview.bind(defaultRepo);
export const dbUpdateReminder = defaultRepo.dbUpdateReminder.bind(defaultRepo);
export const dbBulkImportProducts = defaultRepo.dbBulkImportProducts.bind(defaultRepo);
export const dbFindProductByBarcode = defaultRepo.dbFindProductByBarcode.bind(defaultRepo);
export const dbListConversations = defaultRepo.dbListConversations.bind(defaultRepo);
export const dbCreateConversation = defaultRepo.dbCreateConversation.bind(defaultRepo);
export const dbAppendConversationTurn = defaultRepo.dbAppendConversationTurn.bind(defaultRepo);
export const dbRenameConversation = defaultRepo.dbRenameConversation.bind(defaultRepo);
export const dbDeleteConversation = defaultRepo.dbDeleteConversation.bind(defaultRepo);
export const dbClearAllConversations = defaultRepo.dbClearAllConversations.bind(defaultRepo);
export const dbCreatePublicStorefrontOrder = defaultRepo.dbCreatePublicStorefrontOrder.bind(defaultRepo);
export const dbFetchPublicStorefrontOrderStatus = defaultRepo.dbFetchPublicStorefrontOrderStatus.bind(defaultRepo);
export const dbListOrders = defaultRepo.dbListOrders.bind(defaultRepo);
export const dbFetchOrderById = defaultRepo.dbFetchOrderById.bind(defaultRepo);
export const dbUpdateOrderStatus = defaultRepo.dbUpdateOrderStatus.bind(defaultRepo);
export const dbSavePushSubscription = defaultRepo.dbSavePushSubscription.bind(defaultRepo);
export const dbRemovePushSubscription = defaultRepo.dbRemovePushSubscription.bind(defaultRepo);
export const dbListPushSubscriptionsForBusiness = defaultRepo.dbListPushSubscriptionsForBusiness.bind(defaultRepo);
export const dbListPushSubscriptionDevices = defaultRepo.dbListPushSubscriptionDevices.bind(defaultRepo);
export const dbRemovePushSubscriptionById = defaultRepo.dbRemovePushSubscriptionById.bind(defaultRepo);
export const dbListBusinessRecipientUserIds = defaultRepo.dbListBusinessRecipientUserIds.bind(defaultRepo);
export const dbListNotifications = defaultRepo.dbListNotifications.bind(defaultRepo);
export const dbCreateNotification = defaultRepo.dbCreateNotification.bind(defaultRepo);
export const dbUpdateNotificationDeliveryStatus = defaultRepo.dbUpdateNotificationDeliveryStatus.bind(defaultRepo);
export const dbMarkNotificationRead = defaultRepo.dbMarkNotificationRead.bind(defaultRepo);
export const dbMarkAllNotificationsRead = defaultRepo.dbMarkAllNotificationsRead.bind(defaultRepo);
export const dbDeleteNotification = defaultRepo.dbDeleteNotification.bind(defaultRepo);
export const dbGetNotificationPreferencesForRecipient = defaultRepo.dbGetNotificationPreferencesForRecipient.bind(defaultRepo);
export const dbGetNotificationPreferences = defaultRepo.dbGetNotificationPreferences.bind(defaultRepo);
export const dbUpsertNotificationPreferences = defaultRepo.dbUpsertNotificationPreferences.bind(defaultRepo);
export const dbListDuePushJobs = defaultRepo.dbListDuePushJobs.bind(defaultRepo);
export const dbListProductsForBusiness = defaultRepo.dbListProductsForBusiness.bind(defaultRepo);

