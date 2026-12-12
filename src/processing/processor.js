// Event-driven file processing (runs in the Azure Function, or inline in the
// web app when PROCESSING_MODE=inline). For every CLEAN file it records:
//   * SHA-256 of the content (integrity + duplicate detection)
//   * the real format, detected from the bytes (not the name)
//   * image dimensions (PNG, JPEG, GIF, WebP, BMP)
//   * PDF version, page count estimate, encryption flag, title/author if readable
//   * text statistics (lines, characters) for text files
// Results are stored in the shared state (table "nvproc"), keyed by file path
// and ETag, so reprocessing the same content is a no-op (idempotent).
// Quarantined, pending or unverified files are never processed.
"use strict";

const crypto = require("crypto");
const { encodeKey, mutate } = require("../state/store");
const { describeName } = require("../fileTypes");

const MAX_PARSE_BYTES = 4 * 1024 * 1024; // only the first 4 MB are parsed for metadata; the hash covers everything

function detectFormat(head) {
  const h = head;
  const starts = (sig, off = 0) => h.length >= off + sig.length && sig.every((b, i) => h[off + i] === b);
  if (starts([0x89, 0x50, 0x4e, 0x47])) return "png";
  if (starts([0xff, 0xd8, 0xff])) return "jpeg";
  if (starts([0x47, 0x49, 0x46, 0x38])) return "gif";
  if (starts([0x52, 0x49, 0x46, 0x46]) && starts([0x57, 0x45, 0x42, 0x50], 8)) return "webp";
  if (starts([0x42, 0x4d])) return "bmp";
  if (starts([0x25, 0x50, 0x44, 0x46])) return "pdf";
  if (starts([0x50, 0x4b, 0x03, 0x04])) return "zip-container";
  if (starts([0xd0, 0xcf, 0x11, 0xe0])) return "ole-container";
  if (starts([0x1f, 0x8b])) return "gzip";
  if (h.length >= 12 && h.toString("latin1", 4, 8) === "ftyp") return "iso-media";
  if (starts([0x49, 0x44, 0x33]) || starts([0xff, 0xfb])) return "mp3";
  if (!h.includes(0)) return "text";
  return "binary";
}

function imageDimensions(fmt, b) {
  try {
    if (fmt === "png" && b.length >= 24) return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
    if (fmt === "gif" && b.length >= 10) return { width: b.readUInt16LE(6), height: b.readUInt16LE(8) };
    if (fmt === "bmp" && b.length >= 26) return { width: b.readInt32LE(18), height: Math.abs(b.readInt32LE(22)) };
    if (fmt === "webp" && b.length >= 30) {
      const chunk = b.toString("latin1", 12, 16);
      if (chunk === "VP8X") return { width: 1 + b.readUIntLE(24, 3), height: 1 + b.readUIntLE(27, 3) };
      if (chunk === "VP8 " && b.length >= 30) return { width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff };
      if (chunk === "VP8L" && b.length >= 25) {
        const bits = b.readUInt32LE(21);
        return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
      }
    }
    if (fmt === "jpeg") {
      let i = 2;
      while (i + 9 < b.length) {
        if (b[i] !== 0xff) { i++; continue; }
        const marker = b[i + 1];
        const len = b.readUInt16BE(i + 2);
        if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return { width: b.readUInt16BE(i + 7), height: b.readUInt16BE(i + 5) };
        i += 2 + len;
      }
    }
  } catch { /* truncated header */ }
  return null;
}

function pdfInfo(b) {
  const text = b.toString("latin1");
  const version = (text.match(/^%PDF-(\d\.\d)/) || [])[1] || null;
  const pages = (text.match(/\/Type\s*\/Page(?![s\w])/g) || []).length;
  const field = (name) => {
    const m = text.match(new RegExp(`/${name}\\s*\\(([^)]{0,200})\\)`));
    return m ? m[1].replace(/[^\x20-\x7e]/g, "").trim() || null : null;
  };
  return { version, pageCountEstimate: pages || null, encrypted: /\/Encrypt\b/.test(text), title: field("Title"), author: field("Author"), producer: field("Producer") };
}

function textStats(b, truncated) {
  const s = b.toString("utf8");
  return { lines: s.split("\n").length, characters: s.length, partial: truncated };
}

