import { createHash, randomUUID } from 'node:crypto';
import { access, readdir, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { parseWranglerConfig } from './linter.ts';

const requireFromHere = createRequire(import.meta.url);

export interface SimulatedD1 {
  prepare(sql: string): SimulatedD1Statement;
  batch<T = unknown>(statements: SimulatedD1Statement[]): Promise<T[]>;
  exec(sql: string): Promise<{ count: number; duration: number }>;
  close(): void;
}

export interface SimulatedD1Statement {
  bind(...values: unknown[]): SimulatedD1Statement;
  all<T = Record<string, unknown>>(): Promise<{ results: T[]; success: boolean; meta: Record<string, number> }>;
  first<T = Record<string, unknown>>(colName?: string): Promise<T | null>;
  run(): Promise<{ success: boolean; results: unknown[]; meta: { changes: number; last_row_id: number; duration: number } }>;
  raw<T = unknown[]>(): Promise<T[]>;
}

export interface SimulatedKVPutOptions {
  expirationTtl?: number;
  expiration?: number;
  metadata?: unknown;
}

export interface SimulatedKVListEntry {
  name: string;
  expiration?: number;
  metadata?: unknown;
}

export interface SimulatedKV {
  get(key: string, type?: 'text' | 'json' | 'arrayBuffer'): Promise<unknown>;
  getWithMetadata<Value = unknown, Metadata = unknown>(
    key: string,
    type?: 'text' | 'json' | 'arrayBuffer',
  ): Promise<{ value: Value | null; metadata: Metadata | null }>;
  put(key: string, value: string | ArrayBuffer | Uint8Array, options?: SimulatedKVPutOptions): Promise<void>;
  delete(key: string): Promise<void>;
  list(options?: { prefix?: string; limit?: number }): Promise<{ keys: SimulatedKVListEntry[]; list_complete: boolean }>;
}

export interface R2HttpMetadata {
  contentType?: string;
  contentLanguage?: string;
  contentDisposition?: string;
  contentEncoding?: string;
  cacheControl?: string;
}

export interface SimulatedR2ObjectHead {
  key: string;
  size: number;
  etag: string;
  httpMetadata: R2HttpMetadata;
  customMetadata: Record<string, string>;
  writeHttpMetadata(headers: Headers): void;
}

export interface SimulatedR2Object extends SimulatedR2ObjectHead {
  readonly body: ReadableStream<Uint8Array>;
  text(): Promise<string>;
  json<T = unknown>(): Promise<T>;
  arrayBuffer(): Promise<ArrayBuffer>;
}

export interface SimulatedR2 {
  put(
    key: string,
    value: string | ArrayBuffer | Uint8Array | ReadableStream | null,
    options?: { httpMetadata?: R2HttpMetadata; customMetadata?: Record<string, string> },
  ): Promise<SimulatedR2Object>;
  get(key: string): Promise<SimulatedR2Object | null>;
  head(key: string): Promise<SimulatedR2ObjectHead | null>;
  delete(key: string | string[]): Promise<void>;
  list(options?: { prefix?: string }): Promise<{ objects: Array<{ key: string; size: number; etag: string }>; truncated: boolean }>;
}

export interface QueuedMessageEnvelope {
  id: string;
  timestamp: Date;
  body: unknown;
  attempts: number;
}

export interface SimulatedQueueMessage extends QueuedMessageEnvelope {
  ack(): void;
  retry(): void;
}

export interface SimulatedQueueBatch {
  queue: string;
  messages: SimulatedQueueMessage[];
  ackAll(): void;
  retryAll(): void;
}

export interface SimulatedQueue {
  messages: unknown[];
  send(body: unknown): Promise<void>;
  sendBatch(messages: Array<{ body: unknown }>): Promise<void>;
  drain(): QueuedMessageEnvelope[];
  requeue(items: QueuedMessageEnvelope[]): void;
}

export interface SimulatedDurableObjectId {
  toString(): string;
  name?: string;
  equals(other: SimulatedDurableObjectId): boolean;
}

export interface SimulatedDurableObjectSql {
  exec<T = Record<string, unknown>>(
    query: string,
    ...bindings: unknown[]
  ): {
    toArray(): T[];
    one(): T | null;
    raw(): unknown[][];
  };
}

export interface SimulatedDurableObjectStorage {
  get<T = unknown>(key: string): Promise<T | undefined>;
  get<T = unknown>(keys: string[]): Promise<Map<string, T>>;
  put(key: string, value: unknown): Promise<void>;
  put(entries: Record<string, unknown>): Promise<void>;
  delete(key: string): Promise<boolean>;
  delete(keys: string[]): Promise<number>;
  deleteAll(): Promise<void>;
  list<T = unknown>(options?: { prefix?: string; limit?: number }): Promise<Map<string, T>>;
  readonly sql: SimulatedDurableObjectSql;
  close(): void;
}

export interface SimulatedDurableObjectState {
  id: SimulatedDurableObjectId;
  storage: SimulatedDurableObjectStorage;
  waitUntil(promise: Promise<unknown>): void;
  blockConcurrencyWhile<T>(fn: () => Promise<T>): Promise<T>;
}

export interface SimulatedDurableObjectStub {
  id: SimulatedDurableObjectId;
  name?: string;
  fetch(input: Request | string, init?: RequestInit): Promise<Response>;
}

export interface SimulatedDurableObjectNamespace {
  idFromName(name: string): SimulatedDurableObjectId;
  newUniqueId(): SimulatedDurableObjectId;
  idFromString(id: string): SimulatedDurableObjectId;
  get(id: SimulatedDurableObjectId): SimulatedDurableObjectStub;
  close(): void;
}

export type DurableObjectConstructor = new (
  state: SimulatedDurableObjectState,
  env: SimulatorEnv,
) => {
  fetch(request: Request): Promise<Response> | Response;
};

export interface SimulatorEnv extends Record<string, unknown> {
  DB?: SimulatedD1;
  CACHE?: SimulatedKV;
  BUCKET?: SimulatedR2;
  JOBS?: SimulatedQueue;
}

export interface WorkerSimulator {
  env: SimulatorEnv;
  dispatch(request: Request): Promise<{ response: Response; durationMs: number }>;
  runScheduled(cron?: string): Promise<void>;
  runQueue(bindingName?: string): Promise<number>;
  close(): void;
}

export interface CreateSimulatorOptions {
  migrationsDir?: string;
  envOverrides?: Record<string, unknown>;
}

let simInstanceCounter = 0;

async function pathExists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

function normalizeSqlArg(val: unknown): string | number | bigint | Uint8Array | null {
  if (val === undefined || val === null) return null;
  if (typeof val === 'boolean') return val ? 1 : 0;
  if (typeof val === 'number' || typeof val === 'bigint' || typeof val === 'string') return val;
  if (val instanceof Uint8Array) return val;
  if (val instanceof ArrayBuffer) return new Uint8Array(val);
  return JSON.stringify(val);
}

export async function createMemoryD1(migrationsDir?: string): Promise<SimulatedD1> {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(':memory:');

  if (migrationsDir && (await pathExists(migrationsDir))) {
    const entries = await readdir(migrationsDir);
    const sqlFiles = entries.filter((f) => f.endsWith('.sql')).sort();
    for (const file of sqlFiles) {
      const ddl = await readFile(path.join(migrationsDir, file), 'utf8');
      if (ddl.trim()) {
        db.exec(ddl);
      }
    }
  }

  function makeStatement(sql: string, args: Array<string | number | bigint | Uint8Array | null>): SimulatedD1Statement & {
    _sql: string;
    _args: Array<string | number | bigint | Uint8Array | null>;
  } {
    const stmtObj = {
      _sql: sql,
      _args: args,
      bind(...values: unknown[]) {
        return makeStatement(sql, values.map(normalizeSqlArg));
      },
      async all<T = Record<string, unknown>>() {
        const stmt = db.prepare(sql);
        const rows = stmt.all(...args).map((row) => ({ ...(row as Record<string, unknown>) })) as T[];
        return {
          results: rows,
          success: true,
          meta: { duration: 0, changes: 0, last_row_id: 0 },
        };
      },
      async first<T = Record<string, unknown>>(colName?: string): Promise<T | null> {
        const stmt = db.prepare(sql);
        const row = stmt.get(...args) as Record<string, unknown> | undefined;
        if (!row) return null;
        if (colName) {
          return (row[colName] ?? null) as T | null;
        }
        return { ...row } as T;
      },
      async run() {
        const stmt = db.prepare(sql);
        const info = stmt.run(...args) as { changes?: number | bigint; lastInsertRowid?: number | bigint };
        return {
          success: true,
          results: [],
          meta: {
            duration: 0,
            changes: Number(info.changes ?? 0),
            last_row_id: Number(info.lastInsertRowid ?? 0),
          },
        };
      },
      async raw<T = unknown[]>(): Promise<T[]> {
        const stmt = db.prepare(sql);
        return stmt.all(...args).map((row) => Object.values(row as Record<string, unknown>)) as T[];
      },
    };
    return stmtObj;
  }

  return {
    prepare(sql: string) {
      return makeStatement(sql, []);
    },
    async batch<T = unknown>(statements: SimulatedD1Statement[]): Promise<T[]> {
      const out: T[] = [];
      db.exec('BEGIN');
      try {
        for (const s of statements) {
          const internal = s as SimulatedD1Statement & { _sql?: string };
          const isQuery = /^\s*(?:SELECT|PRAGMA|WITH)\b/i.test(internal._sql ?? '');
          out.push((isQuery ? await s.all() : await s.run()) as T);
        }
        db.exec('COMMIT');
        return out;
      } catch (err) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // Ignore rollback failure when transaction already aborted
        }
        throw err;
      }
    },
    async exec(sql: string) {
      db.exec(sql);
      return { count: 1, duration: 0 };
    },
    close() {
      try {
        db.close();
      } catch {
        // Already closed
      }
    },
  };
}

