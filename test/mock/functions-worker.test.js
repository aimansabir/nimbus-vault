// MOCK tests for the Azure Functions worker (functions/lib/handlers.js) and
// for the SOAR playbook's queue message format.
// The events are TEST EVENTS written by hand in the documented Event Grid
// schemas; they test our handling code, not Azure itself.
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const { startTestServer, SAMPLES, testerPath } = require("../helpers/server");
const { FakeStorage } = require("../helpers/fakeStorage");
const { createHandlers, blobPathFromSubject } = require("../../functions/lib/handlers");
const { parseSoarMessage } = require("../../src/security/soar");
const { loadConfig } = require("../../src/config");
const playbook = require("../../sentinel/playbooks/respond-to-incident.json");

const TOPIC = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg/providers/Microsoft.EventGrid/topics/nv-scan";
const quiet = { info() {}, warn() {}, error() {} };

function scanEvent(container, path, etag, result) {
  return {
    id: crypto.randomUUID(), topic: TOPIC, eventType: "Microsoft.Security.MalwareScanningResult", eventTime: new Date().toISOString(),
    data: { blobUri: `${container.containerUrl}/${path.split("/").map(encodeURIComponent).join("/")}`, eTag: etag, scanResultType: result,
      scanResultDetails: result === "Malicious" ? { malwareNamesFound: ["Virus:DOS/EICAR_Test_File"] } : null },
  };
}
const blobCreated = (path) => ({
  id: crypto.randomUUID(), eventType: "Microsoft.Storage.BlobCreated",
  subject: `/blobServices/default/containers/uploads/blobs/${path}`, data: { api: "CopyBlob" },
});

test("blob path from Event Grid subject", () => {
  assert.equal(blobPathFromSubject("/blobServices/default/containers/uploads/blobs/users/ab/x.pdf", "uploads"), "users/ab/x.pdf");
  assert.equal(blobPathFromSubject("/blobServices/default/containers/quarantine/blobs/x.pdf", "uploads"), null);
  assert.equal(blobPathFromSubject("/blobServices/default/containers/uploads/blobs/../x", "uploads"), null);
  assert.equal(blobPathFromSubject(undefined, "uploads"), null);
});

test("worker configuration: AUTH_MODE=none only with NIMBUS_ROLE=worker", () => {
  const base = { AZURE_STORAGE_ACCOUNT_URL: "https://stx.blob.core.windows.net", STATE_STORE: "table", AUTH_MODE: "none" };
  assert.equal(loadConfig({ ...base, NIMBUS_ROLE: "worker" }).config.role, "worker");
  assert.throws(() => loadConfig(base), /only allowed for the background worker/);
});

test("function handlers: scan result → release → processing", async (t) => {
  const storage = new FakeStorage({ versioning: true });
  const srv = await startTestServer({ storage, env: { SCAN_MODE: "defender", SCAN_EVENT_TOPIC_ID: TOPIC, PROCESSING_MODE: "function" } });
  t.after(() => srv.close());
  const c = srv.client();
  await c.login();
  const incoming = storage.withContainer("incoming");
  const h = createHandlers({ services: srv, logger: quiet });

  const up = await c.upload([{ name: "fn.pdf", data: SAMPLES.pdf }]);
  assert.equal(up.status, 201);
  const etag = incoming.blobs.get(testerPath("fn.pdf")).current.etag;

  await t.test("clean scan result is released into uploads (and is idempotent)", async () => {
    const ev = scanEvent(incoming, testerPath("fn.pdf"), etag, "No threats found");
    assert.equal((await h.onScanResult(ev)).outcome, "released");
    assert.equal((await h.onScanResult(ev)).outcome, "duplicate", "Event Grid redelivery does nothing");
    assert.equal(storage.blobs.get(testerPath("fn.pdf")).current.metadata.nvscan, "clean");
  });

  await t.test("web app does NOT process inline in function mode; BlobCreated does", async () => {
    assert.equal(await srv.processor.getResult(testerPath("fn.pdf")).then((r) => r?.status || null), null);
    const out = await h.onBlobCreated(blobCreated(testerPath("fn.pdf")));
    assert.equal(out.outcome, "done");
    const r = await srv.processor.getResult(testerPath("fn.pdf"));
    assert.equal(r.status, "done");
    assert.match(r.sha256, /^[0-9a-f]{64}$/);
    assert.equal((await h.onBlobCreated(blobCreated(testerPath("fn.pdf")))).outcome, "already-done");
  });

  await t.test("unverified, foreign or deleted blobs are not processed", async () => {
    assert.equal((await h.onBlobCreated({ ...blobCreated("x"), eventType: "Microsoft.Storage.BlobDeleted" })).reason, "wrong-event-type");
    assert.equal((await h.onBlobCreated({ ...blobCreated("x"), subject: "/blobServices/default/containers/quarantine/blobs/x" })).reason, "other-container");
    assert.equal((await h.onBlobCreated(blobCreated(testerPath("never-existed.txt")))).reason, "blob-gone");
  });
});

test("SOAR playbook messages are accepted by the app's queue parser", () => {
  // Fill the playbook's Compose templates with the values Logic Apps would insert.
  const values = {
    "@{items('For_each_account')?['Name']}": "entra:11111111-1111-1111-1111-111111111111:22222222-2222-2222-2222-222222222222",
    "@{outputs('Incident_number')}": "42",
    "@{triggerBody()?['object']?['properties']?['title']}": "Nimbus Vault – mass deletion by one account",
    "@{triggerBody()?['object']?['properties']?['severity']}": "High",
  };
  const fill = (obj) => JSON.parse(Object.entries(values).reduce((s, [k, v]) => s.split(k).join(v), JSON.stringify(obj)));
  const fe = playbook.actions.For_each_account.actions;
  const restrict = fill(fe.Restrict_message.inputs);
  const suspend = fill(fe.If_high_severity.actions.Suspend_message.inputs);
  for (const [msg, action] of [[restrict, "restrict"], [suspend, "suspend"]]) {
    const b64 = Buffer.from(JSON.stringify(msg)).toString("base64"); // base64(string(outputs(...)))
    const parsed = parseSoarMessage(b64);
    assert.equal(parsed.ok, true, JSON.stringify(parsed));
    assert.equal(parsed.action, action);
    assert.equal(parsed.incident, "42");
  }
  // Suspension is only ever REQUESTED for High severity; the app waits for an admin.
  assert.deepEqual(playbook.actions.For_each_account.actions.If_high_severity.expression.and[0].equals[1], "High");
  // The playbook never calls anything but the queue and Sentinel.
  const urls = JSON.stringify(playbook).match(/"uri":\s*"[^"]+"/g);
  assert.ok(urls.every((u) => u.includes("parameters('queueUrl')")));
});
