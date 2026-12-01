import type { ClientSession, Db, Document, Filter, UpdateFilter } from 'mongodb';

function getByPath(obj: unknown, path: string): unknown {
  if (!obj || typeof obj !== 'object') return undefined;
  return path.split('.').reduce<unknown>((acc, key) => {
    if (acc && typeof acc === 'object' && key in (acc as Record<string, unknown>)) {
      return (acc as Record<string, unknown>)[key];
    }
    return undefined;
  }, obj);
}

function matchesCondition(value: unknown, cond: unknown): boolean {
  if (cond !== null && typeof cond === 'object' && !Array.isArray(cond)) {
    const ops = cond as Record<string, unknown>;
    const opKeys = Object.keys(ops);
    if (opKeys.some((k) => k.startsWith('$'))) {
      for (const op of opKeys) {
        const expected = ops[op];
        if (op === '$ne') {
          if (value === expected) return false;
        } else if (op === '$in') {
          if (!Array.isArray(expected) || !expected.includes(value)) return false;
        } else if (op === '$gte') {
          if (typeof value !== 'number' || typeof expected !== 'number' || value < expected) return false;
        } else if (op === '$gt') {
          if (typeof value !== 'number' && typeof value !== 'string') return false;
          if (!(value > (expected as number | string))) return false;
        } else if (op === '$type') {
          if (expected === 'string' && typeof value !== 'string') return false;
        }
      }
      return true;
    }
  }
  return value === cond;
}

function matchesFilter(doc: Document, filter: Filter<Document>): boolean {
  for (const [key, expected] of Object.entries(filter || {})) {
    if (key === '$or' && Array.isArray(expected)) {
      if (!expected.some((sub) => matchesFilter(doc, sub as Filter<Document>))) return false;
      continue;
    }
    if (key === '$and' && Array.isArray(expected)) {
      if (!expected.every((sub) => matchesFilter(doc, sub as Filter<Document>))) return false;
      continue;
    }
    const val = getByPath(doc, key);
    if (!matchesCondition(val, expected)) return false;
  }
  return true;
}

function cloneDoc<T>(doc: T): T {
  return structuredClone(doc);
}

class InMemoryCursor {
  private docs: Document[];
  private sortSpec?: Record<string, 1 | -1>;
  private limitVal = 0;
  private skipVal = 0;

  constructor(docs: Document[], sortSpec?: Record<string, 1 | -1>, limitVal = 0, skipVal = 0) {
    this.docs = docs;
    this.sortSpec = sortSpec;
    this.limitVal = limitVal;
    this.skipVal = skipVal;
  }

  sort(spec: Record<string, 1 | -1>) {
    this.sortSpec = spec;
    return this;
  }

  skip(n: number) {
    this.skipVal = Math.max(0, n);
    return this;
  }

  limit(n: number) {
    this.limitVal = n;
    return this;
  }

  async toArray(): Promise<Document[]> {
    let result = this.docs.map((d) => cloneDoc(d));
    if (this.sortSpec) {
      const entries = Object.entries(this.sortSpec);
      result.sort((a, b) => {
        for (const [field, dir] of entries) {
          const av = getByPath(a, field);
          const bv = getByPath(b, field);
          if (av === bv) continue;
          if (av === undefined || av === null) return 1 * dir;
          if (bv === undefined || bv === null) return -1 * dir;
          return av < bv ? -1 * dir : 1 * dir;
        }
        return 0;
      });
    }
    if (this.skipVal > 0) {
      result = result.slice(this.skipVal);
    }
    if (this.limitVal > 0) {
      result = result.slice(0, this.limitVal);
    }
    return result;
  }
}

class InMemoryCollection {
  private name: string;
  private store: Map<string, Document[]>;
  private indexes: Array<{ key: Record<string, 1 | -1>; options?: Record<string, unknown> }>;

  constructor(
    name: string,
    store: Map<string, Document[]>,
    indexes: Array<{ key: Record<string, 1 | -1>; options?: Record<string, unknown> }>
  ) {
    this.name = name;
    this.store = store;
    this.indexes = indexes;
    if (!this.store.has(name)) this.store.set(name, []);
  }

  private rows(): Document[] {
    let arr = this.store.get(this.name);
    if (!arr) {
      arr = [];
      this.store.set(this.name, arr);
    }
    return arr;
  }

  private enforceUniqueIndexes(candidate: Document, excludeIdx = -1) {
    const rows = this.rows();
    for (const idx of this.indexes) {
      if (!idx.options?.unique) continue;
      const partial = idx.options.partialFilterExpression as Filter<Document> | undefined;
      if (partial && !matchesFilter(candidate, partial)) continue;
      const keys = Object.keys(idx.key);
      for (let i = 0; i < rows.length; i++) {
        if (i === excludeIdx) continue;
        const other = rows[i];
        if (partial && !matchesFilter(other, partial)) continue;
        const dup = keys.every((k) => getByPath(other, k) === getByPath(candidate, k));
        if (dup) {
          throw new Error(`E11000 duplicate key error collection: ${this.name} index: ${String(idx.options?.name || keys.join('_'))}`);
        }
      }
    }
  }

  async createIndex(key: Record<string, 1 | -1>, options?: Record<string, unknown>) {
    const name = String(options?.name || Object.keys(key).join('_'));
    if (!this.indexes.some((x) => x.options?.name === name)) {
      this.indexes.push({ key, options });
    }
    return name;
  }

  find(filter: Filter<Document> = {}, opts?: { sort?: Record<string, 1 | -1>; limit?: number }) {
    const matched = this.rows().filter((d) => matchesFilter(d, filter));
    return new InMemoryCursor(matched, opts?.sort, opts?.limit || 0);
  }

