# Framework Benchmark Summary

Generated at: 2026-12-02T08:45:02.740Z
Total runs analyzed: 43

## Profile: `ceiling`

| App | DB | Trials | Peak/Steady RPS | p50 (ms) | p95 (ms) | p99 (ms) | HTTP Fails | Checks Failed | Drops | App Peak CPU% | App Peak RAM (MiB) | Idle RAM (MiB) | Image (MB) | Sanity |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| rocket | mysql | 3 | 3448.90 (IQR 400.75) | 82.86 (IQR 36.42) | 195.43 (IQR 55.95) | 248.96 (IQR 49.43) | 19454 (IQR 1232) | 38908 (IQR 2464) | 474110 (IQR 19559) | 103.3 (IQR 0.8) | 68.3 (IQR 1.3) | 1.5 (IQR 0.1) | 93.5 | CHECK |
| beego-go | mysql | 3 | 2992.40 (IQR 123.90) | 34.56 (IQR 42.31) | 145.48 (IQR 127.94) | 231.95 (IQR 167.00) | 18051 (IQR 1077) | 36102 (IQR 2153) | 486636 (IQR 15007) | 103.5 (IQR 0.8) | 166.4 (IQR 2.8) | 7.1 (IQR 1.0) | 1558.0 | CHECK |
| laravel-rust-pg | postgres | 3 | 2750.80 (IQR 400.20) | 118.78 (IQR 21.83) | 272.52 (IQR 35.85) | 324.84 (IQR 39.70) | 20291 (IQR 1828) | 40582 (IQR 3655) | 545622 (IQR 25622) | 103.1 (IQR 0.3) | 115.7 (IQR 1.6) | 6.6 (IQR 0.0) | 117.2 | CHECK |
| laravel-rust | mysql | 3 | 1986.70 (IQR 269.00) | 21.99 (IQR 29.74) | 96.10 (IQR 61.73) | 122.26 (IQR 37.46) | 14832 (IQR 681) | 29664 (IQR 1362) | 546846 (IQR 10519) | 103.1 (IQR 0.4) | 116.5 (IQR 1.9) | 6.7 (IQR 0.1) | 116.2 | CHECK |
| netscript-deno-pg | postgres | 3 | 919.90 (IQR 12.25) | 2.79 (IQR 1.01) | 109.13 (IQR 30.02) | 147.53 (IQR 37.23) | 14767 (IQR 176) | 29534 (IQR 351) | 695017 (IQR 2260) | 102.9 (IQR 0.1) | 656.4 (IQR 2.5) | 153.1 (IQR 0.4) | 624.9 | CHECK |
| encore-ts-pg | postgres | 3 | 365.50 (IQR 16.35) | 5.41 (IQR 0.78) | 163.96 (IQR 215.37) | 224.71 (IQR 260.75) | 15379 (IQR 120) | 30758 (IQR 239) | 771369 (IQR 1765) | 103.5 (IQR 0.7) | 315.6 (IQR 11.4) | 17.1 (IQR 0.8) | 271.6 | CHECK |

## Profile: `ramp`

