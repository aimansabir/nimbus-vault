"use strict";
// Where this instance runs, for the header's environment selector.
// On an Azure VM the Instance Metadata Service (IMDS, 169.254.169.254) answers
// with the real region, zone and VM size; it is reachable only from inside the
// VM and needs no credentials. AZURE_REGION overrides it. Off Azure (laptop,
// emulator, tests) nothing is invented: the values stay null.

const IMDS = "http://169.254.169.254/metadata/instance/compute?api-version=2021-02-01";

const NAMES = {
  eastasia: "East Asia", southeastasia: "Southeast Asia", austriaeast: "Austria East", uaenorth: "UAE North",
  polandcentral: "Poland Central", southcentralindia: "India South Central", indiasouthcentral: "India South Central",
  eastus: "East US", eastus2: "East US 2", westus: "West US", westus2: "West US 2", westus3: "West US 3", centralus: "Central US", westeurope: "West Europe", northeurope: "North Europe",
};
const pretty = (loc) => NAMES[loc] || String(loc).replace(/([a-z])(east|west|north|south|central)/g, "$1 $2").replace(/(\d+)$/, " $1").replace(/\b\w/g, (c) => c.toUpperCase());

function createRegionInfo({ env = process.env, emulator = false, fetchImpl = globalThis.fetch } = {}) {
  const info = { location: null, displayName: null, zone: null, vmSize: null, source: null };
  const override = (env.AZURE_REGION || "").trim().toLowerCase().replace(/\s+/g, "");
  if (override) Object.assign(info, { location: override, displayName: pretty(override), source: "AZURE_REGION" });

  let pending = null;
  async function load() {
    if (info.source === "AZURE_REGION" || emulator || env.NODE_ENV === "test" || typeof fetchImpl !== "function") return info;
    try {
      const res = await fetchImpl(IMDS, { headers: { Metadata: "true" }, signal: AbortSignal.timeout(1500) });
      if (res.ok) {
        const c = await res.json();
        if (c.location) Object.assign(info, { location: c.location, displayName: pretty(c.location), zone: c.zone || null, vmSize: c.vmSize || null, source: "Azure Instance Metadata Service" });
      }
    } catch { /* not on Azure, or IMDS unreachable: leave null */ }
    return info;
  }
  return {
    // Resolved once; later calls reuse the answer.
    get: () => (pending = pending || load()),
    pretty,
  };
}

module.exports = { createRegionInfo, pretty };
