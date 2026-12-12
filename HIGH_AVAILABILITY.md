# High availability

**Status:** implemented and tested locally/with mocks; **Infrastructure validated** (compiled + `what-if`, not deployed); **not live-tested** (needs Azure). See the status legend in [REQUIREMENTS_CHECKLIST.md](REQUIREMENTS_CHECKLIST.md).

## Design

| Requirement | Implementation | File |
|---|---|---|
| 2 Linux VMs | `vm-<prefix>-1`, `vm-<prefix>-2`, Ubuntu 24.04, `Standard_B2ats_v2` (parameter `vmSize`; B1s is not offered to student subscriptions in the allowed regions) | `infra/modules/virtual-machines.bicep` |
| Zones or availability set | Zones 1 and 2 (`useAvailabilityZones=true`), otherwise an availability set with 2 fault domains | same |
| VNet / NSG | `10.20.1.0/24`; NSG allows 80/443 and the probe; **no SSH rule**; no public IPs on the VMs | `infra/modules/network.bicep` |
| Standard Load Balancer | Rules TCP 443 and 80; probe `HTTP /health/ready` every 5 s, 2 failures = out; outbound rule for updates | `infra/modules/load-balancer.bicep` |
| Managed identity | One user-assigned identity on both VMs: Blob/Table/Queue data roles, Key Vault Secrets User, Monitoring Reader | `identities.bicep`, `storage.bicep`, `key-vault.bicep` |
| Shared storage | Same Blob container on both VMs | `storage.bicep` |
| Shared sessions/state | Azure Table storage: sessions, users, login lockout, SOAR actions, instance heartbeats | `src/state/store.js` |
| HTTPS | Nginx on each VM, shared certificate `nv-tls` from Key Vault | `infra/vm/nginx.conf`, `nimbus-vault-update.sh` |
| Process supervision | systemd `Restart=always`, hardening flags | `infra/vm/nimbus-vault.service` |
| Graceful drain | `SIGTERM` makes `/health/ready` return 503 at once, waits 12 s (more than 2 × 5 s probe), then exits | `server.js`, `nimbus-vault.service` |
| Zero-downtime update | One VM at a time via Azure Run Command; stops if a VM is not ready | `infra/scripts/rolling-update.ps1` |

## Health endpoints

| Endpoint | Meaning | Used by |
|---|---|---|
| `GET /health/live` | Process is running (always 200 while Node is alive) | systemd checks, humans |
| `GET /health/ready` | Can serve: Blob and shared state reachable and not draining; 503 otherwise | **Load balancer probe** |
| `GET /api/instance` | Which VM answered, uptime, version, profile (no secrets) | Failover script, UI footer |

`/health/ready` deliberately ignores optional services (Sentinel, Log Analytics, Defender). If one of those fails, the VM keeps serving files; both VMs would otherwise leave the pool at the same moment.

## Shared state: why sessions survive a failover

```mermaid
sequenceDiagram
  participant B as Browser
  participant LB as Load balancer
  participant V1 as VM1
  participant V2 as VM2
  participant T as Table storage
  B->>LB: login
  LB->>V1: POST /api/auth/login
  V1->>T: insert session (hash of id) + CSRF token
  V1-->>B: cookie nv_sid
  Note over V1: VM1 stops
  B->>LB: GET /api/files (same cookie)
  LB->>V2: (probe removed VM1)
  V2->>T: read session by hash
  V2-->>B: 200, still signed in
```

- The cookie holds only a random ID; the table stores its SHA-256, so a table leak gives no usable cookies.
- Each VM caches a session lookup for 3 s, so logout, suspension or a role change reaches every VM within about 3 s.
- Writes use ETags (optimistic concurrency), so two VMs cannot overwrite each other's changes.

## Safe retries

- The browser retries **only GET** requests, once, on a network error or 502/503/504 (`public/js/core.js`).
- **Uploads, deletes, restores and other writes are never retried automatically.** If a VM dies mid-upload, the user sees an error and can upload again. A blind retry could create a duplicate or overwrite a newer file. "Create only" uploads use `If-None-Match: *`, so a retry after a successful but unanswered upload gets 409 instead of a second copy.

## Infrastructure dashboard (Cloud Infrastructure page)

Two sources, always shown separately:

| Panel | Source | Delay |
|---|---|---|
| **Application view**: instances, heartbeats, last seen, detected outages | Shared `nvinstances` table, written every 10 s by each VM; stale after 30 s | Real time |
| **Azure view**: VM power state, LB probe health per backend (`DipAvailability`), data path (`VipAvailability`), bytes/SYN | Azure Resource Manager + Azure Monitor metrics (Monitoring Reader) | 1–3 min; the timestamp of the last data point is shown |

Nothing is simulated: if Azure is not configured, the panel says so. Private IPs are replaced by VM names.

## VM Scale Sets (optional)

Not implemented (P3). The VMs are defined explicitly so the failover demo can stop a named VM. A scale set would swap `virtual-machines.bicep` for a `Microsoft.Compute/virtualMachineScaleSets` resource using the same cloud-init and backend pool.

## Failover test

See [FAILOVER_TEST_REPORT.md](FAILOVER_TEST_REPORT.md) for the 14-step procedure and measurement script.
