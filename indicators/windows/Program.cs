// Maison's tray indicator for Windows: a NotifyIcon with the pool's state and a menu, balloon/toast
// notifications for jobs submitted from this machine, one WebSocket (Pool.cs). With MAISON_INDICATOR_DEV set it also
// reads commands on stdin (state, cancel ID, mode M, notify C, quit) that call the same code as the menu, for Maison's own
// checks; it never listens on a port. --selftest runs the model's reference cases.
using System.Diagnostics;
using System.Text.Json;

namespace Maison.Indicator;

static class Program
{
    [STAThread]
    static int Main(string[] args)
    {
        if (args.Contains("--selftest")) return SelfTest.Run();
        using var single = new Mutex(true, @"Local\maison-indicator", out var first);
        if (!first) return 0;
        ApplicationConfiguration.Initialize();
        Application.Run(new TrayApp());
        // The new one starts only when there is no other.
        single.Dispose();
        if (Newer.Found is { } exe) Process.Start(new ProcessStartInfo(exe) { UseShellExecute = false, WorkingDirectory = Path.GetTempPath() });
        return 0;
    }
}

/// <summary>
/// An update puts another version where this program is, or in the user's Run key (packages/cli/src/setup-indicator.ts).
/// It is another one when its file is: where it is says nothing, as both can be the same folder by two names.
/// </summary>
static class Newer
{
    static readonly string me = Environment.ProcessPath!;
    static (long, DateTime) was;
    public static string? Found { get; private set; }

    public static void Start() => was = Stamp(me);

    public static bool Look()
    {
        using var k = Microsoft.Win32.Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\Run");
        return (Found = Pick(me, was, k?.GetValue("Maison") as string)) is not null;
    }

    public static string? Pick(string me, (long, DateTime) was, string? run)
    {
        var to = run?.Trim('"') is { } r && r.EndsWith("MaisonIndicator.exe", StringComparison.OrdinalIgnoreCase) ? r : me;
        var now = Stamp(to);
        return now != default && now != was ? to : null;
    }

    /// <summary>The .dll beside the .exe: that is the program, and the .exe only starts it.</summary>
    public static (long, DateTime) Stamp(string exe)
    {
        var f = new FileInfo(Path.ChangeExtension(exe, ".dll"));
        return f.Exists && File.Exists(exe) ? (f.Length, f.LastWriteTimeUtc) : default;
    }
}

/// <summary>Maison's icon as the tray shows it: with a dot while jobs run or after one failed, and grey when the pool doesn't answer.</summary>
static class Icons
{
    static readonly Dictionary<string, Icon> made = [];

    public static Icon For(string state) => made.TryGetValue(state, out var i) ? i : made[state] = Make(state);

    static Icon Make(string state)
    {
        var size = SystemInformation.SmallIconSize;
        using var file = typeof(Icons).Assembly.GetManifestResourceStream("maison.ico")!;
        using var own = new Icon(file, size);
        using var from = own.ToBitmap();
        using var to = new Bitmap(size.Width, size.Height);
        using (var g = Graphics.FromImage(to))
        {
            g.SmoothingMode = System.Drawing.Drawing2D.SmoothingMode.AntiAlias;
            g.InterpolationMode = System.Drawing.Drawing2D.InterpolationMode.HighQualityBicubic;
            g.PixelOffsetMode = System.Drawing.Drawing2D.PixelOffsetMode.HighQuality;
            var all = new Rectangle(Point.Empty, size);
            if (state == "unreachable")
            {
                using var grey = new System.Drawing.Imaging.ImageAttributes();
                grey.SetColorMatrix(new([[.3f, .3f, .3f, 0, 0], [.59f, .59f, .59f, 0, 0], [.11f, .11f, .11f, 0, 0], [0, 0, 0, .55f, 0], [0, 0, 0, 0, 1]]));
                g.DrawImage(from, all, 0, 0, from.Width, from.Height, GraphicsUnit.Pixel, grey);
            }
            else g.DrawImage(from, all);
            Color? dot = state switch { "running" => Color.FromArgb(0x3f, 0xc1, 0x5a), "failed" => Color.FromArgb(0xe5, 0x3a, 0x3f), _ => null };
            if (dot is { } c)
            {
                var d = size.Width * 0.5f;
                using var edge = new SolidBrush(Color.White);
                using var fill = new SolidBrush(c);
                g.FillEllipse(edge, size.Width - d, size.Height - d, d, d);
                g.FillEllipse(fill, size.Width - d + 1, size.Height - d + 1, d - 2, d - 2);
            }
        }
        // Four at most, kept for as long as the program runs: nothing to free.
        return Icon.FromHandle(to.GetHicon());
    }
}

