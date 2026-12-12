// Overview: a role-aware summary. Each block appears only if the server sent it
// (the server decides what each role may see).
import { api, esc, can, session, stat, fmtSize, fmtDate, badge, ico } from "../core.js";

const EVENT_LABEL = { upload: "Uploaded", download: "Download link", "share-link": "Shared", "share-link.used": "Share link opened", delete: "Deleted", recover: "Recovered", "restore-version": "Restored version", "new-version": "New version", "tier-change": "Tier changed", login: "Signed in", logout: "Signed out", "sas.preview": "Previewed", "scan.clean": "Scan: clean", "scan.failed": "Scan failed", "malware.detected": "Malware detected", "soar.action": "Automated response", "access.denied": "Access denied", "account.suspended": "Account suspended", "instance.started": "Instance started", "instance.unreachable": "Instance unreachable", "instance.recovered": "Instance recovered", "recovery.verify": "Recovery verified", "recovery.mode": "Recovery mode", "incident.note": "Incident note", "file.processed": "File processed", "user.created": "User created", "user.roles": "Roles changed", "user.password-reset": "Password reset" };
const label = (t) => EVENT_LABEL[t] || String(t || "").replace(/[.-]/g, " ").replace(/^./, (c) => c.toUpperCase());
// Shorten ISO timestamps inside detail text ("expires 2026-12-12T00:48:06.653Z" -> "expires 00:48").
const tidy = (d) => String(d || "").replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g, (iso) => new Date(iso).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" }));

export function activityList(events, { showUser = false } = {}) {
  if (!events?.length) return `<p class="muted">No activity yet.</p>`;
  return `<ul class="timeline">${events.map((e) => `<li class="${e.outcome === "failure" ? "fail" : ""}"><time datetime="${esc(e.time)}">${fmtDate(e.time)}</time><div><strong>${esc(label(e.type))}</strong> ${e.file ? `<span class="mono">${esc(String(e.file).split("/").pop())}</span>` : ""} ${e.outcome === "failure" ? badge("failed", "bad") : ""}<div class="muted small">${showUser ? `${esc(e.user || "")} · ` : ""}${esc(tidy(e.detail))}${e.instance ? ` · ${esc(e.instance)}` : ""}</div></div></li>`).join("")}</ul>`;
}

// ---- Overview widgets (all values come from /api/overview; nothing is invented) ----
const KIND_COLOR = { image: "#4f8cff", document: "#3ccf7f", media: "#b07cff", archive: "#f5b93e", other: "#8a9bbd" };
const TIER_COLOR = { Hot: "#ff7a59", Cool: "#4f8cff", Cold: "#7fc8ff", Archive: "#8a9bbd", Unknown: "#5b6b8a" };

function ring(parts, centre, sub) {
  const total = parts.reduce((a, p) => a + p.value, 0);
  const r = 52, c = 2 * Math.PI * r;
  let off = 0;
  const arcs = total ? parts.filter((p) => p.value > 0).map((p) => {
    const len = (p.value / total) * c;
    const seg = `<circle cx="70" cy="70" r="${r}" fill="none" stroke="${p.color}" stroke-width="13" stroke-dasharray="${len.toFixed(2)} ${(c - len).toFixed(2)}" stroke-dashoffset="${(-off).toFixed(2)}" transform="rotate(-90 70 70)"/>`;
    off += len;
    return seg;
  }).join("") : "";
  return `<svg class="donut" viewBox="0 0 140 140" role="img" aria-label="${esc(parts.map((p) => `${p.label} ${p.value}`).join(", "))}">
    <circle cx="70" cy="70" r="${r}" fill="none" stroke="currentColor" stroke-opacity=".12" stroke-width="13"/>${arcs}
    <text x="70" y="70" text-anchor="middle" font-size="26" font-weight="700">${esc(centre)}</text>
    <text x="70" y="91" text-anchor="middle" font-size="11.5" opacity=".75">${esc(sub)}</text></svg>`;
}

