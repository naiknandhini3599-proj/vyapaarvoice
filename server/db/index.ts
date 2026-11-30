import * as pgDb from '../db.ts';
import * as mongoDb from './mongoRepository.ts';
import {
  DatabaseBackendConfigError,
  getDatabaseBackendSafe,
  resolveDatabaseBackend,
  type DatabaseBackend,
  type DbRepository,
} from './backend.ts';
import {
  closeMongoConnection,
  isMongoConfigured,
  MongoConfigError,
  MongoUnavailableError,
} from './mongodb.ts';
import { isSupabaseAdminConfigured } from '../supabase.ts';

export {
  DatabaseBackendConfigError,
  getDatabaseBackendSafe,
  resolveDatabaseBackend,
  closeMongoConnection,
  type DatabaseBackend,
  type DbRepository,
};

export const ForbiddenBusinessError = pgDb.ForbiddenBusinessError;
export const BusinessOnboardingRequiredError = pgDb.BusinessOnboardingRequiredError;

const POSTGRES_REPOSITORY: DbRepository = {
  dbCompleteBusinessSetup: pgDb.dbCompleteBusinessSetup,
  ensureUserBusiness: pgDb.ensureUserBusiness,
  fetchWorkspaceSnapshot: pgDb.fetchWorkspaceSnapshot,
  dbUpdateBusiness: pgDb.dbUpdateBusiness,
  dbCreateSale: pgDb.dbCreateSale,
  dbCancelSale: pgDb.dbCancelSale,
  dbRecordSalesReturn: pgDb.dbRecordSalesReturn,
  dbCreateExpense: pgDb.dbCreateExpense,
  dbDeleteExpense: pgDb.dbDeleteExpense,
  dbUpsertCustomer: pgDb.dbUpsertCustomer,
  dbRecordCredit: pgDb.dbRecordCredit,
  dbRecordPayment: pgDb.dbRecordPayment,
  dbUpsertProduct: pgDb.dbUpsertProduct,
  dbAdjustStock: pgDb.dbAdjustStock,
  dbSetProductActive: pgDb.dbSetProductActive,
  dbDeleteProduct: pgDb.dbDeleteProduct,
  dbApplyAccountingFix: pgDb.dbApplyAccountingFix,
  dbCreateReminder: pgDb.dbCreateReminder,
  dbToggleReminder: pgDb.dbToggleReminder,
  dbDeleteReminder: pgDb.dbDeleteReminder,
  dbUpsertBusinessCard: pgDb.dbUpsertBusinessCard,
  dbCreateFeedback: pgDb.dbCreateFeedback,
  dbCreateIssueReport: pgDb.dbCreateIssueReport,
  dbListAllSupportTickets: pgDb.dbListAllSupportTickets,
  dbUpdateSupportTicket: pgDb.dbUpdateSupportTicket,
  dbFetchPublicStorefront: pgDb.dbFetchPublicStorefront,
  dbFetchOwnerStorefrontPreview: pgDb.dbFetchOwnerStorefrontPreview,
  dbUpdateReminder: pgDb.dbUpdateReminder,
  dbBulkImportProducts: pgDb.dbBulkImportProducts,
  dbFindProductByBarcode: pgDb.dbFindProductByBarcode,
  dbListConversations: pgDb.dbListConversations,
  dbCreateConversation: pgDb.dbCreateConversation,
  dbAppendConversationTurn: pgDb.dbAppendConversationTurn,
  dbRenameConversation: pgDb.dbRenameConversation,
  dbDeleteConversation: pgDb.dbDeleteConversation,
  dbClearAllConversations: pgDb.dbClearAllConversations,
  dbCreatePublicStorefrontOrder: pgDb.dbCreatePublicStorefrontOrder,
  dbFetchPublicStorefrontOrderStatus: pgDb.dbFetchPublicStorefrontOrderStatus,
  dbListOrders: pgDb.dbListOrders,
  dbFetchOrderById: pgDb.dbFetchOrderById,
  dbUpdateOrderStatus: pgDb.dbUpdateOrderStatus,
  dbSavePushSubscription: pgDb.dbSavePushSubscription,
  dbRemovePushSubscription: pgDb.dbRemovePushSubscription,
  dbListPushSubscriptionsForBusiness: pgDb.dbListPushSubscriptionsForBusiness,
  dbListPushSubscriptionDevices: pgDb.dbListPushSubscriptionDevices,
  dbRemovePushSubscriptionById: pgDb.dbRemovePushSubscriptionById,
  dbListBusinessRecipientUserIds: pgDb.dbListBusinessRecipientUserIds,
  dbListNotifications: pgDb.dbListNotifications,
  dbCreateNotification: pgDb.dbCreateNotification,
  dbUpdateNotificationDeliveryStatus: pgDb.dbUpdateNotificationDeliveryStatus,
  dbMarkNotificationRead: pgDb.dbMarkNotificationRead,
  dbMarkAllNotificationsRead: pgDb.dbMarkAllNotificationsRead,
  dbDeleteNotification: pgDb.dbDeleteNotification,
  dbGetNotificationPreferencesForRecipient: pgDb.dbGetNotificationPreferencesForRecipient,
  dbGetNotificationPreferences: pgDb.dbGetNotificationPreferences,
  dbUpsertNotificationPreferences: pgDb.dbUpsertNotificationPreferences,
  dbListDuePushJobs: pgDb.dbListDuePushJobs,
  dbListProductsForBusiness: pgDb.dbListProductsForBusiness,
};

