// Security Operations API: malware scan results, quarantine metadata, Sentinel
// incidents, analyst notes and SOAR response actions.
// Ordinary storage users have no access (security.read is analyst/admin only).
"use strict";

const express = require("express");
const crypto = require("crypto");
const { AppError } = require("../errors");
const { encodeKey } = require("../state/store");
const { displayName } = require("../files/policy");

function securityRoutes(ctx) {
  const { config, store, activity, scan, containers, sentinel, soar, auth, users } = ctx;
  const api = express.Router();
  const read = auth.requirePermission("security.read");
  const record = (req, evt) => activity.record({ user: req.user.key, ip: req.ip, correlationId: req.id, ...evt });
  const json = express.json({ limit: "8kb" });

  // File Security Center ------------------------------------------------------
  api.get("/scans", read, async (_req, res) => {
    if (config.scan.mode === "off") return res.json({ mode: "off", records: [], counts: {} });
    const records = await scan.listRecords({ limit: 1000 });
    const counts = {};
    for (const r of records) counts[r.status] = (counts[r.status] || 0) + 1;
    const events = await activity.list(100, (e) => /^(scan\.|malware\.)/.test(e.type));
    res.json({ mode: config.scan.mode, counts, records: records.slice(0, 300).map((r) => ({ ...r, name: displayName(r.path) })), events });
  });

  // Quarantine: METADATA ONLY. There is deliberately no download route.
  api.get("/quarantine", read, async (_req, res) => {
    if (config.scan.mode === "off") return res.json({ mode: "off", items: [] });
    const inv = await containers.quarantine.listInventory();
    res.json({
      mode: config.scan.mode,
      items: inv.files.map((f) => ({ id: f.name, name: displayName(f.name), size: f.size, quarantinedAt: f.modified, uploadedBy: f.uploadedBy })),
      note: "Quarantined files can never be downloaded through Nimbus Vault. Investigate them in Microsoft Defender for Cloud.",
    });
  });

  // Sentinel incidents -----------------------------------------------------------
  api.get("/incidents", read, async (req, res) => {
    res.json(await sentinel.listIncidents({ fresh: req.query.fresh === "1" }));
  });

  api.get("/incidents/:id", read, async (req, res) => {
    let incident;
    try {
      incident = await sentinel.getIncident(req.params.id);
    } catch (err) {
      throw new AppError(err.status === 404 ? 404 : 502, "SENTINEL", err.status === 404 ? "Incident not found or Sentinel not configured." : "Could not load the incident from Microsoft Sentinel.");
    }
    const notes = await store.list("nvnotes", encodeKey(req.params.id), { limit: 200 });
    const actions = (await soar.list()).filter((a) => String(a.incident || "").endsWith(req.params.id));
    res.json({ ...incident, notes: notes.map(noteOut).sort((a, b) => a.at.localeCompare(b.at)), actions });
  });

  api.post("/incidents/:id/notes", auth.requirePermission("security.notes"), json, async (req, res) => {
    const text = String(req.body?.text || "").trim();
    if (!text || text.length > 2000) throw new AppError(400, "BAD_NOTE", "A note needs 1–2000 characters.");
    if (!/^[0-9a-f-]{36}$/i.test(req.params.id)) throw new AppError(400, "BAD_ID", "Invalid incident id.");
    const at = new Date().toISOString();
    const row = { partitionKey: encodeKey(req.params.id), rowKey: `${at}-${crypto.randomBytes(3).toString("hex")}`, text, author: req.user.key, authorName: req.user.name, at };
    await store.insert("nvnotes", row);
    record(req, { type: "incident.note", detail: `note on incident ${req.params.id}` });
    if (sentinel.canComment) sentinel.addComment(req.params.id, `${req.user.name}: ${text}`).catch(() => {});
    res.status(201).json(noteOut(row));
  });

  // Response actions (SOAR) ------------------------------------------------------
  api.get("/actions", read, async (_req, res) => {
    res.json({ actions: await soar.list(), worker: soar.status(), sasMinutes: config.sasMinutes });
  });

  api.post("/actions/recommend", auth.requirePermission("security.notes"), json, async (req, res) => {
    const row = await soar.recommend(req.body || {}, req.user);
    res.status(201).json(row);
  });

  api.post("/actions/:id/decision", auth.requirePermission("security.approve"), json, async (req, res) => {
    const result = await soar.decide(String(req.params.id), req.body?.decision, req.user, req.body?.note);
    res.json(result);
  });

  api.post("/users/:key/restore-access", auth.requirePermission("security.approve"), json, async (req, res) => {
    const user = await soar.restoreAccess(String(req.params.key), req.user, req.body?.note);
    if (!user) throw new AppError(404, "USER_NOT_FOUND", "No such user.");
    res.json({ user });
  });

  // Accounts currently under restriction or suspension (for the SOC page).
  api.get("/contained", read, async (_req, res) => {
    const list = (await users.list()).filter((u) => u.status === "suspended" || u.restrictions.sasBlocked || u.restrictions.writeBlocked);
    res.json({ users: list });
  });

  return api;
}

const noteOut = (r) => ({ text: r.text, author: r.authorName || r.author, at: r.at });

module.exports = { securityRoutes };
