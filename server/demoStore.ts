import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  AccountingIssue,
  AiConversationRecord,
  AiMessageRecord,
  AppModuleId,
  AppNotificationRecord,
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
  PaymentMode,
  PaymentRecord,
  ProductRecord,
  PublicStorefrontPayload,
  PublicStorefrontUnavailablePayload,
  SaleItemRecord,
  SaleRecord,
  SalesReturnRecord,
  StockMovementRecord,
  StorefrontOrderItemRecord,
  StorefrontOrderRecord,
  StorefrontOrderStatus,
  StorefrontOrderStatusHistoryEntry,
  SupportTicketItem,
  AuditLogRecord,
} from '../shared/types.ts';
import {
  buildDefaultNotificationPreferences,
  normalizeNotificationPreferences,
} from '../shared/notifications.ts';
import {
  canTransitionOrderStatus,
  isTerminalOrderStatus,
} from '../shared/orders.ts';
import {
  normalizeStorefrontCardConfig,
  type StorefrontPayloadWithPreview,
} from '../shared/storefront.ts';
import {
  calculateLineTotal,
  calculateOutstandingCredit,
  computeBusinessHealthScore,
  computeCashFlowForecast,
  computeProfitAndLossFromRecords,
  computeStockPredictions,
  detectAccountingIssues,
  roundCurrency,
  roundQty,
} from '../shared/finance.ts';
import { resolveProductPrimaryImage } from '../shared/productImageCatalog.ts';

function daysAgoDate(daysAgo: number): string {
  const d = new Date();
  d.setDate(d.getDate() - daysAgo);
  return d.toISOString().slice(0, 10);
}

function daysAgoIso(daysAgo: number, hour = 11): string {
  const d = new Date();
  d.setDate(d.getDate() - daysAgo);
  d.setHours(hour, 15, 0, 0);
  return d.toISOString();
}

function makeId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

export const DEMO_BIZ_ID = 'demo-business-001';
export const DEMO_USER_ID = 'demo-user-001';

interface DemoRawState {
  business: BusinessProfile;
  customers: CustomerRecord[];
  products: ProductRecord[];
  sales: SaleRecord[];
  expenses: ExpenseRecord[];
  creditTransactions: CreditTransactionRecord[];
  payments: PaymentRecord[];
  salesReturns: SalesReturnRecord[];
  stockMovements: StockMovementRecord[];
  reminders: BusinessReminderRecord[];
  businessCard: BusinessCardRecord;
  orders?: StorefrontOrderRecord[];
  conversations?: AiConversationRecord[];
  feedbackRequests: FeedbackRequestRecord[];
  issueReports: IssueReportRecord[];
  auditLogs: AuditLogRecord[];
  appNotifications?: AppNotificationRecord[];
  notificationPreferences?: NotificationPreferences;
}

const demoState: DemoRawState = {
  business: {
    id: DEMO_BIZ_ID,
    ownerId: DEMO_USER_ID,
    name: 'Sharma Kirana & General Store',
    ownerName: 'Rajesh Sharma',
    businessType: 'Kirana & General Store',
    location: 'Pune, Maharashtra',
    address: 'Shop 14, Laxmi Market Road, Kothrud, Pune 411038',
    phone: '9823000000',
    whatsappNumber: '9823000000',
    preferredLanguage: 'en',
    currency: 'INR',
    gstRegistered: true,
    gstin: '27AABCS1429B1Z5',
    logoUrl: '',
    slug: 'sharma-kirana-pune',
  },
  products: [
    {
      id: 'prod_rice',
      businessId: DEMO_BIZ_ID,
      name: 'Basmati Rice',
      aliases: ['chawal', 'tandul', 'rice', 'basmati', 'चावल', 'तांदूळ'],
      category: 'Grains & Staples',
      unit: 'kg',
      purchasePrice: 68,
      sellingPrice: 85,
      openingStock: 60,
      availableStock: 45,
      minStockLevel: 15,
      isActive: true,
      description: 'Aged long-grain fragrant basmati rice for daily meals & biryani.',
      imageUrl: '',
      additionalImages: [],
      originalPrice: 98,
      showInStorefront: true,
      availableForOrdering: true,
      updatedAt: daysAgoIso(0, 9),
    },
    {
      id: 'prod_dal',
      businessId: DEMO_BIZ_ID,
      name: 'Toor Dal',
      aliases: ['dal', 'toor dal', 'दाल', 'तूर डाळ'],
      category: 'Grains & Staples',
      unit: 'kg',
      purchasePrice: 118,
      sellingPrice: 145,
      openingStock: 35,
      availableStock: 24,
      minStockLevel: 10,
      isActive: true,
      updatedAt: daysAgoIso(1, 14),
    },
    {
      id: 'prod_oil',
      businessId: DEMO_BIZ_ID,
      name: 'Sunflower Cooking Oil',
      aliases: ['oil', 'tel', 'तेल'],
      category: 'Oils & Ghee',
      unit: 'ltr',
      purchasePrice: 122,
      sellingPrice: 148,
      openingStock: 20,
      availableStock: 7,
      minStockLevel: 12,
      isActive: true,
      updatedAt: daysAgoIso(0, 9),
    },
    {
      id: 'prod_sugar',
      businessId: DEMO_BIZ_ID,
      name: 'Refined Sugar',
      aliases: ['sugar', 'cheeni', 'sakhar', 'साखर', 'चीनी'],
      category: 'Grains & Staples',
      unit: 'kg',
      purchasePrice: 38,
      sellingPrice: 46,
      openingStock: 50,
      availableStock: 35,
      minStockLevel: 15,
      isActive: true,
      updatedAt: daysAgoIso(2, 16),
    },
    {
      id: 'prod_salt',
      businessId: DEMO_BIZ_ID,
      name: 'Tata Iodized Salt',
      aliases: ['salt', 'namak', 'meeth', 'नमक', 'मीठ'],
      category: 'Spices & Condiments',
      unit: 'pkt',
      purchasePrice: 21,
      sellingPrice: 28,
      openingStock: 25,
      availableStock: 6,
      minStockLevel: 10,
      isActive: true,
      updatedAt: daysAgoIso(0, 10),
    },
    {
      id: 'prod_atta',
      businessId: DEMO_BIZ_ID,
      name: 'Chakki Fresh Atta',
      aliases: ['atta', 'aata', 'wheat flour', 'आटा', 'पीठ'],
      category: 'Grains & Staples',
      unit: 'kg',
      purchasePrice: 34,
      sellingPrice: 44,
      openingStock: 50,
      availableStock: 38,
      minStockLevel: 15,
      isActive: true,
      updatedAt: daysAgoIso(1, 12),
    },
    {
      id: 'prod_tea',
      businessId: DEMO_BIZ_ID,
      name: 'Assam CTC Tea Powder',
      aliases: ['tea', 'chai', 'chaha', 'चाय', 'चहा'],
      category: 'Beverages',
      unit: 'pkt',
      purchasePrice: 105,
      sellingPrice: 135,
      originalPrice: 150,
      openingStock: 25,
      availableStock: 19,
      minStockLevel: 8,
      isActive: true,
      additionalImages: [],
      showInStorefront: true,
      availableForOrdering: true,
      updatedAt: daysAgoIso(2, 11),
    },
  ],
  customers: [
    {
      id: 'cust_ramesh',
      businessId: DEMO_BIZ_ID,
      name: 'Ramesh Patil',
      phone: '9823014512',
      address: 'Lane 3, Kothrud, Pune',
      notes: 'Monthly household ration customer',
      totalCredit: 2450,
      totalPaid: 1100,
      totalAdjustments: 0,
      outstandingBalance: 1350,
      createdAt: daysAgoIso(10, 10),
      updatedAt: daysAgoIso(1, 18),
    },
    {
      id: 'cust_sunita',
      businessId: DEMO_BIZ_ID,
      name: 'Sunita Deshmukh',
      phone: '9890452180',
      address: 'Karve Nagar, Pune',
      notes: 'Prefers WhatsApp payment reminders',
      totalCredit: 1850,
      totalPaid: 1000,
      totalAdjustments: 0,
      outstandingBalance: 850,
      createdAt: daysAgoIso(8, 12),
      updatedAt: daysAgoIso(2, 15),
    },
    {
      id: 'cust_vikram',
      businessId: DEMO_BIZ_ID,
      name: 'Vikram Joshi',
      phone: '9765223409',
      address: 'Paud Road, Pune',
      notes: '',
      totalCredit: 920,
      totalPaid: 0,
      totalAdjustments: 0,
      outstandingBalance: 920,
      createdAt: daysAgoIso(3, 9),
      updatedAt: daysAgoIso(0, 9),
    },
  ],
  sales: [
    {
      id: 'sale_1',
      businessId: DEMO_BIZ_ID,
      customerId: null,
      customerName: 'Walk-in Customer',
      invoiceNumber: 'VV-2026-001',
      saleDate: daysAgoDate(0),
      grossAmount: 850,
      discountAmount: 0,
      taxAmount: 0,
      netAmount: 850,
      paidAmount: 850,
      paymentMode: 'UPI',
      status: 'completed',
      source: 'voice',
      voiceTranscript: '10 kilo basmati chawal 850 rupaye UPI pe becha',
      notes: 'Morning retail billing',
      createdAt: daysAgoIso(0, 9),
      items: [
        {
          id: 'si_1',
          saleId: 'sale_1',
          productId: 'prod_rice',
          productName: 'Basmati Rice',
          quantity: 10,
          returnedQuantity: 0,
          unit: 'kg',
          unitPrice: 85,
          costPriceSnapshot: 68,
          discountAmount: 0,
          lineTotal: 850,
        },
      ],
    },
    {
      id: 'sale_2',
      businessId: DEMO_BIZ_ID,
      customerId: 'cust_vikram',
      customerName: 'Vikram Joshi',
      invoiceNumber: 'VV-2026-002',
      saleDate: daysAgoDate(0),
      grossAmount: 920,
      discountAmount: 0,
      taxAmount: 0,
      netAmount: 920,
      paidAmount: 0,
      paymentMode: 'Udhaar',
      status: 'completed',
      source: 'voice',
      voiceTranscript: 'Vikram Joshi ko 4 litre tel aur 7 kilo atta 920 udhaar likho',
      notes: 'Credit billing',
      createdAt: daysAgoIso(0, 10),
      items: [
        {
          id: 'si_2a',
          saleId: 'sale_2',
          productId: 'prod_oil',
          productName: 'Sunflower Cooking Oil',
          quantity: 4,
          returnedQuantity: 0,
          unit: 'ltr',
          unitPrice: 148,
          costPriceSnapshot: 122,
          discountAmount: 0,
          lineTotal: 592,
        },
        {
          id: 'si_2b',
          saleId: 'sale_2',
          productId: 'prod_atta',
          productName: 'Chakki Fresh Atta',
          quantity: 7.45,
          returnedQuantity: 0,
          unit: 'kg',
          unitPrice: 44,
          costPriceSnapshot: 34,
          discountAmount: 0,
          lineTotal: 328,
        },
      ],
    },
    {
      id: 'sale_3',
      businessId: DEMO_BIZ_ID,
      customerId: 'cust_ramesh',
      customerName: 'Ramesh Patil',
      invoiceNumber: 'VV-2026-003',
      saleDate: daysAgoDate(1),
      grossAmount: 800,
      discountAmount: 0,
      taxAmount: 0,
      netAmount: 800,
      paidAmount: 0,
      paymentMode: 'Udhaar',
      status: 'completed',
      source: 'manual',
      notes: 'Ration pack',
      createdAt: daysAgoIso(1, 18),
      items: [
        {
          id: 'si_3',
          saleId: 'sale_3',
          productId: 'prod_dal',
          productName: 'Toor Dal',
          quantity: 5,
          returnedQuantity: 0,
          unit: 'kg',
          unitPrice: 145,
          costPriceSnapshot: 118,
          discountAmount: 0,
          lineTotal: 725,
        },
        {
          id: 'si_3b',
          saleId: 'sale_3',
          productId: 'prod_salt',
          productName: 'Tata Iodized Salt',
          quantity: 3,
          returnedQuantity: 0,
          unit: 'pkt',
          unitPrice: 25,
          costPriceSnapshot: 21,
          discountAmount: 0,
          lineTotal: 75,
        },
      ],
    },
    {
      id: 'sale_4',
      businessId: DEMO_BIZ_ID,
      customerId: null,
      customerName: 'Walk-in Customer',
      invoiceNumber: 'VV-2026-004',
      saleDate: daysAgoDate(2),
      grossAmount: 2150,
      discountAmount: 50,
      taxAmount: 0,
      netAmount: 2100,
      paidAmount: 2100,
      paymentMode: 'Cash',
      status: 'completed',
      source: 'manual',
      notes: 'Weekend counter bulk sales',
      createdAt: daysAgoIso(2, 19),
      items: [
        {
          id: 'si_4a',
          saleId: 'sale_4',
          productId: 'prod_rice',
          productName: 'Basmati Rice',
          quantity: 15,
          returnedQuantity: 0,
          unit: 'kg',
          unitPrice: 85,
          costPriceSnapshot: 68,
          discountAmount: 0,
          lineTotal: 1275,
        },
        {
          id: 'si_4b',
          saleId: 'sale_4',
          productId: 'prod_tea',
          productName: 'Assam CTC Tea Powder',
          quantity: 6,
          returnedQuantity: 0,
          unit: 'pkt',
          unitPrice: 145.83,
          costPriceSnapshot: 105,
          discountAmount: 0,
          lineTotal: 875,
        },
      ],
    },
  ],
  expenses: [
    {
      id: 'exp_1',
      businessId: DEMO_BIZ_ID,
      title: 'Shop Helper Daily Wage',
      category: 'Staff & Wages',
      expenseDate: daysAgoDate(0),
      amount: 450,
      paymentMode: 'Cash',
      notes: 'Morning helper shift',
      source: 'voice',
      status: 'active',
      createdAt: daysAgoIso(0, 11),
    },
    {
      id: 'exp_2',
      businessId: DEMO_BIZ_ID,
      title: 'MSEB Electricity Bill',
      category: 'Utilities',
      expenseDate: daysAgoDate(2),
      amount: 1120,
      paymentMode: 'UPI',
      notes: 'Monthly meter bill',
      source: 'voice',
      status: 'active',
      createdAt: daysAgoIso(2, 13),
    },
    {
      id: 'exp_3',
      businessId: DEMO_BIZ_ID,
      title: 'Auto Tempo Transport Freight',
      category: 'Transport & Delivery',
      expenseDate: daysAgoDate(3),
      amount: 380,
      paymentMode: 'Cash',
      notes: 'Wholesale market delivery',
      source: 'manual',
      status: 'active',
      createdAt: daysAgoIso(3, 10),
    },
  ],
  creditTransactions: [
    {
      id: 'ct_1',
      businessId: DEMO_BIZ_ID,
      customerId: 'cust_ramesh',
      customerName: 'Ramesh Patil',
      entryType: 'credit_given',
      amount: 1650,
      transactionDate: daysAgoDate(5),
      note: 'Monthly ration credit',
      source: 'manual',
      createdAt: daysAgoIso(5, 17),
    },
    {
      id: 'ct_2',
      businessId: DEMO_BIZ_ID,
      customerId: 'cust_ramesh',
      customerName: 'Ramesh Patil',
      saleId: 'sale_3',
      entryType: 'credit_given',
      amount: 800,
      transactionDate: daysAgoDate(1),
      note: 'Invoice VV-2026-003 (Udhaar)',
      source: 'manual',
      createdAt: daysAgoIso(1, 18),
    },
    {
      id: 'ct_3',
      businessId: DEMO_BIZ_ID,
      customerId: 'cust_sunita',
      customerName: 'Sunita Deshmukh',
      entryType: 'credit_given',
      amount: 1850,
      transactionDate: daysAgoDate(4),
      note: 'Festival grocery order',
      source: 'manual',
      createdAt: daysAgoIso(4, 16),
    },
    {
      id: 'ct_4',
      businessId: DEMO_BIZ_ID,
      customerId: 'cust_vikram',
      customerName: 'Vikram Joshi',
      saleId: 'sale_2',
      entryType: 'credit_given',
      amount: 920,
      transactionDate: daysAgoDate(0),
      note: 'Invoice VV-2026-002 (Udhaar)',
      source: 'voice',
      createdAt: daysAgoIso(0, 10),
    },
  ],
  payments: [
    {
      id: 'pay_1',
      businessId: DEMO_BIZ_ID,
      saleId: 'sale_1',
      invoiceNumber: 'VV-2026-001',
      paymentDirection: 'incoming',
      amount: 850,
      paymentMode: 'UPI',
      paymentDate: daysAgoDate(0),
      referenceNumber: 'UPI-40291827',
      note: 'Invoice VV-2026-001 UPI settlement',
      source: 'voice',
      createdAt: daysAgoIso(0, 9),
    },
    {
      id: 'pay_2',
      businessId: DEMO_BIZ_ID,
      customerId: 'cust_ramesh',
      customerName: 'Ramesh Patil',
      paymentDirection: 'incoming',
      amount: 1100,
      paymentMode: 'UPI',
      paymentDate: daysAgoDate(3),
      referenceNumber: 'UPI-39811201',
      note: 'Udhaar partial repayment',
      source: 'voice',
      createdAt: daysAgoIso(3, 12),
    },
    {
      id: 'pay_3',
      businessId: DEMO_BIZ_ID,
      saleId: 'sale_4',
      invoiceNumber: 'VV-2026-004',
      paymentDirection: 'incoming',
      amount: 2100,
      paymentMode: 'Cash',
      paymentDate: daysAgoDate(2),
      referenceNumber: '',
      note: 'Invoice VV-2026-004 Cash counter',
      source: 'manual',
      createdAt: daysAgoIso(2, 19),
    },
    {
      id: 'pay_4',
      businessId: DEMO_BIZ_ID,
      customerId: 'cust_sunita',
      customerName: 'Sunita Deshmukh',
      paymentDirection: 'incoming',
      amount: 1000,
      paymentMode: 'Cash',
      paymentDate: daysAgoDate(2),
      referenceNumber: '',
      note: 'Cash deposit against Udhaar',
      source: 'manual',
      createdAt: daysAgoIso(2, 15),
    },
  ],
  salesReturns: [],
  stockMovements: [
    {
      id: 'sm_1',
      businessId: DEMO_BIZ_ID,
      productId: 'prod_rice',
      productName: 'Basmati Rice',
      movementType: 'sale',
      quantityDelta: -10,
      balanceAfter: 45,
      referenceType: 'sale',
      referenceId: 'sale_1',
      note: 'Invoice VV-2026-001',
      createdAt: daysAgoIso(0, 9),
    },
    {
      id: 'sm_2',
      businessId: DEMO_BIZ_ID,
      productId: 'prod_oil',
      productName: 'Sunflower Cooking Oil',
      movementType: 'sale',
      quantityDelta: -4,
      balanceAfter: 7,
      referenceType: 'sale',
      referenceId: 'sale_2',
      note: 'Invoice VV-2026-002',
      createdAt: daysAgoIso(0, 10),
    },
    {
      id: 'sm_3',
      businessId: DEMO_BIZ_ID,
      productId: 'prod_salt',
      productName: 'Tata Iodized Salt',
      movementType: 'sale',
      quantityDelta: -3,
      balanceAfter: 6,
      referenceType: 'sale',
      referenceId: 'sale_3',
      note: 'Invoice VV-2026-003',
      createdAt: daysAgoIso(1, 18),
    },
  ],
  reminders: [
    {
      id: 'rem_1',
      businessId: DEMO_BIZ_ID,
      title: 'Follow up with Ramesh Patil for ₹1,350 pending Udhaar',
      category: 'Payment',
      dueDate: daysAgoDate(-1),
      dueTime: '11:00',
      customerId: 'cust_ramesh',
      isCompleted: false,
      source: 'manual',
      createdAt: daysAgoIso(1, 10),
    },
    {
      id: 'rem_2',
      businessId: DEMO_BIZ_ID,
      title: 'Reorder Sunflower Cooking Oil (15 ltr) from Market Yard',
      category: 'Stock',
      dueDate: daysAgoDate(0),
      dueTime: '16:00',
      isCompleted: false,
      source: 'voice',
      createdAt: daysAgoIso(0, 8),
    },
  ],
  businessCard: {
    id: 'card_demo',
    businessId: DEMO_BIZ_ID,
    templateId: 'golden-3d',
    primaryColor: '#EA580C',
    accentColor: '#F59E0B',
    tagline: 'Fresh Daily Groceries, Grains & Home Delivery in Kothrud',
    description: 'Serving neighbourhood families since 2014 with clean grains, cold-pressed oils, dairy, and quick UPI or monthly khata billing.',
    openingHours: '7:30 AM – 10:00 PM (Open All Days)',
    address: 'Shop 14, Laxmi Market Road, Kothrud, Pune 411038',
    contactNumber: '+91 98230 00000',
    whatsappNumber: '+91 98230 00000',
    shopkeeperName: 'Rajesh Sharma',
    logoUrl: '',
    websiteUrl: '',
    categories: ['Grains & Staples', 'Oils & Ghee', 'Dairy & Beverages', 'Home Delivery'],
    isPublished: true,
    isTemporarilyUnavailable: false,
    deliveryFee: 0,
    publicSlug: 'sharma-kirana-pune',
    allowPickup: true,
    allowDelivery: true,
  },
  orders: [],
  conversations: [],
  feedbackRequests: [],
  issueReports: [],
  auditLogs: [
    {
      id: 'aud_1',
      businessId: DEMO_BIZ_ID,
      entityType: 'sale',
      entityId: 'sale_1',
      action: 'sale.created',
      afterData: { invoiceNumber: 'VV-2026-001', netAmount: 850, paymentMode: 'UPI' },
      createdAt: daysAgoIso(0, 9),
    },
  ],
};

