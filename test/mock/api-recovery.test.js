// MOCK tests: versioning and soft-delete WORKFLOWS through the API, using the
// FakeStorage that imitates Azure's rules. (Azurite cannot emulate soft delete,
// so this plus the live test is how soft delete is covered.)
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { startTestServer, SAMPLES, F, testerPath } = require("../helpers/server");
const { FakeStorage } = require("../helpers/fakeStorage");

async function setup(t, fake) {
  const storage = new FakeStorage(fake);
  const srv = await startTestServer({ storage });
  t.after(() => srv.close());
  const c = srv.client();
  await c.login();
  return { c, storage };
}

test("soft delete only (versioning off)", async (t) => {
  const { c, storage } = await setup(t, { versioning: false, softDeleteDays: 7 });
  await c.upload([{ name: "report.pdf", data: SAMPLES.pdf }]);

  await t.test("delete reports the file as recoverable", async () => {
    const r = await c.delete(`/api/files/${F("report.pdf")}`);
    assert.deepEqual(r.body, { deleted: testerPath("report.pdf"), recoverable: true });
  });
  await t.test("it appears in Recently deleted with its retention", async () => {
    const r = await c.get("/api/trash");
    assert.equal(r.body.softDelete.days, 7);
    assert.equal(r.body.items[0].name, "report.pdf");
    assert.equal(r.body.items[0].recoverableVia, "soft-delete");
    assert.equal(r.body.items[0].remainingRetentionDays, 7);
  });
  await t.test("recover = undelete, content unchanged", async () => {
    const r = await c.post(`/api/trash/${F("report.pdf")}/recover`);
    assert.equal(r.body.via, "soft-delete");
    assert.ok(storage.blobs.get("report.pdf").current.data.equals(SAMPLES.pdf));
    assert.equal((await c.get("/api/trash")).body.items.length, 0);
  });
  await t.test("new version is refused because the old content would be lost", async () => {
    const r = await c.upload([{ name: "x.pdf", data: SAMPLES.pdf }], { path: `/api/files/${F("report.pdf")}/versions` });
    assert.equal(r.status, 409);
    assert.equal(r.body.code, "VERSIONING_DISABLED");
  });
});

test("blob versioning", async (t) => {
  const { c, storage } = await setup(t, { versioning: true, softDeleteDays: 7 });
  const v1 = Buffer.from("version one\n");
  const v2 = Buffer.from("version two\n");
  await c.upload([{ name: "notes.txt", data: v1 }]);

  await t.test("upload a new version keeps the old one", async () => {
    const r = await c.upload([{ name: "anything.txt", data: v2 }], { path: `/api/files/${F("notes.txt")}/versions` });
    assert.equal(r.status, 201);
    assert.equal(r.body.uploaded[0].name, "notes.txt", "target name is kept");
    const versions = (await c.get(`/api/files/${F("notes.txt")}/versions`)).body.versions;
    assert.equal(versions.length, 2);
    assert.equal(versions[0].isCurrent, true);
    assert.equal((await c.get(`/api/files/${F("notes.txt")}/text`)).text, "version two\n");
    assert.equal((await c.get(`/api/files/${F("notes.txt")}/text?versionId=${encodeURIComponent(versions[1].versionId)}`)).text, "version one\n");
  });

  await t.test("a new version must still match the file type", async () => {
    const r = await c.upload([{ name: "x.txt", data: Buffer.from([0, 1, 2, 3]) }], { path: `/api/files/${F("notes.txt")}/versions` });
    assert.equal(r.status, 415);
  });

  await t.test("restore an older version (the current one becomes another version)", async () => {
    const versions = (await c.get(`/api/files/${F("notes.txt")}/versions`)).body.versions;
    const old = versions.find((v) => !v.isCurrent && storage.blobs.get("notes.txt").versions.find((x) => x.versionId === v.versionId).data.equals(v1));
    const r = await c.post(`/api/files/${F("notes.txt")}/versions/${encodeURIComponent(old.versionId)}/restore`);
    assert.equal(r.status, 200);
    assert.equal((await c.get(`/api/files/${F("notes.txt")}/text`)).text, "version one\n");
    assert.equal((await c.get(`/api/files/${F("notes.txt")}/versions`)).body.versions.length, 3, "nothing was lost");
  });

  await t.test("restoring a version that does not exist → 404", async () => {
    const r = await c.post(`/api/files/${F("notes.txt")}/versions/${encodeURIComponent("2001-01-01T00:00:00.0000000Z")}/restore`);
    assert.equal(r.status, 404);
  });

  await t.test("delete keeps versions; recover promotes the latest", async () => {
    await c.delete(`/api/files/${F("notes.txt")}`);
    assert.equal((await c.get("/api/files")).body.files.length, 0);
    const trash = (await c.get("/api/trash")).body.items;
    assert.equal(trash[0].recoverableVia, "version");
    const r = await c.post(`/api/trash/${F("notes.txt")}/recover`);
    assert.equal(r.body.via, "version");
    assert.equal((await c.get(`/api/files/${F("notes.txt")}/text`)).text, "version one\n");
  });

  await t.test("recover is refused if a file with that name exists again", async () => {
    await c.upload([{ name: "dup.txt", data: v1 }]);
    await c.delete(`/api/files/${F("dup.txt")}`);
    await c.upload([{ name: "dup.txt", data: v2 }]);
    const r = await c.post(`/api/trash/${F("dup.txt")}/recover`);
    assert.equal(r.status, 409);
  });

  await t.test("activity log contains new-version, restore, delete and recover events", async () => {
    const types = new Set((await c.get("/api/activity?limit=200")).body.events.map((e) => e.type));
    for (const t2 of ["new-version", "restore-version", "delete", "recover"]) assert.ok(types.has(t2), t2);
  });
});

test("no versioning and no soft delete: deletion is reported as permanent", async (t) => {
  const { c } = await setup(t, { versioning: false, softDeleteDays: 0 });
  await c.upload([{ name: "a.txt", data: SAMPLES.txt }]);
  const r = await c.delete(`/api/files/${F("a.txt")}`);
  assert.equal(r.body.recoverable, false);
  assert.equal((await c.get("/api/trash")).body.items.length, 0);
  assert.equal((await c.post(`/api/trash/${F("a.txt")}/recover`)).status, 404);
});
