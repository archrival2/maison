// What stands behind the installer's window. Windows Installer calls Initialize before it does anything, and waits there
// while the person looks around; then it reports what it does through ProcessMessage, and calls Shutdown when it is
// over. A quiet install, or one with only a progress bar, never gets this far: it returns false for those, and Windows
// Installer goes on without the window.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.ServiceProcess;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Threading;
using WixToolset.Dtf.WindowsInstaller;

namespace Maison.Setup
{
    public class Wizard : IEmbeddedUI
    {
        readonly ManualResetEvent begin = new ManualResetEvent(false), left = new ManualResetEvent(false);
        Thread thread;
        SetupWindow window;
        Session session;
        string product, log, error;
        Work work;
        string name;
        bool over;
        string[] removeData; // the folders to delete, when that was chosen
        volatile bool stop;

        static readonly string[] Names = { "maison-coordinator", "maison-worker" };
        static bool ServicesHere() => Names.Any(Tasks.Exists) || ServiceController.GetServices().Any(s => Names.Contains(s.ServiceName));
        static bool ServicesRun() => Names.Where(Tasks.Exists).All(Tasks.Runs) && ServiceController.GetServices().Where(s => Names.Contains(s.ServiceName)).All(s => s.Status == ServiceControllerStatus.Running);
        bool Present() => new ProductInstallation(product).IsInstalled;

        public bool Initialize(Session session, string resourcePath, ref InstallUIOptions level)
        {
            if ((level & InstallUIOptions.Full) != InstallUIOptions.Full || session["MAISON_PLAIN_DIALOGS"] == "1" || !string.IsNullOrEmpty(session["REMOVE"]) || !string.IsNullOrEmpty(session["REINSTALL"])) return false;
            try { Open(session); }
            catch (Exception e)
            {
                // Without the window, the MSI's own dialogs ask the same things.
                session.Log("Maison: the installer's window didn't open, so these are the plain dialogs: " + e);
                return false;
            }
            if (WaitHandle.WaitAny(new WaitHandle[] { begin, left }) == 1) throw new InstallCanceledException();
            level = InstallUIOptions.NoChange | InstallUIOptions.SourceResolutionOnly;
            return true;
        }

        void Open(Session session)
        {
            this.session = session;
            product = session["ProductCode"];
            name = Changes.Parse(session["MAISON_BUILD"])?.Name;
            log = session["MsiLogFileLocation"];
            if (log == "") log = null;
            var update = new[] { session["UpgradeCode"] }.SelectMany(ProductInstallation.GetRelatedProducts).Any(p => p.ProductCode != product);
            work = update ? Work.Update : Work.Install;

            var ready = new ManualResetEvent(false);
            Exception failed = null;
            thread = new Thread(() =>
            {
                try { Window(); }
                catch (Exception e) { failed = e; }
                ready.Set();
                if (failed != null) return;
                Dispatcher.Run();
                left.Set();
            });
            thread.SetApartmentState(ApartmentState.STA);
            thread.Start();
            ready.WaitOne();
            if (failed != null) throw failed;
        }

        void Window()
        {
            window = new SetupWindow();
            window.Closed += (s, e) => Dispatcher.CurrentDispatcher.BeginInvokeShutdown(DispatcherPriority.Background);
            if (Present()) Here(); else Look(null);
            window.Show();
            window.Activate();
        }

        // ---- before the install (on the window's thread) -------------------------------------------------------------

        void Here() => window.Here(Changes.Parse(session["MAISON_BUILD"])?.Name, () => Begin(Work.Repair, false), () => window.AskRemove(Here, data => Begin(Work.Remove, data)), () => { OpenMaison(true); window.Close(); });

        string node;
        void Look(string problem)
        {
            var missing = Prereqs.Find(session["MAISON_NODE_CHECK"], session["MAISON_NODE_RULE"], out node);
            var now = Changes.Parse(session["MAISON_BUILD"]);
            var was = work == Work.Update ? Changes.Installed(Prereqs.InstalledAt() ?? "") : null;
            window.Welcome(work == Work.Update, was == null || now == null ? null : new News { From = was.Name, To = now.Name, Items = was.NewsIn(session["MAISON_CHANGES"]) }, missing, Prereqs.Winget() != null, problem, () => Install(missing), () => Look(null));
        }

        /// <summary>The missing programs first, one after another, then Maison.</summary>
        async void Install(List<Missing> missing)
        {
            if (missing.Count == 0) { Begin(work, false); return; }
            window.Working(work, null);
            window.Leaving = () => false; // winget can't be stopped half-way
            string problem = null;
            foreach (var m in missing)
            {
                window.Step($"Installing {m.Name}. Windows may ask for permission.");
                var r = await Task.Run(() => Prereqs.Install(Prereqs.Winget(), m));
                if (r.code != 0 && problem == null) problem = $"{m.Name} couldn't be installed (winget error {r.code}). Try again, or download it from {m.Page}.";
            }
            window.Leaving = () => true;
            // What counts is whether they are there now, whatever winget said.
            if (await Task.Run(() => Prereqs.Find(session["MAISON_NODE_CHECK"], session["MAISON_NODE_RULE"], out node)) is var still && still.Count == 0) Begin(work, false);
            else Look(problem ?? $"{string.Join(" and ", still.Select(m => m.Name))} not found. Try again, or restart this PC first.");
        }