const MONGO_REPOSITORY: DbRepository = {
  dbCompleteBusinessSetup: mongoDb.dbCompleteBusinessSetup,
  ensureUserBusiness: mongoDb.ensureUserBusiness,
  fetchWorkspaceSnapshot: mongoDb.fetchWorkspaceSnapshot,
  dbUpdateBusiness: mongoDb.dbUpdateBusiness,
  dbCreateSale: mongoDb.dbCreateSale,
  dbCancelSale: mongoDb.dbCancelSale,
  dbRecordSalesReturn: mongoDb.dbRecordSalesReturn,
  dbCreateExpense: mongoDb.dbCreateExpense,
  dbDeleteExpense: mongoDb.dbDeleteExpense,
  dbUpsertCustomer: mongoDb.dbUpsertCustomer,
  dbRecordCredit: mongoDb.dbRecordCredit,
  dbRecordPayment: mongoDb.dbRecordPayment,
  dbUpsertProduct: mongoDb.dbUpsertProduct,
  dbAdjustStock: mongoDb.dbAdjustStock,
  dbSetProductActive: mongoDb.dbSetProductActive,
  dbDeleteProduct: mongoDb.dbDeleteProduct,
  dbApplyAccountingFix: mongoDb.dbApplyAccountingFix,
  dbCreateReminder: mongoDb.dbCreateReminder,
  dbToggleReminder: mongoDb.dbToggleReminder,
  dbDeleteReminder: mongoDb.dbDeleteReminder,
  dbUpsertBusinessCard: mongoDb.dbUpsertBusinessCard,
  dbCreateFeedback: mongoDb.dbCreateFeedback,
  dbCreateIssueReport: mongoDb.dbCreateIssueReport,
  dbListAllSupportTickets: mongoDb.dbListAllSupportTickets,
  dbUpdateSupportTicket: mongoDb.dbUpdateSupportTicket,
  dbFetchPublicStorefront: mongoDb.dbFetchPublicStorefront,
  dbFetchOwnerStorefrontPreview: mongoDb.dbFetchOwnerStorefrontPreview,
  dbUpdateReminder: mongoDb.dbUpdateReminder,
  dbBulkImportProducts: mongoDb.dbBulkImportProducts,
  dbFindProductByBarcode: mongoDb.dbFindProductByBarcode,
  dbListConversations: mongoDb.dbListConversations,
  dbCreateConversation: mongoDb.dbCreateConversation,
  dbAppendConversationTurn: mongoDb.dbAppendConversationTurn,
  dbRenameConversation: mongoDb.dbRenameConversation,
  dbDeleteConversation: mongoDb.dbDeleteConversation,
  dbClearAllConversations: mongoDb.dbClearAllConversations,
  dbCreatePublicStorefrontOrder: mongoDb.dbCreatePublicStorefrontOrder,
  dbFetchPublicStorefrontOrderStatus: mongoDb.dbFetchPublicStorefrontOrderStatus,
  dbListOrders: mongoDb.dbListOrders,
  dbFetchOrderById: mongoDb.dbFetchOrderById,
  dbUpdateOrderStatus: mongoDb.dbUpdateOrderStatus,
  dbSavePushSubscription: mongoDb.dbSavePushSubscription,
  dbRemovePushSubscription: mongoDb.dbRemovePushSubscription,
  dbListPushSubscriptionsForBusiness: mongoDb.dbListPushSubscriptionsForBusiness,
  dbListPushSubscriptionDevices: mongoDb.dbListPushSubscriptionDevices,
  dbRemovePushSubscriptionById: mongoDb.dbRemovePushSubscriptionById,
  dbListBusinessRecipientUserIds: mongoDb.dbListBusinessRecipientUserIds,
  dbListNotifications: mongoDb.dbListNotifications,
  dbCreateNotification: mongoDb.dbCreateNotification,
  dbUpdateNotificationDeliveryStatus: mongoDb.dbUpdateNotificationDeliveryStatus,
  dbMarkNotificationRead: mongoDb.dbMarkNotificationRead,
  dbMarkAllNotificationsRead: mongoDb.dbMarkAllNotificationsRead,
  dbDeleteNotification: mongoDb.dbDeleteNotification,
  dbGetNotificationPreferencesForRecipient: mongoDb.dbGetNotificationPreferencesForRecipient,
  dbGetNotificationPreferences: mongoDb.dbGetNotificationPreferences,
  dbUpsertNotificationPreferences: mongoDb.dbUpsertNotificationPreferences,
  dbListDuePushJobs: mongoDb.dbListDuePushJobs,
  dbListProductsForBusiness: mongoDb.dbListProductsForBusiness,
};