// Status of one architecture node / service row: [badge text, tone] or null if this role can't see it.
function serviceStates(svc, infra) {
  const la = svc.logAnalytics, se = svc.sentinel;
  return {
    blob: [svc.blobStorage ? "Connected" : "Unavailable", svc.blobStorage ? "ok" : "bad"],
    table: [svc.sharedState ? "Connected" : "Unavailable", svc.sharedState ? "ok" : "bad"],
    logs: infra ? (la?.enabled ? [la.lastError ? "Error" : "Sending", la.lastError ? "bad" : "warn"] : ["Off", "neutral"]) : null,
    sentinel: infra ? (se?.configured ? [se.lastError ? "Error" : "Connected", se.lastError ? "bad" : "ok"] : ["Not connected", "neutral"]) : null,
    soar: infra ? [svc.soar ? "Listening" : "Off", svc.soar ? "ok" : "neutral"] : null,
    appInsights: infra ? [svc.applicationInsights ? "On" : "Off", svc.applicationInsights ? "ok" : "neutral"] : null,
  };
}

const PILL_ICON = { ok: "check", warn: "clock", bad: "alert", neutral: "info" };
const pill = ([text, tone]) => `<span class="pill pill-${tone}">${ico(PILL_ICON[tone])}${esc(text)}</span>`;
const dot = (st) => (st ? `<i class="arch-dot dot-${st[1]}" title="${esc(st[0])}"></i>` : "");

function archNode(icon, title, sub, st) {
  return `<div class="arch-node">${dot(st)}${ico(icon)}<strong>${esc(title)}</strong>${sub ? `<small>${esc(sub)}</small>` : ""}</div>`;
}

function feed(events, showUser) {
  if (!events?.length) return `<p class="muted">No activity yet.</p>`;
  return `<ol class="feed">${events.slice(0, 4).map((e) => {
    const tone = e.outcome === "failure" ? "bad" : /recover|restore/.test(e.type) ? "ok" : "info";
    const meta = [showUser ? e.user : "", e.file ? String(e.file).split("/").pop() : "", tidy(e.detail), e.instance].filter(Boolean).map(esc).join(" · ");
    return `<li class="feed-${tone}"><span class="feed-dot">${tone === "ok" ? ico("check") : ""}</span><div class="feed-body"><strong>${esc(label(e.type))}</strong>${e.outcome === "failure" ? ` ${badge("failed", "bad")}` : ""}<div class="muted small">${meta}</div></div><time datetime="${esc(e.time)}">${fmtDate(e.time)}</time></li>`;
  }).join("")}</ol>`;
}

