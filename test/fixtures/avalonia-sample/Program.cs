using Avalonia;

namespace SampleApp;

static class Program
{
    [System.STAThread]
    public static int Main(string[] args) =>
        AppBuilder.Configure<App>().UsePlatformDetect().StartWithClassicDesktopLifetime(args);
}
