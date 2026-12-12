# Analysis - single VM vs two VMs (live, 2026-12-11 22:47-22:55 UTC)

All numbers below are measured. Request data: `samples.csv` (116,101 requests: 113,817 in the five phases + 2,284 warm-up). VM data: Azure Monitor
1-minute host metrics, read again ~15 min after the run because the in-script read happened before the
last minutes were published (the script's own VM table is therefore incomplete - use this file).

## Requests (client side, through the load balancer)

| Phase | Req/s | p50 | p95 | p99 | Errors | Served by |
|---|---|---|---|---|---|---|
| Two VMs | 249.2 | 344 ms | 691 ms | 1045 ms | 0 | VM1 15,069 / VM2 14,827 |
| VM2 stopping | 236.7 | 344 ms | 707 ms | 1060 ms | **88 (0.7 %)** | mostly VM1 |
| One VM | 249.1 | 344 ms | 691 ms | 1043 ms | 0 | VM1 29,864 |
| VM2 starting | 249.6 | 344 ms | 692 ms | 1042 ms | 0 | both |
| Two VMs again | 249.5 | 344 ms | 691 ms | 1042 ms | 0 | VM1 15,221 / VM2 14,694 |

## VM resources (Azure Monitor; the host metric timeline lags the load by ~1.5 min, so plateaus are used)

| Steady state | VM1 CPU | VM2 CPU | Network out per VM | CPU credits |
|---|---|---|---|---|
| Two VMs | 6.2-6.3 % | 7.2-7.8 % | ~47 MB/min each | 257-258 |
| One VM | 10.9-11.1 % | stopped | 84-93 MB/min (VM1) | 258 |
| Two VMs again | 6.1 % | 7.6 % | 44-48 MB/min each | 259 |

## What this shows - and what it does not

1. **The load balancer splits new connections ~50/50** (15,069 vs 14,827).
2. **Two VMs halve the per-VM load**: CPU ~11 % -> ~6-8 % per VM, network ~90 -> ~47 MB/min per VM.
3. **Throughput and latency did not change** (249 req/s, p50 344 ms in every steady phase). The limit was the
   client: 96 connections x ~344 ms round trip from one laptop to East Asia ~= 280 req/s. One B2ats_v2 VM
   at ~11 % CPU was nowhere near its limit, so this test does **not** measure the capacity gain of a second VM.
   Any statement like "one VM could handle N req/s" would be an extrapolation, not a measurement.
4. **Failover under real load**: stopping VM2 cost **88 failed requests in 5.8 s** (22:49:40.090-22:49:45.859:
   87 connection reset/refused + one 503 from the app's drain), then zero errors with one VM, and zero errors
   while VM2 rejoined. This matches the earlier failover test (2.0 s longest outage at 4 req/s).
5. **B-series credits were not used** (257-259 throughout): the workload stayed below the burst baseline.
6. File downloads were not in the mix: browsers download straight from Blob Storage with a SAS link, so file
   traffic never reaches the VMs - that is a design choice that keeps the VMs small.
