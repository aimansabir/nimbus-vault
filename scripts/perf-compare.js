#!/usr/bin/env node
// Controlled single-VM vs. dual-VM comparison through the Azure Load Balancer.
//
//   node scripts/perf-compare.js --url https://<lb dns> --rg <resource group> --vm vm-nimbus-2
//        [--concurrency 32] [--seconds 120] [--insecure]
//
// ONE continuous closed-loop load runs from start to finish. Every request is
// labelled with the phase it started in:
//   dual       both VMs behind the load balancer
//   stopping   `az vm stop <vm>` running (a real failure, measured under load)
//   single     only the other VM serves
//   starting   `az vm start <vm>` until the load balancer uses it again
//   dual-after both VMs again (control: shows nothing else drifted)
// The stopped VM is started again even if the script fails (finally block).
//
// Workload (no sign-in, so the per-user API rate limit does not distort it):
// the sign-in page, styles.css, js/main.js, /api/instance and /health/ready,
// with keep-alive connections like a browser. File downloads are NOT in the
// mix on purpose: browsers fetch files straight from Blob Storage with a SAS
// link, so they never pass through the VMs.
//
// Measured: per-request latency, status, error and the VM that answered
// (X-Nimbus-Instance header) -> evidence/perf-<ts>/samples.csv. VM CPU and
// network come from Azure Monitor (1-minute averages) for each phase window.
// Nothing is estimated.
"use strict";

const fs = require("fs");
const path = require("path");
const https = require("https");
const { spawn } = require("child_process");
const { toCsv, percentile } = require("./lib/measure");

const argv = process.argv.slice(2);
const opt = (k, d) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : d; };
const APP = String(opt("url", "")).replace(/\/+$/, "");
const RG = opt("rg");
const VM = opt("vm", "vm-nimbus-2");
const CONC = Number(opt("concurrency", 32));
const SECONDS = Number(opt("seconds", 120));
const INSECURE = argv.includes("--insecure");
const DRY = argv.includes("--dry"); // run every phase but never stop/start a VM (checks the script itself)
if (!/^https:\/\//.test(APP) || !RG) {
  console.error("Usage: node scripts/perf-compare.js --url https://<lb dns> --rg <resource group> [--vm vm-nimbus-2] [--concurrency 32] [--seconds 120] [--insecure]");
  process.exit(2);
}

const PATHS = ["/login.html", "/styles.css", "/js/main.js", "/api/instance", "/health/ready"];
const agent = new https.Agent({ keepAlive: true, maxSockets: CONC, rejectUnauthorized: !INSECURE });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const t0 = Date.now();
const log = (m) => console.log(`  [${((Date.now() - t0) / 1000).toFixed(0).padStart(4)} s] ${m}`);

// Async az call (a blocking call would freeze the load generator).
function az(args) {
  return new Promise((resolve, reject) => {
    const p = spawn("az", args, { shell: true });
    let out = "", err = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("close", (code) => (code === 0 ? resolve(out.trim()) : reject(new Error(`az ${args.slice(0, 3).join(" ")} failed: ${err.trim().slice(0, 200)}`))));
  });
}

