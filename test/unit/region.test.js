"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createRegionInfo, pretty } = require("../../src/infra/region");

test("region names are readable", () => {
  assert.equal(pretty("eastasia"), "East Asia");
  assert.equal(pretty("austriaeast"), "Austria East");
  assert.equal(pretty("westus3"), "West US 3");
  assert.equal(pretty("japaneast"), "Japan East");
});

test("reads location, zone and size from the Azure Instance Metadata Service", async () => {
  let asked = null;
  const fetchImpl = async (url, opts) => { asked = { url, opts }; return { ok: true, json: async () => ({ location: "eastasia", zone: "2", vmSize: "Standard_B2ats_v2" }) }; };
  const r = await createRegionInfo({ env: {}, fetchImpl }).get();
  assert.equal(asked.opts.headers.Metadata, "true");
  assert.match(asked.url, /^http:\/\/169\.254\.169\.254\/metadata\/instance\/compute/);
  assert.deepEqual([r.location, r.displayName, r.zone, r.vmSize], ["eastasia", "East Asia", "2", "Standard_B2ats_v2"]);
});

test("AZURE_REGION overrides; IMDS is not called", async () => {
  const r = await createRegionInfo({ env: { AZURE_REGION: "Austria East" }, fetchImpl: () => { throw new Error("must not call"); } }).get();
  assert.equal(r.displayName, "Austria East");
});

test("off Azure nothing is invented", async () => {
  const fail = async () => { throw new Error("ECONNREFUSED"); };
  assert.equal((await createRegionInfo({ env: {}, fetchImpl: fail }).get()).location, null);
  assert.equal((await createRegionInfo({ env: {}, emulator: true, fetchImpl: fail }).get()).location, null);
});
