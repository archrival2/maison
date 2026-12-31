// The indicator's rules (docs/indicators.md), ported from indicators/gnome/.../model.js; its node tests are the
// reference cases, repeated in SelfTest below (MaisonIndicator.exe --selftest).
using System.Globalization;
using System.Text.Json.Serialization;

namespace Maison.Indicator;

public record Slots(int Used, int Max);
public record PoolSummary(int WorkersOnline, int Workers, Slots Slots, int Running, int Queued, bool LastFailed);
public record WorkerView(string Id, bool Online, bool Healthy, string Os, Slots Slots, string Mode, string? Busy = null, string? Problem = null, bool ModeLocked = false);
public record JobProgress(double Done, double Total);
public record JobTests(int Total, int Failed);
public record JobView(string Id, string Title, string Status, string? Worker, double CreatedAt)
{
    public string? Piece { get; init; }
    public double? StartedAt { get; init; }
    public double? FinishedAt { get; init; }
    public double? DurationSec { get; init; }
    public string? Stage { get; init; }
    public Dictionary<string, double>? Timings { get; init; }
    public JobProgress? Progress { get; init; }
    public JobTests? Tests { get; init; }
    public string? Note { get; init; }
}
public record PoolState(PoolSummary Pool, List<WorkerView> Workers, List<JobView> Jobs, string Models);
public record Finished(JobView Job, string Headline, bool Mine, string? Path = null);
public record Note(string Title, string Body, string Url, bool Urgent);

public static class Model
{
    public static readonly TimeSpan Silence = TimeSpan.FromSeconds(35);

    public static TimeSpan ReconnectDelay(int attempt) => TimeSpan.FromSeconds(attempt switch { 0 => 1, 1 => 2, 2 => 5, _ => 10 });

    public static string IconState(PoolState? s, bool connected) =>
        !connected || s is null ? "unreachable" : s.Pool.Running > 0 ? "running" : s.Pool.LastFailed ? "failed" : "idle";

    public static string Clock(double sec)
    {
        var s = Math.Max(0, (int)Math.Round(sec, MidpointRounding.AwayFromZero));
        int h = s / 3600, m = s % 3600 / 60, r = s % 60;
        return h > 0 ? $"{h}:{m:00}:{r:00}" : $"{m}:{r:00}";
    }

    public static string SummaryLine(PoolState s)
    {
        var p = s.Pool;
        var jobs = p.Running > 0 || p.Queued > 0 ? $"{p.Running} running{(p.Queued > 0 ? $", {p.Queued} waiting" : "")}" : "no jobs running";
        return $"{p.WorkersOnline} of {p.Workers} machines online · {p.Slots.Used} of {p.Slots.Max} slots · {jobs}";
    }

    public static string WorkerLine(WorkerView w)
    {
        var what = !w.Online ? "offline"
            : !w.Healthy ? "can't run jobs" + (w.Problem is null ? "" : $": {w.Problem}")
            : w.Mode == "paused" ? "paused"
            : w.Mode == "on-request" ? "when asked"
            : w.Busy is not null ? $"busy: {w.Busy}" : "";
        return $"{w.Id}   {(w.Online ? $"{w.Slots.Used}/{w.Slots.Max}" : "-")}{(what.Length > 0 ? $"   {what}" : "")}";
    }

    static readonly Dictionary<string, string> Marks = new() { ["passed"] = "✓", ["failed"] = "✗", ["error"] = "✗", ["timeout"] = "✗", ["cancelled"] = "–", ["running"] = "▶", ["queued"] = "…" };

    /// <summary>now: milliseconds since 1970, like the coordinator's times.</summary>
    public static string JobLine(JobView j, double now)
    {
        var parts = new List<string> { j.Title + (j.Piece is null ? "" : $" ({j.Piece})") };
        if (j.Worker is not null) parts.Add(j.Worker);
        if (j.Status == "running")
        {
            var so = j.StartedAt is double st ? " " + Clock((now - st) / 1000) : "";
            var pr = j.Progress is null ? "" : $" {(int)j.Progress.Done}/{(int)j.Progress.Total}";
            parts.Add($"{j.Stage ?? "running"}{so}{pr}");
        }
        else if (j.Status == "queued") parts.Add($"waiting {Clock((now - j.CreatedAt) / 1000)}");
        else
        {
            var t = new[] { "prep", "build", "test" }.Where(k => j.Timings?.GetValueOrDefault(k, 0) >= 1).Select(k => $"{k} {Clock(j.Timings![k])}").ToList();
            parts.Add($"{(j.DurationSec is double d ? Clock(d) : j.Status)}{(t.Count > 1 ? $" ({string.Join(", ", t)})" : "")}");
            if (j.Status == "failed" && j.Tests is { Failed: > 0 } tt) parts.Add($"{tt.Failed} of {tt.Total} tests");
        }
        return $"{Marks.GetValueOrDefault(j.Status, "·")} {string.Join(" · ", parts)}";
    }

