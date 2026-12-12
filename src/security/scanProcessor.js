// Malware pipeline: handles Microsoft Defender for Storage scan results.
//
//   user uploads → "incoming" container → status PENDING (not downloadable)
//   Defender scans the blob → Event Grid → Azure Function → processScanEvent()
//     "No threats found" → copy the EXACT scanned content (ETag-pinned) to
//                          "uploads", mark it nvscan=clean, then delete the source
//     "Malicious"        → copy to "quarantine", then delete the source
//     anything else      → status FAILED (never treated as clean)
//
// Safety properties (each one is unit-tested):
//   * Only genuine MalwareScanningResult events for this account are accepted
//     (and, if configured, only from our Event Grid topic).
//   * Idempotent: Event Grid may deliver an event more than once.
//   * Stale/out-of-order events are ignored: the event's ETag must match the blob
//     that is in "incoming" right now, so a file replaced after scanning can
//     never be released on the strength of the old scan.
//   * The source is deleted only after the copy has completed successfully.
//   * No loops: copies into "uploads"/"quarantine" are scanned again by Defender,
//     but those events never move anything that is already marked clean.
"use strict";

const { validateBlobName, nextAvailableName } = require("../names");
const { encodeKey, mutate } = require("../state/store");
const { classify } = require("../files/policy");

const EVENT_TYPE = "Microsoft.Security.MalwareScanningResult";
const CLEAN = "no threats found";
const MALICIOUS = "malicious";
const TERMINAL = new Set(["clean", "quarantined"]);