| App | DB | Trials | Peak/Steady RPS | p50 (ms) | p95 (ms) | p99 (ms) | HTTP Fails | Checks Failed | Drops | App Peak CPU% | App Peak RAM (MiB) | Idle RAM (MiB) | Image (MB) | Sanity |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| beego-go | mysql | 1 | 1991.50 | 1.04 | 14.93 | 31.66 | 0 | 0 | 12 | 70.3 | 29.0 | 7.1 | 1558.0 | PASS |
| rocket | mysql | 1 | 1991.40 | 1.46 | 19.04 | 33.80 | 0 | 0 | 0 | 77.9 | 12.8 | 1.5 | 93.5 | CHECK |
| laravel-rust | mysql | 1 | 1974.70 | 1.76 | 32.22 | 63.35 | 0 | 0 | 254 | 90.6 | 36.7 | 6.6 | 116.2 | CHECK |
| encore-ts | mysql | 1 | 1475.30 | 417.04 | 597.38 | 681.18 | 26493 | 52986 | 44695 | 103.7 | 264.6 | 24.3 | 275.3 | CHECK |
| netscript-deno-pg | postgres | 1 | 1258.60 | 3.33 | 45.12 | 63.19 | 42083 | 84166 | 172496 | 103.0 | 645.0 | 152.1 | 624.9 | CHECK |
| netscript-deno | mysql | 1 | 1174.70 | 4.29 | 44.27 | 67.56 | 45866 | 91732 | 197359 | 103.3 | 670.3 | 175.3 | 622.7 | CHECK |
| netscript-deno-compiled | mysql | 1 | 1122.00 | 5.70 | 73.19 | 97.81 | 53851 | 107702 | 317157 | 104.3 | 357.9 | 94.8 | 190.0 | CHECK |
| netscript-deno-compiled-pg | postgres | 1 | 1042.40 | 1.92 | 18.19 | 29.33 | 54494 | 108988 | 278162 | 103.3 | 299.6 | 68.6 | 189.1 | CHECK |
| encore-ts-pg | postgres | 1 | 609.90 | 1245.16 | 1458.60 | 1472.36 | 67521 | 135042 | 495980 | 103.7 | 329.3 | 16.7 | 271.6 | CHECK |
| rails | mysql | 1 | 461.90 | 109.27 | 341.29 | 370.97 | 123426 | 246852 | 565550 | 104.0 | 182.2 | 97.8 | 582.6 | CHECK |
| django-drf | mysql | 1 | 271.90 | 1379.13 | 1783.72 | 1801.56 | 296290 | 592580 | 863448 | 103.6 | 98.2 | 85.7 | 435.1 | CHECK |
| laravel-php | mysql | 1 | 166.50 | 481.13 | 734.80 | 760.46 | 216883 | 433766 | 813376 | 104.1 | 197.6 | 105.1 | 712.4 | CHECK |

## Profile: `steady`

| App | DB | Trials | Peak/Steady RPS | p50 (ms) | p95 (ms) | p99 (ms) | HTTP Fails | Checks Failed | Drops | App Peak CPU% | App Peak RAM (MiB) | Idle RAM (MiB) | Image (MB) | Sanity |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| netscript-deno-pg | postgres | 1 | 50.20 | 2.50 | 4.73 | 6.81 | 0 | 0 | 0 | 15.8 | 314.2 | 151.5 | 624.9 | PASS |
| encore-ts-pg | postgres | 1 | 50.10 | 3.73 | 8.60 | 11.24 | 0 | 0 | 0 | 12.4 | 61.1 | 16.2 | 271.6 | PASS |
| laravel-php | mysql | 1 | 50.10 | 11.03 | 23.47 | 24.33 | 0 | 0 | 0 | 51.6 | 117.4 | 113.4 | 712.4 | PASS |
| rails | mysql | 1 | 50.10 | 4.01 | 11.35 | 25.76 | 0 | 0 | 0 | 34.7 | 122.7 | 97.9 | 582.6 | PASS |
| beego-go | mysql | 1 | 50.00 | 1.38 | 2.13 | 3.10 | 0 | 0 | 0 | 2.9 | 11.4 | 5.1 | 1558.0 | PASS |
| django-drf | mysql | 1 | 50.00 | 6.12 | 14.42 | 20.47 | 0 | 0 | 0 | 27.8 | 96.1 | 82.7 | 435.1 | PASS |
| encore-ts | mysql | 1 | 50.00 | 2.35 | 4.30 | 5.69 | 0 | 0 | 0 | 8.0 | 67.8 | 25.0 | 275.3 | PASS |
| laravel-rust-pg | postgres | 1 | 50.00 | 1.42 | 2.58 | 4.17 | 0 | 0 | 0 | 2.9 | 8.8 | 6.6 | 117.2 | PASS |
| laravel-rust | mysql | 1 | 50.00 | 1.59 | 2.92 | 3.55 | 0 | 0 | 0 | 3.1 | 9.1 | 7.7 | 116.2 | PASS |
| netscript-deno-compiled-pg | postgres | 1 | 50.00 | 2.68 | 5.35 | 6.37 | 0 | 0 | 0 | 15.3 | 145.2 | 69.5 | 189.1 | PASS |
| netscript-deno-compiled | mysql | 1 | 50.00 | 2.54 | 5.01 | 8.13 | 0 | 0 | 0 | 11.8 | 178.1 | 93.3 | 190.0 | PASS |
| netscript-deno | mysql | 1 | 50.00 | 2.55 | 5.52 | 9.30 | 0 | 0 | 0 | 15.3 | 359.5 | 178.6 | 622.7 | PASS |
| rocket | mysql | 1 | 50.00 | 1.45 | 2.93 | 4.50 | 0 | 0 | 0 | 2.8 | 4.6 | 2.2 | 93.5 | PASS |
