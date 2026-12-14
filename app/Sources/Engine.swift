// Engine.swift: playback plan JSON -> AVMutableComposition + AVMutableVideoComposition + AVAudioMix.
// Shared by Cut.app (live viewer) and engine-test (frames + mixed audio for checks). No AppKit here.
//
// Plan schema: docs/DESIGN.md "Cut.app contract", U2. Interpretations made here (keep plan.py in step):
//   - layer.dur_f is the layer's whole length on the timeline, hold included. The source plays from src_in_s to
//     src_out_s at speed (plan.py's fields; without them: src_in_f at src_fps, for dur_f - hold_f frames), then
//     the last shown frame is held to fill dur_f, as compile does.
//   - layer.src_in_f counts frames at the file's own rate (src_fps; probed when missing).
//   - Frames are sampled at the middle of each timeline frame (source time + half a timeline frame, times speed).
//     That is what ffmpeg's fps filter (round=near) picks in compile, so a 30 fps scene on a 24 fps timeline and
//     1.2x clips land on the same source frame as the master.
//   - seg.env = [[t_s, db]] in absolute timeline seconds (plan.py), linear in dB between points, flat outside;
//     added to gain_db. fade_in_s / fade_out_s = linear amplitude ramps at the segment's ends (compile's afade).
//     seg.src_out_s (optional) ends the source sound there; silence after it (compile pads clip sound).
//   - fit: "fill" = cover + centre crop (compile's clips); "fit" = scaled to exactly the frame size (compile's
//     scale=W:H for MOGRAPH and graphics); "letterbox" = aspect kept, black bars (not used by compile).

import AVFoundation
import CoreGraphics
import CoreMedia
import CoreVideo
import Foundation
import ImageIO

let cutEngineVersion = "0.1.0"

// MARK: - Plan model

struct PlanVideoLayer {
    var id: String
    var item: String
    var track: String
    var z: Int
    var file: String
    var srcInF: Double
    var srcInS: Double?
    var srcOutS: Double?
    var durF: Int
    var tlStartF: Int
    var speed: Double
    var holdF: Int
    var srcFps: Double?
    var fit: String
    var crop: CGRect?
    var enabled: Bool
}

struct PlanAudioSeg {
    var id: String
    var item: String
    var kind: String
    var file: String
    var srcInS: Double
    var srcOutS: Double?
    var tlStartS: Double
    var durS: Double
    var speed: Double
    var gainDb: Double
    var env: [(Double, Double)]
    var fadeInS: Double
    var fadeOutS: Double
    var muted: Bool
}

struct PlaybackPlan {
    var rev: Any            // echoed back as given (number or string)
    var fps: Double
    var width: Int
    var height: Int
    var durationF: Int
    var video: [PlanVideoLayer]
    var audio: [PlanAudioSeg]
    var warnings: [Any]     // plan.py's own warnings, passed through untouched
    var envTimeline: Bool

    var revString: String { "\(rev)" }
}

enum PlanError: Error, CustomStringConvertible {
    case bad(String)
    var description: String { if case .bad(let s) = self { return s }; return "plan error" }
}

private func num(_ v: Any?) -> Double? {
    if let d = v as? Double { return d }
    if let i = v as? Int { return Double(i) }
    if let n = v as? NSNumber { return n.doubleValue }
    if let s = v as? String { return Double(s) }
    return nil
}

private func str(_ v: Any?) -> String? {
    if let s = v as? String { return s }
    if let v = v, !(v is NSNull) { return "\(v)" }
    return nil
}

private func parseCrop(_ v: Any?) -> CGRect? {
    if let a = v as? [Any], a.count == 4, let x = num(a[0]), let y = num(a[1]), let w = num(a[2]), let h = num(a[3]),
       w > 0, h > 0 {
        return CGRect(x: x, y: y, width: w, height: h)
    }
    if let d = v as? [String: Any], let w = num(d["w"] ?? d["width"]), let h = num(d["h"] ?? d["height"]), w > 0, h > 0 {
        return CGRect(x: num(d["x"]) ?? 0, y: num(d["y"]) ?? 0, width: w, height: h)
    }
    return nil
}

