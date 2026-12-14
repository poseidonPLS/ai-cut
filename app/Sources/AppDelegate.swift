// AppDelegate.swift: Cut.app shell. One window: transparent WKWebView (the NLE page served by `ai-cut serve`)
// over the native player view. Bridge per docs/DESIGN.md "Cut.app contract" -> "Bridge".

import AppKit
import AVFoundation
import WebKit

let appVersion = (Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String) ?? "0.1.0"
/// `ai-cut serve` on 127.0.0.1:7878; CUT_DAEMON_PORT (or AI_CUT_PORT) overrides the port.
/// CUT_TRACE=1: every bridge message (except time ticks) to stderr, for debugging the page <-> player link.
let cutTrace = ProcessInfo.processInfo.environment["CUT_TRACE"] == "1"
var traceSeekDone = false
let daemonPort: Int = Int(ProcessInfo.processInfo.environment["CUT_DAEMON_PORT"]
    ?? ProcessInfo.processInfo.environment["AI_CUT_PORT"] ?? "") ?? 7878
let daemonBase = URL(string: "http://127.0.0.1:\(daemonPort)")!

/// Flipped container (top-left origin, like CSS): the player view sits behind the web view.
final class ContainerView: NSView {
    var onLayout: (() -> Void)?
    override var isFlipped: Bool { true }
    override func layout() { super.layout(); onLayout?() }
}

/// Web view that hands Finder file drops to the page as `drop {paths, x, y}` instead of navigating to the file.
final class CutWebView: WKWebView {
    var onDrop: (([String], NSPoint) -> Void)?

    private func files(_ info: NSDraggingInfo) -> [String] {
        let urls = info.draggingPasteboard.readObjects(forClasses: [NSURL.self],
                                                       options: [.urlReadingFileURLsOnly: true]) as? [URL] ?? []
        return urls.map { $0.path }
    }

    override func draggingEntered(_ sender: NSDraggingInfo) -> NSDragOperation {
        files(sender).isEmpty ? super.draggingEntered(sender) : .copy
    }

    override func draggingUpdated(_ sender: NSDraggingInfo) -> NSDragOperation {
        files(sender).isEmpty ? super.draggingUpdated(sender) : .copy
    }

    override func performDragOperation(_ sender: NSDraggingInfo) -> Bool {
        let paths = files(sender)
        if paths.isEmpty { return super.performDragOperation(sender) }
        var p = convert(sender.draggingLocation, from: nil)
        if !isFlipped { p.y = bounds.height - p.y }
        let z = pageZoom * magnification
        onDrop?(paths, NSPoint(x: p.x / z, y: p.y / z))
        return true
    }
}

