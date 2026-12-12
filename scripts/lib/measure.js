// Pure helpers shared by the failover, benchmark and DR scripts: CSV writing,
// outage analysis and a dependency-free SVG chart. Unit-tested in
// test/unit/measure.test.js. Nothing here invents data: every number comes from
// the samples passed in.
"use strict";

const csvCell = (v) => {
  const s = v === null || v === undefined ? "" : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
function toCsv(rows, columns) {
  return [columns.join(","), ...rows.map((r) => columns.map((c) => csvCell(r[c])).join(","))].join("\n") + "\n";
}
function parseCsv(text) {
  const lines = text.trim().split(/\r?\n/);
  const cols = lines.shift().split(",");
  return lines.map((line) => {
    const cells = [];
    let cur = "";
    let q = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (q && ch === '"' && line[i + 1] === '"') { cur += '"'; i++; }
      else if (ch === '"') q = !q;
      else if (ch === "," && !q) { cells.push(cur); cur = ""; }
      else cur += ch;
    }
    cells.push(cur);
    const o = {};
    cols.forEach((c, i) => { o[c] = cells[i] === "" ? null : cells[i]; });
    return o;
  });
}

function percentile(values, p) {
  const v = values.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (!v.length) return null;
  const idx = Math.min(v.length - 1, Math.max(0, Math.ceil((p / 100) * v.length) - 1));
  return v[idx];
}

// samples: [{ t (ms epoch), ok (bool), instance, latencyMs }]
// An OUTAGE is a run of consecutive failed samples. Recovery time = from the
// first failure to the first success after it (measured, at the poll interval's
// resolution). A SWITCH is a change of the answering instance.
function analyzeFailover(samples, { intervalMs }) {
  const s = [...samples].sort((a, b) => a.t - b.t);
  const outages = [];
  const switches = [];
  let current = null;
  let lastInstance = null;
  for (let i = 0; i < s.length; i++) {
    const x = s[i];
    if (!x.ok) {
      if (!current) current = { start: x.t, failedRequests: 0, lastOkBefore: i > 0 ? s[i - 1].t : null, instanceBefore: lastInstance };
      current.failedRequests++;
    } else {
      if (current) {
        current.end = x.t;
        current.durationMs = x.t - current.start;
        current.instanceAfter = x.instance;
        outages.push(current);
        current = null;
      }
      if (lastInstance && x.instance && x.instance !== lastInstance) switches.push({ t: x.t, from: lastInstance, to: x.instance });
      if (x.instance) lastInstance = x.instance;
    }
  }
  if (current) outages.push({ ...current, end: null, durationMs: null, ongoing: true });
  const lat = s.filter((x) => x.ok).map((x) => x.latencyMs);
  const perInstance = {};
  for (const x of s.filter((y) => y.ok && y.instance)) perInstance[x.instance] = (perInstance[x.instance] || 0) + 1;
  return {
    samples: s.length,
    succeeded: s.filter((x) => x.ok).length,
    failed: s.filter((x) => !x.ok).length,
    availabilityPercent: s.length ? +((100 * s.filter((x) => x.ok).length) / s.length).toFixed(3) : null,
    intervalMs,
    resolutionNote: `Recovery times are measured at the polling interval (${intervalMs} ms); the true value lies within ±${intervalMs} ms.`,
    outages,
    longestOutageMs: outages.reduce((m, o) => Math.max(m, o.durationMs || 0), 0) || (outages.length ? null : 0),
    switches,
    perInstance,
    latency: { p50: percentile(lat, 50), p95: percentile(lat, 95), p99: percentile(lat, 99), max: lat.length ? Math.max(...lat) : null },
    start: s[0]?.t ?? null,
    end: s[s.length - 1]?.t ?? null,
  };
}

// Simple SVG: latency over time, coloured by instance; failed requests in red.
function svgTimeline(samples, { title = "Requests through the load balancer", width = 960, height = 360, marks = [] } = {}) {
  const s = [...samples].sort((a, b) => a.t - b.t);
  const pad = { l: 60, r: 20, t: 40, b: 50 };
  const w = width - pad.l - pad.r;
  const h = height - pad.t - pad.b;
  const t0 = s[0]?.t ?? 0;
  const t1 = s[s.length - 1]?.t ?? 1;
  const maxLat = Math.max(50, ...s.filter((x) => x.ok).map((x) => x.latencyMs));
  const X = (t) => pad.l + ((t - t0) / Math.max(1, t1 - t0)) * w;
  const Y = (v) => pad.t + h - (v / maxLat) * h;
  const palette = ["#2563eb", "#0d9488", "#7c3aed", "#ca8a04"];
  const instances = [...new Set(s.filter((x) => x.instance).map((x) => x.instance))];
  const color = (i) => palette[instances.indexOf(i) % palette.length] || "#64748b";
  const esc = (t) => String(t).replace(/[<>&"]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;" })[c]);
  const dots = s.map((x) => (x.ok
    ? `<circle cx="${X(x.t).toFixed(1)}" cy="${Y(x.latencyMs).toFixed(1)}" r="2" fill="${color(x.instance)}"/>`
    : `<rect x="${(X(x.t) - 1.5).toFixed(1)}" y="${pad.t}" width="3" height="${h}" fill="#dc2626" opacity="0.35"/>`)).join("");
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((f) => {
    const v = Math.round(maxLat * f);
    return `<line x1="${pad.l}" x2="${pad.l + w}" y1="${Y(v)}" y2="${Y(v)}" stroke="#e2e8f0"/><text x="${pad.l - 8}" y="${Y(v) + 4}" font-size="11" text-anchor="end" fill="#475569">${v} ms</text>`;
  }).join("");
  const secs = Math.round((t1 - t0) / 1000);
  const markEls = marks.map((m) => `<line x1="${X(m.t)}" x2="${X(m.t)}" y1="${pad.t}" y2="${pad.t + h}" stroke="#0f172a" stroke-dasharray="4 3"/><text x="${X(m.t) + 4}" y="${pad.t + 12}" font-size="11" fill="#0f172a">${esc(m.label)}</text>`).join("");
  const legend = [...instances.map((i) => [color(i), i]), ["#dc2626", "failed request"]].map(([c, n], k) => `<rect x="${pad.l + k * 150}" y="${height - 22}" width="10" height="10" fill="${c}"/><text x="${pad.l + k * 150 + 14}" y="${height - 13}" font-size="12" fill="#0f172a">${esc(n)}</text>`).join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" font-family="Segoe UI, Arial, sans-serif" role="img" aria-label="${esc(title)}">
<rect width="100%" height="100%" fill="#fff"/><text x="${pad.l}" y="24" font-size="15" font-weight="600" fill="#0f172a">${esc(title)}</text>
${ticks}<line x1="${pad.l}" x2="${pad.l}" y1="${pad.t}" y2="${pad.t + h}" stroke="#94a3b8"/>
<text x="${pad.l + w}" y="${pad.t + h + 18}" font-size="11" text-anchor="end" fill="#475569">${secs} s</text><text x="${pad.l}" y="${pad.t + h + 18}" font-size="11" fill="#475569">0 s</text>
${dots}${markEls}${legend}</svg>\n`;
}

module.exports = { toCsv, parseCsv, percentile, analyzeFailover, svgTimeline };
