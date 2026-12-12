# Nimbus Vault - architecture explanation and viva question bank

For all three team members. Every number here comes from our own deployment or evidence files
(`TECHNICAL_STATUS.md` says which). If an examiner asks about something we did not deploy, say so plainly:
"designed, not deployed" is a good answer; pretending is not.

---

## Part 1 - The architecture in five minutes

### 1.1 One sentence
Nimbus Vault is a private file-storage web application on Azure: two Linux VMs behind a Standard Load Balancer
run the app, Azure Blob Storage holds the files, Azure Table Storage holds shared state, every upload is scanned by
Microsoft Defender, and Microsoft Sentinel watches the logs and triggers an automated (but human-approved)
response through a Logic App.

### 1.2 The picture (say it in this order)

```
Browser ──HTTPS──> Public IP + DNS name ──> Standard Load Balancer (probe /health/ready every 5 s)
                                              │                  │
                                        vm-nimbus-1        vm-nimbus-2      (same zone, no public IPs,
                                        nginx (TLS) ->      nginx (TLS) ->    NSG: 443/80 in, probe in,
                                        Node/Express        Node/Express      everything else denied)
                                              │  managed identity id-nimbus-app (no keys)
        ┌─────────────────────────────────────┼──────────────────────────────────────────┐
   Blob Storage                         Table Storage                     Key Vault
   uploads / quarantine / deploy        sessions, users, scans,           admin password hash,
   versioning + soft delete 14 d        instances, SOAR actions           session secret, TLS cert
        │                                                                     
   Defender for Storage (scan on upload) ──> Event Grid ──> Azure Functions (Flex) ──> release or quarantine + SHA-256
        │
   StorageBlobLogs + app security events (Logs Ingestion API) ──> Log Analytics ──> Microsoft Sentinel (6 rules)
                                                                                   │ automation rule
                                                                   Logic App (playbook) ──> Storage queue ──> app:
                                                                   restrict now, suspension only after admin approval
```

### 1.3 Four flows to be able to draw

1. **Upload.** Browser → load balancer → one VM → nginx → app streams the file into the `uploads` container under
   `users/<hash>/` (the owner's prefix). The file is marked "pending". Defender scans it on upload and publishes the
   result to Event Grid; the Function `onScanResult` marks it clean (released, ~30 s) or moves it to `quarantine`.
   A second Function computes the SHA-256 for integrity.
2. **Download.** The app checks the user owns the file, then asks Blob Storage for a **user delegation key** with its
   managed identity and signs a **read-only, HTTPS-only, 15-minute SAS** for that one blob. The browser downloads
   **directly from Blob Storage** - file bytes never pass through the VMs.
3. **Failover.** The load balancer probes `/health/ready` on each VM every 5 s; after 2 failures it stops sending new
   connections there. Sessions are in Table Storage, so the other VM accepts the same cookie. Measured: longest
   outage 2.0 s (4 req/s); under 249 req/s, 88 failed requests in 5.8 s, then none.
4. **Threat response.** Storage logs and the app's own security events reach Log Analytics. A Sentinel rule (every
   5 min over the last hour) raises an incident → automation rule → Logic App → message in the `soar-actions`
   queue → the app **restricts** the account (no new links, no file changes) immediately, and for High severity
   records a **suspension request** that an administrator must approve.

---

## Part 2 - Every service: what, why, how configured, trade-off

