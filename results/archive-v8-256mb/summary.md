# Framework Benchmark Summary

Generated at: 2026-12-02T05:11:22.486Z
Total runs analyzed: 6

## Profile: `ceiling`

| App | DB | Trials | Peak/Steady RPS | p50 (ms) | p95 (ms) | p99 (ms) | HTTP Fails | Checks Failed | Drops | App Peak CPU% | App Peak RAM (MiB) | Idle RAM (MiB) | Image (MB) | Sanity |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| netscript-deno-compiled-pg | postgres | 3 | 917.10 (IQR 47.00) | 4.84 (IQR 1.64) | 68.60 (IQR 215.44) | 95.45 (IQR 236.85) | 49626 (IQR 160) | 99250 (IQR 319) | 842953 (IQR 1693) | 100.5 (IQR 3.9) | 259.8 (IQR 38.1) | 67.9 (IQR 1.4) | 189.1 | CHECK |

## Profile: `ramp`

| App | DB | Trials | Peak/Steady RPS | p50 (ms) | p95 (ms) | p99 (ms) | HTTP Fails | Checks Failed | Drops | App Peak CPU% | App Peak RAM (MiB) | Idle RAM (MiB) | Image (MB) | Sanity |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| netscript-deno-compiled | mysql | 1 | 1075.30 | 2.19 | 49.25 | 83.25 | 166758 | 333516 | 670271 | 102.6 | 343.6 | 88.1 | 190.0 | CHECK |

## Profile: `steady`

| App | DB | Trials | Peak/Steady RPS | p50 (ms) | p95 (ms) | p99 (ms) | HTTP Fails | Checks Failed | Drops | App Peak CPU% | App Peak RAM (MiB) | Idle RAM (MiB) | Image (MB) | Sanity |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| netscript-deno-compiled | mysql | 1 | 50.10 | 2.34 | 6.03 | 10.91 | 0 | 0 | 0 | 15.4 | 223.3 | 88.0 | 190.0 | PASS |
| netscript-deno-compiled-pg | postgres | 1 | 50.00 | 2.73 | 6.20 | 9.92 | 0 | 0 | 0 | 13.8 | 193.7 | 65.7 | 189.1 | PASS |