  async findOne(filter: Filter<Document> = {}): Promise<Document | null> {
    const hit = this.rows().find((d) => matchesFilter(d, filter));
    return hit ? cloneDoc(hit) : null;
  }

  async countDocuments(filter: Filter<Document> = {}): Promise<number> {
    return this.rows().filter((d) => matchesFilter(d, filter)).length;
  }

  async insertOne(doc: Document) {
    const copy = cloneDoc(doc);
    this.enforceUniqueIndexes(copy);
    this.rows().push(copy);
    return { acknowledged: true, insertedId: copy.id };
  }

  async insertMany(docs: Document[]) {
    for (const d of docs) {
      await this.insertOne(d);
    }
    return { acknowledged: true, insertedCount: docs.length };
  }

  async updateOne(filter: Filter<Document>, update: UpdateFilter<Document>, opts?: { upsert?: boolean }) {
    const rows = this.rows();
    const idx = rows.findIndex((d) => matchesFilter(d, filter));
    const u = update as { $set?: Document; $setOnInsert?: Document };

    if (idx === -1) {
      if (!opts?.upsert) {
        return { acknowledged: true, matchedCount: 0, modifiedCount: 0, upsertedCount: 0 };
      }
      const created: Document = {};
      for (const [k, v] of Object.entries(filter)) {
        if (v === null || typeof v !== 'object') created[k] = v;
      }
      if (u.$setOnInsert) Object.assign(created, cloneDoc(u.$setOnInsert));
      if (u.$set) Object.assign(created, cloneDoc(u.$set));
      this.enforceUniqueIndexes(created);
      rows.push(created);
      return { acknowledged: true, matchedCount: 0, modifiedCount: 0, upsertedCount: 1 };
    }

    const updated = cloneDoc(rows[idx]);
    if (u.$set) Object.assign(updated, cloneDoc(u.$set));
    this.enforceUniqueIndexes(updated, idx);
    rows[idx] = updated;
    return { acknowledged: true, matchedCount: 1, modifiedCount: 1, upsertedCount: 0 };
  }

  async updateMany(filter: Filter<Document>, update: UpdateFilter<Document>) {
    const rows = this.rows();
    const u = update as { $set?: Document };
    let matchedCount = 0;
    let modifiedCount = 0;
    for (let i = 0; i < rows.length; i++) {
      if (!matchesFilter(rows[i], filter)) continue;
      matchedCount += 1;
      const updated = cloneDoc(rows[i]);
      if (u.$set) Object.assign(updated, cloneDoc(u.$set));
      this.enforceUniqueIndexes(updated, i);
      rows[i] = updated;
      modifiedCount += 1;
    }
    return { acknowledged: true, matchedCount, modifiedCount };
  }

  async deleteOne(filter: Filter<Document>) {
    const rows = this.rows();
    const idx = rows.findIndex((d) => matchesFilter(d, filter));
    if (idx === -1) return { acknowledged: true, deletedCount: 0 };
    rows.splice(idx, 1);
    return { acknowledged: true, deletedCount: 1 };
  }

  async deleteMany(filter: Filter<Document>) {
    const rows = this.rows();
    const kept = rows.filter((d) => !matchesFilter(d, filter));
    const deletedCount = rows.length - kept.length;
    this.store.set(this.name, kept);
    return { acknowledged: true, deletedCount };
  }

  async bulkWrite(
    ops: Array<{
      updateOne: {
        filter: Filter<Document>;
        update: UpdateFilter<Document>;
        upsert?: boolean;
      };
    }>
  ) {
    let upsertedCount = 0;
    let modifiedCount = 0;
    for (const op of ops) {
      const res = await this.updateOne(op.updateOne.filter, op.updateOne.update, { upsert: op.updateOne.upsert });
      upsertedCount += res.upsertedCount;
      modifiedCount += res.modifiedCount;
    }
    return { upsertedCount, modifiedCount };
  }
}

export class InMemoryMongoHarness {
  private store = new Map<string, Document[]>();
  private collectionsMeta = new Set<string>();
  private indexRegistry = new Map<string, Array<{ key: Record<string, 1 | -1>; options?: Record<string, unknown> }>>();

  getDb(): Db {
    const self = this;
    const dbMock = {
      listCollections() {
        return {
          async toArray() {
            return [...self.collectionsMeta].map((name) => ({ name }));
          },
        };
      },
      async createCollection(name: string) {
        self.collectionsMeta.add(name);
        if (!self.store.has(name)) self.store.set(name, []);
        return dbMock.collection(name);
      },
      async command() {
        return { ok: 1 };
      },
      collection(name: string) {
        self.collectionsMeta.add(name);
        if (!self.indexRegistry.has(name)) self.indexRegistry.set(name, []);
        return new InMemoryCollection(name, self.store, self.indexRegistry.get(name)!);
      },
    };
    return dbMock as unknown as Db;
  }

  async withTransaction<T>(fn: (ctx: { db: Db; session?: ClientSession }) => Promise<T>): Promise<T> {
    const snapshot = new Map<string, Document[]>();
    for (const [k, v] of this.store.entries()) {
      snapshot.set(k, cloneDoc(v));
    }
    try {
      return await fn({ db: this.getDb() });
    } catch (err) {
      this.store.clear();
      for (const [k, v] of snapshot.entries()) {
        this.store.set(k, v);
      }
      throw err;
    }
  }

  getAllDocuments(collectionName: string): Document[] {
    return cloneDoc(this.store.get(collectionName) || []);
  }
}
