#!/usr/bin/env node
// LIVE security + data audit of a DEPLOYED Nimbus Vault, through the load balancer.
//
//   node scripts/live-audit.js --url https://<lb dns> [--rg <resource group>] [--insecure] [--no-expiry-wait]
//
// You type the admin password once (hidden; kept in memory only). The admin
// session is used ONLY to create three throwaway accounts with random
// in-memory passwords and to suspend them again at the end:
//   audit-owner-<stamp> (user), audit-other-<stamp> (user), audit-analyst-<stamp> (analyst)
// Only their own files are touched. Existing users and files are never read or changed.
//
// What it proves (each result is a real HTTP status / hash from Azure):
//   A. TLS certificate and load balancer spread
//   B. Blob Storage + SAS: read-only, HTTPS-only, user delegation (signed by the
//      VMs' managed identity, no account key), signature tamper -> 403,
//      write -> 403, anonymous -> refused, and EXPIRY (waits ~16 min; skip
//      with --no-expiry-wait)
//   C. Ownership: another user cannot list, read, link, version or delete the file
//   D. Roles: user / analyst / anonymous against admin, security and upload APIs; CSRF
//   E. Shared sessions: one sign-in works on BOTH VMs; sign-out revokes it on both
//   F. Integrity, versioning and recovery: client SHA-256 = server SHA-256,
//      new version -> restore v1 -> same hash, delete -> recover -> same hash
//   G. Malware -> Sentinel -> Logic App -> app, end to end: a 4th throwaway
//      account (audit-malware-<stamp>) uploads the EICAR TEST string (built in
//      memory, harmless) at the start. While the rest runs, Defender quarantines
//      it, Sentinel raises a High incident and the playbook restricts the
//      account and requests its suspension. At the end the script checks the
//      restriction works, approves the suspension as admin, and checks the
//      account is locked out. (--no-soar skips G.)
// Output: evidence/live/audit-<ts>.json + .md. Link URLs, signatures, cookies
// and passwords are never printed or saved (the SAS's skoid, an object ID, is).
"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const http = require("http");
const https = require("https");
const tls = require("tls");
const readline = require("readline");
const { spawnSync } = require("child_process");

const argv = process.argv.slice(2);
const opt = (k, d) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : d; };
const APP = String(opt("url", "")).replace(/\/+$/, "");
const RG = opt("rg", "");
const ADMIN = opt("admin", "nvadmin");
const INSECURE = argv.includes("--insecure");
const WAIT_EXPIRY = !argv.includes("--no-expiry-wait");
const SOAR = !argv.includes("--no-soar");
const LOCAL = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(APP); // script self-test only: no TLS / LB checks
if (!/^https:\/\//.test(APP) && !LOCAL) { console.error("Usage: node scripts/live-audit.js --url https://<app> [--rg <resource group>] [--insecure] [--no-expiry-wait]"); process.exit(2); }
if (INSECURE) process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0"; // only while the certificate is self-signed
const COOKIE = LOCAL ? "nv_sid" : "__Host-nv_sid";
const HOST = new URL(APP).hostname;
const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const enc = encodeURIComponent;

// ---------- HTTP helpers ----------
function newSession(name) { return { name, cookie: "", csrf: "" }; }
async function call(s, method, p, { json, form, raw, noCsrf } = {}) {
  const url = p.startsWith("http") ? p : APP + p;
  const same = new URL(url).origin === new URL(APP).origin; // never send the session to Blob Storage
  const headers = {};
  if (s?.cookie && same) headers.cookie = s.cookie;
  if (s?.csrf && same && method !== "GET" && !noCsrf) headers["x-csrf-token"] = s.csrf;
  let body;
  if (json !== undefined) { headers["content-type"] = "application/json"; body = JSON.stringify(json); }
  if (form) body = form;
  const res = await fetch(url, { method, headers, body, redirect: "manual" });
  if (s && same) for (const c of res.headers.getSetCookie?.() || []) if (c.startsWith(`${COOKIE}=`)) s.cookie = c.split(";")[0];
  if (raw) return { status: res.status, buf: Buffer.from(await res.arrayBuffer()) };
  const type = res.headers.get("content-type") || "";
  return { status: res.status, body: type.includes("json") ? await res.json() : await res.text() };
}
// A NEW TCP connection per request, so the load balancer may pick either VM.
function freshGet(p, cookie) {
  return new Promise((resolve, reject) => {
    const req = (LOCAL ? http : https).get(APP + p, { agent: false, rejectUnauthorized: !INSECURE, headers: cookie ? { cookie } : {}, timeout: 10_000 }, (res) => {
      res.resume();
      res.on("end", () => resolve({ status: res.statusCode, instance: res.headers["x-nimbus-instance"] || "?" }));
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", reject);
  });
}
async function login(name, password) {
  const s = newSession(name);
  const r = await call(s, "POST", "/api/auth/login", { json: { username: name, password } });
  if (r.status !== 200) throw new Error(`sign-in as ${name} failed (HTTP ${r.status})`);
  s.csrf = r.body.csrfToken;
  return s;
}
function askHidden(q) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    let muted = false;
    rl._writeToOutput = (x) => { if (!muted) rl.output.write(x); };
    rl.question(q, (a) => { rl.close(); process.stdout.write("\n"); resolve(a); });
    muted = true;
  });
}
const az = (args) => { const r = spawnSync("az", args, { shell: true, encoding: "utf8" }); return r.status === 0 ? r.stdout.trim() : null; };

