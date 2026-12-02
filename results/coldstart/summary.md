# Cold-Start & Image Footprint Summary

| App | DB | Image (MB) | Trials | p01 (ms) | p05 (ms) | p50 (ms) | p95 (ms) | p99 (ms) | Warm /up p50 (ms) |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| laravel-rust | mysql | 116.2 | 30 | 119 | 121 | 131 | 200 | 437 | 0 |
| laravel-rust-pg | postgres | 117.2 | 30 | 117 | 120 | 132 | 148 | 271 | 0 |
| beego-go | mysql | 1558.0 | 30 | 121 | 124 | 136 | 197 | 335 | 0 |
| encore-ts-pg | postgres | 271.6 | 30 | 160 | 161 | 170 | 245 | 390 | 0 |
| rocket | mysql | 93.5 | 30 | 155 | 159 | 170 | 222 | 268 | 0 |
| encore-ts | mysql | 275.3 | 30 | 214 | 214 | 231 | 314 | 374 | 1 |
| netscript-deno-compiled-pg | postgres | 189.1 | 30 | 299 | 307 | 327 | 485 | 565 | 1 |
| netscript-deno-compiled | mysql | 190.0 | 30 | 344 | 345 | 362 | 610 | 683 | 1 |
| laravel-php | mysql | 712.4 | 30 | 565 | 579 | 610 | 709 | 814 | 1 |
| dotnet-aspnet | mysql | 230.4 | 30 | 572 | 587 | 635 | 717 | 882 | 4 |
| django-drf | mysql | 435.1 | 30 | 598 | 610 | 646 | 802 | 1057 | 1 |
| nextjs | mysql | 279.6 | 30 | 629 | 646 | 702 | 834 | 848 | 16 |
| netscript-deno | mysql | 622.7 | 30 | 731 | 735 | 780 | 1095 | 1190 | 1 |
| netscript-deno-pg | postgres | 624.9 | 30 | 761 | 772 | 813 | 1128 | 1216 | 1 |
| nestjs | mysql | 284.4 | 30 | 934 | 965 | 1146 | 1349 | 1607 | 2 |
| rails | mysql | 582.6 | 30 | 1655 | 1672 | 1771 | 1968 | 2034 | 3 |
| java-spring | mysql | 373.9 | 30 | 12110 | 12220 | 13072 | 13672 | 13741 | 6 |
