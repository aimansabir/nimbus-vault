// MOCK tests: real Express app + in-memory FakeStorage (no Azure, no Azurite).
// Uploads, validation, listing, previews, downloads, SAS links, errors.
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { startTestServer, SAMPLES, F } = require("../helpers/server");
const { FakeStorage } = require("../helpers/fakeStorage");
const { createLogger } = require("../../src/logger");

async function setup(t, opts = {}) {
  const storage = opts.storage || new FakeStorage(opts.fake);
  const srv = await startTestServer({ storage, ...opts });
  t.after(() => srv.close());
  const c = srv.client();
  await c.login();
  return { srv, c, storage };
}

test("uploads", async (t) => {
  const { c, storage, srv } = await setup(t);

  await t.test("multiple files in one request", async () => {
    const r = await c.upload([{ name: "a.png", data: SAMPLES.png }, { name: "b.pdf", data: SAMPLES.pdf }, { name: "c.txt", data: SAMPLES.txt }]);
    assert.equal(r.status, 201);
    assert.deepEqual(r.body.uploaded.map((u) => u.name), ["a.png", "b.pdf", "c.txt"]);
    assert.ok(storage.blobs.get("b.pdf").current.data.equals(SAMPLES.pdf), "stored bytes are identical");
    assert.equal(storage.blobs.get("a.png").current.contentType, "image/png", "type decided by the server");
  });

  await t.test("client MIME type is ignored", async () => {
    const r = await c.upload([{ name: "d.png", data: SAMPLES.png, type: "text/html" }]);
    assert.equal(r.status, 201);
    assert.equal(storage.blobs.get("d.png").current.contentType, "image/png");
  });

  await t.test("duplicates are rejected, not overwritten", async () => {
    const before = storage.blobs.get("a.png").current.etag;
    const r = await c.upload([{ name: "a.png", data: SAMPLES.png }]);
    assert.equal(r.status, 409);
    assert.equal(r.body.failed[0].code, "FILE_EXISTS");
    assert.equal(storage.blobs.get("a.png").current.etag, before);
  });

  await t.test("'keep both' stores the duplicate under a new name", async () => {
    const r = await c.upload([{ name: "a.png", data: SAMPLES.png }], { query: "?conflict=rename" });
    assert.equal(r.status, 201);
    assert.equal(r.body.uploaded[0].name, "a (1).png");
    assert.equal(r.body.uploaded[0].renamed, true);
  });

  await t.test("special characters and Unicode in names", async () => {
    const r = await c.upload([{ name: "Résumé (final) 日本 #1?.txt", data: SAMPLES.txt }]);
    assert.equal(r.status, 201);
    assert.equal(r.body.uploaded[0].name, "Résumé (final) 日本 _1_.txt");
    const list = await c.get("/api/files");
    assert.ok(list.body.files.some((f) => f.name === "Résumé (final) 日本 _1_.txt"));
  });

  await t.test("unsupported, disguised and empty files are rejected per file", async () => {
    const r = await c.upload([
      { name: "ok.csv", data: SAMPLES.csv },
      { name: "virus.exe", data: Buffer.from("MZ...") },
      { name: "page.html", data: Buffer.from("<script>alert(1)</script>") },
      { name: "fake.pdf", data: SAMPLES.png },
      { name: "empty.txt", data: Buffer.alloc(0) },
    ]);
    assert.equal(r.status, 207, "partial success is reported as 207 Multi-Status");
    assert.deepEqual(r.body.uploaded.map((u) => u.name), ["ok.csv"]);
    assert.deepEqual(r.body.failed.map((f) => [f.name, f.code]), [["virus.exe", "UNSUPPORTED_TYPE"], ["page.html", "UNSUPPORTED_TYPE"], ["fake.pdf", "CONTENT_MISMATCH"], ["empty.txt", "EMPTY_FILE"]]);
    for (const n of ["virus.exe", "page.html", "fake.pdf", "empty.txt"]) assert.ok(!storage.blobs.get(n)?.current, `${n} not stored`);
  });

  await t.test("oversized files are rejected with 413 and nothing is stored", async () => {
    const big = Buffer.concat([SAMPLES.png, Buffer.alloc(3 * 1024 * 1024)]); // limit in tests: 2 MB
    const r = await c.upload([{ name: "big.png", data: big }]);
    assert.equal(r.status, 413);
    assert.equal(r.body.code, "TOO_LARGE");
    assert.ok(!storage.blobs.get("big.png")?.current);
  });

  await t.test("a too-large file after a good one: the good one is reported as stored", async () => {
    const r = await c.upload([{ name: "first.txt", data: SAMPLES.txt }, { name: "second.png", data: Buffer.concat([SAMPLES.png, Buffer.alloc(3 * 1024 * 1024)]) }]);
    assert.equal(r.status, 413);
    assert.deepEqual(r.body.stored.map((s) => s.name), ["first.txt"]);
  });

  await t.test("too many files in one request", async () => {
    const files = Array.from({ length: 6 }, (_, i) => ({ name: `n${i}.txt`, data: SAMPLES.txt }));
    const r = await c.upload(files);
    assert.equal(r.status, 400);
    assert.equal(r.body.code, "TOO_MANY_FILES");
  });

  await t.test("malformed requests", async () => {
    assert.equal((await c.post("/api/upload", { json: { a: 1 } })).status, 415);
    const bad = await c.request("POST", "/api/upload", { headers: { "content-type": "multipart/form-data; boundary=xyz" }, form: "--xyz\r\nContent-Disposition: form-data; name=\"files\"; filename=\"a.txt\"\r\n\r\nunterminated" });
    assert.equal(bad.status, 400);
    const empty = await c.request("POST", "/api/upload", { headers: { "content-type": "multipart/form-data; boundary=xyz" }, form: "--xyz--\r\n" });
    assert.equal(empty.status, 400);
    assert.equal((await c.put(`/api/files/${F("a.png")}/tier`, { headers: { "content-type": "application/json" }, form: "{not json" })).status, 400);
    assert.equal((await c.put(`/api/files/${F("a.png")}/tier`, { json: { tier: "Archive" } })).status, 400);
    assert.equal((await c.get("/api/upload?conflict=overwrite")).status, 404);
    assert.equal((await c.upload([{ name: "z.txt", data: SAMPLES.txt }], { query: "?conflict=overwrite" })).status, 400);
  });

  await t.test("activity log records successes and failures", async () => {
    const a = await c.get("/api/activity?limit=200");
    assert.ok(a.body.totals["upload:success"] >= 5);
    assert.ok(a.body.totals["upload:failure"] >= 5);
    assert.ok((await srv.activity.list(200)).every((e) => e.user === "local:tester" || e.type === "login"));
  });
});

