using System.Collections.Concurrent;
using System.Text;
using System.Text.Json;
using System.Threading.Channels;
using DotnetBlazor.Components;

string port = Environment.GetEnvironmentVariable("PORT") is { Length: > 0 } p ? p : "8000";

WebApplicationBuilder builder = WebApplication.CreateBuilder(args);
builder.Logging.SetMinimumLevel(LogLevel.Warning);
builder.WebHost.ConfigureKestrel(kestrel => kestrel.ListenAnyIP(int.Parse(port)));

builder.Services.AddSingleton<ChirpCatalog>();
builder.Services.AddSingleton<LiveEventBroker>();
builder.Services.AddRazorComponents().AddInteractiveServerComponents();

WebApplication app = builder.Build();

app.UseStaticFiles(new StaticFileOptions
{
    OnPrepareResponse = ctx =>
    {
        ctx.Context.Response.Headers.CacheControl = "public, max-age=3600";
    },
});
app.MapStaticAssets();
app.UseAntiforgery();

app.MapGet("/up", () => Results.Ok(new { ok = true }));

app.MapGet("/events", async (HttpContext ctx, LiveEventBroker broker) =>
{
    ctx.Response.StatusCode = StatusCodes.Status200OK;
    ctx.Response.Headers.ContentType = "text/event-stream";
    ctx.Response.Headers.CacheControl = "no-cache";
    ctx.Response.Headers["X-Accel-Buffering"] = "no";

    await ctx.Response.Body.WriteAsync(": connected\n\n"u8.ToArray(), ctx.RequestAborted);
    await ctx.Response.Body.FlushAsync(ctx.RequestAborted);

    (long subId, ChannelReader<SseMessage> reader) = broker.Subscribe();
    try
    {
        using var keepaliveTimer = new PeriodicTimer(TimeSpan.FromSeconds(15));
        Task<bool>? waitRead = null;
        Task<bool>? waitKeepalive = null;
        while (!ctx.RequestAborted.IsCancellationRequested)
        {
            waitRead ??= reader.WaitToReadAsync(ctx.RequestAborted).AsTask();
            waitKeepalive ??= keepaliveTimer.WaitForNextTickAsync(ctx.RequestAborted).AsTask();
            Task completed = await Task.WhenAny(waitRead, waitKeepalive);
            if (completed == waitRead)
            {
                bool canRead = await waitRead;
                waitRead = null;
                if (!canRead)
                {
                    break;
                }
                while (reader.TryRead(out SseMessage? msg))
                {
                    string json = JsonSerializer.Serialize(msg);
                    byte[] frame = Encoding.UTF8.GetBytes($"id: {msg.seq}\ndata: {json}\n\n");
                    await ctx.Response.Body.WriteAsync(frame, ctx.RequestAborted);
                }
                await ctx.Response.Body.FlushAsync(ctx.RequestAborted);
            }
            else
            {
                bool ticked = await waitKeepalive;
                waitKeepalive = null;
                if (!ticked)
                {
                    break;
                }
                await ctx.Response.Body.WriteAsync(": keepalive\n\n"u8.ToArray(), ctx.RequestAborted);
                await ctx.Response.Body.FlushAsync(ctx.RequestAborted);
            }
        }
    }
    catch (OperationCanceledException)
    {
        // client closed
    }
    finally
    {
        broker.Unsubscribe(subId);
    }
});

app.MapPost("/publish", async (HttpRequest request, LiveEventBroker broker) =>
{
    PublishRequest? body = await JsonSerializer.DeserializeAsync<PublishRequest>(
        request.Body,
        new JsonSerializerOptions { PropertyNameCaseInsensitive = true });
    if (body is null || string.IsNullOrEmpty(body.Text))
    {
        return Results.BadRequest(new { code = "VALIDATION_ERROR", message = "text is required" });
    }
    long seq = broker.Publish(body.Text, body.Author);
    return Results.Ok(new { ok = true, seq });
}).DisableAntiforgery();

app.MapRazorComponents<App>().AddInteractiveServerRenderMode();

await app.RunAsync();

public sealed record ChirpItem(long Id, string Text, string Author);
public sealed record SseMessage(long seq, string text, string author);
internal sealed record PublishRequest(string? Text, string? Author);

public sealed class ChirpCatalog
{
    public IReadOnlyList<ChirpItem> Items { get; } = Enumerable.Range(1, 50)
        .Select(i => new ChirpItem(i, $"Chirp {i}", $"author{1 + ((i - 1) % 10)}"))
        .ToArray();

    public ChirpItem? Find(long id) => Items.FirstOrDefault(x => x.Id == id);
}

public sealed class LiveEventBroker
{
    private long _seq;
    private long _nextSub;
    private readonly ConcurrentDictionary<long, Channel<SseMessage>> _subs = new();

    public (long SubId, ChannelReader<SseMessage> Reader) Subscribe()
    {
        long id = Interlocked.Increment(ref _nextSub);
        var ch = Channel.CreateUnbounded<SseMessage>();
        _subs[id] = ch;
        return (id, ch.Reader);
    }

    public void Unsubscribe(long id)
    {
        if (_subs.TryRemove(id, out Channel<SseMessage>? ch))
        {
            ch.Writer.TryComplete();
        }
    }

    public long Publish(string text, string? author)
    {
        long seq = Interlocked.Increment(ref _seq);
        var msg = new SseMessage(seq, text, string.IsNullOrWhiteSpace(author) ? "system" : author);
        foreach (Channel<SseMessage> ch in _subs.Values)
        {
            ch.Writer.TryWrite(msg);
        }
        return seq;
    }
}
