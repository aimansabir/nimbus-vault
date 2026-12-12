// UNIT tests (no network): configuration validation and error messages.
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { loadConfig, ConfigError } = require("../../src/config");

const KEY = Buffer.alloc(64, 7).toString("base64");
const CS = `DefaultEndpointsProtocol=https;AccountName=stcloudproj1234;AccountKey=${KEY};EndpointSuffix=core.windows.net`;
const base = { AZURE_STORAGE_CONNECTION_STRING: CS, LOCAL_AUTH_PASSWORD: "local-password-1", NODE_ENV: "development" };

function problems(env) {
  try {
    loadConfig(env);
    return [];
  } catch (err) {
    assert.ok(err instanceof ConfigError);
    return err.problems;
  }
}

test("valid connection-string config loads with secure defaults", () => {
  const { config } = loadConfig(base);
  assert.equal(config.storage.authMethod, "shared-key");
  assert.equal(config.storage.containerName, "uploads");
  assert.equal(config.sasMinutes, 15);
  assert.equal(config.storage.isEmulator, false);
  assert.equal(config.auth.mode, "local");
});

test("missing credentials give a clear message", () => {
  const p = problems({ LOCAL_AUTH_PASSWORD: "local-password-1" });
  assert.ok(p.some((m) => /No storage credentials/.test(m)));
});

test("the .env.example placeholder is rejected", () => {
  const p = problems({ ...base, AZURE_STORAGE_CONNECTION_STRING: "DefaultEndpointsProtocol=https;AccountName=x;AccountKey=PASTE_KEY_HERE;EndpointSuffix=core.windows.net" });
  assert.ok(p.some((m) => /placeholder/.test(m)));
});

test("a malformed account key is rejected", () => {
  const p = problems({ ...base, AZURE_STORAGE_CONNECTION_STRING: "DefaultEndpointsProtocol=https;AccountName=x;AccountKey=not!base64;EndpointSuffix=core.windows.net" });
  assert.ok(p.some((m) => /not a valid base64 key/.test(m)));
});

test("SAS-based connection strings are rejected (the app must sign its own SAS)", () => {
  const p = problems({ ...base, AZURE_STORAGE_CONNECTION_STRING: "BlobEndpoint=https://x.blob.core.windows.net;SharedAccessSignature=sv=2024&sig=abc" });
  assert.ok(p.some((m) => /SharedAccessSignature/.test(m)));
});

test("setting both connection string and account URL is rejected", () => {
  const p = problems({ ...base, AZURE_STORAGE_ACCOUNT_URL: "https://stcloudproj1234.blob.core.windows.net" });
  assert.ok(p.some((m) => /only ONE/.test(m)));
});

test("account URL (managed identity) mode validates the URL", () => {
  const { config } = loadConfig({ AZURE_STORAGE_ACCOUNT_URL: "https://stcloudproj1234.blob.core.windows.net", LOCAL_AUTH_PASSWORD: "local-password-1" });
  assert.equal(config.storage.authMethod, "entra-id");
  assert.ok(problems({ AZURE_STORAGE_ACCOUNT_URL: "http://evil.example.com", LOCAL_AUTH_PASSWORD: "local-password-1" }).length);
});

test("invalid container names are rejected", () => {
  for (const name of ["UP", "a", "bad_name", "-x-", "a--b"]) {
    assert.ok(problems({ ...base, CONTAINER_NAME: name }).some((m) => /CONTAINER_NAME/.test(m)), name);
  }
});

test("UseDevelopmentStorage=true maps to Azurite", () => {
  const { config } = loadConfig({ ...base, AZURE_STORAGE_CONNECTION_STRING: "UseDevelopmentStorage=true" });
  assert.equal(config.storage.isEmulator, true);
  assert.match(config.storage.connectionString, /127\.0\.0\.1:10000/);
});

test("SAS expiry must be between 1 and 60 minutes", () => {
  assert.ok(problems({ ...base, SAS_EXPIRY_MINUTES: "0" }).length);
  assert.ok(problems({ ...base, SAS_EXPIRY_MINUTES: "600" }).length);
  assert.ok(problems({ ...base, SAS_EXPIRY_MINUTES: "abc" }).length);
  assert.equal(loadConfig({ ...base, SAS_EXPIRY_MINUTES: "5" }).config.sasMinutes, 5);
});

test("production requires SESSION_SECRET and a hashed password (no plain-text password)", () => {
  const p = problems({ ...base, NODE_ENV: "production" });
  assert.ok(p.some((m) => /SESSION_SECRET is required/.test(m)));
  assert.ok(p.some((m) => /not allowed in production/.test(m)));
});

test("short session secrets are rejected", () => {
  assert.ok(problems({ ...base, SESSION_SECRET: "short" }).some((m) => /32 characters/.test(m)));
});

test("easyauth refuses to start unless App Service Authentication is enabled", () => {
  const env = { AZURE_STORAGE_CONNECTION_STRING: CS, AUTH_MODE: "easyauth", SESSION_SECRET: "s".repeat(40) };
  assert.ok(problems(env).some((m) => /WEBSITE_AUTH_ENABLED/.test(m)));
  assert.equal(loadConfig({ ...env, WEBSITE_AUTH_ENABLED: "True" }).config.auth.mode, "easyauth");
});

test("unknown AUTH_MODE values are rejected (no accidental 'none' mode)", () => {
  assert.ok(problems({ ...base, AUTH_MODE: "none" }).some((m) => /AUTH_MODE/.test(m)));
});

test("ALLOWED_EXTENSIONS cannot include types the server cannot validate", () => {
  assert.ok(problems({ ...base, ALLOWED_EXTENSIONS: "png,exe" }).some((m) => /exe/.test(m)));
  assert.deepEqual([...loadConfig({ ...base, ALLOWED_EXTENSIONS: ".PNG, pdf" }).config.allowedExtensions], ["png", "pdf"]);
});

test("activity container must differ from the files container", () => {
  assert.ok(problems({ ...base, ACTIVITY_CONTAINER: "uploads" }).length);
});
