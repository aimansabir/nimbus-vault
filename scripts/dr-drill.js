// DISASTER-RECOVERY DRILL – measures object replication on REAL Azure accounts.
//
//   npm run dr:drill                 5 probes of 4 KB (default)
//   npm run dr:drill -- --probes 10
//
// Needs (from .env): AZURE_STORAGE_ACCOUNT_URL (primary), SECONDARY_ACCOUNT_URL,
// SECONDARY_CONTAINER and an identity (az login) with Blob Data Contributor on
// the primary and Blob Data Reader on the secondary.
//
// What it does:
//   1. writes N small probe blobs to the primary "uploads" container under
//      users/0000000000000000/dr-drill/  – an owner key that matches no user,
//      so the probes are invisible to ordinary users (admins see them in
//      "all users' files"). No existing blob is touched.
//   2. polls the secondary until each probe exists and its SHA-256 matches →
//      replication lag per blob (the measured RPO for this run)
//   3. reads every probe back from the secondary only (read-only recovery path)
//   4. deletes the probes from the PRIMARY. Object replication does not
//      replicate deletes and the replica container is read-only, so the 4 KB
//      replica copies remain (documented in DISASTER_RECOVERY.md).
// Output: evidence/dr/dr-drill-<ts>.csv, .json and .svg. Nothing is estimated:
// a probe that never arrives is reported as "not replicated", not given a value.
"use strict";

require("dotenv").config({ quiet: true });
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { Readable } = require("stream");
const { loadConfig } = require("../src/config");
const { createStorage } = require("../src/storage");
const { createRecovery } = require("../src/recovery");
const { toCsv, percentile } = require("./lib/measure");

const arg = (name, def) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : def; };
const PROBES = Math.min(Math.max(Number(arg("--probes", 5)) || 5, 1), 50);
const TIMEOUT_MIN = Math.min(Math.max(Number(arg("--timeout-minutes", 30)) || 30, 1), 120);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");
async function readAll(storage, name) {
  const { stream } = await storage.downloadStream(name);
  const chunks = [];
  for await (const c of stream) chunks.push(c);
  return Buffer.concat(chunks);
}

