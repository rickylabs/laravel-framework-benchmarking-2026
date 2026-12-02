package com.chirper.migrate;

import com.chirper.config.EnvConfiguration.DbSettings;
import java.sql.Connection;
import java.sql.DriverManager;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Statement;
import java.sql.Timestamp;
import java.time.Instant;
import java.util.Calendar;
import java.util.TimeZone;

/** Applies Chirper DDL idempotently and seeds the canonical 10 authors and 200 chirps. */
public final class MigrationRunner {
  private static final int AUTHOR_COUNT = 10;
  private static final int CHIRP_COUNT = 200;
  private static final Instant SEED_INSTANT = Instant.parse("2026-01-01T00:00:00Z");

  private MigrationRunner() {}

  public static void migrateAndSeed(DbSettings db) throws SQLException {
    try {
      Class.forName("com.mysql.cj.jdbc.Driver");
    } catch (ClassNotFoundException ex) {
      throw new IllegalStateException("MySQL JDBC driver not found on classpath.", ex);
    }
    try (Connection conn = DriverManager.getConnection(db.jdbcUrl(), db.username(), db.password())) {
      try (Statement stmt = conn.createStatement()) {
        stmt.executeUpdate("""
            CREATE TABLE IF NOT EXISTS `authors` (
                `id` INTEGER NOT NULL AUTO_INCREMENT,
                `username` VARCHAR(255) NOT NULL,
                `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
                `updated_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
                PRIMARY KEY (`id`)
            ) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci
            """);
        stmt.executeUpdate("""
            CREATE TABLE IF NOT EXISTS `chirps` (
                `id` INTEGER NOT NULL AUTO_INCREMENT,
                `text` VARCHAR(255) NOT NULL,
                `author_id` INTEGER NOT NULL,
                `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
                `updated_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
                INDEX `chirps_author_id_index` (`author_id`),
                PRIMARY KEY (`id`),
                CONSTRAINT `chirps_author_id_foreign` FOREIGN KEY (`author_id`) REFERENCES `authors` (`id`)
                    ON DELETE RESTRICT ON UPDATE CASCADE
            ) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci
            """);
      }

      boolean originalAutoCommit = conn.getAutoCommit();
      conn.setAutoCommit(false);
      Timestamp ts = Timestamp.from(SEED_INSTANT);
      Calendar utc = Calendar.getInstance(TimeZone.getTimeZone("UTC"));
      try {
        try (PreparedStatement upsertAuthor = conn.prepareStatement("""
            INSERT INTO `authors` (`id`, `username`, `created_at`, `updated_at`)
            VALUES (?, ?, ?, ?)
            ON DUPLICATE KEY UPDATE
                `username` = VALUES(`username`),
                `created_at` = VALUES(`created_at`),
                `updated_at` = VALUES(`updated_at`)
            """)) {
          for (int id = 1; id <= AUTHOR_COUNT; id++) {
            upsertAuthor.setInt(1, id);
            upsertAuthor.setString(2, "author" + id);
            upsertAuthor.setTimestamp(3, ts, utc);
            upsertAuthor.setTimestamp(4, ts, utc);
            upsertAuthor.addBatch();
          }
          upsertAuthor.executeBatch();
        }

        try (PreparedStatement upsertChirp = conn.prepareStatement("""
            INSERT INTO `chirps` (`id`, `text`, `author_id`, `created_at`, `updated_at`)
            VALUES (?, ?, ?, ?, ?)
            ON DUPLICATE KEY UPDATE
                `text` = VALUES(`text`),
                `author_id` = VALUES(`author_id`),
                `created_at` = VALUES(`created_at`),
                `updated_at` = VALUES(`updated_at`)
            """)) {
          for (int id = 1; id <= CHIRP_COUNT; id++) {
            int authorId = ((id - 1) % AUTHOR_COUNT) + 1;
            upsertChirp.setInt(1, id);
            upsertChirp.setString(2, "Chirp " + id);
            upsertChirp.setInt(3, authorId);
            upsertChirp.setTimestamp(4, ts, utc);
            upsertChirp.setTimestamp(5, ts, utc);
            upsertChirp.addBatch();
          }
          upsertChirp.executeBatch();
        }

        conn.commit();
      } catch (SQLException ex) {
        conn.rollback();
        throw ex;
      } finally {
        conn.setAutoCommit(originalAutoCommit);
      }

      long authors = queryCount(conn, "authors");
      long chirps = queryCount(conn, "chirps");
      if (authors != AUTHOR_COUNT || chirps != CHIRP_COUNT) {
        throw new IllegalStateException(
            "Seed verification failed: authors=" + authors + ", chirps=" + chirps);
      }
      System.out.println("Ready (mysql): " + authors + " authors, " + chirps + " chirps.");
    }
  }

  private static long queryCount(Connection conn, String table) throws SQLException {
    try (Statement stmt = conn.createStatement();
         ResultSet rs = stmt.executeQuery("SELECT COUNT(*) FROM `" + table + "`")) {
      if (!rs.next()) {
        return 0;
      }
      return rs.getLong(1);
    }
  }
}
