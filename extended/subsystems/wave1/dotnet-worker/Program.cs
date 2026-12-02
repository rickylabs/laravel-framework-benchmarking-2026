using System.Diagnostics;
using System.Text.Json;
using System.Threading.Channels;

const long DefaultIterations = 2_000_000;
const int DefaultDelayMs = 10;

string port = Environment.GetEnvironmentVariable("PORT") is { Length: > 0 } p ? p : "8000";
string workerMode = Environment.GetEnvironmentVariable("WORKER_MODE") is { Length: > 0 } m ? m : "native-pool";
int poolSize = int.TryParse(Environment.GetEnvironmentVariable("WORKER_POOL_SIZE"), out int parsedPool) && parsedPool > 0
    ? parsedPool
    : 4;

var metrics = new WorkerMetrics(workerMode);
var channel = Channel.CreateBounded<CpuWorkItem>(new BoundedChannelOptions(4096)
{
    FullMode = BoundedChannelFullMode.Wait,
    SingleReader = false,
    SingleWriter = false,
});

WebApplicationBuilder builder = WebApplication.CreateBuilder(args);
builder.Logging.SetMinimumLevel(LogLevel.Warning);
builder.WebHost.ConfigureKestrel(kestrel => kestrel.ListenAnyIP(int.Parse(port)));

builder.Services.AddSingleton(metrics);
builder.Services.AddSingleton(channel);
builder.Services.AddSingleton(new PoolConfig(poolSize, workerMode));
if (!string.Equals(workerMode, "in-process", StringComparison.OrdinalIgnoreCase))
{
    builder.Services.AddHostedService<CpuWorkerService>();
}

WebApplication app = builder.Build();

app.MapGet("/up", () => Results.Ok(new { ok = true }));

app.MapGet("/stats", (WorkerMetrics s) => Results.Ok(new
{
    cpuCompleted = Interlocked.Read(ref s.CpuCompleted),
    ioCompleted = Interlocked.Read(ref s.IoCompleted),
    activeWorkers = Interlocked.Read(ref s.ActiveWorkers),
    workerMode = s.WorkerMode,
}));

app.MapPost("/jobs/cpu", async (HttpRequest request, WorkerMetrics s, Channel<CpuWorkItem> q) =>
{
    (bool ok, CpuRequest? payload) = await ReadOptionalJsonAsync<CpuRequest>(request);
    if (!ok)
    {
        return Results.BadRequest(new { error = "invalid json" });
    }
    uint iterations = payload?.Iterations is >= 0 ? (uint)payload.Iterations.Value : (uint)DefaultIterations;

    if (string.Equals(s.WorkerMode, "in-process", StringComparison.OrdinalIgnoreCase))
    {
        CpuWorkResult res = s.ExecuteCpu(iterations);
        return Results.Ok(new
        {
            ok = true,
            mode = s.WorkerMode,
            iterations,
            digest = res.Digest,
            durationMs = res.DurationMs,
        });
    }

    var tcs = new TaskCompletionSource<CpuWorkResult>(TaskCreationOptions.RunContinuationsAsynchronously);
    await q.Writer.WriteAsync(new CpuWorkItem(iterations, tcs), request.HttpContext.RequestAborted);
    CpuWorkResult pooled = await tcs.Task;

    return Results.Ok(new
    {
        ok = true,
        mode = s.WorkerMode,
        iterations,
        digest = pooled.Digest,
        durationMs = pooled.DurationMs,
    });
});

app.MapPost("/jobs/io", async (HttpRequest request, WorkerMetrics s) =>
{
    (bool ok, IoRequest? payload) = await ReadOptionalJsonAsync<IoRequest>(request);
    if (!ok)
    {
        return Results.BadRequest(new { error = "invalid json" });
    }
    int delayMs = payload?.DelayMs is >= 0 ? payload.DelayMs.Value : DefaultDelayMs;

    Interlocked.Increment(ref s.ActiveWorkers);
    long started = Stopwatch.GetTimestamp();
    try
    {
        if (delayMs > 0)
        {
            await Task.Delay(delayMs, request.HttpContext.RequestAborted);
        }
    }
    finally
    {
        Interlocked.Decrement(ref s.ActiveWorkers);
    }

    double durationMs = Stopwatch.GetElapsedTime(started).TotalMilliseconds;
    Interlocked.Increment(ref s.IoCompleted);

    return Results.Ok(new
    {
        ok = true,
        delayMs,
        durationMs,
    });
});

await app.RunAsync();

static async Task<(bool Ok, T? Value)> ReadOptionalJsonAsync<T>(HttpRequest request) where T : class
{
    if (request.ContentLength == 0)
    {
        return (true, null);
    }

    using var reader = new StreamReader(request.Body);
    string raw = await reader.ReadToEndAsync();
    if (string.IsNullOrWhiteSpace(raw))
    {
        return (true, null);
    }

    try
    {
        return (true, JsonSerializer.Deserialize<T>(raw, JsonOptionsCache.CaseInsensitive));
    }
    catch (JsonException)
    {
        return (false, null);
    }
}

internal static class JsonOptionsCache
{
    public static readonly JsonSerializerOptions CaseInsensitive = new()
    {
        PropertyNameCaseInsensitive = true,
    };
}

internal sealed record CpuRequest(long? Iterations);
internal sealed record IoRequest(int? DelayMs);
internal sealed record CpuWorkResult(uint Digest, double DurationMs);
internal sealed record CpuWorkItem(uint Iterations, TaskCompletionSource<CpuWorkResult> Tcs);
internal sealed record PoolConfig(int PoolSize, string WorkerMode);

internal sealed class WorkerMetrics(string workerMode)
{
    public long CpuCompleted;
    public long IoCompleted;
    public long ActiveWorkers;
    public string WorkerMode { get; } = workerMode;

    public CpuWorkResult ExecuteCpu(uint iterations)
    {
        Interlocked.Increment(ref ActiveWorkers);
        long started = Stopwatch.GetTimestamp();
        uint h = 0x811c9dc5u;
        unchecked
        {
            for (uint i = 0; i < iterations; i++)
            {
                h ^= i;
                h *= 0x01000193u;
                h ^= h >> 13;
            }
        }
        double durationMs = Stopwatch.GetElapsedTime(started).TotalMilliseconds;
        Interlocked.Decrement(ref ActiveWorkers);
        Interlocked.Increment(ref CpuCompleted);
        return new CpuWorkResult(h, durationMs);
    }
}

internal sealed class CpuWorkerService(
    Channel<CpuWorkItem> channel,
    WorkerMetrics metrics,
    PoolConfig config) : BackgroundService
{
    protected override Task ExecuteAsync(CancellationToken stoppingToken)
    {
        Task[] workers = new Task[config.PoolSize];
        for (int i = 0; i < config.PoolSize; i++)
        {
            workers[i] = Task.Run(async () =>
            {
                await foreach (CpuWorkItem item in channel.Reader.ReadAllAsync(stoppingToken))
                {
                    CpuWorkResult result = metrics.ExecuteCpu(item.Iterations);
                    item.Tcs.TrySetResult(result);
                }
            }, stoppingToken);
        }
        return Task.WhenAll(workers);
    }
}
