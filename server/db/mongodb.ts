import {
  MongoClient,
  type ClientSession,
  type Collection,
  type CreateIndexesOptions,
  type Db,
  type Document,
  type IndexSpecification,
  type TransactionOptions,
} from 'mongodb';

export const MONGO_COLLECTIONS = {
  profiles: 'userProfiles',
  businesses: 'businesses',
  business_members: 'businessMemberships',
  customers: 'customers',
  products: 'products',
  sales: 'sales',
  sale_items: 'saleItems',
  expenses: 'expenses',
  credit_transactions: 'creditAccounts',
  payments: 'payments',
  sales_returns: 'salesReturns',
  stock_movements: 'stockMovements',
  business_reminders: 'notifications',
  business_cards: 'businessCards',
  feedback_requests: 'feedbackRequests',
  issue_reports: 'issueReports',
  audit_logs: 'auditLogs',
  ai_conversations: 'aiConversations',
  ai_messages: 'aiMessages',
  storefront_orders: 'orders',
  storefront_order_items: 'orderItems',
  push_subscriptions: 'pushSubscriptions',
} as const;

export type PostgresTableName = keyof typeof MONGO_COLLECTIONS;
export type MongoCollectionName = (typeof MONGO_COLLECTIONS)[PostgresTableName];

export const ALL_MONGO_COLLECTION_NAMES: MongoCollectionName[] = Object.values(MONGO_COLLECTIONS);

export interface MongoIndexSpec {
  key: IndexSpecification;
  options?: CreateIndexesOptions;
}

export class MongoConfigError extends Error {
  statusCode = 503;
  code = 'MONGODB_NOT_CONFIGURED';
  constructor(message = 'MongoDB is not configured. Set MONGODB_URI and MONGODB_DB_NAME on the server.') {
    super(message);
    this.name = 'MongoConfigError';
  }
}

export class MongoUnavailableError extends Error {
  statusCode = 503;
  code = 'MONGODB_UNAVAILABLE';
  constructor(message = 'Unable to connect to MongoDB.') {
    super(message);
    this.name = 'MongoUnavailableError';
  }
}

export interface MongoConfig {
  uri: string;
  dbName: string;
}