| Service | What it does here | Key configuration | Why this choice | Trade-off / limitation |
|---|---|---|---|---|
| **Blob Storage** (`stnimbusza72kel7m7`) | Stores files | StorageV2, Standard LRS, Hot; private containers; TLS 1.2 minimum; HTTPS only; public blob access off; versioning on; soft delete 14 days (containers 7) | Cheapest durable object store; versioning + soft delete give recovery without backups | LRS = 3 copies in one datacentre; a region loss needs the DR replica (not deployed). Shared-key access still enabled |
| **Table Storage** | Shared state: sessions, users, scan records, instances, SOAR actions | 10 tables (`nvsessions`, `nvusers`, …); ETag optimistic concurrency | Both VMs must share sessions and decisions; tables are cheap and need no server | Eventually simple: no joins/transactions across partitions |
| **Queue Storage** (`soar-actions`) | Decouples the playbook from the app | Playbook may only *send*; app may only *process* | The Logic App never calls the app over the internet - no public admin endpoint | App must poll; a few seconds of delay |
| **Virtual Machines** (2 x Standard_B2ats_v2) | Run nginx + Node.js | No public IP; managed identity `id-nimbus-app`; config pushed with Run Command | Full control, clear HA story for the course; burstable size is cheap | We patch the OS ourselves; both in zone 1 |
| **Standard Load Balancer** | Spreads connections, removes unhealthy VMs | Static public IP with DNS label; rules 80/443; probe HTTP `/health/ready`, 5 s, threshold 2; outbound rule for VM egress | Layer-4, cheap, zone-aware, works with any app | No TLS termination or path routing (that would be Application Gateway, ~10x the cost) |
| **NSG** (`nsg-nimbus-app`) | Firewall for the VM subnet | Allow 443 and 80 from Internet, probe from `AzureLoadBalancer`, deny everything else (no SSH) | Smallest attack surface; admin access via Run Command, which is audited | No interactive SSH for debugging |
| **Key Vault** | Secrets: admin password **hash**, session secret, TLS certificate | RBAC; app identity = Key Vault Secrets User | Nothing secret in code, Bicep, cloud-init or outputs | Secret change needs a VM config push |
| **Managed identities** | `id-nimbus-app` (VMs), `id-nimbus-func` (Functions), `id-nimbus-soar` (Logic App) | Each has only the roles it needs (least privilege) | No keys or connection strings to leak or rotate | Role propagation can lag minutes after deploy (we hit this) |
| **Defender for Storage** | Malware scanning on upload | Enabled on the core account only; results to Event Grid | Real scanning engine, no AV software on our VMs | ≈ $10/account/month + $0.15/GB; ~30 s delay |
| **Event Grid** | Delivers scan results and blob-created events | Custom topic `egt-nimbus-scan-results`; subscription scoped to the storage account | Push, not polling; retries built in | At-least-once: handlers must be idempotent (they check ETags) |
| **Azure Functions** (Flex Consumption, Node 22) | `onScanResult` (release / quarantine), `onBlobCreated` (processing, SHA-256) | Own identity; sends security events before returning | Serverless: pay per execution, scales to zero | Cold starts; we found events were lost when the instance froze (fixed: flush before return) |
| **Log Analytics** (`log-nimbus`) | Central log store | 30-day retention; 1 GB/day cap; StorageBlobLogs; custom table `NimbusVaultEvents_CL` via DCR | Sentinel needs it; KQL is the query language | Ingestion is billed per GB; data arrives minutes late |
| **Microsoft Sentinel** | SIEM: 6 analytics rules + automation | Rules every 5 min over 1 h, entities grouped | Industry SIEM; incidents with entities and an audit trail | 5-10 min detection delay (measured 4.2-10.1 min) |
| **Logic App** (`la-nimbus-soar`) | SOAR playbook | Triggered by the automation rule; managed identity | Low-code, built-in Sentinel connector | Per-action billing; harder to unit-test than code |
| **Application Insights / Azure Monitor** | App telemetry, VM and storage metrics | Workspace-based App Insights | Free-tier friendly; metrics for the dashboard and perf test | Metrics lag 1-3 min (we measured ~1.5 min) |
| **Bicep** | Infrastructure as code | `infra/main.bicep` + 14 modules; profiles core/ha/security/dr/private | Repeatable, reviewable deployments | VM customData cannot change after creation → config pushed by Run Command |

---

## Part 3 - Design decisions worth defending

1. **Direct download via SAS, not through the VMs.** Keeps VMs small (measured ~11 % CPU on one VM at 249 req/s) and
   uses Blob Storage's bandwidth. Risk: a link works for 15 min if forwarded → short expiry, read-only, HTTPS-only,
   one blob, and restricted users cannot create new links.
