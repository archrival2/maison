using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Windows;
using System.Windows.Media;
using System.Windows.Media.Imaging;
using System.Windows.Threading;

namespace Maison.Setup
{
    static class Preview
    {
        [STAThread]
        static void Main(string[] args)
        {
            var dir = Directory.CreateDirectory(args.FirstOrDefault() ?? "pages").FullName;
            Action no = () => { };
            var node = new Missing { Name = "Node 24", Page = "https://nodejs.org/en/download" };
            var git = new Missing { Name = "Git", Page = "https://git-scm.com/downloads/win" };
            var news = new News { From = "0.2.0 (22 Dec, 16:09)", To = "0.3.0", Items = new[] { "Maison shows in the top bar, the menu bar or on the taskbar.", "An update says which version it replaces and what is new.", "Setup accepts a folder in which Maison left its own files.", "On Windows, services stop at once.", "Setup opens on a Mac whose screen is shared.", "A browser stays signed in for 30 days, not 24 hours." } };
            var pages = new Dictionary<string, Action<SetupWindow>>
            {
                ["install"] = w => w.Welcome(false, null, new Missing[0], true, null, no, no),
                ["install-needs"] = w => w.Welcome(false, null, new[] { node, git }, true, null, no, no),
                ["install-failed"] = w => w.Welcome(false, null, new[] { git }, true, "Git couldn't be installed (winget error -1978335212). Try again, or download it from https://git-scm.com/downloads/win.", no, no),
                ["install-no-winget"] = w => w.Welcome(false, null, new[] { node, git }, false, null, no, no),
                ["update"] = w => w.Welcome(true, news, new Missing[0], true, null, no, no),
                ["update-needs"] = w => w.Welcome(true, news, new[] { git }, true, null, no, no),
                ["working"] = w => { w.Working(Work.Install, no); w.Step("Copying program files"); },
                ["installed"] = w => w.Installed(web => { }), // the first choice is made
                ["updated"] = w => w.Done("Maison is updated", "Version 0.3.0 is installed. To open the dashboard, open Maison from the Start menu."),
                ["here"] = w => w.Here("0.3.0", no, no, no),
                ["remove"] = w => w.AskRemove(no, data => { }),
                ["removed"] = w => w.Done("Maison is removed", "Program files deleted. Settings and jobs are kept."),
                ["cancelled"] = w => w.Failed("Installation cancelled", "No changes were made.", null),
                ["failed"] = w => w.Failed("Installation failed", "2 installed files don't match the release's manifest, for example lib/worker.mjs. Download the installer again.", @"C:\Users\you\AppData\Local\Temp\MSI1a2b.LOG"),
            };
            foreach (var p in pages)
            {
                var w = new SetupWindow();
                p.Value(w);
                if (p.Key == "remove") Tick((DependencyObject)w.Content);
                var view = (FrameworkElement)w.Content;
                w.Content = null;
                var paper = new System.Windows.Controls.ContentControl { Content = view, FontFamily = w.FontFamily, FontSize = w.FontSize, Foreground = w.Foreground, Background = Brushes.White, Resources = w.Resources, UseLayoutRounding = true };
                var sheet = new System.Windows.Controls.Border { Background = Brushes.White, Child = paper };
                sheet.Measure(new Size(800, 540));
                sheet.Arrange(new Rect(0, 0, 800, 540));
                Dispatcher.CurrentDispatcher.Invoke(() => { }, DispatcherPriority.ApplicationIdle);
                var b = new RenderTargetBitmap(1200, 810, 144, 144, PixelFormats.Pbgra32);
                b.Render(sheet);
                var e = new PngBitmapEncoder();
                e.Frames.Add(BitmapFrame.Create(b));
                using (var f = File.Create(System.IO.Path.Combine(dir, p.Key + ".png"))) e.Save(f);
            }
            Console.WriteLine($"{pages.Count} pages in {dir}");
        }

        /// <summary>Tick the page's boxes, so that the picture shows a ticked one.</summary>
        static void Tick(DependencyObject o)
        {
            if (o is System.Windows.Controls.CheckBox c) c.IsChecked = true;
            foreach (var x in LogicalTreeHelper.GetChildren(o).OfType<DependencyObject>()) Tick(x);
        }
    }
}
