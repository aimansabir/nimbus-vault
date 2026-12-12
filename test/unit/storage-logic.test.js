// UNIT tests (no network): inventory grouping (versions / soft delete),
// SAS token contents, upload stream inspection, telemetry and Azure Monitor parsing.
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { Readable } = require("stream");
const { buildInventory, summarize, createStorage } = require("../../src/storage");
const { UploadInspector } = require("../../src/uploadEngine");
const { typeForName } = require("../../src/fileTypes");
const { parseAppInsightsConnectionString, buildEventEnvelope, createTelemetry } = require("../../src/telemetry");
const { summarizeMetrics, createAzureMonitor } = require("../../src/azureMonitor");
const { loadConfig } = require("../../src/config");
const { SAMPLES } = require("../helpers/server");

const p = (extra = {}) => ({ contentLength: 10, contentType: "image/png", lastModified: new Date("2026-01-01"), accessTier: "Hot", ...extra });

test("inventory without versioning: plain blobs are files", () => {
  const inv = buildInventory([{ name: "a.png", properties: p() }, { name: "b.pdf", properties: p({ contentLength: 5 }) }]);
  assert.deepEqual(inv.files.map((f) => f.name).sort(), ["a.png", "b.pdf"]);
  assert.equal(inv.trash.length, 0);
  assert.equal(inv.versioningObserved, false);
});

test("inventory with versioning: versions are grouped, deleted blobs go to trash", () => {
  const inv = buildInventory([
    { name: "a.png", versionId: "2026-01-01T00:00:01.0000000Z", properties: p() },
    { name: "a.png", versionId: "2026-01-01T00:00:02.0000000Z", isCurrentVersion: true, properties: p() },
    { name: "gone.txt", versionId: "2026-01-01T00:00:03.0000000Z", properties: p() },
    { name: "gone.txt", versionId: "2026-01-01T00:00:04.0000000Z", properties: p() },
  ]);
  assert.equal(inv.versioningObserved, true);
  assert.deepEqual(inv.files.map((f) => [f.name, f.versionCount]), [["a.png", 2]]);
  assert.equal(inv.trash.length, 1);
  assert.equal(inv.trash[0].recoverableVia, "version");
  assert.equal(inv.trash[0].latestVersionId, "2026-01-01T00:00:04.0000000Z");
});

test("inventory with soft delete only: soft-deleted blobs are recoverable", () => {
  const inv = buildInventory([
    { name: "x.pdf", deleted: true, properties: p({ deletedOn: new Date("2026-01-02"), remainingRetentionDays: 6 }) },
  ]);
  assert.equal(inv.files.length, 0);
  assert.equal(inv.trash[0].recoverableVia, "soft-delete");
  assert.equal(inv.trash[0].remainingRetentionDays, 6);
});

test("a name that exists again is not shown in trash even if an older copy was deleted", () => {
  const inv = buildInventory([
    { name: "x.pdf", deleted: true, properties: p() },
    { name: "x.pdf", properties: p() },
  ]);
  assert.equal(inv.files.length, 1);
  assert.equal(inv.trash.length, 0);
});

test("summary counts files, bytes, kinds, tiers and previous versions", () => {
  const s = summarize([
    { name: "a.png", size: 10, kind: "image", tier: "Hot", versionCount: 3 },
    { name: "b.pdf", size: 5, kind: "doc", tier: "Cool", versionCount: 1 },
  ], [{}]);
  assert.equal(s.fileCount, 2);
  assert.equal(s.totalBytes, 15);
  assert.deepEqual(s.byKind.image, { count: 1, bytes: 10 });
  assert.deepEqual(s.byTier.Cool, { count: 1, bytes: 5 });
  assert.equal(s.previousVersions, 2);
  assert.equal(s.trashCount, 1);
});