2. **User delegation SAS instead of account-key SAS.** Signed with a key obtained through Entra ID by the managed
   identity; it is tied to that identity and can be revoked by revoking the delegation keys. No account key on the VMs.
3. **Sessions in Table Storage.** Makes the two VMs interchangeable - proven when VM1 was stopped and the admin
   stayed signed in.
4. **Scan before release.** Files are "pending" until Defender says clean; a malicious file is moved to quarantine
   and never downloadable.
5. **Restriction is automatic, suspension is human.** Automatic actions must be safe if Sentinel is wrong (false
   positive): blocking new links and changes is reversible and low-impact; locking someone out needs an admin.
6. **Queue between playbook and app.** No internet-facing "suspend user" endpoint exists at all.
7. **No SSH.** NSG denies it; configuration goes through Azure Run Command (audited in the Activity Log).
8. **Local development copies are labelled, not counted.** A laptop using the same storage account shows up as
   "local development", never as a backend, and never triggers a failover event.

---

## Part 4 - Question bank (with model answers)

### Storage and data

**Q1. Why Blob Storage and not a database for files?** Objects of any size, cheap per GB, built-in versioning, soft
delete, tiers and SAS. Databases are for structured records; we keep metadata in Table Storage.

**Q2. What is a SAS and what are the risks?** A signed URL granting limited rights to a resource for a limited time.
Risk: anyone holding it can use it until it expires. Ours: read-only (`sp=r`), HTTPS-only (`spr=https`), one blob,
15 minutes, user delegation.

**Q3. User delegation SAS vs service SAS?** Service SAS is signed with the account key (whoever has the key can mint
any SAS). User delegation SAS is signed with a temporary key obtained via Entra ID by an identity that has an RBAC
role; it carries that identity's object ID (`skoid`) and needs no account key.

**Q4. How do you prevent one user reading another's file?** Files live under `users/<hash of owner>/`. Every request
goes through `authorize()` in `src/files/policy.js`; another user's path returns **404** (we do not even reveal it
exists). Links are only issued after that check.

**Q5. What happens when a user deletes a file?** Soft delete keeps it 14 days; it appears in "Recently deleted" and
can be recovered. Versions keep older content; restore copies an old version back as current.

**Q6. How do you check integrity?** A Function computes the SHA-256 of each file after it is released; the audit
script compares it with the hash computed by the client before upload. Restore and recover are checked by hashing
the downloaded content.

**Q7. Why LRS and not GRS?** Cost and the demo's scope. LRS survives disk/rack failures, not a regional outage. Our
designed answer for regions is object replication to Austria East (DR profile), not deployed.

**Q8. Is the storage account reachable from the internet?** Yes at the network level (public endpoint, network
default Allow), but every request needs authentication; anonymous access is refused (409 measured). Private
endpoints (Profile B) would remove the public endpoint - designed, not deployed.

### Identity and security

**Q9. How does the app authenticate to Azure without secrets?** A user-assigned managed identity on the VMs; the
Azure SDK gets tokens from the instance metadata endpoint. RBAC roles: Storage Blob/Table Data Contributor, Queue
Data Message Processor, Key Vault Secrets User, Monitoring Metrics Publisher, Monitoring Reader.

**Q10. Where are passwords stored?** Only as **scrypt** hashes (salted, memory-hard) in the users table; the admin's
hash is set in Key Vault. Plain passwords are never stored or logged.

**Q11. How are sessions protected?** Random session ID in a cookie named `__Host-nv_sid`: HttpOnly (no JavaScript
access), Secure, SameSite=Strict, 8-hour lifetime; state server-side in Table Storage, so sign-out revokes it on
both VMs.

**Q12. What is CSRF and how do you stop it?** A malicious site making the browser send a request with the user's
cookie. We require an `x-csrf-token` header on every state-changing request (plus SameSite=Strict). Measured: delete
without the token → 403.

