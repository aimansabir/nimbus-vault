# Requirements checklist

**Status labels** (from the brief): *Not implemented* · *Implemented but not tested* · *Locally tested* · *Mock tested* · *Emulator tested* · *Infrastructure validated* · *Live Azure tested* · *Blocked*.

"Blocked" here always means: **waiting for an Azure deployment of that profile and cost approval**. On 2026-12-11 only the **core** profile was deployed (East Asia, Azure for Students). *Live Azure tested* is used only for what ran against it: the Task 4 storage features, with the app running on a laptop and signed in with the deployer's own Entra ID (no account key). *Infrastructure validated* means the Bicep compiled and an Azure `what-if` preview passed on the team's subscription (2026-12-11); nothing has been deployed.

## Phase 0: audit and baseline (P0)

| Requirement | Status | Evidence |
|---|---|---|
| Audit, BASELINE_AUDIT.md | Done | [BASELINE_AUDIT.md](BASELINE_AUDIT.md) |
| Git checkpoint `task4-stable` | Done | branch `task4-stable`, tag `v2-task4-baseline` |
| Original profile still available | Emulator tested | `core` profile; `AUTH_MODE=local/easyauth`, `SCAN_MODE=off` |

## Phase 1: Task 4 on real Azure (P0)

| Requirement | Status | Evidence |
|---|---|---|
| Private container, SAS, versioning, soft delete, tiers | **Live Azure tested**: private container, read-only/expiring/HTTPS-only user delegation SAS, versioning + restore, delete + recover (soft delete confirmed on, 14 days). Tiers: Emulator tested | `evidence/live/live-tests-2026-12-11.md`, `test/emulator` |
| Live verification script | **Live Azure tested** against real storage (11/11; app on a laptop, so the VM and load balancer steps prove nothing yet) | `evidence/live/verify-2026-12-11T12-57-06-792Z.md` |
| SHA-256 integrity check | **Live Azure tested** (1 MB random binary via SAS and SDK; app upload, download, restore) | `evidence/live/live-tests-2026-12-11.md`, `evidence/live/verify-2026-12-11T12-57-06-792Z.md` |
| **Task 4 verified on Azure** | **Live Azure tested** (12/12 live tests, 11/11 end-to-end, 2026-12-11) | `evidence/live/live-tests-2026-12-11.md`, `evidence/live/verify-2026-12-11T12-57-06-792Z.md` |

## Phase 2: high availability (P1)

| Requirement | Status | Evidence |
|---|---|---|
| 2 Linux VMs, zones/availability set, smallest size | Implemented but not tested | `virtual-machines.bicep` |
| VNet/NSG, no public SSH | Implemented but not tested | `network.bicep` |
| Standard LB, probe, rules | Implemented but not tested | `load-balancer.bicep` |
| Managed identity, shared Blob | Implemented but not tested (identity), Emulator tested (shared Blob) | `identities.bicep`; azurite HA test |
| cloud-init, systemd, Nginx HTTPS | Implemented but not tested | `infra/vm/` |
| Shared sessions and state | **Emulator tested** (two instances, Azurite Table) | `azurite.test.js`, `api-access.test.js` |
| `/health/live`, `/health/ready`, `/api/instance` | Mock tested | `api-access.test.js` |
| Infrastructure dashboard (real data, separate from Azure Monitor) | Mock tested (app view); Azure view Blocked | Cloud Infrastructure page |
| Failover demo, 14 steps, CSV/chart/report | Tool Locally tested (unit); run **Blocked** | `scripts/failover-test.js`, FAILOVER_TEST_REPORT.md |
| Safe retries (no blind upload retries) | Mock/e2e tested | `public/js/core.js`; HIGH_AVAILABILITY.md |
| VMSS (optional) | Not implemented | KNOWN_LIMITATIONS.md |

## Phase 3: identity (P1)

| Requirement | Status | Evidence |
|---|---|---|
| Entra ID sign-in on VMs (not Easy Auth) | Mock tested (callback logic with a fake Entra client; the real Microsoft token exchange is not exercised); live Blocked | `src/identity/entra.js`, `entra-and-proxy.test.js` |
| Managed identity + RBAC | Implemented but not tested | Bicep role assignments |
| User-delegation SAS | Implemented; Emulator tested with key-based SAS only | `src/storage.js` (Azurite has no user delegation keys) |
| Roles User/Analyst/Admin on the backend | Mock + e2e tested | `api-access.test.js`, e2e role test |
| Ownership by stable Entra IDs | Mock tested | `users/<ownerKey>/` |
| Key Vault only for needed secrets | Implemented but not tested | `key-vault.bicep`, `src/keyVault.js` |
| Disable Shared Key after verification + rollback | Documented procedure; not executed | IDENTITY_AND_ACCESS.md |

## Phase 4: malware (P1)