// ---------- result recording ----------
const results = [];
let section = "";
async function check(name, fn) {
  const t0 = Date.now();
  try {
    const detail = (await fn()) || "";
    results.push({ section, check: name, ok: true, detail, ms: Date.now() - t0 });
    console.log(`  ✅ ${name}${detail ? ` - ${detail}` : ""}`);
  } catch (err) {
    results.push({ section, check: name, ok: false, detail: err.message, ms: Date.now() - t0 });
    console.log(`  ❌ ${name}: ${err.message}`);
  }
}
const expect = (cond, msg) => { if (!cond) throw new Error(msg); };
const expectStatus = (r, allowed, what) => { expect(allowed.includes(r.status), `${what}: HTTP ${r.status}, expected ${allowed.join(" or ")}`); return `HTTP ${r.status}`; };
const head = (t) => { section = t; console.log(`\n${t}`); };

(async () => {
  console.log(`\nNimbus Vault - live audit of ${APP}\n`);
  // NV_AUDIT_ADMIN_PASSWORD exists only for the local self-test against the test server.
  const adminPw = LOCAL && process.env.NV_AUDIT_ADMIN_PASSWORD ? process.env.NV_AUDIT_ADMIN_PASSWORD : await askHidden(`Password for ${ADMIN} (hidden): `);
  const stamp = Date.now();
  const started = new Date();
  const names = { owner: `audit-owner-${stamp}`, other: `audit-other-${stamp}`, analyst: `audit-analyst-${stamp}`, ...(SOAR ? { malware: `audit-malware-${stamp}` } : {}) };
  const pw = Object.fromEntries(Object.keys(names).map((k) => [k, crypto.randomBytes(18).toString("base64url")])); // memory only
  let owner, other, analyst, mal, malFile = null, fileId = null, sasUrl = null, sasExpiry = null, eicarAt = null;
  const v1 = Buffer.from(`Nimbus Vault live audit ${started.toISOString()}\n${crypto.randomBytes(96 * 1024).toString("hex")}\n`);
  const v2 = Buffer.from(v1.toString().replace("live audit", "live audit v2"));
  const fileName = `audit-${stamp}.txt`;

  try {
    // ---------- setup ----------
    head("Setup (admin creates three throwaway accounts)");
    await check("create audit accounts", async () => {
      const a = await login(ADMIN, adminPw);
      for (const [k, role] of [["owner", "user"], ["other", "user"], ["analyst", "analyst"], ...(SOAR ? [["malware", "user"]] : [])]) {
        const r = await call(a, "POST", "/api/admin/users", { json: { username: names[k], password: pw[k], roles: [role], displayName: `Live audit ${k}` } });
        expect(r.status === 201, `create ${names[k]}: HTTP ${r.status}`);
      }
      await call(a, "POST", "/api/auth/logout");
      return Object.values(names).join(", ");
    });
    owner = await login(names.owner, pw.owner);
    other = await login(names.other, pw.other);
    analyst = await login(names.analyst, pw.analyst);

    if (SOAR) {
      head("G. (start) EICAR test upload - the incident chain runs while the other checks do");
      await check(`${names.malware} uploads the EICAR test string`, async () => {
        // Standard anti-virus TEST string, assembled only in memory, stored reversed in this file.
        const eicar = Buffer.from("*H+H$!ELIF-TSET-SURIVITNA-DRADNATS-RACIE$}7)CC7)^P(45XZP\\4[PA@%P!O5X".split("").reverse().join(""));
        expect(sha(eicar).slice(0, 8) === "275a021b", "EICAR string assembled wrongly");
        mal = await login(names.malware, pw.malware);
        // A clean file first, so the restriction can later be tested on it.
        const clean = new FormData();
        clean.append("files", new Blob([Buffer.from(`clean file ${stamp}`)], { type: "text/plain" }), `audit-mal-clean-${stamp}.txt`);
        const c = await call(mal, "POST", "/api/upload", { form: clean });
        expect(c.status === 201, `clean upload HTTP ${c.status}`);
        malFile = c.body.uploaded[0].id;
        const form = new FormData();
        form.append("files", new Blob([eicar], { type: "text/plain" }), `audit-eicar-${stamp}.txt`);
        const r = await call(mal, "POST", "/api/upload", { form });
        expect(r.status === 201, `HTTP ${r.status}`);
        eicarAt = Date.now();
        return `uploaded at ${new Date(eicarAt).toISOString().slice(11, 19)} UTC (status ${r.body.uploaded[0].status})`;
      });
    }

    // ---------- A ----------
    head("A. TLS and load balancer");
    if (!LOCAL) {
    await check("TLS certificate", () => new Promise((resolve, reject) => {
      const sock = tls.connect({ host: HOST, port: 443, servername: HOST, rejectUnauthorized: false }, () => {
        const c = sock.getPeerCertificate();
        const trusted = sock.authorized;
        sock.end();
        resolve(`CN=${c.subject?.CN}, issuer=${c.issuer?.CN || c.issuer?.O}, valid to ${new Date(c.valid_to).toISOString().slice(0, 10)}, browser-trusted: ${trusted ? "YES" : `NO (${sock.authorizationError})`}`);
      });
      sock.on("error", reject);
    }));
    await check("HTTP (port 80) redirects to HTTPS", async () => {
      const r = await fetch(`http://${HOST}/`, { redirect: "manual" });
      expect([301, 308].includes(r.status) && (r.headers.get("location") || "").startsWith("https://"), `HTTP ${r.status}`);
      return `HTTP ${r.status} -> https`;
    });
    await check("load balancer spreads new connections over both VMs", async () => {
      const seen = {};
      for (let i = 0; i < 24; i++) { const r = await freshGet("/api/instance"); seen[r.instance] = (seen[r.instance] || 0) + 1; }
      expect(Object.keys(seen).length >= 2, `only ${Object.keys(seen).join(", ")}`);
      return Object.entries(seen).map(([k, v]) => `${k}×${v}`).join(", ");
    });
    }

    // ---------- B ----------
    head("B. Blob Storage, SAS and managed identity");
    await check("storage credential used by the app", async () => {
      const r = await call(owner, "GET", "/api/status");
      expect(r.status === 200, `HTTP ${r.status}`);
      return `${r.body.storageAuth || "?"}; endpoint ${r.body.endpoint ? new URL(r.body.endpoint).host : "?"}`;
    });
    await check(`upload ${fileName} (${v1.length} bytes) as ${names.owner}`, async () => {
      const form = new FormData();
      form.append("files", new Blob([v1], { type: "text/plain" }), fileName);
      const r = await call(owner, "POST", "/api/upload", { form });
      expect(r.status === 201, `HTTP ${r.status}`);
      fileId = r.body.uploaded[0].id;
      return `status ${r.body.uploaded[0].status}`;
    });
    await check("malware scan released the file; server SHA-256 = client SHA-256", async () => {
      for (let i = 0; i < 60; i++) {
        const r = await call(owner, "GET", "/api/files");
        const f = (r.body.files || []).find((x) => x.id === fileId);
        if (f && f.processing?.sha256) {
          expect(f.processing.sha256 === sha(v1), `server ${f.processing.sha256.slice(0, 12)}… vs client ${sha(v1).slice(0, 12)}…`);
          return `released after ~${i * 5} s; sha256 ${sha(v1).slice(0, 16)}… matches`;
        }
        const p = (r.body.pipeline || []).find((x) => x.id === fileId);
        expect(!p || !["quarantined", "failed"].includes(p.status), `pipeline status ${p?.status}`);
        await sleep(5000);
      }
      throw new Error("not released / not hashed within 5 minutes");
    });
    await check("SAS link: read-only, HTTPS-only, user delegation, expiry as configured", async () => {
      const r = await call(owner, "GET", `/api/link/${enc(fileId)}`);
      expect(r.status === 200, `HTTP ${r.status}`);
      expect(r.body.via === "sas", `served via ${r.body.via} (proxy mode - no SAS to check)`);
      const u = new URL(r.body.url);
      const q = u.searchParams;
      sasUrl = r.body.url; sasExpiry = Date.parse(q.get("se"));
      expect(LOCAL || u.hostname.endsWith(".blob.core.windows.net"), `host ${u.hostname}`);
      expect(q.get("sp") === "r", `permissions sp=${q.get("sp")}`);
      expect(LOCAL || q.get("spr") === "https", `protocol spr=${q.get("spr")}`);
      expect(LOCAL || q.get("skoid"), "no skoid: not a user delegation SAS");
      const minutes = (sasExpiry - Date.now()) / 60000;
      expect(Math.abs(minutes - r.body.minutes) < 2, `expires in ${minutes.toFixed(1)} min, configured ${r.body.minutes}`);
      let identity = "";
      if (RG) {
        const pid = az(["identity", "show", "-g", RG, "-n", "id-nimbus-app", "--query", "principalId", "-o", "tsv"]);
        expect(pid && pid === q.get("skoid"), `signed by ${q.get("skoid")}, app identity is ${pid}`);
        identity = " = id-nimbus-app (managed identity)";
      }
      return `host ${u.hostname}, sp=${q.get("sp")}, spr=${q.get("spr")}, expires in ${minutes.toFixed(1)} min, signed by object ${q.get("skoid")}${identity}`;
    });
    await check("download through the SAS link - SHA-256 matches", async () => {
      const d = await call(null, "GET", sasUrl, { raw: true });
      expect(d.status === 200, `HTTP ${d.status}`);
      expect(sha(d.buf) === sha(v1), "hash mismatch");
      return "HTTP 200, hash matches";
    });
    await check("tampered SAS signature is refused by Azure", async () => {
      const u = new URL(sasUrl);
      const sig = u.searchParams.get("sig");
      u.searchParams.set("sig", (sig[0] === "A" ? "B" : "A") + sig.slice(1));
      return expectStatus(await call(null, "GET", u.toString(), { raw: true }), [403], "tampered link");
    });
    await check("writing through the read-only SAS is refused", async () => {
      const r = await fetch(sasUrl, { method: "PUT", headers: { "x-ms-blob-type": "BlockBlob", "content-type": "text/plain" }, body: "overwrite attempt" });
      return expectStatus({ status: r.status }, [403], "PUT with read SAS");
    });
    await check("the same blob without a SAS (anonymous) is refused", async () => {
      const u = new URL(sasUrl); u.search = "";
      const r = await call(null, "GET", u.toString(), { raw: true });
      expect(r.status !== 200, "anonymous read succeeded!");
      return `HTTP ${r.status}`;
    });

    // ---------- C ----------
    head(`C. Ownership (${names.other} tries ${names.owner}'s file)`);
    await check("not in the other user's file list", async () => {
      const r = await call(other, "GET", "/api/files");
      expect(r.status === 200, `HTTP ${r.status}`);
      expect(!(r.body.files || []).some((f) => f.id === fileId), "visible to another user!");
      return `${(r.body.files || []).length} files listed, none of them the owner's`;
    });
    for (const [what, method, p] of [
      ["details", "GET", `/api/files/${enc(fileId)}/details`],
      ["download link", "GET", `/api/link/${enc(fileId)}`],
      ["content", "GET", `/api/files/${enc(fileId)}/content`],
      ["versions", "GET", `/api/files/${enc(fileId)}/versions`],
      ["delete", "DELETE", `/api/files/${enc(fileId)}`],
    ]) await check(`other user: ${what} refused`, async () => expectStatus(await call(other, method, p), [403, 404], what));
    await check("owner's file is unchanged afterwards", async () => {
      const r = await call(owner, "GET", "/api/files");
      expect((r.body.files || []).some((f) => f.id === fileId), "file gone");
      return "still listed";
    });

    // ---------- D ----------
    head("D. Role-based authorization");
    const matrix = [
      ["anonymous", null, "GET", "/api/files", [401]],
      ["anonymous", null, "GET", "/api/admin/users", [401]],
      ["user", other, "GET", "/api/admin/users", [403]],
      ["user", other, "GET", "/api/infra", [403]],
      ["user", other, "GET", "/api/security/incidents", [403]],
      ["user", other, "POST", "/api/security/actions/x/decision", [403]],
      ["user", other, "PUT", `/api/admin/users/${enc(`local:${names.other}`)}/status`, [403]],
      ["analyst", analyst, "GET", "/api/security/incidents", [200]],
      ["analyst", analyst, "GET", "/api/infra", [200]],
      ["analyst", analyst, "GET", "/api/admin/users", [403]],
      ["analyst", analyst, "POST", "/api/security/actions/x/decision", [403]],
    ];
    for (const [role, s, method, p, allowed] of matrix) {
      await check(`${role}: ${method} ${p.replace(/audit-[a-z]+-\d+/, "<self>")} -> ${allowed.join("/")}`, async () => expectStatus(await call(s, method, p, method === "GET" ? {} : { json: {} }), allowed, p));
    }
    await check("analyst: upload refused (no files.own)", async () => {
      const form = new FormData();
      form.append("files", new Blob([Buffer.from("analyst upload attempt")], { type: "text/plain" }), `audit-analyst-${stamp}.txt`);
      return expectStatus(await call(analyst, "POST", "/api/upload", { form }), [403], "analyst upload");
    });
    await check("CSRF: owner's delete WITHOUT the CSRF token is refused", async () => {
      const r = await call(owner, "DELETE", `/api/files/${enc(fileId)}`, { noCsrf: true });
      const still = (await call(owner, "GET", "/api/files")).body.files.some((f) => f.id === fileId);
      expect(still, "file was deleted!");
      return expectStatus(r, [403], "delete without CSRF token");
    });

    // ---------- E ----------
    head("E. Shared sessions across both VMs");
    await check("one sign-in is valid on both VMs (new connection per request)", async () => {
      const seen = {};
      for (let i = 0; i < 24; i++) {
        const r = await freshGet("/api/auth/me", owner.cookie);
        expect(r.status === 200, `HTTP ${r.status} from ${r.instance}`);
        seen[r.instance] = (seen[r.instance] || 0) + 1;
      }
      expect(LOCAL || Object.keys(seen).length >= 2, `only ${Object.keys(seen).join(", ")} answered`);
      return `HTTP 200 from ${Object.entries(seen).map(([k, v]) => `${k}×${v}`).join(", ")}`;
    });

    // ---------- F ----------
    head("F. Integrity, versioning and recovery");
    await check("upload version 2 of the file", async () => {
      const form = new FormData();
      form.append("files", new Blob([v2], { type: "text/plain" }), fileName);
      const r = await call(owner, "POST", `/api/files/${enc(fileId)}/versions`, { form });
      expect([200, 201].includes(r.status), `HTTP ${r.status}`);
      return `HTTP ${r.status}`;
    });
    await check("blob versioning keeps version 1; restoring it gives the original SHA-256", async () => {
      let older, count = 0;
      for (let i = 0; i < 60 && !older; i++) {
        const r = await call(owner, "GET", `/api/files/${enc(fileId)}/versions`);
        const vs = r.body.versions || [];
        count = vs.length;
        const cur = vs.find((v) => v.isCurrent);
        const prev = vs.filter((v) => !v.isCurrent && v.restorable);
        if (prev.length && cur?.restorable !== false) older = prev[prev.length - 1]; else await sleep(5000);
      }
      expect(older, "no restorable previous version");
      const r = await call(owner, "POST", `/api/files/${enc(fileId)}/versions/${enc(older.versionId)}/restore`);
      expect(r.status === 200, `restore HTTP ${r.status}`);
      const l = await call(owner, "GET", `/api/link/${enc(fileId)}`);
      const d = await call(null, "GET", l.body.url, { raw: true });
      expect(sha(d.buf) === sha(v1), "restored content differs from version 1");
      return `${count} versions listed; restored v1, hash matches`;
    });
    await check("delete -> listed in Recently deleted -> recover -> same SHA-256", async () => {
      expect((await call(owner, "DELETE", `/api/files/${enc(fileId)}`)).status === 200, "delete failed");
      const t = await call(owner, "GET", "/api/trash");
      const item = (t.body.items || []).find((x) => (x.id || x.name) === fileId);
      expect(item, "not in Recently deleted");
      const r = await call(owner, "POST", `/api/trash/${enc(item.id || item.name)}/recover`);
      expect(r.status === 200, `recover HTTP ${r.status}`);
      for (let i = 0; i < 12; i++) {
        const l = await call(owner, "GET", `/api/link/${enc(fileId)}`);
        if (l.status === 200) {
          const d = await call(null, "GET", l.body.url, { raw: true });
          expect(sha(d.buf) === sha(v1), "recovered content differs");
          return "recovered, hash matches";
        }
        await sleep(5000);
      }
      throw new Error("recovered file not downloadable");
    });

    // ---------- B (expiry) ----------
    if (WAIT_EXPIRY && sasUrl) {
      head("B. SAS expiry (waiting until the first link has expired)");
      const waitMs = Math.max(0, sasExpiry - Date.now() + 90_000);
      console.log(`  ... waiting ${Math.round(waitMs / 60000)} min (expiry ${new Date(sasExpiry).toISOString()} + 90 s clock-skew margin)`);
      await sleep(waitMs);
      await check("expired SAS link is refused by Azure", async () => expectStatus(await call(null, "GET", sasUrl, { raw: true }), [403], "expired link"));
    }

    if (SOAR && mal) {
      head("G. Malware -> Sentinel -> Logic App -> restriction -> admin approval");
      await check("Defender quarantined the EICAR upload", async () => {
        for (let i = 0; i < 24; i++) {
          const r = await call(mal, "GET", "/api/files");
          const q = (r.body.pipeline || []).find((x) => /audit-eicar-/.test(x.id || x.name || ""));
          if (q?.status === "quarantined") return `quarantined (${(q.threats || []).join(", ") || "threat recorded"})`;
          await sleep(5000);
        }
        throw new Error("not quarantined within 2 minutes");
      });
      const adm = await login(ADMIN, adminPw);
      const key = `local:${names.malware}`;
      let restrict, suspend;
      await check("playbook restricted the account and requested suspension (waits up to 25 min after upload)", async () => {
        while (Date.now() - eicarAt < 25 * 60_000) {
          const r = await call(adm, "GET", "/api/security/actions");
          const mine = (r.body.actions || []).filter((a) => a.user === key);
          restrict = mine.find((a) => a.action === "restrict" && a.status === "applied");
          suspend = mine.find((a) => a.action === "suspend" && a.status === "awaiting-approval");
          if (restrict && suspend) {
            return `incident ${suspend.incident || "?"} (${suspend.severity || "?"}): restrict applied at ${String(restrict.requestedAt).slice(11, 19)}, suspension awaiting approval - ${Math.round((Date.parse(suspend.requestedAt) - eicarAt) / 6000) / 10} min after the upload`;
          }
          await sleep(20_000);
        }
        throw new Error(`no playbook action for ${key} within 25 minutes`);
      });
      if (restrict && suspend) {
        // "restrict" blocks exfiltration (new links) and destruction (delete,
        // overwrite, restore). New uploads are still allowed - they are scanned.
        await check("restriction enforced: no new download link (LINKS_BLOCKED)", async () => {
          const r = await call(mal, "GET", `/api/link/${enc(malFile)}`);
          expect(r.status === 403 && r.body?.code === "LINKS_BLOCKED", `HTTP ${r.status} ${r.body?.code || ""}`);
          return `HTTP 403 ${r.body.code}`;
        });
        await check("restriction enforced: cannot delete own file (RESTRICTED)", async () => {
          const r = await call(mal, "DELETE", `/api/files/${enc(malFile)}`);
          expect(r.status === 403 && r.body?.code === "RESTRICTED", `HTTP ${r.status} ${r.body?.code || ""}`);
          return `HTTP 403 ${r.body.code}`;
        });
        await check("an analyst cannot approve the suspension", async () => expectStatus(await call(analyst, "POST", `/api/security/actions/${enc(suspend.id)}/decision`, { json: { decision: "approve" } }), [403], "analyst approval"));
        await check("admin approves the suspension; the account is locked out", async () => {
          const r = await call(adm, "POST", `/api/security/actions/${enc(suspend.id)}/decision`, { json: { decision: "approve", note: "live audit" } });
          expect(r.status === 200, `approve HTTP ${r.status}`);
          const me = await call(mal, "GET", "/api/auth/me");
          expect([401, 403].includes(me.status), `existing session still works (HTTP ${me.status})`);
          const again = await call(newSession("x"), "POST", "/api/auth/login", { json: { username: names.malware, password: pw.malware } });
          expect(again.status !== 200, "suspended account could sign in");
          return `approved -> existing session HTTP ${me.status}, new sign-in HTTP ${again.status}`;
        });
      }
      await call(adm, "POST", "/api/auth/logout");
    }

    head("E. Sign-out");
    await check("sign-out revokes the session on BOTH VMs", async () => {
      const cookie = owner.cookie;
      expect((await call(owner, "POST", "/api/auth/logout")).status < 400, "logout failed");
      const seen = {};
      for (let i = 0; i < 16; i++) {
        const r = await freshGet("/api/auth/me", cookie);
        expect(r.status === 401, `old cookie still accepted by ${r.instance} (HTTP ${r.status})`);
        seen[r.instance] = (seen[r.instance] || 0) + 1;
      }
      return `HTTP 401 from ${Object.entries(seen).map(([k, v]) => `${k}×${v}`).join(", ")}`;
    });
  } finally {
    // ---------- cleanup ----------
    head("Cleanup");
    await check("delete the audit file and suspend the audit accounts", async () => {
      if (fileId && owner?.cookie) await call(owner, "DELETE", `/api/files/${enc(fileId)}`).catch(() => {});
      const a = await login(ADMIN, adminPw);
      for (const n of Object.values(names)) await call(a, "PUT", `/api/admin/users/${enc(`local:${n}`)}/status`, { json: { status: "suspended", reason: "live audit finished" } });
      await call(a, "POST", "/api/auth/logout");
      return "file in Recently deleted (soft delete); accounts suspended";
    });
    const ts = started.toISOString().replace(/[:.]/g, "-");
    const out = path.join(__dirname, "..", "evidence", LOCAL ? "local" : "live"); // a self-test is never live evidence
    fs.mkdirSync(out, { recursive: true });
    const report = { kind: LOCAL ? "LOCAL self-test of the audit script (NOT Azure)" : "LIVE audit through the Azure Load Balancer", app: HOST, startedAt: started.toISOString(), finishedAt: new Date().toISOString(), accounts: names, passed: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok).length, results };
    fs.writeFileSync(path.join(out, `audit-${ts}.json`), JSON.stringify(report, null, 2));
    fs.writeFileSync(path.join(out, `audit-${ts}.md`), `# Live audit - ${report.startedAt}\n\nTarget ${HOST} · ${report.passed} passed, ${report.failed} failed\n\n| Section | Check | Result | Detail |\n|---|---|---|---|\n${results.map((r) => `| ${r.section} | ${r.check} | ${r.ok ? "PASS" : "**FAIL**"} | ${String(r.detail).replace(/\|/g, "/")} |`).join("\n")}\n`);
    console.log(`\n${report.failed ? `${report.failed} check(s) FAILED` : `All ${report.passed} checks passed`} - evidence/${LOCAL ? "local" : "live"}/audit-${ts}.md\n`);
    process.exitCode = report.failed ? 1 : 0;
  }
})().catch((err) => { console.error(`\n❌ ${err.message}\n`); process.exitCode = 1; });
