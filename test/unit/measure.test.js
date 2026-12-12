// UNIT tests for the measurement helpers used by the failover/benchmark/DR scripts.
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { toCsv, parseCsv, percentile, analyzeFailover, svgTimeline } = require("../../scripts/lib/measure");

const S = (t, ok, instance, latencyMs = 10) => ({ t, ok, instance: ok ? instance : null, latencyMs });

test("failover analysis measures outages and instance switches", () => {
  const samples = [S(0, true, "vm1"), S(250, true, "vm2"), S(500, true, "vm1"), S(750, false), S(1000, false), S(1250, false), S(1500, true, "vm2"), S(1750, true, "vm2")];
  const a = analyzeFailover(samples, { intervalMs: 250 });
  assert.equal(a.samples, 8);
  assert.equal(a.failed, 3);
  assert.equal(a.outages.length, 1);
  assert.equal(a.outages[0].durationMs, 750, "first failure → first success");
  assert.equal(a.outages[0].instanceBefore, "vm1");
  assert.equal(a.outages[0].instanceAfter, "vm2");
  assert.equal(a.longestOutageMs, 750);
  assert.equal(a.availabilityPercent, 62.5);
  assert.deepEqual(a.perInstance, { vm1: 2, vm2: 3 });
  assert.equal(a.switches.length, 3);
});

test("an outage still running at the end is reported as ongoing, not invented", () => {
  const a = analyzeFailover([S(0, true, "vm1"), S(250, false), S(500, false)], { intervalMs: 250 });
  assert.equal(a.outages[0].ongoing, true);
  assert.equal(a.outages[0].durationMs, null);
  assert.equal(a.longestOutageMs, null);
});

test("no failures → no outages", () => {
  const a = analyzeFailover([S(0, true, "vm1"), S(250, true, "vm2")], { intervalMs: 250 });
  assert.deepEqual(a.outages, []);
  assert.equal(a.longestOutageMs, 0);
});

test("percentiles and CSV round trip", () => {
  assert.equal(percentile([5, 1, 3, 2, 4], 50), 3);
  assert.equal(percentile([], 95), null);
  const rows = [{ a: 1, b: 'x,"y"' }, { a: 2, b: null }];
  assert.deepEqual(parseCsv(toCsv(rows, ["a", "b"])), [{ a: "1", b: 'x,"y"' }, { a: "2", b: null }]);
});

test("SVG chart escapes labels", () => {
  const svg = svgTimeline([S(0, true, "<vm1>"), S(250, false)], { marks: [{ t: 100, label: "<script>" }] });
  assert.ok(svg.startsWith("<svg"));
  assert.ok(!svg.includes("<script>"));
  assert.ok(svg.includes("&lt;vm1&gt;"));
});
