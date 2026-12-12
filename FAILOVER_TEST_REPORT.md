# Failover test report

> **Status: LIVE-PROVEN on 2026-12-11** (VM power-off test): 383 requests, 99.478 % available, longest outage 2.0 s, VM1 back 27 s after start, admin session survived. Evidence: `evidence/failover-2026-12-11T16-02-22-863Z/`. The procedure below is kept for re-runs.

## Tooling

```powershell
node scripts/failover-test.js --url https://<public-ip> --duration 600 --interval 250 --insecure
```

- It opens a **new connection** for every request (every 250 ms), so the load balancer can choose either VM.
- For each request it records: time, success, HTTP status, which VM answered, latency, error.
- While it runs, type a note and press Enter to mark an event (for example `stop nimbus on vm1`).
- It writes `samples.csv`, `summary.json`, `timeline.svg` and `report.md` to `evidence/failover-<timestamp>/`.
- It never stops or starts anything itself; you cause the failure with the commands below.
- `--insecure` accepts the self-signed demo certificate.

## The 14 steps

| # | Step | Command (PowerShell, Azure CLI) | Expected |
|---|---|---|---|
| 1 | Confirm both VMs are healthy | `.\infra\scripts\verify.ps1 -ResourceGroup rg-nimbus-vault` | Both probes ≥ 90 % |
| 2 | Sign in to the app in a browser; upload a test file | UI | Footer shows "Served by vm-…" |
| 3 | Start the measurement | `node scripts/failover-test.js --url https://<ip> --duration 600 --insecure` | Requests alternate between VMs |
| 4 | Mark the event `stop app on vm1` | type into the script | |
| 5 | **Application failure** on VM1 | `az vm run-command invoke -g rg-nimbus-vault -n vm-nimbus-1 --command-id RunShellScript --scripts "systemctl stop nimbus-vault"` | VM1 drains (503 on ready), then leaves the pool |
| 6 | Watch the Cloud Infrastructure page | UI | Application view: vm1 stale after ~30 s; Azure view: probe health drops after 1–3 min |
| 7 | Check that the browser session is still valid | Refresh the app | Still signed in (served by vm2) |
| 8 | Restart the app on VM1, mark `start app on vm1` | `… --scripts "systemctl start nimbus-vault"` | VM1 back in rotation after 2 good probes |
| 9 | Mark `deallocate vm1` | | |
| 10 | **VM failure**: stop the whole VM | `az vm deallocate -g rg-nimbus-vault -n vm-nimbus-1` | vm2 serves everything |
| 11 | Upload and download a file during the outage | UI | Works; SHA-256 checked with `npm run verify:live` |
| 12 | Start VM1, mark `start vm1` | `az vm start -g rg-nimbus-vault -n vm-nimbus-1` | Returns after boot + app start |
| 13 | Stop the script (Ctrl+C) | | Report written |
| 14 | Copy the report into this file; add screenshots | | |

Use **deallocate** (not delete) so the VM keeps its disk and identity.

## Results (fill from `evidence/failover-*/report.md`)

| Metric | Application failure (step 5) | VM failure (step 10) |
|---|---|---|
| Requests sent | | |
| Failed requests | | |
| Longest error window (s) | | |
| Time until 100 % success again (s) | | |
| p95 latency during the event (ms) | | |
| Sessions preserved? | | |

Timeline: `evidence/failover-…/timeline.svg`.

## How to interpret

- **Errors are expected** in the window between the failure and the probe noticing it (up to about 10 s), because the LB keeps sending new connections to the failed VM until 2 probes fail.
- A planned stop (`systemctl stop`) should show **few or no errors**, because the app drains first: ready returns 503, and the VM waits 12 s before exiting.
- A sudden stop (deallocate) shows the full detection window.
- The script counts only what happened; it never interpolates or smooths.