export function getRepositoryForBackend(backend: DatabaseBackend): DbRepository {
  return backend === 'mongodb' ? MONGO_REPOSITORY : POSTGRES_REPOSITORY;
}

export function getActiveRepository(backendOverride?: DatabaseBackend): DbRepository {
  const backend = backendOverride ?? resolveDatabaseBackend();
  return getRepositoryForBackend(backend);
}

export function isActiveDatabaseConfigured(backendOverride?: DatabaseBackend): boolean {
  try {
    const backend = backendOverride ?? resolveDatabaseBackend();
    return backend === 'mongodb' ? isMongoConfigured() : isSupabaseAdminConfigured();
  } catch {
    return false;
  }
}

export function isForbiddenBusinessError(err: unknown): err is Error & { code: string; statusCode: number } {
  if (err instanceof pgDb.ForbiddenBusinessError || err instanceof mongoDb.ForbiddenBusinessError) {
    return true;
  }
  if (!err || typeof err !== 'object') return false;
  const e = err as { name?: string; code?: string };
  return e.name === 'ForbiddenBusinessError' || e.code === 'FORBIDDEN_BUSINESS_ACCESS';
}

export function isBusinessOnboardingRequiredError(
  err: unknown
): err is InstanceType<typeof pgDb.BusinessOnboardingRequiredError> {
  if (
    err instanceof pgDb.BusinessOnboardingRequiredError ||
    err instanceof mongoDb.BusinessOnboardingRequiredError
  ) {
    return true;
  }
  if (!err || typeof err !== 'object') return false;
  const e = err as { name?: string; code?: string; suggestedProfile?: unknown };
  return (
    (e.name === 'BusinessOnboardingRequiredError' || e.code === 'BUSINESS_SETUP_REQUIRED') &&
    Boolean(e.suggestedProfile)
  );
}

