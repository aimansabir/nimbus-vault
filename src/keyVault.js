// Loads secrets from Azure Key Vault at startup (KEY_VAULT_URL), using the VM's
// managed identity (role "Key Vault Secrets User"). Only secrets that are still
// genuinely needed live here – there is NO storage account key: storage access
// uses the managed identity directly.
//
// A value already present in the environment wins (useful locally).
"use strict";

const SECRET_MAP = {
  SESSION_SECRET: "nv-session-secret",
  ENTRA_CLIENT_SECRET: "nv-entra-client-secret",
  LOCAL_AUTH_PASSWORD_HASH: "nv-admin-password-hash",
  APPLICATIONINSIGHTS_CONNECTION_STRING: "nv-appinsights-connection-string",
};

async function loadKeyVaultSecrets(env, { logger, client } = {}) {
  const url = (env.KEY_VAULT_URL || "").trim();
  if (!url) return { used: false, loaded: [] };
  if (!/^https:\/\/[a-z0-9-]{3,24}\.vault\.azure\.net\/?$/i.test(url)) throw new Error("KEY_VAULT_URL must look like https://<name>.vault.azure.net");
  if (!client) {
    const { SecretClient } = require("@azure/keyvault-secrets");
    const { DefaultAzureCredential } = require("@azure/identity");
    client = new SecretClient(url, new DefaultAzureCredential());
  }
  const loaded = [];
  for (const [envName, secretName] of Object.entries(SECRET_MAP)) {
    if (env[envName]) continue;
    try {
      const s = await client.getSecret(secretName);
      if (s.value) {
        env[envName] = s.value;
        loaded.push(envName); // the NAME only – never log values
      }
    } catch (err) {
      if (err.statusCode === 404) continue;
      if (err.statusCode === 403) throw new Error(`Key Vault refused access to "${secretName}". Give the VM identity the "Key Vault Secrets User" role.`);
      throw new Error(`Could not read "${secretName}" from Key Vault (${err.code || err.message}).`);
    }
  }
  logger?.info("loaded secrets from Key Vault", { names: loaded });
  return { used: true, loaded };
}

module.exports = { loadKeyVaultSecrets, SECRET_MAP };
