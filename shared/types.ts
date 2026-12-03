export type LanguageCode = 'en' | 'hi' | 'mr' | 'gu' | 'kn' | 'te' | 'ta' | 'hinglish';

export type PaymentMode = 'Cash' | 'UPI' | 'Udhaar' | 'Mixed';

export interface BusinessProfile {
  id: string;
  ownerId: string;
  name: string;
  ownerName: string;
  businessType: string;
  location: string;
  phone: string;
  whatsappNumber?: string;
  address: string;
  preferredLanguage: LanguageCode;
  currency: string;
  gstRegistered: boolean;
  gstin?: string;
  logoUrl?: string;
  slug: string;
}

export interface CustomerRecord {
  id: string;
  businessId: string;
  name: string;
  phone: string;
  address: string;
  notes: string;
  totalCredit: number;
  totalPaid: number;
  totalAdjustments: number;
  outstandingBalance: number;
  createdAt: string;
  updatedAt: string;
}

export type ProductImageSource = 'uploaded' | 'library' | 'ai_illustration' | 'placeholder';

export interface ProductRecord {
  id: string;
  businessId: string;
  name: string;
  brand?: string;
  sku?: string;
  barcode?: string;
  aliases: string[];
  category: string;
  unit: string;
  purchasePrice: number;
  sellingPrice: number;
  originalPrice?: number;
  openingStock: number;
  availableStock: number;
  minStockLevel: number;
  isActive: boolean;
  description?: string;
  imageUrl?: string;
  imageSource?: ProductImageSource;
  additionalImages?: string[];
  showInStorefront?: boolean;
  availableForOrdering?: boolean;
  updatedAt: string;
}

export interface SaleItemRecord {
  id: string;
  saleId: string;
  productId?: string | null;
  productName: string;
  quantity: number;
  returnedQuantity: number;
  unit: string;
  unitPrice: number;
  costPriceSnapshot: number;
  discountAmount: number;
  lineTotal: number;
}

export interface SaleRecord {
  id: string;
  businessId: string;
  customerId?: string | null;
  customerName?: string;
  invoiceNumber: string;
  saleDate: string;
  grossAmount: number;
  discountAmount: number;
  taxAmount: number;
  netAmount: number;
  paidAmount: number;
  paymentMode: PaymentMode;
  status: 'completed' | 'cancelled' | 'returned';
  source: 'voice' | 'manual';
  voiceTranscript?: string;
  notes: string;
  items: SaleItemRecord[];
  createdAt: string;
}

export interface ExpenseRecord {
  id: string;
  businessId: string;
  title: string;
  category: string;
  expenseDate: string;
  amount: number;
  paymentMode: 'Cash' | 'UPI' | 'Bank';
  notes: string;
  source: 'voice' | 'manual';
  voiceTranscript?: string;
  status: 'active' | 'cancelled';
  createdAt: string;
}

export interface CreditTransactionRecord {
  id: string;
  businessId: string;
  customerId: string;
  customerName?: string;
  saleId?: string | null;
  entryType: 'credit_given' | 'adjustment';
  amount: number;
  transactionDate: string;
  note: string;
  source: 'voice' | 'manual';
  createdAt: string;
}

export interface PaymentRecord {
  id: string;
  businessId: string;
  customerId?: string | null;
  customerName?: string;
  saleId?: string | null;
  invoiceNumber?: string;
  paymentDirection: 'incoming' | 'outgoing_refund';
  amount: number;
  paymentMode: 'Cash' | 'UPI' | 'Bank';
  paymentDate: string;
  referenceNumber: string;
  note: string;
  source: 'voice' | 'manual';
  createdAt: string;
}

export interface SalesReturnRecord {
  id: string;
  businessId: string;
  saleId: string;
  invoiceNumber?: string;
  saleItemId?: string | null;
  productId?: string | null;
  productName?: string;
  customerId?: string | null;
  returnedQuantity: number;
  returnAmount: number;
  refundMode: 'Cash' | 'UPI' | 'CreditAdjustment';
  reason: string;
  returnDate: string;
  createdAt: string;
}

export interface StockMovementRecord {
  id: string;
  businessId: string;
  productId: string;
  productName?: string;
  movementType: 'opening' | 'purchase' | 'sale' | 'sales_return' | 'adjustment';
  quantityDelta: number;
  balanceAfter: number;
  referenceType?: string;
  referenceId?: string;
  note: string;
  createdAt: string;
}

export interface BusinessReminderRecord {
  id: string;
  businessId: string;
  title: string;
  category: 'Payment' | 'Supplier' | 'Stock' | 'General';
  dueDate: string;
  dueTime?: string;
  customerId?: string | null;
  isCompleted: boolean;
  source: 'voice' | 'manual';
  createdAt: string;
}

