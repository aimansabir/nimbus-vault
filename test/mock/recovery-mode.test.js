// MOCK tests for disaster-recovery features: read-only recovery mode and
// replica integrity checks. The "secondary account" is a second in-memory fake
// storage; this tests the app's logic, not Azure object replication (that is
// measured live with npm run dr:drill).
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { startTestServer, testerPath, F } = require("../helpers/server");
const { FakeStorage } = require("../helpers/fakeStorage");

test("no secondary configured → recovery mode cannot be switched on", async (t) => {
  const srv = await startTestServer({ storage: new FakeStorage({ versioning: true }) });
  t.after(() => srv.close());
  const c = srv.client();
  await c.login();
  const r = await c.put("/api/recovery/mode", { json: { readFromSecondary: true } });
  assert.equal(r.status, 409);
  assert.equal(r.body.code, "NO_SECONDARY");
});

test("recovery mode and replica checks", async (t) => {
  const primary = new FakeStorage({ versioning: true });
  const secondary = new FakeStorage({ versioning: true });
  const srv = await startTestServer({ storage: primary, secondaryStorage: secondary });
  t.after(() => srv.close());
  const admin = srv.client();
  await admin.login();
  assert.equal((await admin.post("/api/admin/users", { json: { username: "rita", password: "Rita-test-pass-1", roles: ["user"] } })).status, 201);
  const rita = srv.client();
  assert.equal((await rita.login("rita", "Rita-test-pass-1")).status, 200);

  const up = await admin.upload([{ name: "plan.txt", data: "primary copy\n" }]);
  assert.equal(up.status, 201);
  const id = testerPath("plan.txt");
  secondary.write(id, Buffer.from("primary copy\n"), "text/plain"); // what replication would have copied
  secondary.write(testerPath("only-on-replica.txt"), Buffer.from("old file\n"), "text/plain");

  await t.test("replica status + SHA-256 verification (match)", async () => {
    const r = await admin.get(`/api/recovery/replica/${encodeURIComponent(id)}?verify=1`);
    assert.equal(r.status, 200);
    assert.equal(r.body.replica.exists, true);
    assert.equal(r.body.integrity.match, true);
    assert.match(r.body.integrity.primarySha256, /^[0-9a-f]{64}$/);
  });

  await t.test("replica that differs is reported as a mismatch", async () => {
    secondary.write(id, Buffer.from("tampered\n"), "text/plain");
    const r = await admin.get(`/api/recovery/replica/${encodeURIComponent(id)}?verify=1`);
    assert.equal(r.body.integrity.match, false);
    secondary.write(id, Buffer.from("primary copy\n"), "text/plain");
  });

  await t.test("a file that was never replicated is reported, not invented", async () => {
    await admin.upload([{ name: "new.txt", data: "not yet copied\n" }]);
    const r = await admin.get(`/api/recovery/replica/${encodeURIComponent(testerPath("new.txt"))}?verify=1`);
    assert.equal(r.body.replica.exists, false);
    assert.equal(r.body.integrity, null);
  });

  await t.test("only admins may switch recovery mode", async () => {
    const r = await rita.put("/api/recovery/mode", { json: { readFromSecondary: true } });
    assert.equal(r.status, 403);
  });

  await t.test("recovery mode ON: reads come from the replica, every write is refused", async () => {
    const on = await admin.put("/api/recovery/mode", { json: { readFromSecondary: true, reason: "drill" } });
    assert.equal(on.status, 200);
    assert.equal(on.body.readFromSecondary, true);

    const list = await admin.get("/api/files");
    assert.equal(list.body.recoveryMode, true);
    const ids = list.body.files.map((f) => f.id);
    assert.ok(ids.includes(testerPath("only-on-replica.txt")), "listing comes from the replica");
    assert.ok(!ids.includes(testerPath("new.txt")), "files that never replicated are not shown");

    const text = await admin.get(`/api/files/${encodeURIComponent(id)}/text`);
    assert.equal(text.status, 200);

    for (const [what, res] of [
      ["upload", await admin.upload([{ name: "blocked.txt", data: "x" }])],
      ["delete", await admin.delete(`/api/files/${encodeURIComponent(id)}`)],
      ["tier", await admin.put(`/api/files/${encodeURIComponent(id)}/tier`, { json: { tier: "Cool" } })],
    ]) {
      assert.equal(res.status, 503, `${what} must be refused`);
      assert.equal(res.body.code, "READ_ONLY_RECOVERY", what);
    }
    assert.ok(primary.blobs.get(id)?.current, "nothing was deleted from the primary");
  });

  await t.test("the mode is shared state: a second instance sees it too", async () => {
    const vm2 = await startTestServer({ storage: primary, secondaryStorage: secondary, store: srv.store, instanceName: "vm2" });
    t.after(() => vm2.close());
    const c2 = vm2.client();
    await c2.login();
    const s = await c2.get("/api/status");
    assert.equal(s.body.features.recoveryMode, true, "VM2 reads the switch made on VM1 from shared state");
  });

  await t.test("recovery mode OFF: writes work again", async () => {
    const off = await admin.put("/api/recovery/mode", { json: { readFromSecondary: false } });
    assert.equal(off.body.readFromSecondary, false);
    const up2 = await admin.upload([{ name: "after.txt", data: "back to normal\n" }]);
    assert.equal(up2.status, 201);
  });
  void F;
});