export function createMemoryKV(): SimulatedKV {
  const store = new Map<string, { value: Uint8Array; expiresAt?: number; metadata?: unknown }>();

  function getFreshEntry(key: string): { value: Uint8Array; expiresAt?: number; metadata?: unknown } | null {
    const entry = store.get(key);
    if (!entry) return null;
    if (entry.expiresAt !== undefined && Date.now() >= entry.expiresAt) {
      store.delete(key);
      return null;
    }
    return entry;
  }

  function decodeEntryValue(raw: Uint8Array, type: 'text' | 'json' | 'arrayBuffer'): unknown {
    if (type === 'arrayBuffer') {
      return raw.slice().buffer;
    }
    const text = new TextDecoder().decode(raw);
    if (type === 'json') {
      return JSON.parse(text);
    }
    return text;
  }

  return {
    async get(key: string, type: 'text' | 'json' | 'arrayBuffer' = 'text') {
      const entry = getFreshEntry(key);
      if (!entry) return null;
      return decodeEntryValue(entry.value, type);
    },
    async getWithMetadata<Value = unknown, Metadata = unknown>(
      key: string,
      type: 'text' | 'json' | 'arrayBuffer' = 'text',
    ): Promise<{ value: Value | null; metadata: Metadata | null }> {
      const entry = getFreshEntry(key);
      if (!entry) return { value: null, metadata: null };
      return {
        value: decodeEntryValue(entry.value, type) as Value,
        metadata: (entry.metadata ?? null) as Metadata | null,
      };
    },
    async put(key: string, value: string | ArrayBuffer | Uint8Array, options?: SimulatedKVPutOptions) {
      let bytes: Uint8Array;
      if (typeof value === 'string') {
        bytes = new TextEncoder().encode(value);
      } else if (value instanceof Uint8Array) {
        bytes = value.slice();
      } else {
        bytes = new Uint8Array(value.slice(0));
      }
      const expiresAt =
        options?.expirationTtl && options.expirationTtl > 0
          ? Date.now() + options.expirationTtl * 1000
          : options?.expiration !== undefined && Number.isFinite(options.expiration)
            ? options.expiration * 1000
            : undefined;
      store.set(key, {
        value: bytes,
        expiresAt,
        ...(options?.metadata !== undefined ? { metadata: options.metadata } : {}),
      });
    },
    async delete(key: string) {
      store.delete(key);
    },
    async list(options?: { prefix?: string; limit?: number }) {
      const prefix = options?.prefix ?? '';
      const allKeys: SimulatedKVListEntry[] = [];
      for (const [k, v] of store.entries()) {
        if (v.expiresAt !== undefined && Date.now() >= v.expiresAt) {
          store.delete(k);
          continue;
        }
        if (k.startsWith(prefix)) {
          allKeys.push({
            name: k,
            ...(v.expiresAt ? { expiration: Math.floor(v.expiresAt / 1000) } : {}),
            ...(v.metadata !== undefined ? { metadata: v.metadata } : {}),
          });
        }
      }
      allKeys.sort((a, b) => a.name.localeCompare(b.name));
      const limit = options?.limit;
      if (limit !== undefined && limit >= 0 && allKeys.length > limit) {
        return { keys: allKeys.slice(0, limit), list_complete: false };
      }
      return { keys: allKeys, list_complete: true };
    },
  };
}