export interface BusinessCardRecord {
  id?: string;
  businessId: string;
  templateId: 'golden-3d' | 'saffron-classic' | 'charcoal-amber';
  primaryColor: string;
  accentColor: string;
  tagline: string;
  description: string;
  openingHours: string;
  address: string;
  contactNumber: string;
  whatsappNumber?: string;
  shopkeeperName?: string;
  logoUrl?: string;
  coverImageUrl?: string;
  websiteUrl: string;
  instagramUrl?: string;
  facebookUrl?: string;
  categories: string[];
  isPublished: boolean;
  isTemporarilyUnavailable?: boolean;
  deliveryFee?: number;
  publicSlug: string;
  allowPickup?: boolean;
  allowDelivery?: boolean;
}

export interface AiMessageRecord {
  id: string;
  conversationId: string;
  role: 'user' | 'assistant';
  content: string;
  detectedLanguage?: LanguageCode;
  languageMode?: 'auto' | 'manual';
  createdAt: string;
}

export interface AiConversationRecord {
  id: string;
  businessId: string;
  title: string;
  messages: AiMessageRecord[];
  createdAt: string;
  updatedAt: string;
}

export type StorefrontOrderStatus =
  | 'pending'
  | 'accepted'
  | 'preparing'
  | 'ready'
  | 'out_for_delivery'
  | 'delivered'
  | 'completed'
  | 'rejected'
  | 'cancelled';

export interface StorefrontOrderStatusHistoryEntry {
  status: StorefrontOrderStatus;
  note?: string;
  changedAt: string;
  actor?: string;
  actorName?: string;
}

export interface StorefrontOrderItemRecord {
  id: string;
  orderId: string;
  productId?: string | null;
  productName: string;
  imageUrl?: string;
  quantity: number;
  unit: string;
  unitPrice: number;
  lineTotal: number;
}

export interface StorefrontOrderRecord {
  id: string;
  businessId: string;
  orderCode: string;
  customerName: string;
  customerPhone: string;
  customerEmail?: string;
  customerAddress?: string;
  landmark?: string;
  fulfillmentType: 'pickup' | 'delivery';
  paymentMethod: 'cash_on_pickup' | 'pay_at_store' | 'cash_on_delivery';
  paymentStatus?: 'unpaid' | 'pending' | 'paid' | 'refunded';
  notes?: string;
  status: StorefrontOrderStatus;
  subtotalAmount?: number;
  deliveryFee?: number;
  totalAmount: number;
  saleId?: string | null;
  trackingToken?: string;
  deliveredAt?: string | null;
  deliveredBy?: string | null;
  deliveredByName?: string | null;
  statusHistory?: StorefrontOrderStatusHistoryEntry[];
  items: StorefrontOrderItemRecord[];
  createdAt: string;
  updatedAt: string;
}

export interface BulkProductImportRow {
  name: string;
  brand?: string;
  sku?: string;
  barcode?: string;
  category?: string;
  unit?: string;
  purchasePrice?: number;
  sellingPrice?: number;
  quantity: number;
  minStockLevel?: number;
  description?: string;
  showInStorefront?: boolean;
}

export interface BulkImportResult {
  importedCount: number;
  updatedCount: number;
  skippedCount: number;
  errors: Array<{ rowIndex: number; name: string; error: string }>;
}

export interface ParsedBillResult {
  supplierName?: string;
  billDate?: string;
  items: BulkProductImportRow[];
  notes?: string;
}

export interface FeedbackRequestRecord {
  id: string;
  businessId: string;
  userId: string;
  referenceCode?: string;
  category?: string;
  priority?: 'low' | 'medium' | 'high';
  title: string;
  description: string;
  status: 'Submitted' | 'Under Review' | 'In Progress' | 'Resolved';
  adminResponse?: string | null;
  internalNote?: string | null;
  businessName?: string;
  userEmail?: string;
  createdAt: string;
}

export interface IssueReportRecord {
  id: string;
  businessId: string;
  userId: string;
  referenceCode?: string;
  title: string;
  severity: 'low' | 'medium' | 'high';
  description: string;
  status: 'Submitted' | 'Under Review' | 'In Progress' | 'Resolved';
  adminResponse?: string | null;
  internalNote?: string | null;
  businessName?: string;
  userEmail?: string;
  createdAt: string;
}

export interface SupportTicketItem {
  kind: 'feedback' | 'issue';
  id: string;
  referenceCode: string;
  businessId: string;
  businessName: string;
  userId: string;
  userEmail: string;
  category: string;
  priority: 'low' | 'medium' | 'high';
  title: string;
  description: string;
  status: 'Submitted' | 'Under Review' | 'In Progress' | 'Resolved';
  adminResponse?: string | null;
  internalNote?: string | null;
  createdAt: string;
}

