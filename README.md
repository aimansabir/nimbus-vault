# Nimbus Vault: enterprise cloud storage on Azure

Nimbus Vault is a file storage platform on Microsoft Azure.
- **Users:** upload, preview, share, version and recover files.
- **Infrastructure:** two load-balanced Linux VMs with Microsoft Entra ID sign-in.
- **Malware:** every upload is scanned by Defender for Storage before anyone can open it.
- **SIEM/SOAR:** suspicious behaviour is detected by Microsoft Sentinel and contained by a Logic Apps playbook, with an administrator in the loop.
- **Recovery:** data is replicated to a second region for read-only disaster recovery.

It extends the Task 4 app (Azure Blob Storage). That baseline is preserved on branch `task4-stable` and as the `core` deployment profile.

> **Verification status:** 246 automated tests pass: 234 local (unit, mock, Azurite emulator, browser) and **12 live tests against real Azure Blob Storage**. The **core** profile is deployed (East Asia, 2026-12-11), so the Task 4 storage features are **Live Azure tested**. The VMs, malware scanning, Sentinel/SOAR and disaster-recovery profiles compile and pass Azure's `what-if` preview, but are **not deployed yet**. Every feature's honest status is in [REQUIREMENTS_CHECKLIST.md](REQUIREMENTS_CHECKLIST.md), and the gaps are in [KNOWN_LIMITATIONS.md](KNOWN_LIMITATIONS.md).

```mermaid
flowchart LR
  U[Browser] -->|HTTPS| LB[Standard Load Balancer]
  LB --> V1[VM1 zone 1] & V2[VM2 zone 2]
  V1 & V2 -->|managed identity| ST[(Storage: incoming → uploads / quarantine,<br/>shared state tables, SOAR queue)]
  U -.->|15-min read-only SAS| ST
  ST -->|scan| DEF[Defender] --> EG[Event Grid] --> FN[Functions]
  V1 & V2 --> LAW[(Log Analytics)] --> SEN[Sentinel] --> LA[Logic App] -->|queue| V1 & V2
  ST -->|object replication| DR[(Replica, 2nd region)]
```

More detail: [ARCHITECTURE.md](ARCHITECTURE.md).

## Run it locally (no Azure account needed)

You need **Node.js 22+**. Use two terminals in this folder.

```powershell
npm install
```

```powershell
npm run azurite
```

In the second terminal:

```powershell
Copy-Item .env.azurite.example .env
```

```powershell
npm start
```

Open http://localhost:3000 and sign in with the development account named in `.env.azurite.example`. Its plain-text password is refused when `NODE_ENV=production`.

## Tests

```powershell
npm test
```

```powershell
npm run test:e2e
```

`npm test` runs unit, mock and Azurite emulator tests; `test:e2e` runs the browser suite at three screen sizes. With Azure configured, `$env:LIVE_AZURE_TESTS="1"; npm run test:live` runs the live suite. Results: [TEST_REPORT.md](TEST_REPORT.md).

## Deploy to Azure

Read [COST_ESTIMATE.md](COST_ESTIMATE.md) first: the full stack costs about **$0.07 per hour** while deployed.

```powershell
az login
```

```powershell
.\infra\scripts\what-if.ps1 -Profile ha -ResourceGroup rg-nimbus-vault
```

```powershell
.\infra\scripts\deploy.ps1 -Profile ha -ResourceGroup rg-nimbus-vault
```

| Profile | Adds |
|---|---|
| `core` | Task 4 storage account, identity, Key Vault, monitoring |
| `ha` | 2 VMs + Standard Load Balancer |
| `security` | Defender, Event Grid, Functions, Sentinel, Logic App |
| `dr` | Second-region replica |
| `private` | Private endpoints (Profile B) |

Full guide: [INFRASTRUCTURE_DEPLOYMENT.md](INFRASTRUCTURE_DEPLOYMENT.md). Remove everything with `.\infra\scripts\cleanup.ps1`.

## Configuration (most important settings)

| Setting | Values | Meaning |
|---|---|---|
| `AUTH_MODE` | `local` · `entra` · `easyauth` | Sign-in method (`local` on the VMs unless an Entra app registration is configured) |
| `STATE_STORE` | `memory` · `table` | Shared sessions/state (`table` for more than one instance) |
| `SCAN_MODE` | `off` · `defender` | Malware scanning pipeline |
| `PROCESSING_MODE` | `off` · `inline` · `function` | Post-scan processing |
| `DOWNLOAD_MODE` | `sas` · `proxy` | Profile A (direct SAS) or B (streamed by the app) |
| `SOAR_QUEUE` | queue name | Enables the automated-response worker |
| `SECONDARY_ACCOUNT_URL` | blob endpoint | Enables replica checks and recovery mode |

On Azure the VMs get these from Bicep; secrets come from Key Vault. Locally, see `.env.example`. The app refuses to start on an invalid configuration and lists every problem.

## Documentation

| Topic | Document |
|---|---|
| Baseline and status | [TECHNICAL_STATUS](TECHNICAL_STATUS.md) · [VIVA_GUIDE](VIVA_GUIDE.md) · [LIVE_STATUS](LIVE_STATUS.md) · [BASELINE_AUDIT](BASELINE_AUDIT.md) · [REQUIREMENTS_CHECKLIST](REQUIREMENTS_CHECKLIST.md) · [KNOWN_LIMITATIONS](KNOWN_LIMITATIONS.md) |
| Design | [ARCHITECTURE](ARCHITECTURE.md) · [HIGH_AVAILABILITY](HIGH_AVAILABILITY.md) · [IDENTITY_AND_ACCESS](IDENTITY_AND_ACCESS.md) · [SECURITY](SECURITY.md) |
| Security operations | [MALWARE_PROTECTION](MALWARE_PROTECTION.md) · [SENTINEL_SETUP](SENTINEL_SETUP.md) · [SOAR_PLAYBOOKS](SOAR_PLAYBOOKS.md) |
| Reliability | [DISASTER_RECOVERY](DISASTER_RECOVERY.md) · [FAILOVER_TEST_REPORT](FAILOVER_TEST_REPORT.md) · [SERVERLESS_PROCESSING](SERVERLESS_PROCESSING.md) |
| Azure | [AZURE_SETUP](AZURE_SETUP.md) (manual, Task 4) · [INFRASTRUCTURE_DEPLOYMENT](INFRASTRUCTURE_DEPLOYMENT.md) · [COST_ESTIMATE](COST_ESTIMATE.md) |
| Quality and team | [TEST_REPORT](TEST_REPORT.md) · [UI_UX_REVIEW](UI_UX_REVIEW.md) · [CONTRIBUTION_MATRIX](CONTRIBUTION_MATRIX.md) · [DEMO_GUIDE](DEMO_GUIDE.md) |

## Project layout

```
src/        app (routes, identity, security, state, infra, processing)
public/     UI: 10 pages, ES modules, light/dark, responsive
functions/  Azure Functions worker (reuses src/)
infra/      Bicep modules, parameter profiles, VM bootstrap, PowerShell scripts
sentinel/   KQL detection rules, SOAR playbook
scripts/    failover test, benchmark, DR drill, live verification
test/       unit · mock · emulator · e2e · live
evidence/   screenshots, benchmark/failover/DR outputs (local runs are labelled)
```
