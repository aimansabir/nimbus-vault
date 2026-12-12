# Failover test run – 2026-12-11T16:02:22.869Z

Target: `https://nimbus-za72kel7.eastasia.cloudapp.azure.com` · interval 250 ms · timeout 2000 ms · tool: scripts/failover-test.js

All values below were **measured** in this run. Nothing is estimated or simulated.

![timeline](timeline.svg)

| Measure | Value |
|---|---|
| Requests sent | 383 |
| Succeeded / failed | 381 / 2 |
| Availability during the run | 99.478 % |
| Longest outage (first failure → first success) | 2018 ms |
| Latency p50 / p95 / p99 / max | 1056.775 / 1180.695 / 2031.209 / 2243.359 ms |
| Requests answered per instance | vm-nimbus-1: 131, vm-nimbus-2: 250 |

_Recovery times are measured at the polling interval (250 ms); the true value lies within ±250 ms._

## Outages

| Start | End | Duration | Failed requests | Answering before → after |
|---|---|---|---|---|
| 2026-12-11T16:02:29.923Z | 2026-12-11T16:02:30.639Z | 716 ms | 1 | vm-nimbus-2 → vm-nimbus-2 |
| 2026-12-11T16:02:33.802Z | 2026-12-11T16:02:35.820Z | 2018 ms | 1 | vm-nimbus-2 → vm-nimbus-2 |

## Marked events (typed by the operator during the run)

None.

## Instance switches

- 2026-12-11T16:02:24.650Z: vm-nimbus-1 → vm-nimbus-2
- 2026-12-11T16:02:26.791Z: vm-nimbus-2 → vm-nimbus-1
- 2026-12-11T16:02:27.832Z: vm-nimbus-1 → vm-nimbus-2
- 2026-12-11T16:04:33.725Z: vm-nimbus-2 → vm-nimbus-1
- 2026-12-11T16:04:35.842Z: vm-nimbus-1 → vm-nimbus-2
- 2026-12-11T16:04:36.912Z: vm-nimbus-2 → vm-nimbus-1
- 2026-12-11T16:04:38.102Z: vm-nimbus-1 → vm-nimbus-2
- 2026-12-11T16:04:39.135Z: vm-nimbus-2 → vm-nimbus-1
- 2026-12-11T16:04:41.242Z: vm-nimbus-1 → vm-nimbus-2
- 2026-12-11T16:04:42.306Z: vm-nimbus-2 → vm-nimbus-1
- 2026-12-11T16:04:43.342Z: vm-nimbus-1 → vm-nimbus-2
- 2026-12-11T16:04:44.414Z: vm-nimbus-2 → vm-nimbus-1
- 2026-12-11T16:04:45.458Z: vm-nimbus-1 → vm-nimbus-2
- 2026-12-11T16:04:46.504Z: vm-nimbus-2 → vm-nimbus-1
- 2026-12-11T16:04:47.547Z: vm-nimbus-1 → vm-nimbus-2
- 2026-12-11T16:04:48.617Z: vm-nimbus-2 → vm-nimbus-1
- 2026-12-11T16:04:49.655Z: vm-nimbus-1 → vm-nimbus-2
- 2026-12-11T16:04:51.755Z: vm-nimbus-2 → vm-nimbus-1
- 2026-12-11T16:04:53.871Z: vm-nimbus-1 → vm-nimbus-2
- 2026-12-11T16:04:54.921Z: vm-nimbus-2 → vm-nimbus-1
- 2026-12-11T16:04:55.958Z: vm-nimbus-1 → vm-nimbus-2
- 2026-12-11T16:04:57.466Z: vm-nimbus-2 → vm-nimbus-1
- 2026-12-11T16:04:58.503Z: vm-nimbus-1 → vm-nimbus-2
- 2026-12-11T16:04:59.555Z: vm-nimbus-2 → vm-nimbus-1
- 2026-12-11T16:05:00.592Z: vm-nimbus-1 → vm-nimbus-2
- 2026-12-11T16:05:01.648Z: vm-nimbus-2 → vm-nimbus-1
- 2026-12-11T16:05:03.811Z: vm-nimbus-1 → vm-nimbus-2
- 2026-12-11T16:05:04.888Z: vm-nimbus-2 → vm-nimbus-1
- 2026-12-11T16:05:05.938Z: vm-nimbus-1 → vm-nimbus-2
- 2026-12-11T16:05:06.996Z: vm-nimbus-2 → vm-nimbus-1
- 2026-12-11T16:05:08.065Z: vm-nimbus-1 → vm-nimbus-2
- 2026-12-11T16:05:09.123Z: vm-nimbus-2 → vm-nimbus-1
- 2026-12-11T16:05:10.157Z: vm-nimbus-1 → vm-nimbus-2
- 2026-12-11T16:05:12.270Z: vm-nimbus-2 → vm-nimbus-1
- 2026-12-11T16:05:14.417Z: vm-nimbus-1 → vm-nimbus-2
- 2026-12-11T16:05:17.566Z: vm-nimbus-2 → vm-nimbus-1
- 2026-12-11T16:05:18.630Z: vm-nimbus-1 → vm-nimbus-2
- 2026-12-11T16:05:19.864Z: vm-nimbus-2 → vm-nimbus-1
- 2026-12-11T16:05:20.920Z: vm-nimbus-1 → vm-nimbus-2
- 2026-12-11T16:05:24.065Z: vm-nimbus-2 → vm-nimbus-1
- 2026-12-11T16:05:25.257Z: vm-nimbus-1 → vm-nimbus-2
- 2026-12-11T16:05:26.348Z: vm-nimbus-2 → vm-nimbus-1
- 2026-12-11T16:05:28.562Z: vm-nimbus-1 → vm-nimbus-2
- 2026-12-11T16:05:29.592Z: vm-nimbus-2 → vm-nimbus-1
- 2026-12-11T16:05:30.672Z: vm-nimbus-1 → vm-nimbus-2
- 2026-12-11T16:05:31.722Z: vm-nimbus-2 → vm-nimbus-1
- 2026-12-11T16:05:32.752Z: vm-nimbus-1 → vm-nimbus-2
- 2026-12-11T16:05:33.804Z: vm-nimbus-2 → vm-nimbus-1
- 2026-12-11T16:05:34.858Z: vm-nimbus-1 → vm-nimbus-2
- 2026-12-11T16:05:35.889Z: vm-nimbus-2 → vm-nimbus-1

Raw data: samples.csv · summary.json
