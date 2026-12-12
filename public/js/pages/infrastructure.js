// Cloud Infrastructure: two clearly separated data sources –
//   1. application heartbeats (what each Nimbus Vault instance reports itself)
//   2. Azure's own view (VM power state from ARM, load balancer health probe
//      metrics from Azure Monitor).
// Nothing is simulated; missing data is shown as missing.
import { $, api, esc, badge, fmtTime, fmtDuration, empty, loading, sourceNote, sparkline } from "../core.js";

const STATE = { healthy: "ok", "not-ready": "warn", unreachable: "bad", stopped: "neutral" };

export async function render(root) {
  root.innerHTML = `<div class="page-head"><div><h1>Cloud Infrastructure</h1><p class="lead">Application instances (heartbeats) and, when deployed on Azure, the VMs and load balancer as Azure reports them.</p></div><button class="btn" id="r">Refresh</button></div><div id="b">${loading(4)}</div>`;
  let timer;
  const load = async (fresh = false) => {
    const d = await api(`/api/infra${fresh ? "?fresh=1" : ""}`);
    const a = d.azure;
    $("#b", root).innerHTML = `
      <section class="card"><h2>Application instances</h2>
        <p class="muted small">This page was served by <strong>${esc(d.servedBy)}</strong> · profile <strong>${esc(d.profile)}</strong> · heartbeat every ${d.application.heartbeatSeconds} s, unreachable after ${d.application.staleAfterSeconds} s.</p>
        ${d.application.instances.length ? `<div class="instances">${d.application.instances.map((i) => `<article class="instance ${i.current ? "current" : ""}"><header><h3>${esc(i.instance)}</h3>${badge(i.state, STATE[i.state] || "neutral")}</header>
          <dl class="kv small"><dt>Last heartbeat</dt><dd>${i.secondsSinceHeartbeat} s ago</dd><dt>Uptime</dt><dd>${fmtDuration(i.uptimeSeconds)}</dd><dt>Requests / 5xx</dt><dd>${esc(i.requests ?? "—")} / ${esc(i.errors5xx ?? "—")}</dd><dt>Version</dt><dd>${esc(i.version)}</dd>${i.downSince ? `<dt>Down since</dt><dd>${fmtTime(i.downSince)}</dd>` : ""}</dl></article>`).join("")}</div>` : empty("No heartbeats yet")}
        ${(d.application.localDev || []).length ? `<details class="more small"><summary>${d.application.localDev.length} local development ${d.application.localDev.length === 1 ? "copy" : "copies"} sharing this storage — not behind the load balancer</summary><p class="muted">${d.application.localDev.map((i) => `${esc(i.instance)} (${esc(i.state)}, last heartbeat ${i.secondsSinceHeartbeat} s ago)`).join(" · ")}. These are not counted as backends and never trigger failover events.</p></details>` : ""}
        ${sourceNote("Source: application-generated heartbeats in the shared state table. This is the app's own view, not Azure's.")}
      </section>
      <section class="card"><h2>Azure view</h2>
        ${!a.configured ? empty("Azure monitoring not configured", esc(a.note || "")) : `
          <h3>Virtual machines</h3>
          <table class="table"><thead><tr><th>VM</th><th>Power state</th><th>Provisioning</th><th>Zone</th></tr></thead><tbody>${(a.vms || []).map((v) => `<tr><td>${esc(v.name)}</td><td>${v.error ? badge(v.error, "bad") : badge(v.powerState, /running/i.test(v.powerState) ? "ok" : "warn")}</td><td>${esc(v.provisioning || "—")}</td><td>${esc(v.zone || "—")}</td></tr>`).join("")}</tbody></table>
          <h3>Load balancer health probe (last 30 min)</h3>
          ${a.loadBalancer?.error ? `<p class="bad-text">${esc(a.loadBalancer.error)}</p>` : `
            <table class="table"><thead><tr><th>Backend</th><th>Probe health</th><th>Trend</th></tr></thead><tbody>${(a.loadBalancer?.backends || []).map((b) => `<tr><td>${esc(b.backend)}</td><td>${b.probeHealthPercent === null ? "—" : `${badge(`${Math.round(b.probeHealthPercent)}%`, b.healthy ? "ok" : "bad")}`}</td><td>${sparkline(b.history.map((h) => h.v), { max: 100, label: `probe health ${b.backend}` })}</td></tr>`).join("") || '<tr><td colspan="3" class="muted">No probe data yet (metrics appear a few minutes after deployment).</td></tr>'}</tbody></table>
            <p class="small">Frontend availability: ${a.loadBalancer?.frontendAvailability ?? "—"}% · bytes: ${a.loadBalancer?.bytesLast30Min ?? "—"} · new connections: ${a.loadBalancer?.newConnectionsLast30Min ?? "—"} · latest data point: ${fmtTime(a.loadBalancer?.lastDataPoint)}</p>`}
          ${sourceNote(`Source: ${esc(a.source)}, fetched ${fmtTime(a.fetchedAt)}. Azure Monitor metrics arrive with a delay of about 1–3 minutes.`)}`}
      </section>
      <section class="card"><h2>Instance events &amp; measured failovers</h2>
        ${d.failoverHistory.length ? `<table class="table"><thead><tr><th>Instance</th><th>Recovered</th><th>Outage (measured from heartbeats)</th></tr></thead><tbody>${d.failoverHistory.map((f) => `<tr><td>${esc(f.instance)}</td><td>${fmtTime(f.at)}</td><td>${fmtDuration(f.outageSeconds)}</td></tr>`).join("")}</tbody></table>` : '<p class="muted">No instance outage recorded yet.</p>'}
        <ul class="timeline">${d.events.map((e) => `<li><time>${fmtTime(e.at)}</time><div><strong>${esc(e.type)}</strong> ${esc(e.instance)} <span class="muted small">${esc(e.detail || "")}</span></div></li>`).join("")}</ul>
        ${sourceNote("User-facing downtime during a failover is measured separately with scripts/failover-test.js through the load balancer.")}
      </section>`;
    clearTimeout(timer);
    timer = setTimeout(() => load().catch(() => {}), 15_000);
  };
  $("#r", root).onclick = () => load(true);
  await load();
  return () => clearTimeout(timer);
}