test("listing, previews, downloads and SAS links", async (t) => {
  const { c, storage } = await setup(t);
  await c.upload([{ name: "a.png", data: SAMPLES.png }, { name: "notes.txt", data: SAMPLES.txt }, { name: "doc.pdf", data: SAMPLES.pdf }, { name: "data.json", data: SAMPLES.json }]);

  await t.test("listing returns metadata and a real summary", async () => {
    const r = await c.get("/api/files");
    assert.equal(r.body.summary.fileCount, 4);
    assert.equal(r.body.summary.totalBytes, SAMPLES.png.length + SAMPLES.txt.length + SAMPLES.pdf.length + SAMPLES.json.length);
    assert.equal(r.body.summary.byKind.doc.count, 3);
  });

  await t.test("download redirects (302) to a SAS URL with attachment disposition", async () => {
    const r = await c.get(`/api/download/${F("doc.pdf")}`);
    assert.equal(r.status, 302);
    assert.match(r.headers.get("location"), /^https:\/\/fakeaccount\.blob\.core\.windows\.net\/uploads\/users\/[0-9a-f]{16}\/doc\.pdf\?.*sp=r/);
    assert.equal(storage.sasRequests.at(-1).disposition, "attachment");
  });

  await t.test("missing files give 404 and no SAS is created", async () => {
    const n = storage.sasRequests.length;
    for (const p of [`/api/download/${F("nope.pdf")}`, `/api/link/${F("nope.pdf")}`, `/api/files/${F("nope.txt")}/text`, `/api/download/${F("doc.pdf")}?versionId=2020-01-01T00:00:00.0000000Z`]) {
      const r = await c.get(p);
      assert.equal(r.status, 404, p);
      assert.equal(r.body.code, "FILE_NOT_FOUND");
    }
    assert.equal((await c.delete(`/api/files/${F("nope.pdf")}`)).status, 404);
    assert.equal(storage.sasRequests.length, n);
  });

  await t.test("preview links are inline only for image/pdf/audio/video", async () => {
    const img = await c.get(`/api/link/${F("a.png")}?purpose=preview`);
    assert.equal(img.status, 200);
    assert.equal(img.body.disposition, "inline");
    assert.ok(Date.parse(img.body.expiresOn) > Date.now());
    assert.equal(storage.sasRequests.at(-1).contentType, "image/png");
    assert.equal((await c.get(`/api/link/${F("notes.txt")}?purpose=preview`)).status, 400);
    assert.equal((await c.get(`/api/link/${F("a.png")}?purpose=steal`)).status, 400);
    const share = await c.get(`/api/link/${F("notes.txt")}?purpose=share`);
    assert.equal(share.body.disposition, "attachment", "non-media share links download instead of rendering");
  });

  await t.test("text preview is served by the backend as sandboxed plain text", async () => {
    const r = await c.get(`/api/files/${F("notes.txt")}/text`);
    assert.equal(r.status, 200);
    assert.equal(r.text, SAMPLES.txt.toString());
    assert.match(r.headers.get("content-type"), /^text\/plain; charset=utf-8/);
    assert.match(r.headers.get("content-security-policy"), /sandbox/);
    assert.equal(r.headers.get("x-preview-truncated"), "0");
    assert.equal((await c.get(`/api/files/${F("a.png")}/text`)).status, 400);
  });

  await t.test("legacy HTML uploaded outside the app is previewed as text, never rendered", async () => {
    storage.write("legacy.xml", Buffer.from('<html xmlns="http://www.w3.org/1999/xhtml"><script>alert(1)</script></html>'), "application/xml");
    const r = await c.get("/api/files/legacy.xml/text");
    assert.match(r.headers.get("content-type"), /^text\/plain/);
    const share = await c.get("/api/link/legacy.xml?purpose=share");
    assert.equal(share.body.disposition, "attachment");
  });

  await t.test("path traversal and malformed parameters are rejected", async () => {
    for (const p of ["/api/download/..%2Fother%2Fx.txt", "/api/link/a%2F..%2F..%2Fx", "/api/files/..%2Fx/versions"]) {
      const r = await c.get(p);
      assert.equal(r.status, 400, p);
      assert.equal(r.body.code, "INVALID_NAME");
    }
    assert.equal((await c.delete("/api/files/..%2Fsecrets%2Fkey.txt")).status, 400);
    assert.equal((await c.get(`/api/download/${F("a.png")}?versionId=../../x`)).status, 400);
  });

  await t.test("tier changes are applied", async () => {
    const r = await c.put(`/api/files/${F("a.png")}/tier`, { json: { tier: "Cool" } });
    assert.equal(r.status, 200);
    assert.equal(storage.blobs.get("a.png").current.tier, "Cool");
  });
});

