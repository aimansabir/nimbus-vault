// Builds the real Express app for tests and a tiny HTTP client that signs in,
// remembers the session cookie and sends the CSRF token.
"use strict";

const { loadConfig } = require("../../src/config");
const { createLogger } = require("../../src/logger");
const { buildServices, initServices } = require("../../src/services");
const { createApp } = require("../../src/app");

const TEST_PASSWORD = "correct-horse-battery-staple";
const silent = createLogger({ level: "silent" });

function testEnv(overrides = {}) {
  return {
    NODE_ENV: "test",
    AZURE_STORAGE_CONNECTION_STRING: "UseDevelopmentStorage=true",
    CONTAINER_NAME: "uploads",
    ACTIVITY_CONTAINER: "",
    AUTH_MODE: "local",
    LOCAL_AUTH_USERNAME: "tester",
    LOCAL_AUTH_PASSWORD: TEST_PASSWORD,
    SESSION_SECRET: "x".repeat(40),
    MAX_UPLOAD_MB: "2",
    MAX_FILES_PER_UPLOAD: "5",
    STATE_STORE: "memory",
    INSTANCE_NAME: "test-1",
    ...overrides,
  };
}

const noMonitor = { configured: false, getMetrics: async () => ({ configured: false }) };
const noInfra = { configured: false, snapshot: async () => ({ configured: false }) };
const noSentinel = { configured: false, canComment: false, listIncidents: async () => ({ configured: false, incidents: [] }), getIncident: async () => { throw Object.assign(new Error("nc"), { status: 404 }); }, addComment: async () => null, status: () => ({ configured: false }) };

// storage: pass a fake to skip Azure entirely (mock tests).
// store:   pass a shared state store to run TWO app instances against the same
//          state (high-availability tests). Default: a fresh in-memory store.
async function startTestServer({ env = {}, storage, store, logger = silent, telemetry, monitor, sentinel, soarQueue = null, secondaryStorage, instanceName, entraClient } = {}) {
  const { config } = loadConfig(testEnv({ ...(instanceName ? { INSTANCE_NAME: instanceName } : {}), ...env }));
  const services = buildServices(config, {
    logger,
    storage,
    store,
    telemetry,
    monitor: monitor || noMonitor,
    azureInfra: noInfra,
    sentinel: sentinel || noSentinel,
    soarQueue,
    secondaryStorage,
    entraClient,
    activityStorage: storage ? null : undefined,
    ingestion: { enabled: false, send() {}, flush: async () => {}, stop: async () => {}, status: () => ({ enabled: false }) },
  });
  await initServices(services);
  const app = createApp(services);
  const server = await new Promise((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  return {
    ...services,
    baseUrl,
    client: () => new Client(baseUrl),
    close: async () => {
      await services.instances.stop?.();
      services.soar.stop();
      await new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); });
    },
  };
}

class Client {
  constructor(baseUrl) {
    this.baseUrl = baseUrl;
    this.jar = new Map(); // name -> value (a real browser keeps several cookies)
    this.csrf = "";
  }

  // "name=value; name2=value2" – lets tests copy a browser's cookies to another client.
  get cookie() { return [...this.jar].map(([k, v]) => `${k}=${v}`).join("; "); }
  set cookie(str) {
    this.jar.clear();
    for (const part of String(str || "").split(/;\s*/)) {
      const i = part.indexOf("=");
      if (i > 0 && part.slice(i + 1)) this.jar.set(part.slice(0, i), part.slice(i + 1));
    }
  }

  async login(username = "tester", password = TEST_PASSWORD) {
    const res = await this.request("POST", "/api/auth/login", { json: { username, password } });
    if (res.status === 200) this.csrf = res.body.csrfToken;
    return res;
  }

  async request(method, path, { json, form, headers = {}, csrf = true, redirect = "manual" } = {}) {
    const h = { ...headers };
    if (this.jar.size) h.cookie = [...this.jar].map(([k, v]) => `${k}=${v}`).join("; ");
    if (csrf && this.csrf && method !== "GET") h["x-csrf-token"] = this.csrf;
    let body;
    if (json !== undefined) { h["content-type"] = "application/json"; body = JSON.stringify(json); }
    if (form) body = form;
    const res = await fetch(this.baseUrl + path, { method, headers: h, body, redirect });
    const setCookie = res.headers.getSetCookie?.() || [];
    for (const c of setCookie) {
      const [pair] = c.split(";");
      const i = pair.indexOf("=");
      const name = pair.slice(0, i);
      const value = pair.slice(i + 1);
      if (!value || /expires=Thu, 01 Jan 1970/i.test(c)) this.jar.delete(name); else this.jar.set(name, value);
    }
    const type = res.headers.get("content-type") || "";
    const out = { status: res.status, headers: res.headers };
    if (type.includes("application/json")) out.body = await res.json();
    else out.text = await res.text();
    return out;
  }

  get(path, opts) { return this.request("GET", path, opts); }
  delete(path, opts) { return this.request("DELETE", path, opts); }
  post(path, opts) { return this.request("POST", path, opts); }
  put(path, opts) { return this.request("PUT", path, opts); }

  // files: [{ name, data: Buffer|string, type? }]
  upload(files, { path = "/api/upload", query = "" } = {}) {
    const form = new FormData();
    for (const f of files) form.append("files", new Blob([f.data], { type: f.type || "application/octet-stream" }), f.name);
    return this.post(path + query, { form });
  }
}

// Small but genuine sample files (correct magic numbers).
const SAMPLES = {
  png: Buffer.from("89504e470d0a1a0a0000000d4948445200000001000000010806000000" + "1f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082", "hex"),
  pdf: Buffer.from("%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj 2 0 obj<</Type/Pages/Kids[]/Count 0>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n"),
  txt: Buffer.from("Hello from Nimbus Vault ☁️\nLine two.\n"),
  csv: Buffer.from("name,size\nalpha,1\nbeta,2\n"),
  json: Buffer.from('{"hello":"world"}\n'),
  jpg: Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 1), Buffer.from([0xff, 0xd9])]),
};

// File id (URL-encoded blob path) of a file the test user "tester" uploaded:
// users/<owner key>/<name>. The owner key is derived from the stable user key.
const { ownerKeyFor } = require("../../src/identity/users");
const testerPath = (name, user = "local:tester") => `users/${ownerKeyFor(user)}/${name}`;
const F = (name, user) => encodeURIComponent(testerPath(name, user));

module.exports = { startTestServer, testEnv, Client, SAMPLES, TEST_PASSWORD, silent, F, testerPath };
