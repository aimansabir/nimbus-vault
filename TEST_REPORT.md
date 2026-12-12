# Test report: Nimbus Vault platform

**Date:** 2026-12-11. **Environment:** Windows 11, Node.js 24.22.1, npm 11.19.1, Azurite 3.38.0, Playwright 1.65.2 (headless Edge). **Branch:** `feature/enterprise-platform`.

## Summary by suite

| Suite | Command | Runs against | Tests | Passed | Failed | Skipped |
|---|---|---|---:|---:|---:|---:|
| Syntax | `npm run check` | every `.js` file | 111 files | 111 | 0 | 0 |
| Unit | `npm run test:unit` | pure functions | 61 | 61 | 0 | 0 |
| Mock | `npm run test:mock` | real HTTP server + in-memory **fake** storage and state | 129 | 129 | 0 | 0 |
| Emulator | `npm run test:emulator` | real HTTP server + **Azurite** (Blob, Queue, **Table**) | 24 | 24 | 0 | 0 |
| Browser (e2e) | `npm run test:e2e` | headless Edge → app → fake storage; 3 viewports | 20 | 20 | 0 | 0 |
| **Live Azure** | `LIVE_AZURE_TESTS=1 npm run test:live` | **real Azure** (core profile, East Asia) | 12 | 12 | 0 | 0 (2026-12-11) |
| **Infra** | PowerShell parser on `infra/scripts/*.ps1` | syntax only | 6 files | 6 | 0 | 0 |
| **Infra** | `az bicep build` / `what-if` | Bicep, Azure Resource Manager | 7 files / 2 previews | 7 / 2 | 0 | compiled; what-if core 23 and all modules 54 resources (2026-12-11) |
| **Total executed** | | | **246** | **246** | **0** | |

Node's runner counts grouping tests as well as the tests inside them.

**Status of Azure-dependent work:** the **core** profile was deployed on 2026-12-11 and the Task 4 storage features are **Live Azure tested**: 12/12 live tests (`evidence/live/live-tests-2026-12-11.md`) and 11/11 end-to-end checks (`evidence/live/verify-2026-12-11T12-57-06-792Z.md`), with the app on a laptop and signed in through Entra ID, so no account key was used. The first live run failed 1 test because the **test** expected the wrong file name (it left out the timestamp prefix); the test was fixed. Everything that needs the ha/security/dr/private profiles is still Blocked. See [REQUIREMENTS_CHECKLIST.md](REQUIREMENTS_CHECKLIST.md).

## Summary by concern

The brief asks for separate counts per concern. These are views across the suites above (a test can appear in more than one); each count is the number of tests in the listed files.

| Concern | Where | Tests |
|---|---|---:|
| **Security** | `api-auth` (16), `api-access` (28: ownership, roles, suspension, restriction, SOAR), `malware-pipeline` (13), `security-helpers` (6), `entra-and-proxy` (12: Entra callback with a **fake** Entra client: tenant, nonce, state, suspended, admin bootstrap; Profile B links), e2e XSS + role checks | 75 + e2e |
| **HA** | `api-access`: two instances share sessions, CSRF, logout, decisions; instance registry; drain → ready 503; `/api/instance`. `azurite`: second instance through real Table + Blob | 6 mock subtests + 1 emulator |
| **DR** | `recovery-mode` (9: replica SHA-256 match/mismatch, read-only mode, shared switch, admin-only), `api-recovery` (14: undelete, versions, restore) | 23 |
| **Serverless** | `functions-worker` (7: handlers, idempotency, worker config, playbook message format) | 7 |
| **Benchmarks/failover tooling** | `measure` (5: CSV, percentiles, failover analysis) | 5 |

## What each kind of test proves, and what it does not

- **Unit:** logic in isolation (SAS parameters, names, signatures, config validation, permissions, lockout, measurement maths).
- **Mock:** the HTTP API end to end with fakes that follow Azure's semantics (versioning, soft delete, conditional writes, ETags). It does **not** prove Azure behaves that way.
- **Emulator:** the real Azure REST protocols via Azurite, including real SAS signature validation and **Table storage for shared state across two app instances**. Azurite has no soft delete, Defender, Event Grid or object replication.
- **e2e:** real browser flows, all 10 pages × 3 viewports, XSS resistance, role-filtered navigation, no horizontal overflow.
- **Hand-written events:** Defender scan results and Sentinel/Logic App messages are built by hand from the documented schemas. They test **our handling only**.
- **Live:** 12 / 12 passed against real Azure Blob Storage (2026-12-11).

## Bugs found by the tests during this phase

| Bug | Found by | Fix |
|---|---|---|
| Suspended users still passed `can()` | `platform-logic` | Status check in `can()` |
| Scan record stored under the display name | `malware-pipeline` | Use the blob path |
| Processing/scan records saved the blob ETag in the reserved `etag` field → processing never idempotent; on Table storage the value was dropped | `functions-worker` | Field renamed `blobEtag` |
| Benchmark uploaded rejected files and still reported timings and integrity | Manual review of its first output | Valid payloads; failures excluded and counted |
| e2e selector matched rows in two tables | e2e | Scoped selector |
| Test client kept only one cookie (clearing the OIDC cookie dropped the session) | `entra-and-proxy` | Cookie jar in the test helper (test-only) |

## Local benchmark (NOT Azure)

`evidence/benchmark-2026-12-10T22-23-59-954Z/`: 5 runs per size against the local app with Azurite.

- **Results:** 0 failures; downloads byte-identical; median upload 10 ms (64 KB), 27 ms (1 MB), 73 ms (4 MB).
- These numbers measure a laptop and an emulator. They **say nothing about Azure performance**. Rerun `scripts/benchmark.js` against the deployment for real numbers.

## Dependency audit

| Command | Result |
|---|---|
| `npm audit --omit=dev` (deployed code) | **0 vulnerabilities** |
| `npm audit` (incl. dev tools) | 7 moderate, all inside **Azurite** (dev-only emulator). The suggested fix is a breaking downgrade and was deliberately **not** applied; Azurite is never deployed |

## How to reproduce

```powershell
npm install
```

```powershell
npm test
```

```powershell
npm run test:e2e
```

`npm test` runs unit, mock and emulator; it starts Azurite automatically. For the live suite, see AZURE_SETUP.md, then run `$env:LIVE_AZURE_TESTS="1"; npm run test:live`.
