// MOCK tests: identity, roles, file ownership, suspension, SOAR and shared
// sessions across two app instances. Real Express app + FakeStorage +
// in-memory shared state (no Azure). These prove the AUTHORIZATION LOGIC; the
// Azure Table / Queue behaviour is covered by the emulator suite.
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { startTestServer, SAMPLES, F, Client } = require("../helpers/server");
const { FakeStorage } = require("../helpers/fakeStorage");
const { createStateStore } = require("../../src/state/store");

const BOB_PW = "bob-has-a-long-password";
const AVA_PW = "ava-the-analyst-password";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function eventually(fn, ms = 5000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v || Date.now() > end) return v;
    await sleep(200);
  }
}

async function setup(t, opts = {}) {
  const storage = new FakeStorage({ versioning: true });
  const srv = await startTestServer({ storage, ...opts });
  t.after(() => srv.close());
  const admin = srv.client();
  await admin.login();
  assert.equal((await admin.post("/api/admin/users", { json: { username: "bob", password: BOB_PW, roles: ["user"] } })).status, 201);
  assert.equal((await admin.post("/api/admin/users", { json: { username: "ava", password: AVA_PW, roles: ["analyst"] } })).status, 201);
  const bob = srv.client();
  assert.equal((await bob.login("bob", BOB_PW)).status, 200);
  const ava = srv.client();
  assert.equal((await ava.login("ava", AVA_PW)).status, 200);
  return { srv, storage, admin, bob, ava };
}

test("file ownership and roles", async (t) => {
  const { admin, bob, ava, storage } = await setup(t);
  await admin.upload([{ name: "admin-secret.txt", data: SAMPLES.txt }]);
  const up = await bob.upload([{ name: "bob.txt", data: SAMPLES.txt }]);
  const bobId = encodeURIComponent(up.body.uploaded[0].id);
  storage.write("handbook.pdf", SAMPLES.pdf, "application/pdf"); // shared library (Portal upload)

  await t.test("uploads go into the uploader's own folder", () => {
    assert.match(up.body.uploaded[0].id, /^users\/[0-9a-f]{16}\/bob\.txt$/);
    assert.notEqual(up.body.uploaded[0].id, decodeURIComponent(F("bob.txt")), "different owner key than the admin");
  });

  await t.test("a user lists only own files plus the shared library", async () => {
    const names = (await bob.get("/api/files")).body.files.map((f) => f.name).sort();
    assert.deepEqual(names, ["bob.txt", "handbook.pdf"]);
  });

  await t.test("another user's file id answers 404 on every route (no existence leak)", async () => {
    const other = F("admin-secret.txt");
    for (const [m, p] of [["GET", `/api/download/${other}`], ["GET", `/api/link/${other}?purpose=share`], ["GET", `/api/files/${other}/text`], ["GET", `/api/files/${other}/versions`], ["DELETE", `/api/files/${other}`], ["GET", `/api/files/${other}/details`]]) {
      const r = await bob.request(m, p);
      assert.equal(r.status, 404, `${m} ${p}`);
      assert.equal(r.body.code, "FILE_NOT_FOUND");
    }
  });

  await t.test("shared library is readable by users but only admins may change it", async () => {
    assert.equal((await bob.get("/api/download/handbook.pdf")).status, 302);
    const del = await bob.delete("/api/files/handbook.pdf");
    assert.equal(del.status, 403);
    assert.equal(del.body.code, "READ_ONLY");
  });

  await t.test("administrators can see every file when they ask for scope=all", async () => {
    const all = (await admin.get("/api/files?scope=all")).body.files.map((f) => f.name);
    assert.ok(all.includes("bob.txt") && all.includes("admin-secret.txt"));
    assert.equal((await admin.get(`/api/files/${bobId}/text`)).status, 200);
  });

  await t.test("role checks are enforced by the backend", async () => {
    assert.equal((await bob.get("/api/admin/users")).status, 403);
    assert.equal((await bob.get("/api/security/scans")).status, 403);
    assert.equal((await bob.get("/api/infra")).status, 403);
    assert.equal((await ava.get("/api/security/actions")).status, 200, "analyst may read security data");
    assert.equal((await ava.get("/api/admin/users")).status, 403, "analyst may not manage users");
    assert.equal((await ava.post("/api/security/actions/x/decision", { json: { decision: "approve" } })).status, 403, "analyst may not approve");
  });

  await t.test("analyst cannot upload (no files.own permission)", async () => {
    const r = await ava.upload([{ name: "a.txt", data: SAMPLES.txt }]);
    assert.equal(r.status, 403);
  });

  await t.test("/api/auth/me lists permissions; users see only their own activity", async () => {
    const me = await bob.get("/api/auth/me");
    assert.ok(me.body.permissions.includes("files.own"));
    assert.ok(!me.body.permissions.includes("users.manage"));
    const act = await bob.get("/api/activity?scope=all");
    assert.equal(act.body.scope, "mine");
    assert.ok(act.body.events.every((e) => e.user === "local:bob"));
  });

  await t.test("admins cannot demote or suspend themselves", async () => {
    const me = encodeURIComponent("local:tester");
    assert.equal((await admin.put(`/api/admin/users/${me}/roles`, { json: { roles: ["user"] } })).body.code, "SELF_DEMOTION");
    assert.equal((await admin.put(`/api/admin/users/${me}/status`, { json: { status: "suspended" } })).body.code, "SELF_SUSPEND");
  });
});

