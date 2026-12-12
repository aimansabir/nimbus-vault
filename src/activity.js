// Application activity and security log (uploads, downloads, sign-ins,
// denials, malware detections, response actions, infrastructure events …).
//
// Each event is:
//   1. written to the structured server log (journald / App Service log stream),
//   2. sent to Application Insights as a custom event (if configured),
//   3. sent to Log Analytics for Microsoft Sentinel (if configured),
//   4. appended to a daily Append Blob in a separate private container
//      (ACTIVITY_CONTAINER, default "nimbus-activity").
//
// Reads come from (4): both VMs append to the same blob (Append Block is atomic),
// so every instance shows the same history. A short cache keeps reads cheap.
// These are APPLICATION events recorded by this app – not Azure Monitor metrics.
// A "download" event means a download LINK was issued; the transfer itself
// happens directly between the browser and Azure (see Storage logs for that).
"use strict";

const MAX_IN_MEMORY = 500;
const READ_CACHE_MS = 4000;
const TAIL_BYTES = 512 * 1024;

function createActivityLog({ storage, config, logger, telemetry, ingestion }) {
  const local = []; // fallback when persistence is off, and events not yet appended
  let containerClient = null;
  const persistence = { enabled: false, container: null, error: null };
  let chain = Promise.resolve();
  let readCache = null;
  const instance = config.instance?.name || null;

  const dayBlob = (d = new Date()) => `activity/${d.toISOString().slice(0, 10)}.jsonl`;

  async function init() {
    const name = config.storage.activityContainer;
    if (!name || !storage?.service) return persistence;
    persistence.container = name;
    try {
      containerClient = storage.service.getContainerClient(name);
      await containerClient.createIfNotExists(); // private: no public access level
      persistence.enabled = true;
    } catch (err) {
      containerClient = null;
      persistence.error = "Activity history could not be stored in Azure (it is kept in memory only).";
      logger?.warn("activity persistence disabled", { error: err });
    }
    return persistence;
  }

  function persist(evt) {
    if (!containerClient) return;
    const line = JSON.stringify(evt) + "\n";
    chain = chain
      .then(async () => {
        const blob = containerClient.getAppendBlobClient(dayBlob(new Date(evt.time)));
        await blob.createIfNotExists({ blobHTTPHeaders: { blobContentType: "application/x-ndjson" } });
        await blob.appendBlock(line, Buffer.byteLength(line));
        readCache = null;
      })
      .catch((err) => logger?.warn("could not append activity event", { error: err }));
  }

  function record({ type, outcome = "success", user = null, file = null, detail = null, ip = null, correlationId = null }) {
    const evt = { time: new Date().toISOString(), type, outcome, user, file, detail, instance, correlationId: correlationId || null };
    local.push(evt);
    if (local.length > MAX_IN_MEMORY) local.shift();
    logger?.info("activity", { ...evt, ip });
    telemetry?.trackEvent(`NimbusVault.${type}`, { outcome, user: user || "", file: file || "", detail: detail || "", instance: instance || "" });
    ingestion?.send({ ...evt, ip });
    persist(evt);
    return evt;
  }

  async function readBlob(d) {
    const blob = containerClient.getAppendBlobClient(dayBlob(d));
    try {
      const props = await blob.getProperties();
      const size = props.contentLength || 0;
      const offset = Math.max(0, size - TAIL_BYTES);
      const buf = await blob.downloadToBuffer(offset, size - offset);
      const lines = buf.toString("utf8").split("\n");
      if (offset > 0) lines.shift(); // first line may be partial
      return lines.filter((l) => l.trim()).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    } catch (err) {
      if (err.statusCode === 404) return [];
      throw err;
    }
  }

  // All events (newest last), shared across instances when persistence is on.
  async function all() {
    if (!containerClient) return local.slice();
    if (readCache && Date.now() - readCache.at < READ_CACHE_MS) return readCache.events;
    try {
      await chain; // include our own pending writes
      const [y, t] = await Promise.all([readBlob(new Date(Date.now() - 86400_000)), readBlob(new Date())]);
      const events = [...y, ...t].slice(-5000);
      readCache = { at: Date.now(), events };
      return events;
    } catch (err) {
      logger?.warn("could not read shared activity log", { error: err });
      return local.slice();
    }
  }

  // filter(evt) → boolean, e.g. only the signed-in user's own events.
  async function list(limit = 50, filter = null) {
    const events = await all();
    const out = [];
    for (let i = events.length - 1; i >= 0 && out.length < limit; i--) if (!filter || filter(events[i])) out.push(events[i]);
    return out;
  }

  async function totals(filter = null) {
    const out = {};
    for (const e of await all()) {
      if (filter && !filter(e)) continue;
      const k = `${e.type}:${e.outcome}`;
      out[k] = (out[k] || 0) + 1;
    }
    return out;
  }

  const flush = () => chain;
  return { init, record, list, totals, all, flush, status: () => ({ ...persistence, shared: Boolean(containerClient), inMemory: local.length, logAnalytics: ingestion?.status?.() || { enabled: false } }) };
}

module.exports = { createActivityLog };
