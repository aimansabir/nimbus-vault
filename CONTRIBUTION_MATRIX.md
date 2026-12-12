# Contribution matrix

> **Fill in the names and the "who did it" columns yourselves.** The split below is the brief's suggested area per member; it does not record who actually did what. Each member should be able to explain and demo their area (see DEMO_GUIDE.md, part 3).

| Area | Member A: storage & reliability | Member B: security & automation | Member C: infrastructure & identity |
|---|---|---|---|
| Task 4 storage features (upload, SAS, versions, soft delete, tiers) | **Lead** | Review | |
| Shared state (Table storage), sessions across VMs | **Lead** | | Review |
| Failover test + report | **Lead** | | Support (VM commands) |
| Disaster recovery: object replication, recovery mode, DR drill | **Lead** | | Support (Bicep) |
| Serverless processing (Functions) | **Lead** | Review | |
| Benchmarks | **Lead** | | |
| Malware pipeline (Defender, incoming/quarantine) | Support | **Lead** | |
| Log Analytics ingestion, Sentinel rules (KQL) | | **Lead** | |
| SOAR playbook + approval workflow | | **Lead** | Review |
| Security review, threat model, SECURITY.md | Review | **Lead** | Review |
| Bicep modules + profiles + scripts | Support | Support | **Lead** |
| VMs, load balancer, NSG, cloud-init, Nginx, systemd | | | **Lead** |
| Entra ID sign-in, roles, managed identities, RBAC | | Review | **Lead** |
| Key Vault, Shared Key plan | | Support | **Lead** |
| Private networking (Profile B) | | | **Lead** |
| UI pages | Files, Recovery | Security pages, Quarantine | Infrastructure, Access Control |
| Tests | unit/mock/emulator storage | malware, SOAR, auth | e2e, infra checks |
| Cost estimate + budget | | | **Lead** |

## Record of work

| Date | Member | What | Commit / evidence |
|---|---|---|---|
| | | | |

**Tooling disclosure:** parts of the code and documentation were drafted with an AI coding assistant (Claude). The commits carry a `Co-Authored-By` line. Each member reviewed, tested and can explain their area. Follow your course's rules on declaring AI assistance.