**Q13. Explain your roles.** `user`: own files. `analyst`: security data and infrastructure, cannot upload or approve.
`admin`: everything, including approving suspensions and managing users. The navigation hides pages, but **the server
checks every request** - hiding is convenience, not security.

**Q14. Why not Entra ID sign-in?** Designed and coded, but the university tenant does not let students create app
registrations (`allowedToCreateApps: false`). NOT POSSIBLE ON THIS SUBSCRIPTION.

**Q15. What does the NSG allow?** 443 and 80 from the internet (80 only redirects to HTTPS), the load balancer probe,
nothing else. No SSH.

**Q16. Why is the certificate self-signed / how did you fix it?** The VMs share one certificate from Key Vault
(`nv-tls`), loaded at boot by the managed identity, so both VMs always present the same one. For a trusted
certificate, `scripts/issue-certificate.js` gets one from Let's Encrypt with an HTTP-01 challenge; because the load
balancer may send Let's Encrypt to either VM, the challenge answer is stored in shared Table Storage, and we proved
both VMs answer it. It then imports into Key Vault and a rolling update reloads nginx.

**Q17. What security headers does the app send?** Helmet: Content-Security-Policy, HSTS (also from nginx), no
`X-Powered-By`, frame and content-type protections.

### High availability and performance

**Q18. How does the load balancer decide a VM is unhealthy?** HTTP probe on port 80 `/health/ready` every 5 s;
2 consecutive failures → removed. `/health/ready` checks Blob and Table connectivity (cached 5 s).

**Q19. What did your failover test show?** VM1 stopped at 16:02:27: 383 requests, 99.478 % success, longest outage
2.0 s, the admin session survived, VM1 rejoined 27 s after start. Under heavy load (249 req/s): 88 failed requests
in 5.8 s, zero afterwards.

**Q20. Why did some requests fail at all?** Connections already open to the stopping VM were reset before the probe
removed it. Fix for planned maintenance: drain first (mark not-ready, wait for the probe) - our rolling update does
one VM at a time and waits for readiness.

**Q21. Did two VMs make it faster?** Not at our test load, and we say so. Throughput (249 req/s) and latency (p50
344 ms) were identical because one laptop's network round trip was the limit. What two VMs did: halve per-VM CPU
(~11 % → ~6-8 %) and network, and survive the loss of a VM. We did not reach one VM's capacity limit.

**Q22. What are B-series VMs and did it matter?** Burstable: cheap baseline CPU with credits for bursts. CPU credits
stayed at 257-259 during the test, so we never used burst capacity.

**Q23. What is a single point of failure left?** Region (one region), zone (both VMs in zone 1), the storage
account (LRS), and Key Vault at boot time.

**Q24. Why Load Balancer and not Application Gateway / Front Door?** Cost (Standard LB ≈ $0.60/day vs Application
Gateway many times more) and enough for our need. Trade-off: no WAF, TLS terminates on the VMs.

**Q25. How do you deploy new code without downtime?** `rolling-update.ps1`: upload the package to the `deploy`
container, then one VM at a time: Run Command → install → restart → wait for `/health/ready` → next VM.

**Q26. What is the rate limit and its weakness?** 600 API requests per 5 minutes per user, 20 failed sign-ins per
15 minutes. Counters are in memory per VM, so with two VMs the effective limit is doubled. Fix: a shared store.

### Malware pipeline and serverless

**Q27. Walk through what happens to an EICAR upload.** Stored as pending → Defender scans (~20-30 s) → result event →
Event Grid → `onScanResult` → moved to `quarantine` → `malware.detected` event → Log Analytics → Sentinel rule
"malware uploaded" → High incident (6.3 min after upload) → playbook → restrict + suspension request.

**Q28. Why EICAR?** A harmless industry-standard test string every antivirus detects. We never used real malware; the
script builds it in memory.

**Q29. Why Functions for this?** Event-driven, short work: pay only when files arrive. Flex Consumption plan.