export interface AuditLogRecord {
  id: string;
  businessId: string;
  entityType: string;
  entityId?: string | null;
  action: string;
  beforeData?: unknown;
  afterData?: unknown;
  createdAt: string;
}

export interface AccountingIssue {
  id: string;
  severity: 'high' | 'medium' | 'low';
  issueType:
    | 'incorrect_total'
    | 'duplicate_transaction'
    | 'missing_payment'
    | 'customer_balance_mismatch'
    | 'stock_mismatch'
    | 'incomplete_cost_data';
  entityType: 'sale' | 'expense' | 'customer' | 'product' | 'payment';
  entityId: string;
  referenceLabel: string;
  description: string;
  expectedValue?: string;
  actualValue?: string;
  suggestedAction: string;
  canAutoFix: boolean;
}

export interface BusinessHealthBreakdown {
  overallScore: number;
  grade: 'Strong' | 'Steady' | 'Needs Attention' | 'Insufficient Data';
  hasEnoughData: boolean;
  factors: {
    key: string;
    label: string;
    weight: number;
    score: number;
    maxScore: number;
    explanation: string;
  }[];
  methodologyNote: string;
}

export interface CashFlowForecastResult {
  hasEnoughData: boolean;
  currentRecordedCashInflow: number;
  currentRecordedCashOutflow: number;
  estimatedCashBalance: number;
  pendingReceivables: number;
  avgDailyInflow: number;
  avgDailyOutflow: number;
  projected30DayNetCash: number;
  projected30DayEndBalance: number;
  assumptions: string[];
}

export interface StockDemandEstimate {
  productId: string;
  productName: string;
  unit: string;
  availableStock: number;
  minStockLevel: number;
  unitsSoldInWindow: number;
  avgDailyUsage: number;
  estimatedDaysRemaining: number | null;
  estimatedStockoutDate: string | null;
  suggestedReorderQty: number;
}

export interface ProfitLossSummary {
  grossSales: number;
  salesReturns: number;
  discounts: number;
  netSales: number;
  costOfGoodsSold: number;
  grossProfit: number;
  operatingExpenses: number;
  netProfit: number;
  grossMarginPct: number;
  netMarginPct: number;
  isEstimated: boolean;
  missingCostItemCount: number;
}

export interface AuthorizedBusinessSummary {
  id: string;
  name: string;
  businessType: string;
  role: string;
}

export interface BusinessWorkspaceSnapshot {
  mode: 'supabase' | 'demo';
  business: BusinessProfile;
  authorizedBusinesses?: AuthorizedBusinessSummary[];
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
  pnl: ProfitLossSummary;
  todayMetrics: {
    sales: number;
    expenses: number;
    profit: number;
    cashCollected: number;
    upiCollected: number;
    creditIssued: number;
  };
  pendingUdhaarTotal: number;
  lowStockProducts: ProductRecord[];
  healthScore: BusinessHealthBreakdown;
  cashFlowForecast: CashFlowForecastResult;
  stockPredictions: StockDemandEstimate[];
  accountingIssues: AccountingIssue[];
}

export type VoiceIntent =
  | 'RECORD_SALE'
  | 'RECORD_EXPENSE'
  | 'RECORD_UDHAAR_GIVE'
  | 'RECORD_UDHAAR_PAYMENT'
  | 'UPDATE_INVENTORY'
  | 'CREATE_REMINDER'
  | 'QUERY_REPORT'
  | 'UNKNOWN';

export interface ParsedVoiceCommand {
  intent: VoiceIntent;
  itemName?: string;
  quantity?: number;
  unit?: string;
  unitPrice?: number;
  amount?: number;
  discountAmount?: number;
  paidAmount?: number;
  creditAmount?: number;
  paymentMode?: PaymentMode;
  customerName?: string;
  title?: string;
  category?: string;
  stockOperation?: 'add' | 'set' | 'subtract';
  reminderDate?: string;
  reminderTime?: string;
  reminderCategory?: 'Payment' | 'Supplier' | 'Stock' | 'General';
  needsClarification?: boolean;
  clarificationQuestion?: string;
  detectedLanguage: LanguageCode;
  replyText: string;
}

export interface VoiceActionResult {
  intent: VoiceIntent;
  transcript: string;
  replyText: string;
  language: LanguageCode;
  actionSummary: string;
  undoToken?: string;
  queryReport?: {
    salesToday: number;
    expensesToday: number;
    profitToday: number;
    pendingUdhaar: number;
    lowStockItems: string[];
  };
}

