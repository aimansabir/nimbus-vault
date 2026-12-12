// Overview, activity/audit, infrastructure, recovery and access-control APIs.
"use strict";

const express = require("express");
const { AppError } = require("../errors");
const { can, ROLES } = require("../identity/users");
const { authorize, visibleTo, displayName } = require("../files/policy");
const { summarize } = require("../storage");

function operationsRoutes(ctx) {
  const { config, storage, activity, instances, azureInfra, recovery, sentinel, scan, soar, users, auth, monitor, store } = ctx;
  const api = express.Router();
  const record = (req, evt) => activity.record({ user: req.user.key, ip: req.ip, correlationId: req.id, ...evt });
  const json = express.json({ limit: "8kb" });
  const own = (req) => (e) => e.user === req.user.key;

  // ---------- overview (each block only if the role may see it) ----------
  api.get("/overview", async (req, res) => {
    const u = req.user;
    const out = { user: { name: u.name, roles: u.roles }, generatedAt: new Date().toISOString(), instance: config.instance.name };
    const tasks = [];
    tasks.push((async () => {
      const inv = await (await recovery.readStorage()).listInventory();
      const files = inv.files.filter((f) => visibleTo(u, f.name));
      out.storage = { ...summarize(files, inv.trash.filter((f) => visibleTo(u, f.name))), scanning: config.scan.mode };
      if (config.scan.mode !== "off") {
        out.storage.clean = files.filter((f) => f.scan === "clean").length;
        out.storage.unverified = files.length - out.storage.clean;
      }
    })().catch((err) => { out.storage = { error: err.message }; }));
    if (config.scan.mode !== "off") {
      tasks.push((async () => {
        const rows = await scan.listRecords();
        const mine = can(u, "security.read") ? rows : rows.filter((r) => r.ownerKey === u.ownerKey);
        out.pipeline = { pending: mine.filter((r) => r.status === "pending").length, failed: mine.filter((r) => r.status === "failed").length, quarantined: mine.filter((r) => r.status === "quarantined").length };
      })().catch(() => {}));
    }
    if (can(u, "security.read")) {
      tasks.push((async () => {
        const inc = await sentinel.listIncidents();
        out.incidents = inc.configured ? { configured: true, active: inc.incidents.filter((i) => i.status !== "Closed").length, error: inc.error || null } : { configured: false };
        out.contained = (await users.list()).filter((x) => x.status === "suspended" || x.restrictions.sasBlocked).length;
      })().catch(() => {}));
    }
    if (can(u, "infra.read")) {
      tasks.push((async () => {
        const list = await instances.list();
        const backends = list.filter((i) => i.role === "backend");
        out.instances = { total: backends.length, healthy: backends.filter((i) => i.state === "healthy").length, localDev: list.length - backends.length };
      })().catch(() => {}));
    }
    tasks.push((async () => {
      const filter = can(u, "audit.read") ? null : own(req);
      out.activity = await activity.list(8, filter);
      out.recoveryOps = await activity.list(5, (e) => ["recover", "restore-version"].includes(e.type) && (!filter || filter(e)));
    })());
    tasks.push((async () => {
      const [conn, st, mode] = await Promise.all([storage.checkConnection(), store.check(), recovery.getMode()]);
      out.services = {
        blobStorage: conn.ok,
        sharedState: st.ok,
        recoveryMode: mode.readFromSecondary,
        logAnalytics: activity.status().logAnalytics,
        sentinel: sentinel.status(),
        soar: soar.status().enabled,
        applicationInsights: Boolean(ctx.telemetry?.enabled),
      };
    })());
    await Promise.all(tasks);
    res.json(out);
  });

  // ---------- activity / audit ----------
  api.get("/activity", async (req, res) => {
    const limit = Math.min(500, Math.max(1, parseInt(req.query.limit, 10) || 50));
    const everyone = req.query.scope === "all" && can(req.user, "audit.read");
    const type = typeof req.query.type === "string" ? req.query.type.slice(0, 40) : null;
    const user = everyone && typeof req.query.user === "string" ? req.query.user.slice(0, 200) : null;
    const filter = (e) => (everyone || e.user === req.user.key) && (!type || e.type === type || e.type.startsWith(`${type}.`)) && (!user || e.user === user);
    res.json({ events: await activity.list(limit, filter), totals: await activity.totals(everyone ? null : own(req)), persistence: activity.status(), scope: everyone ? "all" : "mine" });
  });

  api.get("/metrics/azure", auth.requirePermission("infra.read"), async (_req, res) => {
    res.json(await monitor.getMetrics());
  });

  // ---------- infrastructure ----------
  api.get("/infra", auth.requirePermission("infra.read"), async (req, res) => {
    const [list, events, azure] = await Promise.all([instances.list(), instances.events(40), azureInfra.snapshot({ fresh: req.query.fresh === "1" })]);
    const failovers = events.filter((e) => e.type === "instance.recovered" && e.outageSeconds !== null);
    res.json({
      servedBy: config.instance.name,
      profile: config.profile,
      application: {
        source: "Nimbus Vault heartbeats (application-generated)",
        heartbeatSeconds: config.instance.heartbeatSeconds,
        staleAfterSeconds: config.instance.staleSeconds,
        instances: list.filter((i) => i.role === "backend"), // load balancer backends (the VMs)
        localDev: list.filter((i) => i.role !== "backend"), // laptops sharing the storage account; not behind the load balancer
      },
      events,
      failoverHistory: failovers.map((e) => ({ instance: e.instance, at: e.at, outageSeconds: e.outageSeconds })),
      azure,
    });
  });

  // ---------- recovery center ----------
  api.get("/recovery", async (req, res) => {
    const [mode, info] = await Promise.all([recovery.getMode(), storage.getServiceInfo()]);
    const filter = can(req.user, "audit.read") ? null : own(req);
    res.json({
      mode,
      secondary: can(req.user, "recovery.manage") ? recovery.secondaryInfo() : recovery.configured ? { configured: true } : null,
      protection: { softDelete: info.softDelete, versioning: ctx.state.versioningObserved },
      recentOperations: await activity.list(30, (e) => ["recover", "restore-version", "delete", "recovery.mode"].includes(e.type) && (!filter || filter(e))),
      canManage: can(req.user, "recovery.manage"),
    });
  });

  api.put("/recovery/mode", auth.requirePermission("recovery.manage"), json, async (req, res) => {
    const on = req.body?.readFromSecondary === true;
    const mode = await recovery.setMode(on, req.user, req.body?.reason);
    record(req, { type: "recovery.mode", detail: on ? "recovery mode ON: reads from replica, writes disabled" : "recovery mode OFF: normal operation" });
    res.json(mode);
  });

  api.get("/recovery/replica/:id", async (req, res) => {
    const { path } = authorize(req.user, req.params.id, "read");
    const status = await recovery.replicaStatus(path, { verify: req.query.verify === "1" });
    if (req.query.verify === "1") record(req, { type: "recovery.verify", file: path, detail: status.integrity ? `match=${status.integrity.match}` : "replica unavailable" });
    res.json({ ...status, name: displayName(path) });
  });

  api.get("/recovery/replica/:id/link", async (req, res) => {
    const { path } = authorize(req.user, req.params.id, "link");
    const link = await recovery.replicaLink(path, { disposition: "attachment" });
    record(req, { type: "download", file: path, detail: "SAS link issued for REPLICA copy" });
    res.json(link);
  });

  // ---------- access control (admins) ----------
  const admin = auth.requirePermission("users.manage");

  api.get("/admin/users", admin, async (_req, res) => {
    res.json({ users: await users.list(), roles: ROLES, mode: config.auth.mode });
  });

  api.post("/admin/users", admin, json, async (req, res) => {
    if (config.auth.mode !== "local") throw new AppError(400, "NOT_LOCAL_MODE", "Users sign in with Microsoft Entra ID; they appear here after their first sign-in.");
    const u = await users.createLocal(req.body || {});
    record(req, { type: "user.created", detail: `${u.key} roles=${u.roles.join(",")}` });
    res.status(201).json({ user: u });
  });

  api.put("/admin/users/:key/roles", admin, json, async (req, res) => {
    const u = await users.setRoles(String(req.params.key), req.body?.roles, { actor: req.user });
    record(req, { type: "user.roles", detail: `${u.key} → ${u.roles.join(",")}` });
    res.json({ user: u });
  });

  api.put("/admin/users/:key/status", admin, json, async (req, res) => {
    const u = await users.setStatus(String(req.params.key), req.body?.status, { actor: req.user, reason: req.body?.reason });
    record(req, { type: u.status === "suspended" ? "account.suspended" : "account.reactivated", detail: `${u.key}${req.body?.reason ? `: ${String(req.body.reason).slice(0, 200)}` : ""}` });
    res.json({ user: u });
  });

  api.put("/admin/users/:key/password", admin, json, async (req, res) => {
    await users.resetPassword(String(req.params.key), req.body?.password);
    record(req, { type: "user.password-reset", detail: String(req.params.key) });
    res.json({ ok: true });
  });

  api.get("/admin/settings", auth.requirePermission("settings.manage"), (_req, res) => {
    res.json({
      profile: config.profile,
      instance: config.instance.name,
      authMode: config.auth.mode,
      stateStore: config.state.kind,
      sasMinutes: config.sasMinutes,
      maxUploadMb: config.maxUploadMb,
      malwareScanning: config.scan.mode,
      processing: config.processingMode,
      downloadMode: config.downloadMode,
      soarQueue: config.soar.queue,
      logAnalytics: Boolean(config.logsIngestion.endpoint),
      sentinel: Boolean(config.sentinel.workspaceResourceId),
      loadBalancerMetrics: Boolean(config.infra.loadBalancerId),
      secondaryStorage: recovery.configured,
      note: "Settings are deployment configuration (environment / Key Vault). Change them in infra/parameters and redeploy; they are shown here read-only.",
    });
  });

  return api;
}

module.exports = { operationsRoutes };