func parsePlan(_ data: Data) throws -> PlaybackPlan {
    guard let root = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
        throw PlanError.bad("plan is not a JSON object")
    }
    guard let fps = num(root["fps"]), fps > 0 else { throw PlanError.bad("plan has no fps") }
    var w = 1920, h = 1080
    if let s = root["size"] as? [Any], s.count == 2, let a = num(s[0]), let b = num(s[1]) { w = Int(a); h = Int(b) }
    var video: [PlanVideoLayer] = []
    for (i, any) in ((root["video"] as? [Any]) ?? []).enumerated() {
        guard let o = any as? [String: Any] else { continue }
        guard let file = str(o["file"]), let dur = num(o["dur_f"]), let start = num(o["tl_start_f"]) else {
            throw PlanError.bad("video layer \(i) needs file, dur_f, tl_start_f")
        }
        video.append(PlanVideoLayer(
            id: str(o["id"]) ?? "v\(i)", item: str(o["item"]) ?? "", track: str(o["track"]) ?? "V1",
            z: Int(num(o["z"]) ?? 0), file: file, srcInF: num(o["src_in_f"]) ?? 0, srcInS: num(o["src_in_s"]),
            srcOutS: num(o["src_out_s"]), durF: Int(dur.rounded()),
            tlStartF: Int(start.rounded()), speed: max(0.01, num(o["speed"]) ?? 1),
            holdF: max(0, Int((num(o["hold_f"]) ?? 0).rounded())), srcFps: num(o["src_fps"]),
            fit: str(o["fit"]) ?? "fill", crop: parseCrop(o["crop"]),
            enabled: (o["enabled"] as? Bool) ?? true))
    }
    var audio: [PlanAudioSeg] = []
    for (i, any) in ((root["audio"] as? [Any]) ?? []).enumerated() {
        guard let o = any as? [String: Any] else { continue }
        guard let file = str(o["file"]), let dur = num(o["dur_s"]), let start = num(o["tl_start_s"]) else {
            throw PlanError.bad("audio seg \(i) needs file, dur_s, tl_start_s")
        }
        var env: [(Double, Double)] = []
        for p in (o["env"] as? [Any]) ?? [] {
            if let pa = p as? [Any], pa.count >= 2, let t = num(pa[0]), let db = num(pa[1]) { env.append((t, db)) }
        }
        env.sort { $0.0 < $1.0 }
        audio.append(PlanAudioSeg(
            id: str(o["id"]) ?? "a\(i)", item: str(o["item"]) ?? "", kind: str(o["kind"]) ?? "clip", file: file,
            srcInS: num(o["src_in_s"]) ?? 0, srcOutS: num(o["src_out_s"]), tlStartS: start, durS: dur,
            speed: max(0.01, num(o["speed"]) ?? 1), gainDb: num(o["gain_db"]) ?? 0, env: env,
            fadeInS: max(0, num(o["fade_in_s"]) ?? 0), fadeOutS: max(0, num(o["fade_out_s"]) ?? 0),
            muted: (o["muted"] as? Bool) ?? false))
    }
    let durF = Int((num(root["duration_f"]) ?? 0).rounded())
    return PlaybackPlan(rev: root["rev"] ?? NSNull(), fps: fps, width: w, height: h, durationF: durF,
                        video: video, audio: audio, warnings: (root["warnings"] as? [Any]) ?? [],
                        envTimeline: str(root["env_clock"]) != "seg")
}

// MARK: - Assets (cached across rebuilds, keyed by path + size + mtime)

final class LoadedAsset: @unchecked Sendable {
    let asset: AVAsset
    let video: AVAssetTrack?
    let audio: AVAssetTrack?
    let videoRange: CMTimeRange
    let audioRange: CMTimeRange
    let fps: Double
    let naturalSize: CGSize
    let transform: CGAffineTransform
    let isStill: Bool

    init(asset: AVAsset, video: AVAssetTrack?, audio: AVAssetTrack?, videoRange: CMTimeRange, audioRange: CMTimeRange,
         fps: Double, naturalSize: CGSize, transform: CGAffineTransform, isStill: Bool) {
        self.asset = asset; self.video = video; self.audio = audio; self.videoRange = videoRange
        self.audioRange = audioRange; self.fps = fps; self.naturalSize = naturalSize; self.transform = transform
        self.isStill = isStill
    }
}

let stillExtensions: Set<String> = ["png", "jpg", "jpeg", "webp", "tif", "tiff", "heic"]

final class AssetCache: @unchecked Sendable {
    private var map: [String: (sig: String, asset: LoadedAsset)] = [:]
    private let lock = NSLock()
    let stillDir: URL

    init() {
        let caches = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first
            ?? URL(fileURLWithPath: NSTemporaryDirectory())
        stillDir = caches.appendingPathComponent("dev.aicut.Cut/stills", isDirectory: true)
    }

    static func signature(_ path: String) -> String? {
        guard let a = try? FileManager.default.attributesOfItem(atPath: path) else { return nil }
        let size = (a[.size] as? NSNumber)?.int64Value ?? 0
        let mt = (a[.modificationDate] as? Date)?.timeIntervalSince1970 ?? 0
        return "\(size)-\(mt)"
    }

