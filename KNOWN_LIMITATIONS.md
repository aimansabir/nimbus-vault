# Known limitations

Honest list of what is not done, not verified, or limited by design.

## Not verified on Azure (blocked: no Azure access during development)

| Item | Consequence | How to close it |
|---|---|---|
| Task 4 live suite (`npm run test:live`) | **LIVE-PROVEN** on 2026-12-11: 12/12 against real Azure Storage (`evidence/live/live-tests-2026-12-11.md`) | Re-run before the demo: `LIVE_AZURE_TESTS=1 npm run test:live` |
| Only the core profile is deployed (2026-12-11); the ha, security, dr and private profiles were compiled and passed `what-if` but are not deployed | Problems that only a real deployment shows (role propagation, quotas at create time, cloud-init on the VM) are still possible | `deploy.ps1` then `verify.ps1` |
| VMs, LB, failover | No measured failover numbers yet | FAILOVER_TEST_REPORT.md |
| Defender scanning, Event Grid, Functions | Pipeline proven only with hand-written events | EICAR demo |
| Sentinel rules and playbook | KQL not executed; playbook not run | SENTINEL_SETUP.md, SOAR_PLAYBOOKS.md |
| Sentinel Account entity mapping | The playbook sends the entity's `Name`; if Sentinel alters an ID such as `entra:<tid>:<oid>`, the app rejects the message as `invalid-user` (fails safely, but no action is taken) | Check the first live incident; map `UserId` as a custom detail if needed |
| Object replication / DR drill | No measured RPO | `npm run dr:drill` |
| Entra ID sign-in end to end | Only mocked in tests | Register the app, sign in on the deployment |

## Design limits

- **SAS links outlive a suspension** by up to 15 minutes (user delegation SAS). App share links stop at once. Emergency option: revoke user delegation keys (affects everyone).
- **Shared state lives in the primary storage account.** Recovery mode covers loss of blob data, not a total outage of the primary account (sign-in would stop too).
- **Object replication** does not copy deletes, has no latency SLA, and makes the replica container read-only. DR-drill probe copies (4 KB each) stay in the replica.
- **Profile B (private):**
  - Logic Apps Consumption and Flex Consumption Functions have **no VNet integration in these templates**. With the firewall on `Deny`, the playbook cannot write to the queue, and the functions cannot reach the account.
  - Fix options: add resource-instance rules or VNet integration, or keep `security` features in Profile A.
  - The deploy script must upload the package before the firewall closes (or from inside the VNet).
- **Self-signed TLS certificate**: browsers show a warning. Use a domain + a CA-issued certificate in Key Vault for anything beyond the demo.
- **Session secret rotates on every Bicep deployment** (`newGuid()` default). Redeploying signs everyone out and invalidates app share links. Pass a fixed `sessionSecret` to avoid that.
- **No VM Scale Set** (optional in the brief).
- **Shared library migration**: blobs uploaded with the Task 4 baseline (stored at the container root) appear as the "Shared library": readable by everyone, writable by admins only. There is no "move to user" feature; an admin can download and re-upload a file into the right account, or delete it.
- **Log Analytics daily cap (1 GB)**: when reached, events stop being ingested until the next day, and Sentinel rules see nothing.
- **Rate limits** (express-rate-limit) are per VM; only the login lockout is shared.

## Not done

- Automated accessibility audit (axe) and user testing.
- Cross-region failover of the VMs (single region; zones only).
- Infrastructure test suite beyond parse checks (no Bicep linter or PSRule run).
