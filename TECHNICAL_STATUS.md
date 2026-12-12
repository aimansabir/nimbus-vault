# Technical status - Nimbus Vault (2026-12-12)

Labels, used exactly: **LIVE-PROVEN** (passed on real Azure, evidence cited) · **LOCAL-PROVEN** (passed locally / in the
Azurite emulator) · **MOCK-ONLY** · **NOT POSSIBLE ON THIS SUBSCRIPTION** · **NOT IMPLEMENTED**.
A row with two labels states exactly which part reached which level. "Audit pending" means the check is written
(`scripts/live-audit.js`, passes 35/35 against the emulator) but has not yet been run against Azure, because it needs
the admin password typed in by a team member.

Deployment: resource group `rg-nimbus-vault`, East Asia, Azure for Students. Public URL
`https://nimbus-za72kel7.eastasia.cloudapp.azure.com`. Health check: `.\scripts\demo-health.ps1` (18 checks).

## Core storage (Task 4)

| Feature | Azure service | Implementation | Live verification | Evidence | Known limitations | Demonstration |
|---|---|---|---|---|---|---|
| Upload, list, preview, download, delete | Blob Storage (private container `uploads`), VMs | Done | **LIVE-PROVEN** | `evidence/live/live-tests-2026-12-11.md` (12/12) | 100 MB per file, 10 files per upload | My Files → drop a file → preview → download |
| Download/share links | Blob Storage user delegation SAS | Read-only (`sp=r`), HTTPS-only, 15-min expiry, signed with a key obtained by the managed identity | Issue + download: **LIVE-PROVEN**. Tamper → 403, write → 403, expiry → 403: **LOCAL-PROVEN** (Azurite), audit pending | live tests; `scripts/live-audit.js` section B | A link already copied works until it expires (15 min); revocation of an issued SAS is not instant | My Files → Share → open link → show `se=` and `sp=r` in the URL |
| No storage keys in the app | Managed identity `id-nimbus-app`, Azure RBAC | VMs use Entra tokens; no key or connection string on the VMs | **LIVE-PROVEN** (status page: "Managed identity / user delegation SAS"; Sentinel rule for key use stays silent except deliberate tests). `skoid` = identity check: audit pending | `demo-health.ps1`; Sentinel incident #2 (the deliberate key test) | Shared-key access is still *enabled* on the account (not disabled: that change needs approval and would break the key-based demo trigger) | Settings → Storage & files; Portal → storage account → Access control |
| File ownership | App policy (`src/files/policy.js`), blob path `users/<hash>/` | Each user only sees their own prefix; other users get 404 (existence not revealed) | **LOCAL-PROVEN** (Azurite: list/details/link/content/versions/delete all refused); audit pending | `evidence/local` self-test output (not kept); mock tests | Admins can act on any file (by design, `files.any`) | Sign in as `nv-user` - no admin files visible |
| Versioning + restore | Blob versioning | Upload new version, list versions, restore previous | **LIVE-PROVEN** | live tests 2026-12-11 | Versions count toward storage cost | My Files → Versions → Restore |
| Soft delete + recover | Blob soft delete | Recently deleted → Recover | **LIVE-PROVEN** | live tests 2026-12-11 | After the soft-delete retention period the file is permanently gone | Delete a file → Recently deleted → Recover |
| End-to-end integrity | Functions (`PROCESSING_MODE=function`) computes SHA-256 | Server hash stored per file (13 files processed live) | Server hashing: **LIVE-PROVEN** (`nvproc` table). Client hash = server hash: **LOCAL-PROVEN**, audit pending | `nvproc` rows; audit section F | Primary-vs-replica integrity check needs the DR replica (not deployed) | File details → SHA-256 |

## High availability

