import type * as pgDb from '../db.ts';

export type DatabaseBackend = 'postgres' | 'mongodb';

export class DatabaseBackendConfigError extends Error {
  statusCode = 503;
  code = 'INVALID_DB_BACKEND';
  constructor(rawValue: string) {
    super(
      `Invalid DB_BACKEND value "${rawValue}". Expected "postgres" or "mongodb" (or leave unset to default to "postgres").`
    );
    this.name = 'DatabaseBackendConfigError';
  }
}

export function resolveDatabaseBackend(rawValue: string | undefined = process.env.DB_BACKEND): DatabaseBackend {
  const normalized = (rawValue || '').trim().toLowerCase();
  if (!normalized || normalized === 'postgres' || normalized === 'postgresql') {
    return 'postgres';
  }
  if (normalized === 'mongodb' || normalized === 'mongo') {
    return 'mongodb';
  }
  throw new DatabaseBackendConfigError(rawValue || '');
}

export function getDatabaseBackendSafe(rawValue: string | undefined = process.env.DB_BACKEND): {
  backend: DatabaseBackend;
  error?: DatabaseBackendConfigError;
} {
  try {
    return { backend: resolveDatabaseBackend(rawValue) };
  } catch (err) {
    return {
      backend: 'postgres',
      error:
        err instanceof DatabaseBackendConfigError
          ? err
          : new DatabaseBackendConfigError(String(rawValue || '')),
    };
  }
}

export interface DbRepository {
  dbCompleteBusinessSetup: typeof pgDb.dbCompleteBusinessSetup;
  ensureUserBusiness: typeof pgDb.ensureUserBusiness;
  fetchWorkspaceSnapshot: typeof pgDb.fetchWorkspaceSnapshot;
  dbUpdateBusiness: typeof pgDb.dbUpdateBusiness;
  dbCreateSale: typeof pgDb.dbCreateSale;
  dbCancelSale: typeof pgDb.dbCancelSale;
  dbRecordSalesReturn: typeof pgDb.dbRecordSalesReturn;
  dbCreateExpense: typeof pgDb.dbCreateExpense;
  dbDeleteExpense: typeof pgDb.dbDeleteExpense;
  dbUpsertCustomer: typeof pgDb.dbUpsertCustomer;
  dbRecordCredit: typeof pgDb.dbRecordCredit;
  dbRecordPayment: typeof pgDb.dbRecordPayment;
  dbUpsertProduct: typeof pgDb.dbUpsertProduct;
  dbAdjustStock: typeof pgDb.dbAdjustStock;
  dbSetProductActive: typeof pgDb.dbSetProductActive;
  dbDeleteProduct: typeof pgDb.dbDeleteProduct;
  dbApplyAccountingFix: typeof pgDb.dbApplyAccountingFix;
  dbCreateReminder: typeof pgDb.dbCreateReminder;
  dbToggleReminder: typeof pgDb.dbToggleReminder;
  dbDeleteReminder: typeof pgDb.dbDeleteReminder;
  dbUpsertBusinessCard: typeof pgDb.dbUpsertBusinessCard;
  dbCreateFeedback: typeof pgDb.dbCreateFeedback;
  dbCreateIssueReport: typeof pgDb.dbCreateIssueReport;
  dbListAllSupportTickets: typeof pgDb.dbListAllSupportTickets;
  dbUpdateSupportTicket: typeof pgDb.dbUpdateSupportTicket;
  dbFetchPublicStorefront: typeof pgDb.dbFetchPublicStorefront;
  dbFetchOwnerStorefrontPreview: typeof pgDb.dbFetchOwnerStorefrontPreview;
  dbUpdateReminder: typeof pgDb.dbUpdateReminder;
  dbBulkImportProducts: typeof pgDb.dbBulkImportProducts;
  dbFindProductByBarcode: typeof pgDb.dbFindProductByBarcode;
  dbListConversations: typeof pgDb.dbListConversations;
  dbCreateConversation: typeof pgDb.dbCreateConversation;
  dbAppendConversationTurn: typeof pgDb.dbAppendConversationTurn;
  dbRenameConversation: typeof pgDb.dbRenameConversation;
  dbDeleteConversation: typeof pgDb.dbDeleteConversation;
  dbClearAllConversations: typeof pgDb.dbClearAllConversations;
  dbCreatePublicStorefrontOrder: typeof pgDb.dbCreatePublicStorefrontOrder;
  dbFetchPublicStorefrontOrderStatus: typeof pgDb.dbFetchPublicStorefrontOrderStatus;
  dbListOrders: typeof pgDb.dbListOrders;
  dbFetchOrderById: typeof pgDb.dbFetchOrderById;
  dbUpdateOrderStatus: typeof pgDb.dbUpdateOrderStatus;
  dbSavePushSubscription: typeof pgDb.dbSavePushSubscription;
  dbRemovePushSubscription: typeof pgDb.dbRemovePushSubscription;
  dbListPushSubscriptionsForBusiness: typeof pgDb.dbListPushSubscriptionsForBusiness;
  dbListPushSubscriptionDevices: typeof pgDb.dbListPushSubscriptionDevices;
  dbRemovePushSubscriptionById: typeof pgDb.dbRemovePushSubscriptionById;
  dbListBusinessRecipientUserIds: typeof pgDb.dbListBusinessRecipientUserIds;
  dbListNotifications: typeof pgDb.dbListNotifications;
  dbCreateNotification: typeof pgDb.dbCreateNotification;
  dbUpdateNotificationDeliveryStatus: typeof pgDb.dbUpdateNotificationDeliveryStatus;
  dbMarkNotificationRead: typeof pgDb.dbMarkNotificationRead;
  dbMarkAllNotificationsRead: typeof pgDb.dbMarkAllNotificationsRead;
  dbDeleteNotification: typeof pgDb.dbDeleteNotification;
  dbGetNotificationPreferencesForRecipient: typeof pgDb.dbGetNotificationPreferencesForRecipient;
  dbGetNotificationPreferences: typeof pgDb.dbGetNotificationPreferences;
  dbUpsertNotificationPreferences: typeof pgDb.dbUpsertNotificationPreferences;
  dbListDuePushJobs: typeof pgDb.dbListDuePushJobs;
  dbListProductsForBusiness: typeof pgDb.dbListProductsForBusiness;
}
