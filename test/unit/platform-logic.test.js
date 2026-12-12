// UNIT tests for the enterprise-platform modules (pure logic, no network).
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createStateStore, mutate, encodeKey, decodeKey } = require("../../src/state/store");
const { authorize, classify, displayName } = require("../../src/files/policy");
const { can, ownerKeyFor, normalizeRoles, createUserDirectory } = require("../../src/identity/users");
const { parseSoarMessage } = require("../../src/security/soar");
const { toRow, severityOf } = require("../../src/security/logIngestion");
const { summarizeLbMetrics } = require("../../src/infra/azureInfra");
const { mapIncident } = require("../../src/security/sentinel");
const { createShareLinks } = require("../../src/files/shareLinks");
const { loadKeyVaultSecrets } = require("../../src/keyVault");
const { hashPassword, verifyPassword } = require("../../src/identity/passwords");

const memConfig = { state: { kind: "memory" } };
const user = (roles, extra = {}) => ({ key: "local:u", ownerKey: ownerKeyFor("local:u"), roles, status: "active", restrictions: {}, ...extra });

test("state store: insert conflicts, ETag updates and mutate() retries", async () => {
  const s = createStateStore(memConfig);
  await s.init();
  await s.insert("t", { partitionKey: "p", rowKey: "r", n: 1 });
  await assert.rejects(s.insert("t", { partitionKey: "p", rowKey: "r", n: 2 }), { code: "STATE_CONFLICT" });
  const row = await s.get("t", "p", "r");
  await s.update("t", { ...row, n: 2 }, row.etag);
  await assert.rejects(s.update("t", { ...row, n: 3 }, row.etag), { code: "STATE_CONFLICT" }, "stale ETag refused");
  // Two concurrent increments both land (optimistic concurrency + retry).
  await Promise.all([1, 2, 3, 4].map(() => mutate(s, "t", "p", "r", (cur) => ({ ...cur, n: cur.n + 1 }))));
  assert.equal((await s.get("t", "p", "r")).n, 6);
  assert.equal(decodeKey(encodeKey("users/ab/x y#?.txt")), "users/ab/x y#?.txt");
  assert.match(encodeKey("a/b\\c#d?e"), /^[A-Za-z0-9_-]+$/, "row keys contain no forbidden characters");
});

test("policy: ownership, shared library, restrictions", () => {
  const u = user(["user"]);
  const mine = `users/${u.ownerKey}/a.txt`;
  const other = `users/${ownerKeyFor("local:someone")}/a.txt`;
  assert.equal(authorize(u, mine, "write").scope, "mine");
  assert.throws(() => authorize(u, other, "read"), { code: "FILE_NOT_FOUND" });
  assert.equal(authorize(user(["admin"]), other, "write").scope, "other");
  assert.equal(authorize(u, "handbook.pdf", "read").scope, "shared");
  assert.throws(() => authorize(u, "handbook.pdf", "write"), { code: "READ_ONLY" });
  assert.throws(() => authorize(user(["user"], { restrictions: { writeBlocked: true } }), mine, "write"), { code: "RESTRICTED" });
  assert.throws(() => authorize(user(["user"], { restrictions: { sasBlocked: true } }), mine, "link"), { code: "LINKS_BLOCKED" });
  assert.equal(authorize(user(["user"], { restrictions: { sasBlocked: true } }), mine, "read").scope, "mine");
  assert.throws(() => authorize(u, "users/../x", "read"));
  assert.equal(classify("users/abc/x.txt", null).ownerKey, "abc");
  assert.equal(displayName(mine), "a.txt");
});

test("roles and permissions", () => {
  assert.ok(can(user(["user"]), "files.own"));
  assert.ok(!can(user(["user"]), "security.read"));
  assert.ok(can(user(["analyst"]), "security.read"));
  assert.ok(!can(user(["analyst"]), "security.approve"));
  assert.ok(can(user(["admin"]), "security.approve") && can(user(["admin"]), "users.manage"));
  assert.ok(!can(user(["admin"], { status: "suspended" }), "files.own"), "suspended users have no permissions");
  assert.throws(() => normalizeRoles(["root"]), { code: "INVALID_ROLE" });
  assert.equal(ownerKeyFor("entra:t:o"), ownerKeyFor("entra:t:o"));
  assert.notEqual(ownerKeyFor("entra:t:o"), ownerKeyFor("entra:t:o2"));
});

test("user directory: local sign-in, shared lockout", async () => {
  const store = createStateStore(memConfig);
  const users = createUserDirectory({ store });
  await users.createLocal({ username: "Carol", password: "a-very-long-password", roles: ["user"] });
  assert.equal((await users.verifyLocal("carol", "a-very-long-password"))?.key, "local:carol");
  assert.equal(await users.verifyLocal("carol", "wrong"), null);
  await assert.rejects(users.createLocal({ username: "dave", password: "short" }), { status: 400 });
  // 1 failure above + 9 more = 10 failures: the account is now locked.
  for (let i = 0; i < 9; i++) assert.equal(await users.verifyLocal("carol", "wrong"), null);
  await assert.rejects(users.verifyLocal("carol", "a-very-long-password"), { code: "TOO_MANY_ATTEMPTS" }, "even the right password is refused: the lockout is in shared state");
});

