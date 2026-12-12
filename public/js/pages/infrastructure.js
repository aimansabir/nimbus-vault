// Cloud Infrastructure: two clearly separated data sources –
//   1. application heartbeats (what each Nimbus Vault instance reports itself)
//   2. Azure's own view (VM power state from ARM, load balancer health probe
//      metrics from Azure Monitor).
// Layout from the team mockup. Nothing is simulated; missing data shows "—".
import { $, api, esc, badge, fmtTime, fmtDuration, empty, loading, sourceNote, sparkline, ico } from "../core.js";

const STATE = { healthy: "ok", "not-ready": "warn", unreachable: "bad", stopped: "neutral" };
const dot = (state) => `<span class="sdot ${STATE[state] || ""}" title="${esc(state)}"></span>`;
const ago = (s) => (s === null || s === undefined ? "—" : s < 60 ? `${s} s ago` : `${Math.round(s / 60)} min ago`);

export async function render(root) {
  root.innerHTML = `<div class="page-head"><div><h1>Cloud Infrastructure</h1><p class="lead">Application instances, availability and the cloud topology of Nimbus Vault on Microsoft Azure.</p></div><button class="btn" id="r">${ico("refresh")} Refresh</button></div><div id="b">${loading(4)}</div>`;
  let timer;
  const load = async (fresh = false) => {
    const [d, s] = await Promise.all([api(`/api/infra${fresh ? "?fresh=1" : ""}`), api("/api/status").catch(() => ({}))]);
    const a = d.azure;
    const inst = d.application.instances;
    const dev = d.application.localDev || [];
    const healthy = inst.filter((i) => i.state === "healthy").length;
    const lb = a.configured ? a.loadBalancer || {} : {};
    const region = s.region?.name || null;
    const byName = Object.fromEntries(inst.map((i) => [i.instance, i]));

    $("#b", root).innerHTML = `
      <div class="strip">
        <div>${ico("activity")}<div><small>Instance health</small><strong>${inst.length ? `${healthy} / ${inst.length} healthy` : "—"}</strong></div></div>
        <div>${ico("shieldCheck")}<div><small>Load balancer availability (30 min)</small><strong>${lb.frontendAvailability ?? "—"}${lb.frontendAvailability != null ? " %" : ""}</strong></div></div>
        <div>${ico("link")}<div><small>New connections (30 min)</small><strong>${lb.newConnectionsLast30Min ?? "—"}</strong></div></div>
        <div>${ico("cloud")}<div><small>Azure region</small><strong>${esc(region || "—")}${s.region?.zone ? ` <span class="muted small">zone ${esc(s.region.zone)}</span>` : ""}</strong></div></div>
      </div>

      <section class="card">
        <div class="card-head"><div><h2>Cloud topology</h2><p class="muted small">Live heartbeat status of the load balancer backends. Served by <strong>${esc(d.servedBy)}</strong>.</p></div>
          <span class="muted small">${dot("healthy")} healthy &nbsp; ${dot("unreachable")} no heartbeat</span></div>
        <div class="topo">
          <div class="topo-node">${ico("users")}Endpoint<small>Users / browsers (HTTPS)</small></div>
          <div class="topo-arrow"></div>
          <div class="topo-node">${ico("layers")}Load Balancer<small>Azure Standard LB · probe /health/ready</small></div>
          <div class="topo-arrow"></div>
          <div class="topo-group">
            <div class="topo-box"><header><span>${ico("cloud")} Production (Azure VMs)</span>${badge(`${healthy} / ${inst.length} healthy`, healthy === inst.length && inst.length ? "ok" : "warn")}</header>
              <div class="topo-vms">${inst.map((i) => `<div class="topo-vm">${ico("server")}<b>${esc(i.instance)}<small>backend · v${esc(i.version)}</small></b>${dot(i.state)}</div>`).join("") || '<span class="muted small">No heartbeats yet</span>'}</div></div>
            ${dev.length ? `<div class="topo-box dev"><header><span>${ico("monitor")} Local development (not behind the load balancer)</span></header>
              <div class="topo-vms">${dev.map((i) => `<div class="topo-vm">${ico("monitor")}<b>${esc(i.instance)}<small>shares the storage account</small></b>${dot(i.state)}</div>`).join("")}</div></div>` : ""}
          </div>
          <div class="topo-arrow"></div>
          <div class="topo-box"><header><span>Azure services</span></header>
            <ul class="svc-mini"><li>${ico("database")}Blob &amp; Table Storage</li><li>${ico("key")}Key Vault (secrets, TLS certificate)</li><li>${ico("shield")}Defender for Storage</li><li>${ico("activity")}Azure Monitor &amp; Log Analytics</li><li>${ico("lock")}Network Security Group</li></ul></div>
        </div>
      </section>

      <section class="card">
        <div class="card-head"><div><h2>Application instances</h2><p class="muted small">Heartbeat every ${d.application.heartbeatSeconds} s; unreachable after ${d.application.staleAfterSeconds} s without one.</p></div></div>
        ${inst.length ? `<div class="cards-3">${inst.map((i) => `<article class="inst ${i.current ? "current" : ""}"><header>${ico("server")}<strong>${esc(i.instance)}</strong>${badge(i.state, STATE[i.state] || "neutral")}</header>
          <dl><div><dt>Last heartbeat</dt><dd>${ago(i.secondsSinceHeartbeat)}</dd></div><div><dt>Uptime</dt><dd>${fmtDuration(i.uptimeSeconds)}</dd></div><div><dt>Requests / 5xx</dt><dd>${esc(i.requests ?? "—")} / ${esc(i.errors5xx ?? "—")}</dd></div><div><dt>Version</dt><dd>${esc(i.version)}</dd></div></dl>
          ${i.downSince ? `<p class="small bad-text" style="margin:.5rem 0 0">Down since ${fmtTime(i.downSince)}</p>` : ""}</article>`).join("")}</div>` : empty("No heartbeats yet")}
        ${sourceNote("Source: application-generated heartbeats in the shared state table (the app's own view, not Azure's).")}
      </section>

      <section class="card">
        <div class="card-head"><div><h2>Azure view</h2><p class="muted small">Virtual machines as Azure Resource Manager reports them, joined with each VM's heartbeat.</p></div></div>
        ${!a.configured ? empty("Azure monitoring not configured", esc(a.note || "")) : `
          <div class="table-frame"><table class="table"><thead><tr><th>VM</th><th>Power state</th><th>Provisioning</th><th>Health (heartbeat)</th><th>Uptime</th><th>Version</th><th>Zone</th></tr></thead><tbody>${(a.vms || []).map((v) => { const h = byName[v.name]; return `<tr>
            <td><span class="fname">${ico("monitor")}<span>${esc(v.name)}</span></span></td>
            <td>${v.error ? badge(v.error, "bad") : `${dot(/running/i.test(v.powerState) ? "healthy" : "not-ready")} ${esc(v.powerState)}`}</td>
            <td>${esc(v.provisioning || "—")}</td>
            <td>${h ? `${dot(h.state)} ${esc(h.state)} (${ago(h.secondsSinceHeartbeat)})` : '<span class="muted">no heartbeat</span>'}</td>
            <td>${h ? fmtDuration(h.uptimeSeconds) : "—"}</td><td>${h ? esc(h.version) : "—"}</td>
            <td>${esc(region || "")}${v.zone ? ` (zone ${esc(v.zone)})` : ""}</td></tr>`; }).join("")}</tbody></table></div>
          <details class="more"><summary>Load balancer health probe, last 30 minutes</summary>
            ${lb.error ? `<p class="bad-text">${esc(lb.error)}</p>` : `<table class="table"><thead><tr><th>Backend</th><th>Probe health</th><th>Trend</th></tr></thead><tbody>${(lb.backends || []).map((b) => `<tr><td class="mono">${esc(b.backend)}</td><td>${b.probeHealthPercent === null ? "—" : badge(`${Math.round(b.probeHealthPercent)}%`, b.healthy ? "ok" : "bad")}</td><td>${sparkline(b.history.map((h) => h.v), { max: 100, label: `probe health ${b.backend}` })}</td></tr>`).join("") || '<tr><td colspan="3" class="muted">No probe data yet.</td></tr>'}</tbody></table>
            <p class="small muted">Latest data point ${fmtTime(lb.lastDataPoint)}.</p>`}
          </details>
          ${sourceNote(`Source: ${esc(a.source)}, fetched ${fmtTime(a.fetchedAt)}. Azure Monitor metrics arrive 1–3 minutes late.`)}`}
      </section>

      <details class="more card"><summary>Instance events and measured failovers (${d.failoverHistory.length})</summary>
        ${d.failoverHistory.length ? `<table class="table"><thead><tr><th>Instance</th><th>Recovered</th><th>Outage (from heartbeats)</th></tr></thead><tbody>${d.failoverHistory.map((f) => `<tr><td>${esc(f.instance)}</td><td>${fmtTime(f.at)}</td><td>${fmtDuration(f.outageSeconds)}</td></tr>`).join("")}</tbody></table>` : '<p class="muted">No instance outage recorded yet.</p>'}
        <ul class="timeline">${d.events.slice(0, 15).map((e) => `<li><time>${fmtTime(e.at)}</time><div><strong>${esc(e.type)}</strong> ${esc(e.instance)} <span class="muted small">${esc(e.detail || "")}</span></div></li>`).join("")}</ul>
        ${sourceNote("User-facing downtime during a failover is measured separately with scripts/failover-test.js through the load balancer.")}
      </details>`;
    clearTimeout(timer);
    timer = setTimeout(() => load().catch(() => {}), 15_000);
  };
  $("#r", root).onclick = () => load(true);
  await load();
  return () => clearTimeout(timer);
}
