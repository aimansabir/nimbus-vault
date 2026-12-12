// App shell: session bootstrap, role-filtered navigation, hash router.
// The navigation only HIDES pages a role cannot use; every API call is
// authorised again by the server, so hiding is a convenience, not security.
import { $, $$, api, enc, session, can, esc, toast, ico, fmtDate, fmtTime } from "./core.js";

const PAGES = [
  { id: "overview", group: "Workspace", label: "Overview", icon: "M3 12l9-8 9 8M5 10v10h14V10", load: () => import("./pages/overview.js") },
  { id: "files", group: "Workspace", label: "My Files", icon: "M4 4h10l6 6v10H4zM14 4v6h6", perm: "files.shared.read", load: () => import("./pages/files.js") },
  { id: "file-security", group: "Security", label: "File Security", icon: "M12 3l8 4v5c0 5-3.5 8-8 9-4.5-1-8-4-8-9V7z", perm: "security.read", load: () => import("./pages/security.js") },
  { id: "incidents", group: "Security", label: "Security Incidents", icon: "M12 9v4m0 4h.01M10.3 3.9L2 18a2 2 0 001.7 3h16.6a2 2 0 001.7-3L13.7 3.9a2 2 0 00-3.4 0z", perm: "security.read", load: () => import("./pages/incidents.js") },
  { id: "quarantine", group: "Security", label: "Quarantine", icon: "M5 11h14v10H5zM8 11V7a4 4 0 018 0v4", perm: "security.read", load: () => import("./pages/quarantine.js") },
  { id: "recovery", group: "Security", label: "Recovery Center", icon: "M3 12a9 9 0 109-9M3 4v5h5", load: () => import("./pages/recovery.js") },
  { id: "infrastructure", group: "Cloud Operations", label: "Cloud Infrastructure", icon: "M4 5h16v6H4zM4 13h16v6H4zM8 8h.01M8 16h.01", perm: "infra.read", load: () => import("./pages/infrastructure.js") },
  { id: "monitoring", group: "Cloud Operations", label: "Monitoring & Analytics", icon: "M4 19V5M4 19h16M8 15l3-4 3 2 4-6", perm: "audit.read", load: () => import("./pages/monitoring.js") },
  { id: "access", group: "Administration", label: "Access Control", icon: "M16 11a4 4 0 10-8 0M4 21a8 8 0 0116 0", perm: "users.manage", load: () => import("./pages/access.js") },
  { id: "settings", group: "Administration", label: "Settings", icon: "M12 15a3 3 0 100-6 3 3 0 000 6zM19.4 15a1.7 1.7 0 00.3 1.8l.1.1a2 2 0 11-2.8 2.8l-.1-.1a1.7 1.7 0 00-2.9 1.2V21a2 2 0 01-4 0v-.1a1.7 1.7 0 00-2.9-1.2l-.1.1a2 2 0 11-2.8-2.8l.1-.1A1.7 1.7 0 003 15H3a2 2 0 010-4h.1A1.7 1.7 0 004.6 8.3l-.1-.1a2 2 0 112.8-2.8l.1.1A1.7 1.7 0 0010 4.3V4a2 2 0 014 0v.1a1.7 1.7 0 002.9 1.2l.1-.1a2 2 0 112.8 2.8l-.1.1a1.7 1.7 0 00-.3 1.9V11a1.7 1.7 0 001.6 1H21a2 2 0 010 4h-.1a1.7 1.7 0 00-1.5 1z", load: () => import("./pages/settings.js") },
];

const icon = (d) => `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${d}"/></svg>`;
let cleanup = null;

function allowedPages() {
  return PAGES.filter((p) => !p.perm || can(p.perm));
}

function renderNav() {
  const nav = $("#nav");
  let html = "";
  let group = "";
  for (const p of allowedPages()) {
    if (p.group !== group) {
      group = p.group;
      html += `<div class="nav-section" role="presentation">${esc(group)}</div>`;
    }
    html += `<a href="#/${p.id}" data-page="${p.id}">${icon(p.icon)}<span>${esc(p.label)}</span></a>`;
  }
  nav.innerHTML = html;
}

