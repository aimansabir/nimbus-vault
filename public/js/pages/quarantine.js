// Quarantine: metadata only. There is deliberately no download button:
// quarantined files are investigated in Microsoft Defender for Cloud.
import { $, $$, api, esc, fmtSize, fmtTime, empty, loading, ico } from "../core.js";

export async function render(root) {
  root.innerHTML = `<div class="page-head"><div><h1>Quarantine</h1><p class="lead">Malicious files are isolated in a separate private container so they can never reach users.</p></div><button class="btn" id="r">${ico("refresh")} Refresh</button></div><div id="q">${loading(3)}</div>`;
  let selected = null;

  const load = async () => {
    const [d, scans] = await Promise.all([api("/api/security/quarantine"), api("/api/security/scans").catch(() => null)]);
    const el = $("#q", root);
    if (d.mode === "off") { el.innerHTML = `<section class="card">${empty("Malware scanning is off", "Nothing is quarantined in the core profile.")}</section>`; return; }
    const recs = new Map((scans?.records || []).map((r) => [r.path, r]));
    const failed = scans?.counts?.failed || 0;
    const clean = scans?.counts?.clean || 0;
    el.innerHTML = `
      <div class="count-pills">
        <div class="count-pill bad">${ico("shield")}<span>${d.items.length} Malicious</span></div>
        <div class="count-pill warn">${ico("alert")}<span>${failed} Not scanned</span></div>
        <div class="count-pill ok">${ico("checkCircle")}<span>${clean} Released clean</span></div>
      </div>
      <section class="card">
        <div class="card-head"><h2>Quarantined files (${d.items.length})</h2>
          <div class="search-box">${ico("search")}<input type="search" id="qs" placeholder="Search files…" aria-label="Search quarantined files" /></div></div>
        ${d.items.length ? `<div class="table-frame"><table class="table" id="qt"><thead><tr><th>File</th><th>Verdict</th><th>Size</th><th>Quarantined</th><th>Uploaded by</th></tr></thead><tbody>${d.items.map((i) => `<tr class="selectable" data-id="${esc(i.id)}"><td><div class="fname">${ico("file")}<span title="${esc(i.id)}">${esc(i.name)}</span></div></td><td><span class="badge badge-bad">${ico("shield")} Malicious</span></td><td>${fmtSize(i.size)}</td><td>${fmtTime(i.quarantinedAt)}</td><td class="mono small">${esc(i.uploadedBy || "—")}</td></tr>`).join("")}</tbody></table></div>` : empty("Quarantine is empty", "No malicious uploads have been detected.")}
      </section>
      <section class="card" id="qd" ${d.items.length ? "" : "hidden"}></section>`;

    const detail = () => {
      const item = d.items.find((i) => i.id === selected) || d.items[0];
      if (!item) return;
      selected = item.id;
      $$("#qt tr[data-id]", root).forEach((tr) => tr.classList.toggle("is-selected", tr.dataset.id === item.id));
      const rec = recs.get(item.id);
      $("#qd", root).innerHTML = `
        <div class="detail-title">${ico("file")}<div style="flex:1;min-width:0"><h2 style="overflow-wrap:anywhere">${esc(item.name)}</h2><span class="muted small">Quarantined file</span></div><span class="badge badge-bad">${ico("shield")} Malicious</span></div>
        <div class="detail-grid">
          <div><h3 style="margin-top:0">File details</h3>
            <dl class="kv">
              <dt>Size</dt><dd>${fmtSize(item.size)}</dd>
              <dt>Quarantined</dt><dd>${fmtTime(item.quarantinedAt)}</dd>
              <dt>Uploaded by</dt><dd class="mono small">${esc(item.uploadedBy || rec?.ownerKey || "—")}</dd>
              <dt>Path</dt><dd class="mono small">/quarantine/${esc(item.id)}</dd>
              <dt>Detection</dt><dd>${esc(rec?.threats?.join(", ") || rec?.scanResult || "Malicious (Defender for Storage)")}</dd>
              ${rec?.scanFinishedAt ? `<dt>Scanned</dt><dd>${fmtTime(rec.scanFinishedAt)}</dd>` : ""}
            </dl>
          </div>
          <div><h3 style="margin-top:0">How it is contained</h3>
            <div class="banner-inline warn">${ico("lock")}<span>Quarantined files can never be downloaded through Nimbus Vault, by any role.</span></div>
            <p class="muted small">Microsoft Defender for Storage flagged the upload; the scan pipeline copied it to the private <span class="mono">quarantine</span> container and removed it from the incoming container. Investigate and delete it in Microsoft Defender for Cloud when the investigation is closed.</p>
          </div>
        </div>`;
    };
    $("#qt", root)?.addEventListener("click", (e) => { const tr = e.target.closest("tr[data-id]"); if (tr) { selected = tr.dataset.id; detail(); } });
    $("#qs", root)?.addEventListener("input", (e) => {
      const q = e.target.value.toLowerCase();
      $$("#qt tbody tr", root).forEach((tr) => { tr.hidden = !tr.textContent.toLowerCase().includes(q); });
    });
    detail();
  };
  $("#r", root).onclick = load;
  await load();
}
