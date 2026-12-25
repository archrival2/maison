// Finding what Maison needs on a Windows PC, for the installer's window (ui/), its actions (actions/) and the Maison
// shortcut (launcher/). Compiled into each of them.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using Microsoft.Win32;

namespace Maison
{
    /// <summary>A program Maison needs and this PC doesn't have.</summary>
    public class Missing
    {
        /// <summary>Its name, and what it is for when that isn't obvious.</summary>
        public string Name, What;
        /// <summary>Its winget id, and where to get it without winget.</summary>
        public string Id, Page;
        /// <summary>One sentence: Maison needs it, and it isn't there or is too old.</summary>
        public string Why;
    }

    public static class Prereqs
    {
        /// <summary>The PATH a program started now would get: this process's, which may be older, and the registry's.</summary>
        public static List<string> PathDirs()
        {
            var parts = new List<string>();
            parts.AddRange((Environment.GetEnvironmentVariable("PATH") ?? "").Split(';'));
            // The machine's PATH as it is now: a program winget just installed isn't in this process's PATH yet.
            using (var k = Registry.LocalMachine.OpenSubKey(@"SYSTEM\CurrentControlSet\Control\Session Manager\Environment"))
                parts.AddRange(((k?.GetValue("Path", "", RegistryValueOptions.None) as string) ?? "").Split(';'));
            using (var k = Registry.CurrentUser.OpenSubKey("Environment"))
                parts.AddRange(((k?.GetValue("Path", "", RegistryValueOptions.None) as string) ?? "").Split(';'));
            // Where winget puts the programs it links.
            parts.Add(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "WinGet", "Links"));
            parts.Add(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Microsoft", "WinGet", "Links"));
            return parts.Select(p => p.Trim().Trim('"')).Where(p => p.Length > 0).Distinct(StringComparer.OrdinalIgnoreCase).ToList();
        }

        public static string OnPath(string exe)
        {
            foreach (var d in PathDirs())
            {
                try
                {
                    var f = Path.Combine(d, exe);
                    if (File.Exists(f)) return f;
                }
                catch (ArgumentException) { }
            }
            return null;
        }

        static string FromRegistry(string key, string value, string rel)
        {
            foreach (var view in new[] { RegistryView.Registry64, RegistryView.Registry32 })
            {
                using (var b = RegistryKey.OpenBaseKey(RegistryHive.LocalMachine, view))
                using (var k = b.OpenSubKey(key))
                {
                    var dir = k?.GetValue(value) as string;
                    if (string.IsNullOrEmpty(dir)) continue;
                    var f = Path.Combine(dir, rel);
                    if (File.Exists(f)) return f;
                }
            }
            return null;
        }

        /// <summary>Where Maison is installed, or null.</summary>
        public static string InstalledAt()
        {
            var f = FromRegistry(@"SOFTWARE\Maison", "InstallPath", @"bin\maison.cmd");
            return f == null ? null : Path.GetDirectoryName(Path.GetDirectoryName(f));
        }

        public static (int code, string output) Run(string exe, string args, int timeoutMs = 600_000)
        {
            var psi = new ProcessStartInfo(exe, args) { UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true, RedirectStandardError = true, StandardOutputEncoding = Encoding.UTF8, StandardErrorEncoding = Encoding.UTF8 };
            using (var p = new Process { StartInfo = psi })
            {
                var sb = new StringBuilder();
                p.OutputDataReceived += (s, e) => { if (e.Data != null) lock (sb) sb.AppendLine(e.Data); };
                p.ErrorDataReceived += (s, e) => { if (e.Data != null) lock (sb) sb.AppendLine(e.Data); };
                p.Start();
                p.BeginOutputReadLine();
                p.BeginErrorReadLine();
                if (!p.WaitForExit(timeoutMs))
                {
                    try { p.Kill(); } catch (InvalidOperationException) { }
                    return (-1, sb + $"(stopped after {timeoutMs / 1000} s)");
                }
                p.WaitForExit();
                return (p.ExitCode, sb.ToString().Trim());
            }
        }

        static bool Runs(string node, string check) => Run(node, "-e \"" + check.Replace("\"", "\\\"") + "\"", 30_000).code == 0;

