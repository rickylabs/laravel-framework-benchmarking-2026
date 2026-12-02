using MySqlConnector;

namespace ChirperApi.Config;

public sealed record DbSettings(string ConnectionString, uint MaxConnections, int Port, LogLevel MinimumLogLevel);

public static class EnvConfiguration
{
  public static DbSettings Resolve()
  {
    uint maxConnections = (uint)ParsePositiveInt(Environment.GetEnvironmentVariable("DB_MAX_CONNECTIONS"), 20);
    int port = ParsePositiveInt(
      FirstNonBlank("PORT", "SERVER_PORT") ?? "8000",
      8000);
    LogLevel minLogLevel = MapLogLevel(Environment.GetEnvironmentVariable("LOG_LEVEL"));

    string? databaseUrl = Environment.GetEnvironmentVariable("DATABASE_URL");
    if (!string.IsNullOrWhiteSpace(databaseUrl))
    {
      return new DbSettings(ParseDatabaseUrl(databaseUrl.Trim(), maxConnections), maxConnections, port, minLogLevel);
    }

    var csb = new MySqlConnectionStringBuilder
    {
      Server = FirstNonBlank("DB_HOST", null) ?? "127.0.0.1",
      Port = (uint)ParsePositiveInt(FirstNonBlank("DB_PORT", null) ?? "3306", 3306),
      Database = FirstNonBlank("DB_NAME", "DB_DATABASE") ?? "chirper",
      UserID = FirstNonBlank("DB_USER", "DB_USERNAME") ?? "root",
      Password = Environment.GetEnvironmentVariable("DB_PASSWORD") ?? string.Empty,
      MaximumPoolSize = maxConnections,
      Pooling = true,
      AllowPublicKeyRetrieval = true,
      SslMode = MySqlSslMode.Disabled,
      ConnectionTimeout = 10,
    };

    return new DbSettings(csb.ConnectionString, maxConnections, port, minLogLevel);
  }

  private static string ParseDatabaseUrl(string rawUrl, uint maxConnections)
  {
    string normalized = rawUrl.StartsWith("mysql2://", StringComparison.OrdinalIgnoreCase)
      ? "mysql://" + rawUrl["mysql2://".Length..]
      : rawUrl;

    if (!Uri.TryCreate(normalized, UriKind.Absolute, out Uri? uri))
    {
      var direct = new MySqlConnectionStringBuilder(rawUrl)
      {
        MaximumPoolSize = maxConnections,
        Pooling = true,
        AllowPublicKeyRetrieval = true,
      };
      return direct.ConnectionString;
    }

    string database = uri.AbsolutePath.TrimStart('/');
    if (string.IsNullOrEmpty(database))
    {
      database = "chirper";
    }

    string user = FirstNonBlank("DB_USER", "DB_USERNAME") ?? "root";
    string password = Environment.GetEnvironmentVariable("DB_PASSWORD") ?? string.Empty;
    if (!string.IsNullOrEmpty(uri.UserInfo))
    {
      string[] parts = uri.UserInfo.Split(':', 2);
      if (!string.IsNullOrEmpty(parts[0]))
      {
        user = Uri.UnescapeDataString(parts[0]);
      }
      if (parts.Length > 1)
      {
        password = Uri.UnescapeDataString(parts[1]);
      }
    }

    var csb = new MySqlConnectionStringBuilder
    {
      Server = string.IsNullOrEmpty(uri.Host) ? "127.0.0.1" : uri.Host,
      Port = (uint)(uri.Port > 0 ? uri.Port : 3306),
      Database = database,
      UserID = user,
      Password = password,
      MaximumPoolSize = maxConnections,
      Pooling = true,
      AllowPublicKeyRetrieval = true,
      SslMode = MySqlSslMode.Disabled,
      ConnectionTimeout = 10,
    };

    return csb.ConnectionString;
  }

  private static LogLevel MapLogLevel(string? raw)
  {
    if (string.IsNullOrWhiteSpace(raw))
    {
      return LogLevel.Warning;
    }

    return raw.Trim().ToLowerInvariant() switch
    {
      "trace" => LogLevel.Trace,
      "debug" => LogLevel.Debug,
      "info" or "information" => LogLevel.Information,
      "warn" or "warning" => LogLevel.Warning,
      "error" => LogLevel.Error,
      "critical" or "fatal" => LogLevel.Critical,
      "none" or "off" => LogLevel.None,
      _ => LogLevel.Warning,
    };
  }

  private static string? FirstNonBlank(string primaryKey, string? fallbackKey)
  {
    string? v1 = Environment.GetEnvironmentVariable(primaryKey);
    if (!string.IsNullOrWhiteSpace(v1))
    {
      return v1.Trim();
    }
    if (fallbackKey is not null)
    {
      string? v2 = Environment.GetEnvironmentVariable(fallbackKey);
      if (!string.IsNullOrWhiteSpace(v2))
      {
        return v2.Trim();
      }
    }
    return null;
  }

  private static int ParsePositiveInt(string? raw, int fallback)
  {
    return int.TryParse(raw?.Trim(), out int parsed) && parsed > 0 ? parsed : fallback;
  }
}
