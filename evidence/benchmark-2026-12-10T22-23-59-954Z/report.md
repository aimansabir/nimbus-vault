# Benchmark – 2026-12-10T22:23:59.960Z

Target `http://localhost:3000` · 5 repetitions per size · malware scanning: off · measured from the machine running the script.

**Environment:** LOCAL machine (if the app uses Azurite, this measures the emulator, NOT Azure).

| Size | n | Failed | Upload p50 / p95 (ms) | Download p50 / p95 (ms) | List p50 (ms) | Integrity (byte-for-byte) |
|---|---|---|---|---|---|---|
| 64KB | 5 | 0 | 10.1 / 15.3 | 4.1 / 5.8 | 7.5 | identical |
| 1MB | 5 | 0 | 26.5 / 27.6 | 7.6 / 9.8 | 8.1 | identical |
| 4MB | 5 | 0 | 73.2 / 74.1 | 27.6 / 52.6 | 9.5 | identical |

Percentiles use successful requests only. Results depend on the network between this machine and the app. Raw data: results.csv.