// Pure analysis of a buffer (unit-tested).
function analyze(name, head, { truncated = false } = {}) {
  const format = detectFormat(head);
  const out = { format, declaredKind: describeName(name).kind, formatMatchesName: true };
  const ext = (name.split(".").pop() || "").toLowerCase();
  const expected = { png: "png", jpg: "jpeg", jpeg: "jpeg", gif: "gif", webp: "webp", bmp: "bmp", pdf: "pdf" }[ext];
  if (expected && expected !== format) out.formatMatchesName = false;
  const dims = imageDimensions(format, head);
  if (dims) out.image = dims;
  if (format === "pdf") out.pdf = pdfInfo(head);
  if (format === "text") out.text = textStats(head, truncated);
  return out;
}

function createProcessor({ storage, store, activity, logger, scanRequired = false }) {
  const key = (path) => encodeKey(path);

  async function setStatus(path, patch) {
    return mutate(store, "nvproc", "f", key(path), (cur) => ({ ...cur, ...patch, path, updatedAt: new Date().toISOString() }), { create: {} });
  }

  // Idempotent: the same path + ETag is processed once.
  async function processFile(path, { correlationId } = {}) {
    const props = await storage.getProperties(path);
    if (scanRequired && props.metadata?.nvscan !== "clean") {
      return { outcome: "skipped", reason: "not-verified-clean" }; // never process unverified files
    }
    const existing = await store.get("nvproc", "f", key(path));
    if (existing?.status === "done" && existing.blobEtag === props.etag) return { outcome: "already-done" };

    const started = Date.now();
    await setStatus(path, { status: "processing", blobEtag: props.etag, attempts: (existing?.attempts || 0) + 1, correlationId: correlationId || "" });
    try {
      const { stream } = await storage.downloadStream(path);
      const hash = crypto.createHash("sha256");
      const chunks = [];
      let kept = 0;
      let total = 0;
      for await (const chunk of stream) {
        hash.update(chunk);
        total += chunk.length;
        if (kept < MAX_PARSE_BYTES) {
          chunks.push(chunk.subarray(0, MAX_PARSE_BYTES - kept));
          kept += Math.min(chunk.length, MAX_PARSE_BYTES - kept);
        }
      }
      const sha256 = hash.digest("hex");
      const info = analyze(path, Buffer.concat(chunks), { truncated: total > kept });

      // Duplicate detection: other files with the same SHA-256.
      const dupRow = await mutate(store, "nvproc", "sha", sha256, (cur) => {
        const paths = new Set(safeJson(cur.paths, []));
        paths.add(path);
        return { ...cur, paths: JSON.stringify([...paths].slice(-20)) };
      }, { create: {} });
      const duplicates = safeJson(dupRow?.paths, []).filter((p) => p !== path);

      const result = { status: "done", blobEtag: props.etag, size: total, sha256, info: JSON.stringify(info), duplicates: JSON.stringify(duplicates), durationMs: Date.now() - started, error: "" };
      await setStatus(path, result);
      activity?.record({ user: "system:processing", type: "file.processed", file: path, detail: `${info.format}, sha256 ${sha256.slice(0, 12)}…${duplicates.length ? `, ${duplicates.length} duplicate(s)` : ""}` });
      return { outcome: "done", sha256, info, duplicates };
    } catch (err) {
      await setStatus(path, { status: "failed", error: String(err.code || err.message).slice(0, 200) }).catch(() => {});
      logger?.warn("file processing failed", { path, error: err });
      throw err;
    }
  }

  async function getResult(path) {
    const r = await store.get("nvproc", "f", key(path));
    if (!r) return null;
    return {
      status: r.status,
      etag: r.blobEtag || null,
      sha256: r.sha256 || null,
      size: r.size ?? null,
      info: safeJson(r.info, null),
      duplicates: safeJson(r.duplicates, []),
      durationMs: r.durationMs ?? null,
      attempts: r.attempts ?? 0,
      error: r.error || null,
      updatedAt: r.updatedAt || null,
    };
  }

  async function listResults({ limit = 1000 } = {}) {
    const rows = await store.list("nvproc", "f", { limit });
    return rows.map((r) => ({ path: r.path, status: r.status, sha256: r.sha256 || null, durationMs: r.durationMs ?? null, updatedAt: r.updatedAt || null }));
  }

  return { processFile, getResult, listResults };
}

function safeJson(s, def) {
  try { return s ? JSON.parse(s) : def; } catch { return def; }
}

module.exports = { createProcessor, analyze, detectFormat, imageDimensions, pdfInfo };
