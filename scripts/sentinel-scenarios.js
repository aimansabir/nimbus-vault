#!/usr/bin/env node
// Triggers the Sentinel detection scenarios against the DEPLOYED app, using only
// its own test files (names start with "nv-scenario-"). Nothing else is touched.
//
//   node scripts/sentinel-scenarios.js --url https://<lb-dns-name> [--insecure] [--only failed,downloads,deletion,storage]
//
// Asks for the nvadmin password (hidden; or set NV_PASSWORD). The password is
// never printed or saved. Every request is timestamped in
// evidence/live/sentinel/scenarios-<time>.json so the delay until each Sentinel
// incident can be measured (scripts/sentinel-incidents.ps1).
//
// Scenarios (thresholds = DEMO profile in infra/modules/sentinel.bicep):
//   failed    7 failed sign-ins for a NON-EXISTENT user from this IP (> 5)
//   downloads 18 download links for one test file by nvadmin (> 15)
//   deletion  10 test files uploaded and deleted by nvadmin (> 8; recoverable)
//   storage   14 anonymous requests straight to Blob Storage (> 10; refused)
//   malware   upload the EICAR anti-virus TEST string (harmless, not malware),
//             built in memory only - never written to disk - and wait until
//             Defender's verdict moves it to quarantine
// "Unexpected auth method" needs the account key and is triggered separately
// (DEMO_GUIDE.md).
"use strict";

const fs = require("fs");
const path = require("path");
const readline = require("readline");
const crypto = require("crypto");

const argv = process.argv.slice(2);
const opt = (k, d) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : d; };
const APP = String(opt("url", process.env.APP_URL || "")).replace(/\/+$/, "");
if (!/^https?:\/\//.test(APP)) { console.error("Usage: node scripts/sentinel-scenarios.js --url https://<app> [--insecure]"); process.exit(2); }
if (argv.includes("--insecure")) process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0"; // self-signed demo certificate only
const ONLY = String(opt("only", "failed,downloads,deletion,storage")).split(","); // add ",malware" for the EICAR test
const USER = opt("user", "nvadmin");
const COOKIE_NAME = APP.startsWith("https://") ? "__Host-nv_sid" : "nv_sid";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let cookie = "";
let csrf = "";
async function call(method, p, { json, form } = {}) {
  const headers = {};
  if (cookie) headers.cookie = cookie;
  if (csrf && method !== "GET") headers["x-csrf-token"] = csrf;
  let body;
  if (json !== undefined) { headers["content-type"] = "application/json"; body = JSON.stringify(json); }
  if (form) body = form;
  const res = await fetch(APP + p, { method, headers, body, redirect: "manual" });
  for (const c of res.headers.getSetCookie?.() || []) if (c.startsWith(`${COOKIE_NAME}=`)) cookie = c.split(";")[0];
  const type = res.headers.get("content-type") || "";
  return { status: res.status, body: type.includes("json") ? await res.json() : await res.text() };
}

function askHidden(q) {
  if (process.env.NV_PASSWORD) return Promise.resolve(process.env.NV_PASSWORD);
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    // Mute EVERYTHING after the prompt is written: readline redraws the whole line
    // (prompt + typed text) on a paste, so filtering by 'contains the prompt' leaked it.
    let muted = false;
    rl._writeToOutput = (s) => { if (!muted) rl.output.write(s); };
    rl.question(q, (a) => { rl.close(); process.stdout.write("\n"); resolve(a); });
    muted = true;
  });
}

const log = [];
const mark = (scenario, what, extra = {}) => { const e = { at: new Date().toISOString(), scenario, what, ...extra }; log.push(e); console.log(`  ${e.at}  ${scenario}: ${what}`); };

async function upload(name, text) {
  const form = new FormData();
  form.append("files", new Blob([text], { type: "text/plain" }), name);
  const r = await call("POST", "/api/upload", { form });
  if (r.status !== 201) throw new Error(`upload ${name}: HTTP ${r.status}`);
  return r.body.uploaded[0].id;
}
async function waitAvailable(id) { // with malware scanning on, a file is usable after its scan
  for (let i = 0; i < 60; i++) {
    const r = await call("GET", "/api/files");
    if ((r.body.files || []).some((f) => f.id === id)) return true;
    await sleep(5000);
  }
  throw new Error("test file not available after 5 minutes (scan pending?)");
}

