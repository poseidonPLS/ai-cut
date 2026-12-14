// PlayerController.swift: the live viewer. Owns the AVPlayer and the view it draws in (placed behind the web view),
// rebuilds the composition on every new plan rev and keeps the current time.

import AVFoundation
import AppKit

final class PlayerView: NSView {
    let playerLayer = AVPlayerLayer()

    override init(frame: NSRect) {
        super.init(frame: frame)
        wantsLayer = true
        layer = CALayer()
        layer?.backgroundColor = NSColor.black.cgColor
        playerLayer.videoGravity = .resizeAspect
        playerLayer.backgroundColor = NSColor.black.cgColor
        layer?.addSublayer(playerLayer)
    }

    required init?(coder: NSCoder) { fatalError() }

    override func layout() {
        super.layout()
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        playerLayer.frame = bounds
        playerLayer.contentsScale = window?.backingScaleFactor ?? 2
        CATransaction.commit()
    }

    override func viewDidChangeBackingProperties() {
        super.viewDidChangeBackingProperties()
        playerLayer.contentsScale = window?.backingScaleFactor ?? 2
    }

    override func hitTest(_ point: NSPoint) -> NSView? { nil }  // clicks go to the web view above
}

final class PlayerController {
    let engine = Engine()
    let player = AVPlayer()
    let view = PlayerView(frame: .zero)
    var build: EngineBuild?
    var onEvent: (([String: Any]) -> Void)?

    private var timeObserver: Any?
    private var endObserver: NSObjectProtocol?
    private var rateObserver: NSKeyValueObservation?
    private var wantedRate: Float = 0  // what the user last asked for; a rebuild restores this, not the rate it started with
    private var building = false
    private var pendingURL: URL?
    private var lastLoadedRev: String?
    private var restoring = false  // swapping items: no time events until the old time is back

    init() {
        view.playerLayer.player = player
        player.actionAtItemEnd = .pause
        player.automaticallyWaitsToMinimizeStalling = false
        // every rate change (play, pause, end of cut) reaches the page at once, so its Play/Pause state never lags
        rateObserver = player.observe(\.rate, options: [.new]) { [weak self] _, _ in
            DispatchQueue.main.async { self?.emitTime() }
        }
    }

    var fps: Double { build?.plan.fps ?? 24 }

    var currentFrame: Int {
        let t = CMTimeGetSeconds(player.currentTime())
        return t.isFinite ? Int(floor(t * fps + 1e-3)) : 0
    }

    var lastFrame: Int { max(0, (build.map { Int(floor(CMTimeGetSeconds($0.composition.duration) * $0.plan.fps + 1e-3)) } ?? 1) - 1) }

    // MARK: plan

    func loadPlan(_ url: URL) {
        if building { pendingURL = url; return }
        building = true
        let started = CFAbsoluteTimeGetCurrent()
        fetch(url) { [weak self] result in
            guard let self = self else { return }
            switch result {
            case .failure(let err):
                self.onEvent?(["type": "error", "message": "plan: \(err)"])
                self.finishBuild()
            case .success(let data):
                let plan: PlaybackPlan
                do { plan = try parsePlan(data) } catch {
                    self.onEvent?(["type": "error", "message": "plan: \(error)"])
                    self.finishBuild()
                    return
                }
                let engine = self.engine
                Task.detached {
                    let b = await engine.build(plan: plan)
                    await MainActor.run {
                        self.install(b, totalMs: (CFAbsoluteTimeGetCurrent() - started) * 1000)
                        self.finishBuild()
                    }
                }
            }
        }
    }

    private func finishBuild() {
        building = false
        if let next = pendingURL { pendingURL = nil; loadPlan(next) }
    }