test("passwords use scrypt with a random salt", () => {
  const a = hashPassword("pw-123456789012");
  assert.match(a, /^scrypt\$/);
  assert.notEqual(a, hashPassword("pw-123456789012"));
  assert.ok(verifyPassword("pw-123456789012", a));
  assert.ok(!verifyPassword("pw-12345678901", a));
});

test("SOAR message validation", () => {
  const ok = parseSoarMessage(JSON.stringify({ v: 1, action: "restrict", user: "entra:t:o", incident: "abc" }));
  assert.equal(ok.ok, true);
  assert.equal(parseSoarMessage(Buffer.from(JSON.stringify({ v: 1, action: "suspend", user: "local:bob" })).toString("base64")).action, "suspend", "base64 accepted");
  assert.equal(parseSoarMessage("{}").reason, "unsupported-version");
  assert.equal(parseSoarMessage(JSON.stringify({ v: 1, action: "rotate-keys", user: "local:a" })).reason, "unknown-action");
  assert.equal(parseSoarMessage(JSON.stringify({ v: 1, action: "restrict", user: "*" })).reason, "invalid-user");
  assert.equal(parseSoarMessage("garbage").reason, "not-json");
});

test("Log Analytics rows: schema, severity, no secrets", () => {
  const row = toRow({ time: "2026-01-01T00:00:00Z", type: "login", outcome: "failure", user: "local:a", ip: "1.2.3.4", detail: "https://x.blob.core.windows.net/c/f?sv=1&sig=SECRET123", correlationId: "c1", instance: "vm1" });
  assert.deepEqual(Object.keys(row).sort(), ["App", "ClientIp", "CorrelationId", "Detail", "EventType", "FileId", "Instance", "Outcome", "Severity", "TimeGenerated", "UserId"]);
  assert.ok(!row.Detail.includes("SECRET123"), "SAS signature redacted");
  assert.equal(severityOf({ type: "malware.detected", outcome: "failure" }), "High");
});

test("load balancer metric summary (Azure Monitor response shape)", () => {
  const data = {
    value: [
      { name: { value: "DipAvailability" }, timeseries: [{ metadatavalues: [{ name: { value: "BackendIPAddress" }, value: "10.0.1.4" }], data: [{ timeStamp: "2026-01-01T00:00:00Z", average: 100 }, { timeStamp: "2026-01-01T00:01:00Z", average: 0 }] }] },
      { name: { value: "VipAvailability" }, timeseries: [{ data: [{ timeStamp: "2026-01-01T00:01:00Z", average: 100 }] }] },
      { name: { value: "ByteCount" }, timeseries: [{ data: [{ timeStamp: "t", total: 10 }, { timeStamp: "t2", total: 5 }] }] },
    ],
  };
  const s = summarizeLbMetrics(data, (ip) => (ip === "10.0.1.4" ? "vm1" : "?"));
  assert.equal(s.backends[0].backend, "vm1", "private IP replaced by a name");
  assert.equal(s.backends[0].healthy, false);
  assert.equal(s.frontendAvailability, 100);
  assert.equal(s.bytesLast30Min, 15);
  assert.ok(!JSON.stringify(s).includes("10.0.1.4"));
});

test("Sentinel incident mapping", () => {
  const i = mapIncident({ name: "id1", properties: { incidentNumber: 7, title: "Mass deletion", severity: "High", status: "New", createdTimeUtc: "t", relatedAnalyticRuleIds: ["/x/alertRules/r1"], additionalData: { alertsCount: 2 } } });
  assert.deepEqual([i.number, i.title, i.rules[0], i.alertCount], [7, "Mass deletion", "r1", 2]);
});

test("app share links are signed and tamper-proof", () => {
  const links = createShareLinks("s".repeat(40));
  const { token } = links.create({ path: "users/a/x.pdf", user: { key: "local:a" }, etag: '"1"', minutes: 5 });
  assert.equal(links.verify(token).p, "users/a/x.pdf");
  assert.equal(links.verify(`${token}x`), null);
  assert.equal(createShareLinks("t".repeat(40)).verify(token), null);
});

test("Key Vault loader: names only, environment wins, clear 403 message", async () => {
  const env = { KEY_VAULT_URL: "https://nv-kv.vault.azure.net", SESSION_SECRET: "already-set" };
  const client = { getSecret: async (n) => (n === "nv-entra-client-secret" ? { value: "from-kv" } : Promise.reject(Object.assign(new Error("nf"), { statusCode: 404 }))) };
  const r = await loadKeyVaultSecrets(env, { client });
  assert.deepEqual(r.loaded, ["ENTRA_CLIENT_SECRET"]);
  assert.equal(env.SESSION_SECRET, "already-set");
  const denied = { getSecret: async () => Promise.reject(Object.assign(new Error("no"), { statusCode: 403 })) };
  await assert.rejects(loadKeyVaultSecrets({ KEY_VAULT_URL: "https://nv-kv.vault.azure.net" }, { client: denied }), /Key Vault Secrets User/);
  await assert.rejects(loadKeyVaultSecrets({ KEY_VAULT_URL: "http://evil.example" }, { client }), /vault\.azure\.net/);
});
