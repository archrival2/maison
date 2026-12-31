// Maison's menu-bar indicator: SwiftUI MenuBarExtra, native notifications, one WebSocket (Pool.swift).
// With MAISON_INDICATOR_DEV set it also reads commands on stdin (state, cancel ID, mode M, notify C, quit) that call the same
// code as the menu, for Maison's own checks; it never listens on a port.
import AppKit
import SwiftUI
import UserNotifications

final class NotificationDelegate: NSObject, UNUserNotificationCenterDelegate {
    func userNotificationCenter(_ c: UNUserNotificationCenter, didReceive r: UNNotificationResponse, withCompletionHandler done: @escaping () -> Void) {
        if let u = r.notification.request.content.userInfo["url"] as? String, let url = URL(string: u) { NSWorkspace.shared.open(url) }
        done()
    }

    func userNotificationCenter(_ c: UNUserNotificationCenter, willPresent n: UNNotification, withCompletionHandler done: @escaping (UNNotificationPresentationOptions) -> Void) {
        done([.banner, .sound])
    }
}

@MainActor
final class AppModel: ObservableObject {
    let pool = Pool()
    private let delegate = NotificationDelegate()
    private var notesAllowed = false
    @Published var lastError: String?
    @Published private(set) var notify = readNotify()

    init() {
        // UNUserNotificationCenter needs an app bundle; run bare (swift run), notifications are only logged.
        if Bundle.main.bundleIdentifier != nil {
            let c = UNUserNotificationCenter.current()
            c.delegate = delegate
            c.requestAuthorization(options: [.alert, .sound]) { ok, _ in Task { @MainActor in self.notesAllowed = ok } }
        }
        pool.onFinished = { [weak self] f in self?.finished(f) }
        pool.start()
        if ProcessInfo.processInfo.environment["MAISON_INDICATOR_DEV"] != nil { devCommands() }
    }

    func finished(_ f: Finished) {
        guard let n = Model.notification(f, dashboard: pool.conn?.url ?? "", choice: notify) else { return }
        note("notify: \(n.title): \(n.body)")
        guard notesAllowed else { return }
        let content = UNMutableNotificationContent()
        content.title = n.title
        content.body = n.body
        content.userInfo = ["url": n.url]
        if n.urgent { content.sound = .default }
        UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: f.job.id, content: content, trigger: nil))
    }

    func cancel(_ id: String) {
        Task { let (ok, j) = await pool.cancel(id); if !ok { lastError = j["error"] as? String } }
    }

    func setMode(_ m: String) {
        Task { let (ok, j) = await pool.setMode(m); lastError = ok ? nil : j["error"] as? String }
    }

    func setNotify(_ choice: String) {
        do { try writeNotify(choice); lastError = nil } catch { lastError = "The choice of notifications wasn't saved: \(error.localizedDescription)" }
        notify = readNotify()
    }

    func open(_ path: String = "") {
        Task { if let u = await pool.dashboardURL(path) { NSWorkspace.shared.open(u) } }
    }

    /// Maison in Applications: this Mac's own page. Opened again, it goes back to the page it has open.
    static let setup = URL(fileURLWithPath: "/Applications/Maison.app")
    static var hasSetup: Bool { FileManager.default.fileExists(atPath: setup.path) }

    func openSetup() {
        NSWorkspace.shared.openApplication(at: Self.setup, configuration: NSWorkspace.OpenConfiguration())
    }

    func copyLogs(_ id: String) {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString("maison logs \(id)", forType: .string)
    }

    /// The menu as text (what `state` prints in dev mode).
    func menuText() -> String {
        guard pool.connected, let s = pool.state else { return "[\(Model.iconState(nil, connected: false))] \(pool.why)" }
        let now = Date().timeIntervalSince1970 * 1000
        var lines = ["[\(Model.iconState(s, connected: true))] \(Model.summaryLine(s))"]
        lines += s.workers.map { "  " + Model.workerLine($0) }
        let (jobs, more) = Model.menuJobs(s)
        lines += jobs.map { "  " + Model.jobLine($0, now: now) }
        if more > 0 { lines.append("  \(more) more on the dashboard") }
        if let m = Model.modelsLine(s) { lines.append("  \(m)") }
        if let own = s.workers.first(where: { $0.id == pool.conn?.machine }) { lines.append("  This machine (\(own.id)): \(own.mode)") }
        lines.append("  Notifications: \(notify)")
        return lines.joined(separator: "\n")
    }

    private func devCommands() {
        Thread.detachNewThread {
            while let line = readLine() {
                let p = line.split(separator: " ").map(String.init)
                Task { @MainActor in
                    switch p.first {
                    case "state": print(self.menuText()); fflush(stdout)
                    case "cancel" where p.count > 1:
                        let (ok, j) = await self.pool.cancel(p[1]); print("cancel \(ok ? "ok" : (j["error"] as? String ?? "failed"))"); fflush(stdout)
                    case "mode" where p.count > 1:
                        let (ok, j) = await self.pool.setMode(p[1]); print("mode \(ok ? "ok" : (j["error"] as? String ?? "failed"))"); fflush(stdout)
                    case "notify" where p.count > 1: self.setNotify(p[1])
                    case "quit": NSApp.terminate(nil)
                    default: print("commands: state | cancel ID | mode normal|on-request|paused | notify all|failures|off | quit"); fflush(stdout)
                    }
                }
            }
        }
    }
}

