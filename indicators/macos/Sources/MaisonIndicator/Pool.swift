// The connection (docs/indicators.md): connection.json from `maison indicator setup`, one WebSocket to /events,
// silence for 35 s or a close shows "Can't reach the pool" and reconnects after 1, 2, 5, then every 10 s.
import Foundation
import Security

struct Connection: Codable {
    var url: String
    var key: String?
    var coordinatorCa: String?
    var host: String?
    var machine: String?
}

func indicatorHome() -> URL {
    if let h = ProcessInfo.processInfo.environment["MAISON_INDICATOR_HOME"] { return URL(fileURLWithPath: h) }
    return FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Application Support/maison-indicator")
}

func readConnection() -> Connection? {
    guard let d = try? Data(contentsOf: indicatorHome().appendingPathComponent("connection.json")),
          var c = try? JSONDecoder().decode(Connection.self, from: d) else { return nil }
    if let u = ProcessInfo.processInfo.environment["MAISON_URL"], !u.isEmpty { c.url = u }
    while c.url.hasSuffix("/") { c.url.removeLast() }
    return c
}

/// Which jobs notify, for this user on this computer (Model.notify).
func readNotify() -> String { Model.notifyChoice(try? String(contentsOf: indicatorHome().appendingPathComponent("notifications"), encoding: .utf8)) }

func writeNotify(_ choice: String) throws {
    try FileManager.default.createDirectory(at: indicatorHome(), withIntermediateDirectories: true)
    try choice.write(to: indicatorHome().appendingPathComponent("notifications"), atomically: true, encoding: .utf8)
}

/// A small log next to connection.json (what happened, never keys).
func note(_ s: String) {
    let line = "\(ISO8601DateFormatter().string(from: Date())) \(s)\n"
    let f = indicatorHome().appendingPathComponent("indicator.log")
    if let h = try? FileHandle(forWritingTo: f) {
        h.seekToEndOfFile()
        h.write(line.data(using: .utf8)!)
        try? h.close()
    } else {
        try? FileManager.default.createDirectory(at: indicatorHome(), withIntermediateDirectories: true)
        try? line.data(using: .utf8)!.write(to: f)
    }
    if ProcessInfo.processInfo.environment["MAISON_INDICATOR_DEV"] != nil { FileHandle.standardError.write(line.data(using: .utf8)!) }
}

/// Dev mode only: every attempt and failure, for checks.
func devNote(_ s: String) {
    if ProcessInfo.processInfo.environment["MAISON_INDICATOR_DEV"] != nil { FileHandle.standardError.write("\(ISO8601DateFormatter().string(from: Date())) \(s)\n".data(using: .utf8)!) }
}

/// An update puts another version where this program is (through a link: packages/cli/src/setup-indicator.ts). launchd
/// starts it when this one ends with an error.
struct OwnFile {
    let path: String
    private let was: NSDictionary?

    init(_ path: String) {
        self.path = path
        was = Self.stamp(path)
    }

    private static func stamp(_ path: String) -> NSDictionary? {
        guard let a = try? FileManager.default.attributesOfItem(atPath: path) else { return nil }
        return [FileAttributeKey.size: a[.size] ?? 0, FileAttributeKey.modificationDate: a[.modificationDate] ?? Date.distantPast] as NSDictionary
    }

    var changed: Bool {
        guard let was, let now = Self.stamp(path) else { return false }
        return now != was
    }
}

/// Trust only the pinned CA when connection.json has one (HTTPS).
final class PinnedTrust: NSObject, URLSessionDelegate {
    var anchor: SecCertificate?

    func setCA(_ pem: String?) {
        anchor = nil
        guard let pem else { return }
        let b64 = pem.components(separatedBy: "\n").filter { !$0.hasPrefix("-----") }.joined()
        if let der = Data(base64Encoded: b64) { anchor = SecCertificateCreateWithData(nil, der as CFData) }
    }

    func urlSession(_ session: URLSession, didReceive challenge: URLAuthenticationChallenge, completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
        guard challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust,
              let trust = challenge.protectionSpace.serverTrust, let anchor else {
            return completionHandler(.performDefaultHandling, nil)
        }
        SecTrustSetAnchorCertificates(trust, [anchor] as CFArray)
        SecTrustSetAnchorCertificatesOnly(trust, true)
        var err: CFError?
        if SecTrustEvaluateWithError(trust, &err) { completionHandler(.useCredential, URLCredential(trust: trust)) }
        else { completionHandler(.cancelAuthenticationChallenge, nil) }
    }
}

@MainActor
final class Pool: ObservableObject {
    @Published var state: PoolState?
    @Published var connected = false
    @Published var why = "connecting…"
    var conn: Connection?
    var onFinished: ((Finished) -> Void)?