interface StoredR2Entry {
  bytes: Uint8Array;
  etag: string;
  httpMetadata: R2HttpMetadata;
  customMetadata: Record<string, string>;
}

function applyR2HttpMetadata(meta: R2HttpMetadata, headers: Headers): void {
  if (meta.contentType) headers.set('content-type', meta.contentType);
  if (meta.contentLanguage) headers.set('content-language', meta.contentLanguage);
  if (meta.contentDisposition) headers.set('content-disposition', meta.contentDisposition);
  if (meta.contentEncoding) headers.set('content-encoding', meta.contentEncoding);
  if (meta.cacheControl) headers.set('cache-control', meta.cacheControl);
}

export function createMemoryR2(): SimulatedR2 {
  const objects = new Map<string, StoredR2Entry>();

  async function toBytes(value: string | ArrayBuffer | Uint8Array | ReadableStream | null): Promise<Uint8Array> {
    if (value === null) return new Uint8Array(0);
    if (typeof value === 'string') return new TextEncoder().encode(value);
    if (value instanceof Uint8Array) return value.slice();
    if (value instanceof ArrayBuffer) return new Uint8Array(value.slice(0));
    const res = new Response(value);
    return new Uint8Array(await res.arrayBuffer());
  }

  function makeHead(key: string, entry: StoredR2Entry): SimulatedR2ObjectHead {
    return {
      key,
      size: entry.bytes.byteLength,
      etag: entry.etag,
      httpMetadata: { ...entry.httpMetadata },
      customMetadata: { ...entry.customMetadata },
      writeHttpMetadata(headers: Headers) {
        applyR2HttpMetadata(entry.httpMetadata, headers);
      },
    };
  }

  function makeObject(key: string, entry: StoredR2Entry): SimulatedR2Object {
    return {
      ...makeHead(key, entry),
      get body(): ReadableStream<Uint8Array> {
        const chunk = entry.bytes.slice();
        return new ReadableStream<Uint8Array>({
          start(controller) {
            if (chunk.byteLength > 0) {
              controller.enqueue(chunk);
            }
            controller.close();
          },
        });
      },
      async text() {
        return new TextDecoder().decode(entry.bytes);
      },
      async json<T = unknown>() {
        return JSON.parse(new TextDecoder().decode(entry.bytes)) as T;
      },
      async arrayBuffer() {
        return entry.bytes.slice().buffer;
      },
    };
  }

  return {
    async put(key, value, options) {
      const bytes = await toBytes(value);
      const etag = createHash('md5').update(bytes).digest('hex');
      const entry: StoredR2Entry = {
        bytes,
        etag,
        httpMetadata: options?.httpMetadata ? { ...options.httpMetadata } : {},
        customMetadata: options?.customMetadata ? { ...options.customMetadata } : {},
      };
      objects.set(key, entry);
      return makeObject(key, entry);
    },
    async get(key) {
      const entry = objects.get(key);
      return entry ? makeObject(key, entry) : null;
    },
    async head(key) {
      const entry = objects.get(key);
      return entry ? makeHead(key, entry) : null;
    },
    async delete(keyOrKeys) {
      const list = Array.isArray(keyOrKeys) ? keyOrKeys : [keyOrKeys];
      for (const k of list) objects.delete(k);
    },
    async list(options) {
      const prefix = options?.prefix ?? '';
      const out: Array<{ key: string; size: number; etag: string }> = [];
      for (const [k, v] of objects.entries()) {
        if (k.startsWith(prefix)) {
          out.push({ key: k, size: v.bytes.byteLength, etag: v.etag });
        }
      }
      out.sort((a, b) => a.key.localeCompare(b.key));
      return { objects: out, truncated: false };
    },
  };
}

