// Disaster recovery with Azure Blob Object Replication (READ-ONLY recovery).
//
// Object replication copies blobs ASYNCHRONOUSLY from the primary account to a
// secondary account in another region. The secondary container is read-only
// while replication is active. Nimbus Vault therefore offers:
//   * per-file replication status (from the primary blob's x-ms-or-* headers)
//   * integrity check: SHA-256 of the primary vs the replica
//   * "recovery mode" (admin switch, shared by all instances): listing and
//     downloads are served from the replica; uploads and changes are refused.
// This is replicated-data recovery, not a writable failover.
"use strict";

const crypto = require("crypto");
const { AppError } = require("./errors");
const { createStorage } = require("./storage");

function createRecovery({ config, store, primary, logger, credential, secondaryStorage }) {
  const r = config.recovery;
  let secondary = secondaryStorage || null;
  if (!secondary && (r.secondaryAccountUrl || r.secondaryConnectionString)) {
    const storageCfg = r.secondaryConnectionString
      ? { ...config.storage, connectionString: r.secondaryConnectionString, accountUrl: null, authMethod: "shared-key", containerName: r.secondaryContainer }
      : { ...config.storage, connectionString: null, accountUrl: r.secondaryAccountUrl, authMethod: "entra-id", containerName: r.secondaryContainer };
    secondary = createStorage({ ...config, storage: storageCfg }, { logger, credential });
  }
  const configured = Boolean(secondary);
  let modeCache = null;

  async function getMode() {
    if (modeCache && Date.now() - modeCache.at < 3000) return modeCache.value;
    const row = await store.get("nvconfig", "cfg", "recovery").catch(() => null);
    const value = { readFromSecondary: configured && row?.readFromSecondary === true, since: row?.since || null, by: row?.by || null, reason: row?.reason || null };
    modeCache = { at: Date.now(), value };
    return value;
  }

  async function setMode(on, admin, reason) {
    if (on && !configured) throw new AppError(409, "NO_SECONDARY", "No secondary storage account is configured.");
    await store.upsert("nvconfig", { partitionKey: "cfg", rowKey: "recovery", readFromSecondary: Boolean(on), since: new Date().toISOString(), by: admin.key, reason: String(reason || "").slice(0, 300) });
    modeCache = null;
    return getMode();
  }

  // Storage to READ from right now.
  async function readStorage() {
    return (await getMode()).readFromSecondary ? secondary : primary;
  }

  async function hashOf(storage, path) {
    const started = Date.now();
    const { stream, size } = await storage.downloadStream(path);
    const h = crypto.createHash("sha256");
    for await (const c of stream) h.update(c);
    return { sha256: h.digest("hex"), size, ms: Date.now() - started };
  }

  async function replicaStatus(path, { verify = false } = {}) {
    const out = { configured, path, primary: null, replica: null, rules: [], integrity: null };
    try {
      const p = await primary.getProperties(path);
      out.primary = { lastModified: p.lastModified, size: p.contentLength };
      out.rules = (p.objectReplicationSourceProperties || []).flatMap((pol) => (pol.rules || []).map((x) => ({ policyId: pol.policyId, ruleId: x.ruleId, status: x.replicationStatus })));
    } catch (err) {
      out.primary = { error: err.code || "unavailable" };
    }
    if (!configured) return out;
    try {
      const s = await secondary.getProperties(path);
      out.replica = { exists: true, lastModified: s.lastModified, size: s.contentLength };
    } catch (err) {
      out.replica = { exists: false, error: err.code === "FILE_NOT_FOUND" ? "not replicated (yet)" : err.code || "unavailable" };
    }
    if (verify && out.replica?.exists) {
      const [a, b] = await Promise.allSettled([hashOf(primary, path), hashOf(secondary, path)]);
      out.integrity = {
        primarySha256: a.status === "fulfilled" ? a.value.sha256 : null,
        replicaSha256: b.status === "fulfilled" ? b.value.sha256 : null,
        replicaReadMs: b.status === "fulfilled" ? b.value.ms : null,
      };
      out.integrity.match = Boolean(out.integrity.primarySha256 && out.integrity.primarySha256 === out.integrity.replicaSha256);
      out.integrity.checkedAt = new Date().toISOString();
    }
    return out;
  }

  async function replicaLink(path, opts) {
    if (!configured) throw new AppError(409, "NO_SECONDARY", "No secondary storage account is configured.");
    await secondary.getProperties(path); // 404 if not replicated
    return secondary.createSasUrl(path, opts);
  }

  return { configured, secondary, getMode, setMode, readStorage, replicaStatus, replicaLink, secondaryInfo: () => (configured ? { account: secondary.accountName, container: secondary.containerName } : null) };
}

module.exports = { createRecovery };
