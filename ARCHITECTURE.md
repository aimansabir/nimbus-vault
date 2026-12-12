# Architecture

## Overview (security profile, the full demo)

```mermaid
flowchart TB
  U[User browser] -->|HTTPS 443| PIP[Public IP]
  PIP --> LB[Azure Standard Load Balancer<br/>probe: GET /health/ready every 5 s]
  subgraph VNet 10.20.0.0/16
    subgraph snet-app [snet-app · NSG: 80/443 in, no SSH]
      VM1[vm-nimbus-1 · zone 1<br/>Nginx TLS → Node app]
      VM2[vm-nimbus-2 · zone 2<br/>Nginx TLS → Node app]
    end
    PE[Private endpoints<br/>private profile only]
  end
  LB --> VM1 & VM2
  VM1 & VM2 -->|managed identity| ST
  subgraph ST [Storage account]
    IN[(incoming)] --> UP[(uploads)]
    IN --> Q[(quarantine)]
    T[(Tables: sessions, users,<br/>instances, scans, SOAR…)]
    QU[[Queue: soar-actions]]
  end
  U -.->|read-only SAS, 15 min| UP
  DEF[Defender for Storage<br/>on-upload scan] -->|scan result| EG[Event Grid topic]
  IN -.-> DEF
  EG --> FN[Azure Functions<br/>onScanResult / onBlobCreated]
  FN --> ST
  VM1 & VM2 -->|security events| DCR[Logs Ingestion DCR] --> LAW[(Log Analytics)]
  ST -->|diagnostic logs| LAW
  LAW --> SEN[Microsoft Sentinel<br/>6 analytics rules]
  SEN -->|incident| LA[Logic App playbook]
  LA -->|restrict / suspend request| QU
  QU -->|polled by both VMs| VM1 & VM2
  UP -->|object replication| DR[(Secondary account<br/>uploads-replica, other region)]
  KV[Key Vault] -->|secrets, TLS cert| VM1 & VM2
```

## Components

| Component | Role | Why this choice |
|---|---|---|
| 2 × Ubuntu 24.04 VM (B2ats_v2) | Run Nginx + Node app (systemd) | The brief requires VMs. B2ats_v2 is the smallest burstable size the team's subscription may use. Zones 1/2 survive a datacentre failure |
| Standard Load Balancer | Spreads TCP connections, removes unhealthy VMs | The Basic SKU is retired; Standard supports zones and outbound rules |
| Nginx | TLS termination, HTTP→HTTPS redirect, upload size limit | The LB works at layer 4, so TLS ends on each VM |
| Storage account | Files (Blob), shared state (Table), SOAR queue | One account, managed identity, no extra database cost |
| Azure Table storage | Sessions, users, roles, instances, scan/processing records | Both VMs share state; ETag concurrency prevents lost updates |
| Key Vault | Session secret, Entra client secret, TLS certificate | Secrets never in app settings or the repo |
| Defender for Storage | On-upload malware scanning | Microsoft's scanner; results via Event Grid |
| Functions (Flex Consumption) | Scan-result handling and post-scan processing | Event-driven; pay per execution |
| Log Analytics + Sentinel | Central logs, detection rules, incidents | SIEM required by the brief |
| Logic Apps | SOAR playbook | Native Sentinel integration, managed identity |
| Secondary storage account | Object replication target (DR) | Read-only recovery copy in another region |

## Request flows

### Upload (scanning on)

```mermaid
sequenceDiagram
  participant B as Browser
  participant A as App (VM1 or VM2)
  participant I as incoming
  participant D as Defender
  participant F as Function
  participant U as uploads
  B->>A: POST /api/upload (cookie + CSRF)
  A->>A: auth, role, extension + signature check
  A->>I: write users/<owner>/<name> (create-only)
  A->>A: scan record "pending" (Table)
  A-->>B: 201 status "pending-scan"
  D->>I: scan on upload
  D->>F: MalwareScanningResult (Event Grid)
  alt clean
    F->>U: copy pinned to source ETag, metadata nvscan=clean
    F->>I: delete source (If-Match ETag)
  else malicious
    F->>F: copy to quarantine, delete source, event malware.detected
  end
  F->>U: (BlobCreated) SHA-256, metadata, duplicates
```

### Download

The app checks ownership and role, then signs a **user delegation SAS** with its managed identity. The link is read-only, for one blob, HTTPS-only, and valid for 15 minutes. In Profile B (private networking) the app streams the file itself, because the browser cannot reach the storage account.

### Automated response

Sentinel rule → incident → Logic App → queue message `{action:"restrict"|"suspend"}` → both VMs poll the queue → `restrict` applied at once, `suspend` waits for an admin's approval in the UI → change written to the shared `nvusers` table → every VM sees it within about 3 s (session cache).

## Code map

| Folder | Contents |
|---|---|
| `src/` | App: `app.js` (HTTP), `services.js` (wiring), `routes/`, `identity/`, `security/`, `state/`, `infra/`, `processing/` |
| `functions/` | Azure Functions entry point plus `lib/handlers.js`. The build copies `src/` into `functions/app-src` |
| `public/` | UI (ES modules, no framework), 10 pages |
| `infra/` | Bicep: `main.bicep`, `modules/`, `parameters/`, `vm/` (cloud-init, Nginx, systemd), `scripts/` |
| `sentinel/` | KQL rules, playbook definition |
| `scripts/` | Failover, benchmark, DR drill, live verification, build helpers |
| `test/` | unit, mock, emulator, e2e, live |
