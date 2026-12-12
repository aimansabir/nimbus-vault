// Recovery Center: data protection status, recently deleted files (blob soft
// delete), version history (blob versioning), the audit trail of recovery
// operations and (when configured) the replica in the secondary region.
// Layout from the team mockup; every row comes from Blob Storage via the API.
import { $, $$, api, enc, esc, can, badge, fmtTime, fmtDate, fmtSize, extOf, empty, loading, toast, confirmDialog, copyText, ico } from "../core.js";
import { activityList } from "./overview.js";

export async function render(root) {
  root.innerHTML = `<div class="page-head"><div><h1>Recovery Center</h1><p class="lead">Restore deleted files, browse version history and check the replicated copy.</p></div></div><div id="b">${loading(4)}</div>`;
  const all = can("files.any") ? "?scope=all" : "";
  let tab = "deleted", sel = null, r = null, trash = [], files = [];

  const load = async () => {
    [r, { items: trash }, { files }] = await Promise.all([api("/api/recovery"), api(`/api/trash${all}`), api(`/api/files${all}`)]);
    const sd = r.protection.softDelete;
    $("#b", root).innerHTML = `
      <div class="strip">
        <div>${ico("trash")}<div><small>Soft delete</small><strong>${sd === null ? "Unknown" : sd.enabled ? `On ${badge("on", "ok")}` : `Off ${badge("off", "bad")}`}</strong><small>${sd?.enabled ? `Deleted files kept ${esc(sd.days)} days` : sd === null ? "Service properties not readable" : "Deletes are permanent"}</small></div></div>
        <div>${ico("layers")}<div><small>Versioning</small><strong>${r.protection.versioning ? `Detected ${badge("on", "ok")}` : "Not detected"}</strong><small>${r.protection.versioning ? "Every overwrite keeps the old version" : "No version ids seen yet"}</small></div></div>
        <div>${ico("cloud")}<div><small>Replication</small><strong>${r.secondary ? `Configured ${badge("on", "ok")}` : `Not configured`}</strong><small>${r.secondary?.account ? `→ ${esc(r.secondary.account)}` : "No secondary copy"}</small></div></div>
        <div>${ico("clock")}<div><small>Recovery window</small><strong>${sd?.enabled ? `${esc(sd.days)} days` : "—"}</strong><small>Restore within this period</small></div></div>
      </div>
      <div class="tabs-bar" role="tablist">
        <button role="tab" data-tab="deleted" aria-selected="${tab === "deleted"}">${ico("trash")} Recently deleted (${trash.length})</button>
        <button role="tab" data-tab="versions" aria-selected="${tab === "versions"}">${ico("layers")} Version history</button>
        <button role="tab" data-tab="audit" aria-selected="${tab === "audit"}">${ico("history")} Audit trail</button>
      </div>
      <div id="tabBody"></div>
      <div class="grid-2" style="margin-top:1rem">
        <section class="card"><div class="card-head"><h2>Replication status</h2>${r.secondary ? badge("configured", "ok") : badge("not configured", "neutral")}</div>
          ${r.secondary ? `
            <p class="small muted">Recovery mode: ${r.mode.readFromSecondary ? `${badge("ON", "warn")} since ${fmtTime(r.mode.since)} by ${esc(r.mode.by)}` : `${badge("off", "ok")} reads and writes use the primary account.`}</p>
            <div class="toolbar"><select id="fileSel" aria-label="File">${files.map((f) => `<option value="${esc(f.id)}">${esc(f.name)}</option>`).join("")}</select><button class="btn btn-sm" id="check">Check replica</button><button class="btn btn-sm" id="verify">Verify SHA-256</button></div>
            <div id="replica"></div>
            ${r.canManage ? `<button class="btn btn-sm ${r.mode.readFromSecondary ? "btn-primary" : "btn-danger-ghost"}" id="toggle">${r.mode.readFromSecondary ? "End recovery mode" : "Start recovery mode…"}</button>` : ""}`
          : `<div class="alert-box info">${ico("info")}<div><strong>No secondary copy</strong><small>Object replication to a second region (the DR profile) is designed in the Bicep templates but not deployed, so recovery here relies on soft delete and versioning in the primary account.</small></div></div>`}
        </section>
        <section class="card"><div class="card-head"><h2>Recent recovery operations</h2></div>${r.recentOperations.length ? activityList(r.recentOperations.slice(0, 5), { showUser: can("audit.read") }) : empty("Nothing recovered yet")}</section>
      </div>`;
    showTab();
    wireReplica();
  };

  function showTab() {
    $$(".tabs-bar [data-tab]", root).forEach((b) => b.setAttribute("aria-selected", String(b.dataset.tab === tab)));
    const body = $("#tabBody", root);
    if (tab === "deleted") {
      if (!sel || !trash.some((t) => t.id === sel)) sel = trash[0]?.id || null;
      body.innerHTML = `<div class="md"><section class="card">
          <div class="card-head"><div><h2>Deleted files</h2><p class="muted small">Files in soft delete, available to restore.</p></div></div>
          ${trash.length ? `<div class="table-frame"><table class="table"><thead><tr><th>Name</th><th>Deleted</th><th>Size</th><th>Type</th><th>Expires</th></tr></thead><tbody id="trows">${trash.map((t) => `<tr data-id="${esc(t.id)}" class="selectable ${t.id === sel ? "is-selected" : ""}">
            <td><span class="fname">${ico("file")}<span>${esc(t.name)}</span></span></td><td>${t.deletedOn ? fmtTime(t.deletedOn) : "—"}</td><td>${t.size == null ? "—" : fmtSize(t.size)}</td>
            <td>${badge((extOf(t.name) || "file").toUpperCase(), "neutral")}</td><td>${t.remainingRetentionDays == null ? (t.recoverableVia === "version" ? "via version" : "—") : `${esc(t.remainingRetentionDays)} days`}</td></tr>`).join("")}</tbody></table></div>`
          : empty("Nothing in recently deleted", "Deleted files appear here and can be restored until the retention period ends.")}
        </section><aside class="card md-panel" id="tpanel"></aside></div>`;
      trashPanel();
    } else if (tab === "versions") {
      body.innerHTML = `<section class="card"><div class="card-head"><div><h2>Version history</h2><p class="muted small">Every overwrite of a file keeps the previous version in Blob Storage.</p></div>
          ${files.length ? `<select id="vfile" aria-label="File">${files.map((f) => `<option value="${esc(f.id)}">${esc(f.name)}</option>`).join("")}</select>` : ""}</div>
        <div id="vlist">${files.length ? loading(2) : empty("No files yet")}</div></section>`;
      if (files.length) { $("#vfile", root).addEventListener("change", versions); versions(); }
    } else {
      body.innerHTML = `<section class="card"><div class="card-head"><div><h2>Audit trail</h2><p class="muted small">Deletes, recoveries, version restores and recovery-mode changes, from the activity log.</p></div></div>
        ${r.recentOperations.length ? activityList(r.recentOperations, { showUser: can("audit.read") }) : empty("No recovery operations yet")}</section>`;
    }
  }

  function trashPanel() {
    const box = $("#tpanel", root);
    const t = trash.find((x) => x.id === sel);
    if (!t) { box.innerHTML = empty("Select a file", "Choose a deleted file to see its details and restore it."); return; }
    box.innerHTML = `
      <div class="ph"><span class="file-lg">${ico("file")}</span><div><h2>${esc(t.name)}</h2>${badge("Deleted", "warn")} <span class="muted small">${t.deletedOn ? fmtTime(t.deletedOn) : ""}</span></div></div>
      <div class="prow"><span>Size</span><span>${t.size == null ? "—" : fmtSize(t.size)}</span></div>
      <div class="prow"><span>Type</span><span>${esc(t.contentType || "—")}</span></div>
      <div class="prow"><span>Deleted</span><span>${t.deletedOn ? fmtDate(t.deletedOn) : "—"}</span></div>
      <div class="prow"><span>Expires in</span><span>${t.remainingRetentionDays == null ? "—" : `${esc(t.remainingRetentionDays)} days`}</span></div>
      <div class="prow"><span>Recoverable via</span><span>${t.recoverableVia === "soft-delete" ? "Soft delete" : "Previous version"}</span></div>
      <div class="prow"><span>Versions kept</span><span>${esc(t.versionCount ?? 0)}</span></div>
      ${can("files.any") ? `<div class="prow"><span>Location</span><span class="mono small">${esc(t.id.split("/").slice(0, -1).join("/") || "/")}</span></div>` : ""}
      <div class="pact"><button class="btn btn-primary" id="restore">${ico("history")} Restore file</button></div>`;
    $("#restore", box).addEventListener("click", async (e) => {
      const btn = e.currentTarget; // currentTarget is cleared once the handler awaits
      btn.disabled = true;
      try { await api(`/api/trash/${enc(t.id)}/recover`, { method: "POST" }); toast(`${t.name} restored`, "ok"); sel = null; await load(); } catch (err) { toast(err.message, "err"); btn.disabled = false; }
    });
  }

  async function versions() {
    const id = $("#vfile", root).value;
    const out = $("#vlist", root);
    out.innerHTML = loading(2);
    try {
      const v = await api(`/api/files/${enc(id)}/versions`);
      out.innerHTML = v.versions.length ? `<div class="table-frame"><table class="table"><thead><tr><th>Version</th><th>Saved</th><th>Size</th><th>Scan</th><th></th></tr></thead><tbody>${v.versions.map((x) => `<tr>
          <td class="mono small">${esc(x.versionId)}${x.isCurrent ? ` ${badge("current", "info")}` : ""}</td><td>${fmtTime(x.modified)}</td><td>${fmtSize(x.size)}</td>
          <td>${x.scan ? badge(x.scan, x.scan === "clean" ? "ok" : "warn") : '<span class="muted">—</span>'}</td>
          <td class="row-actions">${x.isCurrent ? "" : `<button class="btn btn-sm" data-restore="${esc(x.versionId)}" ${x.restorable ? "" : 'disabled title="Never verified clean by the malware scanner"'}>Restore</button>`}</td></tr>`).join("")}</tbody></table></div>`
        : empty("No versions recorded", "Versions appear after a file is overwritten.");
      $$("[data-restore]", out).forEach((b) => b.addEventListener("click", async () => {
        if (!(await confirmDialog({ title: "Restore this version?", text: "The selected version becomes the current file. The current content is kept as an older version.", confirm: "Restore", tone: "primary" }))) return;
        b.disabled = true;
        try { await api(`/api/files/${enc(id)}/versions/${enc(b.dataset.restore)}/restore`, { method: "POST" }); toast("Version restored", "ok"); versions(); } catch (err) { toast(err.message, "err"); b.disabled = false; }
      }));
    } catch (err) { out.innerHTML = `<p class="bad-text">${esc(err.message)}</p>`; }
  }

  function wireReplica() {
    $("#toggle", root)?.addEventListener("click", async () => {
      const on = !r.mode.readFromSecondary;
      let reason = "";
      if (on) {
        reason = prompt("Reason for starting recovery mode (shown to administrators):") || "";
        if (!(await confirmDialog({ title: "Start recovery mode?", text: "All instances will read files from the secondary account and refuse uploads, deletions and other changes until you end recovery mode.", confirm: "Start recovery mode" }))) return;
      }
      try { await api("/api/recovery/mode", { method: "PUT", json: { readFromSecondary: on, reason } }); toast(on ? "Recovery mode started" : "Recovery mode ended", "ok"); load(); } catch (err) { toast(err.message, "err"); }
    });
    const check = async (verify) => {
      const id = $("#fileSel", root).value;
      const out = $("#replica", root);
      out.innerHTML = loading(1);
      try {
        const s = await api(`/api/recovery/replica/${enc(id)}${verify ? "?verify=1" : ""}`);
        out.innerHTML = `<dl class="kv"><dt>Primary</dt><dd>${s.primary?.error ? badge(s.primary.error, "bad") : `${fmtTime(s.primary.lastModified)} · ${esc(s.primary.size)} bytes`}</dd>
          <dt>Replication status</dt><dd>${s.rules.length ? s.rules.map((x) => badge(x.status || "unknown", x.status === "complete" ? "ok" : x.status === "failed" ? "bad" : "info")).join(" ") : '<span class="muted">not reported by the primary blob</span>'}</dd>
          <dt>Replica</dt><dd>${s.replica?.exists ? `${badge("present", "ok")} ${fmtTime(s.replica.lastModified)} · ${esc(s.replica.size)} bytes <button class="btn btn-sm" id="repLink">Get replica link</button>` : badge(s.replica?.error || "missing", "warn")}</dd>
          ${s.integrity ? `<dt>Integrity</dt><dd>${s.integrity.match ? badge("SHA-256 identical", "ok") : badge("MISMATCH", "bad")}<div class="mono small">${esc(s.integrity.primarySha256 || "")}<br>${esc(s.integrity.replicaSha256 || "")}</div></dd>` : ""}</dl>`;
        $("#repLink", out)?.addEventListener("click", async () => {
          try { const l = await api(`/api/recovery/replica/${enc(id)}/link`); await copyText(l.url); toast(`Replica link copied (expires ${fmtTime(l.expiresOn)})`, "ok"); } catch (err) { toast(err.message, "err"); }
        });
      } catch (err) { out.innerHTML = `<p class="bad-text">${esc(err.message)}</p>`; }
    };
    $("#check", root)?.addEventListener("click", () => check(false));
    $("#verify", root)?.addEventListener("click", () => check(true));
  }

  root.addEventListener("click", (e) => {
    const tb = e.target.closest(".tabs-bar [data-tab]");
    if (tb) { tab = tb.dataset.tab; showTab(); return; }
    const tr = e.target.closest("#trows tr[data-id]");
    if (tr) { sel = tr.dataset.id; $$("#trows tr[data-id]", root).forEach((x) => x.classList.toggle("is-selected", x.dataset.id === sel)); trashPanel(); }
  });
  await load();
}