const MONGO_DRIVER_AVAILABILITY_ERROR_NAMES = new Set([
  'MongoServerSelectionError',
  'MongoNetworkError',
  'MongoNetworkTimeoutError',
  'MongoWaitQueueTimeoutError',
  'MongoTopologyClosedError',
  'MongoNotConnectedError',
]);

export function mapDatabaseAvailabilityError(
  err: unknown
): { statusCode: 503; code: string; message: string } | null {
  if (err instanceof DatabaseBackendConfigError) {
    return {
      statusCode: 503,
      code: err.code,
      message: err.message,
    };
  }
  if (err instanceof MongoConfigError) {
    return {
      statusCode: 503,
      code: err.code,
      message: err.message,
    };
  }
  if (err instanceof MongoUnavailableError) {
    return {
      statusCode: 503,
      code: err.code,
      message: err.message,
    };
  }

  if (err && typeof err === 'object') {
    const e = err as { name?: string; code?: string | number; message?: string };
    const msg = typeof e.message === 'string' ? e.message : '';
    if (e.name === 'MongoConfigError' || e.code === 'MONGODB_NOT_CONFIGURED') {
      return {
        statusCode: 503,
        code: 'MONGODB_NOT_CONFIGURED',
        message: msg || 'MongoDB is not configured.',
      };
    }
    if (
      e.name === 'MongoUnavailableError' ||
      e.code === 'MONGODB_UNAVAILABLE' ||
      (e.name && MONGO_DRIVER_AVAILABILITY_ERROR_NAMES.has(e.name)) ||
      /ECONNREFUSED|ENOTFOUND|ETIMEDOUT|MongoServerSelectionError|MongoNetworkError|Topology is closed|Client must be connected/i.test(
        msg
      )
    ) {
      return {
        statusCode: 503,
        code: 'MONGODB_UNAVAILABLE',
        message: msg || 'MongoDB service is temporarily unavailable.',
      };
    }
    if (/schema cache|could not find the table|relation .* does not exist/i.test(msg)) {
      return {
        statusCode: 503,
        code: 'SCHEMA_NOT_READY',
        message: msg,
      };
    }
  }
  return null;
}

export const dbCompleteBusinessSetup: DbRepository['dbCompleteBusinessSetup'] = (...args) =>
  getActiveRepository().dbCompleteBusinessSetup(...args);
export const ensureUserBusiness: DbRepository['ensureUserBusiness'] = (...args) =>
  getActiveRepository().ensureUserBusiness(...args);
export const fetchWorkspaceSnapshot: DbRepository['fetchWorkspaceSnapshot'] = (...args) =>
  getActiveRepository().fetchWorkspaceSnapshot(...args);
export const dbUpdateBusiness: DbRepository['dbUpdateBusiness'] = (...args) =>
  getActiveRepository().dbUpdateBusiness(...args);
export const dbCreateSale: DbRepository['dbCreateSale'] = (...args) =>
  getActiveRepository().dbCreateSale(...args);
export const dbCancelSale: DbRepository['dbCancelSale'] = (...args) =>
  getActiveRepository().dbCancelSale(...args);
export const dbRecordSalesReturn: DbRepository['dbRecordSalesReturn'] = (...args) =>
  getActiveRepository().dbRecordSalesReturn(...args);
export const dbCreateExpense: DbRepository['dbCreateExpense'] = (...args) =>
  getActiveRepository().dbCreateExpense(...args);
export const dbDeleteExpense: DbRepository['dbDeleteExpense'] = (...args) =>
  getActiveRepository().dbDeleteExpense(...args);
export const dbUpsertCustomer: DbRepository['dbUpsertCustomer'] = (...args) =>
  getActiveRepository().dbUpsertCustomer(...args);
