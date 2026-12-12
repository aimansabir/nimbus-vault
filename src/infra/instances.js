// Application instance registry (APPLICATION-GENERATED measurements).
//
// Every instance writes a heartbeat row every HEARTBEAT_SECONDS to the shared
// state. Any instance can therefore report how many instances exist and which
// ones are alive – one VM answering a request does NOT mean all VMs are healthy.
//
// Each instance also watches the others: when a heartbeat is older than
// INSTANCE_STALE_SECONDS it records an "instance.unreachable" event; when the
// heartbeat returns it records "instance.recovered" with the measured outage
// duration. ETag checks make sure only ONE instance records each transition.
//
// Azure's own view (VM power state, load balancer health probe) comes from
// azureInfra.js and is shown separately in the dashboard.
//
// Backend vs. local development: a copy of the app on a laptop can use the same
// storage account (STATE_STORE=table), so it also writes heartbeats. Only names
// listed in LB_BACKEND_NAMES (set on the VMs by the deployment) are load
// balancer backends. Everything else is "local-dev": it is shown separately,
// is never counted as a backend, never watches the VMs and is never watched -
// stopping a laptop must not look like a failover.
"use strict";

const { encodeKey } = require("../state/store");

function createInstanceRegistry({ config, store, activity, logger, isReady }) {
  const id = config.instance.name;
  const backendNames = new Set(Object.values(config.infra?.backendNames || {}));
  const role = backendNames.has(id) ? "backend" : "local-dev";
  const isBackend = (row) => row.role === "backend" || backendNames.has(row.instance);
  const startedAt = new Date();
  const counters = { requests: 0, errors5xx: 0 };
  let timer = null;
  let lastBeatOk = null;

  const uptimeSeconds = () => Math.round((Date.now() - startedAt.getTime()) / 1000);

  async function beat() {
    try {
      await store.upsert("nvinstances", {
        partitionKey: "i",
        rowKey: encodeKey(id),
        instance: id,
        role,
        version: config.version,
        profile: config.profile,
        startedAt: startedAt.toISOString(),
        lastSeen: new Date().toISOString(),
        ready: Boolean(await isReady()),
        requests: counters.requests,
        errors5xx: counters.errors5xx,
        downSince: "", // we are alive
      });
      lastBeatOk = true;
      if (role === "backend") await watchOthers();
    } catch (err) {
      lastBeatOk = false;
      logger?.warn("heartbeat failed", { code: err.code });
    }
  }

  async function watchOthers() {
    const staleMs = config.instance.staleSeconds * 1000;
    for (const row of await store.list("nvinstances", "i")) {
      if (row.instance === id || !isBackend(row)) continue;
      const age = Date.now() - Date.parse(row.lastSeen);
      if (age > staleMs && !row.downSince) {
        try {
          await store.update("nvinstances", { ...row, downSince: row.lastSeen }, row.etag); // only one watcher wins
          await addEvent({ type: "instance.unreachable", instance: row.instance, detail: `no heartbeat for ${Math.round(age / 1000)} s`, observedBy: id, at: row.lastSeen });
          activity?.record({ user: "system:infrastructure", type: "instance.unreachable", outcome: "failure", detail: `${row.instance} missed heartbeats (last seen ${row.lastSeen})` });
        } catch (err) {
          if (err.code !== "STATE_CONFLICT") throw err;
        }
      }
    }
  }

  // Called by the RECOVERING instance itself on its first heartbeat.
  async function announceRecovery() {
    if (role !== "backend") return; // the failover history is about the VMs only
    const row = await store.get("nvinstances", "i", encodeKey(id)).catch(() => null);
    if (row?.downSince) {
      const outageSeconds = Math.round((Date.now() - Date.parse(row.downSince)) / 1000);
      await addEvent({ type: "instance.recovered", instance: id, detail: `back after ${outageSeconds} s without heartbeat`, outageSeconds, observedBy: id });
      activity?.record({ user: "system:infrastructure", type: "instance.recovered", detail: `${id} rejoined after ${outageSeconds} s` });
    } else {
      await addEvent({ type: "instance.started", instance: id, detail: `started (version ${config.version})`, observedBy: id });
    }
  }

  async function addEvent(evt) {
    const at = evt.at || new Date().toISOString();
    const rowKey = `${String(9999999999999 - Date.parse(at)).padStart(13, "0")}-${encodeKey(evt.instance).slice(0, 20)}-${evt.type}`; // newest first
    await store.upsert("nvinfra", { partitionKey: "e", rowKey, ...evt, at, observedBy: evt.observedBy || id }).catch((err) => logger?.warn("could not record infra event", { code: err.code }));
  }

  async function start() {
    await announceRecovery().catch(() => {});
    await beat();
    timer = setInterval(beat, config.instance.heartbeatSeconds * 1000);
    timer.unref();
  }

  async function stop() {
    if (timer) clearInterval(timer);
    // Graceful stop: mark ourselves not ready so the dashboard shows "stopping".
    await store.upsert("nvinstances", { partitionKey: "i", rowKey: encodeKey(id), instance: id, role, version: config.version, profile: config.profile, startedAt: startedAt.toISOString(), lastSeen: new Date().toISOString(), ready: false, stopping: true, requests: counters.requests, errors5xx: counters.errors5xx, downSince: "" }).catch(() => {});
  }

  async function list() {
    const staleMs = config.instance.staleSeconds * 1000;
    const rows = await store.list("nvinstances", "i");
    return rows
      .map((r) => {
        const age = Date.now() - Date.parse(r.lastSeen);
        const state = r.stopping ? "stopped" : age > staleMs ? "unreachable" : r.ready ? "healthy" : "not-ready";
        return {
          instance: r.instance,
          role: isBackend(r) ? "backend" : "local-dev",
          version: r.version,
          profile: r.profile,
          state,
          lastSeen: r.lastSeen,
          secondsSinceHeartbeat: Math.round(age / 1000),
          uptimeSeconds: state === "healthy" || state === "not-ready" ? Math.round((Date.now() - Date.parse(r.startedAt)) / 1000) : null,
          startedAt: r.startedAt,
          requests: r.requests ?? null,
          errors5xx: r.errors5xx ?? null,
          downSince: r.downSince || null,
          current: r.instance === id,
        };
      })
      .sort((a, b) => a.instance.localeCompare(b.instance));
  }

  async function events(limit = 50) {
    const rows = await store.list("nvinfra", "e", { limit: 500 });
    return rows
      .sort((a, b) => a.rowKey.localeCompare(b.rowKey))
      .slice(0, limit)
      .map((r) => ({ type: r.type, instance: r.instance, at: r.at, detail: r.detail, outageSeconds: r.outageSeconds ?? null, observedBy: r.observedBy }));
  }

  // Express middleware: counts requests and tags responses with the instance id.
  function middleware(_req, res, next) {
    counters.requests++;
    res.set("X-Nimbus-Instance", id);
    res.on("finish", () => { if (res.statusCode >= 500) counters.errors5xx++; });
    next();
  }

  return { id, role, start, stop, list, events, addEvent, middleware, uptimeSeconds, startedAt, counters, heartbeatHealthy: () => lastBeatOk };
}

module.exports = { createInstanceRegistry };
