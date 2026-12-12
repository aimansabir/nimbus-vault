// Access Control (administrators): users, roles, status and restrictions.
// Layout from the team mockup: counts, a searchable user list and a detail
// panel with the selected user's real audit events (/api/activity).
import { $, $$, api, enc, esc, badge, fmtTime, fmtDate, loading, toast, dialog, confirmDialog, session, stat, ico, empty } from "../core.js";

const ROLE_LABEL = { user: "Storage user", analyst: "Security analyst", admin: "Administrator" };
const roleBadge = (r) => badge(ROLE_LABEL[r] || r, r === "admin" ? "info" : r === "analyst" ? "warn" : "neutral");
const isRestricted = (u) => u.restrictions.sasBlocked || u.restrictions.writeBlocked;
const statusBadge = (u) => (u.status === "suspended" ? badge("Suspended", "bad") : isRestricted(u) ? badge("Restricted", "warn") : badge("Active", "ok"));
const EVENT = { login: "Sign in", logout: "Sign out", upload: "Upload", download: "Download", "share-link": "Share link", delete: "Delete", recover: "Recover", "restore-version": "Restore version", "user.roles": "Roles changed", "user.status": "Status changed", "user.password-reset": "Password reset", "user.created": "User created" };

export async function render(root) {
  root.innerHTML = `<div class="page-head"><div><h1>Access Control</h1><p class="lead">Manage user access and permissions. The server checks roles on every request, on every instance.</p></div></div><div id="b">${loading(4)}</div>`;
  let users = [], mode = "local", sel = null, q = "";

  const rows = () => users.filter((u) => !q || `${u.name} ${u.key} ${u.roles.join(" ")}`.toLowerCase().includes(q)).map((u) => `
    <tr data-key="${esc(u.key)}" class="selectable ${u.key === sel ? "is-selected" : ""}">
      <td><strong>${esc(u.name)}</strong><div class="cell-sub">${esc(u.key)}</div></td>
      <td>${u.roles.map(roleBadge).join(" ")}</td>
      <td>${statusBadge(u)}</td>
      <td>${u.lastLoginAt ? fmtTime(u.lastLoginAt) : '<span class="muted">never</span>'}</td>
      <td class="row-actions"><button class="icon-dots" data-open aria-label="Details for ${esc(u.name)}">${ico("dots")}</button></td>
    </tr>`).join("") || `<tr><td colspan="5" class="muted">No users match.</td></tr>`;

  async function panel() {
    const box = $("#panel", root);
    const u = users.find((x) => x.key === sel);
    if (!u) { box.innerHTML = empty("Select a user", "Choose a user to see their account, roles and recent activity."); return; }
    const r = u.restrictions;
    box.innerHTML = `
      <div class="ph"><span class="avatar-lg">${esc((u.name || "?").slice(0, 1).toUpperCase())}</span><div><h2>${esc(u.name)}</h2><div class="mono">${esc(u.key)}</div></div></div>
      <h3 class="small">Account</h3>
      <div class="prow"><span>${ico("user")}Account type</span><span>${u.provider === "local" ? "Local" : esc(u.provider)}</span></div>
      <div class="prow"><span>${ico("clock")}Created</span><span>${u.createdAt ? fmtDate(u.createdAt) : "—"}</span></div>
      <div class="prow"><span>${ico("history")}Last sign-in</span><span>${u.lastLoginAt ? fmtTime(u.lastLoginAt) : "never"}</span></div>
      <div class="prow"><span>${ico("activity")}Status</span><span>${statusBadge(u)}</span></div>
      ${isRestricted(u) ? `<p class="small muted" style="margin:.4rem 0 0">Restricted by the automated response${r.incident ? ` (incident ${esc(r.incident)})` : ""}${r.since ? ` since ${fmtTime(r.since)}` : ""}: ${[r.sasBlocked && "no new share links", r.writeBlocked && "no file changes"].filter(Boolean).join(", ")}.</p>` : ""}
      <div class="psec"><h3>Assigned roles</h3>${u.roles.map(roleBadge).join(" ")}</div>
      <div class="pact">
        <button class="btn btn-sm" data-a="roles">${ico("key")} Edit roles</button>
        ${u.provider === "local" ? `<button class="btn btn-sm" data-a="pw">${ico("lock")} Reset password</button>` : ""}
        ${u.key === session.me.key ? "" : `<button class="btn btn-sm ${u.status === "suspended" ? "" : "btn-danger-ghost"}" data-a="status">${u.status === "suspended" ? "Reactivate" : "Suspend"}</button>`}
      </div>
      <div class="psec"><h3>Recent audit activity</h3><div id="audit">${loading(1)}</div></div>`;
    try {
      const a = await api(`/api/activity?scope=all&user=${enc(u.key)}&limit=6`);
      if (sel !== u.key) return;
      $("#audit", box).innerHTML = a.events.length
        ? `<ul class="mini-feed">${a.events.map((e) => `<li><span>${ico(e.outcome === "failure" ? "alert" : "file")}<span>${esc(EVENT[e.type] || e.type)}${e.outcome === "failure" ? " (failed)" : ""}</span></span><time>${fmtTime(e.time)}</time></li>`).join("")}</ul>`
        : '<p class="muted small">No recorded activity.</p>';
    } catch (err) { $("#audit", box).innerHTML = `<p class="muted small">${esc(err.message)}</p>`; }
  }

  const load = async () => {
    const d = await api("/api/admin/users");
    users = d.users; mode = d.mode;
    if (!sel || !users.some((u) => u.key === sel)) sel = (users.find((u) => u.key === session.me.key) || users[0])?.key;
    const roles = new Set(users.flatMap((u) => u.roles));
    const active = users.filter((u) => u.status !== "suspended" && !isRestricted(u)).length;
    $("#b", root).innerHTML = `
      <div class="stats">${stat("Users", users.length, { icon: "users" })}${stat("Roles in use", roles.size, { icon: "layers", hint: "of 3 defined" })}${stat("Active users", active, { icon: "activity", tone: active < users.length ? "warn" : "ok", hint: users.length - active ? `${users.length - active} suspended or restricted` : "none suspended or restricted" })}</div>
      ${mode === "entra" ? '<p class="muted small">Users sign in with Microsoft Entra ID and appear here after their first sign-in.</p>' : ""}
      <div class="md">
        <section class="card">
          <div class="list-head"><div class="search-box">${ico("search")}<input type="search" id="q" placeholder="Search users…" aria-label="Search users" value="${esc(q)}"/></div>${mode === "local" ? `<button class="btn btn-primary" id="add">${ico("user")} Add user</button>` : ""}</div>
          <div class="table-frame"><table class="table"><thead><tr><th>User</th><th>Roles</th><th>Status</th><th>Last sign-in</th><th></th></tr></thead><tbody id="rows">${rows()}</tbody></table></div>
        </section>
        <aside class="card md-panel" id="panel"></aside>
      </div>`;
    $("#q", root).addEventListener("input", (e) => { q = e.target.value.trim().toLowerCase(); $("#rows", root).innerHTML = rows(); });
    $("#add", root)?.addEventListener("click", addUser);
    panel();
  };

  root.addEventListener("click", async (e) => {
    const tr = e.target.closest("tr[data-key]");
    if (tr && root.contains(tr)) {
      sel = tr.dataset.key;
      $$("#rows tr[data-key]", root).forEach((r) => r.classList.toggle("is-selected", r.dataset.key === sel));
      panel();
      return;
    }
    const b = e.target.closest("#panel [data-a]");
    if (!b) return;
    const u = users.find((x) => x.key === sel);
    if (b.dataset.a === "roles") {
      dialog({
        title: `Roles for ${u.name}`,
        body: `<fieldset class="roles">${Object.entries(ROLE_LABEL).map(([r, l]) => `<label><input type="checkbox" value="${r}" ${u.roles.includes(r) ? "checked" : ""}/> ${l}</label>`).join("")}</fieldset><p class="muted small">Storage users manage their own files. Analysts read security data and add notes. Administrators approve responses and manage users.</p>`,
        actions: [{ label: "Cancel", onClick: (d) => d.close() }, { label: "Save", tone: "primary", onClick: async (d) => {
          const roles = [...d.querySelectorAll("input:checked")].map((i) => i.value);
          try { await api(`/api/admin/users/${enc(u.key)}/roles`, { method: "PUT", json: { roles } }); toast("Roles updated", "ok"); d.close(); load(); } catch (err) { toast(err.message, "err"); }
        } }],
      });
    }
    if (b.dataset.a === "status") {
      const suspend = u.status !== "suspended";
      if (!(await confirmDialog({ title: suspend ? `Suspend ${u.name}?` : `Reactivate ${u.name}?`, text: suspend ? "The user is signed out of every instance within seconds and cannot sign in. SAS links issued earlier stay valid until they expire." : "The user can sign in again.", confirm: suspend ? "Suspend" : "Reactivate", tone: suspend ? "danger" : "primary" }))) return;
      try { await api(`/api/admin/users/${enc(u.key)}/status`, { method: "PUT", json: { status: suspend ? "suspended" : "active", reason: "changed in Access Control" } }); toast("Status updated", "ok"); load(); } catch (err) { toast(err.message, "err"); }
    }
    if (b.dataset.a === "pw") {
      dialog({
        title: `Reset password for ${u.name}`,
        body: `<label for="np">New password (at least 12 characters)</label><input id="np" type="password" autocomplete="new-password" minlength="12" />`,
        actions: [{ label: "Cancel", onClick: (d) => d.close() }, { label: "Reset", tone: "primary", onClick: async (d) => {
          try { await api(`/api/admin/users/${enc(u.key)}/password`, { method: "PUT", json: { password: d.querySelector("#np").value } }); toast("Password reset", "ok"); d.close(); } catch (err) { toast(err.message, "err"); }
        } }],
      });
    }
  });

  function addUser() {
    dialog({
      title: "Add local user",
      body: `<label for="nu">Username</label><input id="nu" autocomplete="off" /><label for="npw">Password (at least 12 characters)</label><input id="npw" type="password" autocomplete="new-password" /><fieldset class="roles"><legend>Roles</legend>${Object.entries(ROLE_LABEL).map(([r, l]) => `<label><input type="checkbox" value="${r}" ${r === "user" ? "checked" : ""}/> ${l}</label>`).join("")}</fieldset>`,
      actions: [{ label: "Cancel", onClick: (d) => d.close() }, { label: "Create", tone: "primary", onClick: async (d) => {
        const roles = [...d.querySelectorAll("input[type=checkbox]:checked")].map((i) => i.value);
        try { await api("/api/admin/users", { method: "POST", json: { username: d.querySelector("#nu").value.trim(), password: d.querySelector("#npw").value, roles } }); toast("User created", "ok"); d.close(); load(); } catch (err) { toast(err.message, "err"); }
      } }],
    });
  }
  await load();
}