| Requirement | Status | Evidence |
|---|---|---|
| incoming / uploads / quarantine, Pending Scan | Mock tested | `malware-pipeline.test.js` |
| Idempotent, order-safe, copy-before-delete, no loops | Mock tested | same + `functions-worker.test.js` |
| Version restore never exposes unscanned content | Mock tested | `VERSION_NOT_VERIFIED` |
| Defender on-upload scanning + Event Grid + Functions | Implemented but not tested | `defender.bicep`, `event-grid.bicep`, `functions/` |
| File Security Center UI | e2e tested (rendering) | screenshots |
| EICAR demo | **Blocked** | MALWARE_PROTECTION.md |

## Phase 5: Sentinel and SOAR (P1)

| Requirement | Status | Evidence |
|---|---|---|
| Log Analytics, diagnostic settings, structured logs without secrets | Implemented but not tested (ingestion: Mock tested) | `monitoring.bicep`, `logIngestion.js` |
| ≥ 5 KQL rules + malware correlation, documented thresholds | Implemented but not tested (6 rules; names/columns checked against code) | `sentinel/rules/`, SENTINEL_SETUP.md |
| Logic App playbook changing real shared state | Message format Mock tested; playbook Blocked | `respond-to-incident.json`, `functions-worker.test.js` |
| Secure auth, no unauthenticated suspension endpoint | Mock tested (queue worker, validation) | `soar.js`, `api-access.test.js` |
| No auto key rotation / blanket blocks; admin approval | Mock tested (approval flow) | SOAR_PLAYBOOKS.md |
| SAS links outlive suspension: documented | Done | SECURITY.md |
| SOC UI | e2e tested (rendering), Mock tested (API) | Security Incidents page |

## Phase 6: DR (P2)

| Requirement | Status | Evidence |
|---|---|---|
| Versioning, soft delete | Emulator/Mock tested | Task 4 tests |
| Object replication | Implemented but not tested | `recovery.bicep` |
| Read-only recovery from replica | Mock tested | `recovery-mode.test.js` |
| DR drill measurement | Implemented; run **Blocked** | `scripts/dr-drill.js` |
| Recovery Center UI | e2e tested (rendering) | screenshots |

## Phase 7: serverless (P2)

| Requirement | Status | Evidence |
|---|---|---|
| Post-scan Functions: SHA-256, metadata, duplicates, classification | Mock tested (handlers); deployment Blocked | `functions/`, `processor.js` |
| Idempotent, retries, dead-lettering, correlation IDs | Mock tested (idempotency); retries/dead-letter: Implemented but not tested | `event-grid.bicep` |

## Phase 8: private networking (P3)

| Requirement | Status | Evidence |
|---|---|---|
| Profile A (SAS direct) | Emulator tested | default |
| Profile B (Private Endpoint, DNS, public access off, streaming) | Proxy streaming and app share links Mock tested; network Implemented but not tested; known gaps | `private-endpoints.bicep`, `entra-and-proxy.test.js`, KNOWN_LIMITATIONS.md |

## Phase 9: cost (P3)

| Requirement | Status | Evidence |
|---|---|---|
| Tiers, lifecycle | Emulator tested (tiers); lifecycle policy file | `azure/lifecycle-policy.json` |
| Usage analytics, labelled estimates | Mock/e2e tested | Monitoring page |
| Cost table ($10–20 plan) | Done (list prices from the Retail Prices API) | COST_ESTIMATE.md |

## Phase 10: IaC (P2)

| Requirement | Status | Evidence |
|---|---|---|
| Modular Bicep (all named modules + parameters/) | Infrastructure validated (compiled; what-if: core 23, all modules 54 resources, 0 errors) | `infra/`, INFRASTRUCTURE_DEPLOYMENT.md |
| Profiles core/HA/security/DR/private | Implemented but not tested | `infra/parameters/` |
| What-if, verify, cleanup scripts | `what-if.ps1` run against Azure (passed); deploy/verify/cleanup syntax checked, not run | `infra/scripts/` |
| No hardcoded IDs | Done (reviewed) | INFRASTRUCTURE_DEPLOYMENT.md |

## Phase 11: UI (P0/P1)

| Requirement | Status | Evidence |
|---|---|---|
| 10 pages, role-filtered navigation | e2e tested | `test/e2e/ui.test.js` |
| Playwright at desktop/tablet/mobile + screenshots | e2e tested | `evidence/screenshots/` (32 files) |

## Phases 12–13: tests and benchmarks

| Requirement | Status | Evidence |
|---|---|---|
| Separate suites with separate counts | Done | TEST_REPORT.md |
| Benchmarks: CSV + graphs, no fabricated data | Locally tested (Azurite, labelled); Azure run Blocked | `evidence/benchmark-*` |

## Team and budget

| Requirement | Status | Evidence |
|---|---|---|
| Contribution matrix | Template; **team must fill in names and actual work** | CONTRIBUTION_MATRIX.md |
| Per-resource cost table, $10–20 | Done (estimate) | COST_ESTIMATE.md |
