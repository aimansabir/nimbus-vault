// MOCK tests for (1) the Microsoft Entra ID sign-in callback with a FAKE Entra
// client – the real msal-node exchange with login.microsoftonline.com is not
// exercised here – and (2) Profile B proxy downloads and app share links.
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { startTestServer } = require("../helpers/server");
const { FakeStorage } = require("../helpers/fakeStorage");

const TENANT = "11111111-1111-1111-1111-111111111111";
const ADMIN_OID = "aaaaaaaa-0000-0000-0000-000000000001";
const ENTRA_ENV = {
  AUTH_MODE: "entra", ENTRA_TENANT_ID: TENANT, ENTRA_CLIENT_ID: "22222222-2222-2222-2222-222222222222",
  ENTRA_CLIENT_SECRET: "test-only-not-a-real-secret", ENTRA_REDIRECT_URI: "http://localhost/auth/callback", ENTRA_ADMIN_OBJECT_IDS: ADMIN_OID,
};

// Fake client: remembers the nonce from start() and returns claims chosen by the test.
function fakeEntra() {
  const f = { nonce: null, claims: {} };
  f.start = async ({ state, nonce }) => { f.nonce = nonce; return { url: `https://login.example.test/authorize?state=${state}`, verifier: "v" }; };
  f.finish = async () => ({ nonce: f.nonce, tid: TENANT, name: "Test Person", email: null, ...f.claims });
  f.logoutUrl = () => "https://login.example.test/logout";
  return f;
}

async function signIn(srv, entra, claims) {
  entra.claims = claims;
  const c = srv.client();
  const start = await c.get("/auth/login");
  assert.equal(start.status, 302);
  const state = new URL(start.headers.get("location")).searchParams.get("state");
  const cb = await c.get(`/auth/callback?code=abc&state=${encodeURIComponent(state)}`);
  return { c, location: cb.headers.get("location"), status: cb.status };
}

test("Entra ID sign-in (fake Entra client)", async (t) => {
  const entra = fakeEntra();
  const srv = await startTestServer({ env: ENTRA_ENV, entraClient: entra });
  t.after(() => srv.close());

  await t.test("valid callback creates a session keyed by tenant + object ID", async () => {
    const { c, location } = await signIn(srv, entra, { oid: "BBBBBBBB-0000-0000-0000-000000000002" });
    assert.equal(location, "/");
    const me = await c.get("/api/auth/me");
    assert.equal(me.status, 200);
    assert.deepEqual(me.body.user.roles, ["user"]);
    assert.ok(await srv.users.find(`entra:${TENANT}:bbbbbbbb-0000-0000-0000-000000000002`), "stable ID, lower-cased object ID");
  });

  await t.test("object IDs in ENTRA_ADMIN_OBJECT_IDS become admins", async () => {
    const { c } = await signIn(srv, entra, { oid: ADMIN_OID });
    const me = await c.get("/api/auth/me");
    assert.ok(me.body.user.roles.includes("admin"));
  });

  await t.test("wrong tenant, bad nonce, bad state and provider errors are refused", async () => {
    assert.match((await signIn(srv, entra, { oid: "c1", tid: "99999999-9999-9999-9999-999999999999" })).location, /error=wrong_tenant/);
    assert.match((await signIn(srv, entra, { oid: "c2", nonce: "forged" })).location, /error=nonce_mismatch/);
    const c = srv.client();
    await c.get("/auth/login");
    assert.match((await c.get("/auth/callback?code=abc&state=guessed")).headers.get("location"), /error=state_mismatch/);
    assert.match((await srv.client().get("/auth/callback?code=abc&state=x")).headers.get("location"), /error=state_mismatch/, "no OIDC cookie");
    assert.match((await c.get("/auth/callback?error=access_denied")).headers.get("location"), /error=entra_error/);
  });

  await t.test("suspended Entra users cannot sign in", async () => {
    const key = `entra:${TENANT}:dddddddd-0000-0000-0000-000000000004`;
    await signIn(srv, entra, { oid: "dddddddd-0000-0000-0000-000000000004" });
    await srv.users.setStatus(key, "suspended", {});
    assert.match((await signIn(srv, entra, { oid: "dddddddd-0000-0000-0000-000000000004" })).location, /error=suspended/);
  });

  await t.test("local password sign-in is not available in entra mode", async () => {
    const r = await srv.client().post("/api/auth/login", { json: { username: "admin", password: "whatever-password" } });
    assert.notEqual(r.status, 200);
  });
});

test("Profile B: proxy downloads and app share links", async (t) => {
  const storage = new FakeStorage({ versioning: true });
  const srv = await startTestServer({ storage, env: { DOWNLOAD_MODE: "proxy" } });
  t.after(() => srv.close());
  const c = srv.client();
  await c.login();
  const up = await c.upload([{ name: "report.txt", data: "private bytes\n" }]);
  const id = up.body.uploaded[0].id;

  let link;
  await t.test("links point at the app, never at Blob Storage", async () => {
    const r = await c.get(`/api/link/${encodeURIComponent(id)}?purpose=share`);
    assert.equal(r.status, 200);
    assert.equal(r.body.via, "server");
    assert.match(r.body.url, /\/s\/[^/]+$/);
    assert.ok(!/blob\.core|127\.0\.0\.1:10000|sig=/.test(r.body.url));
    link = new URL(r.body.url).pathname;
  });

  await t.test("the share link streams the exact bytes (no sign-in needed)", async () => {
    const res = await fetch(srv.baseUrl + link);
    assert.equal(res.status, 200);
    assert.equal(await res.text(), "private bytes\n");
  });

  await t.test("tampered tokens are refused", async () => {
    const bad = link.slice(0, -2) + (link.endsWith("A") ? "BB" : "AA");
    const res = await fetch(srv.baseUrl + bad);
    assert.ok([400, 403, 404, 410].includes(res.status), `got ${res.status}`);
  });

  await t.test("the link is re-checked on every use: it stops when the file changes", async () => {
    const v = await c.upload([{ name: "report.txt", data: "new version\n" }], { path: `/api/files/${encodeURIComponent(id)}/versions` });
    assert.ok([200, 201].includes(v.status), JSON.stringify(v.body));
    const res = await fetch(srv.baseUrl + link);
    assert.notEqual(res.status, 200, "a link is pinned to the version it was issued for");
  });

  await t.test("signed-in streaming endpoint works and checks ownership", async () => {
    const res = await c.get(`/api/files/${encodeURIComponent(id)}/content`);
    assert.equal(res.status, 200);
    const other = srv.client();
    assert.equal((await other.get(`/api/files/${encodeURIComponent(id)}/content`)).status, 401);
  });
});