export function getMongoConfig(): MongoConfig {
  const uri = (process.env.MONGODB_URI || '').trim().replace(/^['"]|['"]$/g, '');
  const dbName = (process.env.MONGODB_DB_NAME || 'vyapaarvoice').trim().replace(/^['"]|['"]$/g, '') || 'vyapaarvoice';

  if (!uri) {
    throw new MongoConfigError(
      'MONGODB_URI environment variable is missing. Configure a valid MongoDB Atlas connection string before enabling MongoDB.'
    );
  }
  if (!uri.startsWith('mongodb://') && !uri.startsWith('mongodb+srv://')) {
    throw new MongoConfigError(
      'MONGODB_URI is invalid. Expected a connection URI starting with "mongodb://" or "mongodb+srv://".'
    );
  }
  return { uri, dbName };
}

export function isMongoConfigured(): boolean {
  try {
    getMongoConfig();
    return true;
  } catch {
    return false;
  }
}

const LANGUAGES = ['en', 'hi', 'mr', 'gu', 'kn', 'te', 'ta', 'hinglish'];

function nonNegNumber(description?: string): Document {
  return {
    bsonType: 'number',
    minimum: 0,
    ...(description ? { description } : {}),
  };
}

export const MONGO_COLLECTION_VALIDATORS: Record<MongoCollectionName, Document> = {
  userProfiles: {
    $jsonSchema: {
      bsonType: 'object',
      required: ['id', 'supabaseUserId', 'fullName', 'preferredLanguage', 'createdAt', 'updatedAt'],
      properties: {
        id: { bsonType: 'string' },
        supabaseUserId: { bsonType: 'string' },
        fullName: { bsonType: 'string' },
        email: { bsonType: ['string', 'null'] },
        mobileNumber: { bsonType: ['string', 'null'] },
        preferredLanguage: { enum: LANGUAGES },
        avatarUrl: { bsonType: ['string', 'null'] },
        createdAt: { bsonType: 'string' },
        updatedAt: { bsonType: 'string' },
      },
    },
  },
  businesses: {
    $jsonSchema: {
      bsonType: 'object',
      required: ['id', 'ownerSupabaseUserId', 'name', 'currency', 'preferredLanguage', 'createdAt', 'updatedAt'],
      properties: {
        id: { bsonType: 'string' },
        ownerSupabaseUserId: { bsonType: 'string' },
        name: { bsonType: 'string' },
        ownerName: { bsonType: 'string' },
        businessType: { bsonType: 'string' },
        location: { bsonType: 'string' },
        address: { bsonType: 'string' },
        phone: { bsonType: 'string' },
        whatsappNumber: { bsonType: 'string' },
        logoUrl: { bsonType: 'string' },
        currency: { bsonType: 'string' },
        preferredLanguage: { enum: LANGUAGES },
        gstRegistered: { bsonType: 'bool' },
        gstin: { bsonType: ['string', 'null'] },
        slug: { bsonType: ['string', 'null'] },
        createdAt: { bsonType: 'string' },
        updatedAt: { bsonType: 'string' },
      },
    },
  },
  businessMemberships: {
    $jsonSchema: {
      bsonType: 'object',
      required: ['id', 'businessId', 'supabaseUserId', 'role', 'createdAt'],
      properties: {
        id: { bsonType: 'string' },
        businessId: { bsonType: 'string' },
        supabaseUserId: { bsonType: 'string' },
        role: { enum: ['owner', 'manager', 'staff'] },
        status: { enum: ['active', 'suspended'] },
        createdAt: { bsonType: 'string' },
      },
    },
  },
  customers: {
    $jsonSchema: {
      bsonType: 'object',
      required: ['id', 'businessId', 'name', 'totalCredit', 'totalPaid', 'totalAdjustments', 'outstandingBalance', 'createdAt', 'updatedAt'],
      properties: {
        id: { bsonType: 'string' },
        businessId: { bsonType: 'string' },
        name: { bsonType: 'string' },
        phone: { bsonType: 'string' },
        address: { bsonType: 'string' },
        notes: { bsonType: 'string' },
        totalCredit: nonNegNumber(),
        totalPaid: nonNegNumber(),
        totalAdjustments: nonNegNumber(),
        outstandingBalance: nonNegNumber(),
        createdAt: { bsonType: 'string' },
        updatedAt: { bsonType: 'string' },
      },
    },
  },
  products: {
    $jsonSchema: {
      bsonType: 'object',
      required: [
        'id',
        'businessId',
        'name',
        'unit',
        'purchasePrice',
        'sellingPrice',
        'openingStock',
        'availableStock',
        'minStockLevel',
        'isActive',
        'showInStorefront',
        'updatedAt',
      ],
      properties: {
        id: { bsonType: 'string' },
        businessId: { bsonType: 'string' },
        name: { bsonType: 'string' },
        brand: { bsonType: 'string' },
        sku: { bsonType: 'string' },
        barcode: { bsonType: 'string' },
        aliases: { bsonType: 'array', items: { bsonType: 'string' } },
        category: { bsonType: 'string' },
        unit: { bsonType: 'string' },
        purchasePrice: nonNegNumber(),
        sellingPrice: nonNegNumber(),
        originalPrice: { bsonType: ['number', 'null'] },
        openingStock: nonNegNumber(),
        availableStock: nonNegNumber(),
        minStockLevel: nonNegNumber(),
        isActive: { bsonType: 'bool' },
        description: { bsonType: 'string' },
        imageUrl: { bsonType: 'string' },
        imageSource: { enum: ['uploaded', 'library', 'ai_illustration', 'placeholder'] },
        additionalImages: { bsonType: 'array', items: { bsonType: 'string' } },
        showInStorefront: { bsonType: 'bool' },
        availableForOrdering: { bsonType: 'bool' },
        createdAt: { bsonType: 'string' },
        updatedAt: { bsonType: 'string' },
      },
    },
  },
  sales: {
    $jsonSchema: {
      bsonType: 'object',
      required: [
        'id',
        'businessId',
        'invoiceNumber',
        'saleDate',
        'grossAmount',
        'discountAmount',
        'taxAmount',
        'netAmount',
        'paidAmount',
        'paymentMode',
        'status',
        'source',
        'createdAt',
      ],
      properties: {
        id: { bsonType: 'string' },
        businessId: { bsonType: 'string' },
        customerId: { bsonType: ['string', 'null'] },
        invoiceNumber: { bsonType: 'string' },
        saleDate: { bsonType: 'string' },
        grossAmount: nonNegNumber(),
        discountAmount: nonNegNumber(),
        taxAmount: nonNegNumber(),
        netAmount: nonNegNumber(),
        paidAmount: nonNegNumber(),
        paymentMode: { enum: ['Cash', 'UPI', 'Udhaar', 'Mixed'] },
        status: { enum: ['completed', 'cancelled', 'returned'] },
        source: { enum: ['voice', 'manual'] },
        voiceTranscript: { bsonType: ['string', 'null'] },
        notes: { bsonType: 'string' },
        idempotencyKey: { bsonType: ['string', 'null'] },
        createdBy: { bsonType: ['string', 'null'] },
        createdAt: { bsonType: 'string' },
        updatedAt: { bsonType: 'string' },
      },
    },
  },
  saleItems: {
    $jsonSchema: {
      bsonType: 'object',
      required: ['id', 'businessId', 'saleId', 'productName', 'quantity', 'returnedQuantity', 'unitPrice', 'lineTotal', 'createdAt'],
      properties: {
        id: { bsonType: 'string' },
        businessId: { bsonType: 'string' },
        saleId: { bsonType: 'string' },
        productId: { bsonType: ['string', 'null'] },
        productName: { bsonType: 'string' },
        quantity: { bsonType: 'number', minimum: 0, exclusiveMinimum: true },
        returnedQuantity: nonNegNumber(),
        unit: { bsonType: 'string' },
        unitPrice: nonNegNumber(),
        costPriceSnapshot: nonNegNumber(),
        discountAmount: nonNegNumber(),
        lineTotal: nonNegNumber(),
        createdAt: { bsonType: 'string' },
      },
    },
  },
  expenses: {
    $jsonSchema: {
      bsonType: 'object',
      required: ['id', 'businessId', 'title', 'category', 'expenseDate', 'amount', 'paymentMode', 'status', 'source', 'createdAt'],
      properties: {
        id: { bsonType: 'string' },
        businessId: { bsonType: 'string' },
        title: { bsonType: 'string' },
        category: { bsonType: 'string' },
        expenseDate: { bsonType: 'string' },
        amount: { bsonType: 'number', minimum: 0, exclusiveMinimum: true },
        paymentMode: { enum: ['Cash', 'UPI', 'Bank'] },
        notes: { bsonType: 'string' },
        source: { enum: ['voice', 'manual'] },
        voiceTranscript: { bsonType: ['string', 'null'] },
        status: { enum: ['active', 'cancelled'] },
        idempotencyKey: { bsonType: ['string', 'null'] },
        createdBy: { bsonType: ['string', 'null'] },
        createdAt: { bsonType: 'string' },
        updatedAt: { bsonType: 'string' },
      },
    },
  },
  creditAccounts: {
    $jsonSchema: {
      bsonType: 'object',
      required: ['id', 'businessId', 'customerId', 'entryType', 'amount', 'transactionDate', 'source', 'createdAt'],
      properties: {
        id: { bsonType: 'string' },
        businessId: { bsonType: 'string' },
        customerId: { bsonType: 'string' },
        saleId: { bsonType: ['string', 'null'] },
        entryType: { enum: ['credit_given', 'adjustment'] },
        amount: { bsonType: 'number', minimum: 0, exclusiveMinimum: true },
        transactionDate: { bsonType: 'string' },
        note: { bsonType: 'string' },
        source: { enum: ['voice', 'manual'] },
        idempotencyKey: { bsonType: ['string', 'null'] },
        createdBy: { bsonType: ['string', 'null'] },
        createdAt: { bsonType: 'string' },
      },
    },
  },
  payments: {
    $jsonSchema: {
      bsonType: 'object',
      required: ['id', 'businessId', 'paymentDirection', 'amount', 'paymentMode', 'paymentDate', 'source', 'createdAt'],
      properties: {
        id: { bsonType: 'string' },
        businessId: { bsonType: 'string' },
        customerId: { bsonType: ['string', 'null'] },
        saleId: { bsonType: ['string', 'null'] },
        paymentDirection: { enum: ['incoming', 'outgoing_refund'] },
        amount: { bsonType: 'number', minimum: 0, exclusiveMinimum: true },
        paymentMode: { enum: ['Cash', 'UPI', 'Bank'] },
        paymentDate: { bsonType: 'string' },
        referenceNumber: { bsonType: 'string' },
        note: { bsonType: 'string' },
        source: { enum: ['voice', 'manual'] },
        idempotencyKey: { bsonType: ['string', 'null'] },
        createdBy: { bsonType: ['string', 'null'] },
        createdAt: { bsonType: 'string' },
      },
    },
  },
  salesReturns: {
    $jsonSchema: {
      bsonType: 'object',
      required: ['id', 'businessId', 'saleId', 'returnedQuantity', 'returnAmount', 'refundMode', 'returnDate', 'createdAt'],
      properties: {
        id: { bsonType: 'string' },
        businessId: { bsonType: 'string' },
        saleId: { bsonType: 'string' },
        saleItemId: { bsonType: ['string', 'null'] },
        productId: { bsonType: ['string', 'null'] },
        customerId: { bsonType: ['string', 'null'] },
        returnedQuantity: { bsonType: 'number', minimum: 0, exclusiveMinimum: true },
        returnAmount: nonNegNumber(),
        refundMode: { enum: ['Cash', 'UPI', 'CreditAdjustment'] },
        reason: { bsonType: 'string' },
        returnDate: { bsonType: 'string' },
        idempotencyKey: { bsonType: ['string', 'null'] },
        createdBy: { bsonType: ['string', 'null'] },
        createdAt: { bsonType: 'string' },
      },
    },
  },
  stockMovements: {
    $jsonSchema: {
      bsonType: 'object',
      required: ['id', 'businessId', 'productId', 'movementType', 'quantityDelta', 'balanceAfter', 'createdAt'],
      properties: {
        id: { bsonType: 'string' },
        businessId: { bsonType: 'string' },
        productId: { bsonType: 'string' },
        movementType: { enum: ['opening', 'purchase', 'sale', 'sales_return', 'adjustment'] },
        quantityDelta: { bsonType: 'number' },
        balanceAfter: nonNegNumber(),
        referenceType: { bsonType: ['string', 'null'] },
        referenceId: { bsonType: ['string', 'null'] },
        note: { bsonType: 'string' },
        createdBy: { bsonType: ['string', 'null'] },
        createdAt: { bsonType: 'string' },
      },
    },
  },
  notifications: {
    $jsonSchema: {
      bsonType: 'object',
      required: ['id', 'businessId', 'title', 'category', 'dueDate', 'isCompleted', 'source', 'createdAt'],
      properties: {
        id: { bsonType: 'string' },
        businessId: { bsonType: 'string' },
        title: { bsonType: 'string' },
        category: { enum: ['Payment', 'Supplier', 'Stock', 'General'] },
        dueDate: { bsonType: 'string' },
        dueTime: { bsonType: ['string', 'null'] },
        customerId: { bsonType: ['string', 'null'] },
        isCompleted: { bsonType: 'bool' },
        source: { enum: ['voice', 'manual'] },
        lastNotifiedAt: { bsonType: ['string', 'null'] },
        createdAt: { bsonType: 'string' },
        updatedAt: { bsonType: 'string' },
      },
    },
  },
  businessCards: {
    $jsonSchema: {
      bsonType: 'object',
      required: ['id', 'businessId', 'templateId', 'primaryColor', 'accentColor', 'isPublished', 'publicSlug'],
      properties: {
        id: { bsonType: 'string' },
        businessId: { bsonType: 'string' },
        templateId: { bsonType: 'string' },
        primaryColor: { bsonType: 'string' },
        accentColor: { bsonType: 'string' },
        tagline: { bsonType: 'string' },
        description: { bsonType: 'string' },
        openingHours: { bsonType: 'string' },
        address: { bsonType: 'string' },
        contactNumber: { bsonType: 'string' },
        whatsappNumber: { bsonType: 'string' },
        shopkeeperName: { bsonType: 'string' },
        logoUrl: { bsonType: 'string' },
        coverImageUrl: { bsonType: 'string' },
        websiteUrl: { bsonType: 'string' },
        instagramUrl: { bsonType: 'string' },
        facebookUrl: { bsonType: 'string' },
        categories: { bsonType: 'array', items: { bsonType: 'string' } },
        isPublished: { bsonType: 'bool' },
        isTemporarilyUnavailable: { bsonType: 'bool' },
        deliveryFee: nonNegNumber(),
        publicSlug: { bsonType: 'string' },
        allowPickup: { bsonType: 'bool' },
        allowDelivery: { bsonType: 'bool' },
        createdAt: { bsonType: 'string' },
        updatedAt: { bsonType: 'string' },
      },
    },
  },
  feedbackRequests: {
    $jsonSchema: {
      bsonType: 'object',
      required: ['id', 'businessId', 'userId', 'title', 'description', 'status', 'createdAt'],
      properties: {
        id: { bsonType: 'string' },
        businessId: { bsonType: 'string' },
        userId: { bsonType: 'string' },
        referenceCode: { bsonType: ['string', 'null'] },
        category: { bsonType: 'string' },
        priority: { enum: ['low', 'medium', 'high'] },
        title: { bsonType: 'string' },
        description: { bsonType: 'string' },
        status: { enum: ['Submitted', 'Under Review', 'In Progress', 'Resolved'] },
        adminResponse: { bsonType: ['string', 'null'] },
        internalNote: { bsonType: ['string', 'null'] },
        businessName: { bsonType: ['string', 'null'] },
        userEmail: { bsonType: ['string', 'null'] },
        createdAt: { bsonType: 'string' },
        updatedAt: { bsonType: 'string' },
      },
    },
  },
  issueReports: {
    $jsonSchema: {
      bsonType: 'object',
      required: ['id', 'businessId', 'userId', 'title', 'severity', 'description', 'status', 'createdAt'],
      properties: {
        id: { bsonType: 'string' },
        businessId: { bsonType: 'string' },
        userId: { bsonType: 'string' },
        referenceCode: { bsonType: ['string', 'null'] },
        title: { bsonType: 'string' },
        severity: { enum: ['low', 'medium', 'high'] },
        description: { bsonType: 'string' },
        contextDetails: { bsonType: 'object' },
        status: { enum: ['Submitted', 'Under Review', 'In Progress', 'Resolved'] },
        adminResponse: { bsonType: ['string', 'null'] },
        internalNote: { bsonType: ['string', 'null'] },
        businessName: { bsonType: ['string', 'null'] },
        userEmail: { bsonType: ['string', 'null'] },
        createdAt: { bsonType: 'string' },
        updatedAt: { bsonType: 'string' },
      },
    },
  },
  auditLogs: {
    $jsonSchema: {
      bsonType: 'object',
      required: ['id', 'businessId', 'entityType', 'action', 'createdAt'],
      properties: {
        id: { bsonType: 'string' },
        businessId: { bsonType: 'string' },
        actorSupabaseUserId: { bsonType: ['string', 'null'] },
        entityType: { bsonType: 'string' },
        entityId: { bsonType: ['string', 'null'] },
        action: { bsonType: 'string' },
        createdAt: { bsonType: 'string' },
      },
    },
  },
  aiConversations: {
    $jsonSchema: {
      bsonType: 'object',
      required: ['id', 'businessId', 'supabaseUserId', 'title', 'createdAt', 'updatedAt'],
      properties: {
        id: { bsonType: 'string' },
        businessId: { bsonType: 'string' },
        supabaseUserId: { bsonType: 'string' },
        title: { bsonType: 'string' },
        createdAt: { bsonType: 'string' },
        updatedAt: { bsonType: 'string' },
      },
    },
  },
  aiMessages: {
    $jsonSchema: {
      bsonType: 'object',
      required: ['id', 'conversationId', 'businessId', 'role', 'content', 'languageMode', 'createdAt'],
      properties: {
        id: { bsonType: 'string' },
        conversationId: { bsonType: 'string' },
        businessId: { bsonType: 'string' },
        role: { enum: ['user', 'assistant'] },
        content: { bsonType: 'string' },
        detectedLanguage: { bsonType: ['string', 'null'] },
        languageMode: { enum: ['auto', 'manual'] },
        createdAt: { bsonType: 'string' },
      },
    },
  },
  orders: {
    $jsonSchema: {
      bsonType: 'object',
      required: [
        'id',
        'businessId',
        'orderCode',
        'customerName',
        'customerPhone',
        'fulfillmentType',
        'paymentMethod',
        'status',
        'totalAmount',
        'createdAt',
        'updatedAt',
      ],
      properties: {
        id: { bsonType: 'string' },
        businessId: { bsonType: 'string' },
        orderCode: { bsonType: 'string' },
        customerName: { bsonType: 'string' },
        customerPhone: { bsonType: 'string' },
        customerEmail: { bsonType: 'string' },
        customerAddress: { bsonType: 'string' },
        landmark: { bsonType: 'string' },
        fulfillmentType: { enum: ['pickup', 'delivery'] },
        paymentMethod: { enum: ['cash_on_pickup', 'pay_at_store', 'cash_on_delivery'] },
        paymentStatus: { enum: ['unpaid', 'pending', 'paid', 'refunded'] },
        notes: { bsonType: 'string' },
        status: { enum: ['pending', 'accepted', 'preparing', 'ready', 'out_for_delivery', 'delivered', 'completed', 'rejected', 'cancelled'] },
        subtotalAmount: nonNegNumber(),
        deliveryFee: nonNegNumber(),
        totalAmount: nonNegNumber(),
        saleId: { bsonType: ['string', 'null'] },
        idempotencyKey: { bsonType: ['string', 'null'] },
        trackingToken: { bsonType: 'string' },
        deliveredAt: { bsonType: ['string', 'null'] },
        deliveredBy: { bsonType: ['string', 'null'] },
        deliveredByName: { bsonType: ['string', 'null'] },
        statusHistory: { bsonType: 'array' },
        createdAt: { bsonType: 'string' },
        updatedAt: { bsonType: 'string' },
      },
    },
  },
  orderItems: {
    $jsonSchema: {
      bsonType: 'object',
      required: ['id', 'orderId', 'businessId', 'productName', 'quantity', 'unit', 'unitPrice', 'lineTotal', 'createdAt'],
      properties: {
        id: { bsonType: 'string' },
        orderId: { bsonType: 'string' },
        businessId: { bsonType: 'string' },
        productId: { bsonType: ['string', 'null'] },
        productName: { bsonType: 'string' },
        imageUrl: { bsonType: 'string' },
        quantity: { bsonType: 'number', minimum: 0, exclusiveMinimum: true },
        unit: { bsonType: 'string' },
        unitPrice: nonNegNumber(),
        lineTotal: nonNegNumber(),
        createdAt: { bsonType: 'string' },
      },
    },
  },
  pushSubscriptions: {
    $jsonSchema: {
      bsonType: 'object',
      required: ['id', 'businessId', 'endpoint', 'p256dh', 'auth', 'createdAt', 'updatedAt'],
      properties: {
        id: { bsonType: 'string' },
        businessId: { bsonType: 'string' },
        supabaseUserId: { bsonType: ['string', 'null'] },
        endpoint: { bsonType: 'string' },
        p256dh: { bsonType: 'string' },
        auth: { bsonType: 'string' },
        userAgent: { bsonType: 'string' },
        deviceLabel: { bsonType: 'string' },
        lastUsedAt: { bsonType: ['string', 'null'] },
        isActive: { bsonType: 'bool' },
        createdAt: { bsonType: 'string' },
        updatedAt: { bsonType: 'string' },
      },
    },
  },
};

export const NOTIFICATION_MONGO_COLLECTIONS = {
  appNotifications: 'appNotifications',
  notificationPreferences: 'notificationPreferences',
} as const;

export const NOTIFICATION_MONGO_VALIDATORS: Record<
  (typeof NOTIFICATION_MONGO_COLLECTIONS)[keyof typeof NOTIFICATION_MONGO_COLLECTIONS],
  Document
> = {
  appNotifications: {
    $jsonSchema: {
      bsonType: 'object',
      required: ['id', 'userId', 'businessId', 'eventType', 'eventKey', 'category', 'title', 'targetModule', 'priority', 'isRead', 'createdAt'],
      properties: {
        id: { bsonType: 'string' },
        userId: { bsonType: 'string' },
        businessId: { bsonType: 'string' },
        eventType: { bsonType: 'string' },
        eventKey: { bsonType: 'string' },
        category: { bsonType: 'string' },
        title: { bsonType: 'string' },
        description: { bsonType: 'string' },
        relatedRecordId: { bsonType: ['string', 'null'] },
        relatedRecordType: { bsonType: ['string', 'null'] },
        targetModule: { bsonType: 'string' },
        priority: { enum: ['high', 'normal', 'low'] },
        isRead: { bsonType: 'bool' },
        readAt: { bsonType: ['string', 'null'] },
        deliveryStatus: { enum: ['in_app', 'push_sent', 'push_failed'] },
        metadata: { bsonType: 'object' },
        createdAt: { bsonType: 'string' },
      },
    },
  },
  notificationPreferences: {
    $jsonSchema: {
      bsonType: 'object',
      required: ['id', 'userId', 'businessId', 'onboardingStatus', 'soundEnabled', 'volume', 'updatedAt'],
      properties: {
        id: { bsonType: 'string' },
        userId: { bsonType: 'string' },
        businessId: { bsonType: 'string' },
        onboardingStatus: { enum: ['pending', 'enabled', 'later'] },
        soundEnabled: { bsonType: 'bool' },
        volume: { bsonType: 'number', minimum: 0, maximum: 100 },
        soundCategories: { bsonType: 'object' },
        categoryToggles: { bsonType: 'object' },
        lowStockThresholdOverride: { bsonType: ['number', 'null'] },
        createdAt: { bsonType: 'string' },
        updatedAt: { bsonType: 'string' },
      },
    },
  },
};

export const NOTIFICATION_MONGO_INDEXES: Record<
  (typeof NOTIFICATION_MONGO_COLLECTIONS)[keyof typeof NOTIFICATION_MONGO_COLLECTIONS],
  MongoIndexSpec[]
> = {
  appNotifications: [
    { key: { id: 1 }, options: { unique: true, name: 'uq_app_notif_id' } },
    { key: { businessId: 1, userId: 1, eventKey: 1 }, options: { unique: true, name: 'uq_app_notif_event' } },
    { key: { businessId: 1, userId: 1, isRead: 1, createdAt: -1 }, options: { name: 'idx_app_notif_inbox' } },
  ],
  notificationPreferences: [
    { key: { id: 1 }, options: { unique: true, name: 'uq_notif_pref_id' } },
    { key: { businessId: 1, userId: 1 }, options: { unique: true, name: 'uq_notif_pref_biz_user' } },
  ],
};

export const MONGO_INDEX_DEFINITIONS: Record<MongoCollectionName, MongoIndexSpec[]> = {
  userProfiles: [
    { key: { id: 1 }, options: { unique: true, name: 'uq_profile_id' } },
    { key: { supabaseUserId: 1 }, options: { unique: true, name: 'uq_profile_supabase_user' } },
  ],
  businesses: [
    { key: { id: 1 }, options: { unique: true, name: 'uq_business_id' } },
    {
      key: { slug: 1 },
      options: {
        unique: true,
        name: 'uq_business_slug',
        partialFilterExpression: { slug: { $type: 'string', $gt: '' } },
      },
    },
    { key: { ownerSupabaseUserId: 1 }, options: { name: 'idx_business_owner' } },
  ],
  businessMemberships: [
    { key: { id: 1 }, options: { unique: true, name: 'uq_membership_id' } },
    { key: { businessId: 1, supabaseUserId: 1 }, options: { unique: true, name: 'uq_membership_biz_user' } },
    { key: { supabaseUserId: 1 }, options: { name: 'idx_membership_user' } },
  ],
  customers: [
    { key: { id: 1 }, options: { unique: true, name: 'uq_customer_id' } },
    { key: { businessId: 1, updatedAt: -1 }, options: { name: 'idx_customers_biz_updated' } },
  ],
  products: [
    { key: { id: 1 }, options: { unique: true, name: 'uq_product_id' } },
    { key: { businessId: 1, updatedAt: -1 }, options: { name: 'idx_products_biz_updated' } },
    {
      key: { businessId: 1, barcode: 1 },
      options: {
        name: 'idx_products_biz_barcode',
        partialFilterExpression: { barcode: { $type: 'string', $gt: '' } },
      },
    },
    { key: { businessId: 1, isActive: 1, showInStorefront: 1 }, options: { name: 'idx_products_storefront' } },
  ],
  sales: [
    { key: { id: 1 }, options: { unique: true, name: 'uq_sale_id' } },
    { key: { businessId: 1, invoiceNumber: 1 }, options: { unique: true, name: 'uq_sales_biz_invoice' } },
    {
      key: { businessId: 1, idempotencyKey: 1 },
      options: {
        unique: true,
        name: 'uq_sales_biz_idem',
        partialFilterExpression: { idempotencyKey: { $type: 'string', $gt: '' } },
      },
    },
    { key: { businessId: 1, saleDate: -1, createdAt: -1 }, options: { name: 'idx_sales_biz_date' } },
  ],
  saleItems: [
    { key: { id: 1 }, options: { unique: true, name: 'uq_sale_item_id' } },
    { key: { businessId: 1, saleId: 1 }, options: { name: 'idx_sale_items_biz_sale' } },
    { key: { businessId: 1, createdAt: -1 }, options: { name: 'idx_sale_items_biz_created' } },
  ],
  expenses: [
    { key: { id: 1 }, options: { unique: true, name: 'uq_expense_id' } },
    {
      key: { businessId: 1, idempotencyKey: 1 },
      options: {
        unique: true,
        name: 'uq_expenses_biz_idem',
        partialFilterExpression: { idempotencyKey: { $type: 'string', $gt: '' } },
      },
    },
    { key: { businessId: 1, expenseDate: -1, createdAt: -1 }, options: { name: 'idx_expenses_biz_date' } },
  ],
  creditAccounts: [
    { key: { id: 1 }, options: { unique: true, name: 'uq_credit_tx_id' } },
    {
      key: { businessId: 1, idempotencyKey: 1 },
      options: {
        unique: true,
        name: 'uq_credit_biz_idem',
        partialFilterExpression: { idempotencyKey: { $type: 'string', $gt: '' } },
      },
    },
    { key: { businessId: 1, customerId: 1, createdAt: -1 }, options: { name: 'idx_credit_biz_cust' } },
  ],
  payments: [
    { key: { id: 1 }, options: { unique: true, name: 'uq_payment_id' } },
    {
      key: { businessId: 1, idempotencyKey: 1 },
      options: {
        unique: true,
        name: 'uq_payments_biz_idem',
        partialFilterExpression: { idempotencyKey: { $type: 'string', $gt: '' } },
      },
    },
    { key: { businessId: 1, customerId: 1, createdAt: -1 }, options: { name: 'idx_payments_biz_cust' } },
    { key: { businessId: 1, saleId: 1 }, options: { name: 'idx_payments_biz_sale' } },
  ],
  salesReturns: [
    { key: { id: 1 }, options: { unique: true, name: 'uq_return_id' } },
    {
      key: { businessId: 1, idempotencyKey: 1 },
      options: {
        unique: true,
        name: 'uq_returns_biz_idem',
        partialFilterExpression: { idempotencyKey: { $type: 'string', $gt: '' } },
      },
    },
    { key: { businessId: 1, saleId: 1, createdAt: -1 }, options: { name: 'idx_returns_biz_sale' } },
  ],
  stockMovements: [
    { key: { id: 1 }, options: { unique: true, name: 'uq_stock_movement_id' } },
    { key: { businessId: 1, productId: 1, createdAt: -1 }, options: { name: 'idx_stock_movements_prod' } },
    { key: { businessId: 1, createdAt: -1 }, options: { name: 'idx_stock_movements_biz' } },
  ],
  notifications: [
    { key: { id: 1 }, options: { unique: true, name: 'uq_notification_id' } },
    { key: { businessId: 1, dueDate: 1 }, options: { name: 'idx_notifications_biz_due' } },
  ],
  businessCards: [
    { key: { id: 1 }, options: { unique: true, name: 'uq_business_card_id' } },
    { key: { businessId: 1 }, options: { unique: true, name: 'uq_business_card_biz' } },
    {
      key: { publicSlug: 1 },
      options: {
        unique: true,
        name: 'uq_business_card_slug',
        partialFilterExpression: { publicSlug: { $type: 'string', $gt: '' } },
      },
    },
    { key: { publicSlug: 1, isPublished: 1 }, options: { name: 'idx_business_card_public' } },
  ],
  feedbackRequests: [
    { key: { id: 1 }, options: { unique: true, name: 'uq_feedback_id' } },
    { key: { userId: 1, createdAt: -1 }, options: { name: 'idx_feedback_user' } },
    { key: { businessId: 1, createdAt: -1 }, options: { name: 'idx_feedback_biz' } },
  ],
  issueReports: [
    { key: { id: 1 }, options: { unique: true, name: 'uq_issue_id' } },
    { key: { userId: 1, createdAt: -1 }, options: { name: 'idx_issues_user' } },
    { key: { businessId: 1, createdAt: -1 }, options: { name: 'idx_issues_biz' } },
  ],
  auditLogs: [
    { key: { id: 1 }, options: { unique: true, name: 'uq_audit_id' } },
    { key: { businessId: 1, createdAt: -1 }, options: { name: 'idx_audit_biz_created' } },
  ],
  aiConversations: [
    { key: { id: 1 }, options: { unique: true, name: 'uq_ai_conv_id' } },
    { key: { businessId: 1, supabaseUserId: 1, updatedAt: -1 }, options: { name: 'idx_ai_conv_biz_user' } },
  ],
  aiMessages: [
    { key: { id: 1 }, options: { unique: true, name: 'uq_ai_msg_id' } },
    { key: { businessId: 1, conversationId: 1, createdAt: 1 }, options: { name: 'idx_ai_msg_conv' } },
  ],
  orders: [
    { key: { id: 1 }, options: { unique: true, name: 'uq_order_id' } },
    { key: { orderCode: 1 }, options: { unique: true, name: 'uq_order_code' } },
    {
      key: { businessId: 1, idempotencyKey: 1 },
      options: {
        unique: true,
        name: 'uq_orders_biz_idem',
        partialFilterExpression: { idempotencyKey: { $type: 'string', $gt: '' } },
      },
    },
    { key: { businessId: 1, createdAt: -1 }, options: { name: 'idx_orders_biz_created' } },
    { key: { businessId: 1, status: 1, createdAt: -1 }, options: { name: 'idx_orders_biz_status_created' } },
    { key: { trackingToken: 1 }, options: { name: 'idx_orders_tracking_token' } },
  ],
  orderItems: [
    { key: { id: 1 }, options: { unique: true, name: 'uq_order_item_id' } },
    { key: { businessId: 1, orderId: 1 }, options: { name: 'idx_order_items_biz_order' } },
    { key: { orderId: 1, createdAt: 1 }, options: { name: 'idx_order_items_order' } },
  ],
  pushSubscriptions: [
    { key: { id: 1 }, options: { unique: true, name: 'uq_push_id' } },
    { key: { endpoint: 1 }, options: { unique: true, name: 'uq_push_endpoint' } },
    { key: { businessId: 1 }, options: { name: 'idx_push_biz' } },
  ],
};

let cachedClient: MongoClient | null = null;
let connectPromise: Promise<MongoClient> | null = null;
let cachedBootstrappedDbKey: string | null = null;

export async function getMongoClient(): Promise<MongoClient> {
  const { uri } = getMongoConfig();
  if (cachedClient) {
    return cachedClient;
  }
  if (!connectPromise) {
    const client = new MongoClient(uri, {
      maxPoolSize: 20,
      minPoolSize: 2,
      serverSelectionTimeoutMS: 5000,
      connectTimeoutMS: 5000,
      retryWrites: true,
      w: 'majority',
    });
    connectPromise = client
      .connect()
      .then((connected) => {
        cachedClient = connected;
        return connected;
      })
      .catch((err) => {
        connectPromise = null;
        cachedClient = null;
        const msg = err instanceof Error ? err.message : String(err);
        throw new MongoUnavailableError(`Failed to connect to MongoDB: ${msg}`);
      });
  }
  return connectPromise;
}

export async function ensureMongoCollectionsAndIndexes(db: Db): Promise<{
  collectionsEnsured: number;
  indexesEnsured: number;
}> {
  const existing = await db.listCollections({}, { nameOnly: true }).toArray();
  const existingNames = new Set(existing.map((c) => c.name));

  let collectionsEnsured = 0;
  let indexesEnsured = 0;

  for (const collectionName of ALL_MONGO_COLLECTION_NAMES) {
    const validator = MONGO_COLLECTION_VALIDATORS[collectionName];
    if (!existingNames.has(collectionName)) {
      await db.createCollection(collectionName, {
        validator,
        validationLevel: 'moderate',
        validationAction: 'error',
      });
      collectionsEnsured += 1;
    } else {
      await db
        .command({
          collMod: collectionName,
          validator,
          validationLevel: 'moderate',
          validationAction: 'error',
        })
        .catch(() => {
          // Non-fatal if server role restricts collMod; existing collection still indexed below.
        });
    }

    const col: Collection<Document> = db.collection(collectionName);
    const indexes = MONGO_INDEX_DEFINITIONS[collectionName] || [];
    for (const idx of indexes) {
      await col.createIndex(idx.key, idx.options);
      indexesEnsured += 1;
    }
  }

  return { collectionsEnsured, indexesEnsured };
}

export async function ensureNotificationCollectionsAndIndexes(db: Db): Promise<void> {
  const existing = await db.listCollections({}, { nameOnly: true }).toArray();
  const existingNames = new Set(existing.map((c) => c.name));
  for (const collectionName of Object.values(NOTIFICATION_MONGO_COLLECTIONS)) {
    const validator = NOTIFICATION_MONGO_VALIDATORS[collectionName];
    if (!existingNames.has(collectionName)) {
      await db.createCollection(collectionName, {
        validator,
        validationLevel: 'moderate',
        validationAction: 'error',
      });
    }
    const col: Collection<Document> = db.collection(collectionName);
    for (const idx of NOTIFICATION_MONGO_INDEXES[collectionName] || []) {
      await col.createIndex(idx.key, idx.options);
    }
  }
}

export async function getMongoDb(options: { skipBootstrap?: boolean } = {}): Promise<Db> {
  const { dbName } = getMongoConfig();
  const client = await getMongoClient();
  const db = client.db(dbName);

  if (!options.skipBootstrap && cachedBootstrappedDbKey !== dbName) {
    await ensureMongoCollectionsAndIndexes(db);
    await ensureNotificationCollectionsAndIndexes(db);
    cachedBootstrappedDbKey = dbName;
  }

  return db;
}

export async function withMongoTransaction<T>(
  fn: (ctx: { client: MongoClient; db: Db; session: ClientSession }) => Promise<T>,
  txOptions: TransactionOptions = {
    readConcern: { level: 'majority' },
    writeConcern: { w: 'majority' },
  }
): Promise<T> {
  const { dbName } = getMongoConfig();
  const client = await getMongoClient();
  const db = client.db(dbName);
  if (cachedBootstrappedDbKey !== dbName) {
    await ensureMongoCollectionsAndIndexes(db);
    await ensureNotificationCollectionsAndIndexes(db);
    cachedBootstrappedDbKey = dbName;
  }

  const session = client.startSession();
  try {
    let result!: T;
    await session.withTransaction(async () => {
      result = await fn({ client, db, session });
    }, txOptions);
    return result;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/Transaction numbers are only allowed on a replica set member or mongos/i.test(msg)) {
      throw new MongoUnavailableError(
        'MongoDB multi-document ACID transactions require a MongoDB Atlas cluster or local replica set topology.'
      );
    }
    throw err;
  } finally {
    await session.endSession();
  }
}

export async function closeMongoConnection(): Promise<void> {
  if (cachedClient) {
    const toClose = cachedClient;
    cachedClient = null;
    connectPromise = null;
    cachedBootstrappedDbKey = null;
    await toClose.close().catch(() => {});
  }
}

export interface MongoHealthStatus {
  configured: boolean;
  connected: boolean;
  dbName: string;
  latencyMs?: number;
  collectionsCount?: number;
  error?: string;
}

export async function checkMongoHealth(): Promise<MongoHealthStatus> {
  let dbName = 'vyapaarvoice';
  try {
    const cfg = getMongoConfig();
    dbName = cfg.dbName;
  } catch (err) {
    return {
      configured: false,
      connected: false,
      dbName,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  const startedAt = Date.now();
  try {
    const db = await getMongoDb({ skipBootstrap: true });
    await db.command({ ping: 1 });
    const cols = await db.listCollections({}, { nameOnly: true }).toArray();
    return {
      configured: true,
      connected: true,
      dbName,
      latencyMs: Date.now() - startedAt,
      collectionsCount: cols.length,
    };
  } catch (err) {
    return {
      configured: true,
      connected: false,
      dbName,
      latencyMs: Date.now() - startedAt,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

let shutdownHooksAttached = false;
export function registerMongoShutdownHooks() {
  if (shutdownHooksAttached) return;
  shutdownHooksAttached = true;
  const cleanup = () => {
    void closeMongoConnection();
  };
  process.once('SIGINT', cleanup);
  process.once('SIGTERM', cleanup);
}