    func cached(_ path: String, _ sig: String) -> LoadedAsset? {
        lock.lock(); defer { lock.unlock() }
        if let e = map[path], e.sig == sig { return e.asset }
        return nil
    }

    func store(_ path: String, _ sig: String, _ a: LoadedAsset) {
        lock.lock(); map[path] = (sig, a); lock.unlock()
    }

    /// nil + message when the file is missing or unreadable.
    func load(_ path: String, fps: Double) async -> (LoadedAsset?, String?) {
        guard let sig = AssetCache.signature(path) else { return (nil, "missing file: \(path)") }
        if let hit = cached(path, sig) { return (hit, nil) }
        var url = URL(fileURLWithPath: path)
        let still = stillExtensions.contains(url.pathExtension.lowercased())
        if still {
            do { url = try await StillMovie.make(from: url, sig: sig, dir: stillDir) } catch {
                return (nil, "still image \(path): \(error)")
            }
        }
        let asset = AVURLAsset(url: url, options: [AVURLAssetPreferPreciseDurationAndTimingKey: true])
        do {
            let vts = try await asset.loadTracks(withMediaType: .video)
            let ats = try await asset.loadTracks(withMediaType: .audio)
            let dur = try await asset.load(.duration)
            var vRange = CMTimeRange(start: .zero, duration: dur), aRange = vRange
            var fpsOut = fps, size = CGSize(width: 0, height: 0), tf = CGAffineTransform.identity
            if let v = vts.first {
                let (r, nf, ns, pt, mfd) = try await v.load(.timeRange, .nominalFrameRate, .naturalSize,
                                                         .preferredTransform, .minFrameDuration)
                vRange = r; size = ns; tf = pt
                if nf > 0 { fpsOut = Double(nf) } else if mfd.isValid && mfd.seconds > 0 { fpsOut = 1 / mfd.seconds }
            }
            if let a = ats.first { aRange = try await a.load(.timeRange) }
            if vts.isEmpty && ats.isEmpty { return (nil, "no audio or video track: \(path)") }
            let la = LoadedAsset(asset: asset, video: vts.first, audio: ats.first, videoRange: vRange, audioRange: aRange,
                                 fps: fpsOut, naturalSize: size, transform: tf, isStill: still)
            store(path, sig, la)
            return (la, nil)
        } catch {
            return (nil, "cannot read \(path): \(error.localizedDescription)")
        }
    }
}

/// A still image becomes a one-frame ProRes 4444 movie (alpha kept), cached by path signature, so it can be placed
/// and held in a composition like any clip.
enum StillMovie {
    static func make(from src: URL, sig: String, dir: URL) async throws -> URL {
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        // Stable across launches (String.hashValue is seeded per process): FNV-1a of path + size/mtime.
        var fnv: UInt64 = 0xcbf29ce484222325
        for byte in (src.path + "|" + sig).utf8 { fnv = (fnv ^ UInt64(byte)) &* 0x100000001b3 }
        let key = String(fnv, radix: 16)
        let out = dir.appendingPathComponent("\(key).mov")
        if FileManager.default.fileExists(atPath: out.path) { return out }
        guard let isrc = CGImageSourceCreateWithURL(src as CFURL, nil),
              let img = CGImageSourceCreateImageAtIndex(isrc, 0, nil) else { throw PlanError.bad("cannot decode image") }
        let w = img.width + img.width % 2, h = img.height + img.height % 2
        let tmp = dir.appendingPathComponent("\(key)-\(getpid()).tmp.mov")
        try? FileManager.default.removeItem(at: tmp)
        let writer = try AVAssetWriter(outputURL: tmp, fileType: .mov)
        let input = AVAssetWriterInput(mediaType: .video, outputSettings: [
            AVVideoCodecKey: AVVideoCodecType.proRes4444, AVVideoWidthKey: w, AVVideoHeightKey: h])
        let adaptor = AVAssetWriterInputPixelBufferAdaptor(assetWriterInput: input, sourcePixelBufferAttributes: [
            kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32ARGB,
            kCVPixelBufferWidthKey as String: w, kCVPixelBufferHeightKey as String: h])
        writer.add(input)
        writer.startWriting()
        writer.startSession(atSourceTime: .zero)
        var pb: CVPixelBuffer?
        CVPixelBufferCreate(nil, w, h, kCVPixelFormatType_32ARGB, nil, &pb)
        guard let buf = pb else { throw PlanError.bad("pixel buffer") }
        CVPixelBufferLockBaseAddress(buf, [])
        if let ctx = CGContext(data: CVPixelBufferGetBaseAddress(buf), width: w, height: h, bitsPerComponent: 8,
                               bytesPerRow: CVPixelBufferGetBytesPerRow(buf),
                               space: img.colorSpace ?? CGColorSpace(name: CGColorSpace.sRGB)!,
                               bitmapInfo: CGImageAlphaInfo.premultipliedFirst.rawValue) {
            ctx.clear(CGRect(x: 0, y: 0, width: w, height: h))
            ctx.draw(img, in: CGRect(x: 0, y: h - img.height, width: img.width, height: img.height))
        }
        CVPixelBufferUnlockBaseAddress(buf, [])
        while !input.isReadyForMoreMediaData { try await Task.sleep(nanoseconds: 2_000_000) }
        adaptor.append(buf, withPresentationTime: .zero)
        input.markAsFinished()
        writer.endSession(atSourceTime: CMTime(value: 1, timescale: 24))
        await writer.finishWriting()
        if writer.status != .completed { throw writer.error ?? PlanError.bad("still writer failed") }
        try? FileManager.default.removeItem(at: out)
        try FileManager.default.moveItem(at: tmp, to: out)
        return out
    }
}

