// Shared front-end helpers: API calls (with CSRF + safe retries), formatting,
// escaping, toasts, dialogs and small UI building blocks. No framework.

export const $ = (s, el = document) => el.querySelector(s);
export const $$ = (s, el = document) => [...el.querySelectorAll(s)];
export const enc = encodeURIComponent;
export const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

export const session = { me: null, csrf: "", permissions: new Set(), status: null };
export const can = (p) => session.permissions.has(p);

// ---------- API ----------
export class ApiError extends Error {
  constructor(status, body) {
    super(body?.error || `Request failed (HTTP ${status})`);
    this.status = status;
    this.code = body?.code;
    this.body = body;
  }
}

// GET requests are idempotent and are retried once on a network error or a
// 502/503/504 (e.g. the VM that held the connection was just stopped and the
// load balancer moves us to the other one). Uploads and other writes are NEVER
// retried automatically: the user decides, so nothing is applied twice.
export async function api(path, { method = "GET", json, body, retry = method === "GET" } = {}) {
  const headers = {};
  if (json !== undefined) headers["content-type"] = "application/json";
  if (method !== "GET" && session.csrf) headers["x-csrf-token"] = session.csrf;
  const attempt = async () => fetch(path, { method, headers, body: json !== undefined ? JSON.stringify(json) : body, credentials: "same-origin" });
  let res;
  try {
    res = await attempt();
    if (retry && [502, 503, 504].includes(res.status)) { await sleep(600); res = await attempt(); }
  } catch (err) {
    if (!retry) throw new ApiError(0, { error: "Network error – the request may not have reached the server. Check before retrying." });
    await sleep(600);
    try { res = await attempt(); } catch { throw new ApiError(0, { error: "Network error – check your connection." }); }
  }
  const instance = res.headers.get("x-nimbus-instance");
  if (instance) document.dispatchEvent(new CustomEvent("nv:instance", { detail: instance }));
  const type = res.headers.get("content-type") || "";
  const data = type.includes("json") ? await res.json().catch(() => ({})) : await res.text();
  if (res.status === 401 && !path.startsWith("/api/auth/")) { location.href = "/login.html"; throw new ApiError(401, data); }
  if (!res.ok && res.status !== 207) throw new ApiError(res.status, typeof data === "object" ? data : { error: data });
  return data;
}
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- formatting ----------
export function fmtSize(b) {
  if (b === null || b === undefined) return "—";
  if (b < 1024) return `${b} B`;
  const u = ["KB", "MB", "GB", "TB"];
  let i = -1;
  do { b /= 1024; i++; } while (b >= 1024 && i < u.length - 1);
  return `${b.toFixed(b < 10 ? 1 : 0)} ${u[i]}`;
}
export function fmtDate(d) {
  if (!d) return "—";
  const date = new Date(d);
  const s = (Date.now() - date) / 1000;
  if (s < 60 && s > -60) return "just now";
  if (s < 3600 && s > 0) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400 && s > 0) return `${Math.floor(s / 3600)} h ago`;
  return date.toLocaleString(undefined, { day: "numeric", month: "short", year: date.getFullYear() === new Date().getFullYear() ? undefined : "numeric", hour: "2-digit", minute: "2-digit" });
}
export const fmtTime = (d) => (d ? new Date(d).toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", second: "2-digit" }) : "—");
export const fmtDuration = (s) => (s === null || s === undefined ? "—" : s < 60 ? `${Math.round(s)} s` : s < 3600 ? `${Math.floor(s / 60)} min ${Math.round(s % 60)} s` : `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min`);

export const extOf = (n) => { const b = String(n).split("/").pop(); return b.lastIndexOf(".") > 0 ? b.split(".").pop().toLowerCase() : ""; };
const PREVIEW = { image: ["png", "jpg", "jpeg", "gif", "webp", "bmp", "svg"], pdf: ["pdf"], video: ["mp4", "webm", "mov"], audio: ["mp3", "wav", "ogg", "m4a"], text: ["txt", "csv", "json", "md", "log", "xml", "yaml", "yml"] };
export const previewOf = (n) => Object.keys(PREVIEW).find((k) => PREVIEW[k].includes(extOf(n))) || null;
export const kindOf = (n) => {
  const e = extOf(n);
  if (PREVIEW.image.includes(e)) return "image";
  if (["pdf", "doc", "docx", "txt", "md", "rtf", "odt", "csv", "xls", "xlsx", "ppt", "pptx", "json", "xml"].includes(e)) return "document";
  if ([...PREVIEW.video, ...PREVIEW.audio].includes(e)) return "media";
  if (["zip", "7z", "rar", "gz", "tar"].includes(e)) return "archive";
  return "other";
};

// ---------- UI pieces ----------
export function toast(msg, type = "info") {
  const host = $("#toasts");
  const el = document.createElement("div");
  el.className = `toast toast-${type}`;
  el.setAttribute("role", type === "err" ? "alert" : "status");
  el.textContent = msg;
  host.append(el);
  while (host.children.length > 3) host.firstElementChild.remove(); // never cover the page with a stack
  setTimeout(() => { el.classList.add("out"); setTimeout(() => el.remove(), 300); }, type === "err" ? 7000 : 4000);
}

export const badge = (text, tone = "neutral", title = "") => `<span class="badge badge-${tone}"${title ? ` title="${esc(title)}"` : ""}>${esc(text)}</span>`;
export const SCAN_BADGE = {
  clean: ["Scanned · clean", "ok"],
  unverified: ["Not verified", "warn"],
  pending: ["Pending scan", "info"],
  quarantined: ["Quarantined", "bad"],
  failed: ["Scan failed", "bad"],
  "not-scanned": ["Scanning off", "neutral"],
};
export const scanBadge = (s) => badge(...(SCAN_BADGE[s] || [s, "neutral"]));
// Compact status with a coloured icon (tables).
export function scanStatus(s) {
  const [text, tone] = SCAN_BADGE[s] || [s, "neutral"];
  const short = { clean: "Clean", quarantined: "Quarantined", pending: "Scanning…", failed: "Scan failed", unverified: "Not verified", "not-scanned": "Not scanned" }[s] || text;
  const icon = tone === "ok" ? "checkCircle" : tone === "bad" ? "bug" : tone === "warn" ? "alert" : tone === "info" ? "clock" : "info";
  return `<span class="status status-${tone}" title="${esc(text)}">${ico(icon)}<span>${esc(short)}</span></span>`;
}

// Line icons (24x24, stroke). One source for the whole UI.
export const ICONS = {
  shield: "M12 3l8 4v5c0 5-3.5 8-8 9-4.5-1-8-4-8-9V7z",
  shieldCheck: "M12 3l8 4v5c0 5-3.5 8-8 9-4.5-1-8-4-8-9V7zM9 12l2 2 4-4",
  bug: "M8 9h8v5a4 4 0 01-8 0zM9 9V7a3 3 0 016 0v2M4 13h4M16 13h4M5 8l3 2M19 8l-3 2M5 19l3-2M19 19l-3-2",
  lock: "M5 11h14v10H5zM8 11V7a4 4 0 018 0v4",
  check: "M5 12l5 5L20 7",
  checkCircle: "M12 21a9 9 0 100-18 9 9 0 000 18zM8 12l3 3 5-6",
  alert: "M12 9v4m0 4h.01M10.3 3.9L2 18a2 2 0 001.7 3h16.6a2 2 0 001.7-3L13.7 3.9a2 2 0 00-3.4 0z",
  file: "M6 3h8l5 5v13H6zM14 3v5h5",
  files: "M8 3h7l4 4v11H8zM15 3v4h4M5 7v14h11",
  cloud: "M7 18h10a4 4 0 00.6-8 6 6 0 00-11.6 1.6A3.2 3.2 0 007 18z",
  upload: "M12 16V4m0 0l-4 4m4-4l4 4M4 16v3a1 1 0 001 1h14a1 1 0 001-1v-3",
  cloudUp: "M7 18a4 4 0 01-.9-7.9A6 6 0 0117.6 10 4 4 0 0117 18M12 12v8m0-8l-3 3m3-3l3 3",
  download: "M12 4v11m0 0l-4-4m4 4l4-4M5 20h14",
  link: "M10 14a5 5 0 007 0l3-3a5 5 0 00-7-7l-1 1M14 10a5 5 0 00-7 0l-3 3a5 5 0 007 7l1-1",
  eye: "M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12zM12 15a3 3 0 100-6 3 3 0 000 6z",
  info: "M12 21a9 9 0 100-18 9 9 0 000 18zM12 11v5M12 8h.01",
  trash: "M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13",
  dots: "M5 12h.01M12 12h.01M19 12h.01",
  x: "M6 6l12 12M18 6L6 18",
  search: "M11 18a7 7 0 100-14 7 7 0 000 14zM20 20l-4-4",
  refresh: "M20 12a8 8 0 11-2.3-5.7L20 8M20 3v5h-5",
  layers: "M12 3l9 5-9 5-9-5zM3 13l9 5 9-5M3 17l9 5 9-5",
  user: "M12 12a4 4 0 100-8 4 4 0 000 8zM4 21a8 8 0 0116 0",
  users: "M9 11a4 4 0 100-8 4 4 0 000 8zM2 21a7 7 0 0114 0M16 3.5a4 4 0 010 7.5M18 14a6 6 0 014 7",
  monitor: "M3 4h18v12H3zM8 20h8M12 16v4",
  clock: "M12 21a9 9 0 100-18 9 9 0 000 18zM12 7v5l3 2",
  server: "M4 4h16v6H4zM4 14h16v6H4zM8 7h.01M8 17h.01",
  activity: "M3 12h4l3-8 4 16 3-8h4",
  copy: "M9 9h11v11H9zM5 15H4V4h11v1",
  history: "M3 12a9 9 0 109-9M3 4v5h5M12 8v4l3 2",
  key: "M15 7a4 4 0 11-3.9 5H3v3h3v3h3v-3h2.1A4 4 0 0115 7zM16 10h.01",
  database: "M12 8c4.4 0 8-1.3 8-3s-3.6-3-8-3-8 1.3-8 3 3.6 3 8 3zM4 5v14c0 1.7 3.6 3 8 3s8-1.3 8-3V5M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3",
  image: "M4 4h16v16H4zM4 16l5-5 4 4 3-3 4 4M15 9h.01",
  archive: "M4 4h16v4H4zM5 8v12h14V8M10 12h4",
  media: "M5 4h14v16H5zM10 9v6l5-3z",
};
export const ico = (name, cls = "") => `<svg class="ico ${cls}" viewBox="0 0 24 24" aria-hidden="true"><path d="${ICONS[name] || ICONS.info}"/></svg>`;

export function stat(label, value, { hint = "", tone = "", icon = "" } = {}) {
  return `<div class="stat ${tone ? `stat-${tone}` : ""} ${icon ? "stat-has-icon" : ""}">${icon ? `<div class="stat-icon">${ico(icon)}</div>` : ""}<div class="stat-body"><div class="stat-value">${value}</div><div class="stat-label">${esc(label)}</div>${hint ? `<div class="stat-hint">${hint}</div>` : ""}</div></div>`;
}

// File-type icon tile used in tables and panels.
const EXT_TONE = { pdf: "red", doc: "blue", docx: "blue", xls: "green", xlsx: "green", csv: "green", ppt: "orange", pptx: "orange", zip: "violet", "7z": "violet", rar: "violet", gz: "violet", tar: "violet" };
export function fileIcon(name, big = false) {
  const e = extOf(name);
  const k = kindOf(name);
  const tone = EXT_TONE[e] || { image: "sky", media: "amber", archive: "violet", document: "blue" }[k] || "slate";
  const glyph = k === "image" ? "image" : k === "media" ? "media" : k === "archive" ? "archive" : "file";
  return `<span class="ficon ficon-${tone}${big ? " ficon-lg" : ""}" aria-hidden="true">${ico(glyph)}${big ? `<b>${esc((e || "file").slice(0, 4))}</b>` : ""}</span>`;
}
export const TYPE_LABEL = { image: "Image", document: "Document", media: "Media", archive: "Archive", other: "Other" };
export function empty(title, text = "") {
  return `<div class="empty"><div class="empty-title">${esc(title)}</div>${text ? `<p>${text}</p>` : ""}</div>`;
}
export function sourceNote(text) {
  return `<p class="source-note">${text}</p>`;
}
export const loading = (rows = 3) => `<div class="skeleton-list">${"<div class='skeleton'></div>".repeat(rows)}</div>`;

// Accessible modal dialog using <dialog>.
export function dialog({ title, body, actions = [], wide = false, onClose }) {
  const d = document.createElement("dialog");
  d.className = `modal${wide ? " modal-wide" : ""}`;
  d.innerHTML = `<form method="dialog" class="modal-inner"><header class="modal-head"><h2>${esc(title)}</h2><button class="icon-btn" value="close" aria-label="Close">${ico("x")}</button></header><div class="modal-body"></div><footer class="modal-foot"></footer></form>`;
  const bodyEl = $(".modal-body", d);
  if (typeof body === "string") bodyEl.innerHTML = body; else if (body) bodyEl.append(body);
  const foot = $(".modal-foot", d);
  for (const a of actions) {
    const b = document.createElement("button");
    b.type = a.submit ? "submit" : "button";
    b.className = `btn ${a.tone ? `btn-${a.tone}` : ""}`;
    b.textContent = a.label;
    b.value = a.value || a.label;
    if (a.onClick) b.addEventListener("click", (e) => { e.preventDefault(); a.onClick(d, b); });
    foot.append(b);
  }
  if (!actions.length) foot.remove();
  d.addEventListener("close", () => { onClose?.(); d.remove(); });
  document.body.append(d);
  d.showModal();
  return d;
}

export function confirmDialog({ title, text, confirm = "Confirm", tone = "danger" }) {
  return new Promise((resolve) => {
    let ok = false;
    dialog({
      title,
      body: `<p>${text}</p>`,
      actions: [
        { label: "Cancel", onClick: (d) => d.close() },
        { label: confirm, tone, onClick: (d) => { ok = true; d.close(); } },
      ],
      onClose: () => resolve(ok),
    });
  });
}

export async function copyText(text) {
  try { await navigator.clipboard.writeText(text); return true; } catch { return false; }
}

// Tiny SVG sparkline/area chart for numeric series (values may be null).
export function sparkline(values, { width = 240, height = 48, max = null, label = "" } = {}) {
  const v = values.map((x) => (x === null || x === undefined ? null : Number(x)));
  const nums = v.filter((x) => x !== null);
  if (!nums.length) return `<span class="muted">no data</span>`;
  const top = max ?? Math.max(...nums, 1);
  const step = width / Math.max(1, v.length - 1);
  let d = "";
  v.forEach((x, i) => { if (x === null) return; d += `${d ? "L" : "M"}${(i * step).toFixed(1)},${(height - (x / top) * (height - 4) - 2).toFixed(1)}`; });
  return `<svg class="spark" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-label="${esc(label)}"><path d="${d}" fill="none" stroke="currentColor" stroke-width="2"/></svg>`;
}
