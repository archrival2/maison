// The reference cases of test/state/indicator-model.test.mjs, for the Swift port: `MaisonIndicator --selftest`
// (Swift Testing's macros need full Xcode; the pool's Macs have the Command Line Tools only).
import Foundation

private var failures = 0
private func expect(_ ok: Bool, _ what: String = "", line: Int = #line) {
    if !ok { failures += 1; FileHandle.standardError.write("FAIL line \(line) \(what)\n".data(using: .utf8)!) }
}

private let pool = PoolSummary(workersOnline: 4, workers: 5, slots: Slots(used: 3, max: 12), running: 2, queued: 1, lastFailed: false)
private func w(_ id: String, _ online: Bool = true, healthy: Bool = true, mode: String = "normal", used: Int = 0, max: Int = 4, busy: String? = nil, problem: String? = nil) -> WorkerView {
    WorkerView(id: id, online: online, healthy: healthy, os: "x", slots: Slots(used: used, max: max), mode: mode, busy: busy, problem: problem)
}
private func job(_ title: String, _ status: String, worker: String? = nil) -> JobView {
    JobView(id: "j-1", title: title, status: status, worker: worker, createdAt: 0)
}

private func iconAndLines() {
    let s = PoolState(pool: pool, workers: [], jobs: [], models: "")
    expect(Model.iconState(s, connected: false) == "unreachable")
    expect(Model.iconState(s, connected: true) == "running")
    var p = pool; p.running = 0; p.lastFailed = true
    expect(Model.iconState(PoolState(pool: p, workers: [], jobs: [], models: ""), connected: true) == "failed")
    expect(Model.summaryLine(s) == "4 of 5 machines online · 3 of 12 slots · 2 running, 1 waiting")
    expect(Model.workerLine(w("pc-1", mode: "on-request", used: 2)) == "pc-1   2/4   when asked")
    expect(Model.workerLine(w("laptop", false, max: 3)) == "laptop   -   offline")
    expect(Model.workerLine(w("mini", healthy: false, max: 2, problem: "disk low")) == "mini   0/2   can't run jobs: disk low")
    expect(Model.workerLine(w("pc-2", mode: "paused", used: 1)) == "pc-2   1/4   paused")
    expect(Model.workerLine(w("wsl", max: 2, busy: "GPU busy with another program")) == "wsl   0/2   busy: GPU busy with another program")
    expect(Model.modePage(w("pc-2", mode: "paused")) == nil)
    var locked = w("pc 2"); locked.modeLocked = true
    expect(Model.modePage(locked) == "/settings#machine-pc%202")
    func jobs(_ failed: Bool, _ all: [(String, String)]) -> String {
        var p = pool; p.lastFailed = failed
        let list = all.map { JobView(id: $0.0, title: "t", status: $0.1, createdAt: 0) }
        let m = Model.menuJobs(PoolState(pool: p, workers: [], jobs: list, models: ""))
        return m.jobs.map(\.id).joined(separator: ",") + "+\(m.more)"
    }
    expect(jobs(false, [("q1", "queued"), ("r1", "running"), ("d1", "passed"), ("d2", "failed")]) == "r1,q1+0")
    expect(jobs(true, [("d1", "failed"), ("d2", "passed")]) == "d1+0")
    expect(jobs(true, (1...8).map { ("r\($0)", "running") } + [("d1", "failed")]) == "r1,r2,r3,r4,r5,d1+3")
    expect(Model.modelsLine(PoolState(pool: pool, workers: [], jobs: [], models: "no local model loaded")) == nil)
    expect(Model.modelsLine(PoolState(pool: pool, workers: [], jobs: [], models: "q on pc-2")) == "Local models: q on pc-2")
}

