// Starts a throw-away, in-memory Azurite blob emulator on a free port.
"use strict";

const net = require("net");
const { spawn } = require("child_process");
const { AZURITE_KEY } = require("../../src/config");

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

async function waitForPort(port, ms = 60000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const ok = await new Promise((r) => {
      const s = net.connect(port, "127.0.0.1", () => { s.end(); r(true); });
      s.on("error", () => r(false));
    });
    if (ok) return;
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Azurite did not start on port ${port}`);
}

// Starts the Blob emulator and, unless tables: false, the Table and Queue
// emulators too (shared state, sessions, SOAR queue).
async function startAzurite({ versioning = true, tables = true } = {}) {
  const children = [];
  const launch = async (service, flag, extra = []) => {
    const port = await freePort();
    const args = [require.resolve(`azurite/dist/src/${service}/main.js`), flag, String(port), "--inMemoryPersistence", "--skipApiVersionCheck", "--loose", "--silent", "--disableTelemetry", ...extra];
    children.push(spawn(process.execPath, args, { stdio: "ignore" }));
    await waitForPort(port);
    return port;
  };
  const port = await launch("blob", "--blobPort", versioning ? ["--accountConfigAsJson", JSON.stringify({ isBlobVersioningEnabled: true })] : []);
  let endpoints = `BlobEndpoint=http://127.0.0.1:${port}/devstoreaccount1;`;
  let tablePort = null;
  let queuePort = null;
  if (tables) {
    tablePort = await launch("table", "--tablePort");
    queuePort = await launch("queue", "--queuePort");
    endpoints += `TableEndpoint=http://127.0.0.1:${tablePort}/devstoreaccount1;QueueEndpoint=http://127.0.0.1:${queuePort}/devstoreaccount1;`;
  }
  return {
    port,
    tablePort,
    queuePort,
    connectionString: `DefaultEndpointsProtocol=http;AccountName=devstoreaccount1;AccountKey=${AZURITE_KEY};${endpoints}`,
    stop: () => Promise.all(children.map((c) => new Promise((r) => { c.once("exit", r); c.kill(); }))),
  };
}

module.exports = { startAzurite, freePort };
