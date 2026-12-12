# Baseline audit: Nimbus Vault v2 (Task 4)

**Audited version:** commit `f2fb799`, tagged `v2-task4-baseline`, preserved on branch `task4-stable`.
**Date:** 2026-12-10. **Method:** code read-through, full local test run, and a check of every brief requirement against the code.

The baseline stays available. `git checkout task4-stable` gives back the exact Task 4 app, and its deployment profile (`core`) still works.

## 1. Working functionality (verified locally)

| Area | What works | Evidence |
|---|---|---|
| Upload | Drag-and-drop or picker, 5 files × 5 MB, extension allow-list, file-signature sniffing, atomic "create only" writes | mock + emulator + e2e tests |
| Private container | Anonymous access refused; the browser never sees the account key | emulator test: anonymous GET gives 403/409 |
| SAS | Read-only, single-blob, HTTPS-only, 15-minute links; correct filename header | unit + emulator (real signature checks in Azurite) |
| Versioning | List, download and restore earlier versions | mock + emulator |
| Delete/recover | Soft delete or versioning recovery, "Recently deleted" list | mock (Azurite has no soft delete) |
| Access tiers | Hot/Cool/Cold/Archive with rehydration rules | mock + emulator |
| Activity log | Append-blob audit trail | emulator |
| Monitoring | Azure Monitor metrics page (needs `AZURE_STORAGE_RESOURCE_ID`) | mock only |

**Test results at baseline:** 145 passed, 0 failed (unit 45, mock 60, emulator 23, e2e 17). The live Azure suite was **skipped**: no Azure account was available then.

## 2. Defects and gaps found

| # | Finding | Why it matters for this project | Fixed in |
|---|---|---|---|
| D1 | Logout revocation was an in-memory `Map` | With 2 VMs, logging out on VM1 did not log you out on VM2 | `43ac103`: server-side sessions in Azure Table storage |
| D2 | Rate limits were per process | Two VMs double the allowed attempts | `43ac103`: login lockout is stored in shared state |
| D3 | One shared namespace: every user saw every file | No ownership, no roles | `43ac103`: `users/<ownerKey>/…` paths and User/Analyst/Admin roles enforced on the server |
| D4 | One local account only; Entra ID only via App Service Easy Auth | Easy Auth does not exist on VMs | `43ac103`: Entra ID OIDC with PKCE inside the app |
| D5 | `/healthz` mixed liveness and readiness | A load balancer needs "ready to serve" separately from "process alive" | `43ac103`: `/health/live`, `/health/ready`, `/api/instance` |
| D6 | Uploads went straight into `uploads` | No place for "Pending Scan" | `43ac103`: `incoming` → scan → `uploads` / `quarantine` |
| D7 | Never run against real Azure | The brief says Task 4 is not complete until it has been verified on Azure | **Open**: needs your Azure login (KNOWN_LIMITATIONS.md) |

Defects found **during** this phase, in new code, and fixed with regression tests:

- `can()` ignored suspended accounts (`platform-logic.test.js`).
- Malware scan records were saved under the display name instead of the blob path (`malware-pipeline.test.js`).
- The processing and scan records stored the blob ETag in a field called `etag`. Table Storage reserves that name for the row's own ETag, so processing was never idempotent (`functions-worker.test.js`).
- The benchmark uploaded files the app rejects and still printed timings (commit `6432d26`).

## 3. Baseline architecture

```mermaid
flowchart LR
  B[Browser] -- session cookie + CSRF --> A[Node/Express app<br/>App Service or PC]
  A -- Shared Key or Entra ID --> S[(Blob container 'uploads')]
  B -- short-lived read-only SAS --> S
  A -- append blob --> L[(activity log)]
  A -. metrics .-> M[Azure Monitor]
```

## 4. Security review at baseline

- **Good:** no key in the browser; CSRF on every write; Helmet CSP; scrypt password hashes; the SAS signature is never logged; XSS-safe rendering (e2e test with a malicious file name).
- **Weak:** the D1–D4 items above; Shared Key auth used locally; no malware scanning; no central security logging.

## 5. Requirements that need Azure

Live SAS behaviour, soft delete (Azurite does not implement it), version-specific SAS, Azure Monitor metrics, Defender scanning, Sentinel, the load balancer, object replication. All are listed with their status in [REQUIREMENTS_CHECKLIST.md](REQUIREMENTS_CHECKLIST.md).
