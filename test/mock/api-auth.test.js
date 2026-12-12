// MOCK tests: real Express app + in-memory FakeStorage (no Azure, no Azurite).
// Authentication, authorization, CSRF, rate limiting and security headers.
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { startTestServer, Client } = require("../helpers/server");
const { FakeStorage } = require("../helpers/fakeStorage");

const PROTECTED = [
  ["GET", "/api/status"], ["GET", "/api/files"], ["GET", "/api/trash"], ["GET", "/api/activity"], ["GET", "/api/metrics/azure"],
  ["GET", "/api/download/a.png"], ["GET", "/api/link/a.png"], ["GET", "/api/files/a.txt/text"], ["GET", "/api/files/a.png/versions"],
  ["POST", "/api/upload"], ["DELETE", "/api/files/a.png"], ["POST", "/api/trash/a.png/recover"], ["PUT", "/api/files/a.png/tier"],
  ["POST", "/api/files/a.png/versions"], ["POST", "/api/files/a.png/versions/2026-01-01T00:00:01.0000000Z/restore"],
];

test("local auth mode", async (t) => {
  const storage = new FakeStorage();
  storage.write("a.png", Buffer.from("x"), "image/png");
  const srv = await startTestServer({ storage });
  t.after(() => srv.close());

  await t.test("every file endpoint rejects anonymous users with 401", async () => {
    const c = srv.client();
    for (const [method, path] of PROTECTED) {
      const r = await c.request(method, path);
      assert.equal(r.status, 401, `${method} ${path}`);
      assert.equal(r.body.code, "UNAUTHENTICATED");
    }
    assert.equal(storage.sasRequests.length, 0, "no SAS token was generated for anonymous users");
  });

  await t.test("wrong password is rejected; right password signs in with a hardened cookie", async () => {
    const c = srv.client();
    assert.equal((await c.login("tester", "wrong-password")).status, 401);
    assert.equal((await c.login("nobody", "correct-horse-battery-staple")).status, 401);
    const raw = await fetch(srv.baseUrl + "/api/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username: "tester", password: "correct-horse-battery-staple" }) });
    const cookie = raw.headers.getSetCookie()[0];
    assert.match(cookie, /HttpOnly/i);
    assert.match(cookie, /SameSite=Strict/i);
    const body = await raw.json();
    assert.ok(body.csrfToken);
    assert.ok(!JSON.stringify(body).includes("password"));
  });

  await t.test("signed-in users can list files", async () => {
    const c = srv.client();
    await c.login();
    const r = await c.get("/api/files");
    assert.equal(r.status, 200);
    assert.equal(r.body.files[0].name, "a.png");
  });

  await t.test("state-changing requests need the CSRF token", async () => {
    const c = srv.client();
    await c.login();
    const token = c.csrf;
    c.csrf = "";
    let r = await c.delete("/api/files/a.png");
    assert.equal(r.status, 403);
    assert.equal(r.body.code, "CSRF");
    c.csrf = "forged-token-forged-token-forged-token-xx";
    assert.equal((await c.delete("/api/files/a.png")).status, 403);
    c.csrf = token;
    r = await c.request("DELETE", "/api/files/a.png", { headers: { origin: "https://evil.example" } });
    assert.equal(r.status, 403);
    assert.equal(r.body.code, "BAD_ORIGIN");
    assert.ok(await storage.exists("a.png"), "nothing was deleted");
  });

  await t.test("a tampered session cookie is not accepted", async () => {
    const c = srv.client();
    await c.login();
    c.cookie = c.cookie.replace(/.$/, (ch) => (ch === "A" ? "B" : "A"));
    assert.equal((await c.get("/api/files")).status, 401);
  });

  await t.test("logout invalidates the session even if the cookie is replayed", async () => {
    const c = srv.client();
    await c.login();
    const stolen = c.cookie;
    assert.equal((await c.post("/api/auth/logout")).status, 200);
    const replay = new Client(srv.baseUrl);
    replay.cookie = stolen;
    assert.equal((await replay.get("/api/files")).status, 401);
  });

  await t.test("security headers are set", async () => {
    const r = await fetch(srv.baseUrl + "/");
    const csp = r.headers.get("content-security-policy");
    assert.match(csp, /script-src 'self'/);
    assert.match(csp, /frame-ancestors 'none'/);
    assert.match(csp, /object-src 'none'/);
    assert.match(csp, /img-src 'self' data: https:\/\/fakeaccount\.blob\.core\.windows\.net/);
    assert.equal(r.headers.get("x-content-type-options"), "nosniff");
    assert.equal(r.headers.get("referrer-policy"), "no-referrer");
    assert.equal(r.headers.get("x-powered-by"), null);
    const api = await fetch(srv.baseUrl + "/api/auth/config");
    assert.equal(api.headers.get("cache-control"), "no-store");
  });

  await t.test("the public health probe reveals nothing about storage", async () => {
    const r = await (await fetch(srv.baseUrl + "/healthz")).json();
    assert.deepEqual(r, { status: "ok" });
  });

  await t.test("too many failed sign-ins are rate limited", async () => {
    const c = srv.client();
    let last;
    for (let i = 0; i < 11; i++) last = await c.login("tester", `wrong-${i}`);
    assert.equal(last.status, 429);
    assert.equal(last.body.code, "TOO_MANY_ATTEMPTS");
  });
});

test("API rate limiting", async (t) => {
  const srv = await startTestServer({ storage: new FakeStorage(), env: { RATE_LIMIT_PER_5_MIN: "10" } });
  t.after(() => srv.close());
  const c = srv.client();
  await c.login();
  const codes = [];
  for (let i = 0; i < 12; i++) codes.push((await c.get("/api/files")).status);
  assert.ok(codes.includes(429), codes.join(","));
});

test("Easy Auth mode (Microsoft Entra ID via App Service)", async (t) => {
  const storage = new FakeStorage();
  const srv = await startTestServer({ storage, env: { AUTH_MODE: "easyauth", WEBSITE_AUTH_ENABLED: "True", AUTH_ALLOWED_USERS: "ada@uni.edu" } });
  t.after(() => srv.close());
  const as = (email) => ({ "x-ms-client-principal-id": `id-${email}`, "x-ms-client-principal-name": email, "x-ms-client-principal-idp": "aad" });

  await t.test("no identity headers → 401", async () => {
    assert.equal((await fetch(srv.baseUrl + "/api/files")).status, 401);
  });
  await t.test("allowed user → access; CSRF token still required for writes", async () => {
    const me = await (await fetch(srv.baseUrl + "/api/auth/me", { headers: as("ada@uni.edu") })).json();
    assert.equal(me.user.email, "ada@uni.edu");
    assert.equal((await fetch(srv.baseUrl + "/api/files", { headers: as("ada@uni.edu") })).status, 200);
    assert.equal((await fetch(srv.baseUrl + "/api/files/x.png", { method: "DELETE", headers: as("ada@uni.edu") })).status, 403);
  });
  await t.test("signed-in user who is not on the allow-list → 403", async () => {
    const r = await fetch(srv.baseUrl + "/api/files", { headers: as("mallory@uni.edu") });
    assert.equal(r.status, 403);
  });
  await t.test("local password login is disabled in easyauth mode", async () => {
    const r = await new Client(srv.baseUrl).login();
    assert.equal(r.status, 404);
  });
});
