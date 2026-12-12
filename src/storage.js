// Everything that talks to Azure Blob Storage lives in this file.
//
// Two ways to authenticate (chosen in config.js):
//   * shared-key  – AZURE_STORAGE_CONNECTION_STRING (account key). SAS tokens
//                   are signed with the account key ("service SAS").
//   * entra-id    – AZURE_STORAGE_ACCOUNT_URL + managed identity / az login.
//                   No key exists at all; SAS tokens are "user delegation SAS",
//                   signed with a short-lived key that Azure issues to the identity.
// Either way the key or token never leaves the server.
"use strict";

const {
  BlobServiceClient,
  BlobSASPermissions,
  SASProtocol,
  generateBlobSASQueryParameters,
} = require("@azure/storage-blob");
const { AppError, fromAzureError } = require("./errors");
const { describeName } = require("./fileTypes");
const { contentDisposition } = require("./names");

const TIERS = ["Hot", "Cool", "Cold"]; // Archive is excluded on purpose (hours to rehydrate, extra cost)

// ---------------------------------------------------------------------------
// Pure helpers (no network) – unit-tested directly.
// ---------------------------------------------------------------------------

// A listing with include=versions,deleted returns one entry per version and per
// soft-deleted blob. Group them by name and work out what the user sees:
//   files – names that have a current (live) blob
//   trash – names with no live blob that can still be recovered, either
//           because a previous VERSION exists (versioning) or because the blob
//           is SOFT-DELETED (soft delete without versioning).
function buildInventory(items) {
  const groups = new Map();
  for (const it of items) {
    if (!groups.has(it.name)) groups.set(it.name, []);
    groups.get(it.name).push(it);
  }
  const files = [];
  const trash = [];
  let versioningObserved = false;

  for (const [name, entries] of groups) {
    if (entries.some((e) => e.versionId)) versioningObserved = true;
    const live = entries.find((e) => !e.deleted && (e.isCurrentVersion === true || !e.versionId));
    const versions = entries.filter((e) => e.versionId && !e.deleted);
    const softDeletedBase = entries.find((e) => e.deleted && !e.versionId);

    if (live) {
      files.push(toFile(name, live, versions.length));
      continue;
    }
    const latest = [...versions].sort((a, b) => (a.versionId < b.versionId ? 1 : -1))[0];
    const source = softDeletedBase || latest;
    if (!source) continue; // e.g. only soft-deleted versions remain – not shown
    trash.push({
      name,
      size: source.properties.contentLength ?? null,
      contentType: source.properties.contentType || describeName(name).mime,
      kind: describeName(name).kind,
      lastModified: source.properties.lastModified ?? null,
      deletedOn: softDeletedBase?.properties.deletedOn ?? null,
      remainingRetentionDays: softDeletedBase?.properties.remainingRetentionDays ?? null,
      recoverableVia: softDeletedBase ? "soft-delete" : "version",
      latestVersionId: latest?.versionId ?? null,
      versionCount: versions.length,
    });
  }
  files.sort((a, b) => new Date(b.modified) - new Date(a.modified));
  trash.sort((a, b) => new Date(b.deletedOn || b.lastModified) - new Date(a.deletedOn || a.lastModified));
  return { files, trash, versioningObserved };
}

function toFile(name, item, versionCount) {
  const p = item.properties || {};
  const t = describeName(name);
  return {
    name,
    size: p.contentLength ?? 0,
    type: p.contentType || t.mime,
    kind: t.kind,
    preview: t.preview,
    modified: p.lastModified,
    created: p.createdOn ?? null,
    tier: p.accessTier || null,
    tierInferred: Boolean(p.accessTierInferred),
    etag: p.etag,
    versionId: item.versionId ?? null,
    versionCount,
    scan: item.metadata?.nvscan || null, // "clean" when released by the malware pipeline
    uploadedBy: item.metadata?.uploadedby ? safeDecode(item.metadata.uploadedby) : null,
    replication: (item.objectReplicationSourceProperties || []).flatMap((pol) => (pol.rules || []).map((r) => ({ policyId: pol.policyId, ruleId: r.ruleId, status: r.replicationStatus }))),
  };
}

