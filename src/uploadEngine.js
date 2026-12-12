// A Multer "storage engine" that streams each uploaded file straight into
// Azure Blob Storage. The previous version buffered whole files in memory
// (up to 20 × 100 MB = 2 GB of RAM per request); now only a few 4 MB blocks
// are held at any time, and nothing is ever written to the server's disk.
//
// Per-file problems (unsupported type, duplicate name, content that does not
// match its extension, empty file) are reported back per file without
// stopping the other files in the same request.
"use strict";

const { Transform } = require("stream");
const multer = require("multer");
const { AppError } = require("./errors");
const { HEAD_BYTES, typeForName, matchesSignature } = require("./fileTypes");
const { sanitizeUploadName, nextAvailableName } = require("./names");

// Counts bytes, enforces the size limit and holds back the first few KB until
// the file signature has been checked. Nothing reaches Azure before that check.
class UploadInspector extends Transform {
  constructor({ maxBytes, type }) {
    super();
    this.maxBytes = maxBytes;
    this.type = type;
    this.bytes = 0;
    this.head = [];
    this.headLength = 0;
    this.validated = false;
  }

  validate() {
    const head = Buffer.concat(this.head);
    if (!matchesSignature(this.type, head)) {
      throw new AppError(415, "CONTENT_MISMATCH", `The file content does not look like a .${this.type.ext} file.`);
    }
    this.validated = true;
    this.push(head);
    this.head = [];
  }

  _transform(chunk, _enc, cb) {
    this.bytes += chunk.length;
    if (this.bytes > this.maxBytes) return cb(new AppError(413, "TOO_LARGE", "File is larger than the upload limit."));
    if (this.validated) return cb(null, chunk);
    this.head.push(chunk);
    this.headLength += chunk.length;
    try {
      if (this.headLength >= HEAD_BYTES) this.validate();
      cb();
    } catch (err) {
      cb(err);
    }
  }

  _flush(cb) {
    if (this.bytes === 0) return cb(new AppError(400, "EMPTY_FILE", "Empty files (0 bytes) are not accepted."));
    try {
      if (!this.validated) this.validate();
      cb();
    } catch (err) {
      cb(err);
    }
  }
}

function createUploadEngine({ storage, config, logger }) {
  return {
    // req.uploadPlan is set by the route before multer runs:
    //   { mode: "create" | "rename" | "replace", target?, etag?, user,
    //     prefix: "users/<owner-key>/",  storage: where to write (uploads or incoming),
    //     exists(name): is the name taken anywhere (uploads AND incoming) }
    _handleFile(req, file, cb) {
      handle(req, file).then((info) => cb(null, info), (err) => cb(err));
    },
    // Multer calls this to "clean up" when a later file in the same request
    // fails hard (e.g. too large). Files that were already committed are kept
    // and reported to the client (see the 413 handler in app.js) instead of
    // being deleted – deleting would only create recycle-bin entries.
    _removeFile(_req, _file, cb) {
      cb(null);
    },
  };

  async function handle(req, file) {
    const plan = req.uploadPlan || { mode: "create" };
    const stream = file.stream;
    const reject = (err) => {
      stream.resume(); // drain the rest of this file so the next one can be read
      return { rejected: true, originalname: file.originalname, error: { status: err.status, code: err.code, message: err.message } };
    };

    const target = plan.storage || storage;
    const exists = plan.exists || ((n) => storage.exists(n));
    const clean = sanitizeUploadName(file.originalname);
    if (plan.mode !== "replace" && !clean) return reject(new AppError(400, "INVALID_NAME", "The file name is empty or invalid."));
    let name = plan.mode === "replace" ? plan.target : `${plan.prefix || ""}${clean}`;

    const type = typeForName(name);
    if (!type || !config.allowedExtensions.has(type.ext)) {
      return reject(new AppError(415, "UNSUPPORTED_TYPE", `"${clean || name}" is not a supported file type.`));
    }

    try {
      if (plan.mode === "create" && (await exists(name))) {
        return reject(new AppError(409, "FILE_EXISTS", `"${clean}" already exists. Choose "Keep both" or "Upload as new version".`));
      }
      if (plan.mode === "rename") name = await nextAvailableName(name, exists);
    } catch (err) {
      return reject(err);
    }

    const inspector = new UploadInspector({ maxBytes: config.maxUploadBytes, type });
    const abort = new AbortController();
    let sizeLimitHit = false;
    stream.on("limit", () => { sizeLimitHit = true; abort.abort(); });
    const onClose = () => { if (!req.complete) abort.abort(); };
    req.once("close", onClose);
    stream.on("error", (e) => inspector.destroy(e));
    stream.pipe(inspector);

    try {
      const meta = { uploadedby: encodeURIComponent(plan.user || "unknown").slice(0, 256), nvmode: plan.mode === "replace" ? "replace" : "create" };
      if (name.split("/").pop() !== file.originalname) meta.originalname = encodeURIComponent(String(file.originalname)).slice(0, 512);
      const result = await target.uploadStream(name, inspector, {
        contentType: type.mime,
        // In scan mode even a new version is a NEW blob in "incoming".
        mode: plan.mode === "replace" && !plan.scanned ? "replace" : "create",
        etag: plan.etag,
        signal: abort.signal,
        metadata: meta,
      });
      const info = { blobName: name, size: inspector.bytes, contentType: type.mime, versionId: result.versionId, etag: result.etag, renamed: plan.mode === "rename" && name !== `${plan.prefix || ""}${clean}` };
      (req.uploadCommitted ||= []).push({ name, size: inspector.bytes });
      return info;
    } catch (err) {
      stream.unpipe(inspector);
      if (sizeLimitHit || err.code === "TOO_LARGE") {
        stream.resume();
        throw new multer.MulterError("LIMIT_FILE_SIZE", file.fieldname); // whole request → 413
      }
      if (!req.complete && abort.signal.aborted) throw new AppError(400, "ABORTED", "Upload was interrupted.");
      logger?.warn("upload of one file failed", { file: name, code: err.code });
      return reject(err);
    } finally {
      req.removeListener("close", onClose);
    }
  }
}

module.exports = { createUploadEngine, UploadInspector };