export const dbRecordCredit: DbRepository['dbRecordCredit'] = (...args) =>
  getActiveRepository().dbRecordCredit(...args);
export const dbRecordPayment: DbRepository['dbRecordPayment'] = (...args) =>
  getActiveRepository().dbRecordPayment(...args);
export const dbUpsertProduct: DbRepository['dbUpsertProduct'] = (...args) =>
  getActiveRepository().dbUpsertProduct(...args);
export const dbAdjustStock: DbRepository['dbAdjustStock'] = (...args) =>
  getActiveRepository().dbAdjustStock(...args);
export const dbSetProductActive: DbRepository['dbSetProductActive'] = (...args) =>
  getActiveRepository().dbSetProductActive(...args);
export const dbDeleteProduct: DbRepository['dbDeleteProduct'] = (...args) =>
  getActiveRepository().dbDeleteProduct(...args);
export const dbApplyAccountingFix: DbRepository['dbApplyAccountingFix'] = (...args) =>
  getActiveRepository().dbApplyAccountingFix(...args);
export const dbCreateReminder: DbRepository['dbCreateReminder'] = (...args) =>
  getActiveRepository().dbCreateReminder(...args);
export const dbToggleReminder: DbRepository['dbToggleReminder'] = (...args) =>
  getActiveRepository().dbToggleReminder(...args);
export const dbDeleteReminder: DbRepository['dbDeleteReminder'] = (...args) =>
  getActiveRepository().dbDeleteReminder(...args);
export const dbUpsertBusinessCard: DbRepository['dbUpsertBusinessCard'] = (...args) =>
  getActiveRepository().dbUpsertBusinessCard(...args);
export const dbCreateFeedback: DbRepository['dbCreateFeedback'] = (...args) =>
  getActiveRepository().dbCreateFeedback(...args);
export const dbCreateIssueReport: DbRepository['dbCreateIssueReport'] = (...args) =>
  getActiveRepository().dbCreateIssueReport(...args);
export const dbListAllSupportTickets: DbRepository['dbListAllSupportTickets'] = (...args) =>
  getActiveRepository().dbListAllSupportTickets(...args);
export const dbUpdateSupportTicket: DbRepository['dbUpdateSupportTicket'] = (...args) =>
  getActiveRepository().dbUpdateSupportTicket(...args);
export const dbFetchPublicStorefront: DbRepository['dbFetchPublicStorefront'] = (...args) =>
  getActiveRepository().dbFetchPublicStorefront(...args);
export const dbFetchOwnerStorefrontPreview: DbRepository['dbFetchOwnerStorefrontPreview'] = (...args) =>
  getActiveRepository().dbFetchOwnerStorefrontPreview(...args);
export const dbUpdateReminder: DbRepository['dbUpdateReminder'] = (...args) =>
  getActiveRepository().dbUpdateReminder(...args);
export const dbBulkImportProducts: DbRepository['dbBulkImportProducts'] = (...args) =>
  getActiveRepository().dbBulkImportProducts(...args);
export const dbFindProductByBarcode: DbRepository['dbFindProductByBarcode'] = (...args) =>
  getActiveRepository().dbFindProductByBarcode(...args);
export const dbListConversations: DbRepository['dbListConversations'] = (...args) =>
  getActiveRepository().dbListConversations(...args);
export const dbCreateConversation: DbRepository['dbCreateConversation'] = (...args) =>
  getActiveRepository().dbCreateConversation(...args);
export const dbAppendConversationTurn: DbRepository['dbAppendConversationTurn'] = (...args) =>
  getActiveRepository().dbAppendConversationTurn(...args);
export const dbRenameConversation: DbRepository['dbRenameConversation'] = (...args) =>
  getActiveRepository().dbRenameConversation(...args);
export const dbDeleteConversation: DbRepository['dbDeleteConversation'] = (...args) =>
  getActiveRepository().dbDeleteConversation(...args);
export const dbClearAllConversations: DbRepository['dbClearAllConversations'] = (...args) =>
  getActiveRepository().dbClearAllConversations(...args);