const demoUndoSnapshots = new Map<string, DemoRawState>();

function getPersistenceFilePath(): string | null {
  if (process.env.LOCAL_PERSISTENCE === 'false') return null;
  const configuredDir = process.env.DATA_DIR?.trim();
  const dir = configuredDir || (process.env.NODE_ENV === 'production' ? path.join(process.cwd(), 'data') : '');
  if (!dir) return null;
  return path.join(dir, 'vyapaarvoice-local-state.json');
}

function hydrateDemoStateFromDisk() {
  const filePath = getPersistenceFilePath();
  if (!filePath) return;
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    if (!fs.existsSync(filePath)) return;
    const rawText = fs.readFileSync(filePath, 'utf8');
    if (!rawText.trim()) return;
    const parsed = JSON.parse(rawText) as Partial<DemoRawState>;
    if (parsed.business) demoState.business = parsed.business;
    if (Array.isArray(parsed.customers)) demoState.customers = parsed.customers;
    if (Array.isArray(parsed.products)) demoState.products = parsed.products;
    if (Array.isArray(parsed.sales)) demoState.sales = parsed.sales;
    if (Array.isArray(parsed.expenses)) demoState.expenses = parsed.expenses;
    if (Array.isArray(parsed.creditTransactions)) demoState.creditTransactions = parsed.creditTransactions;
    if (Array.isArray(parsed.payments)) demoState.payments = parsed.payments;
    if (Array.isArray(parsed.salesReturns)) demoState.salesReturns = parsed.salesReturns;
    if (Array.isArray(parsed.stockMovements)) demoState.stockMovements = parsed.stockMovements;
    if (Array.isArray(parsed.reminders)) demoState.reminders = parsed.reminders;
    if (parsed.businessCard) demoState.businessCard = parsed.businessCard;
    if (Array.isArray(parsed.orders)) demoState.orders = parsed.orders;
    if (Array.isArray(parsed.conversations)) demoState.conversations = parsed.conversations;
    if (Array.isArray(parsed.feedbackRequests)) demoState.feedbackRequests = parsed.feedbackRequests;
    if (Array.isArray(parsed.issueReports)) demoState.issueReports = parsed.issueReports;
    if (Array.isArray(parsed.auditLogs)) demoState.auditLogs = parsed.auditLogs;
    if (Array.isArray(parsed.appNotifications)) demoState.appNotifications = parsed.appNotifications;
    if (parsed.notificationPreferences) {
      demoState.notificationPreferences = normalizeNotificationPreferences(
        parsed.notificationPreferences,
        DEMO_USER_ID,
        DEMO_BIZ_ID
      );
    }
  } catch (err) {
    console.warn('[VyapaarVoice] Failed to load persisted local workspace state:', err);
  }
}

