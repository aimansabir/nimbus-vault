// In-memory stand-in for src/storage.js, used by the MOCK tests.
// It imitates Azure's behaviour for conditional writes, blob versioning and
// soft delete closely enough to test the API logic – but it is NOT Azure.
// Real behaviour is covered by the emulator (Azurite) and live tests.
"use strict";

const { AppError, fromAzureError } = require("../../src/errors");
const { buildInventory, TIERS } = require("../../src/storage");

let clock = Date.parse("2026-01-01T00:00:00Z");
const nextVersionId = () => new Date((clock += 1000)).toISOString().replace("Z", "0000Z");

class FakeStorage {
  constructor({ versioning = false, softDeleteDays = 0, containerName = "uploads" } = {}) {
    this.versioning = versioning;
    this.softDeleteDays = softDeleteDays;
    this.blobs = new Map(); // name -> { current, versions: [], softDeleted }
    this.accountName = "fakeaccount";
    this.containerName = containerName;
    this.containerUrl = `https://fakeaccount.blob.core.windows.net/${containerName}`;
    this.siblings = new Map([[containerName, this]]);
    // Tests may look a blob up by its short name; it is then resolved inside the
    // tester's folder (users/<owner>/name) if no blob has exactly that path.
    const blobs = this.blobs;
    const rawGet = blobs.get.bind(blobs);
    blobs.get = (k) => rawGet(k) ?? rawGet(require("./server").testerPath(k));
    this.blobOrigin = "https://fakeaccount.blob.core.windows.net";
    this.authMethod = "shared-key";
    this.isEmulator = false;
    this.down = false;
    this.failNext = null; // raw Azure-like error thrown by the next operation
    this.sasRequests = [];
    this.publicContainer = false;
  }

  guard() {
    if (this.down) throw fromAzureError({ code: "ECONNREFUSED", message: "connect ECONNREFUSED 10.0.0.1:443" });
    if (this.failNext) {
      const e = this.failNext;
      this.failNext = null;
      throw fromAzureError(e);
    }
  }

  entry(name) {
    if (!this.blobs.has(name)) this.blobs.set(name, { current: null, versions: [], softDeleted: null });
    return this.blobs.get(name);
  }

  async checkConnection() {
    try { this.guard(); return { ok: true, containerExists: true, publicAccessLevel: "private" }; } catch (e) { return { ok: false, containerExists: null, code: e.code, error: e.message }; }
  }
  async ensureContainer() { return false; }
  async getPrivacyStatus() {
    const status = this.publicContainer ? 200 : 409;
    return { verified: !this.publicContainer, containerAccessLevel: this.publicContainer ? "container" : "private", anonymousList: { status, errorCode: this.publicContainer ? null : "PublicAccessNotPermitted" }, anonymousRead: null, accountBlocksPublicAccess: !this.publicContainer, isPublic: this.publicContainer };
  }
  async getServiceInfo() {
    return { skuName: "Standard_LRS", accountKind: "StorageV2", softDelete: { enabled: this.softDeleteDays > 0, days: this.softDeleteDays || null } };
  }

  // Produces SDK-shaped listing items, then reuses the REAL buildInventory().
  items() {
    const out = [];
    for (const [name, e] of this.blobs) {
      const props = (b) => ({ contentLength: b.data.length, contentType: b.contentType, lastModified: b.modified, accessTier: b.tier, etag: b.etag });
      if (this.versioning) {
        for (const v of e.versions) out.push({ name, versionId: v.versionId, isCurrentVersion: e.current?.versionId === v.versionId ? true : undefined, properties: props(v), metadata: v.metadata });
      } else if (e.current) {
        out.push({ name, properties: props(e.current), metadata: e.current.metadata });
      }
      if (e.softDeleted) out.push({ name, deleted: true, properties: { ...props(e.softDeleted), deletedOn: e.softDeleted.deletedOn, remainingRetentionDays: this.softDeleteDays } });
    }
    return out;
  }

