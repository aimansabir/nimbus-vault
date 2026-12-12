// Reads and validates every environment variable the app uses.
// All problems are collected and reported together so a misconfigured
// deployment fails fast with one clear message instead of failing later.
"use strict";

const crypto = require("crypto");
const { DEFAULT_EXTENSIONS, FILE_TYPES } = require("./fileTypes");

// Well-known, publicly documented Azurite development key (not a secret).
const AZURITE_KEY =
  "Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq/K1SZFPTOtr/KBHBeksoGMGw==";

class ConfigError extends Error {
  constructor(problems) {
    super(`Invalid configuration:\n  - ${problems.join("\n  - ")}`);
    this.name = "ConfigError";
    this.problems = problems;
  }
}

function parseConnectionString(cs) {
  const parts = {};
  for (const piece of cs.split(";")) {
    const i = piece.indexOf("=");
    if (i > 0) parts[piece.slice(0, i).trim()] = piece.slice(i + 1).trim();
  }
  return parts;
}

function intInRange(env, key, def, min, max, problems) {
  const raw = env[key];
  if (raw === undefined || raw === "") return def;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    problems.push(`${key} must be a whole number between ${min} and ${max} (got "${raw}").`);
    return def;
  }
  return n;
}

function bool(env, key, def) {
  const raw = (env[key] || "").trim().toLowerCase();
  if (!raw) return def;
  return ["1", "true", "yes", "on"].includes(raw);
}

const list = (raw) => String(raw || "").split(",").map((s) => s.trim()).filter(Boolean);