sealed class TrayApp : ApplicationContext
{
    readonly Pool pool;
    readonly NotifyIcon icon;
    string? balloonUrl;
    string? lastError;

    public TrayApp()
    {
        Newer.Start();
        // The pool raises its events on this (the UI) thread.
        SynchronizationContext.SetSynchronizationContext(new WindowsFormsSynchronizationContext());
        pool = new Pool();
        icon = new NotifyIcon { Visible = true, Text = "Maison: connecting…", Icon = Icons.For("unreachable"), ContextMenuStrip = new ContextMenuStrip() };
        icon.BalloonTipClicked += (_, _) => { if (balloonUrl is not null) Open(balloonUrl); };
        icon.ContextMenuStrip.Opening += (_, _) => Rebuild();
        pool.Changed += Refresh;
        pool.JobFinished += Finished;
        pool.Start();
        Refresh();
        if (Environment.GetEnvironmentVariable("MAISON_INDICATOR_DEV") is not null) DevCommands();
    }

    void Refresh()
    {
        // The pool says something each time a machine starts again, and so after this one was updated.
        if (pool.Connected && Newer.Look()) { Pool.Log($"an update is here: {Newer.Found}"); ExitThread(); return; }
        var st = Model.IconState(pool.State, pool.Connected);
        icon.Icon = Icons.For(st);
        var tip = pool.Connected && pool.State is { } s ? Model.SummaryLine(s) : pool.Why;
        icon.Text = ("Maison: " + tip)[..Math.Min(127, ("Maison: " + tip).Length)];
        // A job someone has opened in the menu stays open; the next change, or the next time the menu opens, shows the rest.
        if (icon.ContextMenuStrip!.Visible && !icon.ContextMenuStrip.Items.OfType<ToolStripMenuItem>().Any(i => i.HasDropDownItems && i.DropDown.Visible)) Rebuild();
    }

    void Finished(Finished f)
    {
        var n = Model.Notification(f, pool.Conn?.Url ?? "", Pool.Notify);
        if (n is null) return;
        Pool.Log($"notify: {n.Title}: {n.Body}");
        balloonUrl = n.Url;
        icon.ShowBalloonTip(10_000, n.Title, n.Body, n.Urgent ? ToolTipIcon.Warning : ToolTipIcon.Info);
    }

    static void Open(string url)
    {
        try { Process.Start(new ProcessStartInfo(url) { UseShellExecute = true }); } catch { }
    }

    async void OpenDashboard(string path = "")
    {
        if (await pool.DashboardUrlAsync(path) is { } u) Open(u);
    }

    /// <summary>Maison in the Start menu: this PC's own page. Opened again, it goes back to the page it has open.</summary>
    static readonly string Setup = Path.Combine(Microsoft.Win32.Registry.GetValue(@"HKEY_LOCAL_MACHINE\SOFTWARE\Maison", "InstallPath", null) as string ?? "", "Maison.exe");

    async void Cancel(string id)
    {
        var (ok, j) = await pool.CancelAsync(id);
        lastError = ok ? null : Err(j);
    }

    async void SetMode(string mode)
    {
        var (ok, j) = await pool.SetModeAsync(mode);
        lastError = ok ? null : Err(j);
        if (!ok) icon.ShowBalloonTip(5000, "Maison", lastError ?? "failed", ToolTipIcon.Warning);
    }

    void SetNotify(string choice)
    {
        try { Pool.Notify = choice; }
        catch (Exception e) { icon.ShowBalloonTip(5000, "Maison", $"The choice of notifications wasn't saved: {e.Message}", ToolTipIcon.Warning); }
    }

    static string Err(JsonElement j) => j.ValueKind == JsonValueKind.Object && j.TryGetProperty("error", out var e) ? e.ToString() : "failed";