    private func fetch(_ url: URL, done: @escaping (Result<Data, Error>) -> Void) {
        if url.isFileURL {
            done(Result { try Data(contentsOf: url) })
            return
        }
        var req = URLRequest(url: url)
        req.timeoutInterval = 30
        req.cachePolicy = .reloadIgnoringLocalCacheData
        URLSession.shared.dataTask(with: req) { data, resp, err in
            DispatchQueue.main.async {
                if let err = err { done(.failure(err)); return }
                let code = (resp as? HTTPURLResponse)?.statusCode ?? 200
                guard let data = data, code == 200 else {
                    let body = data.flatMap { String(data: $0.prefix(300), encoding: .utf8) } ?? ""
                    done(.failure(PlanError.bad("HTTP \(code) \(body)")))
                    return
                }
                done(.success(data))
            }
        }.resume()
    }

    private func install(_ b: EngineBuild, totalMs: Double) {
        let keep = build == nil ? CMTime.zero : player.currentTime()
        let fpsChanged = build?.plan.fps != b.plan.fps
        build = b
        let item = b.makePlayerItem()
        if let o = endObserver { NotificationCenter.default.removeObserver(o) }
        endObserver = NotificationCenter.default.addObserver(forName: .AVPlayerItemDidPlayToEndTime, object: item,
                                                             queue: .main) { [weak self] _ in
            self?.wantedRate = 0
            self?.onEvent?(["type": "ended"])
            self?.emitTime()
        }
        restoring = true
        player.replaceCurrentItem(with: item)
        if timeObserver == nil || fpsChanged { installTimeObserver(b.frameDuration) }
        let end = b.composition.duration
        let t = keep < end ? keep : max(.zero, end - b.frameDuration)
        player.seek(to: t, toleranceBefore: .zero, toleranceAfter: .zero) { [weak self] _ in
            self?.restoring = false
            if let w = self?.wantedRate, w != 0 { self?.player.rate = w }
            self?.emitTime()
        }
        var warnings: [Any] = b.plan.warnings
        warnings += b.warnings.map { ["kind": "engine", "message": $0] as [String: Any] }
        lastLoadedRev = b.plan.revString
        onEvent?(["type": "plan-loaded", "rev": b.plan.rev, "ms": (b.ms * 10).rounded() / 10,
                  "total_ms": (totalMs * 10).rounded() / 10, "warnings": warnings,
                  "duration_f": Int((CMTimeGetSeconds(end) * b.plan.fps).rounded())])
    }

    private func installTimeObserver(_ interval: CMTime) {
        if let o = timeObserver { player.removeTimeObserver(o) }
        timeObserver = player.addPeriodicTimeObserver(forInterval: interval, queue: .main) { [weak self] _ in
            self?.emitTime()
        }
    }

    func emitTime() {
        if restoring { return }
        onEvent?(["type": "time", "f": currentFrame, "playing": player.rate != 0, "rate": Double(player.rate)])
    }

    // MARK: transport

    func play() {
        guard build != nil else { return }
        if currentFrame >= lastFrame { seek(0, exact: true) }
        wantedRate = 1
        player.rate = 1
        emitTime()  // the page learns "playing" now, not at the first tick (a quick second click then pauses)
    }

    func pause() { wantedRate = 0; player.pause(); emitTime() }

    func setRate(_ r: Double) {
        guard let item = player.currentItem else { return }
        var rate = Float(r)
        if rate < 0 && !item.canPlayReverse { rate = 0 }
        if rate > 2 && !item.canPlayFastForward { rate = 2 }
        if rate < -2 && !item.canPlayFastReverse { rate = -2 }
        if rate > 0 && currentFrame >= lastFrame { seek(0, exact: true) }
        wantedRate = rate
        player.rate = rate
        emitTime()
    }

    func seek(_ f: Int, exact: Bool) {
        guard let b = build else { return }
        let ff = min(max(0, f), lastFrame)
        let t = b.time(ofFrame: ff)
        let tol = exact ? CMTime.zero : CMTime(value: 1, timescale: 2)
        player.seek(to: t, toleranceBefore: tol, toleranceAfter: tol) { [weak self] done in
            if done { self?.emitTime() }
        }
    }

    func step(_ n: Int) {
        wantedRate = 0
        player.pause()
        seek(currentFrame + n, exact: true)
    }
}
