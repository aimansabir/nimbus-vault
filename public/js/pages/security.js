// File Security Center: Defender for Storage scan results and pipeline events.
// Every number comes from the scan records the app stores (no sample data).
import { $, $$, api, esc, badge, fmtDate, fmtTime, scanStatus, empty, sourceNote, loading, ico } from "../core.js";
import { activityList } from "./overview.js";

const ACTION = { clean: "Released", quarantined: "Quarantined", pending: "Waiting for scan", failed: "Blocked (not scanned)" };

function donut(parts, total) {
  const r = 52, c = 2 * Math.PI * r;
  let offset = 0;
  const arcs = parts.filter((p) => p.value > 0).map((p) => {
    const len = (p.value / total) * c;
    const seg = `<circle cx="70" cy="70" r="${r}" fill="none" stroke="${p.color}" stroke-width="14" stroke-dasharray="${len.toFixed(2)} ${(c - len).toFixed(2)}" stroke-dashoffset="${(-offset).toFixed(2)}" transform="rotate(-90 70 70)"/>`;
    offset += len;
    return seg;
  }).join("");
  return `<svg class="donut" viewBox="0 0 140 140" role="img" aria-label="Scan results: ${parts.map((p) => `${p.label} ${p.value}`).join(", ")}">
    <circle cx="70" cy="70" r="${r}" fill="none" stroke="currentColor" stroke-opacity=".12" stroke-width="14"/>${arcs}
    <text x="70" y="70" text-anchor="middle" font-size="24" font-weight="700">${total}</text>
    <text x="70" y="90" text-anchor="middle" font-size="11" opacity=".7">records</text></svg>`;
}

