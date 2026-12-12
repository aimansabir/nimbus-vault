// Automated incident response (SOAR) – the application side.
//
// A Microsoft Sentinel automation rule runs an Azure Logic Apps playbook. The
// playbook authenticates with ITS managed identity and puts a small JSON
// message on a private Azure Storage queue (role: Storage Queue Data Message
// Sender, on that one queue). Every Nimbus Vault instance polls the queue; the
// queue guarantees each message is handled by one instance, and all decisions
// are written to the SHARED user table – so both VMs enforce them immediately.
// There is no public "suspend user" HTTP endpoint at all.
//
// Message (v1): { "v":1, "action":"restrict|suspend|notify", "user":"<user key>",
//                 "incident":"<Sentinel incident ARM id or number>", "rule":"…",
//                 "severity":"…", "reason":"…" }
//
// Policy:
//   restrict → applied automatically: no new SAS/share links, no deletes,
//              restores, tier changes or new versions for that one account.
//              Reading and uploading still work; other users are unaffected.
//   suspend  → never automatic: recorded as "awaiting approval" for an admin.
//   notify   → recorded only.
//   Accounts with the admin role are never restricted automatically (break-glass).
//
// NOTE: SAS URLs issued BEFORE a restriction stay valid until they expire
// (max SAS_EXPIRY_MINUTES). See SOAR_PLAYBOOKS.md for revocation options.
"use strict";

const crypto = require("crypto");
const { AppError } = require("../errors");
const { encodeKey, mutate } = require("../state/store");

const ACTIONS = ["restrict", "suspend", "notify"];
const TABLE = "nvsoar";
const PK = "a";

// Pure: validates a queue message (unit-tested). Accepts plain or base64 JSON.
function parseSoarMessage(text) {
  let obj = null;
  for (const candidate of [text, safeB64(text)]) {
    try { obj = JSON.parse(candidate); break; } catch { /* try next */ }
  }
  if (!obj || typeof obj !== "object") return { ok: false, reason: "not-json" };
  if (obj.v !== 1) return { ok: false, reason: "unsupported-version" };
  if (!ACTIONS.includes(obj.action)) return { ok: false, reason: "unknown-action" };
  if (typeof obj.user !== "string" || !/^(local|entra|easyauth):[^\s]{1,200}$/.test(obj.user)) return { ok: false, reason: "invalid-user" };
  const str = (v, n) => (v === undefined || v === null ? "" : String(v).slice(0, n));
  return { ok: true, action: obj.action, user: obj.user, incident: str(obj.incident, 300), rule: str(obj.rule, 200), severity: str(obj.severity, 20), reason: str(obj.reason, 500) };
}
function safeB64(t) {
  try { return Buffer.from(String(t), "base64").toString("utf8"); } catch { return ""; }
}