const KEY = Buffer.alloc(64, 9).toString("base64");
function sharedKeyStorage(extra = {}) {
  const { config } = loadConfig({ AZURE_STORAGE_CONNECTION_STRING: `DefaultEndpointsProtocol=https;AccountName=stcloud;AccountKey=${KEY};EndpointSuffix=core.windows.net`, LOCAL_AUTH_PASSWORD: "local-password-1", ...extra });
  return createStorage(config);
}

test("service SAS: read-only, single blob, HTTPS-only, 15 minutes, no account key", async () => {
  const s = sharedKeyStorage();
  const before = Date.now();
  const { url, expiresOn, minutes } = await s.createSasUrl("résumé 2026.pdf", { disposition: "attachment", contentType: "application/pdf" });
  const u = new URL(url);
  const q = u.searchParams;
  assert.equal(u.protocol, "https:");
  assert.equal(decodeURIComponent(u.pathname), "/uploads/résumé 2026.pdf");
  assert.equal(q.get("sp"), "r", "read permission only");
  assert.equal(q.get("sr"), "b", "scoped to one blob");
  assert.equal(q.get("spr"), "https", "HTTPS only");
  assert.ok(q.get("sig"));
  assert.equal(minutes, 15);
  const se = Date.parse(q.get("se"));
  assert.ok(se - before <= 15 * 60_000 + 1000 && se - before >= 15 * 60_000 - 2000, "expires in ~15 minutes");
  assert.equal(Math.abs(Date.parse(expiresOn) - se) < 1000, true, "reported expiry equals the token's expiry");
  assert.match(q.get("rscd"), /^attachment; filename="r_sum_ 2026.pdf"; filename\*=UTF-8''r%C3%A9sum%C3%A9%202026\.pdf$/);
  assert.ok(!url.includes(KEY) && !url.includes(encodeURIComponent(KEY)), "account key never appears");
});

test("version SAS targets the specific version (sr=bv)", async () => {
  const s = sharedKeyStorage();
  const { url } = await s.createSasUrl("a.png", { versionId: "2026-12-10T15:05:13.8090000Z" });
  const q = new URL(url).searchParams;
  assert.equal(q.get("sr"), "bv");
  assert.equal(q.get("versionid"), "2026-12-10T15:05:13.8090000Z");
  assert.equal(q.get("sp"), "r");
});

test("user delegation SAS (managed identity mode) is read-only and carries no key", async () => {
  const { config } = loadConfig({ AZURE_STORAGE_ACCOUNT_URL: "https://stcloud.blob.core.windows.net", LOCAL_AUTH_PASSWORD: "local-password-1" });
  const fakeCredential = { getToken: async () => ({ token: "t", expiresOnTimestamp: Date.now() + 3600_000 }) };
  const s = createStorage(config, { credential: fakeCredential });
  let calls = 0;
  s.service.getUserDelegationKey = async (start, end) => {
    calls++;
    return { signedObjectId: "oid", signedTenantId: "tid", signedStartsOn: start, signedExpiresOn: end, signedService: "b", signedVersion: "2025-01-05", value: Buffer.alloc(32, 1).toString("base64") };
  };
  const { url } = await s.createSasUrl("a.png");
  await s.createSasUrl("b.png");
  const q = new URL(url).searchParams;
  assert.equal(q.get("sp"), "r");
  assert.equal(q.get("spr"), "https");
  assert.equal(q.get("skoid"), "oid", "signed with a user delegation key");
  assert.equal(calls, 1, "delegation key is cached and reused");
});

async function drain(stream) {
  const chunks = [];
  for await (const c of stream) chunks.push(c);
  return Buffer.concat(chunks);
}

test("UploadInspector passes genuine content through unchanged", async () => {
  const data = Buffer.concat([SAMPLES.png, Buffer.alloc(20000, 3)]);
  const out = await drain(Readable.from([data.subarray(0, 5), data.subarray(5, 9000), data.subarray(9000)]).pipe(new UploadInspector({ maxBytes: 1e6, type: typeForName("a.png") })));
  assert.ok(out.equals(data));
});

