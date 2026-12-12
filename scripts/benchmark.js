#!/usr/bin/env node
// Performance benchmark against a RUNNING Nimbus Vault (local, Azurite or Azure).
//
//   BENCH_USER=… BENCH_PASSWORD=… node scripts/benchmark.js --url http://localhost:3000 [--sizes 64KB,1MB,8MB] [--repeat 5] [--insecure]
//
// Signs in with a LOCAL account (AUTH_MODE=local). For Entra ID deployments,
// create a local benchmark account on a test deployment instead – the script
// never handles Microsoft passwords. Every measurement is written to CSV; the
// SVG/Markdown summary is computed from that CSV only.
//
// Measures per file size: upload time (browser→app→Blob), SAS link time,
// download time (directly from Blob via SAS, or via the app in proxy mode),
// and list latency. Uploaded benchmark files are deleted at the end (they live
// only in the benchmark user's own folder; versions/soft delete may keep copies).
"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { toCsv, percentile } = require("./lib/measure");

function parseSize(s) {
  const m = /^(\d+(?:\.\d+)?)\s*(B|KB|MB)$/i.exec(s.trim());
  if (!m) throw new Error(`Bad size "${s}" (use e.g. 64KB, 1MB)`);
  return Math.round(Number(m[1]) * { B: 1, KB: 1024, MB: 1024 * 1024 }[m[2].toUpperCase()]);
}

async function main() {
  const a = { sizes: "64KB,1MB,8MB", repeat: "5" };
  for (let i = 2; i < process.argv.length; i++) {
    const k = process.argv[i].replace(/^--/, "");
    if (k === "insecure") a.insecure = true; else a[k] = process.argv[++i];
  }
  if (!a.url || !process.env.BENCH_USER || !process.env.BENCH_PASSWORD) {
    console.error("Usage: BENCH_USER=… BENCH_PASSWORD=… node scripts/benchmark.js --url <app url> [--sizes 64KB,1MB,8MB] [--repeat 5]");
    process.exit(2);
  }
  if (a.insecure) process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0"; // self-signed test certificate only
  const base = new URL(a.url).origin;
  let cookie = "";
  let csrf = "";
  const req = async (method, p, { body, headers = {} } = {}) => {
    const h = { ...headers, ...(cookie ? { cookie } : {}), ...(csrf && method !== "GET" ? { "x-csrf-token": csrf } : {}) };
    const r = await fetch(base + p, { method, headers: h, body, redirect: "manual" });
    for (const c of r.headers.getSetCookie?.() || []) cookie = c.split(";")[0];
    return r;
  };
  const time = async (fn) => { const t = performance.now(); const r = await fn(); return [r, performance.now() - t]; };

  const login = await req("POST", "/api/auth/login", { body: JSON.stringify({ username: process.env.BENCH_USER, password: process.env.BENCH_PASSWORD }), headers: { "content-type": "application/json" } });
  if (login.status !== 200) throw new Error(`Sign-in failed (HTTP ${login.status}). Is AUTH_MODE=local and the account correct?`);
  csrf = (await login.json()).csrfToken;
  const status = await (await req("GET", "/api/status")).json();
  const scanning = status.features?.malwareScanning === "defender";

  const rows = [];
  const created = [];
  const run = `bench-${Date.now().toString(36)}`;
  for (const label of a.sizes.split(",")) {
    const size = parseSize(label);
    for (let i = 0; i < Number(a.repeat); i++) {
      // Random but VALID content: the app checks file signatures, so random
      // bytes named .zip would (correctly) be rejected with 415.
      const data = Buffer.from(crypto.randomBytes(Math.ceil(size * 3 / 4)).toString("base64").slice(0, size));
      const form = new FormData();
      form.append("files", new Blob([data], { type: "text/plain" }), `${run}-${label}-${i}.txt`);
      const [up, upMs] = await time(() => req("POST", "/api/upload", { body: form }));
      const upBody = await up.json();
      const id = upBody.uploaded?.[0]?.id;
      const uploaded = up.status === 201 && Boolean(id);
      // Timings of FAILED requests are kept in the CSV but never used in the summary.
      const row = { run, sizeLabel: label, bytes: size, iteration: i, uploadStatus: up.status, uploadMs: +upMs.toFixed(1), uploadMBps: uploaded ? +(size / 1048576 / (upMs / 1000)).toFixed(2) : "" };
      if (id) created.push(id);
      if (id && !scanning) {
        const [link, linkMs] = await time(() => req("GET", `/api/link/${encodeURIComponent(id)}?purpose=share`));
        const linkBody = await link.json();
        row.linkMs = +linkMs.toFixed(1);
        const dlUrl = linkBody.via === "sas" ? linkBody.url : null;
        const [dl, dlMs] = await time(async () => {
          const r = dlUrl ? await fetch(dlUrl) : await req("GET", `/api/files/${encodeURIComponent(id)}/content`);
          const buf = Buffer.from(await r.arrayBuffer());
          return { status: r.status, ok: buf.equals(data) };
        });
        Object.assign(row, { downloadVia: dlUrl ? "SAS (direct from Blob)" : "app (proxy)", downloadStatus: dl.status, downloadMs: +dlMs.toFixed(1), downloadMBps: +(size / 1048576 / (dlMs / 1000)).toFixed(2), integrityOk: dl.ok });
      }
      const [, listMs] = await time(() => req("GET", "/api/files"));
      row.listMs = +listMs.toFixed(1);
      rows.push(row);
      if (!uploaded) console.log(`${label} #${i}: upload FAILED – HTTP ${up.status} ${upBody.code || upBody.failed?.[0]?.code || ""}`);
      else console.log(`${label} #${i}: upload ${row.uploadMs} ms${row.downloadMs ? `, download ${row.downloadMs} ms, integrity ${row.integrityOk ? "OK" : "MISMATCH"}` : ""}`);
    }
  }
  for (const id of created) await req("DELETE", `/api/files/${encodeURIComponent(id)}`).catch(() => {});

  const dir = path.resolve(a.out || path.join("evidence", `benchmark-${new Date().toISOString().replace(/[:.]/g, "-")}`));
  fs.mkdirSync(dir, { recursive: true });
  const cols = ["run", "sizeLabel", "bytes", "iteration", "uploadStatus", "uploadMs", "uploadMBps", "linkMs", "downloadVia", "downloadStatus", "downloadMs", "downloadMBps", "integrityOk", "listMs"];
  fs.writeFileSync(path.join(dir, "results.csv"), toCsv(rows, cols));
  const groups = [...new Set(rows.map((r) => r.sizeLabel))].map((label) => {
    const g = rows.filter((r) => r.sizeLabel === label);
    const okUp = g.filter((r) => r.uploadStatus === 201);
    const okDl = okUp.filter((r) => r.downloadStatus === 200);
    const p = (rowsIn, k, q) => percentile(rowsIn.map((r) => r[k]).filter((v) => typeof v === "number"), q);
    return {
      label, n: g.length, failed: g.length - okUp.length,
      upP50: p(okUp, "uploadMs", 50), upP95: p(okUp, "uploadMs", 95), dlP50: p(okDl, "downloadMs", 50), dlP95: p(okDl, "downloadMs", 95), listP50: p(g, "listMs", 50),
      integrity: okDl.length === 0 ? null : okDl.every((r) => r.integrityOk === true),
    };
  });
  const md = [
    `# Benchmark – ${new Date().toISOString()}`,
    "",
    `Target \`${base}\` · ${a.repeat} repetitions per size · malware scanning: ${scanning ? "on (downloads skipped: files are pending scan)" : "off"} · measured from the machine running the script.`,
    "",
    `**Environment:** ${/localhost|127\.0\.0\.1/.test(base) ? "LOCAL machine (if the app uses Azurite, this measures the emulator, NOT Azure)" : "remote deployment"}.`,
    "",
    "| Size | n | Failed | Upload p50 / p95 (ms) | Download p50 / p95 (ms) | List p50 (ms) | Integrity (byte-for-byte) |",
    "|---|---|---|---|---|---|---|",
    ...groups.map((g) => `| ${g.label} | ${g.n} | ${g.failed} | ${g.upP50 ?? "—"} / ${g.upP95 ?? "—"} | ${g.dlP50 ?? "—"} / ${g.dlP95 ?? "—"} | ${g.listP50 ?? "—"} | ${g.integrity === null ? "not checked" : g.integrity ? "identical" : "MISMATCH"} |`),
    "",
    "Percentiles use successful requests only. Results depend on the network between this machine and the app. Raw data: results.csv.",
    "",
  ].join("\n");
  fs.writeFileSync(path.join(dir, "report.md"), md);
  fs.writeFileSync(path.join(dir, "chart.svg"), barChart(groups));
  console.log(`\nEvidence written to ${dir}`);
}