(async () => {
  const { config } = loadConfig(process.env);
  if (config.storage.isEmulator) { console.error("The DR drill needs real Azure storage accounts (Azurite has no object replication)."); process.exit(2); }
  const primary = createStorage(config);
  const recovery = createRecovery({ config, store: null, primary });
  if (!recovery.configured) { console.error("Set SECONDARY_ACCOUNT_URL and SECONDARY_CONTAINER (see DISASTER_RECOVERY.md)."); process.exit(2); }
  const secondary = recovery.secondary;
  const run = new Date().toISOString().replace(/[:.]/g, "-");
  console.log(`\nDR drill ${run}: ${PROBES} probe(s) ${primary.accountName}/${primary.containerName} → ${secondary.accountName}/${secondary.containerName}\n`);

  const probes = [];
  for (let i = 0; i < PROBES; i++) {
    const data = Buffer.concat([Buffer.from(`nimbus-vault dr probe ${run} #${i}\n`), crypto.randomBytes(4096)]);
    const name = `users/0000000000000000/dr-drill/${run}-${i}.bin`;
    const t0 = Date.now();
    await primary.uploadStream(name, Readable.from([data]), { contentType: "application/octet-stream", mode: "create" });
    probes.push({ name, sha256: sha(data), bytes: data.length, uploadedAt: t0, replicatedAt: null, match: null, secondaryReadMs: null, sourceStatus: "" });
    console.log(`  uploaded ${path.basename(name)}`);
  }

  const deadline = Date.now() + TIMEOUT_MIN * 60_000;
  while (probes.some((p) => !p.replicatedAt) && Date.now() < deadline) {
    for (const p of probes.filter((x) => !x.replicatedAt)) {
      try {
        const buf = await readAll(secondary, p.name);
        p.replicatedAt = Date.now();
        p.match = sha(buf) === p.sha256;
        console.log(`  ${p.match ? "✅" : "❌"} ${path.basename(p.name)} replicated after ${((p.replicatedAt - p.uploadedAt) / 1000).toFixed(1)} s${p.match ? "" : " – CONTENT MISMATCH"}`);
      } catch (err) {
        if (err.statusCode !== 404 && err.code !== "FILE_NOT_FOUND") throw err;
      }
    }
    if (probes.some((p) => !p.replicatedAt)) await sleep(5000);
  }

  // Read-only recovery path: every replicated probe is readable from the secondary alone.
  for (const p of probes.filter((x) => x.replicatedAt)) {
    const t = Date.now();
    const buf = await readAll(secondary, p.name);
    p.secondaryReadMs = Date.now() - t;
    p.match = p.match && sha(buf) === p.sha256;
    try {
      const props = await primary.getProperties(p.name);
      p.sourceStatus = (props.objectReplicationSourceProperties || []).flatMap((x) => (x.rules || []).map((r) => r.replicationStatus)).join(",");
    } catch { /* ignore */ }
  }
  for (const p of probes) await primary.deleteFile(p.name).catch(() => {});

  const lags = probes.filter((p) => p.replicatedAt).map((p) => (p.replicatedAt - p.uploadedAt) / 1000);
  const rows = probes.map((p) => ({
    probe: path.basename(p.name), bytes: p.bytes, uploaded_utc: new Date(p.uploadedAt).toISOString(),
    replicated_utc: p.replicatedAt ? new Date(p.replicatedAt).toISOString() : "", lag_seconds: p.replicatedAt ? ((p.replicatedAt - p.uploadedAt) / 1000).toFixed(1) : "not replicated",
    sha256_match: p.match === null ? "" : String(p.match), secondary_read_ms: p.secondaryReadMs ?? "", source_replication_status: p.sourceStatus,
  }));
  const summary = {
    kind: "LIVE DR drill (object replication)", run, probes: PROBES, replicated: lags.length, allIntact: probes.every((p) => p.match === true),
    lagSeconds: lags.length ? { min: Math.min(...lags), median: percentile(lags, 50), p95: percentile(lags, 95), max: Math.max(...lags) } : null,
    timeoutMinutes: TIMEOUT_MIN, note: "Lag includes up to 5 s polling granularity. Azure object replication has no SLA for latency; this is one measured run.",
  };
  const out = path.join(__dirname, "..", "evidence", "dr");
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, `dr-drill-${run}.csv`), toCsv(rows, Object.keys(rows[0])));
  fs.writeFileSync(path.join(out, `dr-drill-${run}.json`), JSON.stringify({ summary, rows }, null, 2));
  // simple bar chart of measured lag per probe
  const max = Math.max(1, ...lags);
  const bars = rows.map((r, i) => {
    const v = Number(r.lag_seconds);
    const w = Number.isFinite(v) ? Math.max(2, (v / max) * 600) : 0;
    return `<text x="10" y="${48 + i * 28}" font-size="12">${r.probe.slice(-14)}</text><rect x="140" y="${36 + i * 28}" width="${w}" height="16" fill="#2563eb"/><text x="${148 + w}" y="${48 + i * 28}" font-size="12">${Number.isFinite(v) ? `${v} s` : "not replicated"}</text>`;
  }).join("");
  fs.writeFileSync(path.join(out, `dr-drill-${run}.svg`), `<svg xmlns="http://www.w3.org/2000/svg" width="860" height="${70 + rows.length * 28}" font-family="system-ui, sans-serif"><text x="10" y="20" font-size="14" font-weight="600">Object replication lag per probe (measured, ${run})</text>${bars}</svg>`);
  console.log(`\n${summary.replicated}/${PROBES} replicated, intact: ${summary.allIntact}${summary.lagSeconds ? `, median lag ${summary.lagSeconds.median.toFixed(1)} s` : ""}`);
  console.log(`Evidence: evidence/dr/dr-drill-${run}.csv/.json/.svg\n`);
  process.exitCode = summary.replicated === PROBES && summary.allIntact ? 0 : 1;
})().catch((err) => { console.error(`DR drill failed: ${err.message}`); process.exit(1); });