function loadConfig(env = process.env) {
  const problems = [];
  const warnings = [];
  const nodeEnv = env.NODE_ENV || "development";
  const isProduction = nodeEnv === "production";

  // ---------- Storage ----------
  let connectionString = (env.AZURE_STORAGE_CONNECTION_STRING || "").trim();
  const accountUrl = (env.AZURE_STORAGE_ACCOUNT_URL || "").trim().replace(/\/+$/, "");
  let authMethod = null;
  let isEmulator = false;

  if (connectionString && accountUrl) {
    problems.push("Set only ONE of AZURE_STORAGE_CONNECTION_STRING or AZURE_STORAGE_ACCOUNT_URL, not both.");
  } else if (connectionString) {
    authMethod = "shared-key";
    if (/UseDevelopmentStorage=true/i.test(connectionString)) {
      connectionString = `DefaultEndpointsProtocol=http;AccountName=devstoreaccount1;AccountKey=${AZURITE_KEY};BlobEndpoint=http://127.0.0.1:10000/devstoreaccount1;QueueEndpoint=http://127.0.0.1:10001/devstoreaccount1;TableEndpoint=http://127.0.0.1:10002/devstoreaccount1;`;
    }
    const p = parseConnectionString(connectionString);
    if (/PASTE_KEY_HERE|<[^>]*>|your[-_ ]?key/i.test(connectionString)) {
      problems.push("AZURE_STORAGE_CONNECTION_STRING still contains a placeholder. Paste the real value from Azure Portal → Storage account → Security + networking → Access keys.");
    } else if (p.SharedAccessSignature) {
      problems.push("AZURE_STORAGE_CONNECTION_STRING contains a SharedAccessSignature. The app must sign its own short-lived SAS tokens, so use the account-key connection string (or AZURE_STORAGE_ACCOUNT_URL with a managed identity).");
    } else if (!p.AccountName || !p.AccountKey) {
      problems.push("AZURE_STORAGE_CONNECTION_STRING must contain AccountName=... and AccountKey=... .");
    } else if (!/^[A-Za-z0-9+/]+={0,2}$/.test(p.AccountKey) || p.AccountKey.length < 40) {
      problems.push("The AccountKey in AZURE_STORAGE_CONNECTION_STRING is not a valid base64 key. Copy the full connection string again.");
    }
    const endpoint = p.BlobEndpoint || "";
    isEmulator = p.AccountName === "devstoreaccount1" || /127\.0\.0\.1|localhost/i.test(endpoint);
    if (isProduction && /DefaultEndpointsProtocol=http(;|$)/i.test(connectionString) && !isEmulator) {
      problems.push("AZURE_STORAGE_CONNECTION_STRING uses http. Use DefaultEndpointsProtocol=https (secure transfer).");
    }
  } else if (accountUrl) {
    authMethod = "entra-id";
    if (!/^https:\/\/[a-z0-9]{3,24}\.blob\.core\.windows\.net$/i.test(accountUrl)) {
      problems.push("AZURE_STORAGE_ACCOUNT_URL must look like https://<account>.blob.core.windows.net");
    }
  } else {
    problems.push("No storage credentials. Set AZURE_STORAGE_CONNECTION_STRING (copy .env.example to .env), or AZURE_STORAGE_ACCOUNT_URL to use a managed identity.");
  }

  const containerName = (env.CONTAINER_NAME || "uploads").trim();
  if (!/^(?!-)(?!.*--)[a-z0-9-]{3,63}(?<!-)$/.test(containerName)) {
    problems.push(`CONTAINER_NAME "${containerName}" is not a valid Azure container name (3-63 lowercase letters, digits and single hyphens).`);
  }
  const activityContainer = (env.ACTIVITY_CONTAINER ?? "nimbus-activity").trim();
  if (activityContainer && !/^(?!-)(?!.*--)[a-z0-9-]{3,63}(?<!-)$/.test(activityContainer)) {
    problems.push(`ACTIVITY_CONTAINER "${activityContainer}" is not a valid Azure container name.`);
  }
  if (activityContainer && activityContainer === containerName) {
    problems.push("ACTIVITY_CONTAINER must be different from CONTAINER_NAME so logs never mix with user files.");
  }

  // ---------- Limits ----------
  const sasMinutes = intInRange(env, "SAS_EXPIRY_MINUTES", 15, 1, 60, problems);
  const maxUploadMb = intInRange(env, "MAX_UPLOAD_MB", 100, 1, 2048, problems);
  const maxFilesPerUpload = intInRange(env, "MAX_FILES_PER_UPLOAD", 10, 1, 50, problems);
  const port = intInRange(env, "PORT", 3000, 0, 65535, problems);

  let allowedExtensions = DEFAULT_EXTENSIONS;
  if ((env.ALLOWED_EXTENSIONS || "").trim()) {
    const list = env.ALLOWED_EXTENSIONS.split(",").map((s) => s.trim().toLowerCase().replace(/^\./, "")).filter(Boolean);
    const unknown = list.filter((e) => !FILE_TYPES[e]);
    if (unknown.length) problems.push(`ALLOWED_EXTENSIONS contains types the app cannot validate: ${unknown.join(", ")}`);
    allowedExtensions = new Set(list.filter((e) => FILE_TYPES[e]));
  }

  // ---------- Authentication ----------
  const authMode = (env.AUTH_MODE || "local").trim().toLowerCase();
  let sessionSecret = env.SESSION_SECRET || "";
  const auth = {
    mode: authMode,
    sessionHours: intInRange(env, "SESSION_HOURS", 8, 1, 72, problems),
    username: (env.LOCAL_AUTH_USERNAME || "admin").trim(),
    passwordHash: (env.LOCAL_AUTH_PASSWORD_HASH || "").trim(),
    password: env.LOCAL_AUTH_PASSWORD || "",
    allowedUsers: (env.AUTH_ALLOWED_USERS || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean),
    sessionSecret: "",
    generatedSecret: false,
  };

  // AUTH_MODE=none is only for the Azure Functions worker (NIMBUS_ROLE=worker),
  // which serves no web pages; server.js refuses to start a web server with it.
  const role = (env.NIMBUS_ROLE || "web").trim().toLowerCase();
  if (authMode === "none" && role !== "worker") {
    problems.push("AUTH_MODE=none is only allowed for the background worker (NIMBUS_ROLE=worker).");
  } else if (authMode !== "none" && !["local", "easyauth", "entra"].includes(authMode)) {
    problems.push('AUTH_MODE must be "local", "entra" (Microsoft Entra ID sign-in, for VMs) or "easyauth" (App Service only).');
  }
  if (sessionSecret && sessionSecret.length < 32) {
    problems.push("SESSION_SECRET must be at least 32 characters (generate one with: node -e \"console.log(require('crypto').randomBytes(32).toString('hex'))\").");
  }
  if (!sessionSecret) {
    if (isProduction) problems.push("SESSION_SECRET is required in production.");
    sessionSecret = crypto.randomBytes(32).toString("hex");
    auth.generatedSecret = true;
    warnings.push("SESSION_SECRET not set: using a random secret, so everyone is signed out when the server restarts.");
  }
  auth.sessionSecret = sessionSecret;

  if (authMode === "local") {
    if (auth.passwordHash && !/^scrypt\$\d+\$\d+\$\d+\$[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+$/.test(auth.passwordHash)) {
      problems.push("LOCAL_AUTH_PASSWORD_HASH has the wrong format. Generate it with: npm run hash-password");
    }
    if (!auth.passwordHash && !auth.password) {
      problems.push("AUTH_MODE=local needs LOCAL_AUTH_PASSWORD_HASH (run: npm run hash-password).");
    }
    if (auth.password && isProduction) {
      problems.push("LOCAL_AUTH_PASSWORD (plain text) is not allowed in production. Use LOCAL_AUTH_PASSWORD_HASH.");
    }
    if (auth.password && !isProduction && auth.password.length < 8) {
      problems.push("LOCAL_AUTH_PASSWORD must be at least 8 characters.");
    }
  }
  if (authMode === "easyauth" && String(env.WEBSITE_AUTH_ENABLED || "").toLowerCase() !== "true") {
    // App Service sets WEBSITE_AUTH_ENABLED=True only when its built-in authentication is on.
    // Without it, the identity headers could be forged by any client, so refuse to start.
    problems.push("AUTH_MODE=easyauth requires Azure App Service Authentication to be enabled (WEBSITE_AUTH_ENABLED=True). Enable it in App Service → Authentication, or use AUTH_MODE=local.");
  }

  // ---------- Misc ----------
  let trustProxy = env.TRUST_PROXY !== undefined && env.TRUST_PROXY !== "" ? env.TRUST_PROXY : isProduction ? "1" : "false";
  if (/^\d+$/.test(trustProxy)) trustProxy = Number(trustProxy);
  else if (trustProxy === "false") trustProxy = false;
  else if (trustProxy === "true") trustProxy = true;

  const appInsightsConnectionString = (env.APPLICATIONINSIGHTS_CONNECTION_STRING || "").trim();
  if (appInsightsConnectionString && !/InstrumentationKey=[0-9a-f-]{36}/i.test(appInsightsConnectionString)) {
    problems.push("APPLICATIONINSIGHTS_CONNECTION_STRING must contain InstrumentationKey=<guid>.");
  }
  const monitorResourceId = (env.AZURE_STORAGE_RESOURCE_ID || "").trim();
  if (monitorResourceId && !/^\/subscriptions\/[^/]+\/resourceGroups\/[^/]+\/providers\/Microsoft\.Storage\/storageAccounts\/[^/]+$/i.test(monitorResourceId)) {
    problems.push("AZURE_STORAGE_RESOURCE_ID must be the full resource ID: /subscriptions/<id>/resourceGroups/<rg>/providers/Microsoft.Storage/storageAccounts/<name>");
  }

  const apiPerFiveMinutes = intInRange(env, "RATE_LIMIT_PER_5_MIN", 600, 10, 100000, problems);

  // ---------- Microsoft Entra ID sign-in (AUTH_MODE=entra, used on the VMs) ----------
  const guid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const entra = {
    tenantId: (env.ENTRA_TENANT_ID || "").trim(),
    clientId: (env.ENTRA_CLIENT_ID || "").trim(),
    clientSecret: env.ENTRA_CLIENT_SECRET || "",
    redirectUri: (env.ENTRA_REDIRECT_URI || "").trim(),
    adminObjectIds: list(env.ENTRA_ADMIN_OBJECT_IDS).map((s) => s.toLowerCase()),
  };
  if (authMode === "entra") {
    if (!guid.test(entra.tenantId)) problems.push("ENTRA_TENANT_ID must be your directory (tenant) ID, a GUID.");
    if (!guid.test(entra.clientId)) problems.push("ENTRA_CLIENT_ID must be the app registration's Application (client) ID, a GUID.");
    if (!entra.clientSecret) problems.push("ENTRA_CLIENT_SECRET is required for AUTH_MODE=entra (store it in Key Vault as nv-entra-client-secret).");
    if (!/^https:\/\/[^/]+\/auth\/callback$/.test(entra.redirectUri) && !/^http:\/\/localhost(:\d+)?\/auth\/callback$/.test(entra.redirectUri)) {
      problems.push("ENTRA_REDIRECT_URI must be https://<your-host>/auth/callback (http://localhost:<port>/auth/callback for local testing).");
    }
    if (entra.adminObjectIds.some((id) => !guid.test(id))) problems.push("ENTRA_ADMIN_OBJECT_IDS must be a comma-separated list of user object IDs (GUIDs).");
  }

  // ---------- Shared state (sessions, users, roles, scan status, instances) ----------
  const stateKind = (env.STATE_STORE || "memory").trim().toLowerCase();
  if (!["memory", "table"].includes(stateKind)) problems.push('STATE_STORE must be "memory" (one instance) or "table" (Azure Table Storage, required for two or more instances).');
  if (stateKind === "memory" && isProduction) warnings.push("STATE_STORE=memory: sessions and roles live in this process only. Use STATE_STORE=table when running more than one instance.");

  // Endpoints of the same storage account for Table and Queue storage.
  let tableUrl = null;
  let queueUrl = null;
  if (authMethod === "shared-key" && connectionString) {
    const p = parseConnectionString(connectionString);
    const suffix = p.EndpointSuffix || "core.windows.net";
    const proto = p.DefaultEndpointsProtocol || "https";
    tableUrl = p.TableEndpoint || (p.AccountName ? `${proto}://${p.AccountName}.table.${suffix}` : null);
    queueUrl = p.QueueEndpoint || (p.AccountName ? `${proto}://${p.AccountName}.queue.${suffix}` : null);
  } else if (authMethod === "entra-id" && accountUrl) {
    tableUrl = accountUrl.replace(".blob.", ".table.");
    queueUrl = accountUrl.replace(".blob.", ".queue.");
  }

  // ---------- Optional cloud features (all off by default = Task 4 profile) ----------
  const oneOf = (key, allowed, def) => {
    const v = (env[key] || def).trim().toLowerCase();
    if (!allowed.includes(v)) problems.push(`${key} must be one of: ${allowed.join(", ")} (got "${v}").`);
    return v;
  };
  const containerOk = (key, def) => {
    const v = (env[key] || def).trim();
    if (!/^(?!-)(?!.*--)[a-z0-9-]{3,63}(?<!-)$/.test(v)) problems.push(`${key} "${v}" is not a valid container name.`);
    return v;
  };
  const scan = {
    mode: oneOf("SCAN_MODE", ["off", "defender"], "off"),
    incomingContainer: containerOk("INCOMING_CONTAINER", "incoming"),
    quarantineContainer: containerOk("QUARANTINE_CONTAINER", "quarantine"),
    eventGridTopicId: (env.SCAN_EVENT_TOPIC_ID || "").trim() || null,
  };
  if (scan.mode !== "off" && new Set([containerName, scan.incomingContainer, scan.quarantineContainer, activityContainer]).size < 4) {
    problems.push("CONTAINER_NAME, INCOMING_CONTAINER, QUARANTINE_CONTAINER and ACTIVITY_CONTAINER must all be different.");
  }
  if (scan.mode !== "off" && stateKind !== "table" && isProduction) problems.push("SCAN_MODE=defender needs STATE_STORE=table so the scan function and the web app share scan results.");

  const processingMode = oneOf("PROCESSING_MODE", ["off", "inline", "function"], "off");
  const downloadMode = oneOf("DOWNLOAD_MODE", ["sas", "proxy"], "sas");
  const soarQueue = (env.SOAR_QUEUE || "").trim();
  if (soarQueue && !/^[a-z0-9](?!.*--)[a-z0-9-]{1,61}[a-z0-9]$/.test(soarQueue)) problems.push("SOAR_QUEUE must be a valid queue name (lowercase letters, digits, hyphens).");

  const logsIngestion = {
    endpoint: (env.LOGS_INGESTION_ENDPOINT || "").trim().replace(/\/+$/, "") || null,
    ruleId: (env.LOGS_DCR_IMMUTABLE_ID || "").trim() || null,
    stream: (env.LOGS_STREAM_NAME || "Custom-NimbusVaultEvents_CL").trim(),
  };
  if (Boolean(logsIngestion.endpoint) !== Boolean(logsIngestion.ruleId)) problems.push("Set both LOGS_INGESTION_ENDPOINT and LOGS_DCR_IMMUTABLE_ID (or neither).");
  if (logsIngestion.endpoint && !/^https:\/\//.test(logsIngestion.endpoint)) problems.push("LOGS_INGESTION_ENDPOINT must be an https URL (Data collection endpoint → Logs ingestion).");

  const armId = (key, pattern, hint) => {
    const v = (env[key] || "").trim();
    if (v && !pattern.test(v)) problems.push(`${key} must be a full Azure resource ID: ${hint}`);
    return v || null;
  };
  const sentinel = {
    workspaceResourceId: armId("SENTINEL_WORKSPACE_ID", /^\/subscriptions\/[^/]+\/resourceGroups\/[^/]+\/providers\/Microsoft\.OperationalInsights\/workspaces\/[^/]+$/i, "/subscriptions/<id>/resourceGroups/<rg>/providers/Microsoft.OperationalInsights/workspaces/<name>"),
    writeComments: bool(env, "SENTINEL_WRITE_COMMENTS", false),
  };
  const infra = {
    loadBalancerId: armId("LB_RESOURCE_ID", /^\/subscriptions\/[^/]+\/resourceGroups\/[^/]+\/providers\/Microsoft\.Network\/loadBalancers\/[^/]+$/i, "/subscriptions/<id>/resourceGroups/<rg>/providers/Microsoft.Network/loadBalancers/<name>"),
    vmResourceIds: list(env.VM_RESOURCE_IDS),
    backendNames: Object.fromEntries(list(env.LB_BACKEND_NAMES).map((pair) => pair.split("=").map((x) => x.trim())).filter((p) => p.length === 2)),
  };
  if (infra.vmResourceIds.some((id) => !/^\/subscriptions\/[^/]+\/resourceGroups\/[^/]+\/providers\/Microsoft\.Compute\/virtualMachines\/[^/]+$/i.test(id))) {
    problems.push("VM_RESOURCE_IDS must be comma-separated virtual machine resource IDs.");
  }
  const recovery = {
    secondaryAccountUrl: (env.SECONDARY_ACCOUNT_URL || "").trim().replace(/\/+$/, "") || null,
    secondaryConnectionString: (env.SECONDARY_CONNECTION_STRING || "").trim() || null,
    secondaryContainer: (env.SECONDARY_CONTAINER || containerName).trim(),
  };
  if (recovery.secondaryAccountUrl && !/^https:\/\/[a-z0-9]{3,24}\.blob\.core\.windows\.net$/i.test(recovery.secondaryAccountUrl)) {
    problems.push("SECONDARY_ACCOUNT_URL must look like https://<account>.blob.core.windows.net");
  }
  const os = require("os");
  const instanceName = (env.INSTANCE_NAME || "").trim() || `node-${crypto.createHash("sha256").update(os.hostname()).digest("hex").slice(0, 6)}`;
  if (!/^[A-Za-z0-9-]{1,40}$/.test(instanceName)) problems.push("INSTANCE_NAME may only contain letters, digits and hyphens (max 40).");

  if (problems.length) throw new ConfigError(problems);

  return {
    config: {
      role,
      nodeEnv,
      isProduction,
      port,
      storage: {
        connectionString: connectionString || null,
        accountUrl: accountUrl || null,
        authMethod,
        isEmulator,
        containerName,
        activityContainer: activityContainer || null,
        createContainerIfMissing: bool(env, "CREATE_CONTAINER_IF_MISSING", false),
      },
      sasMinutes,
      maxUploadMb,
      maxUploadBytes: maxUploadMb * 1024 * 1024,
      maxFilesPerUpload,
      allowedExtensions,
      textPreviewBytes: 512 * 1024,
      auth,
      trustProxy,
      appInsightsConnectionString: appInsightsConnectionString || null,
      monitorResourceId: monitorResourceId || null,
      rateLimit: { apiPerFiveMinutes },
      profile: (env.DEPLOYMENT_PROFILE || "task4").trim().toLowerCase(),
      instance: { name: instanceName, heartbeatSeconds: intInRange(env, "HEARTBEAT_SECONDS", 10, 2, 120, []), staleSeconds: intInRange(env, "INSTANCE_STALE_SECONDS", 30, 6, 600, []) },
      state: { kind: stateKind, tableUrl, queueUrl },
      entra,
      scan,
      processingMode,
      downloadMode,
      soar: { queue: soarQueue || null, pollSeconds: intInRange(env, "SOAR_POLL_SECONDS", 5, 1, 300, []) },
      logsIngestion,
      sentinel,
      infra,
      recovery,
      version: require("../package.json").version,
    },
    warnings,
  };
}

module.exports = { loadConfig, ConfigError, parseConnectionString, AZURITE_KEY };
