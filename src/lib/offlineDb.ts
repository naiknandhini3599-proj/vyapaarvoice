import type { AiConversationRecord, BusinessWorkspaceSnapshot } from '../../shared/types.ts';

const DB_NAME = 'vyapaarvoice_offline_v1';
const DB_VERSION = 1;
const STORE_SNAPSHOTS = 'snapshots';
const STORE_OUTBOX = 'outbox';
const STORE_COPILOT = 'copilot_cache';

export interface CachedSnapshotEntry {
  scopeKey: string;
  snapshot: BusinessWorkspaceSnapshot;
  savedAt: string;
}

export interface OfflineMutationItem {
  id: string;
  scopeKey: string;
  method: 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  url: string;
  body?: unknown;
  label: string;
  idempotencyKey: string;
  createdAt: string;
  status: 'pending' | 'syncing' | 'conflict';
  errorMessage?: string;
}

export interface CachedCopilotEntry {
  scopeKey: string;
  conversations: AiConversationRecord[];
  activeConversationId?: string | null;
  updatedAt: string;
}

function openOfflineDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_SNAPSHOTS)) {
          db.createObjectStore(STORE_SNAPSHOTS, { keyPath: 'scopeKey' });
        }
        if (!db.objectStoreNames.contains(STORE_OUTBOX)) {
          const store = db.createObjectStore(STORE_OUTBOX, { keyPath: 'id' });
          store.createIndex('scopeKey', 'scopeKey', { unique: false });
          store.createIndex('createdAt', 'createdAt', { unique: false });
        }
        if (!db.objectStoreNames.contains(STORE_COPILOT)) {
          db.createObjectStore(STORE_COPILOT, { keyPath: 'scopeKey' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

function txRun<T>(
  db: IDBDatabase,
  storeName: string,
  mode: IDBTransactionMode,
  fn: (store: IDBObjectStore) => IDBRequest<T>
): Promise<T | null> {
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(storeName, mode);
      const store = tx.objectStore(storeName);
      const req = fn(store);
      req.onsuccess = () => resolve(req.result ?? null);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function saveCachedWorkspaceSnapshot(
  scopeKey: string,
  snapshot: BusinessWorkspaceSnapshot
): Promise<void> {
  const db = await openOfflineDb();
  if (!db) return;
  const entry: CachedSnapshotEntry = {
    scopeKey,
    snapshot,
    savedAt: new Date().toISOString(),
  };
  await txRun(db, STORE_SNAPSHOTS, 'readwrite', (store) => store.put(entry));
  db.close();
}

export async function loadCachedWorkspaceSnapshot(
  scopeKey: string
): Promise<CachedSnapshotEntry | null> {
  const db = await openOfflineDb();
  if (!db) return null;
  const entry = await txRun<CachedSnapshotEntry>(db, STORE_SNAPSHOTS, 'readonly', (store) =>
    store.get(scopeKey)
  );
  db.close();
  return entry;
}

export async function addOutboxItem(item: OfflineMutationItem): Promise<void> {
  const db = await openOfflineDb();
  if (!db) return;
  await txRun(db, STORE_OUTBOX, 'readwrite', (store) => store.put(item));
  db.close();
}

export async function updateOutboxItem(item: OfflineMutationItem): Promise<void> {
  const db = await openOfflineDb();
  if (!db) return;
  await txRun(db, STORE_OUTBOX, 'readwrite', (store) => store.put(item));
  db.close();
}

export async function deleteOutboxItem(id: string): Promise<void> {
  const db = await openOfflineDb();
  if (!db) return;
  await txRun(db, STORE_OUTBOX, 'readwrite', (store) => store.delete(id));
  db.close();
}

export async function listOutboxItems(scopeKey?: string): Promise<OfflineMutationItem[]> {
  const db = await openOfflineDb();
  if (!db) return [];
  const all = await new Promise<OfflineMutationItem[]>((resolve) => {
    try {
      const tx = db.transaction(STORE_OUTBOX, 'readonly');
      const store = tx.objectStore(STORE_OUTBOX);
      const req = store.getAll();
      req.onsuccess = () => resolve((req.result as OfflineMutationItem[]) || []);
      req.onerror = () => resolve([]);
    } catch {
      resolve([]);
    }
  });
  db.close();
  const filtered = scopeKey ? all.filter((i) => i.scopeKey === scopeKey) : all;
  return filtered.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

export async function saveCachedCopilotConversations(
  scopeKey: string,
  conversations: AiConversationRecord[],
  activeConversationId?: string | null
): Promise<void> {
  const db = await openOfflineDb();
  if (!db) return;
  const entry: CachedCopilotEntry = {
    scopeKey,
    conversations,
    activeConversationId: activeConversationId ?? null,
    updatedAt: new Date().toISOString(),
  };
  await txRun(db, STORE_COPILOT, 'readwrite', (store) => store.put(entry));
  db.close();
}

export async function loadCachedCopilotConversations(
  scopeKey: string
): Promise<CachedCopilotEntry | null> {
  const db = await openOfflineDb();
  if (!db) return null;
  const entry = await txRun<CachedCopilotEntry>(db, STORE_COPILOT, 'readonly', (store) =>
    store.get(scopeKey)
  );
  db.close();
  return entry;
}
