# `dotnet-aspnet` — Canonical .NET 9.0 + ASP.NET Core Controllers + EF Core + Pomelo MySQL Baseline

## Stack Summary

- **Runtime:** `.NET 9.0` (`mcr.microsoft.com/dotnet/aspnet:9.0`), standard Kestrel + Server GC runtime defaults (no custom `DOTNET_*` or GC tuning flags).
- **Web Stack:** ASP.NET Core MVC Controllers (`builder.Services.AddControllers()` + `app.MapControllers()`, `System.Text.Json`).
- **Data Access:** Entity Framework Core 9 + `Pomelo.EntityFrameworkCore.MySql` `9.0.0` (`MySqlConnector` `2.4.0` pool via `MaximumPoolSize = DB_MAX_CONNECTIONS`, default `20`).
- **Query Shape:** `.AsNoTracking().Include(c => c.Author)` with `OrderByDescending(c => c.Id).Skip(...).Take(50)` so EF Core omits change-tracking overhead and generates a single `INNER JOIN` without N+1 queries. Explicit `MySqlServerVersion(8.4.0)` avoids an extra `ServerVersion.AutoDetect` handshake at DI setup.
- **Cold-Start Separation:** `--migrate` creates `authors` and `chirps` (`CREATE TABLE IF NOT EXISTS`) and idempotently batch-upserts `10` authors and `200` chirps (`2026-01-01T00:00:00Z`) via `MySqlConnector`, exiting `0` cleanly without starting Kestrel.

## Non-Native Additives Required

- **`Pomelo.EntityFrameworkCore.MySql` (`9.0.0`) & `MySqlConnector` (`2.4.0`):** Microsoft does not ship a first-party MySQL EF Core provider in the `.NET 9` SDK/framework; Pomelo (built on `MySqlConnector`) is the standard ecosystem provider and requires `AllowPublicKeyRetrieval=True;SslMode=Disabled` for cold plain-TCP `mysql:8.4` `caching_sha2_password` login.
- **Manual `DATABASE_URL` URI Translation (`EnvConfiguration.cs`) & `--migrate` Seed Runner (`MigrationRunner.cs`):** .NET/MySqlConnector uses semicolon-delimited ADO.NET connection strings rather than `mysql://` URLs, and expects `LogLevel.Warning` rather than `LOG_LEVEL=warning`.

## Non-Benched Variants Intentionally Omitted

- **ASP.NET Core Minimal APIs (`app.MapGet(...)`):** Lower per-request dispatch overhead than MVC `AddControllers()`, omitted because MVC Controllers represent the canonical enterprise ASP.NET Core codebase default.
- **Dapper / Raw `MySqlConnector`:** Eliminates EF Core LINQ compilation and entity materialization overhead, deliberately excluded to benchmark the canonical ORM default.
- **Native AOT (`<PublishAot>true</PublishAot>`):** `.NET 9` Native AOT trades dynamic EF Core / MVC reflection support for sub-50ms startup and lower RSS; EF Core + MVC Controllers require standard JIT deployment.
- **.NET 10 Preview / RC:** Excluded in favor of the current stable `.NET 9.0` runtime line.
