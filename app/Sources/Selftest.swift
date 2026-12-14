// Selftest.swift: `Cut --selftest <plan.json|url> [--seek F]` runs the bridge end to end with the window never on
// screen: the page (whatever the daemon serves) gets a test window.cutNative, posts plan / viewer / seek / step /
// play / pause / a foreign navigation through the real message handler, and every event it receives is printed
// as one JSON line. Exit 0 when every check passes. For agents and CI; no window is ever shown.

import AppKit
import Foundation

final class SelftestConfig {
    let plan: String
    let seekF: Int
    var events: [[String: Any]] = []
    var checks: [String: Bool] = [:]
    weak var app: AppDelegate?
    private var started = false
    private var t0 = CFAbsoluteTimeGetCurrent()

    init(plan: String, seekF: Int) { self.plan = plan; self.seekF = seekF }

    /// A URL as given (http:, file:), else a file path, relative ones resolved against the current folder.
    var planURL: String {
        if plan.contains("://") { return plan }
        let cwd = URL(fileURLWithPath: FileManager.default.currentDirectoryPath, isDirectory: true)
        return URL(fileURLWithPath: plan, relativeTo: cwd).standardizedFileURL.absoluteString
    }

    static func fromArgs() -> SelftestConfig? {
        let a = CommandLine.arguments
        guard let i = a.firstIndex(of: "--selftest"), i + 1 < a.count else { return nil }
        var f = 2000
        if let j = a.firstIndex(of: "--seek"), j + 1 < a.count { f = Int(a[j + 1]) ?? f }
        return SelftestConfig(plan: a[i + 1], seekF: f)
    }

    func out(_ o: [String: Any]) {
        var o = o
        o["t_ms"] = Int((CFAbsoluteTimeGetCurrent() - t0) * 1000)
        if let d = try? JSONSerialization.data(withJSONObject: o, options: [.sortedKeys]), let s = String(data: d, encoding: .utf8) {
            print(s); fflush(stdout)
        }
    }

    func log(_ ev: [String: Any]) {
        if (ev["type"] as? String) == "time" { return }  // native side: only non-time events (page side has all)
        out(["side": "native", "event": ev])
    }

    func start(_ app: AppDelegate) {
        self.app = app
        DispatchQueue.main.asyncAfter(deadline: .now() + 30) { [weak self] in self?.finish(timeout: true) }
    }

    /// Events as the page received them through window.cutNative.on.
    func page(_ body: Any) {
        guard let ev = body as? [String: Any] else { return }
        events.append(ev)
        if (ev["type"] as? String) != "time" { out(["side": "page", "event": ev]) }
    }

    func pageReady(_ app: AppDelegate) {
        if started { return }
        started = true
        let harness = """
        window.cutNative = {on: function(ev){ window.webkit.messageHandlers.cutTestLog.postMessage(ev); }};
        window.__post = function(m){ window.webkit.messageHandlers.cut.postMessage(m); };
        """
        app.webView.evaluateJavaScript(harness) { _, _ in
            self.post(["type": "viewer", "x": 20, "y": 40, "w": 640, "h": 360])
            self.post(["type": "title", "text": "Cut selftest"])
            self.post(["type": "plan", "url": self.planURL])
            self.waitFor({ $0["type"] as? String == "plan-loaded" }, timeout: 15) { ev in
                self.checks["plan-loaded"] = ev != nil
                self.checks["viewer placed"] = app.player.view.frame == CGRect(x: 20, y: 40, width: 640, height: 360)
                    && !app.player.view.isHidden
                self.checks["title"] = app.window.title == "Cut selftest"
                self.seekThenStep()
            }
        }
    }

    func seekThenStep() {
        guard let app = app else { return }
        let mark = events.count
        post(["type": "seek", "f": seekF, "exact": true])
        waitFor({ $0["type"] as? String == "time" && ($0["f"] as? Int) == self.seekF }, after: mark, timeout: 5) { ev in
            self.checks["seek exact"] = ev != nil
            let m2 = self.events.count
            self.post(["type": "step", "n": 1])
            self.waitFor({ $0["type"] as? String == "time" && ($0["f"] as? Int) == self.seekF + 1 }, after: m2, timeout: 5) { ev in
                self.checks["step +1"] = ev != nil
                let mr = self.events.count
                self.post(["type": "plan", "url": self.planURL])  // rebuild keeps the current time
                self.waitFor({ $0["type"] as? String == "plan-loaded" }, after: mr, timeout: 15) { _ in
                self.waitFor({ $0["type"] as? String == "time" }, after: mr, timeout: 3) { ev in
                self.checks["rebuild keeps time"] = (ev?["f"] as? Int) == self.seekF + 1
                let m3 = self.events.count
                self.post(["type": "play"])
                DispatchQueue.main.asyncAfter(deadline: .now() + 1.0) {
                    self.post(["type": "pause"])
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) {
                        let ts = self.events[m3...].filter { $0["type"] as? String == "time" && ($0["playing"] as? Bool) == true }
                        let fs = ts.compactMap { $0["f"] as? Int }
                        self.out(["side": "test", "play_time_events": ts.count, "first_f": fs.first ?? -1, "last_f": fs.last ?? -1])
                        self.checks["play advances"] = (fs.last ?? 0) - (fs.first ?? 0) >= 12
                        let before = app.webView.url
                        app.webView.evaluateJavaScript("location.href = 'https://example.com/'") { _, _ in
                            DispatchQueue.main.asyncAfter(deadline: .now() + 0.8) {
                                self.checks["navigation lock"] = app.webView.url == before
                                self.post(["type": "bogus"])
                                DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) {
                                    self.checks["unknown type -> error"] = self.events.contains {
                                        $0["type"] as? String == "error" && (($0["message"] as? String) ?? "").contains("bogus")
                                    }
                                    self.finish(timeout: false)
                                }
                            }
                        }
                    }
                }
                }
                }
            }
        }
    }

    func post(_ m: [String: Any]) {
        guard let d = try? JSONSerialization.data(withJSONObject: m), let s = String(data: d, encoding: .utf8) else { return }
        app?.webView.evaluateJavaScript("window.__post(\(s))", completionHandler: nil)
    }

    func waitFor(_ pred: @escaping ([String: Any]) -> Bool, after: Int = 0, timeout: Double,
                 done: @escaping ([String: Any]?) -> Void) {
        let deadline = CFAbsoluteTimeGetCurrent() + timeout
        func poll() {
            if let e = events[min(after, events.count)...].first(where: pred) { done(e); return }
            if CFAbsoluteTimeGetCurrent() > deadline { done(nil); return }
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) { poll() }
        }
        poll()
    }

    func finish(timeout: Bool) {
        if timeout { checks["finished in time"] = false }
        let ok = !checks.isEmpty && checks.values.allSatisfy { $0 }
        out(["side": "test", "checks": checks, "ok": ok])
        exit(ok ? 0 : 1)
    }
}
