// Maison's MSI custom actions (packaging/README.md, "The Windows MSI").
//
// Immediate:
//   FindPrereqs     finds node.exe and git, and sets MAISON_NODE_EXE, MAISON_PREREQS_OK and MAISON_MISSING
//                   (each missing program, its winget command and download page). The installer's window (ui/) looks for
//                   them itself.
//   InstallPrereqs  runs winget for each one and waits (a quiet install with MAISON_INSTALL_PREREQS=1).
//   CloseIndicator  ends the tray app, whose files are about to change.
//   Prepare*        hand the deferred actions what they need (CustomActionData; a join code stays hidden).
// Deferred, as LocalSystem:
//   StopServices    stops Maison before the files change, and notes what ran: its scheduled tasks, or the services
//                   of a version before.
//   CheckManifest   checks every installed file against the release's manifest, and keeps which version this one replaced
//                   (previous.json, from which maison setup says what is new).
//   StartServices   starts what it stopped; also when the installation fails, after the old files are back.
//   RunAnswers      writes the MAISON_* properties to an answers file and runs `maison setup --answers` with it.
//   RemoveServices  turns the tray app off for every user, and runs `maison setup uninstall --role both --yes` (with --remove-data when ticked).
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Text.RegularExpressions;
using Microsoft.Win32;
using WixToolset.Dtf.WindowsInstaller;

