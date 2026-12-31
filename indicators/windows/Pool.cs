// The connection (docs/indicators.md): connection.json from `maison indicator setup`, one WebSocket to /events,
// silence for 35 s or a close shows "Can't reach the pool" and reconnects after 1, 2, 5, then every 10 s.
using System.Net.Http.Headers;
using System.Net.Security;
using System.Net.WebSockets;
using System.Security.Cryptography.X509Certificates;
using System.Text;
using System.Text.Json;

namespace Maison.Indicator;

public record Connection(string Url, string? Key, string? CoordinatorCa, string? Host, string? Machine);

public sealed class Pool : IDisposable
{
    public static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);
    public static string Home => Environment.GetEnvironmentVariable("MAISON_INDICATOR_HOME") is { Length: > 0 } h
        ? h
        : Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "maison-indicator");

    public PoolState? State { get; private set; }
    public bool Connected { get; private set; }
    public string Why { get; private set; } = "connecting…";
    public Connection? Conn { get; private set; }

    /// <summary>Raised on the UI thread (the SynchronizationContext the pool was created on).</summary>
    public event Action? Changed;
    public event Action<Finished>? JobFinished;

    readonly SynchronizationContext ui;
    readonly CancellationTokenSource stop = new();
    HttpClient? http;
    X509Certificate2? anchor;
    /// <summary>Cancelled by "Reconnect now": the wait or the connection of that moment ends, and the next try starts.</summary>
    volatile CancellationTokenSource again = new();

    public Pool() => ui = SynchronizationContext.Current ?? new SynchronizationContext();

    public static void Log(string s)
    {
        var line = $"{DateTime.UtcNow:O} {s}{Environment.NewLine}";
        try
        {
            Directory.CreateDirectory(Home);
            File.AppendAllText(Path.Combine(Home, "indicator.log"), line);
        }
        catch { }
        if (Environment.GetEnvironmentVariable("MAISON_INDICATOR_DEV") is not null) Console.Error.Write(line);
    }

    /// <summary>Which jobs notify, for this user on this computer (Model.Notify).</summary>
    public static string Notify
    {
        get { try { return Model.NotifyChoice(File.ReadAllText(Path.Combine(Home, "notifications"))); } catch { return Model.NotifyChoice(null); } }
        set { Directory.CreateDirectory(Home); File.WriteAllText(Path.Combine(Home, "notifications"), value); }
    }

    static Connection? ReadConnection()
    {
        try
        {
            var c = JsonSerializer.Deserialize<Connection>(File.ReadAllText(Path.Combine(Home, "connection.json")), Json);
            if (c is null || string.IsNullOrEmpty(c.Url)) return null;
            var env = Environment.GetEnvironmentVariable("MAISON_URL");
            return c with { Url = (string.IsNullOrEmpty(env) ? c.Url : env).TrimEnd('/') };
        }
        catch { return null; }
    }

    /// <summary>Only the pinned CA when connection.json has one (HTTPS); the system's trust otherwise.</summary>
    bool CheckCert(object _, X509Certificate? cert, X509Chain? __, SslPolicyErrors errors)
    {
        if (anchor is null) return errors == SslPolicyErrors.None;
        if (cert is null) return false;
        using var chain = new X509Chain();
        chain.ChainPolicy.TrustMode = X509ChainTrustMode.CustomRootTrust;
        chain.ChainPolicy.CustomTrustStore.Add(anchor);
        chain.ChainPolicy.RevocationMode = X509RevocationMode.NoCheck;
        return chain.Build(new X509Certificate2(cert));
    }

    void Post(Action a) => ui.Post(_ => a(), null);

    public void Start() => _ = Task.Run(RunAsync);

    /// <summary>Drop the current link and connect again now.</summary>
    public void Reconnect() => again.Cancel();

    async Task RunAsync()
    {
        var attempt = 0;
        while (!stop.IsCancellationRequested)
        {
            if (again.IsCancellationRequested) again = new();
            using var now = CancellationTokenSource.CreateLinkedTokenSource(stop.Token, again.Token);
            var c = ReadConnection();
            if (c is null)
            {
                SetDown("Not connected. Run maison indicator on");
            }
            else
            {
                Conn = c;
                anchor = c.CoordinatorCa is { } pem ? X509Certificate2.CreateFromPem(pem) : null;
                http ??= new HttpClient(new SocketsHttpHandler { SslOptions = { RemoteCertificateValidationCallback = CheckCert } }) { Timeout = TimeSpan.FromSeconds(15) };
                using var ws = new ClientWebSocket();
                ws.Options.RemoteCertificateValidationCallback = CheckCert;
                if (c.Key is not null) ws.Options.SetRequestHeader("Authorization", $"Bearer {c.Key}");
                using var link = CancellationTokenSource.CreateLinkedTokenSource(now.Token);
                try
                {
                    link.CancelAfter(TimeSpan.FromSeconds(10));
                    await ws.ConnectAsync(Model.EventsUrl(c.Url, c.Host ?? ""), link.Token);
                    link.CancelAfter(Model.Silence);
                    attempt = 0;
                    await ReceiveAsync(ws, link);
                }
                catch (Exception e) when (e is WebSocketException or OperationCanceledException or HttpRequestException or IOException) { }
                SetDown("Can't reach the pool");
            }
            if (stop.IsCancellationRequested) break;
            try { await Task.Delay(Model.ReconnectDelay(attempt++), now.Token); } catch (OperationCanceledException) { }
        }
    }

    async Task ReceiveAsync(ClientWebSocket ws, CancellationTokenSource link)
    {
        var buf = new byte[64 * 1024];
        using var msg = new MemoryStream();
        while (ws.State == WebSocketState.Open)
        {
            var r = await ws.ReceiveAsync(buf, link.Token);
            if (r.MessageType == WebSocketMessageType.Close) return;
            // Any frame: alive for another 35 s.
            link.CancelAfter(Model.Silence);
            msg.Write(buf, 0, r.Count);
            if (msg.Length > 4 * 1024 * 1024) return;
            if (!r.EndOfMessage) continue;
            var text = Encoding.UTF8.GetString(msg.GetBuffer(), 0, (int)msg.Length);
            msg.SetLength(0);
            Handle(text);
        }
    }

    void Handle(string text)
    {
        try
        {
            using var doc = JsonDocument.Parse(text);
            var type = doc.RootElement.GetProperty("type").GetString();
            if (type == "state")
            {
                var s = doc.RootElement.Deserialize<PoolState>(Json);
                Post(() =>
                {
                    if (!Connected) Log($"connected to {Conn?.Url}");
                    State = s;
                    Connected = true;
                    Changed?.Invoke();
                });
            }
            else if (type == "finished")
            {
                var f = doc.RootElement.Deserialize<Finished>(Json);
                if (f is not null) Post(() => JobFinished?.Invoke(f));
            }
        }
        catch (Exception e) when (e is JsonException or KeyNotFoundException) { }
    }

    void SetDown(string why) => Post(() =>
    {
        if (Connected) Log(why);
        var changed = Connected || Why != why;
        Connected = false;
        Why = why;
        if (changed) Changed?.Invoke();
    });

    /// <summary>POST to the coordinator: whether it was 2xx, and its error when not.</summary>
    public async Task<(bool Ok, JsonElement Body)> PostAsync(string path, object? body = null)
    {
        var c = Conn;
        if (c is null || http is null) return (false, JsonSerializer.SerializeToElement(new { error = "Not connected" }));
        using var req = new HttpRequestMessage(HttpMethod.Post, c.Url + path) { Content = new StringContent(JsonSerializer.Serialize(body ?? new { }), Encoding.UTF8, "application/json") };
        if (c.Key is not null) req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", c.Key);
        try
        {
            using var res = await http.SendAsync(req);
            var text = await res.Content.ReadAsStringAsync();
            JsonElement j;
            try { j = JsonDocument.Parse(text).RootElement.Clone(); } catch (JsonException) { j = JsonSerializer.SerializeToElement(new { error = text }); }
            var err = !res.IsSuccessStatusCode && j.ValueKind == JsonValueKind.Object && j.TryGetProperty("error", out var e) ? e.ToString() : "";
            Log($"POST {path} -> {(res.IsSuccessStatusCode ? "ok" : err)}");
            return (res.IsSuccessStatusCode, j);
        }
        catch (Exception e) when (e is HttpRequestException or TaskCanceledException)
        {
            return (false, JsonSerializer.SerializeToElement(new { error = "Can't reach the pool" }));
        }
    }

    public Task<(bool Ok, JsonElement Body)> CancelAsync(string id) => PostAsync($"/api/jobs/{Uri.EscapeDataString(id)}/cancel");

    public Task<(bool Ok, JsonElement Body)> SetModeAsync(string mode) =>
        Conn?.Machine is { } m ? PostAsync($"/api/machines/{Uri.EscapeDataString(m)}/mode", new { mode }) : Task.FromResult((false, JsonSerializer.SerializeToElement(new { error = "This machine doesn't run jobs" })));

    /// <summary>The dashboard, signed in with a one-time link when there is a key.</summary>
    public async Task<string?> DashboardUrlAsync(string path = "")
    {
        var c = Conn;
        if (c is null) return null;
        if (c.Key is not null && path.Length == 0)
        {
            var (ok, j) = await PostAsync("/api/signin-links");
            if (ok && j.TryGetProperty("url", out var u)) return u.GetString();
        }
        return c.Url + path;
    }

    public void Dispose()
    {
        stop.Cancel();
        http?.Dispose();
    }
}
