// UNIT tests (no network): load balancer backends vs. local development copies
// in the shared instance registry.
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createInstanceRegistry } = require("../../src/infra/instances");
const { createMemoryStore } = require("../../src/state/store");

const backendNames = { "10.20.1.10": "vm-nimbus-1", "10.20.1.11": "vm-nimbus-2" };

function registry(store, name, { onLb = true } = {}) {
  const config = {
    version: "test", profile: "test",
    instance: { name, heartbeatSeconds: 60, staleSeconds: 30 },
    infra: { backendNames: onLb ? backendNames : {} }, // a laptop has no LB_BACKEND_NAMES
  };
  const events = [];
  const reg = createInstanceRegistry({ config, store, activity: { record: (e) => events.push(e) }, isReady: async () => true });
  return { reg, events };
}

test("only names in LB_BACKEND_NAMES are backends; a laptop copy is local-dev", async () => {
  const store = createMemoryStore();
  const vm = registry(store, "vm-nimbus-1");
  const laptop = registry(store, "node-abc123", { onLb: false });
  assert.equal(vm.reg.role, "backend");
  assert.equal(laptop.reg.role, "local-dev");
  await vm.reg.start(); await laptop.reg.start();
  await vm.reg.stop(); await laptop.reg.stop();

  const list = await vm.reg.list();
  assert.deepEqual(list.map((i) => [i.instance, i.role]), [["node-abc123", "local-dev"], ["vm-nimbus-1", "backend"]]);
  // The laptop records no "instance.started" in the failover history.
  const ev = await vm.reg.events();
  assert.deepEqual(ev.map((e) => e.instance), ["vm-nimbus-1"]);
});

test("a stopped laptop copy never raises instance.unreachable; a silent VM does", async () => {
  const store = createMemoryStore();
  const old = new Date(Date.now() - 120_000).toISOString();
  // Two silent instances: an old laptop row (no role field) and VM 2.
  await store.upsert("nvinstances", { partitionKey: "i", rowKey: "a", instance: "node-old", lastSeen: old, startedAt: old, ready: true, downSince: "" });
  await store.upsert("nvinstances", { partitionKey: "i", rowKey: "b", instance: "vm-nimbus-2", lastSeen: old, startedAt: old, ready: true, downSince: "" });

  const vm = registry(store, "vm-nimbus-1");
  await vm.reg.start(); await vm.reg.stop();
  assert.deepEqual(vm.events.filter((e) => e.type === "instance.unreachable").map((e) => e.detail.split(" ")[0]), ["vm-nimbus-2"]);

  // A laptop copy never watches the VMs at all.
  const store2 = createMemoryStore();
  await store2.upsert("nvinstances", { partitionKey: "i", rowKey: "b", instance: "vm-nimbus-2", lastSeen: old, startedAt: old, ready: true, downSince: "" });
  const laptop = registry(store2, "node-abc123", { onLb: false });
  await laptop.reg.start(); await laptop.reg.stop();
  assert.equal(laptop.events.length, 0);
});
