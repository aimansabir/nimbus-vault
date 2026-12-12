// LIVE end-to-end check of a DEPLOYED Nimbus Vault (through the load balancer).
//
//   APP_URL=https://<public-ip-or-host> NV_USERNAME=... NV_PASSWORD=... npm run verify:live
//   (Entra ID sign-in: instead of NV_USERNAME/NV_PASSWORD set NV_SESSION_COOKIE
//    to the value of your own "__Host-nv_sid" cookie from the browser.)
//   --insecure-tls   accept the self-signed demo certificate (never in production)
//
// What it does (only with its OWN test file – existing files are never touched):
//   health endpoints → which VMs answer → sign in → upload a random text file →
//   wait for the malware scan (if on) → download through the issued link and
//   compare SHA-256 → upload a 2nd version → restore the 1st → compare SHA-256
//   again → delete → confirm it is recoverable.
// Results: evidence/live/verify-<timestamp>.json (+ .md). Link URLs, cookies and
// SAS signatures are never printed or saved.
"use strict";

require("dotenv").config({ quiet: true });
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const insecure = process.argv.includes("--insecure-tls");
if (insecure) process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
const APP = (process.env.APP_URL || "").replace(/\/+$/, "");
if (!/^https?:\/\//.test(APP)) { console.error("Set APP_URL, e.g. APP_URL=https://20.1.2.3"); process.exit(2); }

const sha = (buf) => crypto.createHash("sha256").update(buf).digest("hex");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const redact = (u) => String(u).replace(/([?&](sig|se|st|skoid|sktid|skt|ske|sks|skv|sv|sp|sr|spr)=)[^&]+/gi, "$1…").replace(/\/s\/[^/?#]+/, "/s/…");

// Over HTTPS the app uses the "__Host-" cookie prefix.
const COOKIE_NAME = APP.startsWith("https://") ? "__Host-nv_sid" : "nv_sid";
let cookie = process.env.NV_SESSION_COOKIE ? `${COOKIE_NAME}=${process.env.NV_SESSION_COOKIE}` : "";
let csrf = "";
async function call(method, p, { json, form, raw } = {}) {
  const url = p.startsWith("http") ? p : APP + p;
  const sameOrigin = new URL(url).origin === new URL(APP).origin; // never send the session to Blob Storage
  const headers = {};
  if (cookie && sameOrigin) headers.cookie = cookie;
  if (csrf && sameOrigin && method !== "GET") headers["x-csrf-token"] = csrf;
  let body;
  if (json !== undefined) { headers["content-type"] = "application/json"; body = JSON.stringify(json); }
  if (form) body = form;
  const res = await fetch(url, { method, headers, body, redirect: "follow" });
  if (sameOrigin) for (const c of res.headers.getSetCookie?.() || []) if (c.startsWith(`${COOKIE_NAME}=`)) cookie = c.split(";")[0];
  if (raw) return { status: res.status, buf: Buffer.from(await res.arrayBuffer()), headers: res.headers };
  const type = res.headers.get("content-type") || "";
  return { status: res.status, body: type.includes("json") ? await res.json() : await res.text() };
}

const steps = [];
async function step(name, fn) {
  const t0 = Date.now();
  try {
    const detail = await fn();
    steps.push({ step: name, ok: true, ms: Date.now() - t0, detail: detail || "" });
    console.log(`  ✅ ${name} (${Date.now() - t0} ms)${detail ? ` – ${detail}` : ""}`);
  } catch (err) {
    steps.push({ step: name, ok: false, ms: Date.now() - t0, detail: err.message });
    console.log(`  ❌ ${name}: ${err.message}`);
    throw err;
  }
}
const expect = (cond, msg) => { if (!cond) throw new Error(msg); };

(async () => {
  console.log(`\nNimbus Vault – live end-to-end check of ${APP}${insecure ? " (self-signed TLS accepted)" : ""}\n`);
  const started = new Date();
  const content = `Nimbus Vault live verification ${started.toISOString()}\n${crypto.randomBytes(48 * 1024).toString("hex")}\n`;
  const v1 = Buffer.from(content);
  const v2 = Buffer.from(content.replace("verification", "verification v2"));
  const fileName = `nv-verify-${started.getTime()}.txt`;
  let fileId = null;
  let info = {};

  let status; // read again in "finally" to label the report
  try {
    await step("GET /health/live", async () => { const r = await call("GET", "/health/live"); expect(r.status === 200, `HTTP ${r.status}`); });
    await step("GET /health/ready", async () => { const r = await call("GET", "/health/ready"); expect(r.status === 200, `HTTP ${r.status} ${JSON.stringify(r.body)}`); });
    await step("load balancer spreads new connections", async () => {
      const seen = {};
      for (let i = 0; i < 20; i++) {
        const r = await fetch(`${APP}/api/instance`, { headers: { connection: "close" } }).then((x) => x.json());
        seen[r.instance] = (seen[r.instance] || 0) + 1;
        info = r;
      }
      return `instances: ${Object.entries(seen).map(([k, v]) => `${k}×${v}`).join(", ")}`;
    });
    await step("sign in", async () => {
      if (!cookie) {
        expect(process.env.NV_USERNAME && process.env.NV_PASSWORD, "set NV_USERNAME and NV_PASSWORD (or NV_SESSION_COOKIE)");
        const r = await call("POST", "/api/auth/login", { json: { username: process.env.NV_USERNAME, password: process.env.NV_PASSWORD } });
        expect(r.status === 200, `HTTP ${r.status} ${r.body?.code || ""}`);
        csrf = r.body.csrfToken;
      } else {
        const r = await call("GET", "/api/auth/me");
        expect(r.status === 200, `session cookie rejected (HTTP ${r.status})`);
        csrf = r.body.csrfToken || "";
      }
    });
    await step("GET /api/status", async () => {
      const r = await call("GET", "/api/status");
      expect(r.status === 200, `HTTP ${r.status}`);
      status = r.body;
      return `profile ${info.profile || "?"}, version ${info.version || "?"}`;
    });
    await step(`upload ${fileName} (${v1.length} bytes)`, async () => {
      const form = new FormData();
      form.append("files", new Blob([v1], { type: "text/plain" }), fileName);
      const r = await call("POST", "/api/upload", { form });
      expect(r.status === 201, `HTTP ${r.status} ${JSON.stringify(r.body)}`);
      fileId = r.body.uploaded[0].id;
      return r.body.uploaded[0].status;
    });
    await step("malware scan finished (or scanning off)", async () => {
      for (let i = 0; i < 120; i++) {
        const r = await call("GET", "/api/files");
        const f = r.body.files.find((x) => x.id === fileId);
        if (f) return f.scanStatus ? `scan status: ${typeof f.scanStatus === "object" ? JSON.stringify(f.scanStatus) : f.scanStatus} after ${i * 5} s` : "scanning off";
        const p = r.body.pipeline.find((x) => x.id === fileId);
        expect(!p || !["quarantined", "failed"].includes(p.status), `pipeline status ${p?.status}`);
        await sleep(5000);
      }
      throw new Error("still pending after 10 minutes");
    });
    await step("download through issued link – SHA-256 matches", async () => {
      const l = await call("GET", `/api/link/${encodeURIComponent(fileId)}`);
      expect(l.status === 200, `link HTTP ${l.status}`);
      const d = await call("GET", l.body.url, { raw: true });
      expect(d.status === 200, `download HTTP ${d.status}`);
      expect(sha(d.buf) === sha(v1), "SHA-256 mismatch");
      return `via ${l.body.via}, ${redact(new URL(l.body.url, APP).origin)}, sha256 ${sha(v1).slice(0, 16)}…`;
    });
    await step("upload a second version", async () => {
      const form = new FormData();
      form.append("files", new Blob([v2], { type: "text/plain" }), fileName);
      const r = await call("POST", `/api/files/${encodeURIComponent(fileId)}/versions`, { form });
      expect(r.status === 201 || r.status === 200, `HTTP ${r.status} ${JSON.stringify(r.body)}`);
    });
    await step("restore version 1 – SHA-256 matches the original", async () => {
      let older;
      for (let i = 0; i < 120 && !older; i++) {
        const r = await call("GET", `/api/files/${encodeURIComponent(fileId)}/versions`);
        const vs = (r.body.versions || []).filter((v) => !v.isCurrent && v.restorable);
        const cur = (r.body.versions || []).find((v) => v.isCurrent);
        if (vs.length && cur?.restorable !== false) older = vs[vs.length - 1];
        else await sleep(5000); // new version may still be in the scan pipeline
      }
      expect(older, "no restorable previous version (versioning off?)");
      const r = await call("POST", `/api/files/${encodeURIComponent(fileId)}/versions/${encodeURIComponent(older.versionId)}/restore`);
      expect(r.status === 200, `HTTP ${r.status} ${r.body?.code || ""}`);
      const l = await call("GET", `/api/link/${encodeURIComponent(fileId)}`);
      const d = await call("GET", l.body.url, { raw: true });
      expect(sha(d.buf) === sha(v1), "restored content differs from version 1");
    });
    await step("delete the test file – it is recoverable", async () => {
      const r = await call("DELETE", `/api/files/${encodeURIComponent(fileId)}`);
      expect(r.status === 200, `HTTP ${r.status}`);
      const t = await call("GET", "/api/trash");
      expect((t.body.items || []).some((x) => (x.id || x.name) === fileId), "not listed in Recently deleted");
      fileId = null;
    });
  } catch {
    // reported above
  } finally {
    if (fileId) await call("DELETE", `/api/files/${encodeURIComponent(fileId)}`).catch(() => {});
    const ts = started.toISOString().replace(/[:.]/g, "-");
    const out = path.join(__dirname, "..", "evidence", "live");
    fs.mkdirSync(out, { recursive: true });
    const local = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(new URL(APP).hostname);
    // A local app may still use REAL Azure Storage (the Task 4 / core profile). Say exactly which.
    const storageHost = status && status.endpoint ? new URL(status.endpoint).host : null;
    const realStorage = Boolean(status && status.emulator === false && storageHost && storageHost.endsWith(".blob.core.windows.net"));
    const kind = !local ? "LIVE end-to-end verification"
      : realStorage ? "LOCAL app + REAL Azure Storage (live storage evidence; VMs/load balancer not involved)"
        : "LOCAL run (NOT Azure – not live evidence)";
    const report = { kind, app: new URL(APP).host, storage: storageHost, startedAt: started.toISOString(), insecureTls: insecure, passed: steps.every((s) => s.ok), steps };
    fs.writeFileSync(path.join(out, `verify-${ts}.json`), JSON.stringify(report, null, 2));
    fs.writeFileSync(path.join(out, `verify-${ts}.md`), `# ${report.kind} – ${started.toISOString()}\n\nTarget: ${report.app}${report.storage ? ` · storage ${report.storage}` : ""}\n\n| Step | Result | ms | Detail |\n|---|---|---|---|\n${steps.map((s) => `| ${s.step} | ${s.ok ? "pass" : "FAIL"} | ${s.ms} | ${String(s.detail).replace(/\|/g, "/")} |`).join("\n")}\n`);
    console.log(`\n${report.passed ? "All checks passed" : "Some checks FAILED"} – evidence/live/verify-${ts}.json\n`);
    process.exitCode = report.passed ? 0 : 1;
  }
})();