export function createMemoryQueue(): SimulatedQueue {
  const messages: unknown[] = [];
  const envelopes: QueuedMessageEnvelope[] = [];
  return {
    messages,
    async send(body: unknown) {
      messages.push(body);
      envelopes.push({
        id: randomUUID(),
        timestamp: new Date(),
        body,
        attempts: 1,
      });
    },
    async sendBatch(batch: Array<{ body: unknown }>) {
      for (const item of batch) {
        messages.push(item.body);
        envelopes.push({
          id: randomUUID(),
          timestamp: new Date(),
          body: item.body,
          attempts: 1,
        });
      }
    },
    drain() {
      const drained = envelopes.splice(0, envelopes.length);
      messages.splice(0, messages.length);
      return drained;
    },
    requeue(items: QueuedMessageEnvelope[]) {
      for (const item of items) {
        envelopes.push(item);
        messages.push(item.body);
      }
    },
  };
}

function createDurableObjectStorage(): SimulatedDurableObjectStorage {
  const kvMap = new Map<string, unknown>();
  let sqliteDb: { prepare(sql: string): { all(...args: unknown[]): unknown[]; run(...args: unknown[]): unknown }; close(): void } | null = null;

  function ensureSqlDb() {
    if (!sqliteDb) {
      const { DatabaseSync } = requireFromHere('node:sqlite') as {
        DatabaseSync: new (loc: string) => {
          prepare(sql: string): { all(...args: unknown[]): unknown[]; run(...args: unknown[]): unknown };
          close(): void;
        };
      };
      sqliteDb = new DatabaseSync(':memory:');
    }
    return sqliteDb;
  }

  async function getImpl<T = unknown>(key: string): Promise<T | undefined>;
  async function getImpl<T = unknown>(keys: string[]): Promise<Map<string, T>>;
  async function getImpl<T = unknown>(keyOrKeys: string | string[]): Promise<T | undefined | Map<string, T>> {
    if (Array.isArray(keyOrKeys)) {
      const res = new Map<string, T>();
      for (const k of keyOrKeys) {
        if (kvMap.has(k)) {
          res.set(k, structuredClone(kvMap.get(k)) as T);
        }
      }
      return res;
    }
    return kvMap.has(keyOrKeys) ? (structuredClone(kvMap.get(keyOrKeys)) as T) : undefined;
  }

  async function putImpl(key: string, value: unknown): Promise<void>;
  async function putImpl(entries: Record<string, unknown>): Promise<void>;
  async function putImpl(keyOrEntries: string | Record<string, unknown>, value?: unknown): Promise<void> {
    if (typeof keyOrEntries === 'string') {
      kvMap.set(keyOrEntries, structuredClone(value));
      return;
    }
    for (const [k, v] of Object.entries(keyOrEntries)) {
      kvMap.set(k, structuredClone(v));
    }
  }

  async function deleteImpl(key: string): Promise<boolean>;
  async function deleteImpl(keys: string[]): Promise<number>;
  async function deleteImpl(keyOrKeys: string | string[]): Promise<boolean | number> {
    if (Array.isArray(keyOrKeys)) {
      let removed = 0;
      for (const k of keyOrKeys) {
        if (kvMap.delete(k)) removed += 1;
      }
      return removed;
    }
    return kvMap.delete(keyOrKeys);
  }

  return {
    get: getImpl,
    put: putImpl,
    delete: deleteImpl,
    async deleteAll() {
      kvMap.clear();
    },
    async list<T = unknown>(options?: { prefix?: string; limit?: number }) {
      const prefix = options?.prefix ?? '';
      const keys = [...kvMap.keys()].filter((k) => k.startsWith(prefix)).sort();
      const sliced = options?.limit !== undefined && options.limit >= 0 ? keys.slice(0, options.limit) : keys;
      const out = new Map<string, T>();
      for (const k of sliced) {
        out.set(k, structuredClone(kvMap.get(k)) as T);
      }
      return out;
    },
    sql: {
      exec<T = Record<string, unknown>>(query: string, ...bindings: unknown[]) {
        const db = ensureSqlDb();
        const normArgs = bindings.map(normalizeSqlArg);
        const stmt = db.prepare(query);
        const isQuery = /^\s*(?:SELECT|PRAGMA|WITH)\b/i.test(query) || /\bRETURNING\b/i.test(query);
        let rows: T[] = [];
        if (isQuery) {
          rows = stmt.all(...normArgs).map((r) => ({ ...(r as Record<string, unknown>) })) as T[];
        } else {
          stmt.run(...normArgs);
        }
        return {
          toArray: () => rows,
          one: () => rows[0] ?? null,
          raw: () => rows.map((r) => Object.values(r as Record<string, unknown>)),
        };
      },
    },
    close() {
      if (sqliteDb) {
        try {
          sqliteDb.close();
        } catch {
          // Already closed
        }
        sqliteDb = null;
      }
    },
  };
}