private func jobLinesAndNotes() {
    let now = 1_000_000_000.0
    expect(Model.clock(9) == "0:09" && Model.clock(75) == "1:15" && Model.clock(3725) == "1:02:05")
    var r = job("maison node/test", "running", worker: "pc-2"); r.startedAt = now - 72_000; r.stage = "test"
    expect(Model.jobLine(r, now: now) == "▶ maison node/test · pc-2 · test 1:12")
    var p = job("render shot.blend", "running", worker: "pc-2"); p.piece = "2/3"; p.startedAt = now - 5000; p.stage = "build"; p.progress = Progress(done: 4, total: 10)
    expect(Model.jobLine(p, now: now) == "▶ render shot.blend (2/3) · pc-2 · build 0:05 4/10")
    var q = job("x", "queued"); q.createdAt = now - 3000
    expect(Model.jobLine(q, now: now) == "… x · waiting 0:03")
    var ok = job("maison node/test", "passed", worker: "pc-1"); ok.durationSec = 134; ok.timings = ["queue": 0, "prep": 2.1, "test": 130.2]
    expect(Model.jobLine(ok, now: now) == "✓ maison node/test · pc-1 · 2:14 (prep 0:02, test 2:10)")
    var bad = job("maison node/test", "failed", worker: "pc-2"); bad.durationSec = 61; bad.tests = Tests(total: 181, failed: 1)
    expect(Model.jobLine(bad, now: now) == "✗ maison node/test · pc-2 · 1:01 · 1 of 181 tests")
    let f = Finished(job: job("t", "failed"), headline: "maison node/test failed on pc-2: 1 of 181 tests", mine: true)
    expect(Model.notification(f, dashboard: "http://c:7878/") == Note(title: "Maison: failed", body: f.headline, url: "http://c:7878/jobs/j-1", urgent: true))
    expect(Model.notification(Finished(job: f.job, headline: "", mine: false), dashboard: "http://c") == nil)
    expect(Model.notification(Finished(job: f.job, headline: "h", mine: true, path: "/groups/g-1"), dashboard: "http://c")?.url == "http://c/groups/g-1")
    func said(_ choice: String) -> String {
        ["passed", "failed", "error", "timeout", "cancelled"].filter { Model.notification(Finished(job: job("t", $0), headline: "h", mine: true), dashboard: "http://c", choice: choice) != nil }.joined(separator: ",")
    }
    expect(said("all") == "passed,failed,error,timeout", "a cancelled job is quiet")
    expect(said("failures") == "failed,error,timeout", "only failures")
    expect(said("off") == "", "notifications off")
    expect([nil, "", "sometimes", "failures\n", "off"].map(Model.notifyChoice) == ["all", "all", "all", "failures", "off"], "every job unless the file says otherwise")
    expect([0, 1, 2, 3, 9].map(Model.reconnectDelay) == [1, 2, 5, 10, 10])
    expect(Model.eventsURL("https://c:7878/", host: "box 1")?.absoluteString == "wss://c:7878/events?host=box%201")
}

private func filesOfItsOwn() throws {
    let fm = FileManager.default, d = fm.temporaryDirectory.appendingPathComponent(UUID().uuidString).path
    defer { try? fm.removeItem(atPath: d) }
    for (v, text) in [("one", "1"), ("two", "22")] {
        try fm.createDirectory(atPath: "\(d)/\(v)", withIntermediateDirectories: true)
        try text.write(toFile: "\(d)/\(v)/app", atomically: true, encoding: .utf8)
    }
    try fm.createSymbolicLink(atPath: "\(d)/current", withDestinationPath: "one")
    let own = OwnFile("\(d)/current/app")
    expect(!own.changed, "no update")
    try fm.removeItem(atPath: "\(d)/current")
    expect(!own.changed, "between two versions")
    try fm.createSymbolicLink(atPath: "\(d)/current", withDestinationPath: "two")
    expect(own.changed, "an update")
    setenv("MAISON_INDICATOR_HOME", "\(d)/home", 1)
    expect(readNotify() == "all", "no choice made yet")
    try writeNotify("failures")
    expect(readNotify() == "failures", "the choice is kept")
}

enum SelfTest {
    static func run() -> Int32 {
        iconAndLines()
        jobLinesAndNotes()
        do { try filesOfItsOwn() } catch { expect(false, "\(error)") }
        for s in ["idle", "running", "failed", "unreachable"] { expect(IconView.image(s)?.isValid == true, "the icon \(s)") }
        print(failures == 0 ? "selftest: all passed" : "selftest: \(failures) failed")
        return failures == 0 ? 0 : 1
    }
}
