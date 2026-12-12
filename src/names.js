// Blob name handling.
//
// Two different jobs:
//  1. sanitizeUploadName(): turn an untrusted browser filename into a safe,
//     readable blob name. Unicode (é, 日本, emoji) and spaces are kept.
//  2. validateBlobName(): check a name that arrives in a URL (e.g. DELETE
//     /api/files/:name). The Azure SDK resolves "../" in names, so without this
//     check "../other-container/x" would reach a DIFFERENT container.
"use strict";

const { AppError } = require("./errors");

const MAX_UPLOAD_NAME = 200; // generous for people, far below Azure's 1024 limit
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/g;
// Bidirectional-override characters can disguise "gpj.exe" as "exe.jpg".
const BIDI = /[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
// Characters that are illegal on Windows or confusing inside URLs.
const RISKY = /[<>:"|?*#%\\]/g;

function sanitizeUploadName(original) {
  let n = String(original ?? "").normalize("NFC");
  n = n.split(/[\\/]/).pop(); // drop any client-side folder path
  n = n.replace(/\s+/g, " "); // tabs/newlines become spaces before control characters are dropped
  n = n.replace(CONTROL, "").replace(BIDI, "").replace(RISKY, "_").trim();
  n = n.replace(/^\.+/, "").replace(/[. ]+$/, ""); // no hidden ".files", no trailing dots
  if (!n) return null;
  if ([...n].length > MAX_UPLOAD_NAME) {
    const dot = n.lastIndexOf(".");
    const ext = dot > 0 ? n.slice(dot) : "";
    n = [...n.slice(0, dot > 0 ? dot : n.length)].slice(0, MAX_UPLOAD_NAME - [...ext].length).join("").trim() + ext;
  }
  return n;
}

function validateBlobName(name) {
  if (typeof name !== "string" || name.length === 0 || name.length > 1024) {
    throw new AppError(400, "INVALID_NAME", "Invalid file name.");
  }
  if (/[\u0000-\u001f\u007f-\u009f]/.test(name) || name.includes("\\") || name.startsWith("/")) {
    throw new AppError(400, "INVALID_NAME", "Invalid file name.");
  }
  const segments = name.split("/");
  if (segments.some((s) => s === "" || s === "." || s === "..")) {
    throw new AppError(400, "INVALID_NAME", "Invalid file name.");
  }
  return name;
}

// Azure version IDs are UTC timestamps such as 2026-12-10T15:05:13.8090000Z
function validateVersionId(v) {
  if (v === undefined || v === null || v === "") return undefined;
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,7})?Z$/.test(v)) {
    throw new AppError(400, "INVALID_VERSION", "Invalid version id.");
  }
  return v;
}

// RFC 6266 / RFC 5987: an ASCII fallback plus the exact UTF-8 name, so
// "résumé 2026.pdf" downloads with its real name in every modern browser.
function contentDisposition(type, filename) {
  const base = String(filename).split("/").pop();
  const fallback = base.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  const encoded = encodeURIComponent(base).replace(/['()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
  return `${type}; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

// "report.pdf" → "report (1).pdf", "report (2).pdf", ...
async function nextAvailableName(name, exists, maxTries = 50) {
  if (!(await exists(name))) return name;
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : "";
  for (let i = 1; i <= maxTries; i++) {
    const candidate = `${stem} (${i})${ext}`;
    if (!(await exists(candidate))) return candidate;
  }
  throw new AppError(409, "FILE_EXISTS", "Could not find a free name for this file.");
}

module.exports = { sanitizeUploadName, validateBlobName, validateVersionId, contentDisposition, nextAvailableName, MAX_UPLOAD_NAME };