function makeDoId(hexId: string, name?: string): SimulatedDurableObjectId {
  return {
    ...(name !== undefined ? { name } : {}),
    toString: () => hexId,
    equals: (other: SimulatedDurableObjectId) => other.toString() === hexId,
  };
}

export function createMemoryDurableObjectNamespace(
  DOClass: DurableObjectConstructor,
  getEnv: () => SimulatorEnv,
): SimulatedDurableObjectNamespace {
  const instances = new Map<
    string,
    { instance: { fetch(request: Request): Promise<Response> | Response }; state: SimulatedDurableObjectState }
  >();

  return {
    idFromName(name: string) {
      const hex = createHash('sha256').update(name).digest('hex').slice(0, 64);
      return makeDoId(hex, name);
    },
    newUniqueId() {
      return makeDoId(randomUUID().replace(/-/g, '') + randomUUID().replace(/-/g, '').slice(0, 32));
    },
    idFromString(id: string) {
      return makeDoId(id);
    },
    get(id: SimulatedDurableObjectId): SimulatedDurableObjectStub {
      const key = id.toString();
      let entry = instances.get(key);
      if (!entry) {
        const storage = createDurableObjectStorage();
        let pendingQueue: Promise<unknown>[] = [];
        const state: SimulatedDurableObjectState = {
          id,
          storage,
          waitUntil(promise: Promise<unknown>) {
            pendingQueue.push(Promise.resolve(promise));
          },
          async blockConcurrencyWhile<T>(fn: () => Promise<T>): Promise<T> {
            return fn();
          },
        };
        const instance = new DOClass(state, getEnv());
        entry = {
          instance: {
            async fetch(request: Request) {
              pendingQueue = [];
              const response = await instance.fetch(request);
              if (pendingQueue.length > 0) {
                await Promise.allSettled(pendingQueue);
              }
              return response;
            },
          },
          state,
        };
        instances.set(key, entry);
      }

      const active = entry;
      return {
        id,
        ...(id.name !== undefined ? { name: id.name } : {}),
        async fetch(input: Request | string, init?: RequestInit): Promise<Response> {
          const req = input instanceof Request ? input : new Request(input, init);
          return active.instance.fetch(req);
        },
      };
    },
    close() {
      for (const entry of instances.values()) {
        entry.state.storage.close();
      }
      instances.clear();
    },
  };
}