export async function render(root) {
  root.innerHTML = `<div class="page-head"><div><h1>File Security</h1><p class="lead">Cloud file protection with malware scanning, quarantine and automated release.</p></div><button class="btn" id="r">${ico("refresh")} Refresh</button></div><div id="body">${loading(4)}</div>`;
  let selected = null;
  let data = null;

  function renderDetail() {
    const box = $("#detail", root);
    if (!box) return;
    const rec = data.records.find((x) => x.path === selected) || data.records[0];
    if (!rec) { box.innerHTML = `<h2>File details</h2>${empty("No scans yet")}`; return; }
    selected = rec.path;
    $$("#scanTable tr[data-path]", root).forEach((tr) => tr.classList.toggle("is-selected", tr.dataset.path === rec.path));
    const done = rec.status === "clean" || rec.status === "quarantined";
    const bad = rec.status === "quarantined" || rec.status === "failed";
    box.innerHTML = `
      <h2>File details</h2>
      <div class="fname" style="margin-bottom:.4rem">${ico("file")}<span title="${esc(rec.path)}">${esc(rec.name)}</span></div>
      <p class="muted small">Owner: <span class="mono">${esc(rec.ownerKey || "shared")}</span></p>
      <h3>Scan timeline</h3>
      <ol class="steps">
        <li><span class="dot">${ico("check")}</span>${ico("cloudUp")}<div><strong>Uploaded to the incoming container</strong><small>${fmtTime(rec.uploadedAt)}</small></div></li>
        <li class="${done || rec.status === "failed" ? (bad ? "bad" : "") : "wait"}"><span class="dot">${ico(done ? (bad ? "x" : "check") : "clock")}</span>${ico("shield")}<div><strong>${done ? "Scanned by Defender for Storage" : rec.status === "failed" ? "Scan did not complete" : "Waiting for Defender scan"}</strong><small>${rec.scanFinishedAt ? fmtTime(rec.scanFinishedAt) : "—"}${rec.scanResult ? ` · ${esc(rec.scanResult)}` : ""}</small></div></li>
        <li class="${rec.status === "clean" ? "" : bad ? "bad" : "wait"}"><span class="dot">${ico(rec.status === "clean" ? "check" : bad ? "lock" : "clock")}</span>${ico(rec.status === "clean" ? "layers" : "lock")}<div><strong>${rec.status === "clean" ? "Released to the user's files" : rec.status === "quarantined" ? "Moved to the quarantine container" : rec.status === "failed" ? "Kept blocked, never released" : "Release pending"}</strong><small>${ACTION[rec.status] || esc(rec.status)}</small></div></li>
      </ol>
      ${rec.status === "quarantined"
        ? `<div class="alert-box">${ico("bug")}<div><strong>Malware detected</strong><small>${esc(rec.threats?.join(", ") || "Threat found")} · Action: quarantined</small></div></div>`
        : rec.status === "clean" ? `<div class="alert-box ok">${ico("shieldCheck")}<div><strong>No threats found</strong><small>Action: released</small></div></div>`
        : rec.status === "failed" ? `<div class="alert-box">${ico("alert")}<div><strong>Not scanned</strong><small>${esc(rec.lastError || "The file stays blocked.")}</small></div></div>` : ""}`;
  }

  const load = async () => {
    data = await api("/api/security/scans");
    const body = $("#body", root);
    if (data.mode === "off") {
      body.innerHTML = `<section class="card">${empty("Malware scanning is off", "This deployment runs the core (Task 4) profile: files go straight to the uploads container. Deploy the <strong>security</strong> profile to enable Defender for Storage on-upload scanning (see MALWARE_PROTECTION.md).")}</section>`;
      return;
    }
    const c = data.counts;
    const clean = c.clean || 0, threats = c.quarantined || 0, pending = c.pending || 0, failed = c.failed || 0;
    const total = clean + threats + pending + failed;
    const pct = (n) => (total ? `${((n / total) * 100).toFixed(n && n / total < 0.01 ? 2 : 1)}%` : "0%");
    const parts = [
      { label: "Clean", value: clean, color: "#3a74ff" },
      { label: "Threats (quarantined)", value: threats, color: "#ff5f72" },
      { label: "Waiting for scan", value: pending, color: "#f5b93e" },
      { label: "Scan failed", value: failed, color: "#8a99b6" },
    ];
    body.innerHTML = `
      <div class="strip">
        <div>${ico("shield")}<div><small>Files scanned</small><strong>${clean + threats}</strong><small>by Defender for Storage</small></div></div>
        <div>${ico("bug")}<div><small>Threats detected</small><strong>${threats}${threats ? ` ${badge("quarantined", "bad")}` : ""}</strong><small>moved to the quarantine container</small></div></div>
        <div>${ico("clock")}<div><small>Waiting or failed</small><strong>${pending + failed}${failed ? ` ${badge(`${failed} failed`, "warn")}` : ""}</strong><small>${failed ? "failed files are never released" : "released once scanned clean"}</small></div></div>
        <div>${ico("shieldCheck")}<div><small>Files clean</small><strong>${clean}</strong><small>released to their owners</small></div></div>
      </div>
      <div class="sec-layout">
        <section class="card"><h2>File protection workflow</h2>
          <div class="workflow">
            <div class="wf-step"><div class="wf-ic">${ico("cloudUp")}</div><strong>Upload to cloud</strong><small>Incoming container</small></div>
            <span class="wf-arrow" aria-hidden="true">→</span>
            <div class="wf-step"><div class="wf-ic">${ico("shield")}</div><strong>Scan</strong><small>Defender for Storage</small></div>
            <span class="wf-arrow" aria-hidden="true">→</span>
            <div class="wf-step ok"><div class="wf-ic">${ico("shieldCheck")}</div><strong>Protect</strong><small>Quarantine threats</small></div>
            <span class="wf-arrow" aria-hidden="true">→</span>
            <div class="wf-step"><div class="wf-ic">${ico("layers")}</div><strong>Release</strong><small>Clean files only</small></div>
          </div>
        </section>
        <section class="card"><h2>Scan status</h2>
          <div class="donut-wrap">${donut(parts, total)}
            <ul class="legend">${parts.map((p) => `<li><i style="background:${p.color}"></i><span>${esc(p.label)}</span><b>${p.value}<small>(${pct(p.value)})</small></b></li>`).join("")}</ul>
          </div>
        </section>
      </div>
      <div class="md" style="margin-top:1rem">
        <section class="card"><div class="card-head"><h2>Recent scan results</h2><span class="muted small">${data.records.length} record${data.records.length === 1 ? "" : "s"}</span></div>
          ${data.records.length ? `<div class="table-frame"><table class="table" id="scanTable"><thead><tr><th>Time</th><th>File</th><th>Result</th><th>Action</th></tr></thead><tbody>${data.records.map((r) => `<tr class="selectable" data-path="${esc(r.path)}"><td>${fmtDate(r.scanFinishedAt || r.uploadedAt)}</td><td><div class="fname">${ico("file")}<span title="${esc(r.path)}">${esc(r.name)}</span></div></td><td>${scanStatus(r.status)}${r.threats?.length ? `<div class="small bad-text">${esc(r.threats.join(", "))}</div>` : ""}</td><td>${esc(ACTION[r.status] || r.status)}</td></tr>`).join("")}</tbody></table></div>` : empty("No scans yet")}
          ${sourceNote("Source: scan results delivered by Microsoft Defender for Storage through Azure Event Grid, stored in the shared state table.")}
        </section>
        <aside class="card md-panel" id="detail"></aside>
      </div>
      <details class="more card" style="margin-top:1rem"><summary>Pipeline events (${data.events.length})</summary>${activityList(data.events, { showUser: false })}</details>`;
    $("#scanTable", root)?.addEventListener("click", (e) => {
      const tr = e.target.closest("tr[data-path]");
      if (tr) { selected = tr.dataset.path; renderDetail(); }
    });
    renderDetail();
  };
  $("#r", root).onclick = load;
  await load();
}
