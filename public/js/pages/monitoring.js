// Monitoring & Analytics: audit log (all users), storage usage analytics and
// Azure Monitor storage metrics. Cost figures are ESTIMATES and labelled so.
import { $, api, esc, stat, fmtSize, fmtTime, badge, loading, sourceNote, sparkline, can } from "../core.js";
import { activityList } from "./overview.js";

// Public list prices (USD, East US, Hot LRS), captured from the Azure Retail
// Prices API on 2026-12-11 – see COST_ESTIMATE.md. Estimates only.
const PRICE_PER_GB = { Hot: 0.0208, Cool: 0.0152, Cold: 0.0036, Archive: 0.00099 }; // first-tier "Data Stored" meters, LRS

export async function render(root) {
  root.innerHTML = `<div class="page-head"><div><h1>Monitoring &amp; Analytics</h1><p class="lead">Audit trail, storage usage and Azure Monitor metrics.</p></div></div><div id="b">${loading(4)}</div>`;
  const [act, files, metrics] = await Promise.all([api("/api/activity?scope=all&limit=200"), api("/api/files?scope=all"), can("infra.read") ? api("/api/metrics/azure").catch((e) => ({ configured: true, ok: false, error: e.message })) : null]);
  const t = act.totals || {};
  const failures = Object.entries(t).filter(([k]) => k.endsWith(":failure")).reduce((a, [, v]) => a + v, 0);
  const byTier = files.summary.byTier || {};
  const tierRows = Object.entries(byTier).map(([tier, v]) => ({ tier, ...v, est: ((v.bytes || 0) / 1024 ** 3) * (PRICE_PER_GB[tier] ?? PRICE_PER_GB.Hot) }));
  $("#b", root).innerHTML = `
    <div class="stats">
      ${stat("Uploads", t["upload:success"] ?? 0, { icon: "upload" })}${stat("Downloads / links", (t["download:success"] ?? 0) + (t["share-link:success"] ?? 0), { icon: "download" })}${stat("Deletes", t["delete:success"] ?? 0, { icon: "trash" })}${stat("Failed actions", failures, { icon: "alert", tone: failures ? "warn" : "" })}
    </div>
    <div class="grid-2">
      <section class="card"><h2>Storage by access tier</h2>
        <table class="table"><thead><tr><th>Tier</th><th>Files</th><th>Size</th><th>Est. monthly storage</th></tr></thead><tbody>${tierRows.map((r) => `<tr><td>${esc(r.tier)}</td><td>${r.count}</td><td>${fmtSize(r.bytes)}</td><td>~$${r.est.toFixed(4)}</td></tr>`).join("") || '<tr><td colspan="4" class="muted">No files.</td></tr>'}</tbody></table>
        ${sourceNote("<strong>Estimate</strong> from public list prices (capacity only; transactions, egress and other resources excluded). This is not Azure billing data – see Cost Management in the Azure Portal for actual charges.")}
      </section>
      <section class="card"><h2>Azure Monitor – storage account (24 h)</h2>
        ${!metrics ? '<p class="muted">Requires the infrastructure permission.</p>' : !metrics.configured ? '<p class="muted">Not configured (set AZURE_STORAGE_RESOURCE_ID and grant Monitoring Reader).</p>' : !metrics.ok ? `<p class="bad-text">${esc(metrics.error)}</p>` : `
          <dl class="kv"><dt>Transactions</dt><dd>${esc(metrics.transactions)} ${sparkline((metrics.series?.Transactions || []).map((p) => p.v), { label: "transactions" })}</dd>
          <dt>Availability</dt><dd>${esc(metrics.availability ?? "—")}%</dd><dt>Avg. end-to-end latency</dt><dd>${esc(metrics.avgE2ELatencyMs ?? "—")} ms</dd><dt>Used capacity</dt><dd>${fmtSize(metrics.usedCapacityBytes)}</dd></dl>
          ${sourceNote("Source: Azure Monitor platform metrics (delayed a few minutes).")}`}
      </section>
    </div>
    <section class="card"><h2>Audit log <small class="muted">(${esc(act.scope)} · ${act.persistence?.shared ? badge("shared across instances", "ok") : badge("this instance only", "warn")})</small></h2>
      ${activityList((act.events || []).slice(0, 12), { showUser: true })}
      ${(act.events || []).length > 12 ? `<details class="more"><summary>Show ${act.events.length - 12} older events</summary>${activityList(act.events.slice(12), { showUser: true })}</details>` : ""}
      ${sourceNote(`Persisted in ${esc(act.persistence?.container || "memory")}${act.persistence?.logAnalytics?.enabled ? " and sent to Log Analytics for Microsoft Sentinel" : ""}.`)}
    </section>`;
}
