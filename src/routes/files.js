// File routes: the mandatory Task 4 functionality (upload, list, preview,
// download, SAS links) plus versions, tiers, delete/recover.
//
// Every route that takes a file id runs authorize() first (src/files/policy.js):
// users only reach their own files and the shared library; another user's file
// answers 404 exactly like a missing file.
"use strict";

const express = require("express");
const multer = require("multer");
const { AppError } = require("../errors");
const { describeName } = require("../fileTypes");
const { validateVersionId, contentDisposition } = require("../names");
const { summarize } = require("../storage");
const { authorize, classify, visibleTo, userPrefix, displayName } = require("../files/policy");
const { can } = require("../identity/users");
const { createUploadEngine } = require("../uploadEngine");
const { encodeKey } = require("../state/store");
const { createRegionInfo } = require("../infra/region");

function fileRoutes(ctx) {
  const { config, storage, containers, store, activity, recovery, scan, processor, shareLinks, logger, limiters, state } = ctx;
  const api = express.Router();
  const scanOn = config.scan.mode !== "off";
  const proxy = config.downloadMode === "proxy";
  const record = (req, evt) => activity.record({ user: req.user.key, ip: req.ip, correlationId: req.id, ...evt });
  const idParam = (req) => req.params.id;
  const enc = encodeURIComponent;
  const region = createRegionInfo({ emulator: storage.isEmulator });
  region.get(); // resolve once at start-up, off the request path

  async function ensureWritable() {
    if ((await recovery.getMode()).readFromSecondary) {
      throw new AppError(503, "READ_ONLY_RECOVERY", "Nimbus Vault is in recovery mode: files are served read-only from the replica. Changes are disabled until an administrator ends recovery mode.");
    }
  }

  // Scan state of a file in the uploads container, as users see it.
  function scanState(file) {
    if (!scanOn) return "not-scanned";
    return file.scan === "clean" ? "clean" : "unverified";
  }
  function assertDownloadable(req, file) {
    if (!scanOn) return;
    if (file.metadata?.nvscan === "clean") return;
    if (can(req.user, "files.any")) return; // administrators may inspect unverified shared files
    throw new AppError(409, "NOT_VERIFIED", "This file has not been verified by the malware scanner yet, so it cannot be opened.");
  }

  const ownerNames = async () => {
    const map = new Map();
    for (const u of await ctx.users.list()) map.set(u.ownerKey, u.name);
    return map;
  };

  // ---------- status ----------
  api.get("/status", async (req, res) => {
    const fresh = req.query.fresh === "1";
    const [connection, info, mode, stateCheck, where] = await Promise.all([storage.checkConnection(), storage.getServiceInfo(), recovery.getMode(), store.check(), region.get()]);
    let privacy = null;
    if (connection.ok) {
      privacy = await storage.getPrivacyStatus({ fresh });
      if (!state.versioningObserved) {
        try { state.versioningObserved = (await storage.listInventory()).versioningObserved; } catch { /* reported via connection */ }
      }
    }
    state.softDelete = info.softDelete;
    state.softDeleteAt = Date.now();
    res.json({
      connection: { ok: connection.ok, containerExists: connection.containerExists, error: connection.error || null, code: connection.code || null },
      account: storage.accountName,
      container: storage.containerName,
      endpoint: storage.containerUrl,
      emulator: storage.isEmulator,
      storageAuth: storage.authMethod === "shared-key" ? "Account key (service SAS)" : "Managed identity / Entra ID (user delegation SAS)",
      accountKind: info.accountKind,
      sku: info.skuName,
      privacy,
      softDelete: info.softDelete,
      versioning: { detected: state.versioningObserved },
      sas: { minutes: config.sasMinutes, permissions: "read", protocol: storage.containerUrl.startsWith("https") ? "HTTPS only" : "HTTP (emulator)", scope: "single blob" },
      limits: { maxUploadMb: config.maxUploadMb, maxFilesPerUpload: config.maxFilesPerUpload, allowedExtensions: [...config.allowedExtensions].sort() },
      auth: { mode: config.auth.mode },
      features: {
        profile: config.profile,
        stateStore: store.kind,
        stateHealthy: stateCheck.ok,
        malwareScanning: config.scan.mode,
        processing: config.processingMode,
        downloadMode: config.downloadMode,
        recoveryMode: mode.readFromSecondary,
        secondaryConfigured: recovery.configured,
        soar: Boolean(config.soar.queue),
        sentinel: Boolean(config.sentinel.workspaceResourceId),
        logAnalytics: Boolean(config.logsIngestion.endpoint),
      },
      instance: config.instance.name,
      region: { location: where.location, name: where.displayName, zone: where.zone, vmSize: where.vmSize, source: where.source },
      monitoring: {
        applicationInsights: Boolean(ctx.telemetry?.enabled),
        azureMonitorMetrics: Boolean(ctx.monitor?.configured),
        activityPersistence: activity.status(),
      },
      tiers: require("../storage").TIERS,
    });
  });

  // ---------- listing ----------
  async function visibleInventory(req) {
    const source = await recovery.readStorage();
    const inv = await source.listInventory();
    state.versioningObserved ||= inv.versioningObserved;
    const all = req.query.scope === "all" && can(req.user, "files.any");
    const names = can(req.user, "files.any") ? await ownerNames() : new Map();
    const map = (f) => {
      const c = classify(f.name, req.user);
      return { ...f, id: f.name, name: displayName(f.name), scope: c.scope, owner: c.scope === "other" ? names.get(c.ownerKey) || c.ownerKey : c.scope === "mine" ? req.user.name : "Shared library", scanStatus: scanState(f) };
    };
    return {
      files: inv.files.filter((f) => visibleTo(req.user, f.name, { all })).map(map),
      trash: inv.trash.filter((f) => visibleTo(req.user, f.name, { all })).map((t) => ({ ...t, id: t.name, name: displayName(t.name), scope: classify(t.name, req.user).scope })),
      versioningObserved: inv.versioningObserved,
    };
  }

  // Files the pipeline still holds (pending, failed or quarantined) for this user.
  async function pipelineItems(req, all) {
    if (!scanOn) return [];
    const rows = await scan.listRecords();
    return rows
      .filter((r) => r.status !== "clean" && (r.ownerKey === req.user.ownerKey || (all && can(req.user, "files.any"))))
      .map((r) => ({ id: r.path, name: displayName(r.path), status: r.status, uploadedAt: r.uploadedAt, updatedAt: r.updatedAt, scanResult: r.scanResult, threats: r.status === "quarantined" ? r.threats : [], error: r.status === "failed" ? r.lastError : null }));
  }

  api.get("/files", async (req, res) => {
    const inv = await visibleInventory(req);
    const procIndex = processor ? new Map((await processor.listResults()).map((p) => [p.path, p])) : new Map();
    for (const f of inv.files) {
      const p = procIndex.get(f.id);
      f.processing = p ? { status: p.status, sha256: p.sha256 } : null;
    }
    const pipeline = await pipelineItems(req, req.query.scope === "all");
    res.json({ files: inv.files, pipeline, summary: summarize(inv.files, inv.trash), versioningDetected: state.versioningObserved, recoveryMode: (await recovery.getMode()).readFromSecondary });
  });

  // ---------- upload ----------
  const engine = createUploadEngine({ storage, config, logger });
  const uploader = multer({
    storage: engine,
    defParamCharset: "utf8",
    limits: { fileSize: config.maxUploadBytes, files: config.maxFilesPerUpload, fields: 10, fieldSize: 1024, parts: config.maxFilesPerUpload + 10 },
  });
  const requireMultipart = (req, _res, next) =>
    req.is("multipart/form-data") ? next() : next(new AppError(415, "NOT_MULTIPART", "Send files as multipart/form-data in the 'files' field."));

  const takenAnywhere = async (n) => (await storage.exists(n)) || (scanOn && (await containers.incoming.exists(n)));

  async function afterUpload(req, u) {
    if (scanOn) {
      await scan.registerPending({ path: u.id, etag: u.etag, uploadedBy: req.user.key, mode: req.uploadPlan.mode === "replace" ? "replace" : "create", targetEtag: req.uploadPlan.etag });
    } else if (config.processingMode === "inline" && processor) {
      processor.processFile(u.id, { correlationId: req.id }).catch(() => {}); // asynchronous: never blocks the upload response
    }
  }

  async function sendUploadResult(req, res) {
    const all = req.files || [];
    if (!all.length) throw new AppError(400, "NO_FILES", "No files received.");
    const uploaded = all.filter((f) => !f.rejected).map((f) => ({ id: f.blobName, name: displayName(f.blobName), size: f.size, versionId: f.versionId, etag: f.etag, renamed: f.renamed, contentType: f.contentType, status: scanOn ? "pending-scan" : "stored" }));
    const failed = all.filter((f) => f.rejected).map((f) => ({ name: f.originalname, status: f.error.status, code: f.error.code, error: f.error.message }));
    for (const u of uploaded) {
      if (u.versionId) state.versioningObserved = true;
      await afterUpload(req, u);
      record(req, { type: req.uploadPlan.mode === "replace" ? "new-version" : "upload", file: u.id, detail: `${u.size} bytes${scanOn ? ", waiting for malware scan" : ""}` });
      delete u.etag;
    }
    for (const f of failed) record(req, { type: "upload", outcome: "failure", file: f.name, detail: f.code });
    const status = failed.length === 0 ? 201 : uploaded.length === 0 ? failed[0].status : 207;
    res.status(status).json({ uploaded, failed, scanning: scanOn });
  }

  api.post(
    "/upload",
    limiters.upload,
    requireMultipart,
    async (req, _res, next) => {
      try {
        await ensureWritable();
        if (!can(req.user, "files.own")) throw new AppError(403, "FORBIDDEN", "Your role cannot upload files.");
        const conflict = req.query.conflict || "reject";
        if (!["reject", "rename"].includes(conflict)) throw new AppError(400, "BAD_REQUEST", "conflict must be 'reject' or 'rename'.");
        req.uploadPlan = { mode: conflict === "rename" ? "rename" : "create", user: req.user.key, prefix: userPrefix(req.user), storage: scanOn ? containers.incoming : storage, exists: takenAnywhere, scanned: scanOn };
        next();
      } catch (err) { next(err); }
    },
    uploader.array("files", config.maxFilesPerUpload),
    sendUploadResult
  );

  api.post(
    "/files/:id/versions",
    limiters.upload,
    requireMultipart,
    async (req, _res, next) => {
      try {
        await ensureWritable();
        const { path } = authorize(req.user, idParam(req), "write");
        const props = await storage.getProperties(path);
        if (!props.versionId && !state.versioningObserved) {
          throw new AppError(409, "VERSIONING_DISABLED", "Blob versioning is not enabled on this storage account, so replacing the file would lose the old content. Enable versioning in Azure Portal → Storage account → Data protection.");
        }
        if (scanOn && (await containers.incoming.exists(path))) throw new AppError(409, "SCAN_IN_PROGRESS", "A new version of this file is already waiting for the malware scan.");
        req.uploadPlan = { mode: "replace", target: path, etag: props.etag, user: req.user.key, storage: scanOn ? containers.incoming : storage, scanned: scanOn };
        next();
      } catch (err) { next(err); }
    },
    uploader.array("files", 1),
    sendUploadResult
  );

  // ---------- download / links / preview ----------
  async function streamFile(req, res, path, versionId, disposition) {
    const source = await recovery.readStorage();
    const { stream, size, contentType } = await source.downloadStream(path, versionId);
    const t = describeName(path);
    const inlineSafe = disposition === "inline" && ["image", "pdf", "video", "audio"].includes(t.preview) && !t.active;
    res.set({
      "Content-Type": inlineSafe ? t.mime : contentType || "application/octet-stream",
      "Content-Length": String(size),
      "Content-Disposition": contentDisposition(inlineSafe ? "inline" : "attachment", displayName(path)),
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "sandbox; default-src 'none'; img-src 'self'; media-src 'self'",
      "Cache-Control": "private, no-store",
    });
    stream.on("error", () => res.destroy());
    stream.pipe(res);
  }

  api.get("/download/:id", async (req, res) => {
    const { path } = authorize(req.user, idParam(req), proxy ? "read" : "link");
    const versionId = validateVersionId(req.query.versionId);
    const source = await recovery.readStorage();
    const props = await source.getProperties(path, versionId);
    assertDownloadable(req, props);
    record(req, { type: "download", file: path, detail: `${proxy ? "streamed by server" : "SAS link issued"}${versionId ? `, version ${versionId}` : ""}${source !== storage ? ", from replica" : ""}` });
    if (proxy) return streamFile(req, res, path, versionId, "attachment");
    const { url } = await source.createSasUrl(path, { versionId, disposition: "attachment", contentType: props.contentType || describeName(path).mime });
    res.redirect(302, url);
  });

  // Same-origin streaming (private-network profile, and previews in proxy mode).
  api.get("/files/:id/content", async (req, res) => {
    const { path } = authorize(req.user, idParam(req), "read");
    const versionId = validateVersionId(req.query.versionId);
    const source = await recovery.readStorage();
    assertDownloadable(req, await source.getProperties(path, versionId));
    await streamFile(req, res, path, versionId, req.query.disposition === "inline" ? "inline" : "attachment");
  });

  api.get("/link/:id", async (req, res) => {
    const purpose = req.query.purpose || "share";
    if (!["preview", "share"].includes(purpose)) throw new AppError(400, "BAD_REQUEST", "purpose must be 'preview' or 'share'.");
    const { path } = authorize(req.user, idParam(req), purpose === "share" || !proxy ? "link" : "read");
    const versionId = validateVersionId(req.query.versionId);
    const t = describeName(path);
    const source = await recovery.readStorage();
    const props = await source.getProperties(path, versionId); // verifies the blob exists first
    assertDownloadable(req, props);
    const inlineSafe = ["image", "pdf", "video", "audio"].includes(t.preview) && !(purpose === "share" && t.active);
    if (purpose === "preview" && !inlineSafe) throw new AppError(400, "NOT_PREVIEWABLE", "This file type has no inline preview.");
    if (proxy) {
      if (purpose === "preview") return res.json({ url: `/api/files/${enc(path)}/content?disposition=inline${versionId ? `&versionId=${enc(versionId)}` : ""}`, expiresOn: null, minutes: null, disposition: "inline", via: "server" });
      const link = shareLinks.create({ path, user: req.user, etag: props.etag, minutes: config.sasMinutes });
      record(req, { type: "share-link", file: path, detail: `app link, expires ${link.expiresOn}` });
      return res.json({ url: `${req.protocol}://${req.get("host")}/s/${link.token}`, expiresOn: link.expiresOn, minutes: config.sasMinutes, disposition: "attachment", via: "server" });
    }
    const link = await source.createSasUrl(path, { versionId, disposition: inlineSafe ? "inline" : "attachment", contentType: inlineSafe ? t.mime : props.contentType || t.mime });
    record(req, { type: purpose === "share" ? "share-link" : "sas.preview", file: path, detail: `expires ${link.expiresOn}` });
    res.json({ url: link.url, expiresOn: link.expiresOn, minutes: link.minutes, disposition: inlineSafe ? "inline" : "attachment", via: "sas" });
  });

  api.get("/files/:id/text", async (req, res) => {
    const { path } = authorize(req.user, idParam(req), "read");
    const versionId = validateVersionId(req.query.versionId);
    const t = describeName(path);
    if (t.preview !== "text") throw new AppError(400, "NOT_TEXT", "This file is not a text file.");
    const source = await recovery.readStorage();
    assertDownloadable(req, await source.getProperties(path, versionId));
    const head = await source.readHead(path, versionId, config.textPreviewBytes);
    res.set({
      "Content-Type": "text/plain; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "sandbox; default-src 'none'",
      "Content-Disposition": "inline",
      "X-Preview-Truncated": head.truncated ? "1" : "0",
      "X-File-Size": String(head.size),
    });
    res.send(head.buffer);
  });

  // Everything the details panel shows about one file.
  api.get("/files/:id/details", async (req, res) => {
    const { path, scope } = authorize(req.user, idParam(req), "read");
    const props = await (await recovery.readStorage()).getProperties(path);
    const scanRow = scanOn ? await store.get("nvscans", "f", encodeKey(path)) : null;
    res.json({
      id: path,
      name: displayName(path),
      scope,
      size: props.contentLength,
      contentType: props.contentType,
      modified: props.lastModified,
      tier: props.accessTier || null,
      versionId: props.versionId || null,
      scan: { mode: config.scan.mode, status: scanOn ? (props.metadata?.nvscan === "clean" ? "clean" : "unverified") : "not-scanned", scannedAt: props.metadata?.nvscanat || scanRow?.scanFinishedAt || null, result: scanRow?.scanResult || null },
      processing: processor ? await processor.getResult(path) : null,
      replication: (props.objectReplicationSourceProperties || []).flatMap((pol) => (pol.rules || []).map((r) => ({ policyId: pol.policyId, ruleId: r.ruleId, status: r.replicationStatus }))),
      uploadedBy: props.metadata?.uploadedby ? decodeURIComponent(props.metadata.uploadedby) : null,
    });
  });

  // ---------- versions ----------
  api.get("/files/:id/versions", async (req, res) => {
    const { path } = authorize(req.user, idParam(req), "read");
    const versions = await (await recovery.readStorage()).listVersions(path);
    if (versions.length) state.versioningObserved = true;
    res.json({ id: path, name: displayName(path), versioningDetected: state.versioningObserved, versions: versions.map((v) => ({ ...v, restorable: !scanOn || v.scan === "clean" })) });
  });

  api.post("/files/:id/versions/:versionId/restore", async (req, res) => {
    await ensureWritable();
    const { path } = authorize(req.user, idParam(req), "write");
    const versionId = validateVersionId(req.params.versionId);
    if (!versionId) throw new AppError(400, "INVALID_VERSION", "Invalid version id.");
    if (scanOn) {
      const v = await storage.getProperties(path, versionId);
      if (v.metadata?.nvscan !== "clean") throw new AppError(409, "VERSION_NOT_VERIFIED", "This version was never verified clean by the malware scanner, so it cannot be restored.");
    }
    const r = await storage.restoreVersion(path, versionId);
    record(req, { type: "restore-version", file: path, detail: `restored ${versionId}` });
    res.json({ restored: path, fromVersion: versionId, newVersionId: r.versionId });
  });

  // ---------- access tier ----------
  api.put("/files/:id/tier", express.json({ limit: "1kb" }), async (req, res) => {
    await ensureWritable();
    const { path } = authorize(req.user, idParam(req), "write");
    const { TIERS } = require("../storage");
    const tier = req.body?.tier;
    if (!TIERS.includes(tier)) throw new AppError(400, "INVALID_TIER", `Tier must be one of ${TIERS.join(", ")}.`);
    await storage.getProperties(path);
    await storage.setTier(path, tier);
    record(req, { type: "tier-change", file: path, detail: tier });
    res.json({ id: path, tier });
  });

  // ---------- delete / trash / recover ----------
  async function softDeleteInfo() {
    if (state.softDelete === undefined || Date.now() - (state.softDeleteAt || 0) > 5 * 60_000) {
      state.softDelete = (await storage.getServiceInfo()).softDelete;
      state.softDeleteAt = Date.now();
    }
    return state.softDelete;
  }

  api.delete("/files/:id", async (req, res) => {
    await ensureWritable();
    const { path } = authorize(req.user, idParam(req), "write");
    try {
      await storage.deleteFile(path);
    } catch (err) {
      record(req, { type: "delete", outcome: "failure", file: path, detail: err.code });
      throw err;
    }
    const sd = await softDeleteInfo();
    const recoverable = state.versioningObserved || Boolean(sd?.enabled);
    record(req, { type: "delete", file: path, detail: recoverable ? "recoverable" : "permanent" });
    res.json({ deleted: path, recoverable });
  });

  api.get("/trash", async (req, res) => {
    const inv = await visibleInventory(req);
    res.json({ items: inv.trash, softDelete: await softDeleteInfo(), versioningDetected: state.versioningObserved });
  });

  api.post("/trash/:id/recover", async (req, res) => {
    await ensureWritable();
    const { path } = authorize(req.user, idParam(req), "write");
    try {
      const r = await storage.recoverDeleted(path);
      record(req, { type: "recover", file: path, detail: r.via });
      res.json({ recovered: path, via: r.via });
    } catch (err) {
      record(req, { type: "recover", outcome: "failure", file: path, detail: err.code });
      throw err;
    }
  });

  return api;
}

module.exports = { fileRoutes };
