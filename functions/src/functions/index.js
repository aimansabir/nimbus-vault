// Azure Functions (Node.js v4 programming model) entry point.
// "app-src" is a copy of the web app's src/ folder made by
// scripts/build-functions.js, so both share one tested implementation.
"use strict";
const { app } = require("@azure/functions");
const { loadConfig } = require("../../app-src/config");
const { buildServices, initServices } = require("../../app-src/services");
const { createHandlers } = require("../../lib/handlers");

// The services are built once per instance and reused, so the logger must not
// capture the first invocation's context (its log calls are dropped once that
// invocation ends). console.* always reaches Application Insights.
const logger = {
  info: (msg, extra) => console.info(msg, extra || ""),
  warn: (msg, extra) => console.warn(msg, extra || ""),
  error: (msg, extra) => console.error(msg, extra || ""),
};

let ready = null;
function getServices() {
  if (!ready) {
    ready = (async () => {
      const { config } = loadConfig(process.env);
      const services = buildServices(config, { logger });
      await initServices(services);
      return { services, h: createHandlers({ services, logger }) };
    })().catch((err) => { ready = null; throw err; });
  }
  return ready;
}

// Security events (e.g. malware.detected) are queued and sent in batches. An
// instance may be frozen as soon as the invocation returns, so send them BEFORE
// returning - otherwise Sentinel never sees them (found live, 2026-12-11).
async function run(name, event, context) {
  const { services, h } = await getServices();
  try {
    return await h[name](event, context);
  } finally {
    await Promise.all([
      services.ingestion?.flush?.(),
      services.activity?.flush?.(), // the audit trail's blob append is queued too
    ]).catch((err) => logger.warn("flush failed", { error: String(err && err.message) }));
  }
}

app.eventGrid("onScanResult", { handler: (event, context) => run("onScanResult", event, context) });
app.eventGrid("onBlobCreated", { handler: (event, context) => run("onBlobCreated", event, context) });
