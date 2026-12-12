// Settings: personal account + appearance for everyone; storage, security,
// retention and deployment configuration (read-only, from the server) for
// administrators. Values are never invented: what the server does not report
// is shown as "—".
import { $, $$, api, esc, can, session, badge, loading, ico, copyText, toast } from "../core.js";

const ROLE_LABEL = { user: "Storage user", analyst: "Security analyst", admin: "Administrator" };

export async function render(root) {
  const admin = can("settings.manage");
  const SECTIONS = [
    { id: "account", label: "Account", icon: "user", desc: "Your account details, roles and permissions." },
    { id: "appearance", label: "Appearance", icon: "monitor", desc: "How Nimbus Vault looks on this device." },
    ...(admin ? [{ id: "storage", label: "Storage & Sharing", icon: "layers", desc: "Upload limits and how files are delivered." }] : []),
    ...(admin ? [{ id: "security", label: "Security Integrations", icon: "shield", desc: "Malware scanning, logging and automated response." }] : []),
    { id: "retention", label: "Retention", icon: "clock", desc: "How deleted and overwritten files can be recovered." },
    ...(admin ? [{ id: "deployment", label: "Deployment", icon: "server", desc: "The running deployment profile and instance." }] : []),
  ];
  root.innerHTML = `<div class="page-head"><div><h1>Settings</h1><p class="lead">Manage your Nimbus Vault account, appearance, security, storage and deployment.</p></div></div>
    <section class="card settings-shell">
      <nav class="subnav" role="tablist" aria-label="Settings sections">${SECTIONS.map((s, i) => `<button role="tab" data-s="${s.id}" aria-selected="${i === 0}">${ico(s.icon)}<span>${esc(s.label)}</span></button>`).join("")}</nav>
      <div class="settings-body" id="sb"></div>
    </section>`;

  let cfg = null;
  let rec = null;
  const row = (title, hint, value) => `<div class="set-row"><div><strong>${esc(title)}</strong>${hint ? `<small>${esc(hint)}</small>` : ""}</div><div class="value">${value}</div></div>`;
  const val = (v) => (typeof v === "boolean" ? badge(v ? "On" : "Off", v ? "ok" : "neutral") : v === null || v === undefined || v === "" ? '<span class="muted">—</span>' : `<span class="value-box mono">${esc(v)}</span>`);
  // Booleans and mode strings ("off", "defender", a queue name…) as an On/Off badge plus the raw value.
  const onOff = (v) => {
    if (typeof v === "boolean") return badge(v ? "On" : "Off", v ? "ok" : "neutral");
    const s = String(v ?? "").trim();
    if (!s || ["off", "none", "disabled", "false"].includes(s.toLowerCase())) return badge("Off", "neutral");
    return `${badge("On", "ok")} <span class="muted small mono">${esc(s)}</span>`;
  };
  const head = (s) => `<div class="section-title"><span class="tile">${ico(s.icon)}</span><div><h2>${esc(s.label)}</h2><p>${esc(s.desc)}</p></div></div>`;

  async function show(id) {
    const s = SECTIONS.find((x) => x.id === id);
    $$(".subnav [data-s]", root).forEach((b) => b.setAttribute("aria-selected", String(b.dataset.s === id)));
    const body = $("#sb", root);
    const u = session.me;
    if (id === "account") {
      body.innerHTML = `${head(s)}
        <div class="set-group"><h3>Account details</h3><p class="muted">Basic information for your current user account.</p>
          ${row("Account ID", "Stable identifier used for file ownership.", `<span class="value-box mono">${esc(u.key)}</span> <button class="icon-btn" id="copyId" aria-label="Copy account ID" title="Copy">${ico("copy")}</button>`)}
          ${row("Display name", "", `<span class="value-box">${esc(u.name)}</span>`)}
          ${row("Sign-in method", "", `<span class="value-box">${esc(u.provider === "local" ? "Local account (scrypt-hashed password)" : u.provider)}</span>`)}
          ${row("Roles", "", `<div class="pill-row">${u.roles.map((r) => badge(ROLE_LABEL[r] || r, r === "admin" ? "info" : "neutral")).join("")}</div>`)}
        </div>
        <div class="set-group"><h3>Permissions</h3><p class="muted">The effective permissions granted to your account. The server checks them on every request.</p>
          <div class="perm-list">${[...session.permissions].map((p) => `<code>${esc(p)}</code>`).join("")}</div>
        </div>`;
      $("#copyId", body).onclick = async () => toast((await copyText(u.key)) ? "Account ID copied" : "Copy failed", "ok");
      return;
    }
    if (id === "appearance") {
      const theme = document.documentElement.dataset.theme;
      body.innerHTML = `${head(s)}
        <div class="set-group"><h3>Theme</h3><p class="muted">Saved in this browser.</p>
          <fieldset class="roles theme-choice"><legend class="sr-only">Theme</legend>
            <label><input type="radio" name="theme" value="dark" ${theme === "dark" ? "checked" : ""}/> Dark</label>
            <label><input type="radio" name="theme" value="light" ${theme === "light" ? "checked" : ""}/> Light</label>
          </fieldset>
        </div>`;
      $$("input[name=theme]", body).forEach((i) => i.addEventListener("change", () => { document.documentElement.dataset.theme = i.value; localStorage.setItem("nv-theme", i.value); }));
      return;
    }
    if (id === "retention") {
      body.innerHTML = `${head(s)}${loading(3)}`;
      rec = rec || (await api("/api/recovery").catch((e) => ({ error: e.message })));
      if (rec.error) { body.innerHTML = `${head(s)}<div class="error-panel">${esc(rec.error)}</div>`; return; }
      const sd = rec.protection.softDelete;
      body.innerHTML = `${head(s)}
        <div class="set-group"><h3>Data protection</h3><p class="muted">Configured on the Azure Storage account.</p>
          ${row("Soft delete", "Deleted files stay recoverable for a retention period.", sd === null ? badge("Unknown", "neutral") : sd.enabled ? `${badge("On", "ok")} <span class="muted small">${esc(sd.days)} days</span>` : badge("Off", "bad"))}
          ${row("Blob versioning", "Every overwrite keeps the previous version.", rec.protection.versioning ? badge("Detected", "ok") : badge("Not detected", "warn"))}
          ${row("Object replication", "Copies new files to a secondary region.", rec.secondary ? `${badge("Configured", "ok")} <span class="mono small">${esc(rec.secondary.account || "")}</span>` : badge("Not configured", "neutral"))}
          ${row("Recovery mode", "Read-only service from the replica.", rec.mode.readFromSecondary ? badge("On", "warn") : badge("Off", "ok"))}
        </div>`;
      return;
    }
    body.innerHTML = `${head(s)}${loading(4)}`;
    cfg = cfg || (await api("/api/admin/settings"));
    const groups = {
      storage: [
        ["SAS link lifetime", "Downloads and share links are read-only and expire.", val(cfg.sasMinutes === undefined ? null : `${cfg.sasMinutes} minutes`)],
        ["Maximum upload", "Per file.", val(cfg.maxUploadMb === undefined ? null : `${cfg.maxUploadMb} MB`)],
        ["Download mode", "Redirect to a SAS URL, or stream through the app.", val(cfg.downloadMode)],
        ["Secondary storage", "Replica account used for disaster recovery.", onOff(cfg.secondaryStorage)],
      ],
      security: [
        ["Malware scanning", "Microsoft Defender for Storage, on upload.", onOff(cfg.malwareScanning)],
        ["File processing", "Azure Functions: hashing and metadata.", onOff(cfg.processing)],
        ["Log Analytics", "Security events sent to the workspace.", onOff(cfg.logAnalytics)],
        ["Microsoft Sentinel", "Incidents read by the app.", onOff(cfg.sentinel)],
        ["Automated response queue", "Logic Apps playbook → app actions.", onOff(cfg.soarQueue)],
      ],
      deployment: [
        ["Profile", "Bicep deployment profile.", val(cfg.profile)],
        ["Instance", "The VM that answered this request.", val(cfg.instance)],
        ["Sign-in mode", "", val(cfg.authMode)],
        ["Shared state", "Sessions and settings shared by all VMs.", val(cfg.stateStore)],
        ["Load balancer metrics", "Azure Monitor health-probe data.", onOff(cfg.loadBalancerMetrics)],
      ],
    }[id];
    body.innerHTML = `${head(s)}<div class="set-group"><h3>Configuration</h3><p class="muted">${esc(cfg.note || "Read-only: set through the deployment (Bicep parameters and App settings).")}</p>${groups.map((g) => row(...g)).join("")}</div>`;
  }

  $(".subnav", root).addEventListener("click", (e) => { const b = e.target.closest("[data-s]"); if (b) show(b.dataset.s).catch((err) => { $("#sb", root).innerHTML = `<div class="error-panel">${esc(err.message)}</div>`; }); });
  await show("account");
}
