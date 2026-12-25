// Opens Maison setup in the browser, which offers the dashboard on a PC that is set up. It has no window of its own; it
// stays until setup ends, to say so when setup couldn't start.
using System;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Text;
using System.Windows.Forms;

namespace Maison
{
    static class Launcher
    {
        [STAThread]
        static int Main()
        {
            Application.EnableVisualStyles();
            var here = AppDomain.CurrentDomain.BaseDirectory;
            var node = Prereqs.FindNode(null, out _);
            if (node == null) return Stopped("Maison needs Node, which isn't installed. Install it from https://nodejs.org, then open Maison again.");
            var psi = new ProcessStartInfo(node, $"\"{Path.Combine(here, "lib", "maison.mjs")}\" setup --browser")
            {
                UseShellExecute = false, CreateNoWindow = true, RedirectStandardError = true, StandardErrorEncoding = Encoding.UTF8,
                WorkingDirectory = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),
            };
            // A program that was installed a moment ago isn't in this one's PATH, and setup looks for programs there.
            psi.EnvironmentVariables["PATH"] = string.Join(";", Prereqs.PathDirs());
            using (var p = Process.Start(psi))
            {
                var said = p.StandardError.ReadToEnd();
                p.WaitForExit();
                return p.ExitCode == 0 ? 0 : Stopped(string.Join("\n", said.Trim().Split('\n').Reverse().Take(6).Reverse()));
            }
        }

        static int Stopped(string why)
        {
            MessageBox.Show(why, "Maison setup stopped", MessageBoxButtons.OK, MessageBoxIcon.Error);
            return 1;
        }
    }
}