        /// <summary>Where Maison keeps its data here: what its tasks were given, else this user's own default.</summary>
        static string[] DataFolders()
        {
            var given = Names.Select(Tasks.Data).Where(f => f != null).Distinct(StringComparer.OrdinalIgnoreCase).ToArray();
            return given.Length > 0 ? given : new[] { Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "maison") };
        }

        static string Removed(string[] left) => left.Length == 0
            ? "Program files and data deleted."
            : $"Program files deleted. The data couldn't be deleted. Delete it manually: {string.Join(" and ", left)}";

        void Begin(Work w, bool withData)
        {
            work = w;
            if (node != null) { session["MAISON_NODE_EXE"] = node; session["MAISON_PREREQS_OK"] = "1"; }
            if (w == Work.Repair) { session["REINSTALL"] = "ALL"; session["REINSTALLMODE"] = "omus"; }
            if (w == Work.Remove) { session["REMOVE"] = "ALL"; if (withData) { session["MAISON_REMOVE_DATA"] = "1"; removeData = DataFolders(); } }
            window.Working(w, () => { stop = true; window.Step("Cancelling and undoing changes"); });
            window.Leaving = () => { if (!over) stop = true; return over; };
            begin.Set();
        }

        // ---- while it installs (on Windows Installer's thread) ---------------------------------------------------------

        static readonly Dictionary<string, string> Steps = new Dictionary<string, string>
        {
            ["MaisonStopServices"] = "Stopping Maison", ["RemoveExistingProducts"] = "Removing the previous version", ["MaisonRemoveServices"] = "Removing background tasks",
            ["RemoveFiles"] = "Deleting program files", ["InstallFiles"] = "Copying program files", ["MaisonCheckManifest"] = "Verifying files", ["MaisonStartServices"] = "Starting Maison", ["InstallFinalize"] = "Finishing",
        };

        static readonly Dictionary<Work, string> Named = new Dictionary<Work, string> { [Work.Install] = "Installation", [Work.Update] = "Update", [Work.Repair] = "Repair", [Work.Remove] = "Removal" };

        public MessageResult ProcessMessage(InstallMessage type, Record record, MessageButtons buttons, MessageIcon icon, MessageDefaultButton defaultButton)
        {
            switch (type)
            {
                case InstallMessage.ActionStart:
                    if (Steps.TryGetValue(record.GetString(1), out var text) && !stop) window.Dispatcher.BeginInvoke(new Action(() => window.Step(text)));
                    break;
                case InstallMessage.FatalExit:
                case InstallMessage.Error:
                    error = error ?? record.ToString();
                    return MessageResult.OK;
                // An open file only means that Windows finishes it at the next restart.
                case InstallMessage.FilesInUse:
                case InstallMessage.RMFilesInUse:
                    return MessageResult.Ignore;
            }
            return stop ? MessageResult.Cancel : MessageResult.OK;
        }

        // ---- after it --------------------------------------------------------------------------------------------------

        public void Shutdown()
        {
            window.Dispatcher.BeginInvoke(new Action(() =>
            {
                over = true;
                var done = Present() == (work != Work.Remove) && error == null && !stop;
                if (!done) window.Failed(Named[work] + (stop ? " cancelled" : " failed"), error ?? (stop ? "No changes were made." : "Windows permission wasn't granted, or another installation is in progress. No changes were made. Open the installer again to retry."), log);
                else if (work == Work.Remove && ServicesHere()) window.Done("Maison is removed", "Program files deleted. Restart this PC to finish removing the background tasks.");
                else if (work == Work.Remove) window.Done("Maison is removed", removeData != null ? Removed(removeData.Where(Directory.Exists).ToArray()) : "Program files deleted. Settings and jobs are kept.");
                else if (ServicesHere()) window.Done(work == Work.Repair ? "Maison is repaired" : "Maison is updated", (name == null || work == Work.Repair ? "" : $"Version {name} is installed. ") + (ServicesRun() ? "To open the dashboard, open Maison from the Start menu." : "Maison hasn't restarted yet. If it doesn't start, open it from the Start menu and choose Repair, or restart this PC."));
                else window.Installed(web => { OpenMaison(web); window.Close(); });
            }));
            thread.Join();
        }


        /// <summary>Setup or the dashboard, as the person who started the installer.</summary>
        static void OpenMaison(bool web)
        {
            var dir = Prereqs.InstalledAt();
            if (dir == null) return;
            if (web) { Process.Start(new ProcessStartInfo(Path.Combine(dir, "Maison.exe")) { UseShellExecute = false }); return; }
            var psi = new ProcessStartInfo(Path.Combine(Environment.SystemDirectory, "cmd.exe"), $"/k \"\"{Path.Combine(dir, "bin", "maison.cmd")}\" setup --terminal\"") { UseShellExecute = false, WorkingDirectory = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile) };
            psi.EnvironmentVariables["PATH"] = string.Join(";", Prereqs.PathDirs());
            Process.Start(psi);
        }
    }
}
