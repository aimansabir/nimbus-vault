// Security Incidents (SOC): Microsoft Sentinel incidents, automated response
// actions, approvals and contained accounts.
import { $, api, enc, esc, can, badge, fmtTime, empty, loading, dialog, confirmDialog, toast, sourceNote } from "../core.js";

const SEV = { High: "bad", Medium: "warn", Low: "info", Informational: "neutral" };
const ACT = { applied: "ok", "awaiting-approval": "warn", rejected: "neutral", "skipped-protected": "info", resolved: "neutral", superseded: "neutral", recorded: "neutral", "target-unknown": "bad", processing: "info" };

export async function render(root) {
  root.innerHTML = `
    <div class="page-head"><div><h1>Security Incidents</h1><p class="lead">Incidents from Microsoft Sentinel and the automated responses taken by the Logic Apps playbooks.</p></div><button class="btn" id="r">Refresh</button></div>
    <section class="card" id="inc">${loading(3)}</section>
    <section class="card" id="acts">${loading(2)}</section>
    <section class="card" id="cont">${loading(1)}</section>`;

  // Each section loads on its own: a slow or failing Sentinel call never
  // blocks the response actions (and their Approve/Reject buttons).
  async function load(fresh = false) {
    await Promise.all([loadIncidents(fresh), loadActions(), loadContained()]);
  }
  const failed = (sel, title, err) => { $(sel, root).innerHTML = `<h2>${title}</h2><div class="banner-inline bad">${esc(err.message)}</div>`; };
  const decided = (a) => (!a.decidedBy ? "—" : `${a.status === "rejected" ? "Rejected" : ["superseded", "resolved"].includes(a.status) ? "Closed" : "Approved"} by ${esc(a.decidedBy)}<br>${fmtTime(a.decidedAt)}`);

  async function loadIncidents(fresh) {
    let inc;
    try { inc = await api(`/api/security/incidents${fresh ? "?fresh=1" : ""}`); } catch (err) { return failed("#inc", "Sentinel incidents", err); }
    $("#inc", root).innerHTML = `<h2>Sentinel incidents</h2>${!inc.configured
      ? empty("Microsoft Sentinel is not connected", "Set SENTINEL_WORKSPACE_ID and give the app identity the Microsoft Sentinel Reader role (see SENTINEL_SETUP.md). No sample incidents are shown.")
      : `${inc.error ? `<div class="banner-inline bad">${esc(inc.error)}${inc.stale ? " Showing the last data received." : ""}</div>` : ""}
        ${inc.incidents.length ? `<table class="table"><thead><tr><th>#</th><th>Title</th><th>Severity</th><th>Status</th><th>Created</th><th>Alerts</th><th></th></tr></thead><tbody>${inc.incidents.map((i) => `<tr data-id="${esc(i.id)}"><td>${esc(i.number ?? "")}</td><td>${esc(i.title)}</td><td>${badge(i.severity, SEV[i.severity] || "neutral")}</td><td>${esc(i.status)}</td><td>${fmtTime(i.created)}</td><td>${esc(i.alertCount ?? "—")}</td><td><button class="btn btn-sm" data-open>Open</button></td></tr>`).join("")}</tbody></table>` : empty("No incidents", "Sentinel has not raised any incidents for this workspace.")}
        ${sourceNote(`Source: Microsoft Sentinel API${inc.fetchedAt ? `, fetched ${fmtTime(inc.fetchedAt)}` : ""}.`)}`}`;

  }

  async function loadActions() {
    let acts;
    try { acts = await api("/api/security/actions"); } catch (err) { return failed("#acts", "Response actions", err); }
    $("#acts", root).innerHTML = `<h2>Response actions</h2>
      <p class="muted small">Restrictions are applied automatically to the affected account only. Suspensions always wait for an administrator. Existing SAS links stay valid until they expire (at most ${esc(String(acts.sasMinutes ?? "SAS_EXPIRY_MINUTES"))} minutes).</p>
      <p class="small">Queue worker: ${acts.worker.enabled ? `${badge("listening", "ok")} ${esc(acts.worker.queue)}${acts.worker.lastError ? ` ${badge(acts.worker.lastError, "bad")}` : ""}` : badge("not configured", "neutral")}</p>
      ${acts.actions.length ? `<table class="table"><thead><tr><th>Requested</th><th>Action</th><th>Account</th><th>Rule / reason</th><th>Status</th><th>Decision</th><th></th></tr></thead><tbody>${acts.actions.map((a) => `<tr data-id="${esc(a.id)}"><td>${fmtTime(a.requestedAt)}<div class="small muted">${esc(a.requestedBy)}</div></td><td>${esc(a.action)}</td><td class="mono small">${esc(a.user)}</td><td>${esc(a.rule || "")}<div class="small muted">${esc(a.reason || "")}</div></td><td>${badge(a.status, ACT[a.status] || "neutral")}<div class="small muted">${esc(a.result || "")}</div></td><td class="small">${decided(a)}</td><td class="row-actions">${a.status === "awaiting-approval" && can("security.approve") ? `<button class="btn btn-sm btn-primary" data-d="approve">Approve</button><button class="btn btn-sm" data-d="reject">Reject</button>` : ""}</td></tr>`).join("")}</tbody></table>` : empty("No response actions yet")}`;

  }

  async function loadContained() {
    let cont;
    try { cont = await api("/api/security/contained"); } catch (err) { return failed("#cont", "Contained accounts", err); }
    $("#cont", root).innerHTML = `<h2>Contained accounts</h2>${cont.users.length ? `<table class="table"><thead><tr><th>Account</th><th>State</th><th>Reason</th><th>Since</th><th></th></tr></thead><tbody>${cont.users.map((u) => `<tr data-key="${esc(u.key)}"><td>${esc(u.name)}<div class="mono small muted">${esc(u.key)}</div></td><td>${u.status === "suspended" ? badge("suspended", "bad") : badge("restricted", "warn")}</td><td>${esc(u.restrictions.reason || "")}</td><td>${fmtTime(u.restrictions.since)}</td><td>${can("security.approve") ? '<button class="btn btn-sm" data-restore>Restore access</button>' : ""}</td></tr>`).join("")}</tbody></table>` : `<p class="muted">No account is restricted or suspended.</p>`}`;
  }

  root.addEventListener("click", async (e) => {
    const open = e.target.closest("[data-open]");
    if (open) return openIncident(open.closest("tr").dataset.id);
    const dec = e.target.closest("[data-d]");
    if (dec) {
      const tr = dec.closest("tr");
      const id = tr.dataset.id;
      const approve = dec.dataset.d === "approve";
      if (!(await confirmDialog({ title: approve ? "Approve this response?" : "Reject this response?", text: approve ? "The account will be suspended on every instance within seconds. Its existing SAS links stay valid until they expire." : "No action will be taken against the account.", confirm: approve ? "Approve" : "Reject", tone: approve ? "danger" : "primary" }))) return;
      const buttons = [...tr.querySelectorAll("[data-d]")];
      buttons.forEach((b) => { b.disabled = true; });
      try {
        await api(`/api/security/actions/${enc(id)}/decision`, { method: "POST", json: { decision: dec.dataset.d } });
        toast(approve ? "Suspension approved: the account is suspended" : "Response rejected: no action taken", "ok");
      } catch (err) {
        toast(err.message, "err");
        if (err.status !== 409) { buttons.forEach((b) => { b.disabled = false; }); return; } // 409 = already decided: refresh to show it
      }
      await Promise.all([loadActions(), loadContained()]);
      return;
    }
    const rest = e.target.closest("[data-restore]");
    if (rest) {
      const key = rest.closest("tr").dataset.key;
      if (!(await confirmDialog({ title: "Restore access?", text: "Removes the restriction/suspension and closes the open response actions for this account.", confirm: "Restore", tone: "primary" }))) return;
      rest.disabled = true;
      try { await api(`/api/security/users/${enc(key)}/restore-access`, { method: "POST", json: { note: "restored from SOC page" } }); toast("Access restored", "ok"); } catch (err) { toast(err.message, "err"); rest.disabled = false; return; }
      await Promise.all([loadActions(), loadContained()]);
      return;
    }
  });

  async function openIncident(id) {
    const body = document.createElement("div");
    body.innerHTML = loading(3);
    dialog({ title: "Incident", body, wide: true });
    try {
      const i = await api(`/api/security/incidents/${enc(id)}`);
      body.innerHTML = `
        <h3>${esc(i.title)} ${badge(i.severity, SEV[i.severity] || "neutral")}</h3>
        <dl class="kv"><dt>Status</dt><dd>${esc(i.status)}</dd><dt>Created</dt><dd>${fmtTime(i.created)}</dd><dt>Activity</dt><dd>${fmtTime(i.firstActivity)} – ${fmtTime(i.lastActivity)}</dd><dt>Rules</dt><dd class="mono small">${esc(i.rules.join(", ") || "—")}</dd>${i.url ? `<dt>Portal</dt><dd><a href="${esc(i.url)}" target="_blank" rel="noopener noreferrer">Open in Microsoft Sentinel</a></dd>` : ""}</dl>
        <h3>Alerts</h3>${i.alerts.length ? `<ul>${i.alerts.map((a) => `<li>${esc(a.name)} – ${esc(a.severity)} (${fmtTime(a.time)})</li>`).join("")}</ul>` : '<p class="muted">None returned.</p>'}
        <h3>Response actions</h3>${i.actions.length ? `<ul>${i.actions.map((a) => `<li>${esc(a.action)} ${esc(a.user)} → ${esc(a.status)}</li>`).join("")}</ul>` : '<p class="muted">None.</p>'}
        <h3>Analyst notes</h3><ul class="notes">${i.notes.map((n) => `<li><strong>${esc(n.author)}</strong> <span class="muted small">${fmtTime(n.at)}</span><p>${esc(n.text)}</p></li>`).join("") || '<li class="muted">No notes yet.</li>'}</ul>
        ${can("security.notes") ? `<label for="note">Add a note</label><textarea id="note" rows="3" maxlength="2000"></textarea><div class="row-actions"><button class="btn btn-primary" id="addNote">Add note</button><button class="btn" id="recRestrict">Recommend restriction…</button></div>` : ""}`;
      $("#addNote", body)?.addEventListener("click", async () => {
        const text = $("#note", body).value.trim();
        if (!text) return;
        try { await api(`/api/security/incidents/${enc(id)}/notes`, { method: "POST", json: { text } }); toast("Note added", "ok"); body.closest("dialog").close(); openIncident(id); } catch (err) { toast(err.message, "err"); }
      });
      $("#recRestrict", body)?.addEventListener("click", async () => {
        const user = prompt("Account key to restrict (e.g. entra:<tenant>:<object id>):");
        if (!user) return;
        try { await api("/api/security/actions/recommend", { method: "POST", json: { action: "restrict", user: user.trim(), incident: id, reason: $("#note", body).value.trim() } }); toast("Recommendation sent for approval", "ok"); load(); } catch (err) { toast(err.message, "err"); }
      });
    } catch (err) {
      body.innerHTML = `<div class="error-panel"><p>${esc(err.message)}</p></div>`;
    }
  }

  root.querySelector("#r").onclick = () => load(true);
  await load();
}