        /// <summary>
        /// A Node that Maison runs on: where its own installer registers it, then PATH. Null without one; `other` is then
        /// one that is too old, if there is any. `check` is the rule as a script, from packages/shared.
        /// </summary>
        public static string FindNode(string check, out string other)
        {
            other = null;
            foreach (var n in new[] { FromRegistry(@"SOFTWARE\Node.js", "InstallPath", "node.exe"), OnPath("node.exe") })
            {
                if (n == null) continue;
                if (check == null || Runs(n, check)) return n;
                other = other ?? n;
            }
            return null;
        }

        public static bool IsAdministrators(SecurityIdentifier who) => who != null && (who.IsWellKnown(WellKnownSidType.LocalSystemSid) || who.IsWellKnown(WellKnownSidType.BuiltinAdministratorsSid)
            || who.Value == "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464"); // Windows' own installer

        /// <summary>
        /// Whether only administrators can change this program, what lies beside it, or a folder on the way to it: the
        /// system account runs nothing else.
        /// </summary>
        public static bool AdministratorsOnly(string file)
        {
            const FileSystemRights take = FileSystemRights.Delete | FileSystemRights.DeleteSubdirectoriesAndFiles | FileSystemRights.ChangePermissions | FileSystemRights.TakeOwnership;
            const FileSystemRights write = take | FileSystemRights.WriteData | FileSystemRights.AppendData;
            const int generic = 0x50000000; // GENERIC_ALL, GENERIC_WRITE
            try
            {
                var beside = Path.GetDirectoryName(Path.GetFullPath(file));
                for (var at = Path.GetFullPath(file); at != null; at = Path.GetDirectoryName(at))
                {
                    // A link has a target of its own to look at, which can change.
                    if (Path.GetDirectoryName(at) != null && (File.GetAttributes(at) & FileAttributes.ReparsePoint) != 0) return false;
                    var acl = File.Exists(at) ? (FileSystemSecurity)File.GetAccessControl(at) : Directory.GetAccessControl(at);
                    if (!IsAdministrators((SecurityIdentifier)acl.GetOwner(typeof(SecurityIdentifier)))) return false;
                    // Further up, making something new next to it does no harm.
                    var bad = (int)(at.Length >= beside.Length ? write : take) | generic;
                    foreach (FileSystemAccessRule r in acl.GetAccessRules(true, true, typeof(SecurityIdentifier)))
                        if (r.AccessControlType == AccessControlType.Allow && (r.PropagationFlags & PropagationFlags.InheritOnly) == 0 && ((int)r.FileSystemRights & bad) != 0 && !IsAdministrators((SecurityIdentifier)r.IdentityReference)) return false;
                }
                return true;
            }
            catch (Exception) { return false; }
        }

        /// <summary>
        /// The Node that the system account may run: the one found, when an administrator started the installer or only
        /// administrators can change it; else the PC's own, when it is new enough; else null.
        /// </summary>
        public static string NodeForSystem(string found, bool administrator, string check)
        {
            if (string.IsNullOrEmpty(found)) return null;
            if (administrator || AdministratorsOnly(found)) return found;
            var own = FromRegistry(@"SOFTWARE\Node.js", "InstallPath", "node.exe");
            return own != null && AdministratorsOnly(own) && Runs(own, check) ? own : null;
        }

        public static List<Missing> Find(string check, string rule, out string node)
        {
            var need = new List<Missing>();
            node = FindNode(check, out var other);
            if (node == null)
            {
                var v = other == null ? null : Run(other, "--version", 30_000).output.Trim();
                need.Add(new Missing
                {
                    Name = "Node 24", What = v == null ? null : $"replaces Node {v.TrimStart('v')}", Id = "OpenJS.NodeJS.LTS", Page = "https://nodejs.org/en/download",
                    Why = other != null ? $"Maison needs {rule}. Installed: {v} ({other})." : $"Maison needs {rule}. It isn't installed.",
                });
            }
            if ((FromRegistry(@"SOFTWARE\GitForWindows", "InstallPath", @"cmd\git.exe") ?? OnPath("git.exe")) == null)
                need.Add(new Missing { Name = "Git", Id = "Git.Git", Page = "https://git-scm.com/downloads/win", Why = "Maison needs Git. It isn't installed." });
            return need;
        }

        public static string Winget() => OnPath("winget.exe");

        /// <summary>
        /// Installs one program with winget. Only after the person chose it, and was told that this accepts the package's
        /// agreements and the winget source's for them.
        /// </summary>
        public static (int code, string output) Install(string winget, Missing m) =>
            Run(winget, "install --exact --accept-package-agreements --accept-source-agreements --id " + m.Id, 1_800_000);
    }
}