namespace Maison.Msi
{
    public static class Actions
    {
        static readonly string[] Roles = { "coordinator", "worker" };
        static string StateFile => Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Windows), "Temp", "maison-msi-stopped.txt");

        static (int code, string output) Run(string exe, string args, int timeoutMs = 600_000) => Prereqs.Run(exe, args, timeoutMs);

        // ---- prerequisites (shared/Prereqs.cs) --------------------------------------------------------------------
        [CustomAction]
        public static ActionResult FindPrereqs(Session session)
        {
            var need = Prereqs.Find(session["MAISON_NODE_CHECK"], session["MAISON_NODE_RULE"], out var node);
            session["MAISON_NODE_EXE"] = node ?? "";
            // The commands shown to the user have no --accept flags, so running one by hand shows winget's own
            // agreement prompts.
            session["MAISON_MISSING"] = string.Join("\r\n\r\n", need.Select(n => $"{n.Why}\r\n  Install it with: winget install --id {n.Id} --exact\r\n  Or download it from {n.Page}"));
            session["MAISON_PREREQS_OK"] = need.Count == 0 ? "1" : "";
            session.Log($"Maison: node={node ?? "-"} missing={string.Join(", ", need.Select(n => n.Name))}");
            return ActionResult.Success;
        }

        [CustomAction]
        public static ActionResult InstallPrereqs(Session session)
        {
            var need = Prereqs.Find(session["MAISON_NODE_CHECK"], session["MAISON_NODE_RULE"], out _);
            var winget = Prereqs.Winget();
            if (winget == null) session.Log($"Maison: winget isn't on this machine, so nothing was installed. Still needed: {string.Join(", ", need.Select(n => n.Name))}. winget comes with App Installer from the Microsoft Store; or download each from its page.");
            else
                // One package at a time: winget stops at the first failure otherwise.
                foreach (var m in need)
                {
                    var r = Prereqs.Install(winget, m);
                    session.Log($"Maison: winget {m.Id}: exit {r.code}\n{r.output}");
                }
            return FindPrereqs(session);
        }

        // ---- data for the deferred actions -------------------------------------------------------------------
        static readonly string[] AnswerProps = { "MAISON_ROLE", "MAISON_URL", "MAISON_JOIN_CODE", "MAISON_DATA", "MAISON_WORK", "MAISON_FINGERPRINT", "MAISON_PORT", "MAISON_RUN_AS_SYSTEM", "MAISON_ANSWERS" };

        [CustomAction]
        public static ActionResult PrepareDeferred(Session session)
        {
            // Whoever starts the installer may name a Node, and the actions below run as the system account.
            var administrator = new WindowsPrincipal(WindowsIdentity.GetCurrent()).IsInRole(WindowsBuiltInRole.Administrator);
            var node = Prereqs.NodeForSystem(session["MAISON_NODE_EXE"], administrator, session["MAISON_NODE_CHECK"]) ?? "";
            if (node != session["MAISON_NODE_EXE"]) session.Log($"Maison: not only administrators can change {session["MAISON_NODE_EXE"]}, so the system account uses {(node == "" ? "none" : node)}");
            var common = new CustomActionData { ["INSTALLFOLDER"] = session["INSTALLFOLDER"], ["NODE"] = node };
            // Read before the old version's files go.
            var was = Changes.Installed(session["INSTALLFOLDER"]);
            var check = new CustomActionData { ["INSTALLFOLDER"] = session["INSTALLFOLDER"], ["PREVIOUS"] = was == null || was.BuiltAt == Changes.Parse(session["MAISON_BUILD"])?.BuiltAt ? "" : was.ToString() };
            session["MaisonCheckManifest"] = check.ToString();
            var me = WindowsIdentity.GetCurrent().User?.Value;
            session["MAISON_INDICATOR_ON"] = me != null && IndicatorEntry(me) != null ? "1" : "";
            session["MaisonStopServices"] = common.ToString();
            session["MaisonStartServices"] = common.ToString();
            var answers = new CustomActionData { ["INSTALLFOLDER"] = session["INSTALLFOLDER"], ["NODE"] = node };
            foreach (var p in AnswerProps) answers[p] = session[p];
            answers["ADMINISTRATOR"] = administrator ? "1" : "";
            session["MaisonRunAnswers"] = answers.ToString();
            var remove = new CustomActionData { ["INSTALLFOLDER"] = session["INSTALLFOLDER"], ["NODE"] = node, ["REMOVE_DATA"] = session["MAISON_REMOVE_DATA"] };
            session["MaisonRemoveServices"] = remove.ToString();
            return ActionResult.Success;
        }

        // ---- the tray app (indicators/windows): maison setup turns it on in the user's own Run key ----------------------
        const string RunKey = @"\Software\Microsoft\Windows\CurrentVersion\Run", RunValue = "Maison";
        static string IndicatorEntry(string user)
        {
            using (var k = Registry.Users.OpenSubKey(user + RunKey))
                return k?.GetValue(RunValue) is string s && s.IndexOf("MaisonIndicator.exe", StringComparison.OrdinalIgnoreCase) >= 0 ? s : null;
        }

        static void EndIndicator(Session session)
        {
            foreach (var p in Process.GetProcessesByName("MaisonIndicator"))
                using (p)
                    try { p.Kill(); p.WaitForExit(5000); }
                    catch (Exception e) { session.Log($"Maison: the tray app {p.Id} wasn't ended: {e.Message}"); }
        }

        [CustomAction]
        public static ActionResult CloseIndicator(Session session)
        {
            EndIndicator(session);
            return ActionResult.Success;
        }

        /// <summary>Off for every user who is signed in, with its settings, which hold a key.</summary>
        static void RemoveIndicator(Session session)
        {
            EndIndicator(session);
            foreach (var user in Registry.Users.GetSubKeyNames().Where(u => IndicatorEntry(u) != null))
                try
                {
                    using (var k = Registry.Users.OpenSubKey(user + RunKey, true)) k.DeleteValue(RunValue, false);
                    using (var p = Registry.LocalMachine.OpenSubKey(@"SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList\" + user))
                        if (p?.GetValue("ProfileImagePath") is string home)
                            foreach (var f in new[] { "connection.json", "indicator.log", "notifications" }) File.Delete(Path.Combine(home, "AppData", "Local", "maison-indicator", f));
                }
                catch (Exception e) { session.Log($"Maison: the tray app of {user} wasn't turned off: {e.Message}"); }
        }

        static void Error(Session session, string message)
        {
            session.Log("Maison: " + message);
            using (var r = new Record(1)) { r[0] = "[1]"; r[1] = message; session.Message(InstallMessage.Error | (InstallMessage)MessageButtons.OK, r); }
        }

        // ---- deferred -------------------------------------------------------------------------------------------
        static string ServiceState(string name)
        {
            var r = Run(Path.Combine(Environment.SystemDirectory, "sc.exe"), "query " + name, 60_000);
            if (r.code != 0) return null;
            var m = Regex.Match(r.output, @"STATE\s*:\s*\d+\s+(\w+)");
            return m.Success ? m.Groups[1].Value : "UNKNOWN";
        }

        /// <summary>The service's state once it is `wanted`, or after `seconds`.</summary>
        static string WaitFor(string name, string wanted, int seconds)
        {
            for (var i = 0; i < seconds * 2 && ServiceState(name) != wanted; i++) System.Threading.Thread.Sleep(500);
            return ServiceState(name);
        }

        /// <summary>A service that hangs while it stops: its wrapper (NSSM or WinSW) is ended, so that the files can be replaced and it can start again.</summary>
        static void EndWrapper(Session session, string name)
        {
            var q = Run(Path.Combine(Environment.SystemDirectory, "sc.exe"), "queryex " + name, 60_000);
            var m = Regex.Match(q.output, @"PID\s*:\s*(\d+)");
            if (!m.Success || m.Groups[1].Value == "0") return;
            var r = Run(Path.Combine(Environment.SystemDirectory, "taskkill.exe"), $"/PID {m.Groups[1].Value} /T /F", 60_000);
            session.Log($"Maison: {name} didn't stop by itself, so its process {m.Groups[1].Value} was ended ({r.code})");
        }

        [CustomAction]
        public static ActionResult StopServices(Session session)
        {
            // Added to, not replaced: in an upgrade the old version's uninstall stops the services first, then this
            // runs and finds them stopped. StartServices empties the list.
            var stopped = File.Exists(StateFile) ? File.ReadAllLines(StateFile).Where(l => l.Length > 0).ToList() : new List<string>();
            foreach (var role in Roles)
            {
                var name = "maison-" + role;
                if (Tasks.Stop(name, session.CustomActionData["INSTALLFOLDER"], session.CustomActionData["NODE"], m => session.Log("Maison: " + m)))
                {
                    if (!stopped.Contains(name)) stopped.Add(name);
                    continue;
                }
                // Still stopping: the version before didn't wait long enough for it.
                var was = ServiceState(name);
                if (was != "RUNNING" && was != "STOP_PENDING") continue;
                var r = Run(Path.Combine(Environment.SystemDirectory, "sc.exe"), "stop " + name, 60_000);
                var state = WaitFor(name, "STOPPED", 30);
                if (state != "STOPPED") { EndWrapper(session, name); state = WaitFor(name, "STOPPED", 10); }
                session.Log($"Maison: {name} is {state} (sc stop: {r.code})");
                if (!stopped.Contains(name)) stopped.Add(name);
            }
            File.WriteAllLines(StateFile, stopped);
            EndIndicator(session); // another user's, which CloseIndicator may not end
            return ActionResult.Success;
        }

        [CustomAction]
        public static ActionResult StartServices(Session session)
        {
            if (!File.Exists(StateFile)) return ActionResult.Success;
            // Only Maison's own names: any user can put a file in Windows\Temp.
            foreach (var name in File.ReadAllLines(StateFile).Where(l => Roles.Any(r => l == "maison-" + r)))
            {
                if (Tasks.Exists(name)) { Tasks.Start(name, m => session.Log("Maison: " + m)); continue; }
                if (ServiceState(name) == "STOP_PENDING" && WaitFor(name, "STOPPED", 20) != "STOPPED") EndWrapper(session, name);
                var r = Run(Path.Combine(Environment.SystemDirectory, "sc.exe"), "start " + name, 60_000);
                var state = WaitFor(name, "RUNNING", 30);
                session.Log($"Maison: {name} is {state} (sc start: {r.code})");
            }
            File.Delete(StateFile);
            return ActionResult.Success;
        }

        [CustomAction]
        public static ActionResult CheckManifest(Session session)
        {
            var dir = session.CustomActionData["INSTALLFOLDER"];
            var manifest = File.ReadAllText(Path.Combine(dir, "manifest.json"));
            // "files": { "path": "sha256", ... }: flat strings, so a pattern reads it without a JSON library.
            var files = Regex.Match(manifest, "\"files\"\\s*:\\s*\\{([^}]*)\\}").Groups[1].Value;
            var bad = new List<string>();
            var n = 0;
            using (var sha = SHA256.Create())
            {
                foreach (Match m in Regex.Matches(files, "\"([^\"]+)\"\\s*:\\s*\"([0-9a-f]{64})\""))
                {
                    n++;
                    var f = Path.Combine(dir, m.Groups[1].Value.Replace('/', '\\'));
                    string got = null;
                    if (File.Exists(f)) using (var s = File.OpenRead(f)) got = BitConverter.ToString(sha.ComputeHash(s)).Replace("-", "").ToLowerInvariant();
                    if (got != m.Groups[2].Value) bad.Add(m.Groups[1].Value);
                }
            }
            if (n == 0 || bad.Count > 0)
            {
                Error(session, n == 0 ? "The release's manifest lists no files." : $"{bad.Count} installed file(s) don't match the release's manifest, for example {bad[0]}. Download the MSI again.");
                return ActionResult.Failure;
            }
            session.Log($"Maison: {n} files match the manifest");
            var was = Changes.Parse(session.CustomActionData["PREVIOUS"]);
            if (was != null) File.WriteAllText(Path.Combine(dir, "previous.json"), $"{{ \"version\": {JsonString(was.Version)}, \"builtAt\": {JsonString(was.BuiltAt)}, \"testBuild\": {(was.Test ? "true" : "false")} }}\n");
            return ActionResult.Success;
        }

        static string JsonString(string s) => "\"" + s.Replace("\\", "\\\\").Replace("\"", "\\\"").Replace("\r", "\\r").Replace("\n", "\\n") + "\"";

        [CustomAction]
        public static ActionResult RunAnswers(Session session)
        {
            var d = session.CustomActionData;
            string Get(string k) => d.ContainsKey(k) ? d[k] : "";
            var props = new Dictionary<string, string>
            {
                ["role"] = Get("MAISON_ROLE"), ["url"] = Get("MAISON_URL"), ["joinCode"] = Get("MAISON_JOIN_CODE"), ["data"] = Get("MAISON_DATA"),
                ["work"] = Get("MAISON_WORK"), ["fingerprint"] = Get("MAISON_FINGERPRINT"), ["port"] = Get("MAISON_PORT"), ["runAsSystem"] = Get("MAISON_RUN_AS_SYSTEM"),
            };
            var given = Get("MAISON_ANSWERS");
            if (props.Values.All(string.IsNullOrEmpty) && string.IsNullOrEmpty(given)) return ActionResult.Success; // nothing unattended
            // Else a user has their own pool's jobs run as the system account, or a file read that they can't read.
            if (Get("ADMINISTRATOR") != "1" && (Get("MAISON_RUN_AS_SYSTEM").Length > 0 || given.Length > 0)) { Error(session, "MAISON_RUN_AS_SYSTEM and MAISON_ANSWERS require an administrator's terminal."); return ActionResult.Failure; }
            if (string.IsNullOrEmpty(d["NODE"])) { Error(session, "No suitable Node found. Install Node for all users from https://nodejs.org, or start the installer from an administrator's terminal."); return ActionResult.Failure; }

            // The properties go in a file only LocalSystem and Administrators can read (it can hold a join code); a
            // MAISON_ANSWERS file is used as it is, with the properties given beside it added to it.
            var file = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Windows), "Temp", $"maison-answers-{Guid.NewGuid():N}.json");
            var entries = new List<string>();
            foreach (var kv in props.Where(kv => kv.Value.Length > 0))
            {
                if (kv.Key == "port")
                {
                    if (!int.TryParse(kv.Value, out var port)) { Error(session, $"MAISON_PORT={kv.Value} isn't a port number."); return ActionResult.Failure; }
                    entries.Add($"\"port\": {port}");
                }
                else if (kv.Key == "runAsSystem") entries.Add($"\"runAsSystem\": {(kv.Value == "1" ? "true" : "false")}");
                else entries.Add($"{JsonString(kv.Key)}: {JsonString(kv.Value)}");
            }
            entries.Add("\"yes\": true");
            try
            {
                using (var fs = new FileStream(file, FileMode.CreateNew, FileAccess.Write))
                {
                    var acl = new FileSecurity();
                    acl.SetAccessRuleProtection(true, false);
                    acl.AddAccessRule(new FileSystemAccessRule(new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null), FileSystemRights.FullControl, AccessControlType.Allow));
                    acl.AddAccessRule(new FileSystemAccessRule(new SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid, null), FileSystemRights.FullControl, AccessControlType.Allow));
                    File.SetAccessControl(file, acl);
                    var body = Encoding.UTF8.GetBytes("{\n  " + string.Join(",\n  ", entries) + "\n}\n");
                    fs.Write(body, 0, body.Length);
                }
                if (given.Length > 0)
                {
                    // The file's answers, with the properties given beside it on top, in the private file.
                    const string merge = "const fs=require('fs'),[g,p]=process.argv.slice(1),o=Object.assign(JSON.parse(fs.readFileSync(g,'utf8')),JSON.parse(fs.readFileSync(p,'utf8')));fs.writeFileSync(p,JSON.stringify(o,null,2))";
                    var mr = Run(d["NODE"], $"-e \"{merge}\" \"{given}\" \"{file}\"", 60_000);
                    if (mr.code != 0) { Error(session, $"MAISON_ANSWERS: {given} couldn't be read as JSON: {mr.output}"); return ActionResult.Failure; }
                }
                var args = $"\"{Path.Combine(d["INSTALLFOLDER"], "lib", "maison.mjs")}\" setup --answers \"{file}\" --no-input";
                var r = Run(d["NODE"], args, 1_800_000);
                session.Log($"Maison: maison setup --answers exited {r.code}\n{r.output}");
                if (r.code != 0)
                {
                    Error(session, "maison setup couldn't finish:\n" + string.Join("\n", r.output.Split('\n').Reverse().Take(8).Reverse()));
                    return ActionResult.Failure;
                }
                return ActionResult.Success;
            }
            finally
            {
                try { File.Delete(file); } catch (IOException) { }
            }
        }

        static void RemoveTasks(Session session)
        {
            foreach (var role in Roles) Tasks.Remove("maison-" + role, m => session.Log("Maison: " + m));
        }

        [CustomAction]
        public static ActionResult RemoveServices(Session session)
        {
            var d = session.CustomActionData;
            RemoveIndicator(session);
            File.Delete(Path.Combine(d["INSTALLFOLDER"], "previous.json"));
            var entry = Path.Combine(d["INSTALLFOLDER"], "lib", "maison.mjs");
            if (string.IsNullOrEmpty(d["NODE"]) || !File.Exists(entry))
            {
                session.Log("Maison: no Node or no maison.mjs, so only its scheduled tasks are removed. Its data folder stays.");
                RemoveTasks(session);
                return ActionResult.Success;
            }
            // Where the data is, as the tasks were given it: this is the system account, whose own default is elsewhere.
            var data = Roles.Select(r => "maison-" + r).Where(Tasks.ByAdministrator).Select(Tasks.Data).Where(f => f != null).Distinct(StringComparer.OrdinalIgnoreCase).Select(f => $" --data \"{f}\"").DefaultIfEmpty("").ToList();
            foreach (var where in data)
            {
                var r = Run(d["NODE"], $"\"{entry}\" setup uninstall --role both --yes" + (d["REMOVE_DATA"] == "1" ? " --remove-data" : "") + where, 600_000);
                session.Log($"Maison: maison setup uninstall{where} exited {r.code}\n{r.output}");
                if (r.code != 0) RemoveTasks(session);
            }
            // A service that won't go away mustn't leave the program impossible to remove: the log says what failed.
            return ActionResult.Success;
        }
    }
}
