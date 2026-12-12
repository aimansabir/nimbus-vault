# Actions during this run (UTC, recorded by the operator script)
2026-12-11T16:02:27.0006755Z az vm stop vm-nimbus-1 issued
2026-12-11T16:02:29.9786644Z stop accepted by Azure
2026-12-11T16:02:50Z vm-nimbus-1 reported 'VM stopped' by Azure
2026-12-11T16:04:06.3057882Z az vm start vm-nimbus-1 issued
2026-12-11T16:04:33.725Z first request answered by vm-nimbus-1 again (27 s after the start command)

# Session survival
The administrator (nvadmin) signed in on the public site BEFORE the stop and refreshed AFTER it:
still signed in, page served by vm-nimbus-2 (sessions are stored in the shared Table storage, nvsessions).
The app's own activity feed recorded: instance.recovered - vm-nimbus-1 rejoined after 117 s (application heartbeat view).

# Before the test
Both VMs: /health/ready 200, same app.env apart from INSTANCE_NAME, same TLS certificate
(SHA-256 65:6C:B4:D1:...), same package. Session secret version unchanged across 4 deployments.
