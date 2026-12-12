# Disaster recovery

**Status:**
- Recovery mode and replica checks: **mock tested** (`recovery-mode.test.js`, 9 tests; the "secondary" is a second in-memory store). Undelete and versions: `api-recovery.test.js`.
- Object replication (`recovery.bicep`) and the DR drill script: written, **not live-tested**.

## Layers of protection

| Threat | Protection | Recovery time |
|---|---|---|
| User deletes or overwrites a file | Versioning + 14-day soft delete | Seconds (Recently deleted / versions in the UI) |
| Mass deletion by a compromised account | The above + Sentinel mass-deletion rule + SOAR restriction | Minutes |
| Container deleted | Container soft delete, 7 days | Minutes (Portal / CLI) |
| One VM or zone fails | Second VM in another zone (HA) | Seconds ([HIGH_AVAILABILITY.md](HIGH_AVAILABILITY.md)) |
| **Region outage / primary account unavailable** | **Object replication** to a second account in `secondaryLocation`; app **read-only recovery mode** | Minutes (admin switches mode) |

## Object replication

- Source `uploads` → destination `uploads-replica` in a storage account in another region (default `austriaeast`, allowed by the student subscription's region policy).
- Requirements: versioning on both accounts, change feed on the source. Both are set by Bicep.
- The replica container is **read-only** while the policy exists, so ransomware on the primary cannot delete the replica copies through the app or a stolen app identity (the app identity has only Reader + Delegator there).
- Replication is **asynchronous** with no latency SLA, so the RPO is "whatever has not replicated yet". The DR drill measures it.
- Deletes are **not** replicated. A deleted file can still be read from the replica.

## Recovery Center (UI, admin)

- **Replica status per file**: replicated / pending / failed, from the source blob's replication properties. "Verify" compares the SHA-256 of primary and replica.
- **Open from replica**: a SAS link signed for the secondary account.
- **Read-only recovery mode**: when switched on, all reads come from the replica, and every write returns 503 `READ_ONLY_RECOVERY` with a clear banner. The switch is stored in the shared `nvconfig` table, so both VMs change together. Switching back is one click.

**Limitation:** the recovery switch, sessions and users are stored in Table storage in the **primary** account. Recovery mode therefore covers loss of *blob data* or of the `uploads` container. It does not cover a complete outage of the primary account, which would also stop sign-in. A regional failover of the state tables is out of scope ([KNOWN_LIMITATIONS.md](KNOWN_LIMITATIONS.md)).

## DR drill

```powershell
npm run dr:drill -- --probes 5
```

1. Writes 5 small probe blobs (4 KB) under `users/0000000000000000/dr-drill/`. That owner key matches no user, so ordinary users never see the probes.
2. Polls the replica every 5 s until each probe is there, and checks its SHA-256.
3. Reads every probe from the replica only (the read-only recovery path).
4. Deletes the probes from the primary. The 4 KB replica copies remain, because the replica is read-only.

Output: `evidence/dr/dr-drill-<ts>.csv`, `.json`, `.svg`, with lag per probe (min/median/p95/max) and integrity. A probe that never arrives is reported as **not replicated**, never given a value.

## Drill results

| Run | Probes | Replicated | Median lag (s) | p95 (s) | Intact |
|---|---|---|---|---|---|
| *not yet run (needs Azure)* | | | | | |
