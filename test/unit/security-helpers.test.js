// UNIT tests (no network): password hashing, sessions, Easy Auth headers,
// log redaction and error mapping.
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { hashPassword, verifyPassword, signSession, verifySession, parseCookies, parseEasyAuthPrincipal } = require("../../src/auth");
const { redact, createLogger } = require("../../src/logger");
const { fromAzureError, AppError } = require("../../src/errors");

test("scrypt password hashes verify only the right password", () => {
  const h = hashPassword("a-long-password");
  assert.match(h, /^scrypt\$16384\$8\$1\$/);
  assert.ok(verifyPassword("a-long-password", h));
  assert.ok(!verifyPassword("a-long-passworD", h));
  assert.notEqual(hashPassword("a-long-password"), h, "salted: same password, different hash");
});

test("sessions are signed, tamper-proof and expire", () => {
  const secret = "s".repeat(40);
  const tok = signSession({ u: "admin", n: "abc", exp: Date.now() + 60_000 }, secret);
  assert.equal(verifySession(tok, secret).u, "admin");
  assert.equal(verifySession(tok, "t".repeat(40)), null, "wrong secret");
  const [body, sig] = tok.split(".");
  const forged = Buffer.from(JSON.stringify({ u: "attacker", n: "abc", exp: Date.now() + 60_000 })).toString("base64url");
  assert.equal(verifySession(`${forged}.${sig}`, secret), null, "modified payload");
  assert.equal(verifySession(`${body}.`, secret), null);
  assert.equal(verifySession(signSession({ u: "a", n: "x", exp: Date.now() - 1 }, secret), secret), null, "expired");
  assert.equal(verifySession("garbage", secret), null);
});

test("cookie parsing tolerates junk", () => {
  assert.deepEqual(parseCookies("a=1; b=%E2%98%81; c=%E0%A4%A"), { a: "1", b: "☁" });
});

test("Easy Auth principal headers are parsed", () => {
  const principal = Buffer.from(JSON.stringify({ claims: [{ typ: "name", val: "Ada Lovelace" }, { typ: "preferred_username", val: "Ada@Uni.edu" }] })).toString("base64");
  const headers = { "x-ms-client-principal-id": "oid-1", "x-ms-client-principal-name": "ada@uni.edu", "x-ms-client-principal": principal, "x-ms-client-principal-idp": "aad" };
  const req = { get: (h) => headers[h.toLowerCase()] };
  assert.deepEqual(parseEasyAuthPrincipal(req), { id: "oid-1", name: "ada@uni.edu", displayName: "Ada Lovelace", email: "ada@uni.edu", provider: "aad" });
  assert.equal(parseEasyAuthPrincipal({ get: () => undefined }), null);
});

test("logs never contain SAS signatures or account keys", () => {
  const s = redact("GET https://a.blob.core.windows.net/c/x.png?sv=1&sig=SECRET%2Bsig&se=2 AccountKey=abc123==;EndpointSuffix");
  assert.ok(!s.includes("SECRET"));
  assert.ok(!s.includes("abc123"));
  assert.match(s, /sig=REDACTED/);
  const lines = [];
  const log = createLogger({ level: "info", sink: (l) => lines.push(l) });
  log.error("boom", { url: "https://x/y?sig=TOPSECRET", error: new Error("failed for https://x/y?sig=TOPSECRET") });
  assert.equal(lines.length, 1);
  assert.ok(!lines[0].includes("TOPSECRET"));
  assert.doesNotThrow(() => JSON.parse(lines[0]), "structured JSON");
});

test("Azure errors become short, safe messages", () => {
  const cases = [
    [{ statusCode: 404, code: "BlobNotFound", message: "raw" }, 404, "FILE_NOT_FOUND"],
    [{ statusCode: 404, code: "ContainerNotFound" }, 503, "CONTAINER_NOT_FOUND"],
    [{ statusCode: 409, code: "BlobAlreadyExists" }, 409, "FILE_EXISTS"],
    [{ statusCode: 412, code: "ConditionNotMet" }, 409, "FILE_CHANGED"],
    [{ statusCode: 403, code: "AuthenticationFailed", message: "Server failed to authenticate... sig=abc" }, 502, "STORAGE_AUTH"],
    [{ code: "ECONNREFUSED" }, 503, "STORAGE_UNAVAILABLE"],
    [{ code: "REQUEST_SEND_ERROR" }, 503, "STORAGE_UNAVAILABLE"],
    [{ statusCode: 500, code: "InternalError", message: "RequestId:123 secret details" }, 502, "STORAGE_ERROR"],
  ];
  for (const [raw, status, code] of cases) {
    const e = fromAzureError(raw);
    assert.ok(e instanceof AppError);
    assert.equal(e.status, status, code);
    assert.equal(e.code, code);
    assert.ok(!/sig=|RequestId|secret/.test(e.message), "no raw Azure text leaks");
  }
});
