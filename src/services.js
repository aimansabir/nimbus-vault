// Creates every service the app needs from the configuration. Used by
// server.js (real run) and by the test helpers (with test doubles), so tests
// exercise exactly the same wiring as production.
"use strict";

const { createStorage } = require("./storage");
const { createStateStore } = require("./state/store");
const { createUserDirectory } = require("./identity/users");
const { createAuth } = require("./auth");
const { createActivityLog } = require("./activity");
const { createTelemetry } = require("./telemetry");
const { createAzureMonitor } = require("./azureMonitor");
const { createLogIngestion } = require("./security/logIngestion");
const { createScanProcessor } = require("./security/scanProcessor");
const { createSoar, createSoarQueueClient } = require("./security/soar");
const { createSentinel } = require("./security/sentinel");
const { createProcessor } = require("./processing/processor");
const { createInstanceRegistry } = require("./infra/instances");
const { createAzureInfra } = require("./infra/azureInfra");
const { createRecovery } = require("./recovery");
const { createShareLinks } = require("./files/shareLinks");

function buildServices(config, overrides = {}) {
  const logger = overrides.logger;
  const credential = overrides.credential;
  const storage = overrides.storage || createStorage(config, { logger, credential });
  const containers = overrides.containers || {
    incoming: storage.withContainer ? storage.withContainer(config.scan.incomingContainer) : null,
    quarantine: storage.withContainer ? storage.withContainer(config.scan.quarantineContainer) : null,
  };
  const store = overrides.store || createStateStore(config, { credential, logger });
  const users = createUserDirectory({ store, logger });
  const telemetry = overrides.telemetry || createTelemetry(config.appInsightsConnectionString, { logger });
  const monitor = overrides.monitor || createAzureMonitor(config.monitorResourceId, { logger });
  const ingestion = overrides.ingestion || createLogIngestion(config, { logger, credential });
  const activity = createActivityLog({ storage: overrides.activityStorage === undefined ? storage : overrides.activityStorage, config, logger, telemetry, ingestion });

  const processor = config.processingMode === "off" ? null : createProcessor({ storage, store, activity, logger, scanRequired: config.scan.mode !== "off" });
  const scan = config.scan.mode === "off"
    ? null
    : createScanProcessor({ uploads: storage, incoming: containers.incoming, quarantine: containers.quarantine, store, activity, logger, config, onReleased: (path) => { if (config.processingMode === "inline" && processor) processor.processFile(path).catch(() => {}); } });
  const sentinel = overrides.sentinel || createSentinel(config, { logger, credential });
  const soar = createSoar({ config, store, users, activity, logger, sentinel, queueClient: overrides.soarQueue === undefined ? createSoarQueueClient(config, { credential }) : overrides.soarQueue });
  const recovery = createRecovery({ config, store, primary: storage, logger, credential, secondaryStorage: overrides.secondaryStorage });
  const azureInfra = overrides.azureInfra || createAzureInfra(config, { logger, credential });
  const shareLinks = createShareLinks(config.auth.sessionSecret);

  // Readiness = can this instance serve users? Required dependencies only.
  let readyCache = null;
  let draining = false;
  async function readiness() {
    if (draining) return { ready: false, checks: { draining: true } };
    if (readyCache && Date.now() - readyCache.at < 5000) return readyCache.value;
    const [conn, st] = await Promise.all([storage.checkConnection(), store.check()]);
    const value = { ready: conn.ok && st.ok, checks: { blobStorage: conn.ok, sharedState: st.ok } };
    readyCache = { at: Date.now(), value };
    return value;
  }

  const instances = createInstanceRegistry({ config, store, activity, logger, isReady: async () => (await readiness()).ready });
  const entraClient = config.auth.mode === "entra" ? overrides.entraClient || require("./identity/entra").createEntraClient(config.entra, { logger }) : null;
  const auth = createAuth(config, { store, users, activity, logger, entraClient });

  return {
    config, logger, storage, containers, store, users, auth, activity, telemetry, monitor, ingestion, processor, scan, sentinel, soar, recovery, azureInfra, shareLinks, instances, readiness,
    drain: () => { draining = true; readyCache = null; },
    state: { versioningObserved: false, softDelete: undefined },
  };
}

// Startup tasks that touch Azure (run once by server.js / tests).
async function initServices(s) {
  const { config, logger } = s;
  await s.store.init();
  if (config.auth.mode === "local") {
    const { hashPassword } = require("./identity/passwords");
    await s.users.ensureLocalAdmin({ username: config.auth.username, passwordHash: config.auth.passwordHash || hashPassword(config.auth.password) });
  }
  if (config.storage.createContainerIfMissing) {
    for (const c of [s.storage, ...(config.scan.mode !== "off" ? [s.containers.incoming, s.containers.quarantine] : [])]) {
      try { await c.ensureContainer(); } catch (err) { logger?.warn("could not create container", { container: c.containerName, code: err.code }); }
    }
  }
  await s.activity.init();
}

module.exports = { buildServices, initServices };