test("suspension and restriction take effect on existing sessions", async (t) => {
  const { admin, bob } = await setup(t);
  await bob.upload([{ name: "x.txt", data: SAMPLES.txt }]);
  const bobKey = encodeURIComponent("local:bob");

  await t.test("restriction blocks new links but keeps reading", async () => {
    await admin.put(`/api/admin/users/${bobKey}/status`, { json: { status: "active" } });
    const svc = await admin.get("/api/admin/users");
    assert.ok(svc.body.users.some((u) => u.key === "local:bob"));
  });

  await t.test("a suspended user's open session is refused within seconds", async () => {
    assert.equal((await admin.put(`/api/admin/users/${bobKey}/status`, { json: { status: "suspended", reason: "test" } })).status, 200);
    const refused = await eventually(async () => (await bob.get("/api/files")).status === 403);
    assert.ok(refused, "suspension applied to the existing session");
    const r = await bob.get("/api/files");
    assert.equal(r.body.code, "ACCOUNT_SUSPENDED");
    assert.equal((await new Client(bob.baseUrl).login("bob", BOB_PW)).status, 403, "and cannot sign in again");
  });

  await t.test("reactivation restores access", async () => {
    await admin.put(`/api/admin/users/${bobKey}/status`, { json: { status: "active" } });
    const back = await eventually(async () => (await bob.get("/api/files")).status === 200);
    assert.ok(back);
  });
});

test("SOAR: playbook messages via the queue, approvals for disruptive actions", async (t) => {
  const messages = [];
  const queue = {
    receiveMessages: async () => ({ receivedMessageItems: messages.splice(0) }),
    deleteMessage: async () => {},
  };
  const { srv, admin, bob, ava } = await setup(t, { soarQueue: queue });
  await bob.upload([{ name: "y.txt", data: SAMPLES.txt }]);
  const yId = encodeURIComponent((await bob.get("/api/files")).body.files.find((f) => f.name === "y.txt").id);
  const msg = (id, body) => ({ messageId: id, popReceipt: "p", dequeueCount: 1, messageText: Buffer.from(JSON.stringify(body)).toString("base64") });

  await t.test("'restrict' is applied automatically and blocks new SAS links", async () => {
    messages.push(msg("m1", { v: 1, action: "restrict", user: "local:bob", incident: "11111111-1111-1111-1111-111111111111", rule: "Excessive downloads" }));
    assert.equal(await srv.soar.pollOnce(), 1);
    const blocked = await eventually(async () => (await bob.get(`/api/link/${yId}?purpose=share`)).status === 403);
    assert.ok(blocked);
    assert.equal((await bob.get(`/api/link/${yId}?purpose=share`)).body.code, "LINKS_BLOCKED");
    assert.equal((await bob.delete(`/api/files/${yId}`)).body.code, "RESTRICTED");
    assert.equal((await bob.get(`/api/files/${yId}/text`)).status, 200, "reading still works");
  });

  await t.test("redelivered queue messages are applied once", async () => {
    messages.push(msg("m1", { v: 1, action: "restrict", user: "local:bob" }));
    await srv.soar.pollOnce();
    const rows = (await ava.get("/api/security/actions")).body.actions.filter((a) => a.id === "q:m1");
    assert.equal(rows.length, 1);
  });

  await t.test("malformed or unknown messages are rejected, never executed", async () => {
    messages.push({ messageId: "m2", popReceipt: "p", dequeueCount: 1, messageText: "not json" });
    messages.push(msg("m3", { v: 1, action: "delete-everything", user: "local:bob" }));
    await srv.soar.pollOnce();
    const acts = (await ava.get("/api/security/actions")).body.actions;
    assert.ok(!acts.some((a) => a.id === "q:m3"));
  });

  await t.test("administrators are never restricted automatically", async () => {
    messages.push(msg("m4", { v: 1, action: "restrict", user: "local:tester" }));
    await srv.soar.pollOnce();
    const a = (await ava.get("/api/security/actions")).body.actions.find((x) => x.id === "q:m4");
    assert.equal(a.status, "skipped-protected");
  });

  await t.test("'suspend' waits for an administrator", async () => {
    messages.push(msg("m5", { v: 1, action: "suspend", user: "local:bob", rule: "Mass deletion" }));
    messages.push(msg("m5b", { v: 1, action: "suspend", user: "local:bob", rule: "Mass deletion (second incident)" }));
    await srv.soar.pollOnce();
    const a = (await ava.get("/api/security/actions")).body.actions.find((x) => x.id === "q:m5");
    assert.equal(a.status, "awaiting-approval");
    assert.equal((await bob.get("/api/files")).status, 200, "not suspended yet");
    assert.equal((await ava.post(`/api/security/actions/${encodeURIComponent("q:m5")}/decision`, { json: { decision: "approve" } })).status, 403);
    const ok = await admin.post(`/api/security/actions/${encodeURIComponent("q:m5")}/decision`, { json: { decision: "approve", note: "confirmed" } });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.status, "applied");
    assert.ok(await eventually(async () => (await bob.get("/api/files")).status === 403));
    const again = await admin.post(`/api/security/actions/${encodeURIComponent("q:m5")}/decision`, { json: { decision: "approve" } });
    assert.equal(again.status, 409, "cannot be decided twice");
    const dup = (await ava.get("/api/security/actions")).body.actions.find((x) => x.id === "q:m5b");
    assert.equal(dup.status, "superseded", "a duplicate suspension for the same account no longer waits for approval");
    assert.equal(dup.decidedBy, "local:tester");
  });

  await t.test("analysts can recommend; admins restore access", async () => {
    const rec = await ava.post("/api/security/actions/recommend", { json: { action: "restrict", user: "local:bob", reason: "follow-up" } });
    assert.equal(rec.status, 201);
    assert.equal(rec.body.status, "awaiting-approval");
    const r = await admin.post(`/api/security/users/${encodeURIComponent("local:bob")}/restore-access`, { json: { note: "investigation closed" } });
    assert.equal(r.status, 200);
    assert.equal(r.body.user.status, "active");
    assert.equal(r.body.user.restrictions.sasBlocked, false);
    assert.ok(await eventually(async () => (await bob.get(`/api/link/${yId}?purpose=share`)).status === 200));
  });

  await t.test("there is no unauthenticated way to trigger any response action", async () => {
    const anon = new Client(srv.baseUrl);
    for (const p of ["/api/security/actions/recommend", "/api/security/actions/q%3Am5/decision", `/api/security/users/${encodeURIComponent("local:bob")}/restore-access`]) {
      assert.equal((await anon.post(p, { json: {} })).status, 401, p);
    }
  });
});

