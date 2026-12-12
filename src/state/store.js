// Shared application state: sessions, users and roles, instance heartbeats,
// malware-scan status, processing results, SOAR actions, infrastructure events.
//
// Two interchangeable back ends with the same small API:
//   memory – a Map inside this process. Fine for ONE instance (local dev, tests).
//   table  – Azure Table Storage in the same storage account. Every VM reads and
//            writes the same rows, so a user who signs in on VM 1 keeps working on
//            VM 2, and a suspension made on one VM applies on both.
//
// Concurrency: every row carries an ETag. update(..., etag) only succeeds if
// nobody changed the row since it was read (optimistic concurrency); otherwise
// it throws STATE_CONFLICT and the caller re-reads and retries.
"use strict";

const crypto = require("crypto");
const { AppError } = require("../errors");

const TABLES = ["nvsessions", "nvusers", "nvinstances", "nvscans", "nvproc", "nvevents", "nvsoar", "nvinfra", "nvconfig", "nvnotes"];

// Table keys may not contain / \ # ? or control characters: encode free text.
const encodeKey = (s) => Buffer.from(String(s), "utf8").toString("base64url");
const decodeKey = (s) => Buffer.from(String(s), "base64url").toString("utf8");
const hashKey = (s, len = 32) => crypto.createHash("sha256").update(String(s)).digest("hex").slice(0, len);

const conflict = () => new AppError(409, "STATE_CONFLICT", "The record was changed by another request. Please retry.");
const unavailable = (err) => {
  const e = new AppError(503, "STATE_UNAVAILABLE", "Shared application state is temporarily unavailable.");
  e.cause = err;
  return e;
};

// ---------------------------------------------------------------------------
// memory back end
// ---------------------------------------------------------------------------
function createMemoryStore() {
  const data = new Map(); // `${table}|${pk}|${rk}` -> entity
  let n = 0;
  const k = (t, pk, rk) => `${t}|${pk}|${rk}`;
  const clone = (e) => (e ? JSON.parse(JSON.stringify(e)) : null);
  const stamp = (e) => ({ ...clone(e), etag: `W/"${++n}"`, timestamp: new Date().toISOString() });

  return {
    kind: "memory",
    async init() {},
    async check() { return { ok: true }; },
    async get(table, pk, rk) { return clone(data.get(k(table, pk, rk)) || null); },
    async insert(table, entity) {
      const key = k(table, entity.partitionKey, entity.rowKey);
      if (data.has(key)) throw conflict();
      const s = stamp(entity);
      data.set(key, s);
      return s.etag;
    },
    async upsert(table, entity) {
      const s = stamp(entity);
      data.set(k(table, entity.partitionKey, entity.rowKey), s);
      return s.etag;
    },
    async update(table, entity, etag) {
      const key = k(table, entity.partitionKey, entity.rowKey);
      const cur = data.get(key);
      if (!cur || (etag && etag !== "*" && cur.etag !== etag)) throw conflict();
      const s = stamp(entity);
      data.set(key, s);
      return s.etag;
    },
    async remove(table, pk, rk, etag) {
      const key = k(table, pk, rk);
      const cur = data.get(key);
      if (!cur) return false;
      if (etag && cur.etag !== etag) throw conflict();
      data.delete(key);
      return true;
    },
    async list(table, pk, { limit = 1000 } = {}) {
      const out = [];
      for (const [key, e] of data) {
        if (key.startsWith(`${table}|${pk}|`)) out.push(clone(e));
        if (out.length >= limit) break;
      }
      return out;
    },
  };
}