export function persistDemoStateToDisk() {
  const filePath = getPersistenceFilePath();
  if (!filePath) return;
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmpPath = `${filePath}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(demoState, null, 2), 'utf8');
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    console.warn('[VyapaarVoice] Failed to persist local workspace state:', err);
  }
}

hydrateDemoStateFromDisk();

export function createDemoUndoSnapshot(): string {
  const token = makeId('undo');
  demoUndoSnapshots.set(token, JSON.parse(JSON.stringify(demoState)) as DemoRawState);
  if (demoUndoSnapshots.size > 15) {
    const oldest = demoUndoSnapshots.keys().next().value;
    if (oldest) demoUndoSnapshots.delete(oldest);
  }
  return token;
}

export function restoreDemoUndoSnapshot(token: string): boolean {
  const snap = demoUndoSnapshots.get(token);
  if (!snap) return false;
  demoState.business = snap.business;
  demoState.customers = snap.customers;
  demoState.products = snap.products;
  demoState.sales = snap.sales;
  demoState.expenses = snap.expenses;
  demoState.creditTransactions = snap.creditTransactions;
  demoState.payments = snap.payments;
  demoState.salesReturns = snap.salesReturns;
  demoState.stockMovements = snap.stockMovements;
  demoState.reminders = snap.reminders;
  demoState.businessCard = snap.businessCard;
  demoState.orders = snap.orders || [];
  demoState.conversations = snap.conversations || [];
  demoState.feedbackRequests = snap.feedbackRequests;
  demoState.issueReports = snap.issueReports;
  demoState.auditLogs = snap.auditLogs;
  demoUndoSnapshots.delete(token);
  persistDemoStateToDisk();
  return true;
}

function buildSnapshotFromRaw(mode: 'supabase' | 'demo', raw: DemoRawState): BusinessWorkspaceSnapshot {
  const today = daysAgoDate(0);
  const pnl = computeProfitAndLossFromRecords(raw.sales, raw.expenses, raw.salesReturns, raw.products);

  let todaySales = 0;
  let todayExpenses = 0;
  let cashCollected = 0;
  let upiCollected = 0;
  let creditIssued = 0;

  for (const s of raw.sales) {
    if (s.status === 'cancelled') continue;
    if (s.saleDate === today) {
      todaySales += s.netAmount;
      if (s.paymentMode === 'Cash') cashCollected += s.paidAmount;
      else if (s.paymentMode === 'UPI') upiCollected += s.paidAmount;
      else if (s.paymentMode === 'Udhaar') creditIssued += Math.max(0, s.netAmount - s.paidAmount);
      else {
        cashCollected += s.paidAmount;
        creditIssued += Math.max(0, s.netAmount - s.paidAmount);
      }
    }
  }
  for (const e of raw.expenses) {
    if (e.status === 'active' && e.expenseDate === today) {
      todayExpenses += e.amount;
    }
  }

  const pendingUdhaarTotal = roundCurrency(
    raw.customers.reduce((acc, c) => acc + c.outstandingBalance, 0)
  );
  const lowStockProducts = raw.products.filter((p) => p.isActive && p.availableStock <= p.minStockLevel);

  const accountingIssues = detectAccountingIssues({
    sales: raw.sales,
    expenses: raw.expenses,
    customers: raw.customers,
    products: raw.products,
    payments: raw.payments,
    stockMovements: raw.stockMovements,
  });

  const healthScore = computeBusinessHealthScore({
    pnl,
    sales: raw.sales,
    payments: raw.payments,
    customers: raw.customers,
    products: raw.products,
    accountingIssues,
  });

  const cashFlowForecast = computeCashFlowForecast({
    payments: raw.payments,
    expenses: raw.expenses,
    customers: raw.customers,
  });

  const stockPredictions = computeStockPredictions({
    products: raw.products,
    sales: raw.sales,
  });

  return {
    mode,
    business: raw.business,
    customers: raw.customers,
    products: raw.products,
    sales: raw.sales,
    expenses: raw.expenses,
    creditTransactions: raw.creditTransactions,
    payments: raw.payments,
    salesReturns: raw.salesReturns,
    stockMovements: raw.stockMovements,
    reminders: raw.reminders,
    businessCard: raw.businessCard,
    orders: raw.orders || [],
    conversations: raw.conversations || [],
    feedbackRequests: raw.feedbackRequests,
    issueReports: raw.issueReports,
    auditLogs: raw.auditLogs,
    pnl,
    todayMetrics: {
      sales: roundCurrency(todaySales),
      expenses: roundCurrency(todayExpenses),
      profit: roundCurrency(todaySales - todayExpenses),
      cashCollected: roundCurrency(cashCollected),
      upiCollected: roundCurrency(upiCollected),
      creditIssued: roundCurrency(creditIssued),
    },
    pendingUdhaarTotal,
    lowStockProducts,
    healthScore,
    cashFlowForecast,
    stockPredictions,
    accountingIssues,
  };
}

export { buildSnapshotFromRaw };

export function getDemoWorkspaceSnapshot(): BusinessWorkspaceSnapshot {
  return buildSnapshotFromRaw('demo', demoState);
}

export function getDemoPublicStorefront(
  slug: string
): PublicStorefrontPayload | PublicStorefrontUnavailablePayload | null {
  const cleanSlug = slug.trim().toLowerCase();
  const cardSlug = (demoState.businessCard.publicSlug || '').trim().toLowerCase();
  const bizSlug = (demoState.business.slug || '').trim().toLowerCase();
  if (!cleanSlug || (cardSlug !== cleanSlug && bizSlug !== cleanSlug)) {
    return null;
  }

  if (!demoState.businessCard.isPublished || demoState.businessCard.isTemporarilyUnavailable) {
    return {
      unavailable: true,
      business: {
        name: demoState.business.name,
        ownerName: demoState.businessCard.shopkeeperName || demoState.business.ownerName,
        phone: demoState.businessCard.contactNumber || demoState.business.phone,
        whatsappNumber: demoState.businessCard.whatsappNumber || demoState.business.whatsappNumber || '',
        logoUrl: demoState.businessCard.logoUrl || demoState.business.logoUrl || '',
        openingHours: demoState.businessCard.openingHours || '',
        address: demoState.businessCard.address || demoState.business.address || demoState.business.location,
      },
    };
  }

  const normalizedCard = normalizeStorefrontCardConfig(
    {
      ...demoState.businessCard,
      deliveryFee: Math.max(0, roundCurrency(Number(demoState.businessCard.deliveryFee || 0))),
      isPublished: true,
      isTemporarilyUnavailable: false,
    },
    {
      id: demoState.business.id,
      name: demoState.business.name,
      ownerName: demoState.business.ownerName,
      phone: demoState.business.phone,
      whatsappNumber: demoState.business.whatsappNumber,
      address: demoState.business.address || demoState.business.location,
      logoUrl: demoState.business.logoUrl,
      slug: demoState.business.slug,
    },
    slug
  );

  return {
    business: {
      name: demoState.business.name,
      ownerName: normalizedCard.shopkeeperName || demoState.business.ownerName,
      businessType: demoState.business.businessType,
      location: demoState.business.location,
      phone: normalizedCard.contactNumber || demoState.business.phone,
      whatsappNumber: normalizedCard.whatsappNumber || demoState.business.whatsappNumber || '',
      address: normalizedCard.address || demoState.business.address || demoState.business.location,
      logoUrl: normalizedCard.logoUrl || demoState.business.logoUrl || '',
      slug: demoState.business.slug,
    },
    card: normalizedCard,
    onlinePaymentConfigured: false,
    products: demoState.products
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
  };
}

export function getDemoOwnerStorefrontPreview(slug: string): StorefrontPayloadWithPreview | null {
  const cleanSlug = slug.trim().toLowerCase();
  const cardSlug = (demoState.businessCard.publicSlug || '').trim().toLowerCase();
  const bizSlug = (demoState.business.slug || '').trim().toLowerCase();
  if (!cleanSlug || (cardSlug !== cleanSlug && bizSlug !== cleanSlug)) {
    return null;
  }

  const normalizedCard = normalizeStorefrontCardConfig(
    {
      ...demoState.businessCard,
      deliveryFee: Math.max(0, roundCurrency(Number(demoState.businessCard.deliveryFee || 0))),
    },
    {
      id: demoState.business.id,
      name: demoState.business.name,
      ownerName: demoState.business.ownerName,
      phone: demoState.business.phone,
      whatsappNumber: demoState.business.whatsappNumber,
      address: demoState.business.address || demoState.business.location,
      logoUrl: demoState.business.logoUrl,
      slug: demoState.business.slug,
    },
    slug
  );

  const previewStatus = !normalizedCard.isPublished
    ? 'draft'
    : normalizedCard.isTemporarilyUnavailable
      ? 'paused'
      : 'live';

  return {
    business: {
      name: demoState.business.name,
      ownerName: normalizedCard.shopkeeperName || demoState.business.ownerName,
      businessType: demoState.business.businessType,
      location: demoState.business.location,
      phone: normalizedCard.contactNumber || demoState.business.phone,
      whatsappNumber: normalizedCard.whatsappNumber || demoState.business.whatsappNumber || '',
      address: normalizedCard.address || demoState.business.address || demoState.business.location,
      logoUrl: normalizedCard.logoUrl || demoState.business.logoUrl || '',
      slug: demoState.business.slug,
    },
    card: normalizedCard,
    onlinePaymentConfigured: false,
    products: demoState.products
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
}

export function demoListProducts(): ProductRecord[] {
  return demoState.products.map((p) => ({ ...p }));
}

export function demoFindProduct(queryName?: string): ProductRecord | undefined {
  if (!queryName) return undefined;
  const q = queryName.trim().toLowerCase();
  if (!q) return undefined;
  return demoState.products.find(
    (p) =>
      p.name.toLowerCase() === q ||
      p.name.toLowerCase().includes(q) ||
      q.includes(p.name.toLowerCase()) ||
      p.aliases.some((a) => a.toLowerCase() === q || q.includes(a.toLowerCase()))
  );
}

export function demoFindOrCreateCustomer(name: string, phone = ''): CustomerRecord {
  const clean = name.trim();
  if (!clean) {
    throw new Error('Customer name is required.');
  }
  const phoneDigits = phone.replace(/\D/g, '');
  const q = clean.toLowerCase();
  let cust =
    (phoneDigits.length >= 6
      ? demoState.customers.find((c) => c.phone.replace(/\D/g, '') === phoneDigits)
      : undefined) ||
    demoState.customers.find((c) => c.name.trim().toLowerCase() === q);
  if (!cust) {
    const now = new Date().toISOString();
    cust = {
      id: makeId('cust'),
      businessId: DEMO_BIZ_ID,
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
    };
    demoState.customers.unshift(cust);
  }
  return cust;
}

export function demoUpdateBusiness(patch: Partial<BusinessProfile>) {
  if (patch.name?.trim()) demoState.business.name = patch.name.trim();
  if (patch.ownerName?.trim()) demoState.business.ownerName = patch.ownerName.trim();
  if (patch.businessType?.trim()) demoState.business.businessType = patch.businessType.trim();
  if (patch.location !== undefined) demoState.business.location = patch.location.trim();
  if (patch.address !== undefined) demoState.business.address = patch.address.trim();
  if (patch.phone !== undefined) demoState.business.phone = patch.phone.trim();
  if (patch.whatsappNumber !== undefined) demoState.business.whatsappNumber = patch.whatsappNumber.trim();
  if (patch.preferredLanguage) demoState.business.preferredLanguage = patch.preferredLanguage;
  if (typeof patch.gstRegistered === 'boolean') demoState.business.gstRegistered = patch.gstRegistered;
  if (patch.gstin !== undefined) demoState.business.gstin = patch.gstin.trim();
  if (patch.logoUrl !== undefined) demoState.business.logoUrl = patch.logoUrl;
  persistDemoStateToDisk();
  return getDemoWorkspaceSnapshot();
}

export interface CreateSaleInput {
  customerId?: string;
  customerName?: string;
  saleDate?: string;
  discountAmount?: number;
  taxAmount?: number;
  paidAmount?: number;
  paymentMode: PaymentMode;
  source?: 'voice' | 'manual';
  voiceTranscript?: string;
  notes?: string;
  idempotencyKey?: string;
  items: {
    productId?: string;
    productName: string;
    quantity: number;
    unit?: string;
    unitPrice: number;
    discountAmount?: number;
  }[];
}

const DEMO_SALE_IDEMPOTENCY = new Map<string, string>();
const DEMO_EXPENSE_IDEMPOTENCY = new Map<string, string>();
const DEMO_CREDIT_IDEMPOTENCY = new Map<string, string>();
const DEMO_PAYMENT_IDEMPOTENCY = new Map<string, string>();

function rememberDemoIdempotency(map: Map<string, string>, key: string | undefined, id: string) {
  const clean = typeof key === 'string' ? key.trim() : '';
  if (!clean) return;
  map.set(clean, id);
  if (map.size > 500) {
    const oldest = map.keys().next().value;
    if (oldest) map.delete(oldest);
  }
}

export function demoCreateSale(input: CreateSaleInput) {
  const cleanIdemKey = typeof input.idempotencyKey === 'string' ? input.idempotencyKey.trim() : '';
  if (cleanIdemKey) {
    const dupId = DEMO_SALE_IDEMPOTENCY.get(cleanIdemKey);
    const dupSale = dupId ? demoState.sales.find((s) => s.id === dupId) : undefined;
    if (dupSale) {
      return { sale: dupSale, snapshot: getDemoWorkspaceSnapshot() };
    }
  }
  const now = new Date().toISOString();
  const saleDate = input.saleDate || now.slice(0, 10);
  const saleId = makeId('sale');
  const existingInvoices = new Set(demoState.sales.map((s) => s.invoiceNumber));
  const year = new Date().getFullYear();
  let seq = demoState.sales.length + 1;
  let invoiceNumber = `VV-${year}-${String(seq).padStart(3, '0')}`;
  while (existingInvoices.has(invoiceNumber)) {
    seq += 1;
    invoiceNumber = `VV-${year}-${String(seq).padStart(3, '0')}`;
  }

  let customer: CustomerRecord | undefined;
  if (input.customerId) {
    customer = demoState.customers.find((c) => c.id === input.customerId);
  } else if (input.customerName?.trim()) {
    customer = demoFindOrCreateCustomer(input.customerName.trim());
  }

  const preparedItems = input.items.map((it) => {
    const matchedProd =
      (it.productId ? demoState.products.find((p) => p.id === it.productId) : undefined) ||
      demoFindProduct(it.productName);
    const qty = roundQty(Number(it.quantity));
    const unitPrice = roundCurrency(Number(it.unitPrice));
    const itemDiscount = roundCurrency(Number(it.discountAmount || 0));
    const lineTotal = calculateLineTotal({ quantity: qty, unitPrice, discountAmount: itemDiscount });
    return { matchedProd, it, qty, unitPrice, itemDiscount, lineTotal };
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
  if ((input.paymentMode === 'Udhaar' || creditDueCheck > 0) && !customer) {
    throw new Error('Customer selection or customer name is required for Udhaar / credit sales.');
  }

  const saleItems: SaleItemRecord[] = preparedItems.map(({ matchedProd, it, qty, unitPrice, itemDiscount, lineTotal }) => {
    if (matchedProd) {
      const nextStock = Math.max(0, roundQty(matchedProd.availableStock - qty));
      const delta = roundQty(nextStock - matchedProd.availableStock);
      matchedProd.availableStock = nextStock;
      matchedProd.updatedAt = now;
      demoState.stockMovements.unshift({
        id: makeId('sm'),
        businessId: DEMO_BIZ_ID,
        productId: matchedProd.id,
        productName: matchedProd.name,
        movementType: 'sale',
        quantityDelta: delta,
        balanceAfter: nextStock,
        referenceType: 'sale',
        referenceId: saleId,
        note: `Invoice ${invoiceNumber}`,
        createdAt: now,
      });
    }

    return {
      id: makeId('si'),
      saleId,
      productId: matchedProd?.id || null,
      productName: matchedProd?.name || it.productName.trim(),
      quantity: qty,
      returnedQuantity: 0,
      unit: matchedProd?.unit || it.unit || 'pcs',
      unitPrice,
      costPriceSnapshot: matchedProd?.purchasePrice || 0,
      discountAmount: itemDiscount,
      lineTotal,
    };
  });

  const sale: SaleRecord = {
    id: saleId,
    businessId: DEMO_BIZ_ID,
    customerId: customer?.id || null,
    customerName: customer?.name || input.customerName?.trim() || 'Walk-in Customer',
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
    voiceTranscript: input.voiceTranscript,
    notes: input.notes || '',
    items: saleItems,
    createdAt: now,
  };

  demoState.sales.unshift(sale);

  if (paidAmount > 0 && input.paymentMode !== 'Udhaar') {
    demoState.payments.unshift({
      id: makeId('pay'),
      businessId: DEMO_BIZ_ID,
      customerId: customer?.id || null,
      customerName: customer?.name,
      saleId,
      invoiceNumber,
      paymentDirection: 'incoming',
      amount: paidAmount,
      paymentMode: input.paymentMode === 'UPI' ? 'UPI' : 'Cash',
      paymentDate: saleDate,
      referenceNumber: '',
      note: `Payment for ${invoiceNumber}`,
      source: input.source || 'manual',
      createdAt: now,
    });
  }

  const creditDue = roundCurrency(Math.max(0, netAmount - paidAmount));
  if (creditDue > 0 && customer) {
    customer.totalCredit = roundCurrency(customer.totalCredit + creditDue);
    customer.outstandingBalance = calculateOutstandingCredit({
      creditGiven: customer.totalCredit,
      paymentsReceived: customer.totalPaid,
      validAdjustments: customer.totalAdjustments,
    });
    customer.updatedAt = now;

    demoState.creditTransactions.unshift({
      id: makeId('ct'),
      businessId: DEMO_BIZ_ID,
      customerId: customer.id,
      customerName: customer.name,
      saleId,
      entryType: 'credit_given',
      amount: creditDue,
      transactionDate: saleDate,
      note: `Invoice ${invoiceNumber} (${input.paymentMode})`,
      source: input.source || 'manual',
      createdAt: now,
    });
  }

  demoState.auditLogs.unshift({
    id: makeId('aud'),
    businessId: DEMO_BIZ_ID,
    entityType: 'sale',
    entityId: saleId,
    action: 'sale.created',
    afterData: { invoiceNumber, netAmount, paymentMode: input.paymentMode },
    createdAt: now,
  });

  rememberDemoIdempotency(DEMO_SALE_IDEMPOTENCY, cleanIdemKey, sale.id);
  persistDemoStateToDisk();
  return { sale, snapshot: getDemoWorkspaceSnapshot() };
}

export function demoCancelSale(saleId: string) {
  const sale = demoState.sales.find((s) => s.id === saleId);
  if (!sale || sale.status === 'cancelled') return null;
  const now = new Date().toISOString();
  sale.status = 'cancelled';

  for (const item of sale.items) {
    if (item.productId) {
      const prod = demoState.products.find((p) => p.id === item.productId);
      const restoreQty = Math.max(0, roundQty(item.quantity - item.returnedQuantity));
      if (prod && restoreQty > 0) {
        prod.availableStock = roundQty(prod.availableStock + restoreQty);
        prod.updatedAt = now;
        demoState.stockMovements.unshift({
          id: makeId('sm'),
          businessId: DEMO_BIZ_ID,
          productId: prod.id,
          productName: prod.name,
          movementType: 'adjustment',
          quantityDelta: restoreQty,
          balanceAfter: prod.availableStock,
          referenceType: 'sale_cancelled',
          referenceId: sale.id,
          note: `Cancelled ${sale.invoiceNumber}`,
          createdAt: now,
        });
      }
    }
  }

  // Reverse customer credit issued for this sale
  const saleCreditEntries = demoState.creditTransactions.filter(
    (ct) => ct.saleId === sale.id && ct.entryType === 'credit_given'
  );
  const creditToReverse =
    saleCreditEntries.length > 0
      ? roundCurrency(saleCreditEntries.reduce((s, ct) => s + ct.amount, 0))
      : roundCurrency(Math.max(0, sale.netAmount - sale.paidAmount));
  if (sale.customerId && creditToReverse > 0) {
    const cust = demoState.customers.find((c) => c.id === sale.customerId);
    if (cust) {
      cust.totalAdjustments = roundCurrency(cust.totalAdjustments + creditToReverse);
      cust.outstandingBalance = calculateOutstandingCredit({
        creditGiven: cust.totalCredit,
        paymentsReceived: cust.totalPaid,
        validAdjustments: cust.totalAdjustments,
      });
      cust.updatedAt = now;
      demoState.creditTransactions.unshift({
        id: makeId('ct'),
        businessId: DEMO_BIZ_ID,
        customerId: cust.id,
        customerName: cust.name,
        saleId: sale.id,
        entryType: 'adjustment',
        amount: creditToReverse,
        transactionDate: now.slice(0, 10),
        note: `Cancelled invoice ${sale.invoiceNumber} — credit reversed`,
        source: 'manual',
        createdAt: now,
      });
    }
  }

  // Reverse incoming cash/UPI payment recorded on this cancelled sale for Cash Flow accuracy
  const linkedIncoming = demoState.payments.filter(
    (p) => p.saleId === sale.id && p.paymentDirection === 'incoming'
  );
  const paidToReverse = roundCurrency(linkedIncoming.reduce((s, p) => s + p.amount, 0));
  if (paidToReverse > 0) {
    demoState.payments.unshift({
      id: makeId('pay'),
      businessId: DEMO_BIZ_ID,
      customerId: sale.customerId || null,
      customerName: sale.customerName,
      saleId: sale.id,
      invoiceNumber: sale.invoiceNumber,
      paymentDirection: 'outgoing_refund',
      amount: paidToReverse,
      paymentMode: sale.paymentMode === 'UPI' ? 'UPI' : 'Cash',
      paymentDate: now.slice(0, 10),
      referenceNumber: '',
      note: `Payment reversal for cancelled invoice ${sale.invoiceNumber}`,
      source: 'manual',
      createdAt: now,
    });
  }

  demoState.auditLogs.unshift({
    id: makeId('aud'),
    businessId: DEMO_BIZ_ID,
    entityType: 'sale',
    entityId: sale.id,
    action: 'sale.cancelled',
    beforeData: { status: 'completed', netAmount: sale.netAmount },
    afterData: { status: 'cancelled', creditReversed: creditToReverse, paymentReversed: paidToReverse },
    createdAt: now,
  });

  persistDemoStateToDisk();
  return getDemoWorkspaceSnapshot();
}

export function demoRecordSalesReturn(input: {
  saleId: string;
  saleItemId: string;
  returnedQuantity: number;
  refundMode: 'Cash' | 'UPI' | 'CreditAdjustment';
  reason: string;
}) {
  const sale = demoState.sales.find((s) => s.id === input.saleId);
  if (!sale) throw new Error('Sale invoice not found.');
  if (sale.status === 'cancelled') throw new Error('Cannot return items from a cancelled invoice.');

  const item = sale.items.find((i) => i.id === input.saleItemId);
  if (!item) throw new Error('Invoice line item not found.');

  const remainingQty = roundQty(item.quantity - item.returnedQuantity);
  if (input.returnedQuantity <= 0 || input.returnedQuantity > remainingQty) {
    throw new Error(`Return quantity must be between 0.001 and ${remainingQty} ${item.unit}.`);
  }

  const now = new Date().toISOString();
  const returnDate = now.slice(0, 10);
  const perUnitNet = item.lineTotal / item.quantity;
  const returnAmount = roundCurrency(perUnitNet * input.returnedQuantity);

  item.returnedQuantity = roundQty(item.returnedQuantity + input.returnedQuantity);
  const allReturned = sale.items.every((it) => it.returnedQuantity >= it.quantity - 0.0001);
  if (allReturned) {
    sale.status = 'returned';
  }

  if (item.productId) {
    const prod = demoState.products.find((p) => p.id === item.productId);
    if (prod) {
      prod.availableStock = roundQty(prod.availableStock + input.returnedQuantity);
      prod.updatedAt = now;
      demoState.stockMovements.unshift({
        id: makeId('sm'),
        businessId: DEMO_BIZ_ID,
        productId: prod.id,
        productName: prod.name,
        movementType: 'sales_return',
        quantityDelta: input.returnedQuantity,
        balanceAfter: prod.availableStock,
        referenceType: 'sales_return',
        referenceId: sale.id,
        note: `Return from ${sale.invoiceNumber}: ${input.reason || 'Customer return'}`,
        createdAt: now,
      });
    }
  }

  if (input.refundMode === 'CreditAdjustment' && sale.customerId) {
    const cust = demoState.customers.find((c) => c.id === sale.customerId);
    if (cust) {
      cust.totalAdjustments = roundCurrency(cust.totalAdjustments + returnAmount);
      cust.outstandingBalance = calculateOutstandingCredit({
        creditGiven: cust.totalCredit,
        paymentsReceived: cust.totalPaid,
        validAdjustments: cust.totalAdjustments,
      });
      cust.updatedAt = now;
      demoState.creditTransactions.unshift({
        id: makeId('ct'),
        businessId: DEMO_BIZ_ID,
        customerId: cust.id,
        customerName: cust.name,
        saleId: sale.id,
        entryType: 'adjustment',
        amount: returnAmount,
        transactionDate: returnDate,
        note: `Sales return adjustment (${sale.invoiceNumber})`,
        source: 'manual',
        createdAt: now,
      });
    }
  } else if (returnAmount > 0) {
    demoState.payments.unshift({
      id: makeId('pay'),
      businessId: DEMO_BIZ_ID,
      customerId: sale.customerId || null,
      customerName: sale.customerName,
      saleId: sale.id,
      invoiceNumber: sale.invoiceNumber,
      paymentDirection: 'outgoing_refund',
      amount: returnAmount,
      paymentMode: input.refundMode === 'UPI' ? 'UPI' : 'Cash',
      paymentDate: returnDate,
      referenceNumber: '',
      note: `Refund for return on ${sale.invoiceNumber}`,
      source: 'manual',
      createdAt: now,
    });
  }

  const retRecord: SalesReturnRecord = {
    id: makeId('ret'),
    businessId: DEMO_BIZ_ID,
    saleId: sale.id,
    invoiceNumber: sale.invoiceNumber,
    saleItemId: item.id,
    productId: item.productId || null,
    productName: item.productName,
    customerId: sale.customerId || null,
    returnedQuantity: input.returnedQuantity,
    returnAmount,
    refundMode: input.refundMode,
    reason: input.reason || '',
    returnDate,
    createdAt: now,
  };
  demoState.salesReturns.unshift(retRecord);

  demoState.auditLogs.unshift({
    id: makeId('aud'),
    businessId: DEMO_BIZ_ID,
    entityType: 'sales_return',
    entityId: retRecord.id,
    action: 'sales_return.recorded',
    afterData: retRecord,
    createdAt: now,
  });

  persistDemoStateToDisk();
  return { salesReturn: retRecord, snapshot: getDemoWorkspaceSnapshot() };
}

export function demoCreateExpense(input: {
  title: string;
  category: string;
  amount: number;
  paymentMode: 'Cash' | 'UPI' | 'Bank';
  expenseDate?: string;
  notes?: string;
  source?: 'voice' | 'manual';
  idempotencyKey?: string;
}) {
  const cleanIdemKey = typeof input.idempotencyKey === 'string' ? input.idempotencyKey.trim() : '';
  if (cleanIdemKey) {
    const dupId = DEMO_EXPENSE_IDEMPOTENCY.get(cleanIdemKey);
    const dupExpense = dupId ? demoState.expenses.find((e) => e.id === dupId) : undefined;
    if (dupExpense) {
      return { expense: dupExpense, snapshot: getDemoWorkspaceSnapshot() };
    }
  }
  const now = new Date().toISOString();
  const expense: ExpenseRecord = {
    id: makeId('exp'),
    businessId: DEMO_BIZ_ID,
    title: input.title.trim(),
    category: input.category?.trim() || 'Operating Expense',
    expenseDate: input.expenseDate || now.slice(0, 10),
    amount: roundCurrency(Number(input.amount)),
    paymentMode: input.paymentMode || 'Cash',
    notes: input.notes || '',
    source: input.source || 'manual',
    status: 'active',
    createdAt: now,
  };
  demoState.expenses.unshift(expense);
  demoState.auditLogs.unshift({
    id: makeId('aud'),
    businessId: DEMO_BIZ_ID,
    entityType: 'expense',
    entityId: expense.id,
    action: 'expense.created',
    afterData: expense,
    createdAt: now,
  });
  rememberDemoIdempotency(DEMO_EXPENSE_IDEMPOTENCY, cleanIdemKey, expense.id);
  persistDemoStateToDisk();
  return { expense, snapshot: getDemoWorkspaceSnapshot() };
}

export function demoDeleteExpense(id: string) {
  const exp = demoState.expenses.find((e) => e.id === id);
  if (!exp) return null;
  exp.status = 'cancelled';
  demoState.auditLogs.unshift({
    id: makeId('aud'),
    businessId: DEMO_BIZ_ID,
    entityType: 'expense',
    entityId: exp.id,
    action: 'expense.cancelled',
    afterData: { title: exp.title, amount: exp.amount },
    createdAt: new Date().toISOString(),
  });
  persistDemoStateToDisk();
  return getDemoWorkspaceSnapshot();
}

export function demoUpsertCustomer(input: {
  id?: string;
  name: string;
  phone?: string;
  address?: string;
  notes?: string;
}) {
  const now = new Date().toISOString();
  const existing = input.id ? demoState.customers.find((c) => c.id === input.id) : undefined;
  if (existing) {
    existing.name = input.name.trim();
    if (input.phone !== undefined) existing.phone = input.phone.trim();
    if (input.address !== undefined) existing.address = input.address.trim();
    if (input.notes !== undefined) existing.notes = input.notes.trim();
    existing.updatedAt = now;
    persistDemoStateToDisk();
    return { customer: existing, snapshot: getDemoWorkspaceSnapshot() };
  }
  const customer: CustomerRecord = {
    id: makeId('cust'),
    businessId: DEMO_BIZ_ID,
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
  };
  demoState.customers.unshift(customer);
  persistDemoStateToDisk();
  return { customer, snapshot: getDemoWorkspaceSnapshot() };
}

export function demoRecordCredit(input: {
  customerId?: string;
  customerName: string;
  phone?: string;
  entryType?: 'credit_given' | 'adjustment';
  amount: number;
  note?: string;
  source?: 'voice' | 'manual';
  createSale?: boolean;
  idempotencyKey?: string;
}) {
  const cleanIdemKey = typeof input.idempotencyKey === 'string' ? input.idempotencyKey.trim() : '';
  const cust = input.customerId
    ? demoState.customers.find((c) => c.id === input.customerId) || demoFindOrCreateCustomer(input.customerName, input.phone)
    : demoFindOrCreateCustomer(input.customerName, input.phone);
  const now = new Date().toISOString();
  const amount = roundCurrency(Number(input.amount));
  const entryType = input.entryType === 'adjustment' ? 'adjustment' : 'credit_given';

  if (entryType === 'credit_given' && input.createSale) {
    return demoCreateSale({
      customerId: cust.id,
      customerName: cust.name,
      paymentMode: 'Udhaar',
      source: input.source || 'manual',
      notes: input.note || 'Customer Udhaar sale',
      ...(cleanIdemKey ? { idempotencyKey: cleanIdemKey } : {}),
      items: [
        {
          productName: input.note?.trim() || 'Credit Goods',
          quantity: 1,
          unit: 'order',
          unitPrice: amount,
        },
      ],
    });
  }

  if (cleanIdemKey) {
    const dupId = DEMO_CREDIT_IDEMPOTENCY.get(cleanIdemKey);
    const dupCredit = dupId ? demoState.creditTransactions.find((ct) => ct.id === dupId) : undefined;
    if (dupCredit) {
      return { customer: cust, snapshot: getDemoWorkspaceSnapshot() };
    }
  }

  if (entryType === 'credit_given') {
    cust.totalCredit = roundCurrency(cust.totalCredit + amount);
  } else {
    cust.totalAdjustments = roundCurrency(cust.totalAdjustments + amount);
  }
  cust.outstandingBalance = calculateOutstandingCredit({
    creditGiven: cust.totalCredit,
    paymentsReceived: cust.totalPaid,
    validAdjustments: cust.totalAdjustments,
  });
  cust.updatedAt = now;

  const creditTxId = makeId('ct');
  demoState.creditTransactions.unshift({
    id: creditTxId,
    businessId: DEMO_BIZ_ID,
    customerId: cust.id,
    customerName: cust.name,
    entryType,
    amount,
    transactionDate: now.slice(0, 10),
    note: input.note || (entryType === 'credit_given' ? 'Udhaar given' : 'Credit adjustment'),
    source: input.source || 'manual',
    createdAt: now,
  });

  rememberDemoIdempotency(DEMO_CREDIT_IDEMPOTENCY, cleanIdemKey, creditTxId);
  persistDemoStateToDisk();
  return { customer: cust, snapshot: getDemoWorkspaceSnapshot() };
}

export function demoRecordPayment(input: {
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
}) {
  const cleanIdemKey = typeof input.idempotencyKey === 'string' ? input.idempotencyKey.trim() : '';
  if (cleanIdemKey) {
    const dupId = DEMO_PAYMENT_IDEMPOTENCY.get(cleanIdemKey);
    const dupPay = dupId ? demoState.payments.find((p) => p.id === dupId) : undefined;
    if (dupPay) {
      return { payment: dupPay, snapshot: getDemoWorkspaceSnapshot() };
    }
  }
  const now = new Date().toISOString();
  const amount = roundCurrency(Number(input.amount));
  const cust = input.customerId
    ? demoState.customers.find((c) => c.id === input.customerId)
    : input.customerName?.trim()
      ? demoFindOrCreateCustomer(input.customerName.trim())
      : undefined;

  if (cust) {
    cust.totalPaid = roundCurrency(cust.totalPaid + amount);
    cust.outstandingBalance = calculateOutstandingCredit({
      creditGiven: cust.totalCredit,
      paymentsReceived: cust.totalPaid,
      validAdjustments: cust.totalAdjustments,
    });
    cust.updatedAt = now;
  }

  const payment: PaymentRecord = {
    id: makeId('pay'),
    businessId: DEMO_BIZ_ID,
    customerId: cust?.id || null,
    customerName: cust?.name || input.customerName,
    saleId: input.saleId || null,
    paymentDirection: 'incoming',
    amount,
    paymentMode: input.paymentMode || 'Cash',
    paymentDate: input.paymentDate || now.slice(0, 10),
    referenceNumber: input.referenceNumber || '',
    note: input.note || 'Payment received',
    source: input.source || 'manual',
    createdAt: now,
  };

  demoState.payments.unshift(payment);
  rememberDemoIdempotency(DEMO_PAYMENT_IDEMPOTENCY, cleanIdemKey, payment.id);
  demoState.auditLogs.unshift({
    id: makeId('aud'),
    businessId: DEMO_BIZ_ID,
    entityType: 'payment',
    entityId: payment.id,
    action: 'payment.recorded',
    afterData: payment,
    createdAt: now,
  });

  persistDemoStateToDisk();
  return { payment, customer: cust, snapshot: getDemoWorkspaceSnapshot() };
}

export function demoUpsertProduct(input: {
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
}) {
  const now = new Date().toISOString();
  let existing: ProductRecord | undefined;
  if (input.id) {
    existing = demoState.products.find((p) => p.id === input.id);
    if (!existing) {
      throw new Error('Product not found.');
    }
  } else {
    existing =
      (input.barcode?.trim()
        ? demoState.products.find((p) => (p.barcode || '').trim() === input.barcode?.trim())
        : undefined) ||
      (input.sku?.trim()
        ? demoState.products.find((p) => (p.sku || '').trim().toLowerCase() === input.sku?.trim().toLowerCase())
        : undefined) ||
      demoFindProduct(input.name);
  }

  if (existing) {
    const prevStock = existing.availableStock;
    const nextStock =
      input.mode === 'add'
        ? roundQty(prevStock + input.availableStock)
        : input.mode === 'subtract'
          ? Math.max(0, roundQty(prevStock - input.availableStock))
          : Math.max(0, roundQty(input.availableStock));
    existing.availableStock = nextStock;
    if (input.name.trim()) {
      const cleanName = input.name.trim();
      existing.name = cleanName;
      if (!existing.aliases.includes(cleanName.toLowerCase())) {
        existing.aliases = [...existing.aliases, cleanName.toLowerCase()];
      }
    }
    if (input.brand !== undefined) existing.brand = input.brand.trim();
    if (input.sku !== undefined) existing.sku = input.sku.trim();
    if (input.barcode !== undefined) existing.barcode = input.barcode.trim();
    if (input.category?.trim()) existing.category = input.category.trim();
    if (input.unit?.trim()) existing.unit = input.unit.trim();
    if (input.purchasePrice !== undefined) existing.purchasePrice = roundCurrency(input.purchasePrice);
    if (input.sellingPrice !== undefined) existing.sellingPrice = roundCurrency(input.sellingPrice);
    if (input.originalPrice !== undefined) existing.originalPrice = roundCurrency(input.originalPrice);
    if (input.minStockLevel !== undefined) existing.minStockLevel = roundQty(input.minStockLevel);
    if (input.description !== undefined) existing.description = input.description.trim();
    const nextAdditionalImages = Array.isArray(input.additionalImages)
      ? input.additionalImages.filter(Boolean).slice(0, 5)
      : Array.isArray(existing.additionalImages)
        ? existing.additionalImages
        : [];
    if (Array.isArray(input.additionalImages)) {
      existing.additionalImages = nextAdditionalImages;
    }
    if (input.imageUrl !== undefined || input.imageSource !== undefined || Array.isArray(input.additionalImages)) {
      const candidateUrl = input.imageUrl !== undefined ? input.imageUrl.trim() : existing.imageUrl || '';
      const candidateSource = input.imageSource ?? existing.imageSource;
      const resolvedImg = resolveProductPrimaryImage({
        imageUrl: candidateUrl,
        imageSource: candidateSource,
        additionalImages: nextAdditionalImages,
      });
      if (input.imageUrl !== undefined || resolvedImg.url) {
        existing.imageUrl = resolvedImg.url;
        existing.imageSource = resolvedImg.source;
      }
    }
    if (typeof input.showInStorefront === 'boolean') existing.showInStorefront = input.showInStorefront;
    if (typeof input.availableForOrdering === 'boolean') {
      existing.availableForOrdering = input.availableForOrdering;
    }
    if (typeof input.isActive === 'boolean') existing.isActive = input.isActive;
    existing.updatedAt = now;

    const delta = roundQty(nextStock - prevStock);
    if (delta !== 0) {
      demoState.stockMovements.unshift({
        id: makeId('sm'),
        businessId: DEMO_BIZ_ID,
        productId: existing.id,
        productName: existing.name,
        movementType: delta > 0 ? 'purchase' : 'adjustment',
        quantityDelta: delta,
        balanceAfter: nextStock,
        note: 'Manual stock update',
        createdAt: now,
      });
    }
    persistDemoStateToDisk();
    return { product: existing, snapshot: getDemoWorkspaceSnapshot() };
  }

  const stock = Math.max(0, roundQty(input.availableStock));
  const cleanAdditional = Array.isArray(input.additionalImages) ? input.additionalImages.filter(Boolean).slice(0, 5) : [];
  const resolvedImg = resolveProductPrimaryImage({
    imageUrl: input.imageUrl?.trim() || '',
    imageSource: input.imageSource,
    additionalImages: cleanAdditional,
  });
  const created: ProductRecord = {
    id: makeId('prod'),
    businessId: DEMO_BIZ_ID,
    name: input.name.trim(),
    brand: input.brand?.trim() || '',
    sku: input.sku?.trim() || '',
    barcode: input.barcode?.trim() || '',
    aliases: [input.name.trim().toLowerCase()],
    category: input.category?.trim() || 'General Groceries',
    unit: input.unit?.trim() || 'pcs',
    purchasePrice: roundCurrency(input.purchasePrice ?? 0),
    sellingPrice: roundCurrency(input.sellingPrice ?? 0),
    originalPrice: input.originalPrice !== undefined ? roundCurrency(input.originalPrice) : undefined,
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
    updatedAt: now,
  };
  demoState.products.unshift(created);
  demoState.stockMovements.unshift({
    id: makeId('sm'),
    businessId: DEMO_BIZ_ID,
    productId: created.id,
    productName: created.name,
    movementType: 'opening',
    quantityDelta: stock,
    balanceAfter: stock,
    note: 'Opening stock',
    createdAt: now,
  });
  persistDemoStateToDisk();
  return { product: created, snapshot: getDemoWorkspaceSnapshot() };
}

export function demoAdjustStock(productId: string, delta: number, note = 'Quick adjustment') {
  const prod = demoState.products.find((p) => p.id === productId);
  if (!prod) return null;
  const now = new Date().toISOString();
  const next = Math.max(0, roundQty(prod.availableStock + delta));
  const actualDelta = roundQty(next - prod.availableStock);
  prod.availableStock = next;
  prod.updatedAt = now;

  demoState.stockMovements.unshift({
    id: makeId('sm'),
    businessId: DEMO_BIZ_ID,
    productId: prod.id,
    productName: prod.name,
    movementType: actualDelta >= 0 ? 'purchase' : 'adjustment',
    quantityDelta: actualDelta,
    balanceAfter: next,
    note,
    createdAt: now,
  });

  persistDemoStateToDisk();
  return { product: prod, snapshot: getDemoWorkspaceSnapshot() };
}

export function demoSetProductActive(productId: string, isActive: boolean) {
  const prod = demoState.products.find((p) => p.id === productId);
  if (!prod) return null;
  prod.isActive = isActive;
  prod.updatedAt = new Date().toISOString();
  persistDemoStateToDisk();
  return getDemoWorkspaceSnapshot();
}

export function demoDeleteProduct(productId: string) {
  const idx = demoState.products.findIndex((p) => p.id === productId);
  if (idx === -1) return null;
  demoState.products.splice(idx, 1);
  persistDemoStateToDisk();
  return getDemoWorkspaceSnapshot();
}

export function demoApplyAccountingFix(issueId: string) {
  const snap = getDemoWorkspaceSnapshot();
  const issue: AccountingIssue | undefined = snap.accountingIssues.find((i) => i.id === issueId);
  if (!issue || !issue.canAutoFix) {
    throw new Error('This accounting issue requires manual inspection and cannot be auto-fixed.');
  }
  const now = new Date().toISOString();
  if (issue.issueType === 'incorrect_total') {
    const sale = demoState.sales.find((s) => s.id === issue.entityId);
    if (sale) {
      const itemsSum = sale.items.reduce((s, x) => s + x.lineTotal, 0);
      sale.grossAmount = roundCurrency(itemsSum);
      sale.netAmount = roundCurrency(Math.max(0, itemsSum - sale.discountAmount + sale.taxAmount));
    }
  } else if (issue.issueType === 'missing_payment') {
    const sale = demoState.sales.find((s) => s.id === issue.entityId);
    if (sale) {
      demoState.payments.unshift({
        id: makeId('pay'),
        businessId: DEMO_BIZ_ID,
        customerId: sale.customerId || null,
        customerName: sale.customerName,
        saleId: sale.id,
        invoiceNumber: sale.invoiceNumber,
        paymentDirection: 'incoming',
        amount: sale.netAmount,
        paymentMode: sale.paymentMode === 'UPI' ? 'UPI' : 'Cash',
        paymentDate: sale.saleDate,
        referenceNumber: '',
        note: `Auto-reconciled payment for ${sale.invoiceNumber}`,
        source: 'manual',
        createdAt: now,
      });
    }
  } else if (issue.issueType === 'stock_mismatch') {
    const prod = demoState.products.find((p) => p.id === issue.entityId);
    const latestMove = demoState.stockMovements.find((m) => m.productId === issue.entityId);
    if (prod && latestMove) {
      prod.availableStock = latestMove.balanceAfter;
    }
  } else if (issue.issueType === 'customer_balance_mismatch') {
    const cust = demoState.customers.find((c) => c.id === issue.entityId);
    if (cust) {
      cust.outstandingBalance = calculateOutstandingCredit({
        creditGiven: cust.totalCredit,
        paymentsReceived: cust.totalPaid,
        validAdjustments: cust.totalAdjustments,
      });
      cust.updatedAt = now;
    }
  }

  demoState.auditLogs.unshift({
    id: makeId('aud'),
    businessId: DEMO_BIZ_ID,
    entityType: issue.entityType,
    entityId: issue.entityId,
    action: `audit_fix.${issue.issueType}`,
    afterData: { issueId, expectedValue: issue.expectedValue },
    createdAt: now,
  });

  persistDemoStateToDisk();
  return getDemoWorkspaceSnapshot();
}

export function demoCreateReminder(input: {
  title: string;
  category: 'Payment' | 'Supplier' | 'Stock' | 'General';
  dueDate: string;
  dueTime?: string;
  customerId?: string;
  source?: 'voice' | 'manual';
}) {
  const rem: BusinessReminderRecord = {
    id: makeId('rem'),
    businessId: DEMO_BIZ_ID,
    title: input.title.trim(),
    category: input.category || 'General',
    dueDate: input.dueDate || daysAgoDate(0),
    dueTime: input.dueTime,
    customerId: input.customerId || null,
    isCompleted: false,
    source: input.source || 'manual',
    createdAt: new Date().toISOString(),
  };
  demoState.reminders.unshift(rem);
  persistDemoStateToDisk();
  return { reminder: rem, snapshot: getDemoWorkspaceSnapshot() };
}

export function demoToggleReminder(id: string) {
  const rem = demoState.reminders.find((r) => r.id === id);
  if (!rem) return null;
  rem.isCompleted = !rem.isCompleted;
  persistDemoStateToDisk();
  return getDemoWorkspaceSnapshot();
}

export function demoDeleteReminder(id: string) {
  const idx = demoState.reminders.findIndex((r) => r.id === id);
  if (idx === -1) return null;
  demoState.reminders.splice(idx, 1);
  persistDemoStateToDisk();
  return getDemoWorkspaceSnapshot();
}

export function demoUpsertBusinessCard(patch: Partial<BusinessCardRecord>) {
  demoState.businessCard = {
    ...demoState.businessCard,
    ...patch,
    businessId: DEMO_BIZ_ID,
    deliveryFee:
      patch.deliveryFee !== undefined
        ? Math.max(0, roundCurrency(Number(patch.deliveryFee)))
        : Math.max(0, roundCurrency(Number(demoState.businessCard.deliveryFee || 0))),
    publicSlug:
      (patch.publicSlug || demoState.businessCard.publicSlug || demoState.business.slug)
        .toLowerCase()
        .replace(/[^a-z0-9-]+/g, '-')
        .replace(/^-|-$/g, '') || demoState.business.slug,
  };
  if (patch.logoUrl !== undefined) demoState.business.logoUrl = patch.logoUrl;
  if (patch.shopkeeperName?.trim()) demoState.business.ownerName = patch.shopkeeperName.trim();
  if (patch.whatsappNumber !== undefined) demoState.business.whatsappNumber = patch.whatsappNumber.trim();
  persistDemoStateToDisk();
  return getDemoWorkspaceSnapshot();
}

export function demoCreateFeedback(input: {
  title: string;
  description: string;
  category?: string;
  priority?: 'low' | 'medium' | 'high';
}) {
  const ref = `VV-FB-${Date.now().toString(36).toUpperCase().slice(-6)}`;
  const fb: FeedbackRequestRecord = {
    id: makeId('fb'),
    businessId: DEMO_BIZ_ID,
    userId: DEMO_USER_ID,
    referenceCode: ref,
    category: input.category?.trim() || 'Feature',
    priority: input.priority || 'medium',
    title: input.title.trim(),
    description: input.description.trim(),
    status: 'Submitted',
    adminResponse: null,
    internalNote: null,
    businessName: demoState.business.name,
    userEmail: 'demo@vyapaarvoice.local',
    createdAt: new Date().toISOString(),
  };
  demoState.feedbackRequests.unshift(fb);
  persistDemoStateToDisk();
  return { feedback: fb, referenceCode: ref, snapshot: getDemoWorkspaceSnapshot() };
}

export function demoCreateIssueReport(input: {
  title: string;
  severity: 'low' | 'medium' | 'high';
  description: string;
}) {
  const ref = `VV-ISS-${Date.now().toString(36).toUpperCase().slice(-6)}`;
  const issue: IssueReportRecord = {
    id: makeId('iss'),
    businessId: DEMO_BIZ_ID,
    userId: DEMO_USER_ID,
    referenceCode: ref,
    title: input.title.trim(),
    severity: input.severity || 'medium',
    description: input.description.trim(),
    status: 'Submitted',
    adminResponse: null,
    internalNote: null,
    businessName: demoState.business.name,
    userEmail: 'demo@vyapaarvoice.local',
    createdAt: new Date().toISOString(),
  };
  demoState.issueReports.unshift(issue);
  persistDemoStateToDisk();
  return { issue, referenceCode: ref, snapshot: getDemoWorkspaceSnapshot() };
}

export function demoListAllSupportTickets(): SupportTicketItem[] {
  const fbItems: SupportTicketItem[] = demoState.feedbackRequests.map((f) => ({
    kind: 'feedback',
    id: f.id,
    referenceCode: f.referenceCode || `VV-FB-${f.id.slice(-6).toUpperCase()}`,
    businessId: f.businessId,
    businessName: f.businessName || demoState.business.name,
    userId: f.userId,
    userEmail: f.userEmail || 'demo@vyapaarvoice.local',
    category: f.category || 'Feature',
    priority: f.priority || 'medium',
    title: f.title,
    description: f.description,
    status: f.status,
    adminResponse: f.adminResponse || null,
    internalNote: f.internalNote || null,
    createdAt: f.createdAt,
  }));
  const issItems: SupportTicketItem[] = demoState.issueReports.map((i) => ({
    kind: 'issue',
    id: i.id,
    referenceCode: i.referenceCode || `VV-ISS-${i.id.slice(-6).toUpperCase()}`,
    businessId: i.businessId,
    businessName: i.businessName || demoState.business.name,
    userId: i.userId,
    userEmail: i.userEmail || 'demo@vyapaarvoice.local',
    category: 'Bug / Support',
    priority: i.severity,
    title: i.title,
    description: i.description,
    status: i.status,
    adminResponse: i.adminResponse || null,
    internalNote: i.internalNote || null,
    createdAt: i.createdAt,
  }));
  return [...fbItems, ...issItems].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export function demoUpdateSupportTicket(
  kind: 'feedback' | 'issue',
  id: string,
  patch: {
    status?: SupportTicketItem['status'];
    priority?: 'low' | 'medium' | 'high';
    adminResponse?: string;
    internalNote?: string;
  }
): SupportTicketItem | null {
  if (kind === 'feedback') {
    const fb = demoState.feedbackRequests.find((f) => f.id === id);
    if (!fb) return null;
    if (patch.status) fb.status = patch.status;
    if (patch.priority) fb.priority = patch.priority;
    if (patch.adminResponse !== undefined) fb.adminResponse = patch.adminResponse;
    if (patch.internalNote !== undefined) fb.internalNote = patch.internalNote;
    persistDemoStateToDisk();
    return demoListAllSupportTickets().find((t) => t.kind === 'feedback' && t.id === id) || null;
  }
  const iss = demoState.issueReports.find((i) => i.id === id);
  if (!iss) return null;
  if (patch.status) iss.status = patch.status;
  if (patch.priority) iss.severity = patch.priority;
  if (patch.adminResponse !== undefined) iss.adminResponse = patch.adminResponse;
  if (patch.internalNote !== undefined) iss.internalNote = patch.internalNote;
  persistDemoStateToDisk();
  return demoListAllSupportTickets().find((t) => t.kind === 'issue' && t.id === id) || null;
}

export function demoUpdateReminder(
  id: string,
  patch: {
    title?: string;
    category?: 'Payment' | 'Supplier' | 'Stock' | 'General';
    dueDate?: string;
    dueTime?: string;
    isCompleted?: boolean;
  }
) {
  const rem = demoState.reminders.find((r) => r.id === id);
  if (!rem) return null;
  if (patch.title !== undefined && patch.title.trim()) rem.title = patch.title.trim();
  if (patch.category) rem.category = patch.category;
  if (patch.dueDate) rem.dueDate = patch.dueDate;
  if (patch.dueTime !== undefined) rem.dueTime = patch.dueTime || undefined;
  if (typeof patch.isCompleted === 'boolean') rem.isCompleted = patch.isCompleted;
  persistDemoStateToDisk();
  return getDemoWorkspaceSnapshot();
}

export function demoBulkImportProducts(
  rows: BulkProductImportRow[],
  duplicateMode: 'add_stock' | 'replace_stock' | 'skip' = 'add_stock',
  note = 'Bulk inventory import'
): { result: BulkImportResult; snapshot: BusinessWorkspaceSnapshot } {
  const errors: BulkImportResult['errors'] = [];
  let importedCount = 0;
  let updatedCount = 0;
  let skippedCount = 0;
  const now = new Date().toISOString();

  rows.forEach((raw, idx) => {
    const cleanName = (raw.name || '').trim();
    const qty = roundQty(Number(raw.quantity ?? 0));
    const purchasePrice = roundCurrency(Number(raw.purchasePrice ?? 0));
    const sellingPrice = roundCurrency(Number(raw.sellingPrice ?? 0));
    if (!cleanName) {
      errors.push({ rowIndex: idx + 1, name: '(empty)', error: 'Product name is required.' });
      return;
    }
    if (!Number.isFinite(qty) || qty < 0) {
      errors.push({ rowIndex: idx + 1, name: cleanName, error: 'Quantity cannot be negative.' });
      return;
    }
    if (purchasePrice < 0 || sellingPrice < 0) {
      errors.push({ rowIndex: idx + 1, name: cleanName, error: 'Prices cannot be negative.' });
      return;
    }

    const barcode = (raw.barcode || '').trim();
    const sku = (raw.sku || '').trim();
    const existing =
      (barcode ? demoState.products.find((p) => (p.barcode || '').trim() === barcode) : undefined) ||
      (sku ? demoState.products.find((p) => (p.sku || '').trim().toLowerCase() === sku.toLowerCase()) : undefined) ||
      demoState.products.find((p) => p.name.trim().toLowerCase() === cleanName.toLowerCase());

    if (existing) {
      if (duplicateMode === 'skip') {
        skippedCount += 1;
        return;
      }
      const prev = existing.availableStock;
      const next = duplicateMode === 'replace_stock' ? qty : roundQty(prev + qty);
      existing.availableStock = next;
      if (raw.brand?.trim()) existing.brand = raw.brand.trim();
      if (sku) existing.sku = sku;
      if (barcode) existing.barcode = barcode;
      if (raw.category?.trim()) existing.category = raw.category.trim();
      if (raw.unit?.trim()) existing.unit = raw.unit.trim();
      if (purchasePrice > 0) existing.purchasePrice = purchasePrice;
      if (sellingPrice > 0) existing.sellingPrice = sellingPrice;
      if (raw.minStockLevel !== undefined && Number.isFinite(Number(raw.minStockLevel))) {
        existing.minStockLevel = roundQty(Math.max(0, Number(raw.minStockLevel)));
      }
      existing.updatedAt = now;
      const delta = roundQty(next - prev);
      if (delta !== 0) {
        demoState.stockMovements.unshift({
          id: makeId('sm'),
          businessId: DEMO_BIZ_ID,
          productId: existing.id,
          productName: existing.name,
          movementType: delta > 0 ? 'purchase' : 'adjustment',
          quantityDelta: delta,
          balanceAfter: next,
          note,
          createdAt: now,
        });
      }
      updatedCount += 1;
      return;
    }

    const created: ProductRecord = {
      id: makeId('prod'),
      businessId: DEMO_BIZ_ID,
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
      updatedAt: now,
    };
    demoState.products.unshift(created);
    demoState.stockMovements.unshift({
      id: makeId('sm'),
      businessId: DEMO_BIZ_ID,
      productId: created.id,
      productName: created.name,
      movementType: 'purchase',
      quantityDelta: qty,
      balanceAfter: qty,
      note,
      createdAt: now,
    });
    importedCount += 1;
  });

  demoState.auditLogs.unshift({
    id: makeId('aud'),
    businessId: DEMO_BIZ_ID,
    entityType: 'product',
    entityId: null,
    action: 'products.bulk_imported',
    afterData: { importedCount, updatedCount, skippedCount, errorCount: errors.length },
    createdAt: now,
  });

  persistDemoStateToDisk();
  return {
    result: { importedCount, updatedCount, skippedCount, errors },
    snapshot: getDemoWorkspaceSnapshot(),
  };
}

export function demoFindProductByBarcode(code: string): ProductRecord | undefined {
  const clean = code.trim().toLowerCase();
  if (!clean) return undefined;
  return demoState.products.find(
    (p) => (p.barcode || '').trim().toLowerCase() === clean || (p.sku || '').trim().toLowerCase() === clean
  );
}

// AI Co-Pilot Conversation History
export function demoListConversations(): AiConversationRecord[] {
  if (!demoState.conversations) demoState.conversations = [];
  return [...demoState.conversations].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export function demoCreateConversation(title = 'New Co-Pilot Chat'): AiConversationRecord {
  if (!demoState.conversations) demoState.conversations = [];
  const now = new Date().toISOString();
  const conv: AiConversationRecord = {
    id: makeId('conv'),
    businessId: DEMO_BIZ_ID,
    title: title.trim() || 'New Co-Pilot Chat',
    messages: [],
    createdAt: now,
    updatedAt: now,
  };
  demoState.conversations.unshift(conv);
  persistDemoStateToDisk();
  return conv;
}

export function demoAppendConversationTurn(
  conversationId: string,
  userMessage: string,
  assistantMessage: string,
  detectedLanguage: LanguageCode,
  languageMode: 'auto' | 'manual'
): AiConversationRecord {
  if (!demoState.conversations) demoState.conversations = [];
  let conv = demoState.conversations.find((c) => c.id === conversationId);
  const now = new Date().toISOString();
  if (!conv) {
    conv = {
      id: conversationId || makeId('conv'),
      businessId: DEMO_BIZ_ID,
      title: userMessage.trim().slice(0, 48) || 'Co-Pilot Chat',
      messages: [],
      createdAt: now,
      updatedAt: now,
    };
    demoState.conversations.unshift(conv);
  } else if (conv.messages.length === 0 && conv.title === 'New Co-Pilot Chat') {
    conv.title = userMessage.trim().slice(0, 48) || 'Co-Pilot Chat';
  }
  const uMsg: AiMessageRecord = {
    id: makeId('msg'),
    conversationId: conv.id,
    role: 'user',
    content: userMessage,
    detectedLanguage,
    languageMode,
    createdAt: now,
  };
  const aMsg: AiMessageRecord = {
    id: makeId('msg'),
    conversationId: conv.id,
    role: 'assistant',
    content: assistantMessage,
    detectedLanguage,
    languageMode,
    createdAt: new Date(Date.now() + 1).toISOString(),
  };
  conv.messages.push(uMsg, aMsg);
  conv.updatedAt = aMsg.createdAt;
  persistDemoStateToDisk();
  return conv;
}

export function demoRenameConversation(id: string, title: string): AiConversationRecord | null {
  if (!demoState.conversations) return null;
  const conv = demoState.conversations.find((c) => c.id === id);
  if (!conv) return null;
  conv.title = title.trim() || conv.title;
  conv.updatedAt = new Date().toISOString();
  persistDemoStateToDisk();
  return conv;
}

export function demoDeleteConversation(id: string): boolean {
  if (!demoState.conversations) return false;
  const idx = demoState.conversations.findIndex((c) => c.id === id);
  if (idx === -1) return false;
  demoState.conversations.splice(idx, 1);
  persistDemoStateToDisk();
  return true;
}

export function demoClearAllConversations() {
  demoState.conversations = [];
  persistDemoStateToDisk();
}

const DEMO_ORDER_IDEMPOTENCY = new Map<string, string>();

export function demoListOrders(
  options: { status?: string; limit?: number; offset?: number } = {}
): { orders: StorefrontOrderRecord[]; total: number; limit: number; offset: number; hasMore: boolean } {
  const allOrders = [...(demoState.orders || [])];
  const statusFilter = (options.status || '').trim().toLowerCase();
  const filtered =
    !statusFilter || statusFilter === 'all'
      ? allOrders
      : allOrders.filter((o) => {
          if (statusFilter === 'active') return ['accepted', 'preparing', 'ready'].includes(o.status);
          if (statusFilter === 'closed') return ['rejected', 'cancelled'].includes(o.status);
          return o.status === statusFilter;
        });
  const total = filtered.length;
  const rawLimit = Number(options.limit);
  const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(200, Math.floor(rawLimit)) : 150;
  const rawOffset = Number(options.offset);
  const offset = Number.isFinite(rawOffset) && rawOffset >= 0 ? Math.floor(rawOffset) : 0;
  const slice = filtered.slice(offset, offset + limit);
  return {
    orders: slice,
    total,
    limit,
    offset,
    hasMore: offset + slice.length < total,
  };
}

export function demoFetchOrderById(orderId: string): StorefrontOrderRecord | null {
  return (demoState.orders || []).find((o) => o.id === orderId) || null;
}

// Public Storefront Orders (Demo Mode)
export function demoCreatePublicStorefrontOrder(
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
): StorefrontOrderRecord | null {
  const cleanSlug = slug.trim().toLowerCase();
  const cardSlug = (demoState.businessCard.publicSlug || '').trim().toLowerCase();
  const bizSlug = (demoState.business.slug || '').trim().toLowerCase();
  if (!cleanSlug || (cardSlug !== cleanSlug && bizSlug !== cleanSlug)) return null;
  if (!demoState.businessCard.isPublished || demoState.businessCard.isTemporarilyUnavailable) {
    throw new Error('This store is currently unavailable for online orders.');
  }
  if (!demoState.orders) demoState.orders = [];

  if (input.idempotencyKey) {
    const dupId = DEMO_ORDER_IDEMPOTENCY.get(input.idempotencyKey);
    const dup = dupId ? demoState.orders.find((o) => o.id === dupId) : undefined;
    if (dup) return dup;
  }

  if (input.fulfillmentType === 'pickup' && demoState.businessCard.allowPickup === false) {
    throw new Error('Store pickup is currently disabled for this shop.');
  }
  if (input.fulfillmentType === 'delivery' && demoState.businessCard.allowDelivery === false) {
    throw new Error('Home delivery is currently disabled for this shop.');
  }
  if (input.fulfillmentType === 'delivery' && !input.customerAddress?.trim()) {
    throw new Error('Delivery address is required for home delivery orders.');
  }

  const orderId = makeId('ord');
  const orderCode = `ORD-${Math.floor(100000 + Math.random() * 900000)}`;
  const trackingToken = crypto.randomBytes(16).toString('hex');
  const now = new Date().toISOString();
  const orderItems: StorefrontOrderItemRecord[] = [];
  let subtotalAmount = 0;

  for (const item of input.items) {
    const qty = roundQty(Number(item.quantity));
    if (!Number.isFinite(qty) || qty <= 0) {
      throw new Error('All cart item quantities must be positive.');
    }
    const prod = demoState.products.find((p) => p.id === item.productId && p.isActive && p.showInStorefront !== false);
    if (!prod) {
      throw new Error('One or more items in your cart are no longer available in this storefront.');
    }
    if (prod.availableForOrdering === false) {
      throw new Error(`${prod.name} is currently not available for online ordering.`);
    }
    if (prod.availableStock < qty) {
      throw new Error(`Insufficient stock for ${prod.name}. Only ${prod.availableStock} ${prod.unit} available.`);
    }
    const lineTotal = roundCurrency(prod.sellingPrice * qty);
    subtotalAmount = roundCurrency(subtotalAmount + lineTotal);
    const resolvedImg = resolveProductPrimaryImage(prod);
    orderItems.push({
      id: makeId('oi'),
      orderId,
      productId: prod.id,
      productName: prod.name,
      imageUrl: resolvedImg.url,
      quantity: qty,
      unit: prod.unit,
      unitPrice: prod.sellingPrice,
      lineTotal,
    });
  }

  if (orderItems.length === 0) {
    throw new Error('Your cart is empty.');
  }

  const deliveryFee =
    input.fulfillmentType === 'delivery' ? Math.max(0, roundCurrency(Number(demoState.businessCard.deliveryFee || 0))) : 0;
  const totalAmount = roundCurrency(subtotalAmount + deliveryFee);

  // Reserve stock atomically after validation passes
  for (const oi of orderItems) {
    const prod = demoState.products.find((p) => p.id === oi.productId);
    if (prod) {
      const next = Math.max(0, roundQty(prod.availableStock - oi.quantity));
      prod.availableStock = next;
      prod.updatedAt = now;
      demoState.stockMovements.unshift({
        id: makeId('sm'),
        businessId: DEMO_BIZ_ID,
        productId: prod.id,
        productName: prod.name,
        movementType: 'sale',
        quantityDelta: -oi.quantity,
        balanceAfter: next,
        referenceType: 'storefront_order',
        referenceId: orderId,
        note: `Online Order ${orderCode} (${input.customerName.trim()})`,
        createdAt: now,
      });
    }
  }

  const initialHistory: StorefrontOrderStatusHistoryEntry[] = [
    { status: 'pending', note: 'Order placed via Mini Store', changedAt: now, actor: 'customer' },
  ];

  const order: StorefrontOrderRecord = {
    id: orderId,
    businessId: DEMO_BIZ_ID,
    orderCode,
    customerName: input.customerName.trim(),
    customerPhone: input.customerPhone.trim(),
    customerEmail: input.customerEmail?.trim() || '',
    customerAddress: input.customerAddress?.trim() || '',
    landmark: input.landmark?.trim() || '',
    fulfillmentType: input.fulfillmentType,
    paymentMethod: input.paymentMethod,
    paymentStatus: 'unpaid',
    notes: input.notes?.trim() || '',
    status: 'pending',
    subtotalAmount,
    deliveryFee,
    totalAmount,
    saleId: null,
    trackingToken,
    statusHistory: initialHistory,
    items: orderItems,
    createdAt: now,
    updatedAt: now,
  };

  demoState.orders.unshift(order);
  if (input.idempotencyKey) {
    DEMO_ORDER_IDEMPOTENCY.set(input.idempotencyKey, order.id);
  }
  demoState.reminders.unshift({
    id: makeId('rem'),
    businessId: DEMO_BIZ_ID,
    title: `New online order ${orderCode} (₹${totalAmount.toLocaleString('en-IN')}) from ${order.customerName}`,
    category: 'General',
    dueDate: now.slice(0, 10),
    dueTime: now.slice(11, 16),
    isCompleted: false,
    source: 'manual',
    createdAt: now,
  });

  persistDemoStateToDisk();
  return order;
}

export function demoFetchPublicStorefrontOrderStatus(
  slug: string,
  orderCode: string,
  phone?: string,
  token?: string
) {
  const cleanSlug = slug.trim().toLowerCase();
  const cardSlug = (demoState.businessCard.publicSlug || '').trim().toLowerCase();
  const bizSlug = (demoState.business.slug || '').trim().toLowerCase();
  if (!demoState.businessCard.isPublished) return null;
  if (!cleanSlug || (cardSlug !== cleanSlug && bizSlug !== cleanSlug)) return null;

  const cleanCode = orderCode.trim().toUpperCase();
  const phoneDigits = String(phone || '').replace(/\D/g, '');
  const cleanToken = String(token || '').trim();
  if (!cleanCode || (!cleanToken && phoneDigits.length < 4)) return null;

  const order = (demoState.orders || []).find((o) => {
    if (o.orderCode.toUpperCase() !== cleanCode) return false;
    if (cleanToken && o.trackingToken) {
      const a = crypto.createHash('sha256').update(cleanToken, 'utf8').digest();
      const b = crypto.createHash('sha256').update(o.trackingToken, 'utf8').digest();
      return crypto.timingSafeEqual(a, b);
    }
    const storedDigits = o.customerPhone.replace(/\D/g, '');
    return (
      storedDigits === phoneDigits ||
      (phoneDigits.length >= 4 && storedDigits.endsWith(phoneDigits.slice(-4)))
    );
  });
  if (!order) return null;

  const normalizedStatus = (
    String(order.status || '').trim().toLowerCase() === 'confirmed' ? 'accepted' : order.status
  ) as StorefrontOrderStatus;

  return {
    orderCode: order.orderCode,
    status: normalizedStatus,
    fulfillmentType: order.fulfillmentType,
    paymentMethod: order.paymentMethod,
    paymentStatus: order.paymentStatus || 'unpaid',
    subtotalAmount: order.subtotalAmount ?? order.totalAmount,
    deliveryFee: order.deliveryFee ?? 0,
    totalAmount: order.totalAmount,
    customerAddress: order.customerAddress || '',
    landmark: order.landmark || '',
    deliveredAt: order.deliveredAt || null,
    statusHistory: Array.isArray(order.statusHistory) ? order.statusHistory : [],
    items: order.items.map((i) => ({
      productName: i.productName,
      imageUrl: i.imageUrl || '',
      quantity: i.quantity,
      unit: i.unit,
      unitPrice: i.unitPrice,
      lineTotal: i.lineTotal,
    })),
    createdAt: order.createdAt,
    updatedAt: order.updatedAt,
    shopName: demoState.business.name,
    shopPhone: demoState.businessCard.contactNumber || demoState.business.phone,
    shopWhatsapp: demoState.businessCard.whatsappNumber || demoState.business.whatsappNumber || '',
  };
}

export function demoUpdateOrderStatus(
  orderId: string,
  statusInput: StorefrontOrderStatus,
  note?: string
): BusinessWorkspaceSnapshot | null {
  if (!demoState.orders) demoState.orders = [];
  const order = demoState.orders.find((o) => o.id === orderId);
  if (!order) return null;
  const status = (
    String(statusInput).trim().toLowerCase() === 'confirmed' ? 'accepted' : statusInput
  ) as StorefrontOrderStatus;
  const rawCurrent = String(order.status || '').trim().toLowerCase();
  const currentStatus = (rawCurrent === 'confirmed' ? 'accepted' : rawCurrent) as StorefrontOrderStatus;
  if (currentStatus === status) return getDemoWorkspaceSnapshot();
  if (isTerminalOrderStatus(currentStatus)) {
    throw new Error(`Order ${order.orderCode} is already finalized (${order.status}).`);
  }
  const fulfillmentType = order.fulfillmentType === 'delivery' ? 'delivery' : 'pickup';
  if (status === 'out_for_delivery' && fulfillmentType === 'pickup') {
    throw new Error(`Order ${order.orderCode} is a pickup order and cannot be marked out for delivery.`);
  }
  if (status === 'delivered' && fulfillmentType === 'pickup') {
    throw new Error(
      `Order ${order.orderCode} is a store pickup order and should be marked completed when picked up.`
    );
  }
  if (!canTransitionOrderStatus(currentStatus, status, fulfillmentType)) {
    throw new Error(`Cannot transition order ${order.orderCode} from ${currentStatus} to ${status}.`);
  }

  const now = new Date().toISOString();
  const cleanNote = note?.trim() || undefined;
  const actorName = demoState.business.ownerName || 'Shopkeeper';
  order.status = status;
  order.updatedAt = now;
  if (status === 'delivered') {
    order.deliveredAt = now;
    order.deliveredBy = DEMO_USER_ID;
    order.deliveredByName = actorName;
  }
  order.statusHistory = [
    ...(Array.isArray(order.statusHistory) ? order.statusHistory : []),
    {
      status,
      ...(cleanNote ? { note: cleanNote } : {}),
      changedAt: now,
      actor: 'shopkeeper',
      actorName,
    },
  ];

  if (status === 'rejected' || status === 'cancelled') {
    for (const oi of order.items) {
      if (oi.productId) {
        const prod = demoState.products.find((p) => p.id === oi.productId);
        if (prod) {
          prod.availableStock = roundQty(prod.availableStock + oi.quantity);
          prod.updatedAt = now;
          demoState.stockMovements.unshift({
            id: makeId('sm'),
            businessId: DEMO_BIZ_ID,
            productId: prod.id,
            productName: prod.name,
            movementType: 'adjustment',
            quantityDelta: oi.quantity,
            balanceAfter: prod.availableStock,
            referenceType: 'storefront_order_restored',
            referenceId: order.id,
            note: `Restored stock from ${status} order ${order.orderCode}`,
            createdAt: now,
          });
        }
      }
    }
  } else if ((status === 'completed' || status === 'delivered') && !order.saleId) {
    order.paymentStatus = 'paid';
    const existingSale = demoState.sales.find(
      (s) => s.notes?.includes(`Online Storefront Order ${order.orderCode}`)
    );
    if (existingSale) {
      order.saleId = existingSale.id;
    } else {
      // Convert completed storefront order to a verified Sale & Cash/Counter Payment WITHOUT double-deducting stock
      const cust = demoFindOrCreateCustomer(order.customerName, order.customerPhone);
      const saleId = makeId('sale');
      const existingInvoices = new Set(demoState.sales.map((s) => s.invoiceNumber));
      let invoiceNumber = `VV-ORD-${order.orderCode.replace(/^ORD-/, '')}`;
      if (existingInvoices.has(invoiceNumber)) {
        const yr = new Date().getFullYear();
        let seq = demoState.sales.length + 1;
        while (existingInvoices.has(`VV-ORD-${yr}-${String(seq).padStart(4, '0')}`)) {
          seq += 1;
        }
        invoiceNumber = `VV-ORD-${yr}-${String(seq).padStart(4, '0')}`;
      }
      const saleItems: SaleItemRecord[] = order.items.map((oi) => {
        const prod = demoState.products.find((p) => p.id === oi.productId);
        return {
          id: makeId('si'),
          saleId,
          productId: oi.productId || null,
          productName: oi.productName,
          quantity: oi.quantity,
          returnedQuantity: 0,
          unit: oi.unit,
          unitPrice: oi.unitPrice,
          costPriceSnapshot: prod?.purchasePrice || 0,
          discountAmount: 0,
          lineTotal: oi.lineTotal,
        };
      });
      const sale: SaleRecord = {
        id: saleId,
        businessId: DEMO_BIZ_ID,
        customerId: cust.id,
        customerName: cust.name,
        invoiceNumber,
        saleDate: now.slice(0, 10),
        grossAmount: order.totalAmount,
        discountAmount: 0,
        taxAmount: 0,
        netAmount: order.totalAmount,
        paidAmount: order.totalAmount,
        paymentMode: 'Cash',
        status: 'completed',
        source: 'manual',
        notes: `Online Storefront Order ${order.orderCode} (${order.paymentMethod.replace(/_/g, ' ')})`,
        items: saleItems,
        createdAt: now,
      };
      demoState.sales.unshift(sale);
      demoState.payments.unshift({
        id: makeId('pay'),
        businessId: DEMO_BIZ_ID,
        customerId: cust.id,
        customerName: cust.name,
        saleId,
        invoiceNumber,
        paymentDirection: 'incoming',
        amount: order.totalAmount,
        paymentMode: 'Cash',
        paymentDate: now.slice(0, 10),
        referenceNumber: order.orderCode,
        note: `Settlement for Online Order ${order.orderCode}`,
        source: 'manual',
        createdAt: now,
      });
      order.saleId = saleId;
    }
  }

  demoState.auditLogs.unshift({
    id: makeId('aud'),
    businessId: DEMO_BIZ_ID,
    entityType: 'storefront_order',
    entityId: order.id,
    action: `order.${status}`,
    afterData: { orderCode: order.orderCode, status, note: cleanNote },
    createdAt: now,
  });

  persistDemoStateToDisk();
  return getDemoWorkspaceSnapshot();
}

export function demoListNotifications(options: {
  status?: 'all' | 'unread' | 'read';
  category?: string;
  search?: string;
  since?: string;
  limit?: number;
} = {}): { notifications: AppNotificationRecord[]; unreadCount: number } {
  if (!Array.isArray(demoState.appNotifications)) demoState.appNotifications = [];
  const allForBiz = demoState.appNotifications.filter(
    (n) => n.businessId === DEMO_BIZ_ID && n.userId === DEMO_USER_ID
  );
  const unreadCount = allForBiz.filter((n) => !n.isRead).length;
  let filtered = [...allForBiz];
  if (options.status === 'unread') filtered = filtered.filter((n) => !n.isRead);
  else if (options.status === 'read') filtered = filtered.filter((n) => n.isRead);
  if (options.category && options.category !== 'all') {
    filtered = filtered.filter((n) => n.category === options.category);
  }
  if (options.since) {
    filtered = filtered.filter((n) => n.createdAt > options.since!);
  }
  const search = (options.search || '').trim().toLowerCase();
  if (search) {
    filtered = filtered.filter(
      (n) =>
        n.title.toLowerCase().includes(search) ||
        n.description.toLowerCase().includes(search) ||
        n.category.toLowerCase().includes(search)
    );
  }
  filtered.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const limit = Math.max(1, Math.min(200, Number(options.limit || 100)));
  return {
    notifications: filtered.slice(0, limit),
    unreadCount,
  };
}

export function demoCreateNotification(input: {
  businessId?: string;
  userId?: string;
  eventType: string;
  eventKey: string;
  category: NotificationCategory;
  title: string;
  description: string;
  relatedRecordId?: string | null;
  relatedRecordType?: string | null;
  targetModule: AppModuleId;
  priority: NotificationPriority;
  deliveryStatus?: NotificationDeliveryStatus;
  metadata?: Record<string, unknown>;
}): { notification: AppNotificationRecord; created: boolean } {
  if (!Array.isArray(demoState.appNotifications)) demoState.appNotifications = [];
  const bizId = input.businessId || DEMO_BIZ_ID;
  const userId = input.userId || DEMO_USER_ID;
  const existing = demoState.appNotifications.find(
    (n) => n.businessId === bizId && n.userId === userId && n.eventKey === input.eventKey
  );
  if (existing) {
    return { notification: existing, created: false };
  }
  const now = new Date().toISOString();
  const record: AppNotificationRecord = {
    id: makeId('notif'),
    userId,
    businessId: bizId,
    eventType: input.eventType,
    eventKey: input.eventKey,
    category: input.category,
    title: input.title,
    description: input.description,
    relatedRecordId: input.relatedRecordId ?? null,
    relatedRecordType: input.relatedRecordType ?? null,
    targetModule: input.targetModule,
    priority: input.priority,
    isRead: false,
    createdAt: now,
    readAt: null,
    deliveryStatus: input.deliveryStatus || 'in_app',
    metadata: input.metadata || {},
  };
  demoState.appNotifications.unshift(record);
  if (demoState.appNotifications.length > 500) {
    demoState.appNotifications = demoState.appNotifications.slice(0, 500);
  }
  persistDemoStateToDisk();
  return { notification: record, created: true };
}

export function demoUpdateNotificationDeliveryStatus(
  notificationId: string,
  status: NotificationDeliveryStatus
): void {
  if (!Array.isArray(demoState.appNotifications)) return;
  const found = demoState.appNotifications.find((n) => n.id === notificationId);
  if (found) {
    found.deliveryStatus = status;
    persistDemoStateToDisk();
  }
}

export function demoMarkNotificationRead(notificationId: string): AppNotificationRecord | null {
  if (!Array.isArray(demoState.appNotifications)) return null;
  const found = demoState.appNotifications.find(
    (n) => n.id === notificationId && n.businessId === DEMO_BIZ_ID && n.userId === DEMO_USER_ID
  );
  if (!found) return null;
  if (!found.isRead) {
    found.isRead = true;
    found.readAt = new Date().toISOString();
    persistDemoStateToDisk();
  }
  return found;
}

export function demoMarkAllNotificationsRead(): { updatedCount: number } {
  if (!Array.isArray(demoState.appNotifications)) return { updatedCount: 0 };
  const now = new Date().toISOString();
  let updatedCount = 0;
  for (const n of demoState.appNotifications) {
    if (n.businessId === DEMO_BIZ_ID && n.userId === DEMO_USER_ID && !n.isRead) {
      n.isRead = true;
      n.readAt = now;
      updatedCount += 1;
    }
  }
  if (updatedCount > 0) persistDemoStateToDisk();
  return { updatedCount };
}

export function demoDeleteNotification(notificationId: string): boolean {
  if (!Array.isArray(demoState.appNotifications)) return false;
  const before = demoState.appNotifications.length;
  demoState.appNotifications = demoState.appNotifications.filter(
    (n) => !(n.id === notificationId && n.businessId === DEMO_BIZ_ID && n.userId === DEMO_USER_ID)
  );
  const changed = demoState.appNotifications.length !== before;
  if (changed) persistDemoStateToDisk();
  return changed;
}

export function demoGetNotificationPreferences(): NotificationPreferences {
  if (!demoState.notificationPreferences) {
    demoState.notificationPreferences = buildDefaultNotificationPreferences(DEMO_USER_ID, DEMO_BIZ_ID);
  }
  return normalizeNotificationPreferences(demoState.notificationPreferences, DEMO_USER_ID, DEMO_BIZ_ID);
}

export function demoUpsertNotificationPreferences(
  patch: Partial<NotificationPreferences>
): NotificationPreferences {
  const current = demoGetNotificationPreferences();
  const merged = normalizeNotificationPreferences(
    {
      ...current,
      ...patch,
      soundCategories: { ...current.soundCategories, ...(patch.soundCategories || {}) },
      categoryToggles: { ...current.categoryToggles, ...(patch.categoryToggles || {}) },
      updatedAt: new Date().toISOString(),
    },
    DEMO_USER_ID,
    DEMO_BIZ_ID
  );
  demoState.notificationPreferences = merged;
  persistDemoStateToDisk();
  return merged;
}