export async function render(root) {
  root.innerHTML = `<div class="page-head hero"><div><h1>Welcome, ${esc(session.me.name)}</h1><p class="lead">Your cloud storage and security in Azure, at a glance.</p></div></div><div id="ov" class="page-loading">Loading…</div>`;
  const o = await api("/api/overview");
  const s = o.storage || {};
  const svc = o.services || {};
  const infra = can("infra.read");
  const st = serviceStates(svc, infra);
  const scanOn = s.scanning && s.scanning !== "off";
  const inst = o.instances;

  // --- four headline cards (each falls back to something this role is allowed to see) ---
  const cards = [
    stat("Files", s.fileCount ?? "—", { icon: "files", hint: s.error ? esc(s.error) : `${fmtSize(s.totalBytes)} stored` }),
    o.incidents
      ? stat("Incidents", o.incidents.configured ? o.incidents.active : "—", { icon: "alert", tone: o.incidents.active ? "bad" : o.incidents.configured ? "ok" : "", hint: !o.incidents.configured ? "Sentinel not connected" : o.incidents.error ? esc(o.incidents.error) : `Active in Microsoft Sentinel${o.contained ? ` · ${o.contained} account${o.contained === 1 ? "" : "s"} contained` : ""}` })
      : stat("Recently deleted", s.trashCount ?? 0, { icon: "history", hint: "Recoverable from the Recovery Center" }),
    o.pipeline
      ? stat("Pipeline", o.pipeline.pending, { icon: "layers", tone: o.pipeline.quarantined || o.pipeline.failed ? "warn" : "", hint: `waiting · ${o.pipeline.quarantined} quarantined · ${o.pipeline.failed} failed` })
      : stat("Malware scan", scanOn ? `${s.clean ?? 0} clean` : "Off", { icon: "shieldCheck", tone: scanOn ? (s.unverified ? "warn" : "ok") : "", hint: scanOn ? `${s.unverified ?? 0} not verified yet` : "Scanning is not enabled" }),
    inst
      ? stat("Healthy instances", inst.total ? `${inst.healthy} / ${inst.total}` : "—", { icon: "activity", tone: !inst.total ? "" : inst.healthy < inst.total ? "warn" : "ok", hint: !inst.total ? "No heartbeats recorded yet" : inst.healthy < inst.total ? `${inst.total - inst.healthy} not reporting heartbeats` : "All application heartbeats OK" })
      : stat("Served by", esc(o.instance || "—"), { icon: "server", hint: "Instance that answered this page" }),
  ];

  // --- security & storage summary: scan coverage if scanning is on, otherwise file types ---
  const parts = scanOn
    ? [
        { label: "Clean", value: s.clean ?? 0, color: "#3ccf7f" },
        { label: "Not verified", value: s.unverified ?? 0, color: "#f5b93e" },
        ...(o.pipeline ? [{ label: "Quarantined", value: o.pipeline.quarantined, color: "#ff6b7a" }] : []),
      ]
    : Object.entries(s.byKind || {}).map(([k, v]) => ({ label: k[0].toUpperCase() + k.slice(1), value: v.count, color: KIND_COLOR[k] || KIND_COLOR.other }));
  const partTotal = parts.reduce((a, p) => a + p.value, 0);
  const pct = (v) => (partTotal ? `${Math.round((v / partTotal) * 100)}%` : "0%");
  const tiers = Object.entries(s.byTier || {}).filter(([, v]) => v.bytes > 0 || v.count > 0);
  const tierBytes = tiers.reduce((a, [, v]) => a + v.bytes, 0);

  root.querySelector("#ov").outerHTML = `
    <div class="stats stats-4">${cards.join("")}</div>

    <div class="ov-row">
      <section class="card arch-card">
        <div class="card-head"><div><h2>Cloud architecture</h2><p class="muted small">Nimbus Vault on Azure: core services and data flow.</p></div>
          ${infra ? `<a class="btn btn-sm" href="#/infrastructure">View infrastructure ${ico("link")}</a>` : ""}</div>
        <div class="arch">
          ${archNode("users", "Users & Apps", inst?.total ? `via load balancer → ${inst.total} VM${inst.total === 1 ? "" : "s"}` : "", null)}
          <span class="arch-arrow" aria-hidden="true"></span>
          <div class="arch-cloud">
            <div class="arch-cloud-head"><svg class="az-mark" viewBox="0 0 24 24" aria-hidden="true"><path d="M9.4 3h5.2L8.3 21H2.9z" fill="#4f9bff"/><path d="M15.4 6.6 21.1 21H10.9l3.4-3.9h-3z" fill="#2f6bff"/></svg> Microsoft Azure</div>
            <div class="arch-cloud-body">
              ${archNode("database", "Blob Storage", "Files", st.blob)}
              ${archNode("layers", "Table Storage", "Shared state", st.table)}
              ${archNode("shield", "Microsoft Sentinel", "Security", st.sentinel)}
            </div>
          </div>
          <span class="arch-arrow" aria-hidden="true"></span>
          ${archNode("activity", "Monitoring & Analytics", infra ? "Log Analytics · App Insights" : "", st.logs)}
        </div>
        ${infra ? `<p class="arch-legend small muted"><span><i class="arch-dot dot-ok"></i>connected</span><span><i class="arch-dot dot-warn"></i>sending</span><span><i class="arch-dot dot-neutral"></i>off</span><span><i class="arch-dot dot-bad"></i>error</span></p>` : ""}
      </section>

      <section class="card">
        <div class="card-head"><h2>Service status</h2>${infra ? `<a class="btn btn-sm" href="#/settings">View all</a>` : ""}</div>
        <ul class="svc-list">
          <li>${pill(st.blob)}<span>Azure Blob Storage</span></li>
          <li>${pill(st.table)}<span>Shared state (Azure Table storage)</span></li>
          ${svc.recoveryMode ? `<li>${pill(["Recovery mode", "warn"])}<span>Reading from the replica</span></li>` : ""}
          ${infra ? `
          <li>${pill(st.logs)}<span>Log Analytics (security events)</span></li>
          <li>${pill(st.sentinel)}<span>Microsoft Sentinel</span></li>
          <li>${pill(st.soar)}<span>Automated response (SOAR)</span></li>
          <li>${pill(st.appInsights)}<span>Application Insights</span></li>` : ""}
        </ul>
        <p class="muted small svc-foot">Answered by <strong>${esc(o.instance)}</strong> · ${fmtDate(o.generatedAt)}</p>
      </section>
    </div>

    <div class="ov-row ov-row-b">
      <section class="card">
        <div class="card-head"><h2>Recent activity</h2>${can("audit.read") ? `<a class="btn btn-sm" href="#/monitoring">View activity</a>` : `<a class="btn btn-sm" href="#/recovery">Recovery Center</a>`}</div>
        ${feed(o.activity, can("audit.read"))}
      </section>

      <section class="card">
        <div class="card-head"><h2>Security &amp; storage summary</h2><span class="muted small">${scanOn ? "Malware scan results" : "Files by type"} · live</span></div>
        <div class="summary">
          <div class="summary-ring">${ring(parts, String(scanOn ? partTotal : s.fileCount ?? 0), scanOn ? "scanned files" : "files")}
            <ul class="legend">${parts.length ? parts.map((p) => `<li><i style="background:${p.color}"></i><span>${esc(p.label)}</span><b>${p.value}<small>${pct(p.value)}</small></b></li>`).join("") : `<li class="muted">No files yet</li>`}</ul>
          </div>
          <div class="summary-store">
            <div class="store-head">${ico("database")}<div><span class="muted small">Storage (blob)</span><div class="store-value">${fmtSize(s.totalBytes || 0)}</div>
              <span class="muted small">${s.fileCount ?? 0} file${s.fileCount === 1 ? "" : "s"} · ${s.previousVersions ?? 0} older version${s.previousVersions === 1 ? "" : "s"} · ${s.trashCount ?? 0} recently deleted</span></div></div>
            ${tiers.length ? `<div class="tierbar" role="img" aria-label="${esc(tiers.map(([t, v]) => `${t} ${fmtSize(v.bytes)}`).join(", "))}">${tiers.map(([t, v]) => `<span style="flex:${Math.max(v.bytes, tierBytes ? tierBytes * 0.02 : 1)};background:${TIER_COLOR[t] || TIER_COLOR.Unknown}" title="${esc(t)}: ${fmtSize(v.bytes)}"></span>`).join("")}</div>
            <ul class="tier-legend small">${tiers.map(([t, v]) => `<li><i style="background:${TIER_COLOR[t] || TIER_COLOR.Unknown}"></i>${esc(t)} tier <b>${v.count}</b></li>`).join("")}</ul>` : `<div class="tierbar"></div><p class="muted small">No blobs stored yet.</p>`}
          </div>
        </div>
      </section>
    </div>`;
}
