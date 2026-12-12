#!/usr/bin/env node
// Failover measurement through the Azure Load Balancer.
//
//   node scripts/failover-test.js --url https://<lb-ip-or-dns> [--duration 300] [--interval 250] [--insecure]
//   node scripts/failover-test.js --analyze evidence/failover-…/samples.csv     (rebuild the report)
//
// It sends GET /api/instance on a NEW TCP connection every --interval ms (so the
// load balancer's 5-tuple hash can pick either VM), and records for every
// request: time, success, HTTP status, which VM answered, latency, error.
// While it runs, type a short note and press Enter to MARK an event in the
// timeline (e.g. "stopped nimbus on vm1"). Ctrl+C or --duration ends the run.
//
// Output (all measured, nothing estimated): samples.csv, summary.json,
// timeline.svg and report.md in evidence/failover-<timestamp>/.
//
// This script never stops or starts anything itself. You cause the failure
// (FAILOVER_TEST_REPORT.md lists the 14 steps and the exact commands).
"use strict";

const fs = require("fs");
const path = require("path");
const http = require("http");
const https = require("https");
const readline = require("readline");
const { toCsv, parseCsv, analyzeFailover, svgTimeline } = require("./lib/measure");

function args(argv) {
  const out = { duration: 300, interval: 250, timeout: 2000, insecure: false };
  for (let i = 2; i < argv.length; i++) {
    const k = argv[i].replace(/^--/, "");
    if (k === "insecure") out.insecure = true;
    else out[k] = argv[++i];
  }
  out.duration = Number(out.duration);
  out.interval = Number(out.interval);
  out.timeout = Number(out.timeout);
  return out;
}

function probe(base, { timeout, insecure }) {
  const url = new URL("/api/instance", base);
  const lib = url.protocol === "https:" ? https : http;
  const started = process.hrtime.bigint();
  return new Promise((resolve) => {
    const done = (r) => resolve({ ...r, latencyMs: Number((process.hrtime.bigint() - started) / 1000n) / 1000 });
    const req = lib.get(url, { agent: false, timeout, rejectUnauthorized: !insecure, headers: { "cache-control": "no-store" } }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c) => { if (body.length < 4096) body += c; });
      res.on("end", () => {
        let instance = res.headers["x-nimbus-instance"] || null;
        try { instance = JSON.parse(body).instance || instance; } catch { /* non-JSON error page */ }
        done({ ok: res.statusCode === 200, status: res.statusCode, instance, error: res.statusCode === 200 ? null : `HTTP ${res.statusCode}` });
      });
    });
    req.on("timeout", () => req.destroy(Object.assign(new Error("timeout"), { code: "TIMEOUT" })));
    req.on("error", (err) => done({ ok: false, status: null, instance: null, error: err.code || err.message }));
  });
}

function writeReport(dir, samples, marks, meta) {
  const summary = analyzeFailover(samples, { intervalMs: meta.intervalMs });
  const iso = (t) => (t ? new Date(t).toISOString() : "—");
  fs.writeFileSync(path.join(dir, "summary.json"), JSON.stringify({ meta, marks, summary }, null, 2));
  fs.writeFileSync(path.join(dir, "timeline.svg"), svgTimeline(samples, { marks, title: `Failover test – ${meta.target}` }));
  const md = [
    `# Failover test run – ${iso(summary.start)}`,
    "",
    `Target: \`${meta.target}\` · interval ${meta.intervalMs} ms · timeout ${meta.timeoutMs} ms · tool: scripts/failover-test.js`,
    "",
    "All values below were **measured** in this run. Nothing is estimated or simulated.",
    "",
    "![timeline](timeline.svg)",
    "",
    "| Measure | Value |",
    "|---|---|",
    `| Requests sent | ${summary.samples} |`,
    `| Succeeded / failed | ${summary.succeeded} / ${summary.failed} |`,
    `| Availability during the run | ${summary.availabilityPercent ?? "—"} % |`,
    `| Longest outage (first failure → first success) | ${summary.longestOutageMs === null ? "still down at end" : `${summary.longestOutageMs} ms`} |`,
    `| Latency p50 / p95 / p99 / max | ${["p50", "p95", "p99", "max"].map((k) => summary.latency[k] ?? "—").join(" / ")} ms |`,
    `| Requests answered per instance | ${Object.entries(summary.perInstance).map(([k, v]) => `${k}: ${v}`).join(", ") || "—"} |`,
    "",
    `_${summary.resolutionNote}_`,
    "",
    "## Outages",
    "",
    summary.outages.length ? "| Start | End | Duration | Failed requests | Answering before → after |\n|---|---|---|---|---|\n" + summary.outages.map((o) => `| ${iso(o.start)} | ${iso(o.end)} | ${o.durationMs ?? "ongoing"} ms | ${o.failedRequests} | ${o.instanceBefore || "?"} → ${o.instanceAfter || "?"} |`).join("\n") : "No failed requests were observed.",
    "",
    "## Marked events (typed by the operator during the run)",
    "",
    marks.length ? marks.map((m) => `- ${iso(m.t)} – ${m.label}`).join("\n") : "None.",
    "",
    "## Instance switches",
    "",
    summary.switches.length ? summary.switches.slice(0, 50).map((s) => `- ${iso(s.t)}: ${s.from} → ${s.to}`).join("\n") : "None.",
    "",
    "Raw data: samples.csv · summary.json",
    "",
  ].join("\n");
  fs.writeFileSync(path.join(dir, "report.md"), md);
  return summary;
}