**Q30. What bugs did you find on real Azure here?** (1) Defender's ETag has no quotes, the SDK's does - clean files
stayed "pending" forever; fixed by comparing bare values. (2) The Functions identity lacked the role to send
security events and events were lost when the instance froze - the malware rule could never fire; fixed and proven
(incident #15).

**Q31. Is Event Grid exactly-once?** No, at-least-once. Handlers are idempotent: they compare the blob ETag and skip
work already done.

### Monitoring, Sentinel and SOAR

**Q32. Name your six Sentinel rules.** Storage accessed with the account key / key SAS / anonymously; unauthorized
storage requests; repeated failed sign-ins; excessive downloads; mass deletion; malware uploaded.

**Q33. How fast are incidents?** Measured 4.2-10.1 minutes: rules run every 5 minutes, logs arrive with delay.
Sentinel is for detection and response, not instant blocking.

**Q34. How did you reduce false positives?** Excluded the app's own anonymous self-check (tagged user agent) and
Azure's platform calls from 10.0.0.0/24; stopped the app calling an API it had no permission for (it raised a
real incident).

**Q35. What does the playbook do exactly?** For each account in the incident: queue `restrict`; if severity is High,
also queue `suspend`; comment on the incident. The app applies `restrict` immediately and records `suspend` as
"awaiting approval".

**Q36. Why not suspend automatically?** A false positive would lock out an innocent user; suspension is disruptive.
Restriction is reversible and limits damage (no exfiltration via new links, no deletion) while a human decides.

**Q37. Can an analyst approve?** No - `security.approve` is admin-only; the server returns 403.

**Q38. What does "restricted" not block?** New uploads (still scanned by Defender). Deliberate: restriction stops
exfiltration and destruction.

### Infrastructure as code and operations

**Q39. What are the deployment profiles?** core (storage + Key Vault + monitoring), ha (+ 2 VMs + LB), security
(+ Defender, Functions, Event Grid, Sentinel, SOAR), dr (+ replica), private (+ private endpoints).

**Q40. Why push configuration with Run Command?** VM customData is immutable after creation; Run Command lets us
update settings without recreating VMs, one VM at a time.

**Q41. How do you know everything is healthy before the demo?** `scripts/demo-health.ps1`: 18 read-only checks (VM
power, LB reaching both VMs, TLS, Key Vault, storage privacy, Defender, Functions, Event Grid, Sentinel rules,
automation, Logic App, incidents).

**Q42. What would you do with more time / budget?** Trusted certificate auto-renewal; private endpoints and
disabling shared-key access; zone-redundant VMs (zones 1 and 2) and ZRS storage; deploy the DR replica; shared rate
limiting; Application Gateway with WAF; Entra ID sign-in on a tenant that allows it.

### Cost

**Q43. What does it cost?** Actual billed so far ≈ $0.04 (incomplete - billing lags 8-48 h). Estimate for what is
deployed ≈ $1.85-2.10/day: VMs $0.63, load balancer $0.60, public IP $0.12, Defender ≈ $0.33, disks $0.10, logs and
Sentinel up to ≈ $0.29, the rest pennies.

**Q44. How do you control cost?** 1 GB/day Log Analytics cap, burstable VMs, serverless Functions, Hot/Cool tiers,
deployment profiles so expensive parts can be left out, and stopping VMs when not needed (the load balancer and IP
still bill).

**Q45. Estimate vs actual - why the difference?** Cost Management data is delayed; VMs had not appeared yet. Our
estimate uses Microsoft's published East Asia list prices times the resources we actually deployed.

### Honest limitations (say these before you are asked)

- Both VMs in one availability zone; one region; LRS storage.
- Self-signed certificate until the Let's Encrypt step is run.
- Shared-key access still enabled on the storage account; public network endpoint.
- Rate limits per VM.
- DR replica, private endpoints: designed, not deployed. Entra ID: not possible on this subscription.
- Performance test was client-bound: it shows load sharing, not maximum capacity.
