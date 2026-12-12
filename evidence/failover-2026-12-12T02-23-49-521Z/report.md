# Failover test run – 2026-12-12T02:23:49.529Z

Target: `https://nimbus-za72kel7.eastasia.cloudapp.azure.com` · interval 250 ms · timeout 2000 ms · tool: scripts/failover-test.js

All values below were **measured** in this run. Nothing is estimated or simulated.

![timeline](timeline.svg)

| Measure | Value |
|---|---|
| Requests sent | 224 |
| Succeeded / failed | 222 / 2 |
| Availability during the run | 99.107 % |
| Longest outage (first failure → first success) | 2015 ms |
| Latency p50 / p95 / p99 / max | 1054.506 / 1126.3 / 1239.221 / 1337.57 ms |
| Requests answered per instance | vm-nimbus-2: 148, vm-nimbus-1: 74 |

_Recovery times are measured at the polling interval (250 ms); the true value lies within ±250 ms._

## Outages

| Start | End | Duration | Failed requests | Answering before → after |
|---|---|---|---|---|
| 2026-12-12T02:26:29.552Z | 2026-12-12T02:26:31.561Z | 2009 ms | 1 | vm-nimbus-2 → vm-nimbus-2 |
| 2026-12-12T02:26:32.642Z | 2026-12-12T02:26:34.657Z | 2015 ms | 1 | vm-nimbus-2 → vm-nimbus-2 |

## Marked events (typed by the operator during the run)

None.

## Instance switches

- 2026-12-12T02:23:50.869Z: vm-nimbus-2 → vm-nimbus-1
- 2026-12-12T02:23:51.949Z: vm-nimbus-1 → vm-nimbus-2
- 2026-12-12T02:23:53.034Z: vm-nimbus-2 → vm-nimbus-1
- 2026-12-12T02:23:54.079Z: vm-nimbus-1 → vm-nimbus-2
- 2026-12-12T02:23:55.118Z: vm-nimbus-2 → vm-nimbus-1
- 2026-12-12T02:23:57.226Z: vm-nimbus-1 → vm-nimbus-2
- 2026-12-12T02:23:58.271Z: vm-nimbus-2 → vm-nimbus-1
- 2026-12-12T02:23:59.330Z: vm-nimbus-1 → vm-nimbus-2
- 2026-12-12T02:24:00.385Z: vm-nimbus-2 → vm-nimbus-1
- 2026-12-12T02:24:02.532Z: vm-nimbus-1 → vm-nimbus-2
- 2026-12-12T02:24:03.594Z: vm-nimbus-2 → vm-nimbus-1
- 2026-12-12T02:24:04.650Z: vm-nimbus-1 → vm-nimbus-2
- 2026-12-12T02:24:05.717Z: vm-nimbus-2 → vm-nimbus-1
- 2026-12-12T02:24:06.781Z: vm-nimbus-1 → vm-nimbus-2
- 2026-12-12T02:24:08.889Z: vm-nimbus-2 → vm-nimbus-1
- 2026-12-12T02:24:09.980Z: vm-nimbus-1 → vm-nimbus-2
- 2026-12-12T02:24:11.078Z: vm-nimbus-2 → vm-nimbus-1
- 2026-12-12T02:24:12.198Z: vm-nimbus-1 → vm-nimbus-2
- 2026-12-12T02:24:13.291Z: vm-nimbus-2 → vm-nimbus-1
- 2026-12-12T02:24:14.383Z: vm-nimbus-1 → vm-nimbus-2
- 2026-12-12T02:24:15.451Z: vm-nimbus-2 → vm-nimbus-1
- 2026-12-12T02:24:16.490Z: vm-nimbus-1 → vm-nimbus-2
- 2026-12-12T02:24:17.578Z: vm-nimbus-2 → vm-nimbus-1
- 2026-12-12T02:24:18.641Z: vm-nimbus-1 → vm-nimbus-2
- 2026-12-12T02:24:19.689Z: vm-nimbus-2 → vm-nimbus-1
- 2026-12-12T02:24:20.771Z: vm-nimbus-1 → vm-nimbus-2
- 2026-12-12T02:24:21.828Z: vm-nimbus-2 → vm-nimbus-1
- 2026-12-12T02:24:22.881Z: vm-nimbus-1 → vm-nimbus-2
- 2026-12-12T02:24:23.953Z: vm-nimbus-2 → vm-nimbus-1
- 2026-12-12T02:24:25.012Z: vm-nimbus-1 → vm-nimbus-2
- 2026-12-12T02:24:26.088Z: vm-nimbus-2 → vm-nimbus-1
- 2026-12-12T02:24:27.153Z: vm-nimbus-1 → vm-nimbus-2
- 2026-12-12T02:24:28.201Z: vm-nimbus-2 → vm-nimbus-1
- 2026-12-12T02:24:29.243Z: vm-nimbus-1 → vm-nimbus-2
- 2026-12-12T02:24:30.285Z: vm-nimbus-2 → vm-nimbus-1
- 2026-12-12T02:24:31.334Z: vm-nimbus-1 → vm-nimbus-2
- 2026-12-12T02:24:32.379Z: vm-nimbus-2 → vm-nimbus-1
- 2026-12-12T02:24:33.437Z: vm-nimbus-1 → vm-nimbus-2
- 2026-12-12T02:24:35.525Z: vm-nimbus-2 → vm-nimbus-1
- 2026-12-12T02:24:37.636Z: vm-nimbus-1 → vm-nimbus-2
- 2026-12-12T02:24:38.700Z: vm-nimbus-2 → vm-nimbus-1
- 2026-12-12T02:24:39.757Z: vm-nimbus-1 → vm-nimbus-2
- 2026-12-12T02:24:40.841Z: vm-nimbus-2 → vm-nimbus-1
- 2026-12-12T02:24:41.909Z: vm-nimbus-1 → vm-nimbus-2
- 2026-12-12T02:24:46.107Z: vm-nimbus-2 → vm-nimbus-1
- 2026-12-12T02:24:47.246Z: vm-nimbus-1 → vm-nimbus-2
- 2026-12-12T02:24:48.280Z: vm-nimbus-2 → vm-nimbus-1
- 2026-12-12T02:24:50.357Z: vm-nimbus-1 → vm-nimbus-2
- 2026-12-12T02:24:51.477Z: vm-nimbus-2 → vm-nimbus-1
- 2026-12-12T02:24:52.516Z: vm-nimbus-1 → vm-nimbus-2

Raw data: samples.csv · summary.json
