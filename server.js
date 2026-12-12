// Nimbus Vault — entry point: load configuration (and Key Vault secrets),
// build the services, start the web server, shut down gracefully.
// The application itself is built in src/app.js; the services in src/services.js.
"use strict";

require("dotenv").config({ quiet: true });

const { loadConfig, ConfigError } = require("./src/config");
const { createLogger } = require("./src/logger");
const { loadKeyVaultSecrets } = require("./src/keyVault");
const { buildServices, initServices } = require("./src/services");
const { createApp } = require("./src/app");

async function start(env = process.env) {
  const logger = createLogger({ level: env.LOG_LEVEL || "info" });

  let config, warnings;
  try {
    await loadKeyVaultSecrets(env, { logger });
    ({ config, warnings } = loadConfig(env));
  } catch (err) {
    if (err instanceof ConfigError || /Key Vault/.test(err.message)) {
      console.error(`\n❌ Nimbus Vault cannot start.\n${err.message}\n\nSee .env.example and AZURE_SETUP.md.\n`);
      process.exitCode = 1;
      return null;
    }
    throw err;
  }
  warnings.forEach((w) => logger.warn(w));
  if (config.role !== "web" || config.auth.mode === "none") {
    console.error("\n❌ This configuration is for the background worker (NIMBUS_ROLE=worker). The web server needs AUTH_MODE=local or entra.\n");
    process.exitCode = 1;
    return null;
  }

  const services = buildServices(config, { logger });
  try {
    await initServices(services);
  } catch (err) {
    // Shared state is required for sign-in. Keep running so /health/ready
    // reports not-ready (the load balancer then skips this instance).
    logger.error("startup: shared state not ready", { code: err.code, error: err });
  }

  const conn = await services.storage.checkConnection();
  if (conn.ok) {
    logger.info("connected to Azure Blob Storage", { account: services.storage.accountName, container: services.storage.containerName, auth: services.storage.authMethod, emulator: services.storage.isEmulator });
  } else {
    logger.error("Azure Blob Storage check failed – the app will start but cannot serve files", { code: conn.code, reason: conn.error });
  }

  const app = createApp(services);
  const server = app.listen(config.port, () => {
    logger.info(`Nimbus Vault running on http://localhost:${server.address().port}`, { instance: config.instance.name, profile: config.profile, authMode: config.auth.mode, state: config.state.kind });
  });
  // Keep-alive slightly above the load balancer / nginx idle timeouts.
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;

  await services.instances.start().catch((err) => logger.warn("instance registry not started", { code: err.code }));
  services.soar.start();

  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    logger.info("shutting down: draining connections");
    services.drain(); // /health/ready → 503 so the load balancer stops sending new flows
    services.soar.stop();
    await services.instances.stop();
    await new Promise((r) => setTimeout(r, Number(env.SHUTDOWN_DRAIN_MS || 0)));
    server.close();
    await Promise.allSettled([services.activity.flush(), services.telemetry.stop(), services.ingestion.stop()]);
  };
  process.once("SIGTERM", () => shutdown().then(() => process.exit(0)));
  process.once("SIGINT", () => shutdown().then(() => process.exit(0)));
  return { app, server, config, shutdown, ...services };
}

if (require.main === module) {
  start();
}

module.exports = { start };