(async () => {
  console.log(`\nNimbus Vault - Sentinel scenarios against ${APP}\n`);
  const stamp = Date.now();

  if (ONLY.includes("failed")) {
    const attacker = `nv-scenario-attacker-${stamp}`; // does not exist: no real account is locked
    for (let i = 0; i < 7; i++) {
      const r = await call("POST", "/api/auth/login", { json: { username: attacker, password: crypto.randomBytes(12).toString("hex") } });
      if (r.status !== 401) throw new Error(`failed sign-in expected 401, got ${r.status}`);
    }
    mark("failed", "7 failed sign-ins (HTTP 401)", { user: `local:${attacker}` });
  }

  if (ONLY.some((s) => ["downloads", "deletion", "storage", "malware"].includes(s))) {
    // The admin is used ONLY to create a throwaway test user. The scenarios run
    // as that user, so the automatic SOAR restriction hits the test user and
    // never the administrator. Its random password exists only in memory.
    const pw = await askHidden(`Password for ${USER} (hidden): `);
    const r = await call("POST", "/api/auth/login", { json: { username: USER, password: pw } });
    if (r.status !== 200) throw new Error(`sign-in as ${USER} failed: HTTP ${r.status}`);
    csrf = r.body.csrfToken;
    const testUser = `nv-scenario-user-${stamp}`;
    const testPw = crypto.randomBytes(18).toString("base64url");
    const c = await call("POST", "/api/admin/users", { json: { username: testUser, password: testPw, roles: ["user"], displayName: "Sentinel test user" } });
    if (c.status !== 201 && c.status !== 200) throw new Error(`could not create the test user: HTTP ${c.status} ${JSON.stringify(c.body)}`);
    await call("POST", "/api/auth/logout");
    cookie = ""; csrf = "";
    const t = await call("POST", "/api/auth/login", { json: { username: testUser, password: testPw } });
    if (t.status !== 200) throw new Error(`sign-in as the test user failed: HTTP ${t.status}`);
    csrf = t.body.csrfToken;
    mark("session", `created and signed in as test user ${testUser} (role: user)`, { user: `local:${testUser}` });
  }

  if (ONLY.includes("downloads")) {
    const id = await upload(`nv-scenario-downloads-${stamp}.txt`, `Sentinel downloads scenario ${stamp}\n`);
    await waitAvailable(id);
    for (let i = 0; i < 18; i++) {
      const l = await call("GET", `/api/link/${encodeURIComponent(id)}`);
      if (l.status !== 200) throw new Error(`download link: HTTP ${l.status}`);
    }
    mark("downloads", "18 download links issued for one file", { file: id });
  }

  if (ONLY.includes("deletion")) {
    const ids = [];
    for (let i = 0; i < 10; i++) ids.push(await upload(`nv-scenario-delete-${stamp}-${i}.txt`, `Sentinel deletion scenario ${stamp} #${i}\n`));
    for (const id of ids) await waitAvailable(id);
    for (const id of ids) {
      const d = await call("DELETE", `/api/files/${encodeURIComponent(id)}`);
      if (d.status !== 200) throw new Error(`delete: HTTP ${d.status}`);
    }
    mark("deletion", "10 test files deleted (recoverable from Recently deleted)", { files: ids.length });
  }

  if (ONLY.includes("storage")) {
    const s = await call("GET", "/api/status");
    const endpoint = s.body && s.body.endpoint; // https://<account>.blob.core.windows.net/<container>
    if (!endpoint) throw new Error("could not read the storage endpoint from /api/status");
    const codes = {};
    for (let i = 0; i < 14; i++) {
      const res = await fetch(`${endpoint}/nv-scenario-probe-${stamp}-${i}.txt`); // anonymous: no credentials at all
      codes[res.status] = (codes[res.status] || 0) + 1;
    }
    if (codes[200]) throw new Error("an anonymous request SUCCEEDED - the container is not private!");
    mark("storage", `14 anonymous requests to Blob Storage refused (${JSON.stringify(codes)})`);
  }

  if (ONLY.includes("malware")) {
    // The standard EICAR test string, assembled here so it exists only in memory
    // (stored reversed so this source file does not itself look like a test virus).
    const eicar = Buffer.from(["*H+H$!ELIF-TSET-SURIVITNA-DRADNATS-RACIE$}7)CC7)^P(45XZP\\4[PA@%P!O5X"].join("").split("").reverse().join(""));
    if (crypto.createHash("sha256").update(eicar).digest("hex").slice(0, 8) !== "275a021b") throw new Error("EICAR string assembled wrongly");
    const name = `nv-scenario-eicar-${stamp}.txt`;
    const form = new FormData();
    form.append("files", new Blob([eicar], { type: "text/plain" }), name);
    const up = await call("POST", "/api/upload", { form });
    if (up.status !== 201) throw new Error(`EICAR upload: HTTP ${up.status}`);
    const id = up.body.uploaded[0].id;
    mark("malware", `EICAR test string uploaded as ${name} (status: ${up.body.uploaded[0].status})`, { file: id });
    let verdict = "";
    for (let i = 0; i < 60 && !verdict; i++) { // up to 10 minutes
      await sleep(10000);
      const r = await call("GET", "/api/files");
      const p = (r.body.pipeline || []).find((x) => x.id === id);
      if (p && p.status === "quarantined") verdict = `QUARANTINED after ~${(i + 1) * 10} s (${JSON.stringify(p.scanResult || p.threats || "")})`;
      else if ((r.body.files || []).some((f) => f.id === id)) verdict = "NOT QUARANTINED - the file became downloadable!";
    }
    mark("malware", verdict || "no verdict after 10 minutes (scan still pending)");
  }

  const out = path.join(__dirname, "..", "evidence", "live", "sentinel");
  fs.mkdirSync(out, { recursive: true });
  const file = path.join(out, `scenarios-${new Date(stamp).toISOString().replace(/[:.]/g, "-")}.json`);
  fs.writeFileSync(file, JSON.stringify({ app: new URL(APP).host, triggered: log }, null, 2));
  console.log(`\nDone. Timestamps saved to ${path.relative(process.cwd(), file)}`);
  console.log("Incidents usually appear 5-20 minutes later (rules run every 5 minutes; logs need 2-5 minutes to arrive).\n");
})().catch((err) => { console.error(`\n❌ ${err.message}\n`); process.exit(1); });
