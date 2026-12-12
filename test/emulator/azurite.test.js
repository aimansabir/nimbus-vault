// EMULATOR tests: the real app + real Azure SDK against Azurite, Microsoft's
// local Azure Storage emulator (started in memory on a random port).
// Azurite enforces SAS permissions/expiry, conditional writes and versioning,
// but NOT soft delete or version-level SAS (those are covered by mock + live tests).
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const http = require("http");
const { BlobServiceClient } = require("@azure/storage-blob");
const { startAzurite, freePort } = require("../helpers/azurite");
const { startTestServer, SAMPLES, F, testerPath } = require("../helpers/server");
const { AZURITE_KEY } = require("../../src/config");

const sha256 = (b) => crypto.createHash("sha256").update(b).digest("hex");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test("Azurite end-to-end", { timeout: 120_000 }, async (t) => {
  const az = await startAzurite({ versioning: true });
  t.after(() => az.stop());
  const env = { AZURE_STORAGE_CONNECTION_STRING: az.connectionString, CREATE_CONTAINER_IF_MISSING: "true", ACTIVITY_CONTAINER: "nimbus-activity", STATE_STORE: "table" };

  let srv = await startTestServer({ env });
  await srv.storage.ensureContainer();
  let c = srv.client();
  await c.login();
  const raw = BlobServiceClient.fromConnectionString(az.connectionString).getContainerClient("uploads");

  // A random binary "zip" file (> 4 MB block size would exceed the 2 MB test limit, so 1.5 MB)
  const zip = Buffer.concat([Buffer.from("PK\x03\x04"), crypto.randomBytes(1.5 * 1024 * 1024)]);

  await t.test("startup: connection and container are verified", async () => {
    const s = await c.get("/api/status");
    assert.equal(s.body.connection.ok, true);
    assert.equal(s.body.connection.containerExists, true);
    assert.equal(s.body.emulator, true);
  });

  await t.test("upload stores files in Azure Blob Storage (not on the server)", async () => {
    const r = await c.upload([{ name: "photo.png", data: SAMPLES.png }, { name: "archive.zip", data: zip }, { name: "résumé 日本 (v1).pdf", data: SAMPLES.pdf }]);
    assert.equal(r.status, 201);
    const props = await raw.getBlobClient(testerPath("archive.zip")).getProperties();
    assert.equal(props.contentLength, zip.length);
    assert.equal(props.contentType, "application/zip");
    assert.ok(r.body.uploaded[0].versionId, "Azurite versioning returns a version id");
  });

  await t.test("private container: anonymous direct blob access is rejected", async () => {
    const blobUrl = raw.getBlobClient(testerPath("photo.png")).url;
    const anon = await fetch(blobUrl);
    assert.ok(anon.status >= 400, `anonymous GET returned ${anon.status}`);
    const list = await fetch(`${raw.url}?restype=container&comp=list`);
    assert.ok(list.status >= 400);
    const s = await c.get("/api/status?fresh=1");
    assert.equal(s.body.privacy.verified, true);
    assert.equal(s.body.privacy.isPublic, false);
    assert.equal(s.body.privacy.containerAccessLevel, "private");
  });

  await t.test("a PUBLIC container is detected and reported as not private", async () => {
    const pub = BlobServiceClient.fromConnectionString(az.connectionString).getContainerClient("public-test");
    await pub.create({ access: "blob" });
    await pub.getBlockBlobClient("x.txt").upload("hi", 2);
    const pubSrv = await startTestServer({ env: { ...env, CONTAINER_NAME: "public-test", ACTIVITY_CONTAINER: "" } });
    try {
      const pc = pubSrv.client();
      await pc.login();
      const s = await pc.get("/api/status?fresh=1");
      assert.equal(s.body.privacy.verified, false);
      assert.equal(s.body.privacy.isPublic, true);
    } finally {
      await pubSrv.close();
    }
  });

  await t.test("download: 302 to SAS, file bytes identical (sha256)", async () => {
    const r = await c.get(`/api/download/${F("archive.zip")}`);
    assert.equal(r.status, 302);
    const res = await fetch(r.headers.get("location"));
    assert.equal(res.status, 200);
    assert.equal(sha256(Buffer.from(await res.arrayBuffer())), sha256(zip));
    const u = new URL(r.headers.get("location"));
    assert.match(u.searchParams.get("rscd"), /^attachment; filename="archive.zip"/);
  });

  await t.test("Unicode file round-trips through upload, list and download", async () => {
    const list = await c.get("/api/files");
    assert.ok(list.body.files.some((f) => f.name === "résumé 日本 (v1).pdf"));
    const r = await c.get(`/api/download/${F("résumé 日本 (v1).pdf")}`);
    const res = await fetch(r.headers.get("location"));
    assert.ok(Buffer.from(await res.arrayBuffer()).equals(SAMPLES.pdf));
  });

  await t.test("SAS is read-only: write and delete with the token are refused", async () => {
    const { url } = (await c.get(`/api/link/${F("photo.png")}?purpose=share`)).body;
    const put = await fetch(url, { method: "PUT", headers: { "x-ms-blob-type": "BlockBlob" }, body: "overwrite!" });
    assert.equal(put.status, 403);
    const del = await fetch(url, { method: "DELETE" });
    assert.equal(del.status, 403);
    const other = url.replace("/photo.png?", "/archive.zip?");
    assert.equal((await fetch(other)).status, 403, "token is scoped to one blob");
    const props = await raw.getBlobClient(testerPath("photo.png")).getProperties();
    assert.equal(props.contentLength, SAMPLES.png.length, "blob unchanged");
  });

  await t.test("expired SAS tokens are rejected by storage", async () => {
    const { url } = await srv.storage.createSasUrl(testerPath("photo.png"), { minutes: 2 / 60 }); // 2 seconds
    assert.equal((await fetch(url)).status, 200);
    await sleep(3500);
    assert.equal((await fetch(url)).status, 403);
  });

  await t.test("duplicate protection is atomic (two uploads racing for one name)", async () => {
    const results = await Promise.all([
      c.upload([{ name: "race.txt", data: Buffer.from("first\n") }]),
      c.upload([{ name: "race.txt", data: Buffer.from("second\n") }]),
    ]);
    const statuses = results.map((r) => r.status).sort();
    assert.deepEqual(statuses, [201, 409]);
    const winner = results.find((r) => r.status === 201);
    assert.ok(winner);
    // Below the API's friendly pre-check, the If-None-Match:* condition itself must hold.
    const { Readable } = require("stream");
    const both = await Promise.allSettled([
      srv.storage.uploadStream(testerPath("race2.txt"), Readable.from([Buffer.from("A")]), { mode: "create", contentType: "text/plain" }),
      srv.storage.uploadStream(testerPath("race2.txt"), Readable.from([Buffer.from("B")]), { mode: "create", contentType: "text/plain" }),
    ]);
    assert.equal(both.filter((x) => x.status === "fulfilled").length, 1);
    assert.equal(both.find((x) => x.status === "rejected").reason.code, "FILE_EXISTS");
  });

  await t.test("oversized upload: 413 and no blob created", async () => {
    const r = await c.upload([{ name: "big.zip", data: Buffer.concat([Buffer.from("PK\x03\x04"), Buffer.alloc(3 * 1024 * 1024)]) }]);
    assert.equal(r.status, 413);
    assert.equal(await raw.getBlobClient(testerPath("big.zip")).exists(), false);
  });

  await t.test("interrupted upload leaves no partial blob", async () => {
    const boundary = "----nimbus" + Date.now();
    const head = `--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="partial.zip"\r\nContent-Type: application/zip\r\n\r\n`;
    await new Promise((resolve) => {
      const req = http.request(srv.baseUrl + "/api/upload", {
        method: "POST",
        headers: { "content-type": `multipart/form-data; boundary=${boundary}`, "content-length": 2 * 1024 * 1024, cookie: c.cookie, "x-csrf-token": c.csrf },
      });
      req.on("error", () => resolve());
      req.write(head);
      req.write(Buffer.concat([Buffer.from("PK\x03\x04"), Buffer.alloc(600 * 1024)]));
      setTimeout(() => { req.destroy(); resolve(); }, 300);
    });
    await sleep(800);
    assert.equal(await raw.getBlobClient(testerPath("partial.zip")).exists(), false);
  });

  await t.test("text preview through the backend (no CORS needed)", async () => {
    await c.upload([{ name: "notes.txt", data: SAMPLES.txt }]);
    const r = await c.get(`/api/files/${F("notes.txt")}/text`);
    assert.equal(r.text, SAMPLES.txt.toString("utf8"));
  });

  await t.test("blob versioning: new version, history, restore", async () => {
    const v2 = Buffer.from("second edition of the notes\n");
    const up = await c.upload([{ name: "whatever.txt", data: v2 }], { path: `/api/files/${F("notes.txt")}/versions` });
    assert.equal(up.status, 201);
    const versions = (await c.get(`/api/files/${F("notes.txt")}/versions`)).body.versions;
    assert.equal(versions.length, 2);
    assert.equal((await c.get(`/api/files/${F("notes.txt")}/text`)).text, v2.toString());
    const older = versions.find((v) => !v.isCurrent);
    const old = await c.get(`/api/files/${F("notes.txt")}/text?versionId=${encodeURIComponent(older.versionId)}`);
    assert.equal(old.text, SAMPLES.txt.toString());
    const rr = await c.post(`/api/files/${F("notes.txt")}/versions/${encodeURIComponent(older.versionId)}/restore`);
    assert.equal(rr.status, 200);
    assert.equal((await c.get(`/api/files/${F("notes.txt")}/text`)).text, SAMPLES.txt.toString());
    assert.equal((await c.get(`/api/files/${F("notes.txt")}/versions`)).body.versions.length, 3);
  });

  await t.test("stale new-version upload is refused (etag check)", async () => {
    // Someone else changes the file after we read its etag → If-Match fails → 409, nothing overwritten.
    const { Readable } = require("stream");
    const props = await srv.storage.getProperties(testerPath("notes.txt"));
    await raw.getBlockBlobClient(testerPath("notes.txt")).upload("changed by someone else", 23);
    await assert.rejects(srv.storage.uploadStream(testerPath("notes.txt"), Readable.from([Buffer.from("mine")]), { mode: "replace", etag: props.etag, contentType: "text/plain" }), { code: "FILE_CHANGED" });
  });

  await t.test("delete + recover via versioning", async () => {
    assert.equal((await c.delete(`/api/files/${F("photo.png")}`)).body.recoverable, true);
    assert.equal(await raw.getBlobClient(testerPath("photo.png")).exists(), false);
    const trash = (await c.get("/api/trash")).body.items;
    assert.ok(trash.some((x) => x.name === "photo.png" && x.recoverableVia === "version"));
    const r = await c.post(`/api/trash/${F("photo.png")}/recover`);
    assert.equal(r.status, 200);
    const back = await raw.getBlobClient(testerPath("photo.png")).downloadToBuffer();
    assert.ok(back.equals(SAMPLES.png));
  });

  await t.test("access tier change is applied in storage", async () => {
    assert.equal((await c.put(`/api/files/${F("archive.zip")}/tier`, { json: { tier: "Cool" } })).status, 200);
    assert.equal((await raw.getBlobClient(testerPath("archive.zip")).getProperties()).accessTier, "Cool");
  });

  await t.test("activity events are persisted to an append blob", async () => {
    await srv.activity.flush();
    const day = new Date().toISOString().slice(0, 10);
    const log = await BlobServiceClient.fromConnectionString(az.connectionString).getContainerClient("nimbus-activity").getBlobClient(`activity/${day}.jsonl`).downloadToBuffer();
    const lines = log.toString().trim().split("\n").map((l) => JSON.parse(l));
    assert.ok(lines.some((e) => e.type === "upload" && e.file === testerPath("archive.zip")));
    assert.ok(!log.toString().includes("sig="), "no SAS tokens in the activity log");
  });

  await t.test("restart: a fresh app instance sees the same files and activity", async () => {
    await srv.activity.flush();
    await srv.close();
    srv = await startTestServer({ env });
    c = srv.client();
    await c.login();
    const names = (await c.get("/api/files")).body.files.map((f) => f.name);
    for (const n of ["archive.zip", "photo.png", "notes.txt", "résumé 日本 (v1).pdf"]) assert.ok(names.includes(n), n);
    const acts = (await c.get("/api/activity?limit=200")).body.events;
    assert.ok(acts.some((e) => e.type === "recover" && e.file === testerPath("photo.png")), "activity history survived the restart");
  });

  await t.test("HA: second instance shares sessions, files and activity through Azure Table + Blob", async () => {
    const vm2 = await startTestServer({ env, instanceName: "vm2" });
    try {
      const c2 = vm2.client();
      c2.cookie = c.cookie; // the load balancer sends the same browser to the other VM
      c2.csrf = c.csrf;
      const me = await c2.get("/api/auth/me");
      assert.equal(me.status, 200, "session row read from Azure Table storage (Azurite)");
      const up = await c2.upload([{ name: "from-vm2.txt", data: SAMPLES.txt }]);
      assert.equal(up.status, 201, "CSRF token issued by instance 1 accepted by instance 2");
      await vm2.activity.flush();
      await sleep(4500); // activity read cache on instance 1 is 4 s
      const ev = (await c.get("/api/activity?limit=50")).body.events;
      assert.ok(ev.some((e) => e.type === "upload" && e.instance === "vm2"), "instance 1 sees activity written by instance 2");
      assert.equal((await c.post("/api/auth/logout")).status, 200);
      await sleep(3500); // per-instance session cache is 3 s
      assert.equal((await c2.get("/api/auth/me")).status, 401, "logout on instance 1 ends the session on instance 2");
    } finally {
      await vm2.close();
    }
  });

  await t.after(() => srv.close());
});

