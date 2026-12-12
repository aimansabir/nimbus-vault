// Recovery Center: data protection status, recent recoveries, replica checks
// and (administrators) read-only recovery mode from the secondary account.
import { $, api, enc, esc, can, badge, fmtTime, empty, loading, toast, confirmDialog, copyText } from "../core.js";
import { activityList } from "./overview.js";

export async function render(root) {
  root.innerHTML = `<div class="page-head"><div><h1>Recovery Center</h1><p class="lead">Undo deletions, restore older versions and check the replicated copy in the secondary region.</p></div></div><div id="b">${loading(4)}</div>`;
  const load = async () => {
    const [r, files] = await Promise.all([api("/api/recovery"), api("/api/files")]);
    const sd = r.protection.softDelete;
    $("#b", root).innerHTML = `
      <div class="grid-3">
        <section class="card"><h2>Soft delete</h2><p>${sd === null ? badge("unknown", "neutral") + " (identity cannot read service properties)" : sd.enabled ? `${badge("on", "ok")} deleted files kept ${esc(sd.days)} days` : badge("off", "bad")}</p></section>
        <section class="card"><h2>Blob versioning</h2><p>${r.protection.versioning ? `${badge("detected", "ok")} every overwrite keeps the old version` : `${badge("not detected", "warn")} no version ids seen yet`}</p></section>
        <section class="card"><h2>Object replication</h2><p>${r.secondary ? `${badge("configured", "ok")} ${r.secondary.account ? `→ <span class="mono">${esc(r.secondary.account)}/${esc(r.secondary.container)}</span>` : ""}` : badge("not configured", "neutral")}</p></section>
      </div>
      <section class="card"><h2>Recovery mode</h2>
        <p>${r.mode.readFromSecondary ? `${badge("ON", "warn")} since ${fmtTime(r.mode.since)} by ${esc(r.mode.by)} – ${esc(r.mode.reason || "")}` : `${badge("off", "ok")} normal operation: reads and writes use the primary account.`}</p>
        <p class="muted small">Recovery mode serves listings and downloads from the replicated secondary account (read-only). It is for a regional storage outage; it is not a writable failover, and the newest changes may not have replicated yet.</p>
        ${r.canManage ? `<button class="btn ${r.mode.readFromSecondary ? "btn-primary" : "btn-danger-ghost"}" id="toggle" ${r.secondary ? "" : "disabled"}>${r.mode.readFromSecondary ? "End recovery mode" : "Start recovery mode…"}</button>` : ""}
      </section>
      ${r.secondary ? `<section class="card"><h2>Check a file's replica</h2>
        <div class="toolbar"><select id="fileSel" aria-label="File">${files.files.map((f) => `<option value="${esc(f.id)}">${esc(f.name)}</option>`).join("")}</select><button class="btn" id="check">Check replica</button><button class="btn" id="verify">Verify SHA-256</button></div>
        <div id="replica"></div></section>` : ""}
      <section class="card"><h2>Recent recovery operations</h2>${r.recentOperations.length ? activityList(r.recentOperations, { showUser: can("audit.read") }) : empty("Nothing recovered yet")}</section>`;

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
          ${s.integrity ? `<dt>Integrity</dt><dd>${s.integrity.match ? badge("SHA-256 identical", "ok") : badge("MISMATCH", "bad")}<div class="mono small">${esc(s.integrity.primarySha256 || "")}<br>${esc(s.integrity.replicaSha256 || "")}</div><div class="small muted">Replica read in ${esc(s.integrity.replicaReadMs)} ms</div></dd>` : ""}</dl>`;
        $("#repLink", out)?.addEventListener("click", async () => {
          try { const l = await api(`/api/recovery/replica/${enc(id)}/link`); await copyText(l.url); toast(`Replica link copied (expires ${fmtTime(l.expiresOn)})`, "ok"); } catch (err) { toast(err.message, "err"); }
        });
      } catch (err) { out.innerHTML = `<p class="bad-text">${esc(err.message)}</p>`; }
    };
    $("#check", root)?.addEventListener("click", () => check(false));
    $("#verify", root)?.addEventListener("click", () => check(true));
  };
  await load();
}
