# Security

How Nimbus Vault protects files, identities and credentials; what was tested; and what you must configure. Feature statuses are in [REQUIREMENTS_CHECKLIST.md](REQUIREMENTS_CHECKLIST.md).

## Threat model

| Asset | Threat | Control |
|---|---|---|
| Storage account key | Leaks to the browser, logs or Git | On Azure the app uses **managed identity**, with no key at all. Locally the key sits only in `.env` (gitignored). Logs redact `AccountKey=`, `sig=`, `SharedAccessSignature=`, `InstrumentationKey=` and `Authorization`. Shared Key can be switched off after verification ([IDENTITY_AND_ACCESS.md](IDENTITY_AND_ACCESS.md#disabling-shared-key-account-keys)) |
| Files | Anonymous access | Private containers + `allowBlobPublicAccess=false`; the app verifies privacy with a real anonymous request |
| Files | Another user reads them | Ownership by path `users/<ownerKey>/`; another user's file returns **404**; only admins act on others' files |
| Files | A shared link is abused | **User delegation SAS**: read-only, one blob, HTTPS-only, 15 min. App share links (`/s/<token>`) are HMAC-signed, pinned to the blob ETag and checked on every use |
| Files | Malware is uploaded | Uploads land in `incoming` (Pending Scan) and cannot be opened; Defender scans; clean → `uploads`, malicious → `quarantine` (metadata only in the UI, **no download**) |
| Other containers | Path traversal in names | `validateBlobName` rejects `..`, `.`, empty segments, leading `/`, backslashes, control characters |
| App | Unauthorised use | Every `/api` route needs a session and a permission; roles are checked on the server, not in the UI |
| Sessions | Theft / reuse after logout | Cookie holds a random ID only (`__Host-nv_sid`, HttpOnly, Secure, SameSite=Strict). The server stores its SHA-256 in shared Table storage. Logout or suspension takes effect on **every VM** within about 3 s |
| Users | CSRF | SameSite=Strict + per-session CSRF token + Origin check on every non-GET |
| Users | XSS | HTML-escaped rendering, CSP `script-src 'self'`, text previews as `text/plain` + `sandbox`; e2e test with a hostile file name |
| Server | Malicious or huge uploads | Streaming size limit, extension **and** signature check, executables/HTML refused, Nginx `client_max_body_size 30m` |
| Server | Brute force | Account lockout after 10 failures, **shared across VMs**; per-IP login limiter; API and upload limiters |
| VMs | Remote login attack | **No public IPs, no SSH rule**; administration through Azure Run Command (audited in the Activity Log) |
| Information | Error details leak | Azure errors mapped to short codes; details only in redacted server logs |
| Data | Accidental or malicious deletion | Versioning, soft delete, ETag-conditional writes, mass-deletion detection rule, object replication |

## Logging without secrets

Security events go to `NimbusVaultEvents_CL` through the Logs Ingestion API (`src/security/logIngestion.js`). Columns: time, event type, outcome, severity, user ID, client IP, file ID, detail, correlation ID, instance. Never logged: passwords, cookies, CSRF tokens, SAS signatures, Authorization headers, file contents. User IDs are stable identifiers (`entra:<tid>:<oid>`), not e-mail addresses.

## Automated response (SOAR): safety rules

These are deliberate design limits ([SOAR_PLAYBOOKS.md](SOAR_PLAYBOOKS.md)):

- **No unauthenticated suspension endpoint.** The playbook writes to a storage queue with its managed identity (Message Sender on one queue). The app reads the queue; there is no HTTP endpoint that suspends accounts.
- **Restriction is automatic; suspension needs an admin.** Administrators are never restricted automatically.
- **No automatic key rotation**: the unexpected-auth rule only raises a Sentinel incident and records a `notify` action in the audit log; it sends no e-mail and changes no keys. Rotating keys is a manual admin decision.
- **No automatic IP or network blocks**: IP-based rules add an incident comment only.
- **SAS links outlive a suspension.** A user delegation SAS issued before the suspension stays valid until it expires (at most 15 minutes). App share links (`/s/`) are re-checked on every use and stop at once. To cut off SAS links immediately, an admin can revoke user delegation keys (`az storage account revoke-delegation-keys`). That invalidates **every** user's links, so it is a manual decision.

## Network profiles

| | Profile A (default) | Profile B (`private`) |
|---|---|---|
| Browser → files | Directly from Blob with SAS | Streamed through the VMs (`DOWNLOAD_MODE=proxy`) |
| Storage firewall | Public endpoint, Entra/SAS auth required | `defaultAction=Deny`; private endpoints for blob/table/queue + private DNS |
| Trade-off | Fast, cheap; storage endpoint reachable from the internet (still needs auth) | No public data path; VMs carry all download traffic; some services need extra rules ([KNOWN_LIMITATIONS.md](KNOWN_LIMITATIONS.md)) |

## HTTP security headers

Helmet: CSP (`default-src 'self'`, blob origin for images/media/frames), HSTS (also set by Nginx), `nosniff`, `frame-ancestors`, `Referrer-Policy: no-referrer` (stops SAS URLs leaking through Referer). `/api` responses: `Cache-Control: no-store`. No third-party scripts or fonts.

## Secrets handling

- No secrets in the repository; `.gitignore` covers `.env*` except the examples. Commits were checked with `git ls-files`.
- On Azure: secrets in Key Vault (RBAC mode); VMs read them with their managed identity at start (`src/keyVault.js` logs names only).
- Bicep reads person- or subscription-specific values from environment variables at deployment time; `tenant()` / `subscription()` are resolved by Azure. Nothing is hard-coded.

## Dependencies

`npm audit --omit=dev` (what is deployed): see [TEST_REPORT.md](TEST_REPORT.md). Dev-only warnings come from Azurite and are not deployed. No breaking upgrades were applied blindly.

## Reporting a problem

Contact the team privately (see the course page), not through a public issue.
