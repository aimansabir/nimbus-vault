# Microsoft Sentinel setup

**Status:** rules and deployment written; KQL **not yet run** against a workspace (needs Azure). Event names and columns were checked against the app's code.

## What gets deployed (`security` profile)

- Log Analytics workspace `log-<prefix>`: 30-day retention, **1 GB/day cap**.
- Storage diagnostic settings: `StorageRead`, `StorageWrite`, `StorageDelete` → `StorageBlobLogs`.
- Custom table `NimbusVaultEvents_CL` + data collection endpoint/rule; the app publishes with its managed identity (Monitoring Metrics Publisher on that one DCR).
- Sentinel onboarding + 6 scheduled analytics rules (`infra/modules/sentinel.bicep`) + the automation rule that starts the playbook.

## Data sources

| Table | Written by | Contents |
|---|---|---|
| `NimbusVaultEvents_CL` | The app (both VMs) and the Functions worker | Sign-ins, uploads, downloads, links, deletes, restores, malware detections, SOAR actions, role changes |
| `StorageBlobLogs` | Azure Storage diagnostic settings | Every data-plane request, including ones that bypass the app |

## Detection rules

Each rule runs every 5 minutes over the last hour; the query's own time window decides what counts. `detectionProfile` switches thresholds: **demo** values are easy to trigger in a presentation, **realistic** values are a starting point to tune after a week of baseline data.

| Rule (file in `sentinel/rules/`) | Logic | Demo | Realistic | Severity | Response |
|---|---|---|---|---|---|
| `excessive-downloads.kql` | downloads + share links by one user | ≥ 15 / 10 min | ≥ 200 / 10 min | Medium | restrict |
| `failed-signins.kql` | failed local sign-ins from one IP | ≥ 5 / 10 min | ≥ 20 / 10 min | Medium | comment (app also locks the account at 10) |
| `mass-deletion.kql` | deletes by one user | ≥ 8 / 10 min | ≥ 50 / 10 min | High | restrict + suspension request |
| `unauthorized-storage-access.kql` | 401/403 storage requests from one IP | ≥ 10 / 15 min | ≥ 100 / 15 min | Medium | comment only (no IP blocking) |
| `unexpected-auth-method.kql` | successful AccountKey, key-signed SAS or anonymous requests | any | any | High | comment; key rotation is a human decision |
| `malware-upload-correlation.kql` | `malware.detected` joined with the upload event of the same file → uploader + IP | any | any | High | restrict + suspension request |

**Why these thresholds?**

- Demo values are about 3× what one person clicking quickly produces in the demo, so they fire on purpose and not by accident.
- Realistic values assume a student-sized deployment. For example, 200 downloads in 10 minutes is far above normal browsing but low enough to catch scripted scraping.
- `unexpected-auth-method` uses zero: the design never uses account keys, so a single use is meaningful.

## Deploy and test

1. Deploy with `.\infra\scripts\deploy.ps1 -Profile security …`.
2. Sentinel needs the **Azure Security Insights** service principal to run playbooks. Pass its object ID (`az ad sp show --id 98785600-1bb7-4fb9-b9fa-19afe2c8a360 --query id -o tsv`) as `NV_SENTINEL_SP_OBJECT_ID`, or grant it in the Portal (Sentinel → Settings → Playbook permissions).
3. Wait about 10 minutes for the first logs. Check with this query in Logs:
   ```kusto
   NimbusVaultEvents_CL | summarize count() by EventType | order by count_ desc
   ```
4. Trigger a rule, for example delete 8 test files (demo profile). An incident appears within about 5–10 minutes (scheduling plus ingestion delay).
5. In the app, open **Security Incidents** (analyst/admin). The incident and the queued response appear there.

## The app's view of incidents

The web app reads incidents through the ARM API `Microsoft.SecurityInsights/incidents` (Sentinel Reader role) and caches them for 30 s. It shows only real incidents: if Sentinel is not connected, the page says so and shows no sample data. Notes added in the app are stored in the app's own table; with `SENTINEL_WRITE_COMMENTS=true` (requires the Responder role) they are also posted to Sentinel.

## Cost control

The 1 GB/day cap stops ingestion (and charges) if something floods the logs. Sentinel is free for the first 31 days (up to 10 GB/day); after that it bills per GB on top of Log Analytics. See [COST_ESTIMATE.md](COST_ESTIMATE.md). Disable the rules or remove the solution after grading.
