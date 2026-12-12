# Single-VM vs dual-VM - live measurement (2026-12-11T22:47:14.782Z)

Target nimbus-za72kel7.eastasia.cloudapp.azure.com · concurrency 96 keep-alive connections · 120 s per steady phase · one client (laptop).
Workload (round robin): /login.html, /styles.css, /js/main.js, /api/instance, /health/ready. File transfers are excluded on purpose (browser <-> Blob via SAS; they never reach the VMs).

| Phase | Requests | Throughput (req/s) | p50 ms | p95 ms | p99 ms | Errors (status 0 or 5xx) | Served by |
|---|---|---|---|---|---|---|---|
| dual | 29896 | 249.2 | 344.1 | 691.4 | 1044.8 | 0 (0 %) | vm-nimbus-2: 14827, vm-nimbus-1: 15069 |
| stopping | 12538 | 236.7 | 344 | 707.4 | 1060.2 | 88 (0.7 %) | vm-nimbus-2: 458, vm-nimbus-1: 11993 |
| single | 29864 | 249.1 | 344 | 691.1 | 1043.3 | 0 (0 %) | vm-nimbus-1: 29864 |
| starting | 11604 | 249.6 | 343.7 | 691.6 | 1042.4 | 0 (0 %) | vm-nimbus-1: 10501, vm-nimbus-2: 1103 |
| dual-after | 29915 | 249.5 | 343.7 | 691.1 | 1041.8 | 0 (0 %) | vm-nimbus-1: 15221, vm-nimbus-2: 14694 |

| Steady phase | VM resource use (Azure Monitor, 1-minute averages fully inside the phase) |
|---|---|
| dual | vm-nimbus-1: CPU avg 2.7 % (max 3.4 %), out 13 MB/min<br>vm-nimbus-2: CPU avg 3.2 % (max 4.06 %), out 15.3 MB/min |
| single | vm-nimbus-1: CPU avg 10.9 % (max 11.2 %), out 87.7 MB/min<br>vm-nimbus-2: no full minute / stopped |
| dual-after | vm-nimbus-1: no full minute / stopped<br>vm-nimbus-2: CPU avg 16.5 % (max 23.86 %), out 0 MB/min |

Raw data: samples.csv (every request) and summary.json (incl. raw Azure Monitor points).