// MARK: - Build

final class EngineBuild: @unchecked Sendable {
    let plan: PlaybackPlan
    let composition: AVMutableComposition
    let videoComposition: AVMutableVideoComposition?
    let audioMix: AVMutableAudioMix
    let warnings: [String]
    let ms: Double
    let frameDuration: CMTime

    init(plan: PlaybackPlan, composition: AVMutableComposition, videoComposition: AVMutableVideoComposition?,
         audioMix: AVMutableAudioMix, warnings: [String], ms: Double, frameDuration: CMTime) {
        self.plan = plan; self.composition = composition; self.videoComposition = videoComposition
        self.audioMix = audioMix; self.warnings = warnings; self.ms = ms; self.frameDuration = frameDuration
    }

    /// A player item with the video composition, audio mix and pitch-keeping speed changes.
    func makePlayerItem() -> AVPlayerItem {
        let item = AVPlayerItem(asset: composition.copy() as! AVAsset)
        item.videoComposition = videoComposition
        item.audioMix = audioMix
        item.audioTimePitchAlgorithm = .spectral
        return item
    }

    func time(ofFrame f: Int) -> CMTime { CMTime(value: Int64(f) * frameDuration.value, timescale: frameDuration.timescale) }
}

private let srcScale: Int32 = 1_000_000  // source-side times (microseconds)

private func ct(_ s: Double) -> CMTime { CMTime(seconds: s, preferredTimescale: srcScale) }

private func linGain(_ db: Double) -> Float { db <= -90 ? 0 : Float(pow(10, db / 20)) }

final class Engine: @unchecked Sendable {
    let cache = AssetCache()

    init() {}

