using System.Text.Json.Serialization;
using ChirperApi.Config;
using ChirperApi.Data;
using Microsoft.EntityFrameworkCore;

DbSettings settings = EnvConfiguration.Resolve();

if (args.Contains("--migrate", StringComparer.OrdinalIgnoreCase))
{
  await MigrationRunner.MigrateAndSeedAsync(settings.ConnectionString);
  return 0;
}

WebApplicationBuilder builder = WebApplication.CreateBuilder(args);

builder.Logging.SetMinimumLevel(settings.MinimumLogLevel);
builder.Logging.AddFilter("Microsoft.AspNetCore", settings.MinimumLogLevel);
builder.Logging.AddFilter("Microsoft.EntityFrameworkCore", settings.MinimumLogLevel);

builder.WebHost.ConfigureKestrel(kestrel => kestrel.ListenAnyIP(settings.Port));

builder.Services
  .AddControllers()
  .AddJsonOptions(options =>
  {
    options.JsonSerializerOptions.DefaultIgnoreCondition = JsonIgnoreCondition.Never;
  });

var serverVersion = new MySqlServerVersion(new Version(8, 4, 0));
builder.Services.AddDbContext<ChirperDbContext>(options =>
  options.UseMySql(settings.ConnectionString, serverVersion));

WebApplication app = builder.Build();
app.MapControllers();
await app.RunAsync();
return 0;
