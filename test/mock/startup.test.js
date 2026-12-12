// MOCK/PROCESS tests: starts the real `node server.js` process.
// No Azure needed: the storage endpoint used here deliberately does not exist.
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");
const { AZURITE_KEY } = require("../../src/config");
const { freePort } = require("../helpers/azurite");

const SERVER = path.join(__dirname, "..", "..", "server.js");

// cwd = temp dir so a developer's own .env file is never picked up by dotenv.
function run(env, { waitFor, timeout = 20000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [SERVER], { cwd: os.tmpdir(), env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ...env } });
    let out = "";
    const finish = (code) => { clearTimeout(timer); resolve({ code, out, child }); };
    const timer = setTimeout(() => finish("timeout"), timeout);
    child.stdout.on("data", (d) => { out += d; if (waitFor && waitFor.test(out)) finish("running"); });
    child.stderr.on("data", (d) => { out += d; });
    child.on("exit", (code) => finish(code));
  });
}

test("startup fails fast with a clear message when credentials are missing", async () => {
  const r = await run({ LOCAL_AUTH_PASSWORD: "local-password-1" });
  assert.equal(r.code, 1);
  assert.match(r.out, /Nimbus Vault cannot start/);
  assert.match(r.out, /No storage credentials/);
});

test("startup refuses the placeholder key from .env.example", async () => {
  const r = await run({ AZURE_STORAGE_CONNECTION_STRING: "DefaultEndpointsProtocol=https;AccountName=stcloudproj1234;AccountKey=PASTE_KEY_HERE;EndpointSuffix=core.windows.net", LOCAL_AUTH_PASSWORD: "local-password-1" });
  assert.equal(r.code, 1);
  assert.match(r.out, /placeholder/);
});

test("production refuses to start without SESSION_SECRET and a hashed password", async () => {
  const r = await run({ NODE_ENV: "production", AZURE_STORAGE_CONNECTION_STRING: "UseDevelopmentStorage=true", LOCAL_AUTH_PASSWORD: "local-password-1" });
  assert.equal(r.code, 1);
  assert.match(r.out, /SESSION_SECRET is required/);
});

test("valid config but storage unreachable: server still starts and explains the problem", { timeout: 60000 }, async () => {
  const deadPort = await freePort();
  const port = await freePort();
  const r = await run({
    PORT: String(port),
    AZURE_STORAGE_CONNECTION_STRING: `DefaultEndpointsProtocol=http;AccountName=devstoreaccount1;AccountKey=${AZURITE_KEY};BlobEndpoint=http://127.0.0.1:${deadPort}/devstoreaccount1;`,
    LOCAL_AUTH_PASSWORD: "local-password-1",
    SESSION_SECRET: "y".repeat(40),
  }, { waitFor: /Nimbus Vault running/, timeout: 45000 });
  try {
    assert.equal(r.code, "running", r.out);
    assert.match(r.out, /Azure Blob Storage check failed/);
    assert.ok(!r.out.includes(AZURITE_KEY), "account key never logged");
    const health = await fetch(`http://127.0.0.1:${port}/healthz`);
    assert.equal(health.status, 200);
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/files`)).status, 401);
  } finally {
    r.child.kill();
  }
});