    func build(plan: PlaybackPlan) async -> EngineBuild {
        let t0 = CFAbsoluteTimeGetCurrent()
        var warnings: [String] = []
        let fps = plan.fps
        let frameDur: CMTime = abs(fps - 24000.0 / 1001) < 0.01 ? CMTime(value: 1001, timescale: 24000)
            : abs(fps - 30000.0 / 1001) < 0.01 ? CMTime(value: 1001, timescale: 30000)
            : CMTime(value: 1000, timescale: Int32((fps * 1000).rounded()))
        func tl(_ f: Double) -> CMTime {  // timeline frames (fractional allowed) -> CMTime
            CMTime(value: Int64((f * Double(frameDur.value)).rounded()), timescale: frameDur.timescale)
        }
        let renderSize = CGSize(width: plan.width, height: plan.height)

        // Load every file once, in parallel.
        var paths = Set<String>()
        for l in plan.video where l.enabled { paths.insert(l.file) }
        for a in plan.audio where !a.muted { paths.insert(a.file) }
        var loaded: [String: LoadedAsset] = [:]
        await withTaskGroup(of: (String, LoadedAsset?, String?).self) { g in
            for p in paths { g.addTask { let (a, w) = await self.cache.load(p, fps: fps); return (p, a, w) } }
            for await (p, a, w) in g {
                if let a = a { loaded[p] = a }
                if let w = w { warnings.append(w) }
            }
        }

        let comp = AVMutableComposition()
        // Video: one composition track per z level (more when layers on one level overlap).
        struct Placed { let layer: PlanVideoLayer; let track: AVMutableCompositionTrack; let asset: LoadedAsset }
        var placed: [Placed] = []
        var lanes: [Int: [(AVMutableCompositionTrack, Int)]] = [:]
        var endF = plan.durationF
        let layers = plan.video.filter { $0.enabled && $0.durF > 0 }.sorted { ($0.z, $0.tlStartF) < ($1.z, $1.tlStartF) }
        for l in layers {
            endF = max(endF, l.tlStartF + l.durF)
            guard let a = loaded[l.file] else { continue }  // missing: black, warned at load
            guard let vt = a.video else { warnings.append("no video track: \(l.file) (\(l.id))"); continue }
            var lane = lanes[l.z] ?? []
            var track: AVMutableCompositionTrack
            if let idx = lane.firstIndex(where: { $0.1 <= l.tlStartF }) {
                track = lane[idx].0; lane[idx].1 = l.tlStartF + l.durF
            } else {
                guard let t = comp.addMutableTrack(withMediaType: .video, preferredTrackID: kCMPersistentTrackID_Invalid)
                else { warnings.append("cannot add video track"); continue }
                track = t; lane.append((t, l.tlStartF + l.durF))
            }
            lanes[l.z] = lane
            do {
                try placeVideo(l, a, vt, track, fps: fps, tl: tl, warnings: &warnings)
                placed.append(Placed(layer: l, track: track, asset: a))
            } catch {
                warnings.append("cannot place \(l.id) (\(l.file)): \(error.localizedDescription)")
            }
        }

        // Audio: pack segments of one kind into as few tracks as possible; volumes per track on timeline time.
        let mix = AVMutableAudioMix()
        var params: [AVMutableAudioMixInputParameters] = []
        var aLanes: [String: [(AVMutableCompositionTrack, Double, AVMutableAudioMixInputParameters)]] = [:]
        for s in plan.audio.sorted(by: { ($0.kind, $0.tlStartS) < ($1.kind, $1.tlStartS) }) where !s.muted && s.durS > 0 {
            guard let a = loaded[s.file] else { continue }
            guard let at = a.audio else {
                if s.kind != "clip" { warnings.append("no audio track: \(s.file) (\(s.id))") }
                continue
            }
            let avail = CMTimeGetSeconds(a.audioRange.end) - s.srcInS
            var srcLen = s.durS * s.speed
            if let so = s.srcOutS, so > s.srcInS { srcLen = min(srcLen, so - s.srcInS) }
            if srcLen > avail + 1e-4 { srcLen = max(0, avail) }  // short source: silence after it (compile pads)
            if srcLen <= 0.0005 { continue }
            let endS = s.tlStartS + srcLen / s.speed
            var lane = aLanes[s.kind] ?? []
            var track: AVMutableCompositionTrack, p: AVMutableAudioMixInputParameters
            if let idx = lane.firstIndex(where: { $0.1 <= s.tlStartS + 1e-6 }) {
                track = lane[idx].0; p = lane[idx].2; lane[idx].1 = endS
            } else {
                guard let t = comp.addMutableTrack(withMediaType: .audio, preferredTrackID: kCMPersistentTrackID_Invalid)
                else { continue }
                track = t; p = AVMutableAudioMixInputParameters(track: t); params.append(p)
                lane.append((t, endS, p))
            }
            aLanes[s.kind] = lane
            do {
                let at0 = ct(s.tlStartS)
                try track.insertTimeRange(CMTimeRange(start: ct(s.srcInS), duration: ct(srcLen)), of: at, at: at0)
                if abs(s.speed - 1) > 1e-6 {
                    track.scaleTimeRange(CMTimeRange(start: at0, duration: ct(srcLen)), toDuration: ct(srcLen / s.speed))
                }
                applyVolume(s, p, segLen: srcLen / s.speed, timelineClock: plan.envTimeline)
            } catch {
                warnings.append("cannot place audio \(s.id) (\(s.file)): \(error.localizedDescription)")
            }
        }
        mix.inputParameters = params

        // Trailing black: the composition lasts at least duration_f.
        let total = tl(Double(endF))
        if comp.duration < total {
            if let t = placed.first?.track ?? comp.tracks(withMediaType: .video).first {
                let tEnd = t.timeRange.end
                if tEnd < total { t.insertEmptyTimeRange(CMTimeRange(start: tEnd, end: total)) }
            }
        }

        // Video composition: instructions tile [0, duration]; at every boundary the active layers, top first.
        var vc: AVMutableVideoComposition? = nil
        if !placed.isEmpty {
            let v = AVMutableVideoComposition()
            v.renderSize = renderSize
            v.frameDuration = frameDur
            v.colorPrimaries = AVVideoColorPrimaries_ITU_R_709_2
            v.colorTransferFunction = AVVideoTransferFunction_ITU_R_709_2
            v.colorYCbCrMatrix = AVVideoYCbCrMatrix_ITU_R_709_2
            let compEnd = max(comp.duration, total)
            var cuts = Set<CMTime>([.zero, compEnd])
            for p in placed {
                let s = tl(Double(p.layer.tlStartF)), e = tl(Double(p.layer.tlStartF + p.layer.durF))
                if s < compEnd { cuts.insert(s) }
                if e < compEnd { cuts.insert(e) }
            }
            let sorted = cuts.sorted()
            var instrs: [AVMutableVideoCompositionInstruction] = []
            for i in 0..<(sorted.count - 1) {
                let a = sorted[i], b = sorted[i + 1]
                if b <= a { continue }
                let ins = AVMutableVideoCompositionInstruction()
                ins.timeRange = CMTimeRange(start: a, end: b)
                ins.backgroundColor = CGColor(red: 0, green: 0, blue: 0, alpha: 1)
                let active = placed.filter {
                    tl(Double($0.layer.tlStartF)) <= a && tl(Double($0.layer.tlStartF + $0.layer.durF)) >= b
                }.sorted { $0.layer.z > $1.layer.z }
                ins.layerInstructions = active.map { p in
                    let li = AVMutableVideoCompositionLayerInstruction(assetTrack: p.track)
                    let (tf, crop) = layerTransform(p.layer, p.asset, renderSize)
                    li.setTransform(tf, at: a)
                    if let c = crop { li.setCropRectangle(c, at: a) }
                    return li
                }
                instrs.append(ins)
            }
            v.instructions = instrs
            vc = v
        }

        let ms = (CFAbsoluteTimeGetCurrent() - t0) * 1000
        return EngineBuild(plan: plan, composition: comp, videoComposition: vc, audioMix: mix, warnings: warnings,
                           ms: ms, frameDuration: frameDur)
    }