test("Azure failures never leak raw details", async (t) => {
  const lines = [];
  const logger = createLogger({ level: "info", sink: (l) => lines.push(l) });
  const { c, storage } = await setup(t, { logger });

  await t.test("storage unreachable → friendly 503 + status shows it", async () => {
    storage.down = true;
    const r = await c.get("/api/files");
    assert.equal(r.status, 503);
    assert.equal(r.body.code, "STORAGE_UNAVAILABLE");
    assert.ok(!JSON.stringify(r.body).includes("10.0.0.1"));
    const s = await c.get("/api/status");
    assert.equal(s.status, 200);
    assert.equal(s.body.connection.ok, false);
    storage.down = false;
  });

  await t.test("invalid credentials → 502 STORAGE_AUTH without the raw Azure message", async () => {
    storage.failNext = { statusCode: 403, code: "AuthenticationFailed", message: "Server failed to authenticate the request. sig=SUPERSECRET RequestId:abc" };
    const r = await c.get("/api/files");
    assert.equal(r.status, 502);
    assert.equal(r.body.code, "STORAGE_AUTH");
    assert.ok(!JSON.stringify(r.body).includes("SUPERSECRET"));
  });

  await t.test("server logs contain no SAS signatures", async () => {
    await c.upload([{ name: "z.png", data: SAMPLES.png }]);
    await c.get(`/api/download/${F("z.png")}`);
    await c.get(`/api/link/${F("z.png")}?purpose=share`);
    const all = lines.join("\n");
    assert.ok(all.length > 0);
    assert.ok(!all.includes("FAKESIGNATURE"));
    assert.ok(!/sig=(?!REDACTED)/.test(all));
  });

  await t.test("public container is reported as a warning, not as secure", async () => {
    storage.publicContainer = true;
    const s = await c.get("/api/status");
    assert.equal(s.body.privacy.isPublic, true);
    assert.equal(s.body.privacy.verified, false);
  });
});
