// Supported file types.
// The server decides the Content-Type from the extension (never from the
// browser-supplied MIME type) and checks the first bytes of the upload
// ("magic numbers") to make sure the content really is that kind of file.
"use strict";

const bytes = (...b) => Buffer.from(b);
const startsWith = (sig, offset = 0) => (head) =>
  head.length >= offset + sig.length && head.subarray(offset, offset + sig.length).equals(sig);
const ascii = (s, offset = 0) => startsWith(Buffer.from(s, "latin1"), offset);
const anyOf = (...checks) => (head) => checks.some((c) => c(head));

// Text: no NUL bytes in the first chunk (binary files almost always contain them).
const isText = (head) => !head.includes(0);
const isSvg = (head) => isText(head) && /<svg[\s>]/i.test(head.toString("utf8"));

const ZIP = anyOf(ascii("PK\x03\x04"), ascii("PK\x05\x06"));
const OLE = startsWith(bytes(0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1));
const ISO_BMFF = ascii("ftyp", 4); // MP4, MOV, M4A, AVIF ...
const RIFF = (kind) => (head) => ascii("RIFF")(head) && ascii(kind, 8)(head);
const MP3 = anyOf(ascii("ID3"), (h) => h.length > 1 && h[0] === 0xff && (h[1] & 0xe0) === 0xe0);

// kind: used for filters and the dashboard.  preview: how the browser can show it.
// active: content a browser could execute (scripts) if opened directly → always downloaded.
const FILE_TYPES = {
  // Images
  png: { mime: "image/png", kind: "image", preview: "image", check: startsWith(bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) },
  jpg: { mime: "image/jpeg", kind: "image", preview: "image", check: startsWith(bytes(0xff, 0xd8, 0xff)) },
  jpeg: { mime: "image/jpeg", kind: "image", preview: "image", check: startsWith(bytes(0xff, 0xd8, 0xff)) },
  gif: { mime: "image/gif", kind: "image", preview: "image", check: anyOf(ascii("GIF87a"), ascii("GIF89a")) },
  webp: { mime: "image/webp", kind: "image", preview: "image", check: RIFF("WEBP") },
  bmp: { mime: "image/bmp", kind: "image", preview: "image", check: ascii("BM") },
  avif: { mime: "image/avif", kind: "image", preview: "image", check: ISO_BMFF },
  svg: { mime: "image/svg+xml", kind: "image", preview: "image", active: true, check: isSvg },
  // Documents
  pdf: { mime: "application/pdf", kind: "doc", preview: "pdf", check: ascii("%PDF-") },
  txt: { mime: "text/plain; charset=utf-8", kind: "doc", preview: "text", check: isText },
  md: { mime: "text/markdown; charset=utf-8", kind: "doc", preview: "text", check: isText },
  log: { mime: "text/plain; charset=utf-8", kind: "doc", preview: "text", check: isText },
  csv: { mime: "text/csv; charset=utf-8", kind: "doc", preview: "text", check: isText },
  tsv: { mime: "text/tab-separated-values; charset=utf-8", kind: "doc", preview: "text", check: isText },
  json: { mime: "application/json", kind: "doc", preview: "text", check: isText },
  xml: { mime: "application/xml", kind: "doc", preview: "text", active: true, check: isText },
  rtf: { mime: "application/rtf", kind: "doc", preview: null, check: ascii("{\\rtf") },
  doc: { mime: "application/msword", kind: "doc", preview: null, check: OLE },
  xls: { mime: "application/vnd.ms-excel", kind: "doc", preview: null, check: OLE },
  ppt: { mime: "application/vnd.ms-powerpoint", kind: "doc", preview: null, check: OLE },
  docx: { mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", kind: "doc", preview: null, check: ZIP },
  xlsx: { mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", kind: "doc", preview: null, check: ZIP },
  pptx: { mime: "application/vnd.openxmlformats-officedocument.presentationml.presentation", kind: "doc", preview: null, check: ZIP },
  odt: { mime: "application/vnd.oasis.opendocument.text", kind: "doc", preview: null, check: ZIP },
  ods: { mime: "application/vnd.oasis.opendocument.spreadsheet", kind: "doc", preview: null, check: ZIP },
  odp: { mime: "application/vnd.oasis.opendocument.presentation", kind: "doc", preview: null, check: ZIP },
  // Audio / video
  mp4: { mime: "video/mp4", kind: "media", preview: "video", check: ISO_BMFF },
  m4v: { mime: "video/mp4", kind: "media", preview: "video", check: ISO_BMFF },
  mov: { mime: "video/quicktime", kind: "media", preview: "video", check: ISO_BMFF },
  webm: { mime: "video/webm", kind: "media", preview: "video", check: startsWith(bytes(0x1a, 0x45, 0xdf, 0xa3)) },
  mp3: { mime: "audio/mpeg", kind: "media", preview: "audio", check: MP3 },
  m4a: { mime: "audio/mp4", kind: "media", preview: "audio", check: ISO_BMFF },
  wav: { mime: "audio/wav", kind: "media", preview: "audio", check: RIFF("WAVE") },
  ogg: { mime: "audio/ogg", kind: "media", preview: "audio", check: ascii("OggS") },
  flac: { mime: "audio/flac", kind: "media", preview: "audio", check: ascii("fLaC") },
  // Archives
  zip: { mime: "application/zip", kind: "archive", preview: null, check: ZIP },
  gz: { mime: "application/gzip", kind: "archive", preview: null, check: startsWith(bytes(0x1f, 0x8b)) },
  tgz: { mime: "application/gzip", kind: "archive", preview: null, check: startsWith(bytes(0x1f, 0x8b)) },
  "7z": { mime: "application/x-7z-compressed", kind: "archive", preview: null, check: startsWith(bytes(0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c)) },
  tar: { mime: "application/x-tar", kind: "archive", preview: null, check: ascii("ustar", 257) },
};

// Everything above is allowed by default. Executables, scripts and HTML are
// deliberately absent, so they are rejected as unsupported.
const DEFAULT_EXTENSIONS = new Set(Object.keys(FILE_TYPES));

// How many leading bytes are needed to run every check (tar needs 262).
const HEAD_BYTES = 8192;

function extensionOf(name) {
  const base = String(name).split("/").pop();
  const i = base.lastIndexOf(".");
  return i > 0 ? base.slice(i + 1).toLowerCase() : "";
}

function typeForName(name) {
  const ext = extensionOf(name);
  return FILE_TYPES[ext] ? { ext, ...FILE_TYPES[ext] } : null;
}

// Used for blobs that were uploaded outside the app (e.g. through the Portal):
// returns a type-like object even for unknown extensions.
function describeName(name) {
  return typeForName(name) || { ext: extensionOf(name), mime: "application/octet-stream", kind: "other", preview: null };
}

function matchesSignature(type, head) {
  return Boolean(type && type.check(head));
}

module.exports = { FILE_TYPES, DEFAULT_EXTENSIONS, HEAD_BYTES, extensionOf, typeForName, describeName, matchesSignature };
