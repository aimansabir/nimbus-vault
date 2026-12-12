#!/usr/bin/env node
// Creates a local user through the app's admin API (so it is audited like a
// change made in Access Control). YOU type the passwords: every prompt is hidden,
// nothing is printed, saved or put on the command line.
//
//   node scripts/create-user.js --url https://<app> [--insecure] --username nv-user --role user --name "Storage user (demo)"
//   node scripts/create-user.js --url https://<app> [--insecure] --username nv-analyst --role analyst --name "Security analyst (demo)"
//
// Roles: user = Storage user (own files), analyst = Security analyst (read-only
// security views, no uploads), admin = Administrator. Roles are additive.
"use strict";

const readline = require("readline");

const argv = process.argv.slice(2);
const opt = (k, d) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : d; };
const APP = String(opt("url", process.env.APP_URL || "")).replace(/\/+$/, "");
const USERNAME = opt("username", "");
const ROLE = opt("role", "user");
const NAME = opt("name", USERNAME);
const ADMIN = opt("admin", "nvadmin");
if (!/^https?:\/\//.test(APP) || !USERNAME) {
  console.error('Usage: node scripts/create-user.js --url https://<app> [--insecure] --username <name> --role user|analyst|admin [--name "Display name"]');
  process.exit(2);
}
if (argv.includes("--insecure")) process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0"; // self-signed demo certificate only
const COOKIE_NAME = APP.startsWith("https://") ? "__Host-nv_sid" : "nv_sid";

let cookie = "";
let csrf = "";
async function call(method, p, json) {
  const headers = {};
  if (cookie) headers.cookie = cookie;
  if (csrf && method !== "GET") headers["x-csrf-token"] = csrf;
  if (json !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(APP + p, { method, headers, body: json === undefined ? undefined : JSON.stringify(json), redirect: "manual" });
  for (const c of res.headers.getSetCookie?.() || []) if (c.startsWith(`${COOKIE_NAME}=`)) cookie = c.split(";")[0];
  const type = res.headers.get("content-type") || "";
  return { status: res.status, body: type.includes("json") ? await res.json() : await res.text() };
}

function askHidden(q) {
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

(async () => {
  const adminPw = await askHidden(`Password for ${ADMIN} (hidden): `);
  const pw = await askHidden(`New password for ${USERNAME} (min 12 characters, hidden): `);
  const again = await askHidden("Type it again: ");
  if (pw !== again) throw new Error("The two passwords do not match - nothing was created.");
  if (pw.length < 12) throw new Error("Use at least 12 characters - nothing was created.");

  const a = await call("POST", "/api/auth/login", { username: ADMIN, password: adminPw });
  if (a.status !== 200) throw new Error(`sign-in as ${ADMIN} failed (HTTP ${a.status})`);
  csrf = a.body.csrfToken;
  const c = await call("POST", "/api/admin/users", { username: USERNAME, password: pw, roles: [ROLE], displayName: NAME });
  if (c.status !== 201) throw new Error(`could not create ${USERNAME}: HTTP ${c.status} ${c.body?.error?.message || c.body?.message || ""}`);
  await call("POST", "/api/auth/logout");

  // Prove the new account works: sign in as it and read back its roles.
  cookie = ""; csrf = "";
  const t = await call("POST", "/api/auth/login", { username: USERNAME, password: pw });
  if (t.status !== 200) throw new Error(`created, but signing in as ${USERNAME} failed (HTTP ${t.status})`);
  csrf = t.body.csrfToken;
  const me = await call("GET", "/api/auth/me");
  await call("POST", "/api/auth/logout");
  console.log(`\n✅ Created ${USERNAME} (${NAME}) - roles: ${(me.body.user?.roles || [ROLE]).join(", ")}. Sign-in checked.\n`);
})().catch((err) => { console.error(`\n❌ ${err.message}\n`); process.exit(1); });
