# Cost estimate

> **ESTIMATE ONLY. This is not Azure billing data.**
> Prices are pay-as-you-go list prices for **East US** in USD, from Microsoft's public [Retail Prices API](https://prices.azure.com/api/retail/prices), fetched on **2026-12-10/11**. Your actual bill depends on region, currency, usage, free grants, taxes and your subscription offer. For real costs, check **Cost Management** in the Azure Portal. The app's Monitoring page labels its storage figure as an estimate for the same reason.

## Actual cost so far (Azure Cost Management, queried 2026-12-12)

ACTUAL billing data for `rg-nimbus-vault`, from the Cost Management Query API (`ActualCost`, grouped by service):

| Day | Service | Actual cost (USD) |
|---|---|---|
| 2026-12-11 | Key Vault | 0.0189 |
| 2026-12-11 | Virtual Network (public IP) | 0.0095 |
| 2026-12-11 | Storage | 0.0092 |
| 2026-12-11 | Logic Apps | 0.0020 |
| 2026-12-11 | Defender for Cloud | 0.0003 |
| 2026-12-11 | App Service (Functions), Bandwidth, Event Grid, Load Balancer, Log Analytics | 0.0000 |
| | **Total reported so far** | **≈ $0.04** |

**This is incomplete, not a low bill:** the two VMs do not appear yet, and the load balancer shows $0.00.
Azure Cost Management publishes usage 8-48 hours late, so the real figure for these days will be higher -
see the estimate below. Re-run the query after the demo to replace this table with complete numbers.

## Measured usage that drives cost (2026-12-11/12)

| What | Measured | Source |
|---|---|---|
| Log Analytics billable ingestion | ≈ 0.026 GB/day (StorageBlobLogs 0.021, AzureMetrics 0.003, App Insights 0.002) | `Usage` table in `log-nimbus` |
| Log Analytics daily cap | 1 GB/day (cost guard) | workspace setting |
| Defender for Cloud, subscription plan | Free (malware scanning is enabled on the core storage account only) | `az security pricing show` |
| VM CPU under 249 req/s | ≈ 11 % on one VM, 6-8 % each with two; CPU credits not used | `evidence/perf-2026-12-11T22-47-14-782Z/analysis.md` |

## Deployed now (security profile, East Asia) - itemised ESTIMATE per day

ESTIMATE from East Asia list prices (Retail Prices API, 2026-12-12) x the resources actually deployed:

| Resource | Unit price | Per day |
|---|---|---|
| 2 x VM Standard_B2ats_v2 (Linux) | $0.0131 / h each | $0.63 |
| Standard Load Balancer (<= 5 rules) | $0.025 / h | $0.60 |
| Standard public IP | $0.005 / h | $0.12 |
| 2 x OS disk Standard HDD S4 (30 GB) | $1.536 / month each | $0.10 |
| Defender for Storage on the core account | ≈ $10 / account / month + $0.15 / GB scanned | $0.33 |
| Log Analytics ingestion (0.026 GB/day measured) | $4.03 / GB after 5 GB/month free | $0.00-0.10 |
| Sentinel analysis (same 0.026 GB/day) | $7.13 / GB (free during the 31-day trial) | $0.00-0.19 |
| Blob storage, Key Vault, Event Grid, Functions (Flex), Logic App | per operation / free grants | ≈ $0.05 |
| **Total** | | **≈ $1.85-2.10 / day (≈ $56-64 / month)** |

Well under the agreed ceiling of $20/day. Stopping (deallocating) both VMs removes ~$0.63/day; the load
balancer and public IP are billed while they exist, even with the VMs stopped.

## Your subscription: Azure for Students, East Asia

Your subscription's policy allows only five regions (Austria East, East Asia, UAE North, India South Central, Poland Central), and most VM sizes are blocked in them. Checked on 2026-12-11 with `az vm list-skus`, East Asia is the one allowed region that offers both a small VM size (`Standard_B2ats_v2`, all 3 zones) and Flex Consumption Functions. The templates therefore default to **East Asia**, with the disaster-recovery replica in **Austria East**. Quota: 6 regional vCPUs, and the 2 VMs use 4.

East Asia list prices that differ from the East US table below (Retail Prices API, 2026-12-11):

| Resource | East Asia | East US |
|---|---|---|
| VM Standard_B2ats_v2 (Linux) | $0.0131 / hour | $0.0094 / hour |
| Blob Hot LRS | $0.024 / GB-month | $0.0208 |
| Log Analytics ingestion | $4.03 / GB (first 5 GB/month free) | $2.30 |
| Sentinel pay-as-you-go | $7.13 / GB (31-day trial free) | $4.30 |
| Disk S4, public IP, Defender for Storage | same as East US | |
| Load Balancer, private endpoint | not returned for East Asia; East US figure used | |

**Estimated cost while deployed in East Asia** (ESTIMATE, not billing data):

| Profile | Per hour | 24/7 for a month |
|---|---|---|
| core | ≈ $0 (storage, Key Vault operations, logs within free grants) | ≈ $0.20–2.50 |
| ha | ≈ $0.06 | ≈ $45–47 |
| security | ≈ $0.07 | ≈ $55–57 |
| dr | ≈ $0.07 | ≈ $55–58 |
| private | ≈ $0.10 | ≈ $79–81 |

