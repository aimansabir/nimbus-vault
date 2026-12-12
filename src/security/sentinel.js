// Read-only client for Microsoft Sentinel incidents (Azure Resource Manager API),
// used by the Security Operations page. Needs the app identity to hold
// "Microsoft Sentinel Reader" on the workspace (and "Microsoft Sentinel
// Responder" only if SENTINEL_WRITE_COMMENTS=true).
// Nothing here is simulated: without SENTINEL_WORKSPACE_ID the page says
// "Sentinel not connected" instead of showing sample incidents.
"use strict";

const ARM = "https://management.azure.com";
const API = "2024-03-01";

function createSentinel(config, { logger, credential, fetchImpl = fetch } = {}) {
  const ws = config.sentinel.workspaceResourceId;
  const configured = Boolean(ws);
  let cred = credential;
  let cache = null;
  const status = { lastSuccess: null, lastError: null };

  async function arm(path, { method = "GET", body } = {}) {
    cred ||= new (require("@azure/identity").DefaultAzureCredential)();
    const { token } = await cred.getToken(`${ARM}/.default`);
    const r = await fetchImpl(`${ARM}${path}`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(15000) });
    if (!r.ok) throw Object.assign(new Error(`Sentinel API ${r.status}`), { status: r.status });
    return r.status === 204 ? null : r.json();
  }

  const explain = (err) => (err.status === 403 ? "The app identity needs 'Microsoft Sentinel Reader' on the workspace." : err.status === 404 ? "Sentinel is not enabled on this workspace." : "Sentinel API could not be reached.");

  async function listIncidents({ fresh = false } = {}) {
    if (!configured) return { configured: false, incidents: [] };
    if (!fresh && cache && Date.now() - cache.at < 30_000) return cache.value;
    try {
      const data = await arm(`${ws}/providers/Microsoft.SecurityInsights/incidents?api-version=${API}&$orderby=properties/createdTimeUtc desc&$top=50`);
      const incidents = (data.value || []).map(mapIncident);
      status.lastSuccess = new Date().toISOString();
      status.lastError = null;
      const value = { configured: true, source: "Microsoft Sentinel", fetchedAt: status.lastSuccess, incidents };
      cache = { at: Date.now(), value };
      return value;
    } catch (err) {
      status.lastError = explain(err);
      logger?.warn("sentinel list failed", { status: err.status });
      return { configured: true, error: status.lastError, incidents: cache?.value.incidents || [], stale: Boolean(cache) };
    }
  }

  async function getIncident(name) {
    if (!configured) throw Object.assign(new Error("not configured"), { status: 404 });
    if (!/^[0-9a-f-]{36}$/i.test(name)) throw Object.assign(new Error("bad id"), { status: 400 });
    const base = `${ws}/providers/Microsoft.SecurityInsights/incidents/${name}`;
    const [inc, alerts, comments] = await Promise.all([
      arm(`${base}?api-version=${API}`),
      arm(`${base}/alerts?api-version=${API}`, { method: "POST" }).catch(() => ({ value: [] })),
      arm(`${base}/comments?api-version=${API}`).catch(() => ({ value: [] })),
    ]);
    return {
      ...mapIncident(inc),
      alerts: (alerts.value || []).map((a) => ({ name: a.properties?.alertDisplayName, severity: a.properties?.severity, time: a.properties?.timeGenerated, status: a.properties?.status })),
      comments: (comments.value || []).map((c) => ({ message: c.properties?.message, author: c.properties?.author?.name || c.properties?.author?.objectId || null, time: c.properties?.createdTimeUtc })),
    };
  }

  async function addComment(incident, message) {
    if (!configured || !config.sentinel.writeComments) return null;
    const name = String(incident).split("/").pop();
    if (!/^[0-9a-f-]{36}$/i.test(name)) return null;
    const id = require("crypto").randomUUID();
    return arm(`${ws}/providers/Microsoft.SecurityInsights/incidents/${name}/comments/${id}?api-version=${API}`, { method: "PUT", body: { properties: { message: String(message).slice(0, 3000) } } });
  }

  return { configured, canComment: configured && config.sentinel.writeComments, listIncidents, getIncident, addComment, status: () => ({ configured, ...status }) };
}

function mapIncident(i) {
  const p = i.properties || {};
  return {
    id: i.name,
    number: p.incidentNumber ?? null,
    title: p.title,
    severity: p.severity,
    status: p.status,
    classification: p.classification || null,
    created: p.createdTimeUtc,
    lastModified: p.lastModifiedTimeUtc,
    firstActivity: p.firstActivityTimeUtc || null,
    lastActivity: p.lastActivityTimeUtc || null,
    rules: (p.relatedAnalyticRuleIds || []).map((r) => r.split("/").pop()),
    alertCount: p.additionalData?.alertsCount ?? null,
    owner: p.owner?.assignedTo || null,
    url: p.incidentUrl || null,
  };
}

module.exports = { createSentinel, mapIncident };
