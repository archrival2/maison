// The indicator's rules (docs/indicators.md), ported from indicators/gnome/.../model.js; its node tests are the
// reference cases, repeated in Tests/ModelTests.swift.
import Foundation

struct Slots: Codable, Equatable { var used: Int; var max: Int }

struct PoolSummary: Codable, Equatable {
    var workersOnline: Int
    var workers: Int
    var slots: Slots
    var running: Int
    var queued: Int
    var lastFailed: Bool
}

struct WorkerView: Codable, Equatable, Identifiable {
    var id: String
    var online: Bool
    var healthy: Bool
    var os: String
    var slots: Slots
    var mode: String
    var busy: String?
    var problem: String?
    var modeLocked: Bool? = nil
}

struct Progress: Codable, Equatable { var done: Double; var total: Double }
struct Tests: Codable, Equatable { var total: Int; var failed: Int }

struct JobView: Codable, Equatable, Identifiable {
    var id: String
    var title: String
    var status: String
    var worker: String?
    var piece: String?
    var createdAt: Double
    var startedAt: Double?
    var finishedAt: Double?
    var durationSec: Double?
    var stage: String?
    var timings: [String: Double]?
    var progress: Progress?
    var tests: Tests?
    var note: String?
}

struct PoolState: Codable, Equatable {
    var pool: PoolSummary
    var workers: [WorkerView]
    var jobs: [JobView]
    var models: String
}

struct Finished: Codable { var job: JobView; var headline: String; var mine: Bool; var path: String? = nil }

struct Note: Equatable { var title: String; var body: String; var url: String; var urgent: Bool }

enum Model {
    static let silence: TimeInterval = 35

    static func reconnectDelay(_ attempt: Int) -> TimeInterval {
        [1, 2, 5].indices.contains(attempt) ? [1, 2, 5][attempt] : 10
    }

    /// "unreachable" | "running" | "failed" | "idle"
    static func iconState(_ s: PoolState?, connected: Bool) -> String {
        guard connected, let s else { return "unreachable" }
        if s.pool.running > 0 { return "running" }
        if s.pool.lastFailed { return "failed" }
        return "idle"
    }

    static func clock(_ sec: Double) -> String {
        let s = max(0, Int(sec.rounded()))
        let h = s / 3600, m = (s % 3600) / 60, r = s % 60
        return h > 0 ? String(format: "%d:%02d:%02d", h, m, r) : String(format: "%d:%02d", m, r)
    }

    static func summaryLine(_ s: PoolState) -> String {
        let p = s.pool
        let jobs = p.running > 0 || p.queued > 0 ? "\(p.running) running\(p.queued > 0 ? ", \(p.queued) waiting" : "")" : "no jobs running"
        return "\(p.workersOnline) of \(p.workers) machines online · \(p.slots.used) of \(p.slots.max) slots · \(jobs)"
    }

    static func workerLine(_ w: WorkerView) -> String {
        let what: String
        if !w.online { what = "offline" }
        else if !w.healthy { what = "can't run jobs" + (w.problem.map { ": \($0)" } ?? "") }
        else if w.mode == "paused" { what = "paused" }
        else if w.mode == "on-request" { what = "when asked" }
        else if let b = w.busy { what = "busy: \(b)" }
        else { what = "" }
        return "\(w.id)   \(w.online ? "\(w.slots.used)/\(w.slots.max)" : "-")\(what.isEmpty ? "" : "   \(what)")"
    }

    static let marks = ["passed": "✓", "failed": "✗", "error": "✗", "timeout": "✗", "cancelled": "–", "running": "▶", "queued": "…"]

    /// now: milliseconds since 1970, like the coordinator's times.
    static func jobLine(_ j: JobView, now: Double) -> String {
        var parts = [j.title + (j.piece.map { " (\($0))" } ?? "")]
        if let w = j.worker { parts.append(w) }
        switch j.status {
        case "running":
            let so = j.startedAt.map { " " + clock((now - $0) / 1000) } ?? ""
            let pr = j.progress.map { " \(Int($0.done))/\(Int($0.total))" } ?? ""
            parts.append("\(j.stage ?? "running")\(so)\(pr)")
        case "queued":
            parts.append("waiting \(clock((now - j.createdAt) / 1000))")
        default:
            let order = ["prep", "build", "test"]
            let t = order.compactMap { k in j.timings?[k].flatMap { $0 >= 1 ? "\(k) \(clock($0))" : nil } }
            parts.append("\(j.durationSec.map { clock($0) } ?? j.status)\(t.count > 1 ? " (\(t.joined(separator: ", ")))" : "")")
            if j.status == "failed", let t = j.tests, t.failed > 0 { parts.append("\(t.failed) of \(t.total) tests") }
        }
        return "\(marks[j.status] ?? "·") \(parts.joined(separator: " · "))"
    }

    /// What runs, then what waits, at most `max`, and how many more; of the finished ones only the latest, if it failed.
    static func menuJobs(_ s: PoolState, max: Int = 5) -> (jobs: [JobView], more: Int) {
        let active = ["running", "queued"].flatMap { st in s.jobs.filter { $0.status == st } }
        let last = s.pool.lastFailed ? s.jobs.first { !cancellable($0) && $0.piece == nil } : nil
        return (active.prefix(max) + (last.map { [$0] } ?? []), Swift.max(0, active.count - max))
    }

    /// nil when no local model is loaded.
    static func modelsLine(_ s: PoolState) -> String? { s.models == "no local model loaded" ? nil : "Local models: \(s.models)" }

    static func cancellable(_ j: JobView) -> Bool { j.status == "running" || j.status == "queued" }

    /// Which jobs notify, as the `notifications` file in the indicator's folder has it, and as the menu says it.
    static let notify: [(String, String)] = [("all", "Every job"), ("failures", "Only failures"), ("off", "Off")]

    /// What that file says: every job when it's missing or says something else.
    static func notifyChoice(_ text: String?) -> String {
        let t = text?.trimmingCharacters(in: .whitespacesAndNewlines)
        return notify.first { $0.0 == t }?.0 ?? "all"
    }

    /// nil for other machines' jobs, cancelled ones, and those the user doesn't want to hear of.
    static func notification(_ f: Finished, dashboard: String, choice: String = "all") -> Note? {
        guard f.mine, f.job.status != "cancelled", choice != "off", choice != "failures" || f.job.status != "passed" else { return nil }
        let words = ["passed": "passed", "failed": "failed", "error": "error", "timeout": "timed out"]
        let base = dashboard.hasSuffix("/") ? String(dashboard.dropLast()) : dashboard
        let id = f.job.id.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? f.job.id
        return Note(title: "Maison: \(words[f.job.status] ?? f.job.status)", body: f.headline, url: base + (f.path ?? "/jobs/\(id)"), urgent: f.job.status != "passed")
    }

    static let modes: [(String, String)] = [("normal", "Any time"), ("on-request", "When asked"), ("paused", "Paused")]

    /// The dashboard's page for this machine's mode when the icon isn't allowed to change it, else nil.
    static func modePage(_ w: WorkerView) -> String? {
        w.modeLocked == true ? "/settings#machine-\(w.id.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? w.id)" : nil
    }

    static func eventsURL(_ base: String, host: String) -> URL? {
        var b = base
        while b.hasSuffix("/") { b.removeLast() }
        if b.hasPrefix("http") { b = "ws" + b.dropFirst(4) }
        let h = host.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? ""
        return URL(string: "\(b)/events?host=\(h)")
    }
}