| Feature | Azure service | Implementation | Live verification | Evidence | Known limitations | Demonstration |
|---|---|---|---|---|---|---|
| Two VMs behind a load balancer | Standard Load Balancer, 2 x B2ats_v2, health probe `/health/ready` every 5 s | Bicep `ha` profile | **LIVE-PROVEN** - 50/50 split (15,069 / 14,827 requests) | `evidence/perf-2026-12-11T22-47-14-782Z/` | One region; both VMs are in availability zone 1, so a zone outage would take down both (verified with `az vm list`) | Cloud Infrastructure page; refresh `/api/instance` |
| Failover | Load balancer probe | Unhealthy VM removed automatically | **LIVE-PROVEN** twice: 99.478 %, longest outage 2.0 s (4 req/s); under 249 req/s: 88 failed requests in 5.8 s, then none | `evidence/failover-2026-12-11T16-02-22-863Z/`; perf `analysis.md` | In-flight requests on the stopping VM fail (no connection draining on an unplanned stop) | Stop vm-nimbus-1 in the Portal while the page stays usable |
| Shared sessions | Table Storage (`nvsessions`) | Session survives a VM change | **LIVE-PROVEN** (session survived VM1 stop). 24-request both-VMs check: audit pending | failover report | Rate-limit counters are per VM (in memory): a user's effective API limit is 2 x 600 / 5 min | Sign in, stop a VM, keep working |
| Single VM vs two VMs | VMs, Azure Monitor | `scripts/perf-compare.js` | **LIVE-PROVEN** measurement: same throughput (249 req/s) and latency (p50 344 ms); per-VM CPU ~11 % → ~6-8 %, network halved | perf `analysis.md` | One client, network-bound: the test did **not** reach one VM's limit, so it does not measure a capacity gain | Show `analysis.md` table |
| Local dev copies kept apart | Table Storage | Only names in `LB_BACKEND_NAMES` are backends | **LIVE-PROVEN** (live state: 2/2 VMs + 1 local copy listed separately) | `/api/overview` from the laptop; unit tests | Laptop still uses the real storage account when `.env` points to it | Cloud Infrastructure → "local development copy" line |
| HTTPS | nginx on both VMs, certificate `nv-tls` in Key Vault | Same certificate on both VMs, loaded by managed identity at boot | Self-signed: **LIVE-PROVEN**. Trusted (Let's Encrypt): challenge route **LIVE-PROVEN** on both VMs; certificate **NOT IMPLEMENTED** until `issue-certificate.js --agree-tos` is run | `issue-certificate.js --precheck-only` output | Let's Encrypt certificates last 90 days - rerun the script to renew | Browser padlock |

## Security monitoring and response

| Feature | Azure service | Implementation | Live verification | Evidence | Known limitations | Demonstration |
|---|---|---|---|---|---|---|
| Malware scanning + quarantine | Defender for Storage (on-upload), Event Grid, Functions | Clean → released; malicious → `quarantine` container | **LIVE-PROVEN** (EICAR quarantined in 22-34 s) | `evidence/live/sentinel/scenarios-*.json` | Scan takes ~30 s; file shows "pending" until then | Upload EICAR with `sentinel-scenarios.js --only malware` |
| Event Grid → Functions | Event Grid system topic + custom topic, Flex Consumption Functions | `onBlobCreated`, `onScanResult` | **LIVE-PROVEN** | `demo-health.ps1` (functions indexed, subscription present) | Flex cold start can add seconds | Portal → Function app → Invocations |
| 6 Sentinel analytics rules | Microsoft Sentinel, Log Analytics (+ `NimbusVaultEvents_CL` via DCR) | KQL in `sentinel/rules/` | **LIVE-PROVEN** - all 6 fired (4.2-10.1 min) | `evidence/live/sentinel/incidents-*.json` | Rules run every 5 min over 1 h: incidents arrive minutes later, not instantly | Portal → Sentinel → Incidents |
| SOAR: automatic restriction | Sentinel automation rule → Logic App → Storage queue → app | Blocks new links and file changes | **LIVE-PROVEN** (#13, #15) | `soar-actions-2026-12-11.json` | Restriction does not block *new uploads* (they are still scanned) - by design | Security Incidents → restricted account |
| SOAR: admin-approved suspension | Same chain + app approval | High severity → suspension request awaits an admin | Request: **LIVE-PROVEN**. Approve → account locked out: audit pending (section G) or shown live in the demo | `soar-actions-2026-12-11.json` | Never automatic; analysts cannot approve (403) | Sign in as `nvadmin` → approve a pending suspension |
| Monitoring | Application Insights, Log Analytics, Azure Monitor metrics | Telemetry + audit trail | **LIVE-PROVEN** | demo-health; perf metrics | Metrics arrive 1-3 min late | Monitoring & Analytics page |

## Not deployed / not possible

| Feature | Status | Why |
|---|---|---|
| DR replica (object replication to Austria East) + recovery mode | **NOT IMPLEMENTED** on Azure (Bicep and app code exist) | Would change the core storage account (change feed, replication policy) the night before the demo |
| Private endpoints (Profile B) | **NOT IMPLEMENTED** (designed only) | Out of scope for the demo; cost |
| Microsoft Entra ID sign-in | **NOT POSSIBLE ON THIS SUBSCRIPTION** | University tenant: `allowedToCreateApps: false` |

## Cost

Actual billed so far: ≈ $0.04 (incomplete - billing lags 8-48 h). Itemised estimate for what is deployed:
≈ $1.85-2.10 per day. Details and sources: `COST_ESTIMATE.md`.
