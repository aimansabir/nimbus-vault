# Identity and access

## Who signs in, and how

| Mode | Where | How it works |
|---|---|---|
| `AUTH_MODE=entra` | **VMs (main demo)** | The app itself runs the OpenID Connect authorization-code flow with **PKCE** (msal-node). State, nonce and the PKCE verifier sit in an HMAC-signed, 10-minute `nv_oidc` cookie. The ID token's tenant is checked. Easy Auth is **not** used, because it exists only on App Service |
| `AUTH_MODE=local` | Local development, break-glass | Username + scrypt-hashed password, lockout after 10 failures (shared across VMs) |
| `AUTH_MODE=easyauth` | Baseline App Service profile only | Kept for the `core`/Task 4 profile |
| `AUTH_MODE=none` | **Functions worker only** | Allowed only with `NIMBUS_ROLE=worker`; the web server refuses to start with it |

**Stable identity:** a user is `entra:<tenantId>:<objectId>` (never the e-mail address, which can change) or `local:<username>`. Their files live under `users/<ownerKey>/`, where `ownerKey` is the first 16 hex characters of `SHA-256("owner:" + userKey)`. File paths therefore reveal no names or e-mail addresses.

### Entra ID setup (one-time, by the team's Azure admin)

1. Entra ID → App registrations → New: *Nimbus Vault*, single tenant, **Web** redirect URI `https://<public-ip-or-host>/auth/callback` (deploy.ps1 prints it).
2. Certificates & secrets → New client secret. Pass it to `deploy.ps1` as the environment variable `NV_ENTRA_CLIENT_SECRET`. Bicep stores it in Key Vault (`nv-entra-client-secret`); it never reaches app settings or Git.
3. Set `NV_ENTRA_CLIENT_ID` and `NV_ENTRA_ADMIN_OBJECT_IDS` (object IDs of the first admins).
4. No API permissions beyond `openid profile email` are needed.

## Roles (enforced on the server)

Every API route calls `authorize()` or `requirePermission()`. The navigation is filtered on the server's permission list too, but hiding a menu item is cosmetic; the API refuses on its own.

| Permission | User | Analyst | Admin |
|---|:-:|:-:|:-:|
| Upload/manage **own** files | ✔ | | ✔ |
| Read shared library (blobs outside `users/`) | ✔ | ✔ | ✔ |
| Write shared library | | | ✔ |
| Act on **other users'** files | | | ✔ |
| Security pages (scans, quarantine metadata, incidents) | | ✔ | ✔ |
| Add incident notes | | ✔ | ✔ |
| Approve suspensions / restore access | | | ✔ |
| Manage users and roles | | | ✔ |
| Audit log, infrastructure, monitoring | | ✔ | ✔ |
| Recovery mode, settings | | | ✔ |

- Another user's file returns **404**, not 403, so its existence is not revealed.
- A **suspended** account has no permissions at all (`can()` checks status) and its sessions stop working within about 3 s.
- A **restricted** account (automatic SOAR action) can still read its files but cannot create links, upload or delete (403 `RESTRICTED` / `LINKS_BLOCKED`).
- Admins cannot remove their own admin role or suspend themselves (400 `SELF_DEMOTION` / `SELF_SUSPEND`), so the system cannot lose its last admin by accident.
- New Entra users get `user`. Object IDs in `ENTRA_ADMIN_OBJECT_IDS` get `admin` at first sign-in.

## Service identities (Azure RBAC, least privilege)

| Identity | Role | Scope |
|---|---|---|
| `id-<prefix>-app` (both VMs) | Storage Blob Data Contributor, Storage Table Data Contributor, Storage Queue Data Message Processor, Monitoring Reader | Primary storage account |
| | Key Vault Secrets User | Key Vault |
| | Monitoring Metrics Publisher | The one data collection rule |
| | Microsoft Sentinel Reader | Log Analytics workspace |
| | Storage Blob Data Reader + Storage Blob Delegator | Secondary (DR) account |
| | Monitoring Reader | Resource group (VM state, LB metrics) |
| `id-<prefix>-func` (Functions) | Blob + Table Data Contributor | Primary account |
| | Blob Data Owner, Queue + Table Data Contributor | Function host storage only |
| `id-<prefix>-soar` (Logic App) | Storage Queue Data **Message Sender** | **One queue** (`soar-actions`) |
| | Microsoft Sentinel Responder | Workspace |
| Deployer (you) | Blob/Table Data Contributor + Queue Data Message Processor (run the app and live tests from your PC; turn off with `grantDeployerDataAccess=false`); Blob Data Reader on the replica; Key Vault Secrets + Certificates Officer | Primary account, secondary account, Key Vault |

The playbook identity has **no** access to blobs, keys, VMs or network rules.

## User delegation SAS

With managed identity the app asks Azure for a **user delegation key** (valid at most 7 days; cached and renewed before it expires) and signs SAS tokens with it, not with the account key. Effects:

- Revoking the identity's role or the delegation key invalidates the links.
- Every link appears in `StorageBlobLogs` as `AuthenticationType = DelegationSas`.
- SAS tokens are read-only, for one blob, HTTPS-only and valid for 15 minutes; they are never logged.

## Disabling Shared Key (account keys)

Shared Key stays **enabled** at first deployment, because turning it off before everything is verified can lock tools out.

1. Run the unexpected-auth rule for a few days. It must show **no** `AccountKey` or key-signed `SAS` requests.
2. Check that the app, Functions (`AzureWebJobsStorage__credential=managedidentity`), Defender and Event Grid dead-lettering all work.
3. Disable: redeploy with `allowSharedKeyAccess=false` in `storage.bicep`, or run `az storage account update -g <rg> -n <account> --allow-shared-key-access false`.
4. Run `.\infra\scripts\verify.ps1 -EndToEnd`.
5. **Rollback** if anything breaks: `az storage account update … --allow-shared-key-access true` takes effect within minutes and nothing is lost.

## Key Vault: only what is really needed

| Secret | Why it cannot be avoided |
|---|---|
| `nv-session-secret` | HMAC key for the OIDC cookie and share-link tokens; must be identical on both VMs |
| `nv-entra-client-secret` | Entra confidential client (could be replaced by a federated credential later) |
| `nv-appinsights-connection-string` | Telemetry endpoint (not truly secret, but kept out of app settings) |
| `nv-tls` (certificate) | Shared HTTPS certificate for both VMs |

There is **no storage account key** in Key Vault: storage access uses managed identity.
