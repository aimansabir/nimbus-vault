// Sends Nimbus Vault security/activity events to a Log Analytics workspace with
// the Azure Monitor Logs Ingestion API (data collection endpoint + rule), so
// Microsoft Sentinel analytics rules can query them (table NimbusVaultEvents_CL).
//
// Authentication: the VM's managed identity (role "Monitoring Metrics Publisher"
// on the data collection rule). No keys. Events are batched every 5 seconds.
// Everything passes through redactDeep() first: no SAS signatures, keys or tokens.
"use strict";

const { redactDeep } = require("../logger");

const SEVERITY = {
  "malware.detected": "High",
  "soar.action": "Medium",
  "account.suspended": "High",
  "access.denied": "Medium",
  "scan.failed": "Medium",
  "instance.unreachable": "Medium",
  "user.roles": "Medium",
  "login:failure": "Medium",
};

function severityOf(evt) {
  return SEVERITY[`${evt.type}:${evt.outcome}`] || SEVERITY[evt.type] || (evt.outcome === "failure" ? "Low" : "Informational");
}

// Pure: activity event → table row (column names match infra/modules/monitoring.bicep).
function toRow(evt) {
  return redactDeep({
    TimeGenerated: evt.time,
    EventType: evt.type,
    Outcome: evt.outcome,
    Severity: severityOf(evt),
    UserId: evt.user || "",
    ClientIp: evt.ip || "",
    FileId: evt.file || "",
    Detail: evt.detail || "",
    CorrelationId: evt.correlationId || "",
    Instance: evt.instance || "",
    App: "NimbusVault",
  });
}

function createLogIngestion(config, { logger, credential, fetchImpl = fetch } = {}) {
  const { endpoint, ruleId, stream } = config.logsIngestion;
  const enabled = Boolean(endpoint && ruleId);
  const queue = [];
  let timer = null;
  let cred = credential;
  const stats = { sent: 0, failed: 0, lastSuccess: null, lastError: null };

  async function flush() {
    if (!enabled || !queue.length) return;
    const batch = queue.splice(0, 500);
    try {
      cred ||= new (require("@azure/identity").DefaultAzureCredential)();
      const { token } = await cred.getToken("https://monitor.azure.com//.default");
      const url = `${endpoint}/dataCollectionRules/${encodeURIComponent(ruleId)}/streams/${encodeURIComponent(stream)}?api-version=2023-01-01`;
      const r = await fetchImpl(url, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(batch), signal: AbortSignal.timeout(15000) });
      if (!r.ok) throw Object.assign(new Error(`Logs Ingestion API returned ${r.status}`), { status: r.status });
      stats.sent += batch.length;
      stats.lastSuccess = new Date().toISOString();
    } catch (err) {
      stats.failed += batch.length;
      stats.lastError = err.status === 403 ? "Managed identity lacks 'Monitoring Metrics Publisher' on the data collection rule." : String(err.message).slice(0, 120);
      logger?.warn("log ingestion failed", { error: err, events: batch.length });
      if (queue.length < 5000) queue.unshift(...batch.slice(0, 1000)); // keep a bounded backlog and retry later
    }
  }

  function send(evt) {
    if (!enabled) return;
    queue.push(toRow(evt));
    if (!timer) {
      timer = setInterval(() => flush().catch(() => {}), 5000);
      timer.unref();
    }
  }

  async function stop() {
    if (timer) clearInterval(timer);
    await flush().catch(() => {});
  }

  return { enabled, send, flush, stop, status: () => ({ enabled, stream, ...stats, queued: queue.length }) };
}

module.exports = { createLogIngestion, toRow, severityOf };
