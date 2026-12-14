// engine-test: build a playback plan with Cut.app's Engine.swift and write frames / mixed audio for checks.
//   engine-test --plan p.json [--frames 10,240,...] [--out DIR] [--audio out.wav|out.m4a] [--rebuilds N] [--validate]
// Prints one JSON line per step on stdout (progress lines go to stderr).

import AVFoundation
import Foundation

func say(_ s: String) { FileHandle.standardError.write((s + "\n").data(using: .utf8)!) }
func emit(_ o: [String: Any]) {
    if let d = try? JSONSerialization.data(withJSONObject: o, options: [.sortedKeys]), let s = String(data: d, encoding: .utf8) {
        print(s); fflush(stdout)
    }
}

var planPath: String?, outDir = "engine-test-out", audioPath: String?, frames: [Int] = [], rebuilds = 1, validate = false
var it = CommandLine.arguments.dropFirst().makeIterator()
while let a = it.next() {
    switch a {
    case "--plan": planPath = it.next()
    case "--out": outDir = it.next() ?? outDir
    case "--audio": audioPath = it.next()
    case "--frames":
        for part in (it.next() ?? "").split(separator: ",") {
            let r = part.split(separator: "-").compactMap { Int($0) }
            if r.count == 2 { frames += Array(r[0]...r[1]) } else if let f = r.first { frames.append(f) }
        }
    case "--rebuilds": rebuilds = max(1, Int(it.next() ?? "1") ?? 1)
    case "--validate": validate = true
    case "-h", "--help":
        print("engine-test --plan p.json [--frames 10,240,100-110] [--out DIR] [--audio out.wav|.m4a] [--rebuilds N] [--validate]")
        exit(0)
    default: say("unknown argument \(a)"); exit(2)
    }
}
guard let planPath = planPath else { say("--plan is required"); exit(2) }

do {
    let t0 = CFAbsoluteTimeGetCurrent()
    let data = try Data(contentsOf: URL(fileURLWithPath: planPath))
    let plan = try parsePlan(data)
    let parseMs = (CFAbsoluteTimeGetCurrent() - t0) * 1000
    say("plan: rev \(plan.revString), \(plan.video.count) video layers, \(plan.audio.count) audio segs, \(plan.durationF) f @ \(plan.fps) fps")
    let engine = Engine()
    var build = await engine.build(plan: plan)
    var times = [build.ms]
    for _ in 1..<rebuilds {  // warm rebuilds: assets cached, as in the app on every new rev
        build = await engine.build(plan: try parsePlan(data))
        times.append(build.ms)
    }
    emit(["step": "build", "parse_ms": parseMs, "build_ms": times, "cold_ms": times[0],
          "warm_ms": times.count > 1 ? times.dropFirst().reduce(0, +) / Double(times.count - 1) : NSNull(),
          "warnings": build.warnings, "duration_s": CMTimeGetSeconds(build.composition.duration),
          "video_tracks": build.composition.tracks(withMediaType: .video).count,
          "audio_tracks": build.composition.tracks(withMediaType: .audio).count,
          "instructions": build.videoComposition?.instructions.count ?? 0])
    if validate, let vc = build.videoComposition {
        let ok = vc.isValid(for: build.composition, timeRange: CMTimeRange(start: .zero, duration: build.composition.duration), validationDelegate: nil)
        emit(["step": "validate", "ok": ok])
    }
    if !frames.isEmpty {
        let t1 = CFAbsoluteTimeGetCurrent()
        say("frames: \(frames.count) -> \(outDir)")
        let res = try await EngineOutput.frames(build, frames, outDir: URL(fileURLWithPath: outDir))
        emit(["step": "frames", "count": res.count, "total_ms": (CFAbsoluteTimeGetCurrent() - t1) * 1000,
              "files": res.map { ["f": $0.0, "file": $0.1.path, "ms": $0.2] }])
    }
    if let ap = audioPath {
        let t2 = CFAbsoluteTimeGetCurrent()
        say("audio -> \(ap)")
        try await EngineOutput.audio(build, to: URL(fileURLWithPath: ap))
        emit(["step": "audio", "file": ap, "ms": (CFAbsoluteTimeGetCurrent() - t2) * 1000])
    }
} catch {
    say("engine-test: \(error)")
    exit(1)
}