export async function createWorkerSimulator(
  workerEntryPath: string,
  options: CreateSimulatorOptions = {},
): Promise<WorkerSimulator> {
  const absEntry = path.resolve(workerEntryPath);
  const projectDir = await findWorkerProjectRoot(path.dirname(absEntry));
  const wrangler = await parseWranglerConfig(projectDir);

  let defaultMigrationsDir = options.migrationsDir ? path.resolve(options.migrationsDir) : undefined;
  if (!defaultMigrationsDir) {
    const defaultMig = path.join(projectDir, 'migrations');
    if (await pathExists(defaultMig)) {
      defaultMigrationsDir = defaultMig;
    }
  }

  const d1Bindings = new Set<string>(['DB']);
  const kvBindings = new Set<string>(['CACHE']);
  const r2Bindings = new Set<string>(['BUCKET']);
  const queueBindings = new Set<string>(['JOBS']);
  const queueBindingNames = new Map<string, string>();
  const d1MigrationsByBinding = new Map<string, string>();

  for (const d1 of wrangler.d1Databases) {
    d1Bindings.add(d1.binding);
    if (d1.migrationsDir) {
      d1MigrationsByBinding.set(d1.binding, path.resolve(projectDir, d1.migrationsDir));
    }
  }

  const raw = wrangler.rawConfig;
  if (raw) {
    const collect = (arr: unknown, key: string, target: Set<string>) => {
      if (!Array.isArray(arr)) return;
      for (const item of arr) {
        if (item && typeof item === 'object' && typeof (item as Record<string, unknown>)[key] === 'string') {
          target.add((item as Record<string, string>)[key]!);
        }
      }
    };
    collect(raw.kv_namespaces, 'binding', kvBindings);
    collect(raw.r2_buckets, 'binding', r2Bindings);
    const producers = (raw.queues as { producers?: Array<{ binding?: string; queue?: string }> } | undefined)?.producers;
    if (Array.isArray(producers)) {
      for (const p of producers) {
        if (p && typeof p === 'object' && typeof p.binding === 'string') {
          queueBindings.add(p.binding);
          if (typeof p.queue === 'string') {
            queueBindingNames.set(p.binding, p.queue);
          }
        }
      }
    }
  }

  const d1Instances: SimulatedD1[] = [];
  const doNamespaces: SimulatedDurableObjectNamespace[] = [];
  const env: SimulatorEnv = {};

  for (const name of d1Bindings) {
    const migDir = d1MigrationsByBinding.get(name) ?? defaultMigrationsDir;
    const d1Instance = await createMemoryD1(migDir);
    d1Instances.push(d1Instance);
    env[name] = d1Instance;
  }
  for (const name of kvBindings) {
    env[name] = createMemoryKV();
  }
  for (const name of r2Bindings) {
    env[name] = createMemoryR2();
  }
  for (const name of queueBindings) {
    env[name] = createMemoryQueue();
  }

  if (raw?.vars && typeof raw.vars === 'object') {
    Object.assign(env, raw.vars as Record<string, unknown>);
  }
  if (options.envOverrides) {
    Object.assign(env, options.envOverrides);
  }

  const modUrl = `${pathToFileURL(absEntry).href}?sim=${++simInstanceCounter}`;
  const mod = (await import(modUrl)) as Record<string, unknown> & {
    default?: {
      fetch?: (
        req: Request,
        env: SimulatorEnv,
        ctx: { waitUntil(p: Promise<unknown>): void; passThroughOnException(): void },
      ) => Promise<Response> | Response;
      scheduled?: (
        controller: { cron: string; scheduledTime: number },
        env: SimulatorEnv,
        ctx: { waitUntil(p: Promise<unknown>): void },
      ) => Promise<void> | void;
      queue?: (
        batch: SimulatedQueueBatch,
        env: SimulatorEnv,
        ctx: { waitUntil(p: Promise<unknown>): void },
      ) => Promise<void> | void;
    };
  };

  if (typeof mod.default?.fetch !== 'function') {
    for (const db of d1Instances) db.close();
    throw new Error(`Worker entrypoint "${absEntry}" does not export a default { fetch() } handler.`);
  }

  for (const doCfg of wrangler.durableObjects) {
    const candidate = mod[doCfg.className];
    if (typeof candidate === 'function') {
      const ns = createMemoryDurableObjectNamespace(candidate as DurableObjectConstructor, () => env);
      doNamespaces.push(ns);
      env[doCfg.name] = ns;
    }
  }
  if (options.envOverrides) {
    Object.assign(env, options.envOverrides);
  }

  const fetchHandler = mod.default.fetch;
  const scheduledHandler = mod.default.scheduled;
  const queueHandler = mod.default.queue;

  return {
    env,
    async dispatch(request: Request) {
      const pending: Promise<unknown>[] = [];
      const ctx = {
        waitUntil(p: Promise<unknown>) {
          pending.push(Promise.resolve(p));
        },
        passThroughOnException() {
          // no-op in simulator
        },
      };
      const started = performance.now();
      const response = await fetchHandler.call(mod.default, request, env, ctx);
      if (pending.length > 0) {
        await Promise.allSettled(pending);
      }
      const durationMs = Number((performance.now() - started).toFixed(3));
      return { response, durationMs };
    },
    async runScheduled(cron = '*/15 * * * *') {
      if (!scheduledHandler) return;
      const pending: Promise<unknown>[] = [];
      const ctx = {
        waitUntil(p: Promise<unknown>) {
          pending.push(Promise.resolve(p));
        },
      };
      await scheduledHandler.call(mod.default, { cron, scheduledTime: Date.now() }, env, ctx);
      if (pending.length > 0) {
        await Promise.allSettled(pending);
      }
    },
    async runQueue(bindingName?: string): Promise<number> {
      if (!queueHandler) return 0;
      const targetBinding = bindingName ?? [...queueBindings][0] ?? 'JOBS';
      const queue = env[targetBinding] as SimulatedQueue | undefined;
      if (!queue || typeof queue.drain !== 'function') return 0;
      const envelopes = queue.drain();
      if (envelopes.length === 0) return 0;

      const acked = new Set<string>();
      const retried = new Set<string>();
      const batchMessages: SimulatedQueueMessage[] = envelopes.map((item) => ({
        ...item,
        ack() {
          acked.add(item.id);
          retried.delete(item.id);
        },
        retry() {
          if (!acked.has(item.id)) {
            retried.add(item.id);
          }
        },
      }));

      const batch: SimulatedQueueBatch = {
        queue: queueBindingNames.get(targetBinding) ?? targetBinding,
        messages: batchMessages,
        ackAll() {
          for (const m of envelopes) {
            acked.add(m.id);
            retried.delete(m.id);
          }
        },
        retryAll() {
          for (const m of envelopes) {
            if (!acked.has(m.id)) retried.add(m.id);
          }
        },
      };

      const pending: Promise<unknown>[] = [];
      const ctx = {
        waitUntil(p: Promise<unknown>) {
          pending.push(Promise.resolve(p));
        },
      };
      await queueHandler.call(mod.default, batch, env, ctx);
      if (pending.length > 0) {
        await Promise.allSettled(pending);
      }

      if (retried.size > 0) {
        const toRequeue = envelopes
          .filter((e) => retried.has(e.id))
          .map((e) => ({ ...e, attempts: e.attempts + 1 }));
        queue.requeue(toRequeue);
      }
      return envelopes.length;
    },
    close() {
      for (const ns of doNamespaces) ns.close();
      for (const db of d1Instances) db.close();
    },
  };
}

async function findWorkerProjectRoot(startDir: string): Promise<string> {
  let current = path.resolve(startDir);
  for (let depth = 0; depth < 4; depth += 1) {
    if (
      (await pathExists(path.join(current, 'wrangler.jsonc'))) ||
      (await pathExists(path.join(current, 'wrangler.json'))) ||
      (await pathExists(path.join(current, 'wrangler.toml')))
    ) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return startDir;
}