    /// <summary>What runs, then what waits, at most `max`, and how many more; of the finished ones only the latest, if it failed.</summary>
    public static (List<JobView> Jobs, int More) MenuJobs(PoolState s, int max = 5)
    {
        var active = s.Jobs.Where(j => j.Status == "running").Concat(s.Jobs.Where(j => j.Status == "queued")).ToList();
        var jobs = active.Take(max).ToList();
        if (s.Pool.LastFailed && s.Jobs.FirstOrDefault(j => !Cancellable(j) && j.Piece is null) is { } last) jobs.Add(last);
        return (jobs, Math.Max(0, active.Count - max));
    }

    /// <summary>null when no local model is loaded.</summary>
    public static string? ModelsLine(PoolState s) => s.Models == "no local model loaded" ? null : $"Local models: {s.Models}";

    public static bool Cancellable(JobView j) => j.Status is "running" or "queued";

    /// <summary>Which jobs notify, as the `notifications` file in the indicator's folder has it, and as the menu says it.</summary>
    public static readonly (string Choice, string Label)[] Notify = [("all", "Every job"), ("failures", "Only failures"), ("off", "Off")];

    /// <summary>What that file says: every job when it's missing or says something else.</summary>
    public static string NotifyChoice(string? text) => Notify.FirstOrDefault(x => x.Choice == text?.Trim()).Choice ?? "all";

    /// <summary>null for other machines' jobs, cancelled ones, and those the user doesn't want to hear of.</summary>
    public static Note? Notification(Finished f, string dashboard, string choice = "all")
    {
        if (!f.Mine || f.Job.Status == "cancelled" || choice == "off" || (choice == "failures" && f.Job.Status == "passed")) return null;
        var word = f.Job.Status switch { "timeout" => "timed out", var s => s };
        return new Note($"Maison: {word}", f.Headline, dashboard.TrimEnd('/') + (f.Path ?? $"/jobs/{Uri.EscapeDataString(f.Job.Id)}"), f.Job.Status != "passed");
    }

    public static readonly (string Mode, string Label)[] Modes = [("normal", "Any time"), ("on-request", "When asked"), ("paused", "Paused")];

    /// <summary>The dashboard's page for this machine's mode when the icon isn't allowed to change it, else null.</summary>
    public static string? ModePage(WorkerView w) => w.ModeLocked ? $"/settings#machine-{Uri.EscapeDataString(w.Id)}" : null;

    public static Uri EventsUrl(string b, string host)
    {
        b = b.TrimEnd('/');
        if (b.StartsWith("http")) b = "ws" + b[4..];
        return new Uri($"{b}/events?host={Uri.EscapeDataString(host)}");
    }
}

public static class SelfTest
{
    static int failed;
    static void Eq(object? a, object? b, string what)
    {
        if (!Equals(a, b)) { failed++; Console.Error.WriteLine($"FAIL {what}: {a} != {b}"); }
    }

