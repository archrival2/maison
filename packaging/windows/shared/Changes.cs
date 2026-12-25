// Which version an installer replaces, and what is new since: packages/cli/src/changes.ts for the window and the actions,
// which run before Node may be there.
using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Text.RegularExpressions;

namespace Maison
{
    public class Build
    {
        public string Version, BuiltAt;
        public bool Test;
        public override string ToString() => $"{Version}|{BuiltAt}|{(Test ? "test" : "release")}";
        DateTime? Time => DateTime.TryParse(BuiltAt, CultureInfo.InvariantCulture, DateTimeStyles.AdjustToUniversal | DateTimeStyles.AssumeUniversal, out var t) ? t : (DateTime?)null;
        /// <summary>"0.3.0"; a test build has its time too, in the user's own format, as many share a version: "0.3.0 (12/22/2026 4:09 PM)".</summary>
        public string Name => Test && Time is DateTime t ? $"{Version} ({t.ToLocalTime().ToString("g", CultureInfo.CurrentCulture)})" : Version;

        /// <summary>The entries of MAISON_CHANGES written after this version was built.</summary>
        public List<string> NewsIn(string changes) => (changes ?? "").Split(new[] { "||" }, StringSplitOptions.RemoveEmptyEntries).Select(c => c.Split('|')).Where(c => c.Length == 3 && After(c[0], c[1])).Select(c => c[2]).ToList();
        bool After(string version, string at)
        {
            if (Time is DateTime mine && new Build { BuiltAt = at }.Time is DateTime t) return t > mine;
            return System.Version.TryParse(version, out var a) && System.Version.TryParse(Version, out var b) && a > b;
        }
    }

    public static class Changes
    {
        public static Build Parse(string s)
        {
            var p = (s ?? "").Split('|');
            return p.Length == 3 && p[0] != "" ? new Build { Version = p[0], BuiltAt = p[1], Test = p[2] == "test" } : null;
        }

        /// <summary>The version whose files are in `dir`, from its manifest; null when there is none.</summary>
        public static Build Installed(string dir)
        {
            try
            {
                var m = File.ReadAllText(Path.Combine(dir, "manifest.json"));
                string Get(string key) => Regex.Match(m, "\"" + key + "\"\\s*:\\s*\"?([^\",}]+)").Groups[1].Value.Trim();
                return Get("version") == "" ? null : new Build { Version = Get("version"), BuiltAt = Get("builtAt"), Test = Get("testBuild") == "true" };
            }
            catch (Exception e) when (e is IOException || e is UnauthorizedAccessException || e is ArgumentException) { return null; }
        }
    }
}