The short-window plan further down costs about 10–15% more in East Asia than in East US, so roughly **$9–14** of your student credit. The East US tables below are kept as the original reference.

## Unit prices used (East US reference)

| Resource | Unit price | Source meter |
|---|---|---|
| VM Standard_B1s (Linux) | $0.0104 / hour | Virtual Machines B1s |
| (alternative) Standard_B2ats_v2 | $0.0094 / hour | Virtual Machines B2ats v2 |
| OS disk Standard HDD S4 (32 GB) | $1.536 / month | S4 LRS Disk |
| Standard Load Balancer | $0.025 / hour (first 5 rules) | Load Balancer; per-GB data processed not fetched, negligible at demo volume |
| Standard public IP | $0.005 / hour | Public IP |
| Blob storage LRS Hot / Cool / Cold / Archive | $0.0208 / $0.0152 / $0.0036 / $0.00099 per GB-month | Data Stored (first tier) |
| Table storage | $0.045 / GB-month | Tables |
| Key Vault operations | $0.03 / 10,000 | Key Vault Standard Operations |
| Key Vault certificate renewal | $3 / renewal request | Certificate Renewal Request (only if `nv-tls` auto-renews; validity 3 months) |
| Defender for Storage | $0.0134 / hour per account + $0.15 / GB scanned | Defender for Storage |
| Log Analytics | $2.30 / GB ingested | Analytics Logs |
| Microsoft Sentinel | $4.30 / GB (31-day free trial, up to 10 GB/day) | Sentinel |
| Private endpoint | $0.01 / hour each | Private Link |
| Private DNS zone | $0.50 / zone-month | Azure DNS Private Zone |
| Event Grid | first 100,000 operations/month free | Event Grid |
| Logic Apps (Consumption) | first 4,000 actions free | Logic Apps |
| Functions (Flex Consumption) | free monthly grant | Functions |

## Per resource: 24/7 for a month (730 h)

| Profile adds | Resource | Monthly (estimate) |
|---|---|---|
| core | Storage (≈1 GB Hot, transactions, tables) | ≈ $0.10–0.50 |
| core | Key Vault (operations) | < $0.10 |
| core | Log Analytics + App Insights (≈0.5 GB) | ≈ $1.15 |
| ha | 2 × B1s VM | $15.18 |
| ha | 2 × S4 OS disk | $3.07 |
| ha | Standard Load Balancer | $18.25 |
| ha | Standard public IP | $3.65 |
| security | Defender for Storage (1 account, ≈1 GB scanned) | $9.93 |
| security | Sentinel (≈0.5 GB, after the trial) | ≈ $2.15 (trial: $0) |
| security | Functions, Event Grid, Logic Apps | ≈ $0 (within free grants) |
| dr | Secondary storage account + replication traffic | < $0.50 |
| private | 3 private endpoints | $21.90 |
| private | 3 private DNS zones | $1.50 |

| Profile (cumulative, 24/7) | Monthly estimate |
|---|---|
| core | ≈ $1–2 |
| ha | ≈ $41–42 |
| security | ≈ $51–54 |
| dr | ≈ $52–55 |
| private | ≈ $75–78 |

**Running everything 24/7 would exceed the $10–20 target.** The plan below keeps the project inside it.

## Plan for a $10–20 total

| Phase | Profile | Hours | Estimate |
|---|---|---|---|
| Task 4 live verification (storage only, can stay up) | core | ~1 month | ≈ $1–2 |
| HA + failover testing (2 sessions) | ha | 2 × 6 h | ≈ $0.70 |
| Security, SOAR, EICAR testing | security | 2 × 8 h | ≈ $1.40 |
| DR drill | dr | 4 h | ≈ $0.30 |
| Profile B check (optional) | private | 3 h | ≈ $0.30 |
| Rehearsal + demo day | security/dr | 48 h | ≈ $4.00 |
| **Total** | | | **≈ $8–12** (excluding any Key Vault renewal and data beyond the assumptions) |

Rule of thumb for the full HA + security stack: **≈ $0.07 per hour** while deployed. Each hour with private endpoints adds about $0.03.

### Cost controls built in

- Smallest VM size by default; no NAT gateway (the LB outbound rule is used instead); no Bastion (Run Command instead).
- Log Analytics **daily cap of 1 GB**; 30-day retention.
- Defender scanning cap: 5 GB/month per account.
- Lifecycle rules move old blobs to Cool/Cold.
- `cleanup.ps1 -DeallocateOnly` stops VM compute charges. The load balancer, public IP and disks keep billing about $0.03/h, so **delete the resource group** when a phase ends (`cleanup.ps1`, after downloading evidence).
- Set a **budget alert** first: Portal → Cost Management → Budgets → $20 with e-mail alerts at 50/80/100 %.

## Student credit

Azure for Students gives $100 of credit and needs no card. The plan above uses roughly a tenth of it, so all three team members can each run their part on their own subscription.
