// My Files – the core Task 4 page: upload, list, preview, download, secure
// links, versions, access tiers, delete and recover.
import { $, $$, api, enc, esc, can, session, toast, fmtSize, fmtDate, fmtTime, previewOf, kindOf, extOf, scanBadge, scanStatus, badge, empty, loading, dialog, confirmDialog, copyText, ApiError, ico, fileIcon, TYPE_LABEL } from "../core.js";

const ALLOWED_HINT = "Images, PDF, Office documents, text, audio/video and archives";

export async function render(root) {
  const st = { files: [], pipeline: [], trash: [], status: null, filter: "all", scan: "all", owner: "all", q: "", sort: "modified", all: false, timer: null, sel: null, tab: "preview", seq: 0 };
  const admin = can("files.any");
  root.innerHTML = `
    <div class="page-head">
      <div><h1>My Files</h1><p class="lead">Files are stored in Azure Blob Storage in a private container, secured with short-lived, read-only SAS tokens.</p></div>
      ${admin ? `<label class="switch"><input type="checkbox" id="scopeAll"/> <span>Show all users' files</span></label>` : ""}
    </div>
    ${!can("files.own") ? `<p class="muted small">Your role can view files but not upload or change them.</p>` : `<section class="card upload-card" aria-labelledby="upTitle">
      <h2 id="upTitle" class="sr-only">Upload files</h2>
      <div class="upload-bar">
        <button class="btn btn-primary btn-lg" id="uploadBtn" type="button">${ico("upload")} Upload</button>
        <span class="divider" aria-hidden="true"></span>
        <div class="dropzone" id="dropzone" tabindex="0" role="button" aria-describedby="upHint">
          ${ico("cloudUp")}
          <div>Drag &amp; drop files here or <span class="link">browse</span></div>
          <input type="file" id="fileInput" multiple hidden />
        </div>
        <small class="upload-hint" id="upHint"></small>
      </div>
      <ul class="queue" id="queue" aria-live="polite"></ul>
    </section>`}
    <section class="card" id="pipelineCard" hidden>
      <h2>Waiting for the malware scan</h2>
      <p class="muted">New uploads are scanned by Microsoft Defender for Storage before anyone can open them.</p>
      <div id="pipeline"></div>
    </section>
    <div class="files-layout" id="layout">
      <section class="card" aria-label="Files">
        <div class="toolbar">
          <div class="search-box">${ico("search")}<input type="search" id="search" placeholder="Search files…" aria-label="Search files" /></div>
          <select id="typeSel" aria-label="Filter by type"></select>
          <select id="scanSel" aria-label="Filter by scan status"></select>
          <select id="ownerSel" aria-label="Filter by owner" hidden></select>
          <select id="sort" aria-label="Sort files"><option value="modified">Modified (newest)</option><option value="name">Name (A–Z)</option><option value="size">Size (largest)</option></select>
          <button class="icon-btn" id="refresh" aria-label="Refresh" title="Refresh">${ico("refresh")}</button>
        </div>
        <div class="table-frame"><div id="list">${loading(4)}</div></div>
        <div class="list-foot"><p class="muted small" id="listFoot"></p><button class="link-btn small" id="trashLink" type="button" hidden></button></div>
      </section>
      <div class="modal-backdrop" id="panelBackdrop" hidden></div>
      <aside class="card side-panel file-modal" id="panel" role="dialog" aria-modal="true" aria-label="File details" hidden></aside>
    </div>
    <section class="card" id="trashCard">
      <h2>Recently deleted</h2>
      <div id="trash">${loading(1)}</div>
    </section>`;

  // The details popup lives on <body> so no page card can be layered above it.
  const panelEl = $("#panel", root), backdropEl = $("#panelBackdrop", root);
  document.body.append(backdropEl, panelEl);

  // Global search (header) links here as #/files?q=<name>.
  const hq = new URLSearchParams(location.hash.split("?")[1] || "").get("q");
  if (hq) { st.q = hq; $("#search", root).value = hq; }

  const status = await api("/api/status").catch(() => null);
  st.status = status;
  if (status && $("#upHint", root)) $("#upHint", root).textContent = `Up to ${status.limits.maxUploadMb} MB per file (${status.limits.maxFilesPerUpload} at a time). ${ALLOWED_HINT}.`;
  if (status?.features.recoveryMode && $(".upload-card", root)) $(".upload-card", root).innerHTML = `<p class="banner-inline warn">Recovery mode is on: uploads are disabled. Files below are read from the replica.</p>`;

  async function load() {
    // Fetch the file list and the recently-deleted list together so both update at once.
    const q = st.all ? "?scope=all" : "";
    const filesReq = api(`/api/files${q}`), trashReq = api(`/api/trash${q}`);
    trashReq.catch(() => {}); // handled below
    try {
      const data = await filesReq;
      st.files = data.files;
      st.pipeline = data.pipeline || [];
      if (st.sel && !byId(st.sel)) closePanel();
      renderList();
      renderPipeline();
    } catch (err) {
      $("#list", root).innerHTML = `<div class="error-panel"><p>${esc(err.message)}</p></div>`;
    }
    try {
      const t = await trashReq;
      st.trash = t.items;
      renderTrash(t);
    } catch (err) {
      $("#trash", root).innerHTML = `<p class="muted">${esc(err.message)}</p>`;
    }
  }

  // ---------- list ----------
  const KINDS = [["all", "All files"], ["image", "Images"], ["document", "Documents"], ["media", "Media"], ["archive", "Archives"], ["other", "Other"]];
  const SCAN_LABEL = { clean: "Clean", unverified: "Not verified", "not-scanned": "Not scanned", pending: "Scanning", quarantined: "Quarantined", failed: "Scan failed" };
  const options = (sel, list, current) => {
    sel.innerHTML = list.map(([v, l]) => `<option value="${esc(v)}" ${v === current ? "selected" : ""}>${esc(l)}</option>`).join("");
  };
  function renderFilters() {
    options($("#typeSel", root), KINDS.map(([k, l]) => [k, `${l} (${k === "all" ? st.files.length : st.files.filter((f) => kindOf(f.name) === k).length})`]), st.filter);
    const scans = [...new Set(st.files.map((f) => f.scanStatus))];
    options($("#scanSel", root), [["all", "Any scan status"], ...scans.map((x) => [x, SCAN_LABEL[x] || x])], st.scan);
    const owners = [...new Set(st.files.map((f) => f.owner).filter(Boolean))].sort();
    const os = $("#ownerSel", root);
    os.hidden = owners.length < 2;
    options(os, [["all", "Any owner"], ...owners.map((o) => [o, o])], st.owner);
  }

  function renderList() {
    renderFilters();
    const q = st.q.toLowerCase();
    const files = st.files
      .filter((f) => (st.filter === "all" || kindOf(f.name) === st.filter) && (st.scan === "all" || f.scanStatus === st.scan) && (st.owner === "all" || f.owner === st.owner) && f.name.toLowerCase().includes(q))
      .sort((a, b) => (st.sort === "name" ? a.name.localeCompare(b.name) : st.sort === "size" ? b.size - a.size : new Date(b.modified) - new Date(a.modified)));
    $("#listFoot", root).textContent = st.files.length ? `Showing ${files.length} of ${st.files.length} file${st.files.length === 1 ? "" : "s"}${st.sel ? " · 1 selected" : ""}` : "";
    if (!files.length) {
      $("#list", root).innerHTML = st.files.length ? empty("No matching files", "Try another search or filter.") : empty("No files yet", "Upload your first file above.");
      return;
    }
    $("#list", root).innerHTML = `<table class="table files-table${st.all ? " show-owner" : ""}">
      <thead><tr><th scope="col">Name</th><th scope="col" class="col-type">Type</th><th scope="col">Scan status</th><th scope="col">Size</th><th scope="col" class="col-owner">Owner</th><th scope="col">Modified</th><th scope="col" class="col-actions">Actions</th></tr></thead>
      <tbody>${files.map((f) => `<tr data-id="${esc(f.id)}" class="selectable${st.sel === f.id ? " is-selected" : ""}">
        <td><div class="fname">${fileIcon(f.name)}<span title="${esc(f.name)}">${esc(f.name)}</span>${f.scope === "shared" ? badge("Shared library", "neutral") : ""}</div></td>
        <td data-label="Type" class="col-type"><span class="type-pill">${TYPE_LABEL[kindOf(f.name)]}</span></td>
        <td data-label="Scan status">${scanStatus(f.scanStatus)}</td>
        <td data-label="Size">${fmtSize(f.size)}</td>
        <td data-label="Owner" class="col-owner">${esc(f.owner || "—")}</td>
        <td data-label="Modified">${fmtDate(f.modified)}</td>
        <td class="row-actions">
          ${previewOf(f.name) ? `<button class="icon-btn act" data-act="preview" title="Preview" aria-label="Preview ${esc(f.name)}">${ico("eye")}</button>` : ""}
          <button class="icon-btn act" data-act="download" title="Download" aria-label="Download ${esc(f.name)}">${ico("download")}</button>
          <button class="icon-btn act" data-act="share" title="Share link" aria-label="Share link for ${esc(f.name)}">${ico("link")}</button>
          <button class="icon-btn act" data-act="details" title="Versions, tier and details" aria-label="Details for ${esc(f.name)}">${ico("dots")}</button>
          <button class="icon-btn act act-danger" data-act="delete" title="Delete" aria-label="Delete ${esc(f.name)}">${ico("trash")}</button>
        </td></tr>`).join("")}</tbody></table>`;
  }

  // ---------- side panel (Preview / Details) ----------
  function closePanel() {
    st.sel = null;
    panelEl.hidden = true;
    backdropEl.hidden = true;
    $("#layout", root).classList.remove("with-panel");
    $$("#list tr.is-selected", root).forEach((r) => r.classList.remove("is-selected"));
  }
  function select(f) {
    st.sel = f.id;
    st.tab = "preview";
    $$("#list tr", root).forEach((r) => r.classList.toggle("is-selected", r.dataset.id === f.id));
    $("#listFoot", root).textContent = $("#listFoot", root).textContent.replace(/ · 1 selected$/, "") + " · 1 selected";
    renderPanel(f);
  }
  function renderPanel(f) {
    const panel = panelEl;
    const opening = panel.hidden;
    panel.hidden = false;
    backdropEl.hidden = false;
    if (opening) setTimeout(() => panel.querySelector("[data-pact=close]")?.focus(), 0);
    $("#layout", root).classList.add("with-panel");
    panel.innerHTML = `
      <div class="panel-head">${fileIcon(f.name)}<h2 title="${esc(f.name)}">${esc(f.name)}</h2><button class="icon-btn" data-pact="close" aria-label="Close details">${ico("x")}</button></div>
      <div class="tabs" role="tablist">
        <button class="tab" role="tab" data-tab="preview" aria-selected="${st.tab === "preview"}">Preview</button>
        <button class="tab" role="tab" data-tab="details" aria-selected="${st.tab === "details"}">Details</button>
      </div>
      <div class="panel-body" id="pbody"></div>
      <div class="panel-foot">
        <button class="btn btn-outline" data-pact="download">${ico("download")} Download</button>
        <button class="btn" data-pact="share">${ico("link")} Share link</button>
        <button class="icon-btn" data-pact="more" title="Versions, access tier and more" aria-label="Versions, access tier and more">${ico("dots")}</button>
      </div>`;
    if (st.tab === "preview") panelPreview(f); else panelDetails(f);
  }
  const infoRows = (f) => `
    <div class="panel-scan"><span>Scan status</span><div>${scanStatus(f.scanStatus)}<div class="muted small">${f.scanStatus === "clean" ? "No threats detected by Microsoft Defender." : f.scanStatus === "not-scanned" ? "Malware scanning is off in this deployment." : "Not confirmed by the malware scanner."}</div></div></div>
    <dl class="panel-rows">
      <dt>Type</dt><dd>${TYPE_LABEL[kindOf(f.name)]} (${esc((extOf(f.name) || "file").toUpperCase())})</dd>
      <dt>Size</dt><dd>${fmtSize(f.size)} <span class="muted">(${Number(f.size).toLocaleString()} bytes)</span></dd>
      <dt>Owner</dt><dd>${esc(f.owner || "—")}</dd>
      <dt>Modified</dt><dd>${fmtTime(f.modified)}</dd>
      <dt>Access tier</dt><dd>${esc(f.tier || "—")}</dd>
      <dt>Location</dt><dd>Azure Blob Storage (private container)</dd>
    </dl>`;
  async function panelPreview(f) {
    const seq = ++st.seq;
    const body = $("#pbody", panelEl);
    const kind = previewOf(f.name);
    body.innerHTML = `<div class="panel-preview" id="pp">${kind ? '<div class="note">Loading preview…</div>' : `<div class="note">${fileIcon(f.name, true)}<p>No inline preview for this file type.</p></div>`}</div>${infoRows(f)}`;
    if (!kind) return;
    try {
      let html;
      if (kind === "text") {
        const r = await fetch(`/api/files/${enc(f.id)}/text?x=1`, { credentials: "same-origin" });
        if (!r.ok) throw new ApiError(r.status, await r.json().catch(() => ({})));
        const text = await r.text();
        html = `<pre></pre>`;
        if (seq !== st.seq) return;
        $("#pp", panelEl).innerHTML = html;
        $("#pp pre", panelEl).textContent = text.slice(0, 4000);
        return;
      }
      const l = await api(`/api/link/${enc(f.id)}?purpose=preview`);
      const src = esc(l.url);
      html = kind === "image" ? `<img src="${src}" alt="${esc(f.name)}" />`
        : kind === "pdf" ? `<iframe src="${src}" title="${esc(f.name)}"></iframe>`
        : kind === "video" ? `<video src="${src}" controls muted></video>`
        : `<audio src="${src}" controls></audio>`;
      if (seq === st.seq) $("#pp", panelEl).innerHTML = html;
    } catch (err) {
      if (seq === st.seq) $("#pp", panelEl).innerHTML = `<div class="note">${esc(err.message)}</div>`;
    }
  }
  async function panelDetails(f) {
    const seq = ++st.seq;
    const body = $("#pbody", panelEl);
    body.innerHTML = loading(4);
    try {
      const info = await api(`/api/files/${enc(f.id)}/details`);
      if (seq !== st.seq) return;
      body.innerHTML = `
        <dl class="panel-rows">
          <dt>Content type</dt><dd class="mono">${esc(info.contentType || "—")}</dd>
          <dt>Malware scan</dt><dd>${scanBadge(info.scan.status)}${info.scan.scannedAt ? `<div class="muted small">${fmtTime(info.scan.scannedAt)}</div>` : ""}</dd>
          <dt>Uploaded by</dt><dd class="mono">${esc(info.uploadedBy || "—")}</dd>
          <dt>Access tier</dt><dd>${esc(info.tier || "—")}</dd>
          <dt>SHA-256</dt><dd class="mono small">${esc(info.processing?.sha256 || "not computed")}</dd>
          ${info.processing?.width ? `<dt>Dimensions</dt><dd>${info.processing.width} × ${info.processing.height}</dd>` : ""}
          <dt>Replication</dt><dd>${info.replication.length ? info.replication.map((r) => badge(r.status, r.status === "complete" ? "ok" : r.status === "failed" ? "bad" : "info")).join(" ") : '<span class="muted">no replication policy reported</span>'}</dd>
        </dl>
        <button class="btn btn-sm upload-version" data-pact="more">${ico("history")} Versions &amp; access tier…</button>`;
    } catch (err) {
      if (seq === st.seq) body.innerHTML = `<div class="error-panel"><p>${esc(err.message)}</p></div>`;
    }
  }
  panelEl.addEventListener("click", (e) => {
    const f = byId(st.sel);
    const tab = e.target.closest("[data-tab]");
    if (tab && f) { st.tab = tab.dataset.tab; renderPanel(f); return; }
    const a = e.target.closest("[data-pact]")?.dataset.pact;
    if (!a) return;
    if (a === "close") return closePanel();
    if (!f) return;
    if (a === "download") download(f);
    if (a === "share") share(f);
    if (a === "more") details(f);
  });

  function renderPipeline() {
    const card = $("#pipelineCard", root);
    card.hidden = !st.pipeline.length;
    if (!st.pipeline.length) return;
    $("#pipeline", root).innerHTML = `<table class="table"><thead><tr><th>Name</th><th>Status</th><th>Uploaded</th><th>Details</th></tr></thead><tbody>${st.pipeline.map((p) => `<tr><td>${esc(p.name)}</td><td>${scanBadge(p.status)}</td><td>${fmtDate(p.uploadedAt)}</td><td>${p.status === "quarantined" ? `Threat: ${esc(p.threats.join(", ") || "detected")} – the file was isolated and cannot be downloaded.` : p.status === "failed" ? `Not scanned (${esc(p.error || p.scanResult || "unknown")}). It stays blocked.` : "Usually takes seconds to a few minutes."}</td></tr>`).join("")}</tbody></table>`;
    clearTimeout(st.timer);
    if (st.pipeline.some((p) => p.status === "pending")) st.timer = setTimeout(load, 5000);
  }

  function renderTrash(t) {
    const link = $("#trashLink", root);
    link.hidden = !t.items.length;
    link.innerHTML = `${ico("trash")} Recently deleted (${t.items.length}) ↓`;
    if (!t.items.length) {
      const sd = t.softDelete;
      $("#trash", root).innerHTML = `<p class="muted">Nothing here. ${t.versioningDetected ? "Blob versioning keeps previous versions of deleted files." : sd?.enabled ? `Soft delete keeps deleted files for ${sd.days} days.` : "Soft delete and versioning appear to be off – deletions would be permanent."}</p>`;
      return;
    }
    $("#trash", root).innerHTML = `<table class="table"><thead><tr><th>Name</th><th>Deleted</th><th>Recoverable via</th><th></th></tr></thead><tbody>${t.items.map((i) => `<tr data-id="${esc(i.id)}"><td>${esc(i.name)}</td><td>${fmtDate(i.deletedOn || i.lastModified)}</td><td>${i.recoverableVia === "version" ? "previous version" : `soft delete${i.remainingRetentionDays !== null && i.remainingRetentionDays !== undefined ? ` (${i.remainingRetentionDays} days left)` : ""}`}</td><td><button class="btn btn-sm" data-act="recover">Recover</button></td></tr>`).join("")}</tbody></table>`;
  }

  // ---------- actions ----------
  const byId = (id) => st.files.find((f) => f.id === id);
  $("#list", root).addEventListener("click", async (e) => {
    const btn = e.target.closest("button[data-act]");
    const tr = e.target.closest("tr[data-id]");
    if (!tr) return;
    const f = byId(tr.dataset.id);
    if (!f) return;
    if (!btn) { select(f); return; }
    const act = btn.dataset.act;
    if (act === "download") download(f);
    if (act === "share") share(f);
    if (act === "preview") preview(f);
    if (act === "details") details(f);
    if (act === "delete") del(f);
  });
  $("#typeSel", root).addEventListener("change", (e) => { st.filter = e.target.value; renderList(); });
  $("#scanSel", root).addEventListener("change", (e) => { st.scan = e.target.value; renderList(); });
  $("#ownerSel", root).addEventListener("change", (e) => { st.owner = e.target.value; renderList(); });
  $("#search", root).addEventListener("input", (e) => { st.q = e.target.value; renderList(); });
  $("#sort", root).addEventListener("change", (e) => { st.sort = e.target.value; renderList(); });
  $("#refresh", root).addEventListener("click", load);
  $("#scopeAll", root)?.addEventListener("change", (e) => { st.all = e.target.checked; load(); });
  $("#trash", root).addEventListener("click", async (e) => {
    const b = e.target.closest("[data-act=recover]");
    if (!b) return;
    const id = b.closest("tr").dataset.id;
    b.disabled = true;
    try {
      const r = await api(`/api/trash/${enc(id)}/recover`, { method: "POST" });
      toast(`Recovered ${id.split("/").pop()} (via ${r.via})`, "ok");
      load();
    } catch (err) { toast(err.message, "err"); b.disabled = false; }
  });

  function download(f, versionId) {
    // The server checks access, then redirects to a short-lived SAS URL (or streams in private mode).
    const a = document.createElement("a");
    a.href = `/api/download/${enc(f.id)}${versionId ? `?versionId=${enc(versionId)}` : ""}`;
    a.rel = "noopener";
    document.body.append(a);
    a.click();
    a.remove();
  }

  async function share(f) {
    try {
      const l = await api(`/api/link/${enc(f.id)}?purpose=share`);
      const ok = await copyText(l.url);
      dialog({
        title: "Secure link",
        body: `<p>${ok ? "Copied to your clipboard." : "Copy the link below."} It is <strong>read-only</strong> and expires ${l.expiresOn ? `at <strong>${fmtTime(l.expiresOn)}</strong> (${l.minutes} minutes)` : "soon"}.</p>
          <textarea class="linkbox" readonly rows="3" aria-label="Secure link">${esc(l.url)}</textarea>
          <p class="muted small">${l.via === "sas" ? "This is an Azure SAS URL for this one file. Anyone with the link can download the file until it expires, even if your account is later restricted." : "This is an application link: it is checked on every use and stops working if access is revoked."}</p>`,
        actions: [{ label: "Done", tone: "primary", onClick: (d) => d.close() }],
      });
    } catch (err) { toast(err.message, "err"); }
  }

  async function preview(f, versionId) {
    const kind = previewOf(f.name);
    const v = versionId ? `&versionId=${enc(versionId)}` : "";
    const body = document.createElement("div");
    body.className = "preview";
    body.innerHTML = `<div class="page-loading">Loading preview…</div>`;
    const d = dialog({ title: f.name, body, wide: true, actions: [{ label: "Download", tone: "primary", onClick: () => download(f, versionId) }] });
    try {
      if (kind === "text") {
        const r = await fetch(`/api/files/${enc(f.id)}/text?x=1${v}`, { credentials: "same-origin" });
        if (!r.ok) throw new ApiError(r.status, await r.json().catch(() => ({})));
        const text = await r.text();
        body.innerHTML = `<pre class="text-preview"></pre>${r.headers.get("x-preview-truncated") === "1" ? `<p class="muted">Showing the first part of a ${fmtSize(Number(r.headers.get("x-file-size")))} file.</p>` : ""}`;
        $("pre", body).textContent = text;
        return;
      }
      const l = await api(`/api/link/${enc(f.id)}?purpose=preview${v}`);
      const src = esc(l.url);
      body.innerHTML = kind === "image" ? `<img src="${src}" alt="${esc(f.name)}" />`
        : kind === "pdf" ? `<iframe src="${src}" title="${esc(f.name)}"></iframe>`
        : kind === "video" ? `<video src="${src}" controls></video>`
        : `<audio src="${src}" controls></audio>`;
      if (l.expiresOn) body.insertAdjacentHTML("beforeend", `<p class="muted small">Preview link expires at ${fmtTime(l.expiresOn)}.</p>`);
    } catch (err) {
      body.innerHTML = `<div class="error-panel"><p>${esc(err.message)}</p></div>`;
    }
    return d;
  }

  async function details(f) {
    const body = document.createElement("div");
    body.innerHTML = loading(3);
    dialog({ title: f.name, body, wide: true });
    try {
      const [info, versions] = await Promise.all([api(`/api/files/${enc(f.id)}/details`), api(`/api/files/${enc(f.id)}/versions`)]);
      const tiers = (st.status?.tiers || ["Hot", "Cool", "Cold", "Archive"]);
      body.innerHTML = `
        <dl class="kv">
          <dt>Size</dt><dd>${fmtSize(info.size)}</dd>
          <dt>Type</dt><dd>${esc(info.contentType)}</dd>
          <dt>Modified</dt><dd>${fmtTime(info.modified)}</dd>
          <dt>Malware scan</dt><dd>${scanBadge(info.scan.status)} ${info.scan.scannedAt ? `<small class="muted">at ${fmtTime(info.scan.scannedAt)}</small>` : ""}</dd>
          <dt>SHA-256</dt><dd><code>${esc(info.processing?.sha256 || "not computed")}</code></dd>
          ${info.processing?.width ? `<dt>Dimensions</dt><dd>${info.processing.width} × ${info.processing.height}</dd>` : ""}
          ${info.processing?.duplicateOf?.length ? `<dt>Duplicates</dt><dd>Same content as ${info.processing.duplicateOf.length} other file(s)</dd>` : ""}
          <dt>Replication</dt><dd>${info.replication.length ? info.replication.map((r) => badge(r.status, r.status === "complete" ? "ok" : r.status === "failed" ? "bad" : "info")).join(" ") : '<span class="muted">no object replication policy reported</span>'}</dd>
          <dt>Access tier</dt><dd><select id="tierSel" aria-label="Access tier">${tiers.map((t) => `<option ${t === info.tier ? "selected" : ""}>${t}</option>`).join("")}</select> <button class="btn btn-sm" id="tierBtn">Change tier</button></dd>
        </dl>
        <h3>Versions</h3>
        ${versions.versions.length ? `<table class="table"><thead><tr><th>Version</th><th>Size</th><th>Scan</th><th></th></tr></thead><tbody>${versions.versions.map((v) => `<tr data-v="${esc(v.versionId)}"><td>${fmtTime(v.modified)} ${v.isCurrent ? badge("current", "ok") : ""}</td><td>${fmtSize(v.size)}</td><td>${v.scan ? scanBadge(v.scan === "clean" ? "clean" : "unverified") : st.status?.features.malwareScanning === "off" ? "—" : scanBadge("unverified")}</td><td class="row-actions">${v.isCurrent ? "" : `${previewOf(f.name) ? '<button class="btn btn-sm" data-vact="preview">Preview</button>' : ""}<button class="btn btn-sm" data-vact="download">Download</button><button class="btn btn-sm" data-vact="restore" ${v.restorable ? "" : 'disabled title="Never verified by the malware scanner"'}>Restore</button>`}</td></tr>`).join("")}</tbody></table>` : `<p class="muted">${versions.versioningDetected ? "Only the current version exists." : "Blob versioning is not enabled, so no history is kept."}</p>`}
        ${versions.versioningDetected && !st.status?.features.recoveryMode ? `<label class="btn btn-sm upload-version">Upload new version<input type="file" hidden id="verInput"/></label>` : ""}`;
      $("#tierBtn", body).onclick = async () => {
        try { await api(`/api/files/${enc(f.id)}/tier`, { method: "PUT", json: { tier: $("#tierSel", body).value } }); toast(`Tier set to ${$("#tierSel", body).value}`, "ok"); load(); } catch (err) { toast(err.message, "err"); }
      };
      body.addEventListener("click", async (e) => {
        const b = e.target.closest("[data-vact]");
        if (!b) return;
        const v = b.closest("tr").dataset.v;
        if (b.dataset.vact === "download") download(f, v);
        if (b.dataset.vact === "preview") preview(f, v);
        if (b.dataset.vact === "restore") {
          if (!(await confirmDialog({ title: "Restore this version?", text: "The current content becomes a previous version, so nothing is lost.", confirm: "Restore", tone: "primary" }))) return;
          try { await api(`/api/files/${enc(f.id)}/versions/${enc(v)}/restore`, { method: "POST" }); toast("Version restored", "ok"); body.closest("dialog").close(); load(); } catch (err) { toast(err.message, "err"); }
        }
      });
      $("#verInput", body)?.addEventListener("change", (e) => {
        const file = e.target.files[0];
        if (file) { body.closest("dialog").close(); upload(file, { mode: "version", target: f }); }
      });
    } catch (err) {
      body.innerHTML = `<div class="error-panel"><p>${esc(err.message)}</p></div>`;
    }
  }

  async function del(f) {
    const ok = await confirmDialog({ title: `Delete “${f.name}”?`, text: "You can recover it from <strong>Recently deleted</strong> while versioning or soft delete keeps a copy.", confirm: "Delete" });
    if (!ok) return;
    try {
      const r = await api(`/api/files/${enc(f.id)}`, { method: "DELETE" });
      toast(r.recoverable ? `Deleted ${f.name} – recoverable` : `Deleted ${f.name} permanently`, r.recoverable ? "ok" : "warn");
      load();
    } catch (err) { toast(err.message, "err"); }
  }

  // ---------- upload (XHR for progress; never retried automatically) ----------
  const dz = $("#dropzone", root);
  const input = $("#fileInput", root);
  if (dz && input) {
    $("#uploadBtn", root)?.addEventListener("click", () => input.click());
    dz.addEventListener("click", () => input.click());
    dz.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); input.click(); } });
    dz.addEventListener("dragover", (e) => { e.preventDefault(); dz.classList.add("over"); });
    dz.addEventListener("dragleave", () => dz.classList.remove("over"));
    dz.addEventListener("drop", (e) => { e.preventDefault(); dz.classList.remove("over"); queueFiles(e.dataTransfer.files); });
    input.addEventListener("change", () => { queueFiles(input.files); input.value = ""; });
  }
  function queueFiles(list) {
    const max = st.status?.limits.maxUploadMb ?? 100;
    for (const file of list) {
      if (file.size > max * 1024 * 1024) { toast(`${file.name} is larger than ${max} MB`, "err"); continue; }
      if (file.size === 0) { toast(`${file.name} is empty`, "err"); continue; }
      upload(file);
    }
  }

  function upload(file, { mode = "create", target } = {}) {
    const li = document.createElement("li");
    li.innerHTML = `<div class="q-top"><span class="q-name"></span><span class="q-pct">0%</span></div><progress max="100" value="0"></progress><div class="q-msg" hidden></div>`;
    $(".q-name", li).textContent = mode === "version" ? `${target.name} (new version)` : file.name;
    $("#queue", root).prepend(li);
    const form = new FormData();
    form.append("files", file, mode === "version" ? target.name : file.name);
    const url = mode === "version" ? `/api/files/${enc(target.id)}/versions` : `/api/upload${mode === "rename" ? "?conflict=rename" : ""}`;
    const xhr = new XMLHttpRequest();
    xhr.open("POST", url);
    xhr.setRequestHeader("x-csrf-token", session.csrf);
    xhr.upload.onprogress = (e) => { if (e.lengthComputable) { const p = Math.round((e.loaded / e.total) * 100); $("progress", li).value = p; $(".q-pct", li).textContent = `${p}%`; } };
    xhr.onload = () => {
      let body = {};
      try { body = JSON.parse(xhr.responseText); } catch { /* not JSON */ }
      const msg = $(".q-msg", li);
      msg.hidden = false;
      if (xhr.status === 201) {
        const u = body.uploaded[0];
        li.classList.add("done");
        msg.textContent = body.scanning ? "Uploaded – waiting for the malware scan" : u.renamed ? `Stored as “${u.name}”` : "Stored in Azure Blob Storage";
        load();
        setTimeout(() => li.remove(), 6000);
        return;
      }
      li.classList.add("failed");
      const fail = body.failed?.[0] || body;
      if (fail.code === "FILE_EXISTS") {
        const existing = st.files.find((x) => x.name === file.name && x.scope === "mine");
        msg.innerHTML = `${esc(fail.error)} <button class="btn btn-sm" data-c="rename">Keep both</button> ${existing ? '<button class="btn btn-sm" data-c="version">Upload as new version</button>' : ""}`;
        msg.onclick = (e) => {
          const c = e.target.closest("[data-c]")?.dataset.c;
          if (!c) return;
          li.remove();
          upload(file, c === "rename" ? { mode: "rename" } : { mode: "version", target: existing });
        };
      } else {
        msg.textContent = fail.error || `Upload failed (HTTP ${xhr.status})`;
        if (body.stored?.length) msg.textContent += " – some files were stored; refresh before retrying.";
      }
    };
    xhr.onerror = () => {
      li.classList.add("failed");
      const msg = $(".q-msg", li);
      msg.hidden = false;
      msg.textContent = "Connection lost during the upload. It was NOT retried automatically – refresh the list to check whether it arrived, then try again if needed.";
    };
    xhr.send(form);
  }

  await load();
  $("#trashLink", root).addEventListener("click", () => $("#trashCard", root).scrollIntoView({ behavior: "smooth", block: "start" }));
  // The file details open as a popup: Escape or a click outside closes it.
  backdropEl.addEventListener("click", () => closePanel());
  const onKey = (e) => { if (e.key === "Escape" && st.sel && !document.querySelector("dialog[open]")) closePanel(); };
  document.addEventListener("keydown", onKey);
  return () => { clearTimeout(st.timer); document.removeEventListener("keydown", onKey); panelEl.remove(); backdropEl.remove(); };
}
