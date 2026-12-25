// The scheduled tasks that Maison runs from (packages/cli/src/setup-service.ts makes them), for the installer's window
// (ui/) and its actions (actions/). Versions before 0.2 made Windows services of the same names.
using System;
using System.IO;
using System.Net;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Text.RegularExpressions;

namespace Maison
{
    public static class Tasks
    {
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern bool WaitNamedPipe(string name, int timeoutMs);

        static (int code, string output) Schtasks(string args) => Prereqs.Run(Path.Combine(Environment.SystemDirectory, "schtasks.exe"), args, 60_000);

        /// <summary>The task as XML, or null when there is none, or none that this user may see.</summary>
        static string Xml(string name)
        {
            var r = Schtasks($"/query /tn {name} /xml");
            return r.code == 0 ? r.output : null;
        }

        public static bool Exists(string name) => Xml(name) != null;

        /// <summary>Whether its program runs: it has a pipe of the task's name for as long (packages/shared/src/windows-task.ts).</summary>
        public static bool Runs(string name) => WaitNamedPipe(@"\\.\pipe\" + name, 1) || Marshal.GetLastWin32Error() != 2;

        /// <summary>
        /// Whether an administrator made it: anyone can make a task of this name while there is none, and the system
        /// account does what a task says.
        /// </summary>
        public static bool ByAdministrator(string name)
        {
            object Call(object o, string method, params object[] args) => o.GetType().InvokeMember(method, BindingFlags.InvokeMethod, null, o, args);
            try
            {
                var service = Activator.CreateInstance(Type.GetTypeFromProgID("Schedule.Service"));
                Call(service, "Connect");
                var sddl = (string)Call(Call(Call(service, "GetFolder", "\\"), "GetTask", name), "GetSecurityDescriptor", 1);
                return Prereqs.IsAdministrators(new RawSecurityDescriptor(sddl).Owner);
            }
            catch (Exception) { return false; }
        }

        /// <summary>The program and its arguments, as maison setup wrote them.</summary>
        static string Arguments(string xml) => WebUtility.HtmlDecode(Regex.Match(xml, "<Arguments>(.*?)</Arguments>", RegexOptions.Singleline).Groups[1].Value);

        /// <summary>The data folder that the task's program was given, or null.</summary>
        public static string Data(string name)
        {
            var xml = Xml(name);
            var m = xml == null ? Match.Empty : Regex.Match(Arguments(xml), "--data (?:\"([^\"]+)\"|(\\S+))");
            return !m.Success ? null : m.Groups[1].Success ? m.Groups[1].Value : m.Groups[2].Value;
        }

        static bool WaitUntil(string name, bool runs, int seconds)
        {
            for (var i = 0; i < seconds * 2 && Runs(name) != runs; i++) System.Threading.Thread.Sleep(500);
            return Runs(name) == runs;
        }

        /// <summary>
        /// Turns the task off, since it starts every minute, and stops its program. False when there was none, or it was off
        /// already. The program that stops it is only the one of this name in `folder`, Maison's own, and only for a task
        /// that an administrator made: this is the system account.
        /// </summary>
        public static bool Stop(string name, string folder, string node, Action<string> log)
        {
            var xml = Xml(name);
            if (xml == null || Regex.IsMatch(xml, @"<Enabled>\s*false\s*</Enabled>")) return false;
            log($"{name}: turned off ({Schtasks($"/change /tn {name} /disable").code})");
            var args = Arguments(xml);
            var entry = Path.Combine(folder, "lib", name.Replace("maison-", "") + ".mjs");
            var ours = args.StartsWith($"\"{entry}\" service run ", StringComparison.OrdinalIgnoreCase) || args.StartsWith($"{entry} service run ", StringComparison.OrdinalIgnoreCase);
            if (Runs(name) && ours && ByAdministrator(name) && !string.IsNullOrEmpty(node))
            {
                var r = Prereqs.Run(node, args.Replace(" service run ", " service stop "), 60_000);
                log($"{name}: asked to stop ({r.code}) {r.output}");
            }
            // Its program stops by itself when the task's has gone.
            if (!WaitUntil(name, false, 2)) log($"{name}: ended ({Schtasks($"/end /tn {name}").code})");
            log($"{name}: {(WaitUntil(name, false, 10) ? "stopped" : "still runs")}");
            return true;
        }

        /// <summary>Ends and deletes a task that an administrator made, when there is no Node for maison setup uninstall.</summary>
        public static void Remove(string name, Action<string> log)
        {
            if (ByAdministrator(name)) log($"{name}: ended ({Schtasks($"/end /tn {name}").code}), removed ({Schtasks($"/delete /tn {name} /f").code})");
        }

        public static void Start(string name, Action<string> log)
        {
            log($"{name}: turned on ({Schtasks($"/change /tn {name} /enable").code}), started ({Schtasks($"/run /tn {name}").code})");
            log($"{name}: {(WaitUntil(name, true, 30) ? "runs" : "doesn't run yet")}");
        }
    }
}