    public static int Run()
    {
        var pool = new PoolSummary(4, 5, new Slots(3, 12), 2, 1, false);
        var s = new PoolState(pool, [], [], "");
        Eq(Model.IconState(s, false), "unreachable", "icon unreachable");
        Eq(Model.IconState(s, true), "running", "icon running");
        Eq(Model.IconState(s with { Pool = pool with { Running = 0, LastFailed = true } }, true), "failed", "icon failed");
        Eq(Model.SummaryLine(s), "4 of 5 machines online · 3 of 12 slots · 2 running, 1 waiting", "summary");
        Eq(Model.WorkerLine(new("pc-1", true, true, "w", new(2, 4), "on-request")), "pc-1   2/4   when asked", "worker on-request");
        Eq(Model.WorkerLine(new("laptop", false, true, "l", new(0, 3), "normal")), "laptop   -   offline", "worker offline");
        Eq(Model.WorkerLine(new("mini", true, false, "m", new(0, 2), "normal", Problem: "disk low")), "mini   0/2   can't run jobs: disk low", "worker unhealthy");
        Eq(Model.WorkerLine(new("pc-2", true, true, "w", new(1, 4), "paused")), "pc-2   1/4   paused", "worker paused");
        Eq(Model.WorkerLine(new("wsl", true, true, "l", new(0, 2), "normal", Busy: "GPU busy with another program")), "wsl   0/2   busy: GPU busy with another program", "worker busy");
        Eq(Model.ModePage(new("pc-2", true, true, "w", new(1, 4), "paused")), null, "the mode is changed in the menu");
        Eq(Model.ModePage(new("pc 2", true, true, "w", new(1, 4), "normal", ModeLocked: true)), "/settings#machine-pc%202", "only the dashboard can change the mode");
        static string Jobs(PoolSummary p, params (string Id, string Status)[] all)
        {
            var (jobs, more) = Model.MenuJobs(new(p, [], [.. all.Select(x => new JobView(x.Id, "t", x.Status, null, 0))], ""));
            return $"{string.Join(",", jobs.Select(j => j.Id))}+{more}";
        }
        Eq(Jobs(pool, ("q1", "queued"), ("r1", "running"), ("d1", "passed"), ("d2", "failed")), "r1,q1+0", "no finished jobs");
        Eq(Jobs(pool with { LastFailed = true }, ("d1", "failed"), ("d2", "passed")), "d1+0", "the failed one the icon warns about");
        Eq(Jobs(pool with { LastFailed = true }, [.. Enumerable.Range(1, 8).Select(i => ($"r{i}", "running")), ("d1", "failed")]), "r1,r2,r3,r4,r5,d1+3", "five at most");
        Eq(Model.ModelsLine(s with { Models = "no local model loaded" }), null, "no model");
        Eq(Model.ModelsLine(s with { Models = "q on pc-2" }), "Local models: q on pc-2", "a model");
        double now = 1_000_000_000;
        Eq(Model.Clock(9) + Model.Clock(75) + Model.Clock(3725), "0:091:151:02:05", "clock");
        Eq(Model.JobLine(new("j-1", "maison node/test", "running", "pc-2", 0) { StartedAt = now - 72_000, Stage = "test" }, now), "▶ maison node/test · pc-2 · test 1:12", "job running");
        Eq(Model.JobLine(new("j-1", "render shot.blend", "running", "pc-2", 0) { Piece = "2/3", StartedAt = now - 5000, Stage = "build", Progress = new(4, 10) }, now), "▶ render shot.blend (2/3) · pc-2 · build 0:05 4/10", "job piece");
        Eq(Model.JobLine(new("j-1", "x", "queued", null, now - 3000), now), "… x · waiting 0:03", "job queued");
        Eq(Model.JobLine(new("j-1", "maison node/test", "passed", "pc-1", 0) { DurationSec = 134, Timings = new() { ["queue"] = 0, ["prep"] = 2.1, ["test"] = 130.2 } }, now), "✓ maison node/test · pc-1 · 2:14 (prep 0:02, test 2:10)", "job passed");
        Eq(Model.JobLine(new("j-1", "maison node/test", "failed", "pc-2", 0) { DurationSec = 61, Tests = new(181, 1) }, now), "✗ maison node/test · pc-2 · 1:01 · 1 of 181 tests", "job failed");
        var f = new Finished(new("j-1", "t", "failed", null, 0), "maison node/test failed on pc-2: 1 of 181 tests", true);
        Eq(Model.Notification(f, "http://c:7878/"), new Note("Maison: failed", f.Headline, "http://c:7878/jobs/j-1", true), "notification");
        Eq(Model.Notification(f with { Mine = false }, "http://c"), null, "quiet for others");
        Eq(Model.Notification(f with { Path = "/groups/g-1" }, "http://c")?.Url, "http://c/groups/g-1", "group url");
        string Said(string choice) => string.Join(",", new[] { "passed", "failed", "error", "timeout", "cancelled" }.Where(st => Model.Notification(f with { Job = f.Job with { Status = st } }, "http://c", choice) is not null));
        Eq(Said("all"), "passed,failed,error,timeout", "a cancelled job is quiet");
        Eq(Said("failures"), "failed,error,timeout", "only failures");
        Eq(Said("off"), "", "notifications off");
        Eq(string.Join(",", new[] { null, "", "sometimes", "failures\r\n", "off" }.Select(Model.NotifyChoice)), "all,all,all,failures,off", "every job unless the file says otherwise");
        Eq(string.Join(",", new[] { 0, 1, 2, 3, 9 }.Select(a => Model.ReconnectDelay(a).TotalSeconds.ToString(CultureInfo.InvariantCulture))), "1,2,5,10,10", "reconnect");
        Eq(Model.EventsUrl("https://c:7878/", "box 1").AbsoluteUri, "wss://c:7878/events?host=box%201", "events url");
        var d = Directory.CreateTempSubdirectory("maison-newer-").FullName;
        string Exe(string dir, string text)
        {
            Directory.CreateDirectory(Path.Combine(d, dir));
            foreach (var x in new[] { "exe", "dll" }) File.WriteAllText(Path.Combine(d, dir, "MaisonIndicator." + x), text);
            return Path.Combine(d, dir, "MaisonIndicator.exe");
        }
        string one = Exe("one", "1"), two = Exe("two", "22");
        var was = Newer.Stamp(one);
        Eq(Newer.Pick(one, was, null), null, "no update");
        Eq(Newer.Pick(one, was, $"\"{one}\""), null, "the Run key names this one");
        Eq(Newer.Pick(one, was, $"\"{two}\""), two, "the Run key names an update");
        Eq(Newer.Pick(one, was, $"\"{Path.Combine(d, "gone", "MaisonIndicator.exe")}\""), null, "an update that isn't there");
        Exe("one", "333");
        Eq(Newer.Pick(one, was, null), one, "an update in the same place");
        Environment.SetEnvironmentVariable("MAISON_INDICATOR_HOME", Path.Combine(d, "home"));
        Eq(Pool.Notify, "all", "no choice made yet");
        Pool.Notify = "failures";
        Eq(Pool.Notify, "failures", "the choice is kept");
        Directory.Delete(d, true);
        Console.WriteLine(failed == 0 ? "selftest: all passed" : $"selftest: {failed} failed");
        return failed == 0 ? 0 : 1;
    }
}