test("UploadInspector rejects mismatched, empty and oversized content", async () => {
  const run = (buf, max = 1e6, name = "a.png") => drain(Readable.from(buf.length ? [buf] : []).pipe(new UploadInspector({ maxBytes: max, type: typeForName(name) })));
  await assert.rejects(run(Buffer.from("MZ not an image")), { code: "CONTENT_MISMATCH" });
  await assert.rejects(run(Buffer.alloc(0)), { code: "EMPTY_FILE" });
  await assert.rejects(run(Buffer.concat([SAMPLES.png, Buffer.alloc(100)]), 50), { code: "TOO_LARGE" });
});

test("Application Insights: connection string parsing and event envelope", async () => {
  const cs = "InstrumentationKey=00000000-0000-0000-0000-000000000001;IngestionEndpoint=https://westeurope-5.in.applicationinsights.azure.com/;LiveEndpoint=https://x";
  assert.deepEqual(parseAppInsightsConnectionString(cs), { iKey: "00000000-0000-0000-0000-000000000001", trackUrl: "https://westeurope-5.in.applicationinsights.azure.com/v2/track" });
  const env = buildEventEnvelope("k", "NimbusVault.upload", { file: "a.png" }, new Date("2026-01-01T00:00:00Z"));
  assert.equal(env.data.baseType, "EventData");
  assert.equal(env.data.baseData.name, "NimbusVault.upload");
  const sent = [];
  const t = createTelemetry(cs, { fetchImpl: async (url, opts) => { sent.push([url, JSON.parse(opts.body)]); return { ok: true }; }, flushMs: 60_000 });
  t.trackEvent("NimbusVault.download", { file: "x" });
  await t.stop();
  assert.equal(sent.length, 1);
  assert.equal(sent[0][0], "https://westeurope-5.in.applicationinsights.azure.com/v2/track");
  assert.equal(sent[0][1][0].data.baseData.name, "NimbusVault.download");
  assert.equal(createTelemetry(null).enabled, false);
});

test("Azure Monitor: metrics response is summarised; missing role is explained", async () => {
  const fixture = {
    value: [
      { name: { value: "Transactions" }, timeseries: [{ data: [{ timeStamp: "t1", total: 10 }, { timeStamp: "t2", total: 5 }] }] },
      { name: { value: "Availability" }, timeseries: [{ data: [{ timeStamp: "t1", average: 100 }, { timeStamp: "t2", average: 99.5 }] }] },
      { name: { value: "SuccessE2ELatency" }, timeseries: [{ data: [{ timeStamp: "t1", average: 12 }, { timeStamp: "t2", average: 8 }] }] },
      { name: { value: "UsedCapacity" }, timeseries: [{ data: [{ timeStamp: "t1", average: 1000 }, { timeStamp: "t2", average: 2048 }] }] },
    ],
  };
  const s = summarizeMetrics(fixture);
  assert.equal(s.transactions, 15);
  assert.equal(s.availabilityPercent, 99.75);
  assert.equal(s.avgE2ELatencyMs, 10);
  assert.equal(s.usedCapacityBytes, 2048);

  const id = "/subscriptions/s/resourceGroups/rg/providers/Microsoft.Storage/storageAccounts/acct";
  const credential = { getToken: async () => ({ token: "tok" }) };
  let calledUrl;
  const ok = createAzureMonitor(id, { credential, fetchImpl: async (url) => { calledUrl = url; return { ok: true, json: async () => fixture }; } });
  const r = await ok.getMetrics();
  assert.equal(r.ok, true);
  assert.equal(r.source, "Azure Monitor");
  assert.match(calledUrl, /management\.azure\.com\/subscriptions\/s\/.*metricnames=Transactions,Availability,SuccessE2ELatency,UsedCapacity/);
  const denied = createAzureMonitor(id, { credential, fetchImpl: async () => ({ ok: false, status: 403 }) });
  assert.match((await denied.getMetrics()).error, /Monitoring Reader/);
  assert.deepEqual(await createAzureMonitor(null).getMetrics(), { configured: false });
});
