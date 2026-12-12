#!/usr/bin/env node
// Issues a TRUSTED certificate from Let's Encrypt for the load balancer's DNS
// name and imports it into Key Vault as "nv-tls" - the certificate both VMs
// already load at boot (nimbus-tls.service) and on every rolling update.
//
//   node scripts/issue-certificate.js --host nimbus-xxxx.eastasia.cloudapp.azure.com \
//        --account <storage account> --vault <key vault> --agree-tos [--staging]
//
// How the HTTP-01 challenge works with TWO VMs: Let's Encrypt fetches
// http://<host>/.well-known/acme-challenge/<token> and the load balancer may
// send that request to either VM. The answer is therefore written to the
// SHARED Table storage (nvconfig, partition "acme"), and the app on every VM
// answers from there (src/app.js). nginx redirects port 80 to 443; Let's
// Encrypt follows that redirect.
//
// Uses your own `az login` (DefaultAzureCredential). The private key is never
// printed or saved in the repository; the temporary PEM for the import is
// deleted right after. --staging tests the whole flow without importing.
// Let's Encrypt certificates last 90 days: run this again to renew.
"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { spawnSync } = require("child_process");
const acme = require("acme-client");
const { TableClient } = require("@azure/data-tables");
const { DefaultAzureCredential } = require("@azure/identity");

const argv = process.argv.slice(2);
const opt = (k, d) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : d; };
const HOST = opt("host");
const ACCOUNT = opt("account");
const VAULT = opt("vault");
const STAGING = argv.includes("--staging");
const PRECHECK_ONLY = argv.includes("--precheck-only"); // test both VMs answer; contacts nobody else
if (!HOST || !ACCOUNT || !VAULT) {
  console.error("Usage: node scripts/issue-certificate.js --host <dns name> --account <storage account> --vault <key vault> --agree-tos [--staging]");
  process.exit(2);
}
// Requesting a certificate creates a Let's Encrypt account, which means
// accepting their Subscriber Agreement. That is the operator's decision, so
// the script never does it silently.
if (!PRECHECK_ONLY && !argv.includes("--agree-tos")) {
  console.error("Add --agree-tos to accept the Let's Encrypt Subscriber Agreement: https://letsencrypt.org/repository/");
  process.exit(2);
}

const table = new TableClient(`https://${ACCOUNT}.table.core.windows.net`, "nvconfig", new DefaultAzureCredential());
const putToken = (token, keyAuthorization) => table.upsertEntity({ partitionKey: "acme", rowKey: token, keyAuthorization, expiresAt: new Date(Date.now() + 15 * 60_000).toISOString() }, "Replace");
const removeToken = (token) => table.deleteEntity("acme", token).catch(() => {});

// Self-check: prove BOTH VMs can answer before asking Let's Encrypt. Each
// request uses a new TCP connection (agent: false) so the load balancer can
// pick either VM; the X-Nimbus-Instance header says which one answered.
// The current certificate may be self-signed, so this one check skips
// verification - it only compares a random value we wrote ourselves.
function getOnce(url) {
  return new Promise((resolve, reject) => {
    const req = require("https").get(url, { agent: false, rejectUnauthorized: false, timeout: 10_000 }, (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode, body, instance: res.headers["x-nimbus-instance"] }));
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", reject);
  });
}

async function precheck() {
  const token = `nvprecheck${crypto.randomBytes(12).toString("hex")}`;
  const answer = crypto.randomBytes(16).toString("hex");
  await putToken(token, answer);
  const seen = new Set();
  try {
    // Let's Encrypt starts on port 80; nginx must redirect it to HTTPS.
    const r80 = await fetch(`http://${HOST}/.well-known/acme-challenge/${token}`, { redirect: "manual" });
    if (![301, 302, 307, 308].includes(r80.status) && r80.status !== 200) throw new Error(`port 80 returned HTTP ${r80.status}`);
    for (let i = 0; i < 30 && seen.size < 2; i++) {
      const r = await getOnce(`https://${HOST}/.well-known/acme-challenge/${token}`);
      if (r.status !== 200 || r.body !== answer) throw new Error(`challenge self-check failed on ${r.instance || "?"}: HTTP ${r.status}`);
      if (r.instance) seen.add(r.instance);
    }
  } finally {
    await removeToken(token);
  }
  if (seen.size < 2) throw new Error(`only ${[...seen].join(", ")} answered in 30 tries - check the other VM before issuing`);
  console.log(`  challenge self-check OK: port 80 redirects to HTTPS and both VMs answer (${[...seen].sort().join(", ")})`);
}

(async () => {
  console.log(`\nLet's Encrypt ${STAGING ? "STAGING (test, untrusted)" : "PRODUCTION"} certificate for ${HOST}\n`);
  await precheck();
  if (PRECHECK_ONLY) return;

  const client = new acme.Client({
    directoryUrl: STAGING ? acme.directory.letsencrypt.staging : acme.directory.letsencrypt.production,
    accountKey: await acme.crypto.createPrivateKey(),
  });
  const [key, csr] = await acme.crypto.createCsr({ commonName: HOST, altNames: [HOST] });
  const cert = await client.auto({
    csr,
    termsOfServiceAgreed: true,
    challengePriority: ["http-01"],
    challengeCreateFn: async (_authz, challenge, keyAuthorization) => { await putToken(challenge.token, keyAuthorization); },
    challengeRemoveFn: async (_authz, challenge) => { await removeToken(challenge.token); },
  });

  const info = acme.crypto.readCertificateInfo(cert);
  console.log(`  issued: CN=${info.domains.commonName}, issuer=${info.issuer.commonName}, valid until ${info.notAfter.toISOString().slice(0, 10)}`);
  if (STAGING) { console.log("\nStaging test passed. Run again without --staging for the trusted certificate.\n"); return; }

  // Key Vault PEM import expects an unencrypted PKCS#8 key followed by the chain.
  const pkcs8 = crypto.createPrivateKey(key).export({ type: "pkcs8", format: "pem" });
  const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "nvcert-")), "nv-tls.pem");
  fs.writeFileSync(tmp, `${pkcs8.trim()}\n${cert.trim()}\n`, { mode: 0o600 });
  // The VMs read nv-tls as PEM text (nimbus-vault-update.sh), so keep that format.
  const policy = path.join(path.dirname(tmp), "policy.json");
  fs.writeFileSync(policy, JSON.stringify({
    issuerParameters: { name: "Unknown" },
    keyProperties: { exportable: true, keyType: "RSA", keySize: 2048, reuseKey: false },
    secretProperties: { contentType: "application/x-pem-file" },
  }));
  try {
    const r = spawnSync("az", ["keyvault", "certificate", "import", "--vault-name", VAULT, "--name", "nv-tls", "--file", `"${tmp}"`, "--policy", `"@${policy}"`, "--only-show-errors", "--query", "x509ThumbprintHex", "-o", "tsv"], { shell: true, encoding: "utf8" });
    if (r.status !== 0) throw new Error(`Key Vault import failed: ${(r.stderr || "").trim().slice(0, 300)}`);
    console.log(`  imported into Key Vault ${VAULT} as nv-tls (thumbprint ${r.stdout.trim()})`);
  } finally {
    fs.rmSync(path.dirname(tmp), { recursive: true, force: true });
  }
  console.log("\nNext: .\\infra\\scripts\\rolling-update.ps1 -ResourceGroup <rg>  (both VMs reload nv-tls, one at a time)\n");
})().catch((err) => { console.error(`\n❌ ${err.message}\n`); process.exit(1); });