function safeDecode(v) {
  try { return decodeURIComponent(v); } catch { return v; }
}

function summarize(files, trash) {
  const byKind = {};
  const byTier = {};
  let totalBytes = 0;
  let versions = 0;
  for (const f of files) {
    totalBytes += f.size || 0;
    byKind[f.kind] = byKind[f.kind] || { count: 0, bytes: 0 };
    byKind[f.kind].count++;
    byKind[f.kind].bytes += f.size || 0;
    const tier = f.tier || "Unknown";
    byTier[tier] = byTier[tier] || { count: 0, bytes: 0 };
    byTier[tier].count++;
    byTier[tier].bytes += f.size || 0;
    versions += Math.max(0, (f.versionCount || 0) - 1); // previous versions only
  }
  return { fileCount: files.length, totalBytes, byKind, byTier, previousVersions: versions, trashCount: trash.length };
}

// ---------------------------------------------------------------------------
// Storage client
// ---------------------------------------------------------------------------

function createStorage(config, { logger, credential, containerName, shared } = {}) {
  const s = { ...config.storage, containerName: containerName || config.storage.containerName };
  // Several containers (uploads, incoming, quarantine) share ONE client and ONE
  // user delegation key cache.
  shared = shared || { service: null, delegation: { key: null } };
  let service = shared.service;
  if (service) {
    // reuse
  } else if (s.authMethod === "shared-key") {
    service = BlobServiceClient.fromConnectionString(s.connectionString, { retryOptions: { maxTries: 3 } });
  } else {
    // Loaded only when needed; works with App Service managed identity and `az login` locally.
    const cred = credential || new (require("@azure/identity").DefaultAzureCredential)();
    service = new BlobServiceClient(s.accountUrl, cred, { retryOptions: { maxTries: 3 } });
  }
  shared.service = service;
  const container = service.getContainerClient(s.containerName);
  const https = container.url.startsWith("https://");
  const blob = (name, versionId) => {
    const c = container.getBlobClient(name);
    return versionId ? c.withVersion(versionId) : c;
  };

  const timeout = (ms) => AbortSignal.timeout(ms);
  const wrap = async (fn) => {
    try {
      return await fn();
    } catch (err) {
      throw fromAzureError(err);
    }
  };

  // ---- connection / configuration checks ---------------------------------

  async function checkConnection() {
    try {
      const props = await container.getProperties({ abortSignal: timeout(8000) });
      return { ok: true, containerExists: true, publicAccessLevel: props.blobPublicAccess || "private" };
    } catch (err) {
      const e = fromAzureError(err);
      logger?.warn("storage connection check failed", { code: e.code, error: err });
      return { ok: false, containerExists: e.code === "CONTAINER_NOT_FOUND" ? false : null, code: e.code, error: e.message };
    }
  }

  async function ensureContainer() {
    // Created WITHOUT a public access level = private.
    const r = await wrap(() => container.createIfNotExists());
    if (r.succeeded) logger?.info("created private container", { container: s.containerName });
    return r.succeeded;
  }

  // Proves privacy by actually trying anonymous requests, instead of trusting a setting.
  // The probes are tagged so the Sentinel "unauthorized requests" rule can ignore
  // this self-check (sentinel/rules/unauthorized-storage-access.kql). Cached for
  // 5 minutes so the app does not flood the storage logs with refused requests.
  const SELF_CHECK = { "user-agent": "nimbus-vault-privacy-self-check" };
  let privacyCache = null;
  async function getPrivacyStatus({ fresh = false } = {}) {
    if (!fresh && privacyCache && Date.now() - privacyCache.at < 300_000) return privacyCache.value;
    const value = { verified: false, checkedAt: new Date().toISOString() };
    try {
      const props = await container.getProperties({ abortSignal: timeout(8000) });
      value.containerAccessLevel = props.blobPublicAccess || "private";

      const listRes = await fetch(`${container.url}?restype=container&comp=list`, { headers: SELF_CHECK, signal: timeout(8000) });
      value.anonymousList = { status: listRes.status, errorCode: listRes.headers.get("x-ms-error-code") };
      await listRes.body?.cancel();

      let sample = null;
      for await (const b of container.listBlobsFlat()) { sample = b.name; break; }
      if (sample) {
        const blobRes = await fetch(blob(sample).url, { headers: SELF_CHECK, signal: timeout(8000) });
        value.anonymousRead = { status: blobRes.status, errorCode: blobRes.headers.get("x-ms-error-code") };
        await blobRes.body?.cancel();
      } else {
        value.anonymousRead = null; // container empty: nothing to probe yet
      }
      const denied = (r) => r && r.status >= 400;
      value.accountBlocksPublicAccess = value.anonymousList.errorCode === "PublicAccessNotPermitted";
      value.verified = value.containerAccessLevel === "private" && denied(value.anonymousList) && (value.anonymousRead === null || denied(value.anonymousRead));
      value.isPublic = !denied(value.anonymousList) || (value.anonymousRead && !denied(value.anonymousRead));
    } catch (err) {
      value.error = fromAzureError(err).message;
    }
    privacyCache = { at: Date.now(), value };
    return value;
  }

  // SKU and kind never change, so ask once. "Get Account Information" is NOT
  // allowed for a managed identity with Storage Blob Data Contributor (found live:
  // 403 AuthorizationPermissionMismatch on every status refresh, which the Sentinel
  // "unauthorized requests" rule rightly reported). After a 403 we stop asking.
  let accountInfo = null; // { skuName, accountKind } | "denied"
  async function getServiceInfo() {
    const info = { skuName: null, accountKind: null, softDelete: null };
    if (accountInfo === null) {
      try {
        const a = await service.getAccountInfo({ abortSignal: timeout(8000) });
        accountInfo = { skuName: a.skuName || null, accountKind: a.accountKind || null };
      } catch (err) {
        if (err.statusCode === 403) accountInfo = "denied";
        logger?.debug("getAccountInfo failed", { error: err });
      }
    }
    if (accountInfo && accountInfo !== "denied") Object.assign(info, accountInfo);
    try {
      const p = await service.getProperties({ abortSignal: timeout(8000) });
      const r = p.deleteRetentionPolicy;
      info.softDelete = r ? { enabled: Boolean(r.enabled), days: r.enabled ? r.days ?? null : null } : { enabled: false, days: null };
    } catch (err) {
      info.softDelete = null; // unknown (e.g. identity lacks permission)
      logger?.debug("getProperties (service) failed", { error: err });
    }
    return info;
  }

  // ---- listing --------------------------------------------------------------

  async function listInventory() {
    return wrap(async () => {
      const items = [];
      try {
        for await (const b of container.listBlobsFlat({ includeVersions: true, includeDeleted: true, includeMetadata: true })) items.push(b);
      } catch (err) {
        // Some auth setups can't list versions/deleted blobs: fall back to the plain list.
        if (err.statusCode !== 403 && err.statusCode !== 400) throw err;
        items.length = 0;
        for await (const b of container.listBlobsFlat({ includeMetadata: true })) items.push(b);
      }
      return buildInventory(items);
    });
  }

  async function listVersions(name) {
    return wrap(async () => {
      const out = [];
      for await (const b of container.listBlobsFlat({ prefix: name, includeVersions: true, includeMetadata: true })) {
        if (b.name !== name || !b.versionId) continue;
        out.push({
          versionId: b.versionId,
          isCurrent: b.isCurrentVersion === true,
          size: b.properties.contentLength ?? 0,
          contentType: b.properties.contentType || null,
          modified: b.properties.lastModified,
          tier: b.properties.accessTier || null,
          scan: b.metadata?.nvscan || null,
        });
      }
      return out.sort((a, b) => (a.versionId < b.versionId ? 1 : -1));
    });
  }

  const exists = (name) => wrap(() => blob(name).exists());
  const getProperties = (name, versionId) => wrap(() => blob(name, versionId).getProperties());

  // ---- writes ----------------------------------------------------------------

  // Streams the upload straight to Azure in 4 MB blocks (never the whole file in RAM).
  // mode "create"  -> If-None-Match: *  (atomic: fails if the name already exists)
  // mode "replace" -> If-Match: <etag>   (atomic: fails if someone changed it meanwhile)
  async function uploadStream(name, stream, { contentType, mode = "create", etag, signal, metadata } = {}) {
    const conditions = mode === "create" ? { ifNoneMatch: "*" } : { ifMatch: etag };
    return wrap(async () => {
      const r = await container.getBlockBlobClient(name).uploadStream(stream, 4 * 1024 * 1024, 4, {
        blobHTTPHeaders: { blobContentType: contentType },
        conditions,
        abortSignal: signal,
        metadata,
      });
      return { etag: r.etag, versionId: r.versionId ?? null, lastModified: r.lastModified };
    });
  }

  // ifMatch: only delete the exact content that was checked (malware pipeline).
  const deleteFile = (name, { ifMatch } = {}) =>
    wrap(async () => {
      await blob(name).delete({ deleteSnapshots: "include", conditions: ifMatch ? { ifMatch } : undefined });
    });

  const setMetadata = (name, metadata, { ifMatch } = {}) => wrap(() => blob(name).setMetadata(metadata, { conditions: ifMatch ? { ifMatch } : undefined }));

  // Server-side copy from another container of the SAME account (incoming →
  // uploads/quarantine, version restore). sourceEtag pins the exact content that
  // was scanned: if the source changed since, Azure refuses the copy (412).
  async function copyFrom(source, srcName, dstName, { sourceEtag, sourceVersionId, metadata, mode = "create", ifMatch } = {}) {
    return wrap(async () => {
      const srcClient = source.blobClient(srcName, sourceVersionId);
      const srcUrl = s.authMethod === "shared-key" ? srcClient.url : (await source.createSasUrl(srcName, { versionId: sourceVersionId, minutes: 10 })).url;
      const poller = await blob(dstName).beginCopyFromURL(srcUrl, {
        metadata,
        sourceConditions: sourceEtag ? { ifMatch: sourceEtag } : undefined,
        conditions: mode === "create" ? { ifNoneMatch: "*" } : ifMatch ? { ifMatch } : undefined,
      });
      const result = await poller.pollUntilDone();
      if (result.copyStatus !== "success") throw new AppError(502, "COPY_FAILED", "Azure could not complete the copy.");
      const props = await blob(dstName).getProperties();
      return { etag: props.etag, versionId: props.versionId ?? null };
    });
  }

  // Streams a blob through the server (private-network profile, processing).
  async function downloadStream(name, versionId, { offset = 0, count } = {}) {
    return wrap(async () => {
      const res = await blob(name, versionId).download(offset, count);
      return { stream: res.readableStreamBody, size: res.contentLength ?? 0, contentType: res.contentType, etag: res.etag, metadata: res.metadata || {} };
    });
  }

  const setTier = (name, tier) => {
    if (!TIERS.includes(tier)) throw new AppError(400, "INVALID_TIER", `Tier must be one of ${TIERS.join(", ")}.`);
    return wrap(() => blob(name).setAccessTier(tier));
  };

  // Restoring a version = copying it over the current blob. With versioning on,
  // the content being replaced is itself kept as a version, so nothing is lost.
  async function restoreVersion(name, versionId) {
    return wrap(async () => {
      await blob(name, versionId).getProperties(); // 404 if the version does not exist
      const source = s.authMethod === "shared-key" ? blob(name, versionId).url : (await createSasUrl(name, { versionId, minutes: 5 })).url;
      const poller = await blob(name).beginCopyFromURL(source);
      const result = await poller.pollUntilDone();
      if (result.copyStatus !== "success") throw new AppError(502, "RESTORE_FAILED", "Azure could not restore this version.");
      const props = await blob(name).getProperties();
      return { versionId: props.versionId ?? null };
    });
  }

  async function recoverDeleted(name) {
    return wrap(async () => {
      if (await blob(name).exists()) throw new AppError(409, "FILE_EXISTS", "A file with this name already exists, so the deleted copy cannot be recovered over it.");
      const entries = [];
      for await (const b of container.listBlobsFlat({ prefix: name, includeVersions: true, includeDeleted: true })) {
        if (b.name === name) entries.push(b);
      }
      if (entries.some((e) => e.deleted && !e.versionId)) {
        // Soft delete (versioning off): Undelete Blob brings it back as it was.
        await blob(name).undelete();
        return { via: "soft-delete" };
      }
      const versions = entries.filter((e) => e.versionId && !e.deleted).sort((a, b) => (a.versionId < b.versionId ? 1 : -1));
      if (versions.length) {
        // Versioning on: deleting only removed the current version. Promote the newest previous one.
        await restoreVersion(name, versions[0].versionId);
        return { via: "version", versionId: versions[0].versionId };
      }
      throw new AppError(404, "NOT_RECOVERABLE", "This file can no longer be recovered (retention period ended).");
    });
  }

  // ---- reads ------------------------------------------------------------------

  async function readHead(name, versionId, maxBytes) {
    return wrap(async () => {
      const props = await blob(name, versionId).getProperties();
      const size = props.contentLength ?? 0;
      if (size === 0) return { buffer: Buffer.alloc(0), size, truncated: false };
      const res = await blob(name, versionId).download(0, Math.min(size, maxBytes));
      const chunks = [];
      for await (const c of res.readableStreamBody) chunks.push(c);
      return { buffer: Buffer.concat(chunks), size, truncated: size > maxBytes };
    });
  }

  // ---- SAS -------------------------------------------------------------------

  async function getDelegationKey(expiresOn) {
    // Re-use one user delegation key for up to 1 hour (shared by all containers).
    const cached = shared.delegation.key;
    if (cached && cached.expiresOn - expiresOn > 60_000) return cached.value;
    const start = new Date(Date.now() - 5 * 60_000);
    const end = new Date(Date.now() + 60 * 60_000);
    const value = await service.getUserDelegationKey(start, end);
    shared.delegation.key = { value, expiresOn: end.getTime() };
    return value;
  }

  // Read-only, single-blob, HTTPS-only, short-lived.
  async function createSasUrl(name, { versionId, disposition, contentType, minutes = config.sasMinutes } = {}) {
    return wrap(async () => {
      if (sasDisabled) throw new AppError(409, "SAS_DISABLED", "Direct SAS links are disabled in this deployment profile.");
      const expiresOn = new Date(Date.now() + minutes * 60_000);
      const values = {
        containerName: s.containerName,
        blobName: name,
        versionId,
        permissions: BlobSASPermissions.parse("r"),
        expiresOn,
        // Azure only accepts the token over HTTPS. Azurite (local emulator) is plain http.
        protocol: https ? SASProtocol.Https : SASProtocol.HttpsAndHttp,
        contentDisposition: disposition ? contentDisposition(disposition, name.split("/").pop()) : undefined, // file name only, never the folder path
        contentType,
      };
      let url;
      if (s.authMethod === "shared-key") {
        url = await blob(name, versionId).generateSasUrl(values);
      } else {
        const key = await getDelegationKey(expiresOn.getTime());
        const query = generateBlobSASQueryParameters(values, key, service.accountName).toString();
        url = `${blob(name, versionId).url}${blob(name, versionId).url.includes("?") ? "&" : "?"}${query}`;
      }
      return { url, expiresOn: expiresOn.toISOString(), minutes };
    });
  }

  let sasDisabled = false;
  const self = {
    service,
    container,
    blobClient: blob,
    withContainer: (name) => createStorage(config, { logger, credential, containerName: name, shared }),
    disableSas: () => { sasDisabled = true; },
    accountName: service.accountName,
    containerName: s.containerName,
    containerUrl: container.url,
    blobOrigin: new URL(container.url).origin,
    authMethod: s.authMethod,
    isEmulator: s.isEmulator,
    checkConnection,
    ensureContainer,
    getPrivacyStatus,
    getServiceInfo,
    listInventory,
    listVersions,
    exists,
    getProperties,
    uploadStream,
    deleteFile,
    setTier,
    restoreVersion,
    recoverDeleted,
    readHead,
    createSasUrl,
    copyFrom,
    downloadStream,
    setMetadata,
  };
  return self;
}

module.exports = { createStorage, buildInventory, summarize, TIERS };