    void Rebuild()
    {
        var m = icon.ContextMenuStrip!;
        m.Items.Clear();
        ToolStripMenuItem Label(string t) => new(t) { Enabled = false };
        if (!pool.Connected || pool.State is not { } s)
        {
            m.Items.Add(Label(pool.Why));
            m.Items.Add("Reconnect now", null, (_, _) => pool.Reconnect());
        }
        else
        {
            var now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            m.Items.Add(Label(Model.SummaryLine(s)));
            m.Items.Add(new ToolStripSeparator());
            foreach (var w in s.Workers) m.Items.Add(Label(Model.WorkerLine(w)));
            var (jobs, more) = Model.MenuJobs(s);
            if (jobs.Count > 0) m.Items.Add(new ToolStripSeparator());
            foreach (var j in jobs)
            {
                var item = new ToolStripMenuItem(Model.JobLine(j, now));
                var id = j.Id;
                item.DropDownItems.Add("Open on the dashboard", null, (_, _) => OpenDashboard($"/jobs/{Uri.EscapeDataString(id)}"));
                item.DropDownItems.Add($"Copy \"maison logs {id}\"", null, (_, _) => Clipboard.SetText($"maison logs {id}"));
                if (Model.Cancellable(j)) item.DropDownItems.Add("Cancel", null, (_, _) => Cancel(id));
                m.Items.Add(item);
            }
            if (more > 0) m.Items.Add($"{more} more on the dashboard", null, (_, _) => OpenDashboard());
            var own = s.Workers.FirstOrDefault(w => w.Id == pool.Conn?.Machine);
            var models = Model.ModelsLine(s);
            if (own is not null || models is not null) m.Items.Add(new ToolStripSeparator());
            if (models is not null) m.Items.Add(Label(models));
            if (own is not null)
            {
                var sub = new ToolStripMenuItem($"This machine ({own.Id}): {Model.Modes.First(x => x.Mode == own.Mode).Label}");
                if (Model.ModePage(own) is { } page) sub.DropDownItems.Add("Change on the dashboard", null, (_, _) => OpenDashboard(page));
                else foreach (var (mode, label) in Model.Modes)
                    sub.DropDownItems.Add(new ToolStripMenuItem(label, null, (_, _) => SetMode(mode)) { Checked = mode == own.Mode });
                m.Items.Add(sub);
            }
            if (lastError is not null) m.Items.Add(Label(lastError));
        }
        m.Items.Add(new ToolStripSeparator());
        m.Items.Add("Open dashboard", null, (_, _) => OpenDashboard());
        if (File.Exists(Setup)) m.Items.Add("Setup for this PC", null, (_, _) => Open(Setup));
        var current = Pool.Notify;
        var notify = new ToolStripMenuItem($"Notifications: {Model.Notify.First(x => x.Choice == current).Label}");
        foreach (var (choice, label) in Model.Notify)
            notify.DropDownItems.Add(new ToolStripMenuItem(label, null, (_, _) => SetNotify(choice)) { Checked = choice == current });
        m.Items.Add(notify);
        m.Items.Add("Quit", null, (_, _) => ExitThread());
    }

    /// <summary>The menu as text (what `state` prints in dev mode).</summary>
    string MenuText()
    {
        if (!pool.Connected || pool.State is not { } s) return $"[unreachable] {pool.Why}";
        var now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        var lines = new List<string> { $"[{Model.IconState(s, true)}] {Model.SummaryLine(s)}" };
        lines.AddRange(s.Workers.Select(w => "  " + Model.WorkerLine(w)));
        var (jobs, more) = Model.MenuJobs(s);
        lines.AddRange(jobs.Select(j => "  " + Model.JobLine(j, now)));
        if (more > 0) lines.Add($"  {more} more on the dashboard");
        if (Model.ModelsLine(s) is { } models) lines.Add($"  {models}");
        if (s.Workers.FirstOrDefault(w => w.Id == pool.Conn?.Machine) is { } own) lines.Add($"  This machine ({own.Id}): {own.Mode}");
        lines.Add($"  Notifications: {Pool.Notify}");
        return string.Join("\n", lines);
    }

    void DevCommands()
    {
        Console.OutputEncoding = System.Text.Encoding.UTF8;
        var ui = SynchronizationContext.Current!;
        new Thread(() =>
        {
            string? line;
            while ((line = Console.In.ReadLine()) is not null)
            {
                var p = line.Split(' ', StringSplitOptions.RemoveEmptyEntries);
                ui.Post(async _ =>
                {
                    switch (p.FirstOrDefault())
                    {
                        case "state": Console.Out.WriteLine(MenuText()); break;
                        case "cancel" when p.Length > 1: { var (ok, j) = await pool.CancelAsync(p[1]); Console.Out.WriteLine($"cancel {(ok ? "ok" : Err(j))}"); break; }
                        case "mode" when p.Length > 1: { var (ok, j) = await pool.SetModeAsync(p[1]); Console.Out.WriteLine($"mode {(ok ? "ok" : Err(j))}"); break; }
                        case "notify" when p.Length > 1: SetNotify(p[1]); break;
                        case "quit": ExitThread(); break;
                        default: Console.Out.WriteLine("commands: state | cancel ID | mode normal|on-request|paused | notify all|failures|off | quit"); break;
                    }
                    Console.Out.Flush();
                }, null);
            }
        }) { IsBackground = true }.Start();
    }

    protected override void ExitThreadCore()
    {
        icon.Visible = false;
        icon.Dispose();
        pool.Dispose();
        base.ExitThreadCore();
    }
}
