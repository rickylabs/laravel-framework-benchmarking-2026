package com.chirper.config;

import java.net.URI;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.util.Locale;

/**
 * Resolves database, port, pool-size, and log-level configuration from standard
 * Chirper harness environment variables (`DATABASE_URL` or `DB_*`).
 */
public final class EnvConfiguration {
  public record DbSettings(
      String jdbcUrl,
      String username,
      String password,
      int maxConnections
  ) {}

  private EnvConfiguration() {}

  public static DbSettings resolveDbSettings() {
    int maxConnections = parsePositiveInt(getenvOrDefault("DB_MAX_CONNECTIONS", "20"), 20);
    String databaseUrl = System.getenv("DATABASE_URL");
    if (databaseUrl != null && !databaseUrl.isBlank()) {
      return parseDatabaseUrl(databaseUrl.trim(), maxConnections);
    }

    String host = firstNonBlank("DB_HOST", null, "127.0.0.1");
    int port = parsePositiveInt(firstNonBlank("DB_PORT", null, "3306"), 3306);
    String database = firstNonBlank("DB_NAME", "DB_DATABASE", "chirper");
    String username = firstNonBlank("DB_USER", "DB_USERNAME", "root");
    String password = System.getenv("DB_PASSWORD");
    if (password == null) {
      password = "";
    }

    return new DbSettings(buildJdbcUrl(host, port, database, null), username, password, maxConnections);
  }

  public static void applySpringSystemProperties(DbSettings db) {
    setIfAbsent("spring.datasource.url", db.jdbcUrl());
    setIfAbsent("spring.datasource.username", db.username());
    setIfAbsent("spring.datasource.password", db.password());
    setIfAbsent("spring.datasource.driver-class-name", "com.mysql.cj.jdbc.Driver");
    setIfAbsent("spring.datasource.hikari.maximum-pool-size", String.valueOf(db.maxConnections()));

    int port = parsePositiveInt(firstNonBlank("PORT", "SERVER_PORT", "8000"), 8000);
    setIfAbsent("server.port", String.valueOf(port));
    setIfAbsent("logging.level.root", mapLogLevel(System.getenv("LOG_LEVEL")));
  }

  private static DbSettings parseDatabaseUrl(String rawUrl, int maxConnections) {
    if (rawUrl.startsWith("jdbc:")) {
      String username = firstNonBlank("DB_USER", "DB_USERNAME", "root");
      String password = System.getenv("DB_PASSWORD");
      return new DbSettings(rawUrl, username, password == null ? "" : password, maxConnections);
    }

    String normalized = rawUrl.replaceFirst("^mysql2://", "mysql://");
    URI uri = URI.create(normalized);
    String host = uri.getHost() != null ? uri.getHost() : "127.0.0.1";
    int port = uri.getPort() > 0 ? uri.getPort() : 3306;
    String path = uri.getPath() != null ? uri.getPath().replaceFirst("^/+", "") : "";
    String database = path.isEmpty() ? "chirper" : path;

    String username = firstNonBlank("DB_USER", "DB_USERNAME", "root");
    String password = System.getenv("DB_PASSWORD") != null ? System.getenv("DB_PASSWORD") : "";
    if (uri.getRawUserInfo() != null && !uri.getRawUserInfo().isEmpty()) {
      String[] parts = uri.getRawUserInfo().split(":", 2);
      if (!parts[0].isEmpty()) {
        username = decode(parts[0]);
      }
      if (parts.length > 1) {
        password = decode(parts[1]);
      }
    }

    String jdbcUrl = buildJdbcUrl(host, port, database, uri.getRawQuery());
    return new DbSettings(jdbcUrl, username, password, maxConnections);
  }

  private static String buildJdbcUrl(String host, int port, String database, String rawQuery) {
    String base = "jdbc:mysql://" + host + ":" + port + "/" + database;
    StringBuilder query = new StringBuilder();
    if (rawQuery != null && !rawQuery.isBlank()) {
      query.append(rawQuery);
    }
    appendParamIfMissing(query, rawQuery, "allowPublicKeyRetrieval", "true");
    appendParamIfMissing(query, rawQuery, "useSSL", "false");
    appendParamIfMissing(query, rawQuery, "serverTimezone", "UTC");
    appendParamIfMissing(query, rawQuery, "useUnicode", "true");
    appendParamIfMissing(query, rawQuery, "characterEncoding", "UTF-8");
    return base + "?" + query;
  }

  private static void appendParamIfMissing(
      StringBuilder builder, String existingQuery, String key, String value) {
    String lower = existingQuery == null ? "" : existingQuery.toLowerCase(Locale.ROOT);
    if (lower.contains(key.toLowerCase(Locale.ROOT) + "=")) {
      return;
    }
    if (!builder.isEmpty()) {
      builder.append('&');
    }
    builder.append(key).append('=').append(value);
  }

  private static String mapLogLevel(String raw) {
    if (raw == null || raw.isBlank()) {
      return "WARN";
    }
    return switch (raw.trim().toLowerCase(Locale.ROOT)) {
      case "trace" -> "TRACE";
      case "debug" -> "DEBUG";
      case "info" -> "INFO";
      case "warn", "warning" -> "WARN";
      case "error", "fatal" -> "ERROR";
      case "off" -> "OFF";
      default -> "WARN";
    };
  }

  private static String firstNonBlank(String primaryKey, String fallbackKey, String defaultValue) {
    String v1 = System.getenv(primaryKey);
    if (v1 != null && !v1.isBlank()) {
      return v1.trim();
    }
    if (fallbackKey != null) {
      String v2 = System.getenv(fallbackKey);
      if (v2 != null && !v2.isBlank()) {
        return v2.trim();
      }
    }
    return defaultValue;
  }

  private static String getenvOrDefault(String key, String fallback) {
    String v = System.getenv(key);
    return (v == null || v.isBlank()) ? fallback : v.trim();
  }

  private static int parsePositiveInt(String raw, int fallback) {
    try {
      int parsed = Integer.parseInt(raw.trim());
      return parsed > 0 ? parsed : fallback;
    } catch (NumberFormatException ignored) {
      return fallback;
    }
  }

  private static void setIfAbsent(String key, String value) {
    if (System.getProperty(key) == null) {
      System.setProperty(key, value);
    }
  }

  private static String decode(String raw) {
    return URLDecoder.decode(raw, StandardCharsets.UTF_8);
  }
}