function createSoar({ config, store, users, activity, logger, sentinel, queueClient }) {
  const log = (evt) => activity?.record({ user: "system:soar", type: "soar.action", ...evt });
  let timer = null;
  const worker = { running: false, lastPoll: null, lastError: null, processed: 0 };

  async function saveAction(row) {
    await store.upsert(TABLE, { partitionKey: PK, ...row, updatedAt: new Date().toISOString() });
    return row;
  }

  async function execute(row, { actor }) {
    const target = await users.find(row.user);
    if (!target) return { ...row, status: "target-unknown", result: "No such user." };
    if (row.action === "restrict" && actor === "automation" && target.roles.includes("admin")) {
      return { ...row, status: "skipped-protected", result: "Administrators are never restricted automatically; review manually." };
    }
    if (row.action === "restrict") {
      await users.setRestrictions(row.user, { sasBlocked: true, writeBlocked: true, reason: row.reason || row.rule, incident: row.incident });
      return { ...row, status: "applied", result: "New SAS links and destructive operations blocked for this account." };
    }
    if (row.action === "suspend") {
      if (actor === "automation") return { ...row, status: "awaiting-approval", result: "Suspension requires administrator approval." };
      await users.setStatus(row.user, "suspended", { actor: { key: actor }, reason: row.reason || row.rule });
      activity?.record({ user: actor, type: "account.suspended", outcome: "success", detail: `${row.user} suspended (incident ${row.incident || "n/a"})` });
      return { ...row, status: "applied", result: "Account suspended on all instances." };
    }
    return { ...row, status: "recorded", result: "Notification recorded." };
  }

  // Handles one parsed request from the playbook (or an analyst recommendation).
  async function handle(req, { id, actor = "automation", requestedBy = "playbook" }) {
    const rowKey = encodeKey(id);
    if (await store.get(TABLE, PK, rowKey)) return { duplicate: true }; // queue may redeliver
    const base = { rowKey, id, action: req.action, user: req.user, incident: req.incident, rule: req.rule, severity: req.severity, reason: req.reason, requestedBy, requestedAt: new Date().toISOString() };
    await store.insert(TABLE, { partitionKey: PK, ...base, status: "processing" });
    const done = await execute(base, { actor });
    await saveAction(done);
    log({ outcome: ["applied", "recorded", "awaiting-approval"].includes(done.status) ? "success" : "failure", detail: `${done.action} ${done.user}: ${done.status} (${done.rule || "manual"})` });
    if (sentinel?.canComment && done.incident) {
      sentinel.addComment(done.incident, `Nimbus Vault: ${done.action} for ${done.user} → ${done.status}. ${done.result}`).catch((err) => logger?.warn("sentinel comment failed", { code: err.code }));
    }
    return done;
  }

  // ---------- queue worker (runs on every instance) ----------
  async function pollOnce() {
    if (!queueClient) return 0;
    worker.lastPoll = new Date().toISOString();
    const res = await queueClient.receiveMessages({ numberOfMessages: 16, visibilityTimeout: 60 });
    let n = 0;
    for (const m of res.receivedMessageItems || []) {
      const parsed = parseSoarMessage(m.messageText);
      try {
        if (!parsed.ok) {
          log({ outcome: "failure", detail: `rejected queue message: ${parsed.reason}` });
        } else {
          await handle(parsed, { id: `q:${m.messageId}` });
        }
        await queueClient.deleteMessage(m.messageId, m.popReceipt);
        n++;
      } catch (err) {
        logger?.warn("SOAR message failed", { code: err.code, dequeueCount: m.dequeueCount });
        if (m.dequeueCount >= 5) {
          log({ outcome: "failure", detail: `gave up on message after ${m.dequeueCount} attempts` });
          await queueClient.deleteMessage(m.messageId, m.popReceipt).catch(() => {});
        }
      }
    }
    worker.processed += n;
    return n;
  }

  function start() {
    if (!queueClient) return;
    worker.running = true;
    const tick = async () => {
      try {
        await pollOnce();
        worker.lastError = null;
      } catch (err) {
        worker.lastError = err.statusCode === 403 ? "Identity lacks 'Storage Queue Data Message Processor' on the SOAR queue." : String(err.code || err.message).slice(0, 120);
      }
    };
    timer = setInterval(tick, config.soar.pollSeconds * 1000);
    timer.unref();
    tick();
  }
  const stop = () => { if (timer) clearInterval(timer); worker.running = false; };

  // ---------- human decisions ----------
  async function list({ limit = 200 } = {}) {
    const rows = await store.list(TABLE, PK, { limit: 1000 });
    return rows
      .map((r) => ({ id: r.id, action: r.action, user: r.user, incident: r.incident || null, rule: r.rule || null, severity: r.severity || null, reason: r.reason || null, status: r.status, result: r.result || null, requestedBy: r.requestedBy, requestedAt: r.requestedAt, decidedBy: r.decidedBy || null, decidedAt: r.decidedAt || null, note: r.note || null }))
      .sort((a, b) => String(b.requestedAt).localeCompare(String(a.requestedAt)))
      .slice(0, limit);
  }

  async function recommend({ action, user, incident, reason }, analyst) {
    if (!["restrict", "suspend"].includes(action)) throw new AppError(400, "INVALID_ACTION", "Action must be restrict or suspend.");
    if (!(await users.find(user))) throw new AppError(404, "USER_NOT_FOUND", "No such user.");
    const id = `manual:${crypto.randomUUID()}`;
    const row = { rowKey: encodeKey(id), id, action, user, incident: String(incident || "").slice(0, 300), rule: "analyst recommendation", severity: "", reason: String(reason || "").slice(0, 500), requestedBy: analyst.key, requestedAt: new Date().toISOString(), status: "awaiting-approval", result: "Waiting for an administrator." };
    await store.insert(TABLE, { partitionKey: PK, ...row });
    log({ outcome: "success", detail: `${analyst.key} recommended ${action} for ${user}` });
    return row;
  }

  async function decide(id, decision, admin, note) {
    if (!["approve", "reject"].includes(decision)) throw new AppError(400, "INVALID_DECISION", "Decision must be approve or reject.");
    const rowKey = encodeKey(id);
    const row = await store.get(TABLE, PK, rowKey);
    if (!row) throw new AppError(404, "NOT_FOUND", "No such response action.");
    if (row.status !== "awaiting-approval") throw new AppError(409, "ALREADY_DECIDED", "This action was already decided.");
    let next;
    if (decision === "approve") next = await execute({ ...row }, { actor: admin.key });
    else next = { ...row, status: "rejected", result: "Rejected by an administrator." };
    next = { ...next, decidedBy: admin.key, decidedAt: new Date().toISOString(), note: String(note || "").slice(0, 500) };
    await store.update(TABLE, { ...next, partitionKey: PK, rowKey }, row.etag);
    // Once a suspension is approved, any other suspension still waiting for the
    // same account is a duplicate (one per Sentinel incident): close it too.
    if (decision === "approve" && row.action === "suspend") {
      for (const r of await store.list(TABLE, PK, { limit: 1000 })) {
        if (r.rowKey !== rowKey && r.user === row.user && r.action === "suspend" && r.status === "awaiting-approval") {
          await mutate(store, TABLE, PK, r.rowKey, (cur) => ({ ...cur, status: "superseded", result: "Account already suspended by an earlier approval.", decidedBy: admin.key, decidedAt: next.decidedAt })).catch(() => {});
        }
      }
    }
    log({ outcome: "success", detail: `${admin.key} ${decision}d ${row.action} for ${row.user}` });
    return next;
  }

  // Restores normal access after an investigation (admin only).
  async function restoreAccess(userKey, admin, note) {
    await users.setRestrictions(userKey, { sasBlocked: false, writeBlocked: false });
    const u = await users.find(userKey);
    if (u?.status === "suspended") await users.setStatus(userKey, "active", { actor: admin, reason: note });
    for (const r of await store.list(TABLE, PK, { limit: 1000 })) {
      if (r.user === userKey && ["applied", "awaiting-approval"].includes(r.status)) {
        await mutate(store, TABLE, PK, r.rowKey, (cur) => ({ ...cur, status: cur.status === "applied" ? "resolved" : "superseded", decidedBy: admin.key, decidedAt: new Date().toISOString(), note: String(note || "access restored").slice(0, 500) })).catch(() => {});
      }
    }
    log({ outcome: "success", detail: `${admin.key} restored access for ${userKey}` });
    return users.find(userKey);
  }

  return { start, stop, pollOnce, handle, list, recommend, decide, restoreAccess, status: () => ({ enabled: Boolean(queueClient), queue: config.soar.queue, ...worker }) };
}

// Builds the queue client for SOAR_QUEUE (connection string or managed identity).
function createSoarQueueClient(config, { credential } = {}) {
  if (!config.soar.queue) return null;
  const { QueueClient, StorageSharedKeyCredential } = require("@azure/storage-queue");
  const url = `${config.state.queueUrl}/${config.soar.queue}`;
  if (config.storage.authMethod === "shared-key") {
    const { parseConnectionString } = require("../config");
    const p = parseConnectionString(config.storage.connectionString);
    return new QueueClient(url, new StorageSharedKeyCredential(p.AccountName, p.AccountKey));
  }
  return new QueueClient(url, credential || new (require("@azure/identity").DefaultAzureCredential)());
}

module.exports = { createSoar, parseSoarMessage, createSoarQueueClient, ACTIONS };