function barChart(groups) {
  const W = 720, H = 320, pad = 60;
  const max = Math.max(1, ...groups.flatMap((g) => [g.upP50 || 0, g.dlP50 || 0]));
  const bw = (W - 2 * pad) / Math.max(1, groups.length) / 3;
  const bars = groups.map((g, i) => {
    const x = pad + i * bw * 3 + bw / 2;
    const hu = ((g.upP50 || 0) / max) * (H - 2 * pad);
    const hd = ((g.dlP50 || 0) / max) * (H - 2 * pad);
    return `<rect x="${x}" y="${H - pad - hu}" width="${bw}" height="${hu}" fill="#2563eb"/><rect x="${x + bw}" y="${H - pad - hd}" width="${bw}" height="${hd}" fill="#0d9488"/><text x="${x + bw}" y="${H - pad + 16}" font-size="12" text-anchor="middle">${g.label}</text>`;
  }).join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" font-family="Segoe UI, Arial" role="img" aria-label="Median upload and download time by file size"><rect width="100%" height="100%" fill="#fff"/><text x="${pad}" y="28" font-size="15" font-weight="600">Median time by file size (ms, max ${Math.round(max)})</text>${bars}<rect x="${pad}" y="${H - 22}" width="10" height="10" fill="#2563eb"/><text x="${pad + 14}" y="${H - 13}" font-size="12">upload p50</text><rect x="${pad + 120}" y="${H - 22}" width="10" height="10" fill="#0d9488"/><text x="${pad + 134}" y="${H - 13}" font-size="12">download p50</text></svg>\n`;
}

main().catch((err) => { console.error(`Benchmark failed: ${err.message}`); process.exit(1); });
