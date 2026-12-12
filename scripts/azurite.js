// Starts Azurite (the official local Azure Storage emulator) for development,
// with blob versioning switched on so the version-history features work
// offline. Data is kept in ./.azurite so files survive restarts.
// Use with:  AZURE_STORAGE_CONNECTION_STRING=UseDevelopmentStorage=true
"use strict";

const path = require("path");
const { spawn } = require("child_process");

// Blob (10000), Queue (10001) and Table (10002): the Table service holds the
// shared state (sessions, users, scan records) and the Queue service the SOAR queue.
const location = path.join(__dirname, "..", ".azurite");
const common = ["--location", location, "--skipApiVersionCheck", "--loose", "--disableTelemetry"];
const services = [
  ["blob", ["--blobPort", process.env.AZURITE_PORT || "10000", "--accountConfigAsJson", JSON.stringify({ isBlobVersioningEnabled: true })]],
  ["queue", ["--queuePort", "10001"]],
  ["table", ["--tablePort", "10002"]],
];
const children = services.map(([name, extra]) => {
  const c = spawn(process.execPath, [require.resolve(`azurite/dist/src/${name}/main.js`), ...extra, ...common], { stdio: "inherit" });
  c.on("exit", (code) => { console.error(`Azurite ${name} exited (${code}).`); for (const o of children) o.kill(); process.exit(code ?? 0); });
  return c;
});
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => children.forEach((c) => c.kill(sig)));
