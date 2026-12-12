// Access Control (administrators): users, roles, status and restrictions.
import { $, api, enc, esc, badge, fmtTime, loading, toast, dialog, confirmDialog, session } from "../core.js";

const ROLE_LABEL = { user: "Storage user", analyst: "Security analyst", admin: "Administrator" };

export async function render(root) {
  root.innerHTML = `<div class="page-head"><div><h1>Access Control</h1><p class="lead">Roles are enforced by the server on every request. Changes apply on all instances within seconds.</p></div><button class="btn btn-primary" id="add" hidden>Add local user</button></div><section class="card" id="b">${loading(4)}</section>`;
  const load = async () => {
    const d = await api("/api/admin/users");
    $("#add", root).hidden = d.mode !== "local";
    $("#b", root).innerHTML = `
      ${d.mode === "entra" ? '<p class="muted small">Users sign in with Microsoft Entra ID and appear here after their first sign-in. Their identity is the stable Entra object ID, not the e-mail address.</p>' : ""}
      <table class="table"><thead><tr><th>User</th><th>Sign-in</th><th>Roles</th><th>Status</th><th>Last sign-in</th><th></th></tr></thead><tbody>${d.users.map((u) => `<tr data-key="${esc(u.key)}">
        <td><strong>${esc(u.name)}</strong><div class="mono small muted">${esc(u.key)}</div></td>
        <td>${esc(u.provider)}</td>
        <td>${u.roles.map((r) => badge(ROLE_LABEL[r] || r, r === "admin" ? "info" : r === "analyst" ? "warn" : "neutral")).join(" ")}</td>
        <td>${u.status === "suspended" ? badge("suspended", "bad") : u.restrictions.sasBlocked || u.restrictions.writeBlocked ? badge("restricted", "warn") : badge("active", "ok")}</td>
        <td>${fmtTime(u.lastLoginAt)}</td>
        <td class="row-actions"><button class="btn btn-sm" data-a="roles">Roles</button>${u.key === session.me.key ? "" : `<button class="btn btn-sm ${u.status === "suspended" ? "" : "btn-danger-ghost"}" data-a="status">${u.status === "suspended" ? "Reactivate" : "Suspend"}</button>`}${u.provider === "local" ? '<button class="btn btn-sm" data-a="pw">Reset password</button>' : ""}</td></tr>`).join("")}</tbody></table>`;
    root.users = d.users;
  };

  root.addEventListener("click", async (e) => {
    const b = e.target.closest("[data-a]");
    if (!b) return;
    const key = b.closest("tr").dataset.key;
    const u = root.users.find((x) => x.key === key);
    if (b.dataset.a === "roles") {
      dialog({
        title: `Roles for ${u.name}`,
        body: `<fieldset class="roles">${Object.entries(ROLE_LABEL).map(([r, l]) => `<label><input type="checkbox" value="${r}" ${u.roles.includes(r) ? "checked" : ""}/> ${l}</label>`).join("")}</fieldset><p class="muted small">Storage users manage their own files. Analysts read security data and add notes. Administrators approve responses and manage users.</p>`,
        actions: [{ label: "Cancel", onClick: (d) => d.close() }, { label: "Save", tone: "primary", onClick: async (d) => {
          const roles = [...d.querySelectorAll("input:checked")].map((i) => i.value);
          try { await api(`/api/admin/users/${enc(key)}/roles`, { method: "PUT", json: { roles } }); toast("Roles updated", "ok"); d.close(); load(); } catch (err) { toast(err.message, "err"); }
        } }],
      });
    }
    if (b.dataset.a === "status") {
      const suspend = u.status !== "suspended";
      if (!(await confirmDialog({ title: suspend ? `Suspend ${u.name}?` : `Reactivate ${u.name}?`, text: suspend ? "The user is signed out of every instance within seconds and cannot sign in. SAS links issued earlier stay valid until they expire." : "The user can sign in again.", confirm: suspend ? "Suspend" : "Reactivate", tone: suspend ? "danger" : "primary" }))) return;
      try { await api(`/api/admin/users/${enc(key)}/status`, { method: "PUT", json: { status: suspend ? "suspended" : "active", reason: "changed in Access Control" } }); toast("Status updated", "ok"); load(); } catch (err) { toast(err.message, "err"); }
    }
    if (b.dataset.a === "pw") {
      dialog({
        title: `Reset password for ${u.name}`,
        body: `<label for="np">New password (at least 12 characters)</label><input id="np" type="password" autocomplete="new-password" minlength="12" />`,
        actions: [{ label: "Cancel", onClick: (d) => d.close() }, { label: "Reset", tone: "primary", onClick: async (d) => {
          try { await api(`/api/admin/users/${enc(key)}/password`, { method: "PUT", json: { password: d.querySelector("#np").value } }); toast("Password reset", "ok"); d.close(); } catch (err) { toast(err.message, "err"); }
        } }],
      });
    }
  });

  $("#add", root).addEventListener("click", () => {
    dialog({
      title: "Add local user",
      body: `<label for="nu">Username</label><input id="nu" autocomplete="off" /><label for="npw">Password (at least 12 characters)</label><input id="npw" type="password" autocomplete="new-password" /><fieldset class="roles"><legend>Roles</legend>${Object.entries(ROLE_LABEL).map(([r, l]) => `<label><input type="checkbox" value="${r}" ${r === "user" ? "checked" : ""}/> ${l}</label>`).join("")}</fieldset>`,
      actions: [{ label: "Cancel", onClick: (d) => d.close() }, { label: "Create", tone: "primary", onClick: async (d) => {
        const roles = [...d.querySelectorAll("input[type=checkbox]:checked")].map((i) => i.value);
        try { await api("/api/admin/users", { method: "POST", json: { username: d.querySelector("#nu").value.trim(), password: d.querySelector("#npw").value, roles } }); toast("User created", "ok"); d.close(); load(); } catch (err) { toast(err.message, "err"); }
      } }],
    });
  });
  await load();
}
