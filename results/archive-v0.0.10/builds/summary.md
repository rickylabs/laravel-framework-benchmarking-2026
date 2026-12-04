# Build & Iteration Timing Summary

## Cold Docker Builds (`--no-cache`)

| App | Trials | Median (s) | Min (s) | Max (s) | Image (MB) |
| --- | ---: | ---: | ---: | ---: | ---: |
| laravel-rust | 1 | 117.04 | 117.04 | 117.04 | 116.2 |
| laravel-php | 1 | 32.03 | 32.03 | 32.03 | 712.4 |
| beego-go | 1 | 39.24 | 39.24 | 39.24 | 1558.0 |
| django-drf | 1 | 22.51 | 22.51 | 22.51 | 435.1 |
| rails | 1 | 37.22 | 37.22 | 37.22 | 582.6 |
| rocket | 1 | 79.96 | 79.96 | 79.96 | 93.5 |
| netscript-deno | 1 | 32.52 | 32.52 | 32.52 | 621.7 |
| encore-ts | 1 | 36.30 | 36.30 | 36.30 | 275.3 |
| netscript-deno-compiled | 1 | 34.29 | 34.29 | 34.29 | 190.0 |
| netscript-deno-compiled-pg | 1 | 34.99 | 34.99 | 34.99 | 189.1 |
| nestjs | 1 | 56.65 | 56.65 | 56.65 | 284.4 |
| nextjs | 1 | 62.85 | 62.85 | 62.85 | 279.6 |
| java-spring | 1 | 48.96 | 48.96 | 48.96 | 373.9 |
| dotnet-aspnet | 1 | 18.16 | 18.16 | 18.16 | 230.4 |

## Clean vs Incremental `GET /foo` Builds

| App | Pairs | Clean Median (s) | Incremental Median (s) | Speedup |
| --- | ---: | ---: | ---: | ---: |
| laravel-rust | 5 | 67.74 | 1.87 | 36.2x |
| beego-go | 5 | 12.89 | 0.78 | 16.6x |
| rocket | 5 | 46.69 | 1.24 | 37.6x |
| nestjs | 5 | 2.77 | 2.63 | 1.1x |
| java-spring | 5 | 4.25 | 4.32 | 1.0x |
| dotnet-aspnet | 5 | 1.28 | 1.11 | 1.2x |

## Single-Iteration Edit -> Check/Compile Loop

| App | Command | Trials | p50 (ms) | p95 (ms) | Min (ms) | Max (ms) |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| laravel-rust | `cargo check --offline --locked` | 10 | 391.4 | 414.8 | 365.3 | 423.1 |
| laravel-php | `php -l app/Http/Controllers/ChirpController.php >/dev/null && php artisan route:cache >/dev/null` | 10 | 209.1 | 237.9 | 197.2 | 240.3 |
| beego-go | `go build -mod=readonly -o app .` | 10 | 109.5 | 135.1 | 102 | 141 |
| django-drf | `SECRET_KEY=check-key sh -c 'python -m py_compile chirps/views.py && python manage.py check >/dev/null'` | 10 | 271.8 | 314.3 | 253.7 | 336.5 |
| rails | `SECRET_KEY_BASE=check-key sh -c 'ruby -c app/controllers/api/v1/chirps_controller.rb >/dev/null && bundle exec bin/rails zeitwerk:check >/dev/null 2>&1'` | 10 | 595 | 629.6 | 564.6 | 634.9 |
| rocket | `cargo check --offline --locked --bin chirper-rocket` | 10 | 335 | 408.1 | 314.4 | 421.1 |
| netscript-deno | `deno check services/chirps/src/main.mysql.ts` | 10 | 930.3 | 1006.9 | 884.2 | 1048.7 |
| encore-ts | `./node_modules/.bin/tsc --noEmit` | 10 | 574.8 | 668.3 | 540.4 | 727.3 |
| nestjs | `./node_modules/.bin/tsc --noEmit` | 10 | 1328.5 | 1490.2 | 1173.6 | 1557.6 |
| nextjs | `./node_modules/.bin/tsc --noEmit` | 10 | 1355.3 | 1820.8 | 1225.4 | 1849.5 |
| java-spring | `mvn -B -q -o compile >/dev/null 2>&1` | 10 | 2948.4 | 3169.5 | 2695.4 | 3219.9 |
| dotnet-aspnet | `dotnet build ChirperApi.csproj -c Release --no-restore >/dev/null 2>&1` | 10 | 1156.8 | 1230 | 1006.1 | 1235.6 |
