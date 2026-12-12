# Live status (updated 2026-12-11)

Labels: **LIVE-PROVEN** (passed on real Azure, evidence cited) · **LOCAL-PROVEN** · **MOCK-ONLY** ·
**NOT POSSIBLE ON THIS SUBSCRIPTION** · **NOT IMPLEMENTED** · **DESIGNED, NOT DEMONSTRATED**.

App URL (HA): `https://nimbus-za72kel7.eastasia.cloudapp.azure.com` (self-signed certificate; sign in as `nvadmin`).

| Feature | Status | Evidence | Demo-ready |
|---|---|---|---|
| Task 4: upload, list, SAS download, versions, delete, soft delete | **LIVE-PROVEN** | `evidence/live/live-tests-2026-12-11.md` (12/12), `evidence/live/verify-2026-12-11T12-57-06-792Z.md` (11/11) | Yes |
| Two VMs behind a Standard Load Balancer, DNS name, shared TLS certificate from Key Vault | **LIVE-PROVEN** | Both VMs `/health/ready` 200, identical settings except `INSTANCE_NAME`, same certificate SHA-256 `65:6C:B4:D1…` (`evidence/failover-2026-12-11T16-02-22-863Z/operator-notes.md`) | Yes |
| Admin password hash in Key Vault, read with managed identity; session secret never rotated | **LIVE-PROVEN** | `nv-session-secret` version `d42bd3bb…` unchanged across 4 deployments (deploy output); VMs and laptop load `LOCAL_AUTH_PASSWORD_HASH` from Key Vault | Yes |
| Failover: VM1 powered off, sessions survive, VM1 rejoins | **LIVE-PROVEN** | `evidence/failover-2026-12-11T16-02-22-863Z/` — 383 requests, **99.478 %** available, longest outage **2.0 s** (2 failed requests), VM1 serving again **27 s** after `az vm start`; admin stayed signed in (served by vm-nimbus-2) | Yes |
| Sentinel onboarded, 6 analytics rules enabled (every 5 min) | **LIVE-PROVEN** | All 6 rules raised real incidents (#2, #9, #10, #13, #14, #15) — `evidence/live/sentinel/incidents-2026-12-11T22-41-11.json` | Yes |
| Rule: storage accessed with account key / key SAS / anonymously | **LIVE-PROVEN** | Trigger 14:40:04 UTC (`az storage blob list --auth-mode key`) → incident #2 at 14:44:14 (**4.2 min**). Azure platform calls (10.0.0.0/24) excluded after live false positives | Yes |
| SOAR: Sentinel automation rule → Logic App `la-nimbus-soar` | **LIVE-PROVEN** | Logic App runs `Succeeded` for incidents at 14:55, 15:00, 15:34, 15:37 UTC | Yes (show run history) |
| Rule: repeated failed sign-ins | **LIVE-PROVEN** | Trigger 16:05:29 UTC (7 × 401, non-existent user, spread over both VMs) → incident #9 at 16:12:25 (**6.9 min**) — `evidence/live/sentinel/scenarios-2026-12-11T16-05-25-533Z.json` | Yes |
| Rule: unauthorized storage requests | **LIVE-PROVEN** | Trigger 16:05:36 UTC (14 anonymous requests, all 409) → incident #10 at 16:12:30 (**6.9 min**), after the self-check false positive was fixed | Yes |
| Rule: excessive downloads | **LIVE-PROVEN** | Trigger 16:42:02 UTC (18 download links, test user) → incident #13 at 16:47:40 (**5.6 min**) — `evidence/live/sentinel/scenarios-2026-12-11T16-41-13-149Z.json` | Yes |
| Rule: mass deletion | **LIVE-PROVEN** | Trigger 16:42:40 UTC (10 deletions by the test user) → incident #14 at 16:52:44 (**10.1 min**) | Yes |
| Rule: malware uploaded (correlated with uploader) | **LIVE-PROVEN** | EICAR upload 17:33:42 UTC → quarantined 17:34:16 → `malware.detected` in Log Analytics → incident #15 (High) at 17:40:00 (**6.3 min**). First attempt never fired: the Functions identity could not publish events (fixed) | Yes |
| SOAR automatic restriction | **LIVE-PROVEN** | Incident #13 → Logic App run 16:47:59 (Succeeded) → queue → app applied `restrict` at 16:48:04: `sasBlocked` + `writeBlocked` on the test user, reason "Sentinel incident 13" (**24 s** after the incident). The administrator was never affected | Yes |
| SOAR admin-approved suspension | **LIVE-PROVEN** (request) | Incident #15 → Logic App run 17:40:20 (Succeeded) → 17:40:25: `restrict` **applied** + `suspend` recorded as **awaiting-approval**; the account stays active until an admin decides. Left pending on purpose for the demo — `evidence/live/sentinel/soar-actions-2026-12-11.json` | Yes (approve live) |
| Defender malware scanning + Event Grid + Functions | **LIVE-PROVEN** | After the ETag fix: 11 clean uploads released ~30 s after upload; EICAR test string (built in memory, never on disk) → Defender `Virus:DOS/EICAR_Test_File` → moved to the private `quarantine` container ~22 s after upload, never downloadable (16:42:40 → 16:43:02 UTC) | Yes |
| Roles | **LIVE-PROVEN** | `nv-analyst` (Security analyst): upload refused 403; `nv-user` (Storage user) and `nv-analyst` created through the admin API, sign-in checked | Yes |
| Pre-demo health check | **LIVE-PROVEN** | `.\scripts\demo-health.ps1` — 18/18 PASS | Yes |
| DR replica (austriaeast) | NOT DEPLOYED | Only if time remains | — |
| Private endpoints (Profile B) | DESIGNED, NOT DEMONSTRATED | Not deployed by decision | No |
| Entra ID sign-in | NOT POSSIBLE ON THIS SUBSCRIPTION | IBA tenant: `allowedToCreateApps: false` | No |

## Bugs found on real Azure and fixed today

nginx 1.24 rejects `http2 on;` · VM customData cannot change after creation (config now pushed with Run Command) ·
PS 5.1 `Compress-Archive` writes `\` in zip paths (0 functions indexed) · Defender owns the storage system topic ·
Logic Apps `retryPolicy` placement · `StatusCode` is a string in `StorageBlobLogs` · anonymous denials are 409 ·
the app's privacy self-check and Azure platform calls caused false-positive incidents ·
the hidden "Sign in with Microsoft" button was visible ·
Defender's scan-result ETag has no quotes (every clean upload stayed "pending") · the scenario script would have let SOAR
restrict the only admin (now uses a throwaway test user) · the hidden password prompt echoed pasted input ·
the app's managed identity called Get Account Information on every status refresh (403, raised incidents) ·
the Functions identity could not publish security events and queued events were lost when the instance froze.
