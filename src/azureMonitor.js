// Real Azure Monitor platform metrics for the storage account (optional).
//
// Azure Monitor metrics live in the management plane, so they need an Entra
// identity with the "Monitoring Reader" role on the storage account – a
// storage account key cannot read them. Configure AZURE_STORAGE_RESOURCE_ID
// and give the App Service's managed identity that role. When this is not set
// up the dashboard says so instead of showing made-up numbers.
"use strict";

const METRICS = ["Transactions", "Availability", "SuccessE2ELatency", "UsedCapacity"];

function summarizeMetrics(json) {
  const out = {};
  for (const m of json.value || []) {
    const name = m.name?.value;
    const points = (m.timeseries || []).flatMap((t) => t.data || []);
    const totals = points.map((p) => p.total).filter((v) => typeof v === "number");
    const avgs = points.map((p) => p.average).filter((v) => typeof v === "number");
    const avg = avgs.length ? avgs.reduce((a, b) => a + b, 0) / avgs.length : null;
    if (name === "Transactions") out.transactions = totals.reduce((a, b) => a + b, 0);
    if (name === "Availability") out.availabilityPercent = avg === null ? null : Math.round(avg * 100) / 100;
    if (name === "SuccessE2ELatency") out.avgE2ELatencyMs = avg === null ? null : Math.round(avg * 10) / 10;
    if (name === "UsedCapacity") out.usedCapacityBytes = avgs.length ? avgs[avgs.length - 1] : null;
    out.series = out.series || {};
    out.series[name] = points.map((p) => ({ t: p.timeStamp, v: name === "Transactions" ? p.total ?? 0 : p.average ?? null }));
  }
  return out;
}

function createAzureMonitor(resourceId, { logger, credential, fetchImpl = fetch } = {}) {
  if (!resourceId) {
    return { configured: false, async getMetrics() { return { configured: false }; } };
  }
  let cache = null;
  let cred = credential;

  async function getMetrics() {
    if (cache && Date.now() - cache.at < 5 * 60_000) return cache.value;
    try {
      cred ||= new (require("@azure/identity").DefaultAzureCredential)();
      const token = await cred.getToken("https://management.azure.com/.default");
      const url = `https://management.azure.com${resourceId}/providers/Microsoft.Insights/metrics?api-version=2023-10-01` +
        `&metricnames=${METRICS.join(",")}&timespan=PT24H&interval=PT1H&aggregation=Total,Average`;
      const res = await fetchImpl(url, { headers: { Authorization: `Bearer ${token.token}` }, signal: AbortSignal.timeout(15_000) });
      if (!res.ok) {
        const reason = res.status === 403 ? "The app's identity needs the Monitoring Reader role on the storage account." : `Azure Monitor returned HTTP ${res.status}.`;
        const value = { configured: true, ok: false, error: reason };
        cache = { at: Date.now(), value };
        return value;
      }
      const value = { configured: true, ok: true, timespan: "last 24 hours", source: "Azure Monitor", ...summarizeMetrics(await res.json()) };
      cache = { at: Date.now(), value };
      return value;
    } catch (err) {
      logger?.warn("Azure Monitor metrics unavailable", { error: err });
      return { configured: true, ok: false, error: "No Azure identity available to read Azure Monitor metrics (enable the managed identity)." };
    }
  }

  return { configured: true, getMetrics };
}

module.exports = { createAzureMonitor, summarizeMetrics, METRICS };