final class AppDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate, WKNavigationDelegate, WKUIDelegate,
                         WKScriptMessageHandler {
    var window: NSWindow!
    var container: ContainerView!
    var webView: CutWebView!
    let player = PlayerController()
    var viewerRect: CGRect = .zero            // CSS px from the page
    var root: String?
    var pageLoaded = false
    var pendingOpened: String?
    var recentMenu = NSMenu(title: "Open Recent")
    var daemonAlertShown = false
    let selftest: SelftestConfig?

    /// Commands the shell does itself (besides telling the page).
    static let nativeCommands: Set<String> = ["open-episode", "close-window", "minimize", "zoom-window", "reload",
                                              "web-inspector"]

    init(selftest: SelftestConfig?) {
        self.selftest = selftest
        super.init()
    }

    // MARK: launch

    func applicationDidFinishLaunching(_ notification: Notification) {
        buildMenus()
        buildWindow()
        player.onEvent = { [weak self] ev in self?.send(ev) }
        let args = CommandLine.arguments
        if let i = args.firstIndex(of: "--root"), i + 1 < args.count {
            root = (args[i + 1] as NSString).standardizingPath
        } else if root == nil {
            root = UserDefaults.standard.string(forKey: "lastRoot")
        }
        if let r = root, !FileManager.default.fileExists(atPath: r) { root = nil }
        if selftest != nil {
            // Never on screen: the window exists (WebKit and AVPlayer need one) but is not ordered in.
            loadPage()
            selftest?.start(self)
            return
        }
        window.makeKeyAndOrderFront(nil)
        loadPage()
    }

    func application(_ application: NSApplication, open urls: [URL]) {
        for u in urls where u.hasDirectoryPath || (try? u.resourceValues(forKeys: [.isDirectoryKey]).isDirectory) == true {
            openEpisode(u.path)
            return
        }
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        if !flag { window.makeKeyAndOrderFront(nil) }
        return true
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }

    func buildWindow() {
        let cfg = WKWebViewConfiguration()
        cfg.mediaTypesRequiringUserActionForPlayback = []
        cfg.preferences.setValue(true, forKey: "developerExtrasEnabled")
        let ucc = WKUserContentController()
        ucc.add(self, name: "cut")
        if selftest != nil { ucc.add(self, name: "cutTestLog") }
        // Lets the page know before its own scripts run that it is inside Cut.app.
        ucc.addUserScript(WKUserScript(source: "window.cutApp = {version: \(jsString(appVersion))};",
                                       injectionTime: .atDocumentStart, forMainFrameOnly: true))
        cfg.userContentController = ucc

        let frame = NSRect(x: 0, y: 0, width: 1600, height: 960)
        container = ContainerView(frame: frame)
        container.wantsLayer = true
        container.layer?.backgroundColor = NSColor(calibratedWhite: 0.11, alpha: 1).cgColor
        player.view.isHidden = true
        container.addSubview(player.view)

        webView = CutWebView(frame: frame, configuration: cfg)
        webView.autoresizingMask = [.width, .height]
        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.setValue(false, forKey: "drawsBackground")
        webView.underPageBackgroundColor = .clear
        webView.onDrop = { [weak self] paths, p in
            self?.send(["type": "drop", "paths": paths, "x": p.x, "y": p.y, "source": "finder"])
        }
        container.addSubview(webView)
        container.onLayout = { [weak self] in self?.placeViewer() }

        window = NSWindow(contentRect: frame, styleMask: [.titled, .closable, .miniaturizable, .resizable],
                          backing: .buffered, defer: false)
        window.title = "Cut"
        window.minSize = NSSize(width: 960, height: 600)
        window.backgroundColor = NSColor(calibratedWhite: 0.11, alpha: 1)
        window.contentView = container
        window.isReleasedWhenClosed = false
        window.delegate = self
        window.center()
        window.setFrameAutosaveName("CutMainWindow")
        window.tabbingMode = .disallowed
    }

    // MARK: page

    func pageURL() -> URL {
        var c = URLComponents(url: daemonBase.appendingPathComponent("cut-ui/nle/"), resolvingAgainstBaseURL: false)!
        var q: [URLQueryItem] = []
        if let r = root { q.append(URLQueryItem(name: "root", value: r)) }
        q.append(URLQueryItem(name: "app", value: "1"))
        c.queryItems = q
        return c.url!
    }

    func loadPage() {
        checkDaemon { [weak self] up in
            guard let self = self else { return }
            if up {
                self.pageLoaded = false
                // selftest drives the bridge itself: a bare daemon page (same origin), so the editor page's own
                // cutNative and plan loads cannot race the test
                let url = self.selftest != nil ? daemonBase.appendingPathComponent("api/health") : self.pageURL()
                self.webView.load(URLRequest(url: url))
            } else {
                self.showDaemonDown()
            }
        }
    }

    func checkDaemon(_ done: @escaping (Bool) -> Void) {
        var req = URLRequest(url: daemonBase.appendingPathComponent("api/health"))
        req.timeoutInterval = 1.5
        URLSession.shared.dataTask(with: req) { _, resp, err in
            let ok = err == nil && (resp as? HTTPURLResponse)?.statusCode == 200
            DispatchQueue.main.async { done(ok) }
        }.resume()
    }

    func showDaemonDown() {
        if daemonAlertShown { return }
        if selftest != nil { selftest?.log(["type": "daemon-down"]); return }
        daemonAlertShown = true
        let a = NSAlert()
        a.messageText = "ai-cut serve is not answering"
        a.informativeText = "Cut.app gets its page, the timeline and every edit from `ai-cut serve` at 127.0.0.1:\(daemonPort). "
            + "Start it in a terminal: ai-cut serve --root <folder with your projects>"
        a.addButton(withTitle: "Retry")
        a.addButton(withTitle: "Quit")
        a.beginSheetModal(for: window) { [weak self] resp in
            guard let self = self else { return }
            self.daemonAlertShown = false
            switch resp {
            case .alertFirstButtonReturn: self.waitForDaemon(tries: 10)
            default: NSApp.terminate(nil)
            }
        }
    }

    func waitForDaemon(tries: Int) {
        checkDaemon { [weak self] up in
            guard let self = self else { return }
            if up { self.loadPage() } else if tries > 0 {
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { self.waitForDaemon(tries: tries - 1) }
            } else { self.showDaemonDown() }
        }
    }

    // MARK: native -> JS

    func send(_ ev: [String: Any]) {
        send(ev, fallback: nil)
    }

    /// fallback runs when the page has no window.cutNative.on (page missing or not the NLE page).
    func send(_ ev: [String: Any], fallback: (() -> Void)?) {
        selftest?.log(ev)
        if cutTrace, (ev["type"] as? String) != "time" { FileHandle.standardError.write("native->page \(ev)\n".data(using: .utf8)!) }
        guard pageLoaded, let data = try? JSONSerialization.data(withJSONObject: ev),
              let json = String(data: data, encoding: .utf8) else { fallback?(); return }
        let js = "(window.cutNative && typeof window.cutNative.on === 'function') ? (window.cutNative.on(\(json)), true) : false"
        webView.evaluateJavaScript(js) { result, _ in
            if (result as? Bool) != true { fallback?() }
        }
    }

    // MARK: JS -> native

    func userContentController(_ ucc: WKUserContentController, didReceive message: WKScriptMessage) {
        if message.name == "cutTestLog" { selftest?.page(message.body); return }
        if cutTrace { FileHandle.standardError.write("page->native \(message.name) \(message.body)\n".data(using: .utf8)!) }
        guard message.name == "cut", let m = message.body as? [String: Any], let type = m["type"] as? String else { return }
        func n(_ k: String) -> Double? { (m[k] as? NSNumber)?.doubleValue ?? (m[k] as? String).flatMap(Double.init) }
        switch type {
        case "plan":
            guard let s = m["url"] as? String, let u = planURL(s) else {
                send(["type": "error", "message": "plan: bad or disallowed url \(m["url"] ?? "")"]); return
            }
            player.loadPlan(u)
            // debug only: CUT_TRACE_SEEK=<frame> jumps there once the first plan is in (to check picture without input)
            if cutTrace, let f = Int(ProcessInfo.processInfo.environment["CUT_TRACE_SEEK"] ?? ""), !traceSeekDone {
                traceSeekDone = true
                DispatchQueue.main.asyncAfter(deadline: .now() + 3) { [weak self] in self?.player.seek(f, exact: true) }
            }
        case "play": player.play()
        case "pause": player.pause()
        case "rate": player.setRate(n("r") ?? 0)
        case "seek": player.seek(Int((n("f") ?? 0).rounded()), exact: (m["exact"] as? Bool) ?? true)
        case "step": player.step(Int(n("n") ?? 1))
        case "viewer":
            viewerRect = CGRect(x: n("x") ?? 0, y: n("y") ?? 0, width: n("w") ?? 0, height: n("h") ?? 0)
            placeViewer()
        case "open-panel": openPanel(kind: (m["kind"] as? String) ?? "episode")
        case "reveal":
            if let p = m["path"] as? String { reveal(p) }
        case "recent-add":
            if let r = m["root"] as? String { addRecent(r, title: m["title"] as? String) }
        case "open-episode":
            if let r = m["root"] as? String, FileManager.default.fileExists(atPath: r) { openEpisode(r) }
            else { send(["type": "error", "message": "open-episode: no such folder \(m["root"] ?? "")"]) }
        case "title":
            if let t = m["text"] as? String { window.title = t.isEmpty ? "Cut" : t }
        default:
            send(["type": "error", "message": "unknown message type \(type)"])
        }
    }

    /// Plans come from the daemon (relative URLs resolve against it) or a local file (tests, agents).
    func planURL(_ s: String) -> URL? {
        guard let u = URL(string: s, relativeTo: daemonBase)?.absoluteURL else { return nil }
        if u.isFileURL { return u }
        return (u.host == "127.0.0.1" && u.port == daemonPort) ? u : nil
    }

    func placeViewer() {
        let z = webView.pageZoom * webView.magnification
        let r = CGRect(x: viewerRect.minX * z, y: viewerRect.minY * z, width: viewerRect.width * z,
                       height: viewerRect.height * z)
        player.view.isHidden = r.width < 2 || r.height < 2
        if player.view.frame != r { player.view.frame = r }
    }

    // MARK: menus

    func buildMenus() {
        let main = NSMenu()
        let appItem = NSMenuItem()
        main.addItem(appItem)
        let appMenu = NSMenu()
        appMenu.addItem(withTitle: "About Cut", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "Hide Cut", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        let ho = appMenu.addItem(withTitle: "Hide Others", action: #selector(NSApplication.hideOtherApplications(_:)), keyEquivalent: "h")
        ho.keyEquivalentModifierMask = [.command, .option]
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "Quit Cut", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        appItem.submenu = appMenu
        for (title, specs) in menuTable {
            let item = NSMenuItem()
            let menu = NSMenu(title: title)
            menu.autoenablesItems = false
            for s in specs {
                if s.command.isEmpty { menu.addItem(.separator()); continue }
                if s.command == "open-recent" {
                    let r = NSMenuItem(title: s.title, action: nil, keyEquivalent: "")
                    r.submenu = recentMenu
                    menu.addItem(r)
                    continue
                }
                let mi = NSMenuItem(title: s.title, action: #selector(menuAction(_:)), keyEquivalent: s.key)
                mi.keyEquivalentModifierMask = s.key.isEmpty ? [] : s.mods
                mi.representedObject = s.command
                mi.target = self
                menu.addItem(mi)
            }
            item.submenu = menu
            main.addItem(item)
            if title == "Window" { NSApp.windowsMenu = menu }
            if title == "Help" { NSApp.helpMenu = menu }
        }
        NSApp.mainMenu = main
        rebuildRecent()
    }

    @objc func menuAction(_ sender: NSMenuItem) {
        guard let c = sender.representedObject as? String else { return }
        menuCommand(c)
    }

    func menuCommand(_ c: String) {
        switch c {
        case "open-episode": openPanel(kind: "episode")
        case "close-window": window.performClose(nil)
        case "minimize": window.performMiniaturize(nil)
        case "zoom-window": window.performZoom(nil)
        case "reload": loadPage()
        case "web-inspector": break  // right-click > Inspect Element (developerExtrasEnabled)
        case "cut", "copy", "paste", "select-all", "delete":
            // Text fields in the page keep working: the standard action goes to the web view too.
            let sel: Selector = c == "cut" ? #selector(NSText.cut(_:)) : c == "copy" ? #selector(NSText.copy(_:))
                : c == "paste" ? #selector(NSText.paste(_:)) : c == "delete" ? #selector(NSText.delete(_:))
                : #selector(NSText.selectAll(_:))
            NSApp.sendAction(sel, to: nil, from: self)
        default: break
        }
        send(["type": "menu", "command": c], fallback: { [weak self] in self?.menuFallback(c) })
    }

    /// What the shell does when no NLE page is listening (page not built yet, or daemon page error).
    func menuFallback(_ c: String) {
        switch c {
        case "reveal-in-finder": if let r = root { reveal(r) }
        case "import-media": openPanel(kind: "media")
        case "new-episode": openPanel(kind: "episode")
        default: break
        }
    }

    // MARK: panels, recents, Finder

    func openPanel(kind: String) {
        let p = NSOpenPanel()
        p.canChooseDirectories = true
        if kind == "media" {
            p.canChooseFiles = true
            p.allowsMultipleSelection = true
            p.message = "Import media into the episode"
            p.prompt = "Import"
        } else {
            p.canChooseFiles = false
            p.allowsMultipleSelection = false
            p.message = "Choose an episode folder (the one with edit/timeline.json)"
            p.prompt = "Open"
        }
        if let r = root { p.directoryURL = URL(fileURLWithPath: r) }
        p.beginSheetModal(for: window) { [weak self] resp in
            guard let self = self, resp == .OK else { return }
            if kind == "media" {
                self.send(["type": "drop", "paths": p.urls.map { $0.path }, "source": "panel"])
            } else if let u = p.url {
                self.openEpisode(u.path)
            }
        }
    }

    func openEpisode(_ path: String) {
        root = (path as NSString).standardizingPath
        UserDefaults.standard.set(root, forKey: "lastRoot")
        addRecent(root!, title: nil)
        window.representedURL = URL(fileURLWithPath: root!)
        pendingOpened = root
        loadPage()
    }

    func addRecent(_ r: String, title: String?) {
        var list = (UserDefaults.standard.array(forKey: "recents") as? [[String: String]]) ?? []
        let old = list.first { $0["root"] == r }
        list.removeAll { $0["root"] == r }
        let t = title ?? old?["title"] ?? (r as NSString).lastPathComponent
        list.insert(["root": r, "title": t], at: 0)
        UserDefaults.standard.set(Array(list.prefix(12)), forKey: "recents")
        rebuildRecent()
    }

    func rebuildRecent() {
        recentMenu.removeAllItems()
        let list = (UserDefaults.standard.array(forKey: "recents") as? [[String: String]]) ?? []
        for e in list {
            guard let r = e["root"] else { continue }
            let mi = NSMenuItem(title: e["title"] ?? r, action: #selector(openRecent(_:)), keyEquivalent: "")
            mi.toolTip = r
            mi.representedObject = r
            mi.target = self
            recentMenu.addItem(mi)
        }
        if !list.isEmpty { recentMenu.addItem(.separator()) }
        let clear = NSMenuItem(title: "Clear Menu", action: #selector(clearRecent), keyEquivalent: "")
        clear.target = self
        clear.isEnabled = !list.isEmpty
        recentMenu.addItem(clear)
    }

    @objc func openRecent(_ sender: NSMenuItem) {
        guard let r = sender.representedObject as? String else { return }
        if FileManager.default.fileExists(atPath: r) { openEpisode(r) }
        else { send(["type": "error", "message": "That episode folder is gone: \(r)"]) }
        openEpisode(r)
    }

    @objc func clearRecent() {
        UserDefaults.standard.removeObject(forKey: "recents")
        rebuildRecent()
    }

    func reveal(_ path: String) {
        let u = URL(fileURLWithPath: path)
        if FileManager.default.fileExists(atPath: u.path) { NSWorkspace.shared.activateFileViewerSelecting([u]) }
        else { send(["type": "error", "message": "reveal: no such file \(path)"]) }
    }

    // MARK: navigation lock

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let u = action.request.url else { decisionHandler(.cancel); return }
        if u.scheme == "about" || (u.scheme == "http" && u.host == "127.0.0.1" && u.port == daemonPort) {
            decisionHandler(.allow); return
        }
        decisionHandler(.cancel)
        if ["http", "https", "mailto"].contains(u.scheme ?? "") && selftest == nil { NSWorkspace.shared.open(u) }
    }

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let u = action.request.url, selftest == nil { NSWorkspace.shared.open(u) }
        return nil
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        pageLoaded = true
        send(["type": "ready", "version": appVersion, "engine": cutEngineVersion, "root": root ?? NSNull()])
        if let r = pendingOpened { pendingOpened = nil; send(["type": "opened", "root": r]) }
        selftest?.pageReady(self)
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        checkDaemon { [weak self] up in if !up { self?.showDaemonDown() } }
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { loadPage() }

    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void) {
        let a = NSAlert()
        a.messageText = message
        a.beginSheetModal(for: window) { _ in completionHandler() }
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
        let a = NSAlert()
        a.messageText = message
        a.addButton(withTitle: "OK")
        a.addButton(withTitle: "Cancel")
        a.beginSheetModal(for: window) { r in completionHandler(r == .alertFirstButtonReturn) }
    }
}

func jsString(_ s: String) -> String {
    let d = try? JSONSerialization.data(withJSONObject: [s])
    let a = d.flatMap { String(data: $0, encoding: .utf8) } ?? "[\"\"]"
    return String(a.dropFirst().dropLast())
}
