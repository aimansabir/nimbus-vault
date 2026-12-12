// UNIT tests (no network): file names, path traversal, file type detection.
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { BlobServiceClient } = require("@azure/storage-blob");
const { sanitizeUploadName, validateBlobName, validateVersionId, contentDisposition, nextAvailableName } = require("../../src/names");
const { typeForName, matchesSignature, describeName } = require("../../src/fileTypes");
const { SAMPLES } = require("../helpers/server");

test("Unicode, spaces and brackets are preserved in upload names", () => {
  assert.equal(sanitizeUploadName("résumé (final) 日本 ☁️.pdf"), "résumé (final) 日本 ☁️.pdf");
  assert.equal(sanitizeUploadName("my   holiday\tphoto.jpg"), "my holiday photo.jpg");
});

test("paths, control characters and risky characters are neutralised", () => {
  assert.equal(sanitizeUploadName("C:\\Users\\me\\report.pdf"), "report.pdf");
  assert.equal(sanitizeUploadName("../../etc/passwd.txt"), "passwd.txt");
  assert.equal(sanitizeUploadName("a<b>c:d|e?f*g#h%i.txt"), "a_b_c_d_e_f_g_h_i.txt");
  assert.equal(sanitizeUploadName("bad\u0000name\u001f.txt"), "badname.txt");
  assert.equal(sanitizeUploadName("trailing dots....  "), "trailing dots");
  assert.equal(sanitizeUploadName(".hidden.txt"), "hidden.txt");
  assert.equal(sanitizeUploadName("   "), null);
});

test("bidirectional-override tricks are removed", () => {
  // "invoice\u202Etxt.exe" displays as "invoiceexe.txt" in some UIs
  assert.equal(sanitizeUploadName("invoice\u202Etxt.exe"), "invoicetxt.exe");
});

test("very long names are shortened but keep their extension", () => {
  const n = sanitizeUploadName("a".repeat(500) + ".pdf");
  assert.ok([...n].length <= 200);
  assert.ok(n.endsWith(".pdf"));
});

test("the Azure SDK really does resolve ../ in blob names (why validation is needed)", () => {
  const svc = BlobServiceClient.fromConnectionString(`DefaultEndpointsProtocol=https;AccountName=acct;AccountKey=${Buffer.alloc(64).toString("base64")};EndpointSuffix=core.windows.net`);
  assert.equal(svc.getContainerClient("uploads").getBlobClient("../secret/x.txt").containerName, "secret");
});

test("validateBlobName blocks traversal and malformed names", () => {
  for (const bad of ["../x", "a/../../b", "./x", "/abs", "a//b", "a\\b", "x\u0000", "", "a".repeat(1025), "dir/"]) {
    assert.throws(() => validateBlobName(bad), /Invalid file name/, JSON.stringify(bad));
  }
  for (const ok of ["photo.png", "folder/sub/photo.png", "résumé 2026.pdf", "a..b.txt", "%2e%2e.txt"]) {
    assert.equal(validateBlobName(ok), ok);
  }
});

test("version ids must be Azure timestamps", () => {
  assert.equal(validateVersionId("2026-12-10T15:05:13.8090000Z"), "2026-12-10T15:05:13.8090000Z");
  assert.equal(validateVersionId(undefined), undefined);
  assert.throws(() => validateVersionId("../../x"), /Invalid version/);
  assert.throws(() => validateVersionId("2026-12-10"), /Invalid version/);
});

test("Content-Disposition carries the exact UTF-8 name plus an ASCII fallback", () => {
  const h = contentDisposition("attachment", 'résumé "final".pdf');
  assert.equal(h, `attachment; filename="r_sum_ _final_.pdf"; filename*=UTF-8''r%C3%A9sum%C3%A9%20%22final%22.pdf`);
  assert.match(contentDisposition("inline", "dir/a b.png"), /^inline; filename="a b.png"/);
});

test("nextAvailableName picks report (1).pdf, report (2).pdf ...", async () => {
  const taken = new Set(["report.pdf", "report (1).pdf"]);
  assert.equal(await nextAvailableName("report.pdf", async (n) => taken.has(n)), "report (2).pdf");
  assert.equal(await nextAvailableName("free.pdf", async (n) => taken.has(n)), "free.pdf");
});

test("supported types are decided by extension; executables and HTML are not supported", () => {
  assert.equal(typeForName("a.PNG").mime, "image/png");
  assert.equal(typeForName("a.pdf").preview, "pdf");
  for (const n of ["virus.exe", "page.html", "script.js", "run.bat", "noext", "x.ps1"]) assert.equal(typeForName(n), null, n);
  assert.equal(describeName("legacy.html").kind, "other");
});

test("magic-number checks accept genuine files and reject disguised ones", () => {
  assert.ok(matchesSignature(typeForName("x.png"), SAMPLES.png));
  assert.ok(matchesSignature(typeForName("x.pdf"), SAMPLES.pdf));
  assert.ok(matchesSignature(typeForName("x.jpg"), SAMPLES.jpg));
  assert.ok(matchesSignature(typeForName("x.txt"), SAMPLES.txt));
  assert.ok(matchesSignature(typeForName("x.csv"), SAMPLES.csv));
  assert.ok(!matchesSignature(typeForName("x.png"), Buffer.from("MZ\x90\x00 this is an exe")));
  assert.ok(!matchesSignature(typeForName("x.pdf"), SAMPLES.png));
  assert.ok(!matchesSignature(typeForName("x.txt"), Buffer.from([0x4d, 0x5a, 0x00, 0x01])), "binary is not text");
  assert.ok(matchesSignature(typeForName("x.svg"), Buffer.from('<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"></svg>')));
  assert.ok(typeForName("x.svg").active, "SVG is flagged as active content");
});