// close = true ends this keep-alive connection after the response. Workers do
// that every 25 requests, like browsers churning connections; otherwise every
// connection would stay pinned to the VM it first reached and a restarted VM
// would never get traffic back.
function request(p, close) {
  return new Promise((resolve) => {
    const start = process.hrtime.bigint();
    const headers = { "accept-encoding": "gzip", ...(close ? { connection: "close" } : {}) };
    const req = https.get(APP + p, { agent, headers, timeout: 15_000 }, (res) => {
      res.on("data", () => {});
      res.on("end", () => resolve({ status: res.statusCode, ms: Number(process.hrtime.bigint() - start) / 1e6, instance: res.headers["x-nimbus-instance"] || "", error: "" }));
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", (e) => resolve({ status: 0, ms: Number(process.hrtime.bigint() - start) / 1e6, instance: "", error: e.code || e.message }));
  });
}

const samples = [];
let phase = "warmup";
let running = true;
async function worker(n) {
  let i = n;
  while (running) {
    const p = PATHS[i++ % PATHS.length];
    const label = phase;
    const at = Date.now();
    const r = await request(p, i % 25 === 0);
    samples.push({ t: new Date(at).toISOString(), phase: label, path: p, ...r, ms: Math.round(r.ms * 10) / 10 });
    if (r.status === 0) await sleep(50); // do not spin on a refused connection
  }
}

const windows = {};
async function runPhase(name, fn) {
  phase = name;
  windows[name] = { start: new Date().toISOString() };
  log(`phase ${name} started`);
  await fn();
  windows[name].end = new Date().toISOString();
}

// Seen instances over the last `ms` of samples.
const recentInstances = (ms) => new Set(samples.filter((s) => Date.now() - Date.parse(s.t) < ms && s.instance).map((s) => s.instance));

async function cpuMetrics(vmId, start, end) {
  const out = await az(["monitor", "metrics", "list", "--resource", vmId, "--metric", "\"Percentage CPU\"", "\"Network In Total\"", "\"Network Out Total\"", "\"CPU Credits Remaining\"",
    "--interval", "PT1M", "--aggregation", "Average", "Maximum", "Total", "--start-time", start, "--end-time", end, "-o", "json"]);
  const res = {};
  for (const m of JSON.parse(out).value) {
    const pts = (m.timeseries[0]?.data || []).filter((d) => d.average !== undefined || d.total !== undefined);
    res[m.name.value] = pts.map((d) => ({ t: d.timeStamp, avg: d.average ?? null, max: d.maximum ?? null, total: d.total ?? null }));
  }
  return res;
}

function summarize(list) {
  const lat = list.map((s) => s.ms);
  const errors = list.filter((s) => s.status === 0 || s.status >= 500);
  const span = list.length ? (Date.parse(list[list.length - 1].t) - Date.parse(list[0].t)) / 1000 : 0;
  const by = {};
  for (const s of list) if (s.instance) by[s.instance] = (by[s.instance] || 0) + 1;
  return {
    requests: list.length,
    seconds: Math.round(span),
    throughputRps: span ? Math.round((list.length / span) * 10) / 10 : null,
    p50ms: percentile(lat, 50), p95ms: percentile(lat, 95), p99ms: percentile(lat, 99), maxMs: lat.length ? Math.max(...lat) : null,
    errors: errors.length, errorRatePct: list.length ? Math.round((errors.length / list.length) * 10000) / 100 : null,
    status: list.reduce((a, s) => ((a[s.status || s.error] = (a[s.status || s.error] || 0) + 1), a), {}),
    servedBy: by,
  };
}

(async () => {
  console.log(`\nNimbus Vault - single-VM vs dual-VM comparison through ${APP}\nconcurrency ${CONC}, ${SECONDS} s per steady phase, VM taken out: ${VM}\n`);
  const sub = await az(["account", "show", "--query", "id", "-o", "tsv"]);
  const vmId = (n) => `/subscriptions/${sub}/resourceGroups/${RG}/providers/Microsoft.Compute/virtualMachines/${n}`;
  const vms = (await az(["vm", "list", "-g", RG, "--query", "[].name", "-o", "tsv"])).split(/\r?\n/).filter(Boolean).sort();
  if (!vms.includes(VM) || vms.length !== 2) throw new Error(`expected two VMs including ${VM}, found: ${vms.join(", ")}`);

  const workers = Array.from({ length: CONC }, (_, n) => worker(n));
  let stopped = false;
  try {
    await sleep(10_000); // warm-up: connections, TLS sessions
    if (recentInstances(8000).size < 2) throw new Error("both VMs must be serving before the test starts");
    await runPhase("dual", () => sleep(SECONDS * 1000));
    await runPhase("stopping", async () => {
      if (DRY) return sleep(5000);
      stopped = true;
      await az(["vm", "stop", "-g", RG, "-n", VM, "--only-show-errors"]);
      log(`${VM} stopped`);
      await sleep(15_000);
    });
    await runPhase("single", () => sleep(SECONDS * 1000));
    await runPhase("starting", async () => {
      if (DRY) return sleep(5000);
      await az(["vm", "start", "-g", RG, "-n", VM, "--only-show-errors"]);
      log(`${VM} started; waiting until the load balancer sends it traffic`);
      for (let i = 0; i < 120 && !recentInstances(5000).has(VM); i++) await sleep(2000);
      stopped = false;
      await sleep(15_000);
    });
    await runPhase("dual-after", () => sleep(SECONDS * 1000));
  } finally {
    running = false;
    await Promise.all(workers);
    if (stopped) { log(`starting ${VM} again (cleanup)`); await az(["vm", "start", "-g", RG, "-n", VM, "--only-show-errors"]).catch((e) => log(e.message)); }
  }

  const ts = new Date(t0).toISOString().replace(/[:.]/g, "-");
  const dir = path.join(__dirname, "..", "evidence", `perf-${ts}`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "samples.csv"), toCsv(samples, ["t", "phase", "path", "status", "ms", "instance", "error"]));

  const phases = {};
  for (const name of ["dual", "stopping", "single", "starting", "dual-after"]) phases[name] = { window: windows[name], ...summarize(samples.filter((s) => s.phase === name)) };

  // Azure Monitor publishes VM metrics with a few minutes' delay.
  if (DRY) { console.log(JSON.stringify(Object.fromEntries(Object.entries(phases).map(([k, v]) => [k, { requests: v.requests, rps: v.throughputRps, p95: v.p95ms, errors: v.errors, servedBy: v.servedBy }])), null, 1)); fs.rmSync(dir, { recursive: true }); return; }
  log("waiting for Azure Monitor VM metrics (up to 8 min)...");
  const from = windows.dual.start, to = windows["dual-after"].end;
  let metrics = {};
  for (let i = 0; i < 16; i++) {
    for (const n of vms) metrics[n] = await cpuMetrics(vmId(n), from, new Date(Date.parse(to) + 240_000).toISOString()).catch(() => ({}));
    // Wait until EVERY VM has published a point ~2 min after the run: the host
    // metric timeline lags the load by ~1.5 min (found in the first live run).
    const last = Math.min(...vms.map((n) => Date.parse((metrics[n]["Percentage CPU"] || []).filter((d) => d.avg !== null).slice(-1)[0]?.t || 0)));
    if (last >= Date.parse(to) + 120_000) break;
    await sleep(30_000);
  }
  // Average of the 1-minute points that lie fully inside each steady phase.
  for (const name of ["dual", "single", "dual-after"]) {
    const w = windows[name];
    phases[name].vm = {};
    for (const n of vms) {
      const inside = (k) => (metrics[n][k] || []).filter((d) => Date.parse(d.t) >= Date.parse(w.start) && Date.parse(d.t) + 60_000 <= Date.parse(w.end));
      const avg = (arr, f) => (arr.length ? Math.round((arr.reduce((a, d) => a + (d[f] || 0), 0) / arr.length) * 10) / 10 : null);
      phases[name].vm[n] = {
        minutes: inside("Percentage CPU").length,
        cpuAvgPct: avg(inside("Percentage CPU"), "avg"),
        cpuMaxPct: inside("Percentage CPU").length ? Math.max(...inside("Percentage CPU").map((d) => d.max || 0)) : null,
        netOutMBPerMin: avg(inside("Network Out Total"), "total") === null ? null : Math.round(avg(inside("Network Out Total"), "total") / 1e5) / 10,
        cpuCreditsRemaining: avg(inside("CPU Credits Remaining"), "avg"),
      };
    }
  }

  const summary = { kind: "LIVE measurement through the Azure Load Balancer", app: new URL(APP).host, concurrency: CONC, steadySeconds: SECONDS, vmTakenOut: VM, workload: PATHS, client: "one laptop (single network path)", phases, rawMetrics: metrics };
  fs.writeFileSync(path.join(dir, "summary.json"), JSON.stringify(summary, null, 2));

  const row = (n, p) => `| ${n} | ${p.requests} | ${p.throughputRps ?? "—"} | ${p.p50ms ?? "—"} | ${p.p95ms ?? "—"} | ${p.p99ms ?? "—"} | ${p.errors} (${p.errorRatePct ?? 0} %) | ${Object.entries(p.servedBy).map(([k, v]) => `${k}: ${v}`).join(", ") || "—"} |`;
  const vmRow = (n) => vms.map((v) => { const m = phases[n].vm?.[v]; return m && m.minutes ? `${v}: CPU avg ${m.cpuAvgPct} % (max ${m.cpuMaxPct} %), out ${m.netOutMBPerMin} MB/min` : `${v}: no full minute / stopped`; }).join("<br>");
  const md = `# Single-VM vs dual-VM - live measurement (${new Date(t0).toISOString()})

Target ${summary.app} · concurrency ${CONC} keep-alive connections · ${SECONDS} s per steady phase · one client (laptop).
Workload (round robin): ${PATHS.join(", ")}. File transfers are excluded on purpose (browser <-> Blob via SAS; they never reach the VMs).

| Phase | Requests | Throughput (req/s) | p50 ms | p95 ms | p99 ms | Errors (status 0 or 5xx) | Served by |
|---|---|---|---|---|---|---|---|
${["dual", "stopping", "single", "starting", "dual-after"].map((n) => row(n, phases[n])).join("\n")}

Note: Azure Monitor host metrics lag the load by ~1.5 min; compare plateaus in summary.json rawMetrics, not only this table.

| Steady phase | VM resource use (Azure Monitor, 1-minute averages fully inside the phase) |
|---|---|
${["dual", "single", "dual-after"].map((n) => `| ${n} | ${vmRow(n)} |`).join("\n")}

Raw data: samples.csv (every request) and summary.json (incl. raw Azure Monitor points).
`;
  fs.writeFileSync(path.join(dir, "report.md"), md);
  console.log(`\n${md}\nSaved in ${path.relative(process.cwd(), dir)}\n`);
})().catch((err) => { console.error(`\n❌ ${err.message}\n`); process.exitCode = 1; });
