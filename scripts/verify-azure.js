// READ-ONLY check of your real Azure storage configuration.
// It never uploads, changes or deletes anything.
// Usage: npm run verify:azure    (reads .env)
"use strict";

require("dotenv").config({ quiet: true });
const { loadConfig, ConfigError } = require("../src/config");
const { createStorage } = require("../src/storage");

const ok = (m) => console.log(`  ✅ ${m}`);
const warn = (m) => console.log(`  ⚠️  ${m}`);
const bad = (m) => console.log(`  ❌ ${m}`);

(async () => {
  let config;
  try {
    ({ config } = loadConfig(process.env));
  } catch (err) {
    if (err instanceof ConfigError) { console.error(err.message); process.exit(1); }
    throw err;
  }
  const s = createStorage(config);
  console.log(`\nNimbus Vault — Azure check for ${s.containerUrl}\n`);

  const conn = await s.checkConnection();
  if (!conn.ok) { bad(`Connection failed: ${conn.error}`); process.exit(1); }
  ok(`Connected (${s.authMethod === "shared-key" ? "account key" : "Microsoft Entra ID"})`);
  ok(`Container "${s.containerName}" exists`);

  const info = await s.getServiceInfo();
  console.log(`  ℹ️  Account kind: ${info.accountKind || "?"} · SKU: ${info.skuName || "?"}`);
  if (s.isEmulator) warn("This is the Azurite emulator, not Azure.");
  if (!s.containerUrl.startsWith("https://")) warn("Endpoint is not HTTPS.");

  const p = await s.getPrivacyStatus({ fresh: true });
  if (p.isPublic) bad("Container allows ANONYMOUS access — set its access level to Private.");
  else if (p.verified) ok(`Anonymous access blocked (container list → HTTP ${p.anonymousList.status} ${p.anonymousList.errorCode || ""}${p.anonymousRead ? `, blob read → HTTP ${p.anonymousRead.status}` : ""})`);
  else warn(`Privacy not verified: ${p.error || "unknown"}`);
  if (p.accountBlocksPublicAccess) ok("Account-level 'Allow Blob anonymous access' is Disabled");
  else warn("Could not prove the account-level anonymous-access setting is Disabled (check Portal → Configuration).");

  if (info.softDelete == null) warn("Soft delete: unknown (no permission to read service properties)");
  else if (info.softDelete.enabled) ok(`Blob soft delete enabled (${info.softDelete.days} days)`);
  else warn("Blob soft delete is DISABLED");

  const inv = await s.listInventory();
  if (inv.versioningObserved) ok("Blob versioning detected (blobs carry version IDs)");
  else warn("Blob versioning not detected (enable it, then upload a file; existing blobs only get IDs after a change)");

  console.log(`  ℹ️  ${inv.files.length} files, ${inv.trash.length} recoverable deleted items\n`);
})().catch((err) => { console.error("Check failed:", err.message); process.exit(1); });
