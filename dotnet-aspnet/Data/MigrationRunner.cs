using System.Text;
using MySqlConnector;

namespace ChirperApi.Data;

public static class MigrationRunner
{
  private const int AuthorCount = 10;
  private const int ChirpCount = 200;
  private static readonly DateTime SeedTimestampUtc = new(2026, 1, 1, 0, 0, 0, DateTimeKind.Utc);

  public static async Task MigrateAndSeedAsync(string connectionString, CancellationToken ct = default)
  {
    await using var conn = new MySqlConnection(connectionString);
    await conn.OpenAsync(ct);

    await using (var ddlAuthors = new MySqlCommand("""
      CREATE TABLE IF NOT EXISTS `authors` (
          `id` INTEGER NOT NULL AUTO_INCREMENT,
          `username` VARCHAR(255) NOT NULL,
          `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
          `updated_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
          PRIMARY KEY (`id`)
      ) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
      """, conn))
    {
      await ddlAuthors.ExecuteNonQueryAsync(ct);
    }

    await using (var ddlChirps = new MySqlCommand("""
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
      ) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
      """, conn))
    {
      await ddlChirps.ExecuteNonQueryAsync(ct);
    }

    await using var tx = await conn.BeginTransactionAsync(ct);
    try
    {
      await UpsertAuthorsAsync(conn, tx, ct);
      await UpsertChirpsAsync(conn, tx, ct);
      await tx.CommitAsync(ct);
    }
    catch
    {
      await tx.RollbackAsync(ct);
      throw;
    }

    long authors = await QueryCountAsync(conn, "authors", ct);
    long chirps = await QueryCountAsync(conn, "chirps", ct);
    if (authors != AuthorCount || chirps != ChirpCount)
    {
      throw new InvalidOperationException($"Seed verification failed: authors={authors}, chirps={chirps}");
    }

    Console.WriteLine($"Ready (mysql): {authors} authors, {chirps} chirps.");
  }

  private static async Task UpsertAuthorsAsync(
    MySqlConnection conn,
    MySqlTransaction tx,
    CancellationToken ct)
  {
    var sql = new StringBuilder(
      "INSERT INTO `authors` (`id`, `username`, `created_at`, `updated_at`) VALUES ");
    await using var cmd = new MySqlCommand { Connection = conn, Transaction = tx };
    cmd.Parameters.AddWithValue("@ts", SeedTimestampUtc);
    for (int id = 1; id <= AuthorCount; id++)
    {
      if (id > 1) sql.Append(',');
      sql.Append($"(@id{id}, @u{id}, @ts, @ts)");
      cmd.Parameters.AddWithValue($"@id{id}", id);
      cmd.Parameters.AddWithValue($"@u{id}", $"author{id}");
    }
    sql.Append(
      " ON DUPLICATE KEY UPDATE `username` = VALUES(`username`), `created_at` = VALUES(`created_at`), `updated_at` = VALUES(`updated_at`);");
    cmd.CommandText = sql.ToString();
    await cmd.ExecuteNonQueryAsync(ct);
  }

  private static async Task UpsertChirpsAsync(
    MySqlConnection conn,
    MySqlTransaction tx,
    CancellationToken ct)
  {
    var sql = new StringBuilder(
      "INSERT INTO `chirps` (`id`, `text`, `author_id`, `created_at`, `updated_at`) VALUES ");
    await using var cmd = new MySqlCommand { Connection = conn, Transaction = tx };
    cmd.Parameters.AddWithValue("@ts", SeedTimestampUtc);
    for (int id = 1; id <= ChirpCount; id++)
    {
      if (id > 1) sql.Append(',');
      int authorId = ((id - 1) % AuthorCount) + 1;
      sql.Append($"(@id{id}, @t{id}, @a{id}, @ts, @ts)");
      cmd.Parameters.AddWithValue($"@id{id}", id);
      cmd.Parameters.AddWithValue($"@t{id}", $"Chirp {id}");
      cmd.Parameters.AddWithValue($"@a{id}", authorId);
    }
    sql.Append(
      " ON DUPLICATE KEY UPDATE `text` = VALUES(`text`), `author_id` = VALUES(`author_id`), `created_at` = VALUES(`created_at`), `updated_at` = VALUES(`updated_at`);");
    cmd.CommandText = sql.ToString();
    await cmd.ExecuteNonQueryAsync(ct);
  }

  private static async Task<long> QueryCountAsync(
    MySqlConnection conn,
    string table,
    CancellationToken ct)
  {
    await using var cmd = new MySqlCommand($"SELECT COUNT(*) FROM `{table}`;", conn);
    object? scalar = await cmd.ExecuteScalarAsync(ct);
    return Convert.ToInt64(scalar);
  }
}