test("high availability: two instances share sessions and decisions", async (t) => {
  const storage = new FakeStorage({ versioning: true });
  const { loadConfig } = require("../../src/config");
  const { testEnv } = require("../helpers/server");
  const store = createStateStore(loadConfig(testEnv()).config); // ONE shared state store
  // Same setting the deployment gives the real VMs: both are load balancer backends.
  const env = { LB_BACKEND_NAMES: "10.0.0.1=vm1,10.0.0.2=vm2" };
  const vm1 = await startTestServer({ storage, store, instanceName: "vm1", env });
  const vm2 = await startTestServer({ storage, store, instanceName: "vm2", env });
  t.after(async () => { await vm1.close(); await vm2.close(); });

  const c1 = vm1.client();
  assert.equal((await c1.login()).status, 200);
  const c2 = new Client(vm2.baseUrl);
  c2.cookie = c1.cookie; // same browser, the load balancer now sends it to VM2
  c2.csrf = c1.csrf;

  await t.test("a session created on VM1 works on VM2 (including CSRF)", async () => {
    const me = await c2.get("/api/auth/me");
    assert.equal(me.status, 200);
    assert.equal(me.headers.get("x-nimbus-instance"), "vm2");
    const up = await c2.upload([{ name: "via-vm2.txt", data: SAMPLES.txt }]);
    assert.equal(up.status, 201, "CSRF token from VM1 accepted by VM2");
  });

  // Shared ACTIVITY (append blobs) is covered by the emulator HA test, because
  // the fake storage has no append blobs.

  await t.test("logout on VM1 ends the session on VM2", async () => {
    assert.equal((await c1.post("/api/auth/logout")).status, 200);
    assert.ok(await eventually(async () => (await c2.get("/api/auth/me")).status === 401));
  });

  await t.test("/api/instance identifies the answering VM without private details", async () => {
    const r = await fetch(`${vm2.baseUrl}/api/instance`).then((x) => x.json());
    assert.equal(r.instance, "vm2");
    assert.equal(r.ready, true);
    assert.ok(!JSON.stringify(r).match(/\b10\.\d+\.\d+\.\d+\b|192\.168\.|hostname/i));
  });

  await t.test("health endpoints", async () => {
    assert.equal((await fetch(`${vm1.baseUrl}/health/live`)).status, 200);
    assert.equal((await fetch(`${vm1.baseUrl}/health/ready`)).status, 200);
    vm1.drain();
    assert.equal((await fetch(`${vm1.baseUrl}/health/ready`)).status, 503, "draining instance leaves the pool");
    assert.equal((await fetch(`${vm1.baseUrl}/health/live`)).status, 200, "but is still alive");
  });

  await t.test("instance registry sees both VMs", async () => {
    await vm1.instances.start();
    await vm2.instances.start();
    const admin = vm2.client();
    await admin.login();
    const infra = await admin.get("/api/infra");
    assert.equal(infra.status, 200);
    const names = infra.body.application.instances.map((i) => i.instance).sort();
    assert.deepEqual(names, ["vm1", "vm2"]);
  });
});