    private func placeVideo(_ l: PlanVideoLayer, _ a: LoadedAsset, _ vt: AVAssetTrack, _ track: AVMutableCompositionTrack,
                            fps: Double, tl: (Double) -> CMTime, warnings: inout [String]) throws {
        let start = Double(l.tlStartF)
        let vStart = CMTimeGetSeconds(a.videoRange.start), vEnd = CMTimeGetSeconds(a.videoRange.end)
        let srcFps = (l.srcFps ?? 0) > 0 ? l.srcFps! : a.fps
        let frame = 1 / max(srcFps, 1)
        if a.isStill {  // one frame, held for the whole layer
            try track.insertTimeRange(CMTimeRange(start: a.videoRange.start, duration: a.videoRange.duration), of: vt, at: tl(start))
            track.scaleTimeRange(CMTimeRange(start: tl(start), duration: a.videoRange.duration), toDuration: tl(Double(l.durF)) - .zero)
            return
        }
        // compile seeks with -ss src_in (frames before it dropped) then setpts=PTS-STARTPTS: the first kept frame,
        // not src_in itself, is source time zero. Snap src_in up to that frame.
        let srcInRaw = l.srcInS ?? l.srcInF / srcFps
        let srcIn = vStart + ceil(srcInRaw * srcFps - 1e-3) / srcFps
        // Middle of the first timeline frame, 2 us early: at an exact tie ffmpeg's fps filter (round half away from
        // zero) keeps the earlier source frame.
        let sample = srcIn + 0.5 / fps * l.speed - 2e-6
        let contentF: Double
        if let so = l.srcOutS, let si = l.srcInS, so > si {
            contentF = min(Double(l.durF), ((so - si) / l.speed * fps).rounded())
        } else {
            contentF = Double(max(0, l.durF - l.holdF))
        }
        var srcLen = contentF / fps * l.speed
        if sample >= vEnd - frame * 0.25 {
            warnings.append("\(l.id): src_in past the end of \(l.file); holding its last frame")
            srcLen = 0
        } else if sample + srcLen > vEnd {
            srcLen = vEnd - sample
            let short = contentF - (vEnd - srcIn) / l.speed * fps  // vs the true start, not the mid-frame sample
            if short > 0.5 { warnings.append("\(l.id): source \(l.file) is \(Int(short.rounded())) f short; last frame held") }
        }
        let tlStart = tl(start)
        var contentEnd = tlStart
        if srcLen > 0 {
            let r = CMTimeRange(start: ct(sample), duration: ct(srcLen))
            try track.insertTimeRange(r, of: vt, at: tlStart)
            let scaled = ct(srcLen / l.speed)
            if abs(l.speed - 1) > 1e-6 { track.scaleTimeRange(CMTimeRange(start: tlStart, duration: r.duration), toDuration: scaled) }
            contentEnd = tlStart + (abs(l.speed - 1) > 1e-6 ? scaled : r.duration)
        }
        let layerEnd = tl(start + Double(l.durF))
        if contentEnd < layerEnd {
            // Hold: the source frame shown by the last content frame (or the first frame when there is no content).
            let lastF = max(0, ceil(srcLen / l.speed * fps - 1e-6) - 1)
            var tShow = srcLen > 0 ? sample + lastF / fps * l.speed : srcIn
            tShow = min(max(tShow, vStart), vEnd - frame * 0.5)
            var fStart = vStart + floor((tShow - vStart) * srcFps + 1e-6) / srcFps
            if fStart + frame > vEnd { fStart = max(vStart, vEnd - frame) }
            let one = CMTimeRange(start: ct(fStart), duration: ct(min(frame, vEnd - fStart)))
            try track.insertTimeRange(one, of: vt, at: contentEnd)
            track.scaleTimeRange(CMTimeRange(start: contentEnd, duration: one.duration), toDuration: layerEnd - contentEnd)
        }
    }