export const dbCreatePublicStorefrontOrder: DbRepository['dbCreatePublicStorefrontOrder'] = (...args) =>
  getActiveRepository().dbCreatePublicStorefrontOrder(...args);
export const dbFetchPublicStorefrontOrderStatus: DbRepository['dbFetchPublicStorefrontOrderStatus'] = (...args) =>
  getActiveRepository().dbFetchPublicStorefrontOrderStatus(...args);
export const dbListOrders: DbRepository['dbListOrders'] = (...args) =>
  getActiveRepository().dbListOrders(...args);
export const dbFetchOrderById: DbRepository['dbFetchOrderById'] = (...args) =>
  getActiveRepository().dbFetchOrderById(...args);
export const dbUpdateOrderStatus: DbRepository['dbUpdateOrderStatus'] = (...args) =>
  getActiveRepository().dbUpdateOrderStatus(...args);
export const dbSavePushSubscription: DbRepository['dbSavePushSubscription'] = (...args) =>
  getActiveRepository().dbSavePushSubscription(...args);
export const dbRemovePushSubscription: DbRepository['dbRemovePushSubscription'] = (...args) =>
  getActiveRepository().dbRemovePushSubscription(...args);
export const dbListPushSubscriptionsForBusiness: DbRepository['dbListPushSubscriptionsForBusiness'] = (...args) =>
  getActiveRepository().dbListPushSubscriptionsForBusiness(...args);
export const dbListPushSubscriptionDevices: DbRepository['dbListPushSubscriptionDevices'] = (...args) =>
  getActiveRepository().dbListPushSubscriptionDevices(...args);
export const dbRemovePushSubscriptionById: DbRepository['dbRemovePushSubscriptionById'] = (...args) =>
  getActiveRepository().dbRemovePushSubscriptionById(...args);
export const dbListBusinessRecipientUserIds: DbRepository['dbListBusinessRecipientUserIds'] = (...args) =>
  getActiveRepository().dbListBusinessRecipientUserIds(...args);
export const dbListNotifications: DbRepository['dbListNotifications'] = (...args) =>
  getActiveRepository().dbListNotifications(...args);
export const dbCreateNotification: DbRepository['dbCreateNotification'] = (...args) =>
  getActiveRepository().dbCreateNotification(...args);
export const dbUpdateNotificationDeliveryStatus: DbRepository['dbUpdateNotificationDeliveryStatus'] = (...args) =>
  getActiveRepository().dbUpdateNotificationDeliveryStatus(...args);
export const dbMarkNotificationRead: DbRepository['dbMarkNotificationRead'] = (...args) =>
  getActiveRepository().dbMarkNotificationRead(...args);
export const dbMarkAllNotificationsRead: DbRepository['dbMarkAllNotificationsRead'] = (...args) =>
  getActiveRepository().dbMarkAllNotificationsRead(...args);
export const dbDeleteNotification: DbRepository['dbDeleteNotification'] = (...args) =>
  getActiveRepository().dbDeleteNotification(...args);
export const dbGetNotificationPreferencesForRecipient: DbRepository['dbGetNotificationPreferencesForRecipient'] = (
  ...args
) => getActiveRepository().dbGetNotificationPreferencesForRecipient(...args);
export const dbGetNotificationPreferences: DbRepository['dbGetNotificationPreferences'] = (...args) =>
  getActiveRepository().dbGetNotificationPreferences(...args);
export const dbUpsertNotificationPreferences: DbRepository['dbUpsertNotificationPreferences'] = (...args) =>
  getActiveRepository().dbUpsertNotificationPreferences(...args);
export const dbListDuePushJobs: DbRepository['dbListDuePushJobs'] = (...args) =>
  getActiveRepository().dbListDuePushJobs(...args);
export const dbListProductsForBusiness: DbRepository['dbListProductsForBusiness'] = (...args) =>
  getActiveRepository().dbListProductsForBusiness(...args);