// Defender sends the ETag WITHOUT quotes (0x8DE...); the Storage SDK returns it
// WITH quotes ("0x8DE..."). Compare the bare values (found live, 2026-12-11).
const bareEtag = (t) => String(t || "").replace(/"/g, "");
const sameEtag = (a, b) => bareEtag(a) !== "" && bareEtag(a) === bareEtag(b);

const scanKey = (path) => encodeKey(path);

// Pure: validates and normalises an Event Grid event. Returns { ok:false, reason } for anything unusable.
function parseScanEvent(event, { containerUrls, topicId }) {
  if (!event || typeof event !== "object") return { ok: false, reason: "not-an-event" };
  if (event.eventType !== EVENT_TYPE) return { ok: false, reason: "wrong-event-type" };
  if (topicId && String(event.topic || "").toLowerCase() !== topicId.toLowerCase()) return { ok: false, reason: "unexpected-topic" };
  const d = event.data || {};
  if (typeof d.blobUri !== "string" || typeof d.eTag !== "string" || typeof d.scanResultType !== "string") return { ok: false, reason: "missing-fields" };
  let container = null;
  let path = null;
  for (const [name, url] of Object.entries(containerUrls)) {
    if (d.blobUri.startsWith(`${url}/`)) {
      container = name;
      try { path = validateBlobName(decodeURIComponent(d.blobUri.slice(url.length + 1).split("?")[0])); } catch { return { ok: false, reason: "invalid-blob-name" }; }
      break;
    }
  }
  if (!container) return { ok: false, reason: "foreign-blob" }; // another account or container
  const result = d.scanResultType.trim().toLowerCase();
  return {
    ok: true,
    id: String(event.id || ""),
    container,
    path,
    etag: d.eTag,
    result: result === CLEAN ? "clean" : result === MALICIOUS ? "malicious" : "not-scanned",
    rawResult: d.scanResultType.slice(0, 60),
    finishedAt: d.scanFinishedTimeUtc || event.eventTime || null,
    threats: Array.isArray(d.scanResultDetails?.malwareNamesFound) ? d.scanResultDetails.malwareNamesFound.map((x) => String(x).slice(0, 120)).slice(0, 10) : [],
    sha256: typeof d.scanResultDetails?.sha256 === "string" ? d.scanResultDetails.sha256.slice(0, 64) : null,
    reasonNotScanned: d.scanResultDetails?.notScannedReason ? String(d.scanResultDetails.notScannedReason).slice(0, 200) : null,
    correlationId: d.correlationId ? String(d.correlationId).slice(0, 64) : null,
  };
}

function createScanProcessor({ uploads, incoming, quarantine, store, activity, logger, config, onReleased }) {
  const containerUrls = {
    [config.scan.incomingContainer]: incoming.containerUrl,
    [config.scan.quarantineContainer]: quarantine.containerUrl,
    [config.storage.containerName]: uploads.containerUrl,
  };
  const log = (evt) => activity?.record({ user: "system:malware-pipeline", ...evt });

  // Called by the web app when a file lands in "incoming".
  async function registerPending({ path, etag, uploadedBy, mode, targetEtag }) {
    await store.upsert("nvscans", {
      partitionKey: "f",
      rowKey: scanKey(path),
      path,
      ownerKey: classify(path, null).ownerKey || "",
      status: "pending",
      blobEtag: etag || "", // not "etag": that name is the table row's own ETag
      mode: mode || "create",
      targetEtag: targetEtag || "",
      uploadedBy: uploadedBy || "",
      uploadedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
  }

  async function claimEvent(id) {
    if (!id) return true;
    try {
      await store.insert("nvevents", { partitionKey: "scan", rowKey: encodeKey(id), status: "processing", at: new Date().toISOString() });
      return true;
    } catch (err) {
      if (err.code !== "STATE_CONFLICT") throw err;
      const row = await store.get("nvevents", "scan", encodeKey(id));
      return row?.status !== "done"; // a failed earlier attempt may be retried
    }
  }
  const finishEvent = (id, outcome) => id && store.upsert("nvevents", { partitionKey: "scan", rowKey: encodeKey(id), status: "done", outcome, at: new Date().toISOString() });

  async function setRecord(path, patch) {
    return mutate(store, "nvscans", "f", scanKey(path), (cur) => ({ ...cur, ...patch, path, updatedAt: new Date().toISOString() }), { create: { ownerKey: classify(path, null).ownerKey || "" } });
  }

  // Main entry point. Returns { outcome } describing what happened (for logs/tests).
  async function processScanEvent(event) {
    const e = parseScanEvent(event, { containerUrls, topicId: config.scan.eventGridTopicId });
    if (!e.ok) {
      log({ type: "scan.event.rejected", outcome: "failure", detail: e.reason });
      return { outcome: "rejected", reason: e.reason };
    }
    if (!(await claimEvent(e.id))) return { outcome: "duplicate" };
    let result;
    try {
      if (e.container === config.scan.incomingContainer) result = await handleIncoming(e);
      else if (e.container === config.storage.containerName) result = await handleUploads(e);
      else result = { outcome: "ignored", reason: "quarantine-container" }; // never act on quarantine events (no loops)
      await finishEvent(e.id, result.outcome);
      return result;
    } catch (err) {
      logger?.error("scan event processing failed", { path: e.path, error: err });
      await setRecord(e.path, { lastError: String(err.code || err.message).slice(0, 200) }).catch(() => {});
      throw err; // let Event Grid retry (then dead-letter)
    }
  }

  async function handleIncoming(e) {
    const rec = await store.get("nvscans", "f", scanKey(e.path));
    let props;
    try {
      props = await incoming.getProperties(e.path);
    } catch (err) {
      if (err.code !== "FILE_NOT_FOUND") throw err;
      if (rec && TERMINAL.has(rec.status)) return { outcome: "already-processed" };
      await setRecord(e.path, { status: "failed", lastError: "source blob missing" });
      return { outcome: "source-missing" };
    }
    if (!sameEtag(props.etag, e.etag)) {
      // The blob in "incoming" is not the content that was scanned: the result is
      // stale (out-of-order delivery, or the file was replaced after the scan).
      log({ type: "scan.event.stale", outcome: "failure", file: e.path, detail: "event ETag does not match current blob" });
      return { outcome: "stale" };
    }
    e = { ...e, etag: props.etag }; // same version: use the SDK's ETag format for If-Match below
    const meta = props.metadata || {};
    const base = { scanResult: e.rawResult, scanFinishedAt: e.finishedAt || "", lastEventId: e.id, sha256: e.sha256 || "" };

    if (e.result === "clean") {
      const mode = rec?.mode || meta.nvmode || "create";
      const releaseMeta = {
        ...pick(meta, ["uploadedby", "originalname"]),
        nvscan: "clean",
        nvscanat: String(e.finishedAt || new Date().toISOString()).slice(0, 40),
        nvscanetag: e.etag.replace(/"/g, ""),
      };
      let dest = e.path;
      let copied;
      if (mode === "replace") {
        copied = await uploads.copyFrom(incoming, e.path, dest, { sourceEtag: e.etag, metadata: releaseMeta, mode: "replace", ifMatch: rec?.targetEtag || undefined });
      } else {
        try {
          copied = await uploads.copyFrom(incoming, e.path, dest, { sourceEtag: e.etag, metadata: releaseMeta, mode: "create" });
        } catch (err) {
          if (err.code !== "FILE_EXISTS") throw err;
          dest = await nextAvailableName(e.path, (n) => uploads.exists(n)); // someone took the name while scanning
          copied = await uploads.copyFrom(incoming, e.path, dest, { sourceEtag: e.etag, metadata: releaseMeta, mode: "create" });
        }
      }
      await incoming.deleteFile(e.path, { ifMatch: e.etag }).catch((err) => logger?.warn("could not delete released source", { code: err.code }));
      await setRecord(e.path, { ...base, status: "clean", releasedPath: dest, releasedVersionId: copied.versionId || "", lastError: "" });
      log({ type: "scan.clean", file: dest, detail: `released after Defender scan (${e.rawResult})` });
      onReleased?.(dest, copied.etag);
      return { outcome: "released", path: dest };
    }

    if (e.result === "malicious") {
      const qMeta = {
        ...pick(meta, ["uploadedby", "originalname"]),
        nvscan: "malicious",
        nvthreat: encodeURIComponent(e.threats.join(", ") || "unknown").slice(0, 500),
        nvscanat: String(e.finishedAt || new Date().toISOString()).slice(0, 40),
        nvsource: config.scan.incomingContainer,
      };
      await quarantine.copyFrom(incoming, e.path, e.path, { sourceEtag: e.etag, metadata: qMeta, mode: "overwrite" });
      await incoming.deleteFile(e.path, { ifMatch: e.etag }).catch((err) => logger?.warn("could not delete quarantined source", { code: err.code }));
      await setRecord(e.path, { ...base, status: "quarantined", threats: JSON.stringify(e.threats), quarantinePath: e.path, lastError: "" });
      log({ type: "malware.detected", outcome: "failure", file: e.path, detail: `quarantined: ${e.threats.join(", ") || "threat detected"}` });
      return { outcome: "quarantined" };
    }

    await setRecord(e.path, { ...base, status: "failed", lastError: e.reasonNotScanned || e.rawResult });
    log({ type: "scan.failed", outcome: "failure", file: e.path, detail: e.reasonNotScanned || e.rawResult });
    return { outcome: "failed" };
  }

  // Results for blobs that are already in "uploads": files added with the Portal
  // (not through the app) and the clean copies the pipeline itself made.
  async function handleUploads(e) {
    let props;
    try {
      props = await uploads.getProperties(e.path);
    } catch (err) {
      if (err.code === "FILE_NOT_FOUND") return { outcome: "ignored", reason: "gone" };
      throw err;
    }
    if (!sameEtag(props.etag, e.etag)) return { outcome: "stale" };
    e = { ...e, etag: props.etag };
    if (e.result === "malicious") {
      await quarantine.copyFrom(uploads, e.path, e.path, { sourceEtag: e.etag, metadata: { nvscan: "malicious", nvthreat: encodeURIComponent(e.threats.join(", ") || "unknown").slice(0, 500), nvsource: config.storage.containerName }, mode: "overwrite" });
      await uploads.deleteFile(e.path, { ifMatch: e.etag });
      await setRecord(e.path, { status: "quarantined", scanResult: e.rawResult, threats: JSON.stringify(e.threats), quarantinePath: e.path, lastEventId: e.id });
      log({ type: "malware.detected", outcome: "failure", file: e.path, detail: "file added outside the app was malicious and has been quarantined" });
      return { outcome: "quarantined" };
    }
    if (e.result === "clean" && props.metadata?.nvscan !== "clean") {
      await uploads.setMetadata(e.path, { ...props.metadata, nvscan: "clean", nvscanat: String(e.finishedAt || "").slice(0, 40) }, { ifMatch: e.etag });
      log({ type: "scan.clean", file: e.path, detail: "file added outside the app verified clean" });
      return { outcome: "verified" };
    }
    return { outcome: "ignored", reason: e.result === "clean" ? "already-clean" : "not-scanned" };
  }

  async function listRecords({ limit = 500 } = {}) {
    const rows = await store.list("nvscans", "f", { limit });
    return rows
      .map((r) => ({
        path: r.path,
        ownerKey: r.ownerKey || null,
        status: r.status,
        uploadedAt: r.uploadedAt || null,
        updatedAt: r.updatedAt || null,
        scanResult: r.scanResult || null,
        scanFinishedAt: r.scanFinishedAt || null,
        threats: safeJson(r.threats, []),
        releasedPath: r.releasedPath || null,
        quarantinePath: r.quarantinePath || null,
        lastError: r.lastError || null,
      }))
      .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  }

  return { processScanEvent, registerPending, listRecords, containerUrls };
}

const pick = (obj, keys) => Object.fromEntries(keys.filter((k) => obj[k]).map((k) => [k, obj[k]]));
function safeJson(s, def) {
  try { return s ? JSON.parse(s) : def; } catch { return def; }
}

module.exports = { createScanProcessor, parseScanEvent, EVENT_TYPE };