async function route() {
  const id = (location.hash.replace(/^#\/?/, "").split("?")[0] || "overview");
  const page = allowedPages().find((p) => p.id === id) || allowedPages()[0];
  if (page.id !== id) { history.replaceState(null, "", `#/${page.id}`); }
  $$("#nav a").forEach((a) => a.toggleAttribute("aria-current", a.dataset.page === page.id));
  if (a11yRestoreFocus) $("#main").focus({ preventScroll: true });
  document.body.classList.remove("nav-open");
  closePops(null);
  if (typeof cleanup === "function") cleanup();
  cleanup = null;
  const main = $("#view");
  main.innerHTML = `<div class="page-loading" role="status">Loading ${esc(page.label)}…</div>`;
  document.title = `${page.label} · Nimbus Vault`;
  try {
    const mod = await page.load();
    main.innerHTML = "";
    cleanup = await mod.render(main, { page });
  } catch (err) {
    main.innerHTML = `<div class="error-panel"><h2>Could not load ${esc(page.label)}</h2><p>${esc(err.message)}</p></div>`;
  }
}
let a11yRestoreFocus = false;

async function boot() {
  try {
    const me = await api("/api/auth/me");
    session.me = me.user;
    session.csrf = me.csrfToken;
    session.permissions = new Set(me.permissions);
    session.mode = me.mode;
  } catch (err) {
    if (err.status === 403 && err.code === "ACCOUNT_SUSPENDED") {
      document.body.innerHTML = `<main class="suspended"><h1>Account suspended</h1><p>${esc(err.message)}</p><p>Contact your administrator.</p></main>`;
    } else {
      location.replace("/login.html");
    }
    return;
  }
  const u = session.me;
  $("#userName").textContent = u.name || u.email || "User";
  $("#userRole").textContent = u.roles.map((r) => ({ user: "Storage user", analyst: "Security analyst", admin: "Administrator" })[r] || r).join(" · ");
  $("#userAvatar").textContent = (u.name || "?").trim().charAt(0).toUpperCase();
  if (u.restrictions?.sasBlocked || u.restrictions?.writeBlocked) {
    const b = $("#restrictionBanner");
    b.hidden = false;
    b.textContent = "Your account is temporarily restricted by a security response: you can view and upload files, but sharing links, deletions and restores are disabled. An administrator will review it.";
  }
  renderNav();
  window.addEventListener("hashchange", () => { a11yRestoreFocus = true; route(); });
  route();
  loadStatus();
  loadNotifications();
  setInterval(loadStatus, 60_000);
  setInterval(() => { if ($("#bellPop").hidden) loadNotifications(); }, 120_000);
}

let lastStatus = null;
async function loadStatus() {
  try {
    const s = await api("/api/status");
    lastStatus = s;
    const el = $("#connStatus");
    el.classList.remove("conn-ok", "conn-bad", "conn-emu");
    el.classList.add("acct", s.connection.ok ? "conn-ok" : "conn-bad");
    el.classList.toggle("conn-emu", !!s.emulator);
    $("#acctName").textContent = s.connection.ok ? s.account : "Storage unreachable";
    $("#acctKind").textContent = s.emulator ? "Azurite emulator (local)" : "Azure project";
    el.title = s.connection.ok ? `Connected to ${s.endpoint}` : s.connection.error || "Storage not reachable";
    const r = s.region || {};
    $("#envLabel").textContent = s.emulator ? "Local emulator" : r.name ? `Azure (${r.name})` : "Azure";
    $("#recoveryBanner").hidden = !s.features.recoveryMode;
    renderEnvPop(s);
    renderAcctPop(s);
  } catch { /* shown by pages */ }
}

const row = (k, v) => `<div class="pop-row"><span>${esc(k)}</span><strong>${v}</strong></div>`;
function renderEnvPop(s) {
  const r = s.region || {};
  $("#envPop").innerHTML = `<div class="pop-head">${s.emulator ? "Local development" : "Microsoft Azure"}</div>
    ${row("Region", esc(s.emulator ? "— (emulator)" : r.name || "not reported"))}
    ${r.zone ? row("Availability zone", esc(r.zone)) : ""}
    ${r.vmSize ? row("VM size", `<span class="mono">${esc(r.vmSize)}</span>`) : ""}
    ${row("Instance", `<span class="mono">${esc(s.instance)}</span>`)}
    ${row("Profile", esc(s.features.profile || "—"))}
    ${row("Shared state", esc(s.features.stateStore))}
    <p class="pop-note">${esc(r.source ? `Source: ${r.source}.` : s.emulator ? "Running against the Azurite storage emulator." : "Region not reported by this host.")}</p>
    ${can("infra.read") ? '<a class="pop-item" href="#/infrastructure">' + ico("server") + "View cloud infrastructure</a>" : ""}`;
}
function renderAcctPop(s) {
  $("#acctPop").innerHTML = `<div class="pop-head"><span class="dot ${s.connection.ok ? (s.emulator ? "warn" : "ok") : "bad"}"></span>${s.connection.ok ? "Connected" : "Not connected"}</div>
    ${row("Storage account", `<span class="mono">${esc(s.account)}</span>`)}
    ${row("Container", `<span class="mono">${esc(s.container)}</span> ${s.privacy?.isPublic ? '<span class="bad-text">(PUBLIC)</span>' : s.privacy?.verified ? "(private, verified)" : "(private)"}`)}
    ${s.sku ? row("SKU", esc(s.sku)) : ""}
    ${row("Authentication", esc(s.storageAuth))}
    ${row("Download links", esc(`SAS, read-only, ${s.sas.minutes} min`))}
    ${s.connection.ok ? "" : `<p class="pop-note bad-text">${esc(s.connection.error || "")}</p>`}`;
}

// ---------- popovers (environment, account, notifications, user menu) ----------
const POPS = [["#envBtn", "#envPop"], ["#bellBtn", "#bellPop"], ["#userBtn", "#userPop"], ["#connStatus", "#acctPop"]];
function closePops(except) {
  for (const [b, p] of POPS) if (p !== except) { $(p).hidden = true; $(b).setAttribute("aria-expanded", "false"); }
  if (except !== "#gsPop") closeSearch();
}
for (const [b, p] of POPS) {
  $(b).addEventListener("click", (e) => {
    e.stopPropagation();
    const open = $(p).hidden;
    closePops(p);
    $(p).hidden = !open;
    $(b).setAttribute("aria-expanded", String(open));
    if (open && p === "#bellPop") loadNotifications();
  });
  $(p).addEventListener("click", (e) => { if (!e.target.closest("a, .pop-item")) e.stopPropagation(); });
}
document.addEventListener("click", (e) => { if (!e.target.closest("#gsearch")) closePops(null); });

// ---------- notifications: built only from real state ----------
async function loadNotifications() {
  const items = [];
  try {
    const o = await api("/api/overview");
    if (o.incidents?.configured && o.incidents.active) items.push({ tone: "bad", icon: "alert", title: `${o.incidents.active} active Sentinel incident${o.incidents.active === 1 ? "" : "s"}`, detail: "Microsoft Sentinel", href: "#/incidents" });
    if (o.pipeline?.quarantined) items.push({ tone: "bad", icon: "bug", title: `${o.pipeline.quarantined} file${o.pipeline.quarantined === 1 ? "" : "s"} quarantined`, detail: "Defender for Storage", href: can("security.read") ? "#/quarantine" : "#/files" });
    if (o.pipeline?.pending) items.push({ tone: "info", icon: "clock", title: `${o.pipeline.pending} upload${o.pipeline.pending === 1 ? "" : "s"} waiting for the malware scan`, detail: "Scan pipeline", href: "#/files" });
    if (o.contained) items.push({ tone: "warn", icon: "lock", title: `${o.contained} account${o.contained === 1 ? "" : "s"} restricted or suspended`, detail: "Automated response", href: "#/incidents" });
    if (o.instances?.total && o.instances.healthy < o.instances.total) items.push({ tone: "warn", icon: "server", title: `${o.instances.total - o.instances.healthy} of ${o.instances.total} app instances not healthy`, detail: "Heartbeats", href: "#/infrastructure" });
  } catch { /* ignore */ }
  if (can("security.approve")) {
    try {
      const a = await api("/api/security/actions");
      const waiting = a.actions.filter((x) => x.status === "awaiting-approval");
      if (waiting.length) items.unshift({ tone: "warn", icon: "shield", title: `${waiting.length} response action${waiting.length === 1 ? "" : "s"} awaiting your approval`, detail: `Latest ${fmtDate(waiting[0].requestedAt)}`, href: "#/incidents" });
    } catch { /* ignore */ }
  }
  const u = session.me;
  if (u?.restrictions?.sasBlocked || u?.restrictions?.writeBlocked) items.unshift({ tone: "bad", icon: "lock", title: "Your account is restricted", detail: "By an automated security response", href: "#/overview" });
  $("#bellDot").hidden = !items.length;
  $("#bellBtn").setAttribute("aria-label", items.length ? `Notifications (${items.length})` : "Notifications");
  $("#bellPop").innerHTML = `<div class="pop-head">Notifications</div>${items.length
    ? items.map((i) => `<a class="notif notif-${i.tone}" href="${i.href}"><span class="n-ic">${ico(i.icon)}</span><span><strong>${esc(i.title)}</strong><small>${esc(i.detail)}</small></span></a>`).join("")
    : `<p class="pop-note">You're all caught up. Nothing needs your attention.</p>`}`;
}

// ---------- global search (pages, files, incidents, resources) ----------
const gs = { at: 0, data: null, items: [], idx: -1 };
$("#gsMod").textContent = /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘" : "Ctrl";
async function searchData() {
  if (gs.data && Date.now() - gs.at < 60_000) return gs.data;
  const [files, inc, infra] = await Promise.all([
    can("files.shared.read") ? api("/api/files").catch(() => null) : null,
    can("security.read") ? api("/api/security/incidents").catch(() => null) : null,
    can("infra.read") ? api("/api/infra").catch(() => null) : null,
  ]);
  const resources = [];
  if (lastStatus) resources.push({ label: lastStatus.account, sub: `Storage account · container ${lastStatus.container}`, href: "#/files", icon: "database" });
  for (const v of infra?.azure?.vms || []) resources.push({ label: v.name, sub: `Virtual machine · ${v.powerState || "state unknown"}${v.zone ? ` · zone ${v.zone}` : ""}`, href: "#/infrastructure", icon: "server" });
  for (const i of infra?.application?.instances || []) if (!(infra?.azure?.vms || []).some((v) => v.name === i.instance)) resources.push({ label: i.instance, sub: `App instance · ${i.state}`, href: "#/infrastructure", icon: "server" });
  for (const b of infra?.azure?.loadBalancer?.backends || []) resources.push({ label: b.backend, sub: "Load balancer backend", href: "#/infrastructure", icon: "activity" });
  gs.data = {
    files: (files?.files || []).map((f) => ({ label: f.name, sub: `File · ${f.owner || ""}`, href: `#/files?q=${enc(f.name)}`, icon: "file" })),
    incidents: (inc?.configured ? inc.incidents : []).map((i) => ({ label: `#${i.number ?? ""} ${i.title}`, sub: `Incident · ${i.severity} · ${i.status} · ${fmtTime(i.created)}`, href: "#/incidents", icon: "alert" })),
    resources,
  };
  gs.at = Date.now();
  return gs.data;
}
function closeSearch() { $("#gsPop").hidden = true; $("#gsInput").setAttribute("aria-expanded", "false"); gs.idx = -1; }
async function runSearch() {
  const q = $("#gsInput").value.trim().toLowerCase();
  const pages = allowedPages().map((p) => ({ label: p.label, sub: `Page · ${p.group}`, href: `#/${p.id}`, icon: "layers" }));
  let groups;
  if (!q) groups = [["Go to", pages.slice(0, 6)]];
  else {
    const d = await searchData();
    const m = (x) => x.label.toLowerCase().includes(q) || x.sub.toLowerCase().includes(q);
    groups = [["Pages", pages.filter(m)], ["Files", d.files.filter(m)], ["Incidents", d.incidents.filter(m)], ["Resources", d.resources.filter(m)]];
  }
  gs.items = [];
  const html = groups.filter(([, list]) => list.length).map(([title, list]) => `<li class="gs-group" role="presentation">${esc(title)}</li>${list.slice(0, 6).map((x) => { gs.items.push(x); const n = gs.items.length - 1; return `<li role="option" id="gs-${n}" data-n="${n}" class="gs-item">${ico(x.icon)}<span><strong>${esc(x.label)}</strong><small>${esc(x.sub)}</small></span></li>`; }).join("")}`).join("");
  $("#gsList").innerHTML = html || `<li class="gs-empty">No results for “${esc(q)}”.</li>`;
  gs.idx = gs.items.length ? 0 : -1;
  markSearch();
  $("#gsPop").hidden = false;
  $("#gsInput").setAttribute("aria-expanded", "true");
}
function markSearch() {
  $$("#gsList .gs-item").forEach((li) => li.classList.toggle("active", Number(li.dataset.n) === gs.idx));
  $("#gsInput").setAttribute("aria-activedescendant", gs.idx >= 0 ? `gs-${gs.idx}` : "");
  $(`#gs-${gs.idx}`)?.scrollIntoView({ block: "nearest" });
}
function goSearch(n) {
  const x = gs.items[n];
  if (!x) return;
  closeSearch();
  $("#gsInput").value = "";
  $("#gsInput").blur();
  if (location.hash === x.href) route(); else location.hash = x.href;
}
let gsTimer;
$("#gsInput").addEventListener("focus", () => { closePops("#gsPop"); runSearch(); });
$("#gsInput").addEventListener("input", () => { clearTimeout(gsTimer); gsTimer = setTimeout(runSearch, 120); });
$("#gsInput").addEventListener("keydown", (e) => {
  if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); if (gs.items.length) { gs.idx = (gs.idx + (e.key === "ArrowDown" ? 1 : -1) + gs.items.length) % gs.items.length; markSearch(); } }
  if (e.key === "Enter") { e.preventDefault(); goSearch(gs.idx); }
  if (e.key === "Escape") { closeSearch(); $("#gsInput").blur(); }
});
$("#gsList").addEventListener("mousedown", (e) => { const li = e.target.closest("[data-n]"); if (li) { e.preventDefault(); goSearch(Number(li.dataset.n)); } });
document.addEventListener("keydown", (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") { e.preventDefault(); $("#gsInput").focus(); }
  if (e.key === "Escape") closePops(null);
});

document.addEventListener("nv:instance", (e) => { $("#servedBy").textContent = e.detail; });

$("#logoutBtn").addEventListener("click", async () => {
  try {
    const r = await api("/api/auth/logout", { method: "POST" });
    location.href = r.redirect || "/login.html";
  } catch (err) { toast(err.message, "err"); }
});
$("#menuBtn").addEventListener("click", () => document.body.classList.toggle("nav-open"));
const themeLabel = () => { $("#themeLabel").textContent = document.documentElement.dataset.theme === "dark" ? "Switch to light theme" : "Switch to dark theme"; };
$("#themeBtn").addEventListener("click", () => {
  const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
  document.documentElement.dataset.theme = next;
  localStorage.setItem("nv-theme", next);
  themeLabel();
});
themeLabel();

boot();
