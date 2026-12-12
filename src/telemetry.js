// Minimal Application Insights client.
// Sends custom events to the documented ingestion endpoint (<IngestionEndpoint>/v2/track)
// using plain fetch, instead of the full SDK (~80 MB of OpenTelemetry packages).
// Request/dependency telemetry can additionally be switched on without code via
// App Service → Application Insights (auto-instrumentation).
"use strict";

function parseAppInsightsConnectionString(cs) {
  const parts = {};
  for (const piece of String(cs).split(";")) {
    const i = piece.indexOf("=");
    if (i > 0) parts[piece.slice(0, i).trim().toLowerCase()] = piece.slice(i + 1).trim();
  }
  const iKey = parts.instrumentationkey;
  if (!iKey) return null;
  const endpoint = (parts.ingestionendpoint || "https://dc.services.visualstudio.com").replace(/\/+$/, "");
  return { iKey, trackUrl: `${endpoint}/v2/track` };
}

function buildEventEnvelope(iKey, name, properties, time = new Date()) {
  return {
    name: "Microsoft.ApplicationInsights.Event",
    time: time.toISOString(),
    iKey,
    tags: { "ai.cloud.role": "nimbus-vault", "ai.cloud.roleInstance": process.env.WEBSITE_INSTANCE_ID || "local" },
    data: { baseType: "EventData", baseData: { ver: 2, name, properties } },
  };
}

function createTelemetry(connectionString, { logger, fetchImpl = fetch, flushMs = 5000 } = {}) {
  const parsed = connectionString ? parseAppInsightsConnectionString(connectionString) : null;
  if (!parsed) return { enabled: false, trackEvent() {}, flush: async () => {}, stop() {} };

  let queue = [];
  let warned = false;

  async function flush() {
    if (!queue.length) return;
    const batch = queue;
    queue = [];
    try {
      const res = await fetchImpl(parsed.trackUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(batch),
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok && !warned) {
        warned = true;
        logger?.warn("Application Insights rejected telemetry", { status: res.status });
      }
    } catch (err) {
      if (!warned) {
        warned = true;
        logger?.warn("Application Insights unreachable", { error: err });
      }
    }
  }

  const timer = setInterval(flush, flushMs);
  timer.unref();

  return {
    enabled: true,
    trackEvent(name, properties = {}) {
      queue.push(buildEventEnvelope(parsed.iKey, name, properties));
      if (queue.length >= 25) flush();
    },
    flush,
    stop() { clearInterval(timer); return flush(); },
  };
}

module.exports = { createTelemetry, parseAppInsightsConnectionString, buildEventEnvelope };