  async listInventory() { this.guard(); return buildInventory(this.items()); }

  async listVersions(name) {
    this.guard();
    const e = this.blobs.get(name);
    if (!e || !this.versioning) return [];
    return e.versions.map((v) => ({ versionId: v.versionId, isCurrent: e.current?.versionId === v.versionId, size: v.data.length, contentType: v.contentType, modified: v.modified, tier: v.tier, scan: v.metadata?.nvscan || null }))
      .sort((a, b) => (a.versionId < b.versionId ? 1 : -1));
  }

  async exists(name) { this.guard(); return Boolean(this.blobs.get(name)?.current); }

  async getProperties(name, versionId) {
    this.guard();
    const e = this.blobs.get(name);
    const b = versionId ? e?.versions.find((v) => v.versionId === versionId) : e?.current;
    if (!b) throw fromAzureError({ statusCode: 404, code: "BlobNotFound" });
    return { contentLength: b.data.length, contentType: b.contentType, etag: b.etag, versionId: this.versioning ? b.versionId : undefined, accessTier: b.tier, lastModified: b.modified, metadata: { ...(b.metadata || {}) } };
  }

  write(name, data, contentType, metadata = {}) {
    const e = this.entry(name);
    const blob = { data, contentType, metadata: { ...metadata }, etag: `"0x${Math.random().toString(16).slice(2)}"`, modified: new Date(clock += 1000), tier: "Hot", versionId: nextVersionId() };
    e.current = blob;
    if (this.versioning) e.versions.push(blob);
    return blob;
  }

  async uploadStream(name, stream, { contentType, mode = "create", etag, signal, metadata } = {}) {
    this.guard();
    const chunks = [];
    for await (const c of stream) {
      if (signal?.aborted) throw new AppError(400, "ABORTED", "aborted");
      chunks.push(c);
    }
    const e = this.blobs.get(name);
    if (mode === "create" && e?.current) throw fromAzureError({ statusCode: 409, code: "BlobAlreadyExists" });
    if (mode === "replace" && e?.current?.etag !== etag) throw fromAzureError({ statusCode: 412, code: "ConditionNotMet" });
    const b = this.write(name, Buffer.concat(chunks), contentType, metadata);
    return { etag: b.etag, versionId: this.versioning ? b.versionId : null };
  }

  // Other containers of the same fake account (incoming, quarantine, …).
  withContainer(name) {
    if (!this.siblings.has(name)) {
      const c = new FakeStorage({ versioning: this.versioning, softDeleteDays: this.softDeleteDays, containerName: name });
      c.siblings = this.siblings;
      this.siblings.set(name, c);
    }
    return this.siblings.get(name);
  }

  blobClient(name) { return { url: `${this.containerUrl}/${encodeURIComponent(name)}` }; }

  async copyFrom(source, srcName, dstName, { sourceEtag, sourceVersionId, metadata, mode = "create", ifMatch } = {}) {
    this.guard();
    const se = source.blobs.get(srcName);
    const sb = sourceVersionId ? se?.versions.find((v) => v.versionId === sourceVersionId) : se?.current;
    if (!sb) throw fromAzureError({ statusCode: 404, code: "BlobNotFound" });
    if (sourceEtag && sb.etag !== sourceEtag) throw fromAzureError({ statusCode: 412, code: "SourceConditionNotMet" });
    const de = this.blobs.get(dstName);
    if (mode === "create" && de?.current) throw fromAzureError({ statusCode: 409, code: "BlobAlreadyExists" });
    if (ifMatch && de?.current?.etag !== ifMatch) throw fromAzureError({ statusCode: 412, code: "ConditionNotMet" });
    const b = this.write(dstName, Buffer.from(sb.data), sb.contentType, metadata || sb.metadata);
    return { etag: b.etag, versionId: this.versioning ? b.versionId : null };
  }