// ---------------------------------------------------------------------------
// Azure Table Storage back end
// ---------------------------------------------------------------------------
function createTableStore(config, { credential, logger } = {}) {
  const { TableClient, AzureNamedKeyCredential } = require("@azure/data-tables");
  const s = config.storage;
  const url = config.state.tableUrl;
  if (!url) throw new Error("No Table Storage endpoint could be derived from the storage settings.");
  const allowInsecureConnection = url.startsWith("http://"); // Azurite only
  let cred;
  if (s.authMethod === "shared-key") {
    const { parseConnectionString } = require("../config");
    const p = parseConnectionString(s.connectionString);
    cred = new AzureNamedKeyCredential(p.AccountName, p.AccountKey);
  } else {
    cred = credential || new (require("@azure/identity").DefaultAzureCredential)();
  }
  const clients = new Map();
  const client = (t) => {
    if (!clients.has(t)) clients.set(t, new TableClient(url, t, cred, { allowInsecureConnection, retryOptions: { maxRetries: 2 } }));
    return clients.get(t);
  };

  const wrap = async (fn) => {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof AppError) throw err;
      if (err.statusCode === 409 || err.statusCode === 412) throw conflict();
      throw unavailable(err);
    }
  };
  const fromTable = (e) => {
    if (!e) return null;
    const out = { ...e };
    delete out["odata.metadata"];
    return out;
  };
  const toTable = (e) => {
    const out = {};
    for (const [key, v] of Object.entries(e)) {
      if (key === "etag" || key === "timestamp" || v === undefined) continue;
      out[key] = v;
    }
    return out;
  };

  return {
    kind: "table",
    async init() {
      for (const t of TABLES) {
        try { await client(t).createTable(); } catch (err) { if (err.statusCode !== 409) throw unavailable(err); }
      }
      logger?.info("shared state: Azure Table Storage ready", { tables: TABLES.length });
    },
    async check() {
      try {
        const iter = client("nvconfig").listEntities({ queryOptions: { top: 1 } }).byPage({ maxPageSize: 1 });
        await iter.next();
        return { ok: true };
      } catch (err) {
        return { ok: false, error: err.code || err.message };
      }
    },
    async get(table, pk, rk) {
      return wrap(async () => {
        try {
          return fromTable(await client(table).getEntity(pk, rk));
        } catch (err) {
          if (err.statusCode === 404) return null;
          throw err;
        }
      });
    },
    insert: (table, entity) => wrap(async () => (await client(table).createEntity(toTable(entity))).etag),
    upsert: (table, entity) => wrap(async () => (await client(table).upsertEntity(toTable(entity), "Replace")).etag),
    update: (table, entity, etag) => wrap(async () => (await client(table).updateEntity(toTable(entity), "Replace", { etag: etag || "*" })).etag),
    async remove(table, pk, rk, etag) {
      return wrap(async () => {
        try {
          await client(table).deleteEntity(pk, rk, etag ? { etag } : undefined);
          return true;
        } catch (err) {
          if (err.statusCode === 404) return false;
          throw err;
        }
      });
    },
    async list(table, pk, { limit = 1000 } = {}) {
      return wrap(async () => {
        const out = [];
        const filter = `PartitionKey eq '${String(pk).replace(/'/g, "''")}'`;
        for await (const e of client(table).listEntities({ queryOptions: { filter } })) {
          out.push(fromTable(e));
          if (out.length >= limit) break;
        }
        return out;
      });
    },
  };
}

function createStateStore(config, opts = {}) {
  return config.state.kind === "table" ? createTableStore(config, opts) : createMemoryStore();
}

// Read-modify-write with automatic retry on concurrent changes.
async function mutate(store, table, pk, rk, fn, { attempts = 5, create } = {}) {
  for (let i = 0; i < attempts; i++) {
    const cur = await store.get(table, pk, rk);
    if (!cur && !create) throw new AppError(404, "NOT_FOUND", "Record not found.");
    const next = fn(cur ? { ...cur } : { partitionKey: pk, rowKey: rk, ...create });
    if (next === null) return cur; // caller decided nothing changes
    try {
      if (cur) await store.update(table, next, cur.etag);
      else await store.insert(table, next);
      return next;
    } catch (err) {
      if (err.code !== "STATE_CONFLICT" || i === attempts - 1) throw err;
      await new Promise((r) => setTimeout(r, 20 + Math.random() * 60));
    }
  }
  return null;
}

module.exports = { createStateStore, createMemoryStore, createTableStore, mutate, encodeKey, decodeKey, hashKey, TABLES };
