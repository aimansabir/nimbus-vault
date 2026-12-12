// AZURE-PROVIDED infrastructure data for the dashboard (read-only):
//   * VM power state      – Azure Resource Manager instance view
//   * Load balancer       – Azure Monitor metrics:
//       DipAvailability  = health probe status per backend (0–100 %)
//       VipAvailability  = data path availability of the frontend
//       ByteCount / SYNCount = traffic
// Needs a managed identity with the "Reader" role on the VMs and the load
// balancer ("Monitoring Reader" is enough for the metrics). Azure Monitor
// metrics arrive with a delay of about 1–3 minutes; the dashboard shows the
// timestamp of the last data point so stale data is never presented as live.
// Private backend IP addresses are never sent to the browser: they are
// replaced by the names from LB_BACKEND_NAMES (or "backend-1", "backend-2").
"use strict";

const ARM = "https://management.azure.com";

function createAzureInfra(config, { logger, credential } = {}) {
  const { loadBalancerId, vmResourceIds, backendNames } = config.infra;
  const configured = Boolean(loadBalancerId || vmResourceIds.length);
  let cred = credential;
  let cache = null;

  async function token() {
    cred ||= new (require("@azure/identity").DefaultAzureCredential)();
    return (await cred.getToken(`${ARM}/.default`)).token;
  }
  async function arm(path) {
    const r = await fetch(`${ARM}${path}`, { headers: { authorization: `Bearer ${await token()}` }, signal: AbortSignal.timeout(10000) });
    if (!r.ok) {
      const e = new Error(`ARM ${r.status}`);
      e.status = r.status;
      throw e;
    }
    return r.json();
  }

  const explain = (err) =>
    err.status === 403 ? "The app's managed identity lacks the Reader / Monitoring Reader role." : err.status === 404 ? "Resource not found – check the resource ID." : "Azure Resource Manager could not be reached.";

  async function vmStates() {
    return Promise.all(
      vmResourceIds.map(async (id) => {
        const name = id.split("/").pop();
        try {
          const view = await arm(`${id}/instanceView?api-version=2024-07-01`);
          const power = (view.statuses || []).find((s) => s.code?.startsWith("PowerState/"));
          const prov = (view.statuses || []).find((s) => s.code?.startsWith("ProvisioningState/"));
          return { name, powerState: power?.displayStatus || "unknown", provisioning: prov?.displayStatus || null, zone: (view.zones || [])[0] || null };
        } catch (err) {
          return { name, powerState: "unknown", error: explain(err) };
        }
      })
    );
  }

  const maskIp = (() => {
    const seen = new Map();
    return (ip) => backendNames[ip] || seen.get(ip) || (seen.set(ip, `backend-${seen.size + 1}`), seen.get(ip));
  })();

  async function lbMetrics() {
    if (!loadBalancerId) return null;
    const end = new Date();
    const start = new Date(end.getTime() - 30 * 60_000);
    const q = new URLSearchParams({
      "api-version": "2023-10-01",
      metricnames: "DipAvailability,VipAvailability,ByteCount,SYNCount",
      timespan: `${start.toISOString()}/${end.toISOString()}`,
      interval: "PT1M",
      aggregation: "Average,Total",
      $filter: "BackendIPAddress eq '*'",
    });
    try {
      const data = await arm(`${loadBalancerId}/providers/Microsoft.Insights/metrics?${q}`);
      return summarizeLbMetrics(data, maskIp);
    } catch (err) {
      return { error: explain(err) };
    }
  }

  async function snapshot({ fresh = false } = {}) {
    if (!configured) return { configured: false, note: "Set LB_RESOURCE_ID and VM_RESOURCE_IDS (and give the VM identity Reader access) to show Azure's own view." };
    if (!fresh && cache && Date.now() - cache.at < 30_000) return cache.value;
    const [vms, lb] = await Promise.all([vmStates(), lbMetrics()]);
    const value = { configured: true, source: "Azure Resource Manager + Azure Monitor", fetchedAt: new Date().toISOString(), vms, loadBalancer: lb };
    cache = { at: Date.now(), value };
    return value;
  }

  return { configured, snapshot };
}

// Pure: Azure Monitor metrics response → per-backend probe health (unit-tested).
function summarizeLbMetrics(data, maskIp = (ip) => ip) {
  const out = { backends: [], frontendAvailability: null, bytesLast30Min: null, newConnectionsLast30Min: null, lastDataPoint: null };
  for (const metric of data.value || []) {
    const name = metric.name?.value;
    for (const ts of metric.timeseries || []) {
      const points = (ts.data || []).filter((p) => p.average !== undefined || p.total !== undefined);
      const last = points[points.length - 1];
      if (last && (!out.lastDataPoint || last.timeStamp > out.lastDataPoint)) out.lastDataPoint = last.timeStamp;
      if (name === "DipAvailability") {
        const ip = (ts.metadatavalues || []).find((m) => m.name?.value?.toLowerCase() === "backendipaddress")?.value || "unknown";
        out.backends.push({
          backend: maskIp(ip),
          probeHealthPercent: last?.average ?? null,
          healthy: last?.average !== undefined ? last.average >= 50 : null,
          lastDataPoint: last?.timeStamp || null,
          history: points.slice(-30).map((p) => ({ t: p.timeStamp, v: p.average ?? null })),
        });
      } else if (name === "VipAvailability") {
        out.frontendAvailability = last?.average ?? null;
      } else if (name === "ByteCount") {
        out.bytesLast30Min = points.reduce((s, p) => s + (p.total || 0), 0);
      } else if (name === "SYNCount") {
        out.newConnectionsLast30Min = points.reduce((s, p) => s + (p.total || 0), 0);
      }
    }
  }
  return out;
}

module.exports = { createAzureInfra, summarizeLbMetrics };