// 120 s: the storage SDK's retry back-off against a dead endpoint alone takes
// ~50 s, so 60 s was too tight and failed whenever the laptop was busy.
test("Azure connection failures are reported clearly", { timeout: 120_000 }, async (t) => {
  await t.test("storage endpoint down → status shows unreachable, API returns 503", async () => {
    const port = await freePort(); // nothing listens here
    const cs = `DefaultEndpointsProtocol=http;AccountName=devstoreaccount1;AccountKey=${AZURITE_KEY};BlobEndpoint=http://127.0.0.1:${port}/devstoreaccount1;`;
    const srv = await startTestServer({ env: { AZURE_STORAGE_CONNECTION_STRING: cs } });
    try {
      const c = srv.client();
      await c.login();
      const s = await c.get("/api/status");
      assert.equal(s.body.connection.ok, false);
      assert.match(s.body.connection.error, /unreachable/i);
      const f = await c.get("/api/files");
      assert.equal(f.status, 503);
      assert.equal(f.body.code, "STORAGE_UNAVAILABLE");
    } finally {
      await srv.close();
    }
  });

  await t.test("wrong account key → STORAGE_AUTH; missing container → CONTAINER_NOT_FOUND", async () => {
    const az = await startAzurite({ versioning: false });
    try {
      const badKey = az.connectionString.replace(AZURITE_KEY, Buffer.alloc(64, 1).toString("base64"));
      const srv = await startTestServer({ env: { AZURE_STORAGE_CONNECTION_STRING: badKey } });
      const c = srv.client();
      await c.login();
      const r = await c.get("/api/files");
      assert.equal(r.status, 502);
      assert.equal(r.body.code, "STORAGE_AUTH");
      await srv.close();

      const srv2 = await startTestServer({ env: { AZURE_STORAGE_CONNECTION_STRING: az.connectionString, CONTAINER_NAME: "does-not-exist" } });
      const c2 = srv2.client();
      await c2.login();
      const s = await c2.get("/api/status");
      assert.equal(s.body.connection.ok, false);
      assert.equal(s.body.connection.containerExists, false);
      assert.equal((await c2.get("/api/files")).body.code, "CONTAINER_NOT_FOUND");
      await srv2.close();
    } finally {
      await az.stop();
    }
  });

  await t.test("without versioning, 'new version' is refused so nothing is overwritten", async () => {
    const az = await startAzurite({ versioning: false });
    const srv = await startTestServer({ env: { AZURE_STORAGE_CONNECTION_STRING: az.connectionString, CREATE_CONTAINER_IF_MISSING: "true" } });
    try {
      await srv.storage.ensureContainer();
      const c = srv.client();
      await c.login();
      await c.upload([{ name: "keep.txt", data: Buffer.from("original\n") }]);
      const r = await c.upload([{ name: "keep.txt", data: Buffer.from("replacement\n") }], { path: `/api/files/${F("keep.txt")}/versions` });
      assert.equal(r.status, 409);
      assert.equal(r.body.code, "VERSIONING_DISABLED");
      assert.equal((await c.get(`/api/files/${F("keep.txt")}/text`)).text, "original\n");
      assert.equal((await c.delete(`/api/files/${F("keep.txt")}`)).body.recoverable, false, "honestly reported as permanent");
    } finally {
      await srv.close();
      await az.stop();
    }
  });
});