const COLS = ["time", "t", "ok", "status", "instance", "latencyMs", "error"];

async function main() {
  const a = args(process.argv);
  if (a.analyze) {
    const rows = parseCsv(fs.readFileSync(a.analyze, "utf8"));
    const samples = rows.map((r) => ({ ...r, t: Number(r.t), ok: r.ok === "true", latencyMs: Number(r.latencyMs) }));
    const dir = path.dirname(a.analyze);
    const prev = fs.existsSync(path.join(dir, "summary.json")) ? JSON.parse(fs.readFileSync(path.join(dir, "summary.json"), "utf8")) : {};
    const s = writeReport(dir, samples, prev.marks || [], prev.meta || { target: "unknown", intervalMs: Number(a.interval), timeoutMs: Number(a.timeout) });
    console.log(`Report rebuilt in ${dir} (availability ${s.availabilityPercent}%, longest outage ${s.longestOutageMs} ms).`);
    return;
  }
  if (!a.url || !/^https?:\/\//.test(a.url)) {
    console.error("Usage: node scripts/failover-test.js --url https://<load-balancer> [--duration 300] [--interval 250] [--insecure]");
    process.exit(2);
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const dir = path.resolve(a.out || path.join("evidence", `failover-${stamp}`));
  fs.mkdirSync(dir, { recursive: true });
  const samples = [];
  const marks = [];
  const meta = { target: new URL(a.url).origin, intervalMs: a.interval, timeoutMs: a.timeout, startedAt: new Date().toISOString(), insecureTls: a.insecure };

  let stop = false;
  const rl = process.stdin.isTTY ? readline.createInterface({ input: process.stdin }) : null;
  rl?.on("line", (line) => {
    const label = line.trim().slice(0, 80) || `mark ${marks.length + 1}`;
    marks.push({ t: Date.now(), label });
    console.log(`  ⚑ marked: ${label}`);
  });
  process.on("SIGINT", () => { stop = true; });
  console.log(`Polling ${meta.target}/api/instance every ${a.interval} ms for up to ${a.duration} s. Type a note + Enter to mark an event; Ctrl+C to finish.`);

  const end = Date.now() + a.duration * 1000;
  let lastLine = "";
  while (!stop && Date.now() < end) {
    const t = Date.now();
    const r = await probe(a.url, a);
    samples.push({ time: new Date(t).toISOString(), t, ...r });
    const line = r.ok ? `ok   ${r.instance}` : `FAIL ${r.error}`;
    if (line !== lastLine) console.log(`${new Date(t).toISOString()}  ${line}  (${Math.round(r.latencyMs)} ms)`);
    lastLine = line;
    await new Promise((res) => setTimeout(res, Math.max(0, a.interval - (Date.now() - t))));
  }
  rl?.close();
  fs.writeFileSync(path.join(dir, "samples.csv"), toCsv(samples, COLS));
  const s = writeReport(dir, samples, marks, meta);
  console.log(`\nDone. ${s.samples} requests, availability ${s.availabilityPercent}%, longest outage ${s.longestOutageMs ?? "ongoing"} ms.\nEvidence: ${dir}`);
  process.exit(0);
}

if (require.main === module) main();
module.exports = { probe, writeReport };
