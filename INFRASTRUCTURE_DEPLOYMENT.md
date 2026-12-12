# Infrastructure deployment (Bicep)

**Status:** **Infrastructure validated, not deployed.** On 2026-12-11, against the team's Azure for Students subscription:
- `az bicep build` (Bicep CLI 0.49.2) compiles `main.bicep`, `event-grid.bicep` and all 5 parameter files with no errors. The remaining warnings are listed under Known risks.
- `what-if` (a free, read-only preview) passed for `core` (23 resources to create) and for `private`, which turns on every module (54 resources to create). Nothing would be changed or deleted.
- Nothing has been deployed yet, so no feature is *Live Azure tested*.

The first compile found 2 real errors, both fixed: an object literal inside a string interpolation (`virtual-machines.bicep`) and an object replication policy name that is only known during deployment (now in `object-replication-source.bicep`). The run also found 3 problems with running on this subscription, all fixed:
- the subscription's region policy, so the defaults are now East Asia, with the replica in Austria East;
- the B1s VM size is unavailable, so the default is now B2ats_v2;
- a Windows Azure CLI bug that crashed on non-ASCII characters, so every deployed file is now plain ASCII.

## Layout

```
infra/
  main.bicep                 entry point, profile switches
  event-grid.bicep           Event Grid subscriptions (after the function code exists)
  modules/  identities · network · storage · key-vault · monitoring · load-balancer ·
            virtual-machines · defender · functions · sentinel · logic-apps ·
            recovery · private-endpoints
  parameters/ core · ha · security · dr · private  (.bicepparam)
  vm/       cloud-init.yaml · nginx.conf · nimbus-vault.service · nimbus-vault-update.sh
  scripts/  what-if · deploy · verify · rolling-update · cleanup  (.ps1)
```

## Profiles

| Profile | Adds | Use |
|---|---|---|
| `core` | Storage account (Task 4 settings), identity, Key Vault, Log Analytics/App Insights | Task 4 live verification; the original stable profile |
| `ha` | VNet/NSG, 2 VMs in zones 1/2, Standard LB | High availability, failover demo |
| `security` | Defender, Event Grid, Functions, Sentinel + rules, Logic App | Malware + SIEM/SOAR demo |
| `dr` | Secondary account + object replication | DR drill |
| `private` | Private endpoints + DNS; storage firewall Deny; proxy downloads | Profile B (read KNOWN_LIMITATIONS.md first) |

Each profile is a set of booleans in `main.bicep`, so optional paid services stay off unless chosen.

## No hard-coded identifiers

- Tenant and subscription come from `tenant()` / `subscription()` at deployment time.
- Your object ID, SSH key and Entra app values come from environment variables read by the `.bicepparam` files (`readEnvironmentVariable`); `deploy.ps1` fills them from `az`.
- Secrets are `@secure()` parameters stored straight into Key Vault.
- Resource names are derived from `prefix` + `uniqueString(resourceGroup().id)`.

## Steps

```powershell
winget install --exact --id Microsoft.AzureCLI
```

```powershell
az login
```

1. **Sign in** with the commands above. Optionally set `NV_ENTRA_CLIENT_ID`, `NV_ENTRA_CLIENT_SECRET` and `NV_ENTRA_ADMIN_OBJECT_IDS` ([IDENTITY_AND_ACCESS.md](IDENTITY_AND_ACCESS.md)).
2. **Compile and preview** (creates nothing; the resource group itself is free):
   ```powershell
   az group create --name rg-nimbus-vault --location eastasia
   ```
   ```powershell
   .\infra\scripts\what-if.ps1 -Profile ha -ResourceGroup rg-nimbus-vault
   ```
3. **Commit** your code: the VMs install `git archive HEAD`, never uncommitted files or `.env`.
4. **Deploy** (paid; you type `DEPLOY` to confirm):
   ```powershell
   .\infra\scripts\deploy.ps1 -Profile ha -ResourceGroup rg-nimbus-vault
   ```
   The script:
   1. runs the Bicep deployment;
   2. uploads the package to the `deploy` container;
   3. creates the TLS certificate in Key Vault;
   4. for security profiles, publishes the Functions code and creates the Event Grid subscriptions.

   About 5 minutes after the deployment, the VMs have installed Node.js, fetched the package and certificate, and joined the pool.
5. **Verify** (read-only):
   ```powershell
   .\infra\scripts\verify.ps1 -ResourceGroup rg-nimbus-vault -EndToEnd
   ```
6. **Update code later** without downtime:
   ```powershell
   .\infra\scripts\rolling-update.ps1 -ResourceGroup rg-nimbus-vault
   ```
7. **Stop paying**: `cleanup.ps1 -DeallocateOnly` stops the VMs; `cleanup.ps1` deletes the resource group after you type its name.

## How a VM boots (cloud-init)

1. Installs Nginx, Python 3 and curl, and adds a 1 GB swap file (useful on 1 GB sizes such as B1s).
2. Installs Node.js 22 from nodejs.org and **checks the SHA-256** against the official `SHASUMS256.txt`.
3. Writes `/etc/nimbus-vault/app.env` (non-secret settings + `KEY_VAULT_URL`), the systemd unit and the Nginx site.
4. Runs `nimbus-vault-update` until the package exists (up to 60 min). It:
   - gets tokens from the instance metadata service with the managed identity;
   - downloads the package and the `nv-tls` certificate;
   - runs `npm ci --omit=dev` and switches the `current` symlink;
   - restarts the service and waits for `/health/ready`;
   - keeps the 3 newest releases for rollback.
5. The app loads its secrets from Key Vault at start.

Logs on a VM (through Run Command): `journalctl -u nimbus-vault`, `journalctl -t nimbus-update`, `/var/log/cloud-init-output.log`.

## Known risks to check on the first real run

- **Regions and sizes are restricted on student subscriptions.** Check which regions you're allowed with `az policy assignment list`, and which sizes with `az vm list-skus -l eastasia --size Standard_B2ats_v2 --all -o table` (look for `NotAvailableForSubscription`). Override with `-Location`, `NV_VM_SIZE` and `NV_SECONDARY_LOCATION`.
- `deploy.ps1` registers the resource providers a profile needs (free). A new subscription starts with most of them unregistered.
- `what-if` cannot preview the role assignments that use a managed identity's principal ID (reported as "Unsupported"). They are only checked by a real deployment.
- Bicep warnings that remain: the Logic Apps API connection's `kind` and `parameterValueType` aren't in Bicep's type data, although the API accepts them (BCP187/BCP037), and BCP318 "may be null" warnings on outputs of optional modules. All references are guarded by the same `deploy*` flags.
- Region without availability zones: set `useAvailabilityZones=false` (availability set instead).
- The Sentinel automation rule needs the Azure Security Insights service principal's permission on the playbook (`NV_SENTINEL_SP_OBJECT_ID` or the Portal).
- Role assignments take 1–5 minutes to apply. The first package fetch retries for this reason.