    private let trust = PinnedTrust()
    private let own = OwnFile(CommandLine.arguments[0])
    private lazy var session = URLSession(configuration: .ephemeral, delegate: trust, delegateQueue: nil)
    private var task: URLSessionWebSocketTask?
    private var attempt = 0
    private var silence: Timer?
    private var retry: Timer?
    private var generation = 0

    func start() { connect() }

    func connect() {
        retry?.invalidate()
        retry = nil
        task?.cancel(with: .goingAway, reason: nil)
        generation += 1
        let gen = generation
        guard let c = readConnection() else {
            setDown("Not connected. Run maison indicator on")
            return later()
        }
        conn = c
        trust.setCA(c.coordinatorCa)
        guard let url = Model.eventsURL(c.url, host: c.host ?? "") else {
            setDown("Invalid address: \(c.url)")
            return later()
        }
        var req = URLRequest(url: url)
        if let k = c.key { req.setValue("Bearer \(k)", forHTTPHeaderField: "Authorization") }
        devNote("connecting to \(url.absoluteString)")
        let t = session.webSocketTask(with: req)
        t.maximumMessageSize = 4 * 1024 * 1024
        task = t
        t.resume()
        heard(gen)
        receive(t, gen)
    }

    private func receive(_ t: URLSessionWebSocketTask, _ gen: Int) {
        t.receive { [weak self] result in
            Task { @MainActor in
                guard let self, gen == self.generation else { return }
                switch result {
                case .failure(let e):
                    devNote("link failed: \(e.localizedDescription)")
                    self.setDown("Can't reach the pool")
                    self.later()
                case .success(let msg):
                    self.attempt = 0
                    self.heard(gen)
                    if case .string(let s) = msg { self.handle(s) }
                    self.receive(t, gen)
                }
            }
        }
    }

    private func handle(_ s: String) {
        guard let d = s.data(using: .utf8),
              let head = try? JSONSerialization.jsonObject(with: d) as? [String: Any],
              let type = head["type"] as? String else { return }
        switch type {
        case "state":
            // The pool says something each time a machine starts again, and so after this one was updated.
            if own.changed {
                note("an update is here")
                exit(1)
            }
            if let st = try? JSONDecoder().decode(PoolState.self, from: d) {
                if !connected { note("connected to \(conn?.url ?? "?")") }
                state = st
                connected = true
            }
        case "finished":
            if let f = try? JSONDecoder().decode(Finished.self, from: d) { onFinished?(f) }
        default:
            break
        }
    }

    private func heard(_ gen: Int) {
        silence?.invalidate()
        silence = Timer.scheduledTimer(withTimeInterval: Model.silence, repeats: false) { [weak self] _ in
            Task { @MainActor in
                guard let self, gen == self.generation else { return }
                self.task?.cancel(with: .goingAway, reason: nil)
                self.setDown("Can't reach the pool")
                self.later()
            }
        }
    }

    private func setDown(_ why: String) {
        if connected { note("\(why)") }
        connected = false
        self.why = why
        generation += 1
    }

    private func later() {
        guard retry == nil else { return }
        let delay = Model.reconnectDelay(attempt)
        attempt += 1
        retry = Timer.scheduledTimer(withTimeInterval: delay, repeats: false) { [weak self] _ in
            Task { @MainActor in
                self?.retry = nil
                self?.connect()
            }
        }
    }

    /// POST to the coordinator; the reply's JSON and whether it was 2xx.
    func post(_ path: String, _ body: [String: Any] = [:]) async -> (Bool, [String: Any]) {
        guard let c = conn, let url = URL(string: c.url + path) else { return (false, ["error": "Not connected"]) }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        if let k = c.key { req.setValue("Bearer \(k)", forHTTPHeaderField: "Authorization") }
        req.httpBody = try? JSONSerialization.data(withJSONObject: body)
        do {
            let (d, r) = try await session.data(for: req)
            let j = (try? JSONSerialization.jsonObject(with: d) as? [String: Any]) ?? [:]
            let ok = ((r as? HTTPURLResponse)?.statusCode ?? 0) / 100 == 2
            note("POST \(path) \(body) -> \(ok ? "ok" : (j["error"] as? String ?? "failed"))")
            return (ok, j)
        } catch {
            return (false, ["error": "Can't reach the pool"])
        }
    }

    func cancel(_ id: String) async -> (Bool, [String: Any]) {
        await post("/api/jobs/\(id)/cancel")
    }

    func setMode(_ mode: String) async -> (Bool, [String: Any]) {
        guard let m = conn?.machine else { return (false, ["error": "This machine doesn't run jobs"]) }
        return await post("/api/machines/\(m)/mode", ["mode": mode])
    }

    /// The dashboard, signed in with a one-time link when there is a key.
    func dashboardURL(_ path: String = "") async -> URL? {
        guard let c = conn else { return nil }
        if c.key != nil && path.isEmpty {
            let (ok, j) = await post("/api/signin-links")
            if ok, let u = j["url"] as? String { return URL(string: u) }
        }
        return URL(string: c.url + path)
    }
}
