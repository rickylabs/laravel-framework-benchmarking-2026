# `java-spring` — Canonical Java 21 LTS + Spring Boot 3.5 Web MVC + Spring Data JPA Baseline

## Stack Summary

- **Runtime:** Eclipse Temurin OpenJDK `21` JRE (`eclipse-temurin:21-jre`), standard ergonomic JVM defaults (no custom `-Xmx`, GC, or JIT flags).
- **Web Stack:** Spring Boot `3.5.16` (`spring-boot-starter-web` on embedded Apache Tomcat with default platform-thread connector settings, Jackson JSON serialization).
- **Data Access:** Spring Data JPA (`spring-boot-starter-data-jpa` / Hibernate 6 ORM) + HikariCP connection pool (`DB_MAX_CONNECTIONS`, default `20`).
- **Query Shape:** `@Transactional(readOnly = true)` + explicit `JOIN FETCH c.author` in JPQL (`ChirpRepository`) to prevent Hibernate N+1 author queries, mapped to immutable Java `record` DTOs with `spring.jpa.open-in-view=false`.
- **Cold-Start Separation:** `--migrate` runs DDL (`CREATE TABLE IF NOT EXISTS authors` / `chirps`) + idempotent batch upsert (`10` authors, `200` chirps at `2026-01-01T00:00:00Z`) directly via JDBC and exits `0` without booting Tomcat.

## Non-Native Additives Required

- **`com.mysql:mysql-connector-j`:** Official MySQL Type-4 JDBC driver (not bundled in `spring-boot-starter-data-jpa`; required alongside explicit `allowPublicKeyRetrieval=true&useSSL=false` for cold plain-TCP `mysql:8.4` `caching_sha2_password` authentication).
- **Manual Environment Normalization (`EnvConfiguration.java`) & `--migrate` JDBC Bootstrap (`MigrationRunner.java`):** Spring Boot expects `jdbc:mysql://...` rather than generic `mysql://` `DATABASE_URL` URIs and `WARN` rather than `LOG_LEVEL=warning`; Flyway/Liquibase were omitted in favor of an idempotent `--migrate` JDBC mode matching the benchmark's `migrateCmd` contract without runtime migration-history overhead.

## Non-Benched Variants Intentionally Omitted

- **Spring WebFlux (Netty + R2DBC):** Reactive non-blocking runtime would measure reactive Netty/R2DBC rather than the canonical Spring MVC + Tomcat + JPA enterprise default.
- **Java 21 Virtual Threads (`spring.threads.virtual.enabled=true`):** Left at Spring Boot `3.x` default (`false` / standard Tomcat worker pool).
- **Spring Data JDBC / jOOQ / Raw `JdbcTemplate`:** Bypasses Hibernate ORM caching/mapping overhead and does not represent typical enterprise Spring JPA codebases.
- **Quarkus / Micronaut / Helidon:** Different DI/bytecode-build frameworks outside the canonical Spring Boot baseline.
- **GraalVM Native Image (`native-maven-plugin`):** Ahead-of-time native compilation trades build time and reflection/proxy restrictions for sub-50ms cold start and lower RSS, deliberately excluded from this JIT HotSpot default lane.