export interface PublicStorefrontPayload {
  business: {
    name: string;
    ownerName?: string;
    businessType: string;
    location: string;
    phone: string;
    whatsappNumber?: string;
    address: string;
    logoUrl?: string;
    slug: string;
  };
  card: BusinessCardRecord;
  onlinePaymentConfigured?: boolean;
  products: {
    id: string;
    name: string;
    brand?: string;
    description?: string;
    imageUrl?: string;
    imageSource?: 'uploaded' | 'library' | 'ai_illustration' | 'placeholder';
    additionalImages?: string[];
    category: string;
    unit: string;
    sellingPrice: number;
    originalPrice?: number;
    availableStock: number;
    inStock: boolean;
    availableForOrdering?: boolean;
  }[];
}

export interface PublicStorefrontUnavailablePayload {
  unavailable: true;
  business: {
    name: string;
    ownerName?: string;
    phone: string;
    whatsappNumber?: string;
    logoUrl?: string;
    openingHours?: string;
    address?: string;
  };
}

export interface SystemDiagnostics {
  geminiConfigured: boolean;
  speechConfigured?: boolean;
  supabaseConfigured: boolean;
  supabaseAdminConfigured: boolean;
  supabaseAuthReachable?: boolean;
  viteSupabaseAligned?: boolean;
  googleAuthEnabled?: boolean;
  emailConfirmationRequired?: boolean;
  supabaseSchemaReady: boolean;
  activeDatabaseBackend?: 'postgres' | 'mongodb';
  databaseReady?: boolean;
  mongodb?: {
    configured: boolean;
    connected: boolean;
    dbName: string;
    latencyMs?: number;
    collectionsCount?: number;
    error?: string;
  };
  adminSupportConfigured?: boolean;
  localPersistenceEnabled?: boolean;
  pushConfigured?: boolean;
  vapidPublicKeyConfigured?: boolean;
  pushStatus?: 'configured' | 'not_configured' | 'configuration_error';
  pushError?: string;
  reminderSchedulerStatus?: 'running' | 'disabled_not_configured' | 'disabled_config_error';
  serviceWorkerExpectedPath?: string;
  appUrl?: string;
  missingTables?: string[];
  schemaError?: string;
  viteHmrMode: string;
  supportedLanguages: LanguageCode[];
}

export interface AuthUserProfile {
  id: string;
  email: string;
  fullName: string;
  mobileNumber: string;
  preferredLanguage: LanguageCode;
  businessName: string;
  businessType: string;
  businessLocation: string;
  mode: 'supabase' | 'demo';
  authProvider?: 'supabase' | 'demo';
}

export type AppModuleId =
  | 'overview'
  | 'sales'
  | 'expenses'
  | 'customers'
  | 'udhaar'
  | 'inventory'
  | 'ledger'
  | 'pnl'
  | 'reports'
  | 'voice'
  | 'copilot'
  | 'insights'
  | 'error_detector'
  | 'audit'
  | 'returns'
  | 'invoices'
  | 'payments'
  | 'business_card'
  | 'storefront'
  | 'orders'
  | 'health_score'
  | 'cash_flow'
  | 'stock_prediction'
  | 'reminders'
  | 'notifications'
  | 'feedback'
  | 'profile'
  | 'settings';

export type NotificationCategory =
  | 'orders'
  | 'payments'
  | 'reminders'
  | 'inventory'
  | 'sales'
  | 'expenses'
  | 'credit'
  | 'accounting'
  | 'feedback'
  | 'ai_insights'
  | 'system';

export type NotificationPriority = 'high' | 'normal' | 'low';

export type NotificationDeliveryStatus = 'in_app' | 'push_sent' | 'push_failed';

export interface AppNotificationRecord {
  id: string;
  userId: string;
  businessId: string;
  eventType: string;
  eventKey: string;
  category: NotificationCategory;
  title: string;
  description: string;
  relatedRecordId?: string | null;
  relatedRecordType?: string | null;
  targetModule: AppModuleId;
  priority: NotificationPriority;
  isRead: boolean;
  createdAt: string;
  readAt?: string | null;
  deliveryStatus: NotificationDeliveryStatus;
  metadata?: Record<string, unknown>;
}

export interface NotificationSoundCategories {
  orders: boolean;
  payments: boolean;
  reminders: boolean;
  inventory: boolean;
}

export interface NotificationPreferences {
  userId: string;
  businessId: string;
  onboardingStatus: 'pending' | 'enabled' | 'later';
  soundEnabled: boolean;
  volume: number;
  soundCategories: NotificationSoundCategories;
  categoryToggles: Record<NotificationCategory, boolean>;
  lowStockThresholdOverride?: number | null;
  updatedAt: string;
}

export interface PushSubscriptionDevice {
  id: string;
  businessId: string;
  userId?: string | null;
  endpoint: string;
  userAgent: string;
  deviceLabel: string;
  createdAt: string;
  lastUsedAt?: string | null;
  isActive: boolean;
}