struct MenuContent: View {
    @ObservedObject var app: AppModel
    @ObservedObject var pool: Pool

    var body: some View {
        if pool.connected, let s = pool.state {
            Text(Model.summaryLine(s))
            Divider()
            Section("Machines") { ForEach(s.workers) { Text(Model.workerLine($0)) } }
            let (jobs, more) = Model.menuJobs(s)
            if !jobs.isEmpty {
                Section("Jobs") {
                    ForEach(jobs) { j in
                        Menu(Model.jobLine(j, now: Date().timeIntervalSince1970 * 1000)) {
                            Button("Open on the dashboard") { app.open("/jobs/\(j.id)") }
                            Button("Copy “maison logs \(j.id)”") { app.copyLogs(j.id) }
                            if Model.cancellable(j) { Button("Cancel") { app.cancel(j.id) } }
                        }
                    }
                    if more > 0 { Button("\(more) more on the dashboard") { app.open() } }
                }
            }
            Divider()
            if let m = Model.modelsLine(s) { Text(m) }
            if let own = s.workers.first(where: { $0.id == pool.conn?.machine }) {
                Menu("This machine (\(own.id)): \(Model.modes.first { $0.0 == own.mode }?.1 ?? own.mode)") {
                    if let page = Model.modePage(own) {
                        Button("Change on the dashboard") { app.open(page) }
                    } else {
                        Choices(all: Model.modes, current: own.mode, pick: app.setMode)
                    }
                }
            }
            if let e = app.lastError { Text(e) }
        } else {
            Text(pool.why)
            Button("Reconnect now") { pool.connect() }
        }
        Divider()
        Button("Open dashboard") { app.open() }
        if AppModel.hasSetup { Button("Setup for this Mac") { app.openSetup() } }
        Menu("Notifications: \(Model.notify.first { $0.0 == app.notify }?.1 ?? app.notify)") {
            Choices(all: Model.notify, current: app.notify, pick: app.setNotify)
        }
        Button("Quit") { NSApp.terminate(nil) }
    }
}

/// One item for each choice, with the current one checked.
struct Choices: View {
    let all: [(String, String)]
    let current: String
    let pick: @MainActor (String) -> Void

    var body: some View {
        ForEach(all, id: \.0) { c in
            Button { pick(c.0) } label: {
                if c.0 == current { Label(c.1, systemImage: "checkmark") } else { Text(c.1) }
            }
        }
    }
}

@main
enum Entry {
    static func main() {
        if CommandLine.arguments.contains("--selftest") { exit(SelfTest.run()) }
        MaisonIndicatorApp.main()
    }
}

struct MaisonIndicatorApp: App {
    @StateObject private var app = AppModel()

    var body: some Scene {
        MenuBarExtra {
            MenuContent(app: app, pool: app.pool)
        } label: {
            IconView(pool: app.pool)
        }
    }
}

struct IconView: View {
    @ObservedObject var pool: Pool

    var body: some View {
        let state = Model.iconState(pool.state, connected: pool.connected)
        Image(nsImage: Self.image(state) ?? NSImage()).accessibilityLabel("Maison, \(state)")
    }

    /// Maison's icon in one of its states, which the menu bar colours (build.sh puts the files in the app).
    static func image(_ state: String) -> NSImage? {
        guard let url = Bundle.main.url(forResource: "maison-\(state)-symbolic", withExtension: "svg"), let i = NSImage(contentsOf: url) else { return nil }
        i.isTemplate = true
        return i
    }
}