    private func applyVolume(_ s: PlanAudioSeg, _ p: AVMutableAudioMixInputParameters, segLen: Double, timelineClock: Bool) {
        let off = timelineClock ? 0 : s.tlStartS            // env time -> timeline seconds
        let segStart = s.tlStartS, segEnd = s.tlStartS + segLen
        let fullEnd = s.tlStartS + s.durS                     // fades are placed on the segment's full length
        let pts = s.env.map { ($0.0 + off, $0.1) }
        func dbAt(_ t: Double) -> Double {
            guard let first = pts.first else { return 0 }
            if t <= first.0 { return first.1 }
            for i in 1..<pts.count where t < pts[i].0 {
                let (t0, d0) = pts[i - 1], (t1, d1) = pts[i]
                return d0 + (d1 - d0) * (t - t0) / max(t1 - t0, 1e-9)
            }
            return pts[pts.count - 1].1
        }
        func fadeAt(_ t: Double) -> Double {
            var g = 1.0
            if s.fadeInS > 0 { g *= min(1, max(0, (t - s.tlStartS) / s.fadeInS)) }
            if s.fadeOutS > 0 { g *= min(1, max(0, (fullEnd - t) / s.fadeOutS)) }
            return g
        }
        func gain(_ t: Double) -> Float { linGain(s.gainDb + dbAt(t)) * Float(fadeAt(t)) }
        // Knots where the shape bends; between knots short linear-gain ramps (<= 1.5 dB or 50 ms each), so a
        // linear-in-dB curve stays within a fraction of a dB.
        var knots = [segStart, segEnd]
        for (t, _) in pts where t > segStart && t < segEnd { knots.append(t) }
        for t in [s.tlStartS + s.fadeInS, fullEnd - s.fadeOutS] where t > segStart && t < segEnd { knots.append(t) }
        knots.sort()
        p.setVolume(gain(segStart), at: ct(segStart))
        for i in 0..<(knots.count - 1) {
            let a = knots[i], b = knots[i + 1]
            if b - a < 1e-4 { continue }
            let ga = gain(a), gb = gain(b), gm = gain((a + b) / 2)
            if abs(ga - gb) < 1e-5 && abs(ga - gm) < 1e-5 { continue }  // flat: the last set volume holds
            let dbA = s.gainDb + dbAt(a), dbB = s.gainDb + dbAt(b)
            let n = max(1, Int(ceil(max(abs(dbB - dbA) / 1.5, (b - a) / 0.05))))
            let steps = min(n, 400)
            for k in 0..<steps {
                let x0 = a + (b - a) * Double(k) / Double(steps), x1 = a + (b - a) * Double(k + 1) / Double(steps)
                p.setVolumeRamp(fromStartVolume: gain(x0), toEndVolume: gain(x1),
                                timeRange: CMTimeRange(start: ct(x0), end: ct(x1)))
            }
        }
    }
}

/// Source -> render-space transform (top-left origin) for fill / fit / stretch, plus the crop rect in source pixels.
func layerTransform(_ l: PlanVideoLayer, _ a: LoadedAsset, _ render: CGSize) -> (CGAffineTransform, CGRect?) {
    let src = CGRect(origin: .zero, size: a.naturalSize)
    let crop = l.crop.map { $0.intersection(src) }.flatMap { $0.isEmpty ? nil : $0 }
    let region = crop ?? src
    // Orientation (phone clips): preferredTransform, moved back to the origin.
    var orient = a.transform
    let ob = region.applying(orient)
    orient = orient.concatenating(CGAffineTransform(translationX: -ob.minX, y: -ob.minY))
    let dw = abs(ob.width), dh = abs(ob.height)
    guard dw > 0, dh > 0 else { return (.identity, crop) }
    var sx = render.width / dw, sy = render.height / dh
    switch l.fit {
    case "letterbox": let s = min(sx, sy); sx = s; sy = s
    case "fit", "stretch": break
    default: let s = max(sx, sy); sx = s; sy = s
    }
    let tx = (render.width - dw * sx) / 2, ty = (render.height - dh * sy) / 2
    let tf = orient.concatenating(CGAffineTransform(scaleX: sx, y: sy)).concatenating(CGAffineTransform(translationX: tx, y: ty))
    return (tf, crop)
}