  async setMetadata(name, metadata, { ifMatch } = {}) {
    this.guard();
    const e = this.blobs.get(name);
    if (!e?.current) throw fromAzureError({ statusCode: 404, code: "BlobNotFound" });
    if (ifMatch && e.current.etag !== ifMatch) throw fromAzureError({ statusCode: 412, code: "ConditionNotMet" });
    this.write(name, e.current.data, e.current.contentType, metadata); // like Azure: new ETag (and version)
  }

  async downloadStream(name, versionId) {
    this.guard();
    const e = this.blobs.get(name);
    const b = versionId ? e?.versions.find((v) => v.versionId === versionId) : e?.current;
    if (!b) throw fromAzureError({ statusCode: 404, code: "BlobNotFound" });
    const { Readable } = require("stream");
    return { stream: Readable.from([b.data]), size: b.data.length, contentType: b.contentType, etag: b.etag, metadata: { ...b.metadata } };
  }

  async deleteFile(name, { ifMatch } = {}) {
    this.guard();
    const e = this.blobs.get(name);
    if (!e?.current) throw fromAzureError({ statusCode: 404, code: "BlobNotFound" });
    if (ifMatch && e.current.etag !== ifMatch) throw fromAzureError({ statusCode: 412, code: "ConditionNotMet" });
    // Versioning: the current version simply becomes a previous version.
    // Soft delete without versioning: the blob is kept in a soft-deleted state.
    if (!this.versioning && this.softDeleteDays > 0) e.softDeleted = { ...e.current, deletedOn: new Date(clock += 1000) };
    e.current = null;
    if (!this.versioning && !e.softDeleted) this.blobs.delete(name);
  }

  async setTier(name, tier) {
    this.guard();
    if (!TIERS.includes(tier)) throw new AppError(400, "INVALID_TIER", "bad tier");
    const e = this.blobs.get(name);
    if (!e?.current) throw fromAzureError({ statusCode: 404, code: "BlobNotFound" });
    e.current.tier = tier;
  }

  async restoreVersion(name, versionId) {
    this.guard();
    const v = this.blobs.get(name)?.versions.find((x) => x.versionId === versionId);
    if (!v) throw fromAzureError({ statusCode: 404, code: "BlobNotFound" });
    const b = this.write(name, Buffer.from(v.data), v.contentType, v.metadata);
    return { versionId: b.versionId };
  }

  async recoverDeleted(name) {
    this.guard();
    const e = this.blobs.get(name);
    if (e?.current) throw new AppError(409, "FILE_EXISTS", "exists");
    if (e?.softDeleted) { e.current = { ...e.softDeleted }; delete e.current.deletedOn; e.softDeleted = null; return { via: "soft-delete" }; }
    if (e?.versions.length) { const latest = e.versions[e.versions.length - 1]; await this.restoreVersion(name, latest.versionId); return { via: "version", versionId: latest.versionId }; }
    throw new AppError(404, "NOT_RECOVERABLE", "gone");
  }

  async readHead(name, versionId, maxBytes) {
    const b = versionId ? this.blobs.get(name)?.versions.find((v) => v.versionId === versionId) : this.blobs.get(name)?.current;
    this.guard();
    if (!b) throw fromAzureError({ statusCode: 404, code: "BlobNotFound" });
    return { buffer: b.data.subarray(0, maxBytes), size: b.data.length, truncated: b.data.length > maxBytes };
  }

  async createSasUrl(name, opts = {}) {
    this.guard();
    this.sasRequests.push({ name, ...opts });
    const expiresOn = new Date(Date.now() + (opts.minutes || 15) * 60_000).toISOString();
    return { url: `${this.containerUrl}/${name.split("/").map(encodeURIComponent).join("/")}?sp=r&spr=https&sig=FAKESIGNATURE`, expiresOn, minutes: opts.minutes || 15 };
  }
}

module.exports = { FakeStorage };
