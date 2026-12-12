# Demo guide (15 minutes)

Only features marked **LIVE-PROVEN** in [LIVE_STATUS.md](LIVE_STATUS.md) are shown. Every step has a fallback
that uses evidence recorded on real Azure: never fake a result.

**App:** `https://nimbus-za72kel7.eastasia.cloudapp.azure.com` (self-signed certificate: Advanced → Continue)

| Account | Role | Use it to show |
|---|---|---|
| `nvadmin` | Administrator | Access Control, Security Incidents, approvals |
| `nv-user` | Storage user | Task 4 file operations; sees only their own files |
| `nv-analyst` | Security analyst | Read-only security views; cannot upload |

## Before the demo

| When | Do | Why |
|---|---|---|
| T-30 min | `.\scripts\demo-health.ps1` → must say **All checks passed** | One read-only check of VMs, load balancer, TLS, Key Vault, storage privacy, Defender, Functions, Event Grid, Sentinel, SOAR |
| T-25 min | `node scripts/sentinel-scenarios.js --url https://nimbus-za72kel7.eastasia.cloudapp.azure.com --insecure --only downloads,deletion,malware` | Fresh incidents (they take 5–20 min) + one quarantined EICAR file. Runs as a throwaway test user, never as you |
| T-5 min | Sign in: `nvadmin` in browser profile 1, `nv-user` in profile 2, `nv-analyst` in profile 3 | No typing passwords on screen |
| T-5 min | Open tabs: Azure Portal → `rg-nimbus-vault`, Sentinel → Incidents, Logic App `la-nimbus-soar` → Run history, `evidence/failover-2026-12-11T16-02-22-863Z/timeline.svg` | Fallbacks one click away |
| T-1 min | In a terminal: `node scripts/sentinel-scenarios.js --url https://nimbus-za72kel7.eastasia.cloudapp.azure.com --insecure --only failed` | 7 failed sign-ins for a made-up user → incident appears ~7 min later, during the demo (no password needed) |

Never show `.env`, Key Vault secret values, cookies or SAS URLs. Use **Download** (not "open in new tab") so no SAS appears in the address bar.

## The script

| Time | Step (who) | What to say / show | Proof | Fallback |
|---|---|---|---|---|
| 0:00–0:45 | Intro | Architecture slide: browser → Load Balancer → 2 VMs → Blob Storage (managed identity, no keys) | — | — |
| 0:45–3:45 | **Task 4** (`nv-user`, My Files) | Upload 2–3 files → list (name, size, date) → **Download** (15-min user-delegation SAS) → upload a new version and restore the old one → delete → Recovery Center → recover | Live tests 12/12 + verify 11/11 (`evidence/live/`) | Show `evidence/live/live-tests-2026-12-11.md` |
| 3:45–4:30 | Storage is private | Portal: storage account → Configuration: *Allow Blob anonymous access* = Disabled. Terminal: `curl.exe -s -o NUL -w "%{http_code}" "https://stnimbusza72kel7m7.blob.core.windows.net/uploads?restype=container&comp=list"` prints **409** (refused) | Anonymous list → HTTP 409 (live) | `demo-health.ps1` line "anonymous list refused" |
| 4:30–5:45 | **Roles** | `nv-analyst`: an upload is refused (**403**), but the security pages open. `nv-user`: sees only their own files. `nvadmin`: Access Control lists users and roles | Analyst upload → 403, checked 2026-12-11; ownership tested in `api-access` (28 tests) | `TEST_REPORT.md` |
| 5:45–9:00 | **Failover** (`nvadmin` + terminal) | 1) `node scripts/failover-test.js --url https://nimbus-za72kel7.eastasia.cloudapp.azure.com --duration 240 --insecure` 2) `az vm stop -g rg-nimbus-vault -n vm-nimbus-1 --no-wait` 3) refresh the app: still signed in, footer "Served by vm-nimbus-2" 4) `az vm start -g rg-nimbus-vault -n vm-nimbus-1 --no-wait` → back in ~30 s; activity feed shows `instance.recovered` | Rehearsal: 383 requests, **99.478 %** available, longest outage **2.0 s**, VM1 back **27 s** after start | `evidence/failover-2026-12-11T16-02-22-863Z/timeline.svg` + `report.md` |
| 9:00–11:30 | **Sentinel** (Portal + `nvadmin`) | Sentinel → Incidents: "repeated failed sign-ins" (the one started at T-1 min), "excessive downloads", "mass deletion", "malware uploaded", "account key". Open one: entities (account, IP). Show one KQL rule (`sentinel/rules/*.kql`) | All 6 rules fired live: account key **4.2 min**, downloads **5.6 min**, malware **6.3 min**, failed sign-ins **6.9 min**, unauthorized requests **6.9 min**, mass deletion **10.1 min** | If the T-1 incident is not there yet: say why (rule runs every 5 min + 2–5 min log delay) and open the T-25 ones |
| 11:30–12:30 | **SOAR** (Portal + `nvadmin`) | Logic App `la-nimbus-soar` → Run history (all *Succeeded*). In the app as `nvadmin`: the EICAR test user is **restricted automatically**; its **suspension request is awaiting approval** → approve it live. Key rotation is never automatic | Incident #15 → playbook 17:40:20 → restrict applied + suspension awaiting approval 17:40:25 (2026-12-11) | `evidence/live/sentinel/soar-actions-2026-12-11.json` |
| 12:30–14:00 | **Malware** (terminal + `nv-analyst`) | `node scripts/sentinel-scenarios.js --url … --insecure --only malware` builds the EICAR *test string* in memory (never on disk), uploads it, prints **QUARANTINED after ~30 s**. As `nv-analyst`: Quarantine page lists it (no download). Portal: Function App → `onScanResult` invocations | Rehearsal: clean files released in ~30 s; EICAR → `Virus:DOS/EICAR_Test_File`, quarantined in ~22 s | The T-25 run already left one quarantined file to show |
| 14:00–15:00 | Wrap-up | `infra/` (Bicep profiles), `.\scripts\demo-health.ps1` output, LIVE_STATUS.md: what is proven and what is designed only (private endpoints, Entra, DR) | — | — |

## Honest limits to mention if asked

- **Entra ID sign-in**: implemented, but NOT POSSIBLE ON THIS SUBSCRIPTION (the university tenant blocks app registrations). Local accounts use scrypt hashes from Key Vault.
- **Private endpoints (Profile B)** and the **DR replica**: designed in Bicep, not deployed.
- The certificate is self-signed (no custom domain), so browsers warn.
- Incidents are not instant: rule frequency 5 min plus ingestion delay.

## If something fails

| Problem | Do |
|---|---|
| `demo-health.ps1` shows FAIL | Read the Detail column; a stopped VM → `az vm start -g rg-nimbus-vault -n <vm>` (the other VM keeps serving) |
| Site does not load | Check the other VM serves (`/api/instance`); show evidence files |
| Incident late | Explain the delay, show earlier incidents |
| Script asks for a password | Type it; the prompt does not echo |