// MARK: - Offline outputs (engine-test, export checks)

enum EngineOutput {
    /// PNG frames at timeline frames, through the same video composition, zero tolerance.
    static func frames(_ b: EngineBuild, _ frames: [Int], outDir: URL, prefix: String = "f") async throws -> [(Int, URL, Double)] {
        try FileManager.default.createDirectory(at: outDir, withIntermediateDirectories: true)
        let gen = AVAssetImageGenerator(asset: b.composition)
        gen.videoComposition = b.videoComposition
        gen.requestedTimeToleranceBefore = .zero
        gen.requestedTimeToleranceAfter = .zero
        gen.appliesPreferredTrackTransform = true
        var out: [(Int, URL, Double)] = []
        for f in frames {
            let t0 = CFAbsoluteTimeGetCurrent()
            let (img, _) = try await gen.image(at: b.time(ofFrame: f))
            let url = outDir.appendingPathComponent(String(format: "%@%06d.png", prefix, f))
            guard let dst = CGImageDestinationCreateWithURL(url as CFURL, "public.png" as CFString, 1, nil) else {
                throw PlanError.bad("cannot write \(url.path)")
            }
            CGImageDestinationAddImage(dst, img, nil)
            if !CGImageDestinationFinalize(dst) { throw PlanError.bad("cannot write \(url.path)") }
            out.append((f, url, (CFAbsoluteTimeGetCurrent() - t0) * 1000))
        }
        return out
    }

    /// The mixed audio (audio mix + spectral pitch for speed changes). .wav = 48 kHz 16-bit stereo PCM through
    /// AVAssetReaderAudioMixOutput (sample exact, no encoder delay); anything else = AVAssetExportSession M4A.
    static func audio(_ b: EngineBuild, to url: URL) async throws {
        try? FileManager.default.removeItem(at: url)
        let tracks = b.composition.tracks(withMediaType: .audio)
        if tracks.isEmpty { throw PlanError.bad("plan has no audio") }
        if url.pathExtension.lowercased() == "wav" {
            let reader = try AVAssetReader(asset: b.composition)
            let out = AVAssetReaderAudioMixOutput(audioTracks: tracks, audioSettings: [
                AVFormatIDKey: kAudioFormatLinearPCM, AVSampleRateKey: 48000, AVNumberOfChannelsKey: 2,
                AVLinearPCMBitDepthKey: 16, AVLinearPCMIsFloatKey: false, AVLinearPCMIsBigEndianKey: false,
                AVLinearPCMIsNonInterleaved: false])
            out.audioMix = b.audioMix
            out.audioTimePitchAlgorithm = .spectral
            reader.add(out)
            guard reader.startReading() else { throw reader.error ?? PlanError.bad("reader failed") }
            var pcm = Data()
            while let sb = out.copyNextSampleBuffer() {
                guard let bb = CMSampleBufferGetDataBuffer(sb) else { continue }
                let n = CMBlockBufferGetDataLength(bb)
                var chunk = Data(count: n)
                chunk.withUnsafeMutableBytes { p in _ = CMBlockBufferCopyDataBytes(bb, atOffset: 0, dataLength: n, destination: p.baseAddress!) }
                pcm.append(chunk)
            }
            if reader.status == .failed { throw reader.error ?? PlanError.bad("reader failed") }
            var h = Data()
            func u32(_ v: UInt32) { var x = v.littleEndian; h.append(Data(bytes: &x, count: 4)) }
            func u16(_ v: UInt16) { var x = v.littleEndian; h.append(Data(bytes: &x, count: 2)) }
            h.append("RIFF".data(using: .ascii)!); u32(UInt32(36 + pcm.count)); h.append("WAVEfmt ".data(using: .ascii)!)
            u32(16); u16(1); u16(2); u32(48000); u32(48000 * 4); u16(4); u16(16)
            h.append("data".data(using: .ascii)!); u32(UInt32(pcm.count))
            try (h + pcm).write(to: url)
            return
        }
        guard let ex = AVAssetExportSession(asset: b.composition, presetName: AVAssetExportPresetAppleM4A) else {
            throw PlanError.bad("no export session")
        }
        ex.audioMix = b.audioMix
        ex.audioTimePitchAlgorithm = .spectral
        try await ex.export(to: url, as: .m4a)
    }
}
