// LIVE tests against your REAL Azure storage account.
// Skipped unless you opt in:   LIVE_AZURE_TESTS=1 npm run test:live
// (PowerShell: $env:LIVE_AZURE_TESTS="1"; npm run test:live)
//
// Safety: the tests only create and delete their OWN blobs under the prefix
// "nimbus-livetest/". Existing files are never modified or deleted.
// With versioning/soft delete on, the test blobs remain as previous/soft-deleted
// versions until your retention or lifecycle policy removes them (a few KB).
"use strict";

require("dotenv").config({ quiet: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const { Readable } = require("stream");
const { loadConfig } = require("../../src/config");
const { createStorage } = require("../../src/storage");

const enabled = process.env.LIVE_AZURE_TESTS === "1";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test("live Azure Blob Storage", { skip: !enabled && "set LIVE_AZURE_TESTS=1 to run against real Azure", timeout: 180_000 }, async (t) => {
  const { config } = loadConfig(process.env);
  assert.equal(config.storage.isEmulator, false, "LIVE tests must point at real Azure, not Azurite");
  const storage = createStorage(config);
  const prefix = `nimbus-livetest/${Date.now()}-`;
  const created = new Set();
  const put = async (name, data, contentType = "text/plain; charset=utf-8", mode = "create", etag) => {
    created.add(name);
    return storage.uploadStream(name, Readable.from([Buffer.from(data)]), { contentType, mode, etag });
  };
  t.after(async () => {
    for (const n of created) { try { await storage.deleteFile(n); } catch { /* already gone */ } }
  });

  const info = await storage.getServiceInfo();
  let versioning = false;

  await t.test("connects and the container exists", async () => {
    const c = await storage.checkConnection();
    assert.equal(c.ok, true, c.error);
    assert.equal(c.publicAccessLevel, "private");
  });

  await t.test("upload a dedicated test blob", async () => {
    const r = await put(`${prefix}résumé test.txt`, "live test v1\n");
    versioning = Boolean(r.versionId);
  });

  await t.test("anonymous access is denied (container list and blob read)", async () => {
    const p = await storage.getPrivacyStatus({ fresh: true });
    assert.equal(p.verified, true, JSON.stringify(p));
    const anon = await fetch(storage.container.getBlobClient(`${prefix}résumé test.txt`).url);
    assert.ok([403, 404, 409].includes(anon.status), `anonymous read returned ${anon.status}`);
  });

  await t.test("SAS: read works, correct filename header, HTTPS only", async () => {
    const { url } = await storage.createSasUrl(`${prefix}résumé test.txt`, { disposition: "attachment", contentType: "text/plain" });
    assert.match(url, /^https:\/\//);
    const res = await fetch(url);
    assert.equal(res.status, 200);
    assert.equal(await res.text(), "live test v1\n");
    // File name only (no folder), UTF-8 encoded; the test prefix adds "<timestamp>-".
    assert.match(res.headers.get("content-disposition"), /filename\*=UTF-8''\d+-r%C3%A9sum%C3%A9%20test\.txt$/);
    const insecure = await fetch(url.replace(/^https:/, "http:"));
    assert.notEqual(insecure.status, 200, "the same token over plain HTTP must be refused");
  });

  await t.test("integrity: 1 MB random binary round-trip – SHA-256 identical (SAS and SDK download)", async () => {
    const crypto = require("crypto");
    const data = crypto.randomBytes(1024 * 1024);
    const hash = (b) => crypto.createHash("sha256").update(b).digest("hex");
    const name = `${prefix}integrity.bin`;
    created.add(name);
    await storage.uploadStream(name, Readable.from([data]), { contentType: "application/octet-stream", mode: "create" });
    const { url } = await storage.createSasUrl(name, { disposition: "attachment", contentType: "application/octet-stream" });
    const viaSas = Buffer.from(await (await fetch(url)).arrayBuffer());
    assert.equal(hash(viaSas), hash(data), "SAS download differs from the uploaded bytes");
    const { stream } = await storage.downloadStream(name);
    const chunks = [];
    for await (const c of stream) chunks.push(c);
    assert.equal(hash(Buffer.concat(chunks)), hash(data), "SDK download differs from the uploaded bytes");
  });

  await t.test("SAS: write and delete are refused (read-only)", async () => {
    const { url } = await storage.createSasUrl(`${prefix}résumé test.txt`);
    assert.equal((await fetch(url, { method: "PUT", headers: { "x-ms-blob-type": "BlockBlob" }, body: "hacked" })).status, 403);
    assert.equal((await fetch(url, { method: "DELETE" })).status, 403);
  });

  await t.test("SAS: expired tokens are refused", async () => {
    const { url } = await storage.createSasUrl(`${prefix}résumé test.txt`, { minutes: 3 / 60 });
    assert.equal((await fetch(url)).status, 200);
    await sleep(8000);
    assert.equal((await fetch(url)).status, 403);
  });

  await t.test("duplicate names are refused atomically", async () => {
    await assert.rejects(put(`${prefix}résumé test.txt`, "dup"), { code: "FILE_EXISTS" });
  });

  await t.test("blob versioning: new version, version SAS, restore", { skip: !versioning && "versioning not enabled on this account" }, async () => {
    const name = `${prefix}résumé test.txt`;
    const props = await storage.getProperties(name);
    await put(name, "live test v2\n", "text/plain; charset=utf-8", "replace", props.etag);
    const versions = await storage.listVersions(name);
    assert.ok(versions.length >= 2);
    const old = versions.find((v) => !v.isCurrent);
    const { url } = await storage.createSasUrl(name, { versionId: old.versionId });
    assert.equal(await (await fetch(url)).text(), "live test v1\n", "version-level SAS returns the old content");
    await storage.restoreVersion(name, old.versionId);
    assert.equal((await storage.readHead(name, undefined, 100)).buffer.toString(), "live test v1\n");
  });

  await t.test("delete and recover (versioning or soft delete)", { skip: !versioning && !info.softDelete?.enabled && "neither versioning nor soft delete is enabled" }, async () => {
    const name = `${prefix}recover-me.txt`;
    await put(name, "please come back\n");
    await storage.deleteFile(name);
    assert.equal(await storage.exists(name), false);
    const inv = await storage.listInventory();
    const entry = inv.trash.find((x) => x.name === name);
    assert.ok(entry, "deleted file is listed as recoverable");
    const r = await storage.recoverDeleted(name);
    assert.ok(["version", "soft-delete"].includes(r.via));
    assert.equal((await storage.readHead(name, undefined, 100)).buffer.toString(), "please come back\n");
  });

  await t.test("report detected protection settings", () => {
    t.diagnostic(`versioning=${versioning} softDelete=${JSON.stringify(info.softDelete)} sku=${info.skuName} kind=${info.accountKind}`);
  });
});
