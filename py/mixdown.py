"""Join segments, build clip-sound and VO tracks, mix music with ducking, 2-pass loudnorm, mux the master.

Each stage writes <file>.key next to its output and is skipped while the key (command + input identities) holds
(the compiler's fixed names). keyed=True (the preview) names the output by its key instead (clip_sound-<key>.wav):
two processes can never disagree about a file's content, and nothing is ever replaced in place.
House mix settings below are the legacy mix_music.py values, the same for every episode.
Every ffmpeg run has a timeout scaled to the track length (cutlib.limit_for).
"""
import json
import os
from pathlib import Path

from cutlib import atempo_chain, canon, die, digest, episode_path, file_sig, gain_filter, limit_for, live_items, run, say, secs, tmp_name, track, ts, vo_cut, vo_file

DUCK = "threshold=0.02:ratio=8:attack=60:release=500:makeup=1"
LRA = 11
AAC_RATE = "256k"
AAC_HEADROOM_DB = 0.5  # AAC adds ~0.2-0.3 dB of true-peak overshoot after loudnorm
BT709_BSF = "h264_metadata=colour_primaries=1:transfer_characteristics=1:matrix_coefficients=1"
FF = ["ffmpeg", "-nostdin", "-y", "-loglevel", "error"]


def cached(out, key, build, label):
    """Run build(tmp) unless out and its .key match. The output is written to a temp file and moved into place,
    and the .key is written only after that, so an interrupted build never leaves a valid-looking stage."""
    kp = out.with_name(out.name + ".key")
    if out.exists() and kp.exists() and kp.read_text() == key:
        say(f"{label}: cached")
        return False
    kp.unlink(missing_ok=True)
    tmp = tmp_name(out)  # per process and call: runs may overlap
    try:
        build(tmp)
        if not tmp.exists():
            raise RuntimeError(f"{label}: build wrote no output")
        os.replace(tmp, out)
    finally:
        tmp.unlink(missing_ok=True)
    ktmp = tmp_name(kp)
    ktmp.write_text(key)
    os.replace(ktmp, kp)
    say(f"{label}: built")
    return True


def keyed(out, build, label):
    """Content-addressed stage: out's name holds its key, so an existing file is valid and is never replaced.
    build(tmp) writes a per-process temp file that is renamed into place."""
    out = Path(out)
    if out.exists():
        say(f"{label}: cached")
        return False
    tmp = tmp_name(out)
    try:
        build(tmp)
        if not tmp.exists():
            raise RuntimeError(f"{label}: build wrote no output")
        os.replace(tmp, out)
    finally:
        tmp.unlink(missing_ok=True)
    say(f"{label}: built")
    return True


def stage(out, key, build, label, keyed_=False):
    return keyed(out, build, label) if keyed_ else cached(out, key, build, label)


def pieces_seconds(pieces):
    return sum(n for _, n in pieces) / 48000


def concat_list(paths):
    """ffconcat lines; a quote in a path is escaped the concat demuxer's way."""
    return "".join("file '" + str(p).replace("'", "'\\''") + "'\n" for p in paths)


def join_picture(segs, out_dir, total=0.0):
    """Stream-copy concat of the video-only segments."""
    lst = out_dir / "segs.txt"
    lt = tmp_name(lst)
    lt.write_text(concat_list(segs), encoding="utf-8")
    os.replace(lt, lst)
    pic = out_dir / "picture.mov"
    cached(pic, digest([str(p) for p in segs]), lambda o: run(
        [*FF, "-f", "concat", "-safe", "0", "-i", lst, "-map", "0:v", "-c", "copy", o],
        timeout=limit_for(total, 120, 0.5), label="picture join"), "picture")
    return pic


def clip_sound(pieces, out_dir, keyed_=False):
    """One PCM track: the per-item sound pieces, each held to exactly its item's sample count, joined."""
    key = clip_sound_key(pieces)
    out = out_dir / (f"clip_sound-{key}.wav" if keyed_ else "clip_sound.wav")

    def build(o):
        ins, fc = [], ""
        for j, (p, n) in enumerate(pieces):
            ins += ["-i", p]
            fc += (f"[{j}:a]aresample=48000,aformat=channel_layouts=stereo,apad,"
                   f"atrim=end_sample={n},asetpts=PTS-STARTPTS[s{j}];")
        fc += "".join(f"[s{j}]" for j in range(len(pieces))) + f"concat=n={len(pieces)}:v=0:a=1[a]"
        run([*FF, *ins, "-filter_complex", fc, "-map", "[a]", "-c:a", "pcm_s16le", o],
            timeout=limit_for(pieces_seconds(pieces), 120, 1.0), label="clip sound")
    stage(out, key, build, "clip sound", keyed_)
    return out


def clip_sound_key(pieces):
    return digest([[str(p), n] for p, n in pieces])


def vo_command(tl, root, out, total, t0=None, swap=None):
    """The VO track command and its input identities. Each line's file: active candidate, else its wav.
    Window (preview snippets): t0 = window start in seconds (0 included), total = window length; lines outside
    it are left out (and not decoded). swap = {line id: (file, seconds)} plays another take of a line at its own
    length."""
    fps, ins, fc, sigs = tl["fps"], [], "", []
    window = t0 is not None
    t0 = t0 or 0.0
    for it in live_items(tl, "A_VO", sound=True):  # disabled lines and a muted / not-soloed track are silent
        lg = it.get("legacy") or {}
        at, d = secs(it["start_f"], fps, lg.get("start")), secs(it["dur_f"], fps, lg.get("dur"))
        swapped = bool(swap) and it["line"] in swap
        if swapped:
            d = swap[it["line"]][1]
        at -= t0
        if window and (at + d <= 0 or at >= total):
            continue
        wav = swap[it["line"]][0] if swapped else vo_file(tl, root, it["line"])
        src0, ein, eout = (0.0, 0.0, 0.0) if swapped else vo_cut(it, fps)  # a trimmed line plays [in_f, in_f + dur_f)
        cut = f"atrim={src0:.6f}:{src0 + d:.6f}" if at >= 0 else f"atrim={src0 - at:.6f}:{src0 + d:.6f}"
        gain = f",volume={it['gain']:g}" if it.get("gain", 1.0) != 1.0 else ""
        gp = gain_filter(it.get("gain_pts"), fps, max(-at, 0.0), f"A_VO item {it['id']}")
        gain += f",{gp}" if gp else ""  # volume shape, time from the item's own start
        fi, fo = it.get("fade_in_f", 0) / fps, it.get("fade_out_f", 0) / fps  # U3 fades (absent = none)
        fi, fo = max(fi, ein), max(fo, eout)  # a cut edge always gets a short fade so it does not click
        left = d + min(at, 0.0)  # seconds of the line that play (a window may start inside it)
        if fi > 0 and at >= 0:
            gain += f",afade=t=in:d={min(fi, left):g}"
        if fo > 0:
            fo = min(fo, left)
            gain += f",afade=t=out:st={left - fo:.6f}:d={fo:g}"
        k = len(sigs)
        ins += ["-i", wav]
        sigs.append(file_sig(wav))
        fc += f"[{k}:a]{cut},asetpts=PTS-STARTPTS,aresample=48000{gain},adelay={int(max(at, 0) * 1000)}:all=1,asetpts=N/48000/TB[a{k}];"  # asetpts: ffmpeg 9 amix shifts inputs early by the first one's delay without it (seen in a trial: the whole VO 19 s early)
    n = len(sigs)
    if n:
        fc += (("".join(f"[a{j}]" for j in range(n))) + f"amix=inputs={n}:normalize=0,"
               f"aformat=channel_layouts=stereo,apad=whole_dur={total:.6f},atrim=0:{total:.6f}[a]")
        cmd = [*FF, *ins, "-filter_complex", fc, "-map", "[a]", "-ar", "48000", out]
    else:
        cmd = [*FF, "-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo", "-af", f"atrim=0:{total:.6f}", out]
    return cmd, sigs


def vo_key(tl, root, out, total):
    cmd, sigs = vo_command(tl, root, out, total)
    return digest([[str(c) for c in cmd], sigs])


def vo_track(tl, root, out_dir, total, keyed_=False):
    if keyed_:
        key = vo_key(tl, root, "OUT", total)
        out = out_dir / f"vo_track-{key}.wav"
    else:
        out = out_dir / "vo_track.wav"
        key = vo_key(tl, root, out, total)
    cmd, sigs = vo_command(tl, root, out, total)

    def build(o):
        run([*cmd[:-1], o], timeout=limit_for(total, 120, 1.0), label="VO track")
    stage(out, key, build, f"VO track ({len(sigs)} lines)", keyed_)
    return out


def music_chain(tl, root, first):
    """Filter text for every A_MUS item: trim, fades, place, gain; mixed into [mus]."""
    fps, ins, fc, sigs = tl["fps"], [], "", []
    items = live_items(tl, "A_MUS", sound=True)
    for j, m in enumerate(items):
        lg, k = m.get("legacy") or {}, first + j
        at, ln = secs(m["start_f"], fps, lg.get("start")), secs(m["dur_f"], fps, lg.get("dur"))
        fi, fo = secs(m.get("fade_in_f", 0), fps, lg.get("fade_in")), secs(m.get("fade_out_f", 0), fps, lg.get("fade_out"))
        i0 = m.get("in_f", 0) / fps
        mf = episode_path(root, m.get("file"), f"A_MUS item {m['id']} file")
        if not mf.exists():
            die(f"A_MUS item {m['id']}: music file not found: {mf}")
        ins += ["-i", mf]
        sigs.append(file_sig(mf))
        gp = gain_filter(m.get("gain_pts"), fps, 0.0, f"A_MUS item {m['id']}")
        gp = f"{gp}," if gp else ""  # volume shape, time from the item's own start (before adelay)
        fc += (f"[{k}:a]atrim={i0:.6f}:{i0 + ln:.6f},asetpts=PTS-STARTPTS,afade=t=in:d={fi:g},"
               f"afade=t=out:st={ln - fo:.6f}:d={fo:g},{gp}adelay={int(at * 1000)}:all=1,"
               f"volume={m.get('gain_db', 0):g}dB,asetpts=N/SR/TB[m{j}];")
    if items:
        fc += ("".join(f"[m{j}]" for j in range(len(items))) + f"amix=inputs={len(items)}:normalize=0,"
               f"aresample=48000,aformat=channel_layouts=stereo[mus];")
    return ins, fc, sigs, bool(items)


def mix_graph(tl, total, has_music, cs_in="[0:a]", vo_in="[1:a]"):
    """Dialogue = clip sound + VO; music ducks under the tracks the A_MUS track names (sidechain).
    cs_in / vo_in: the clip-sound and VO pads (another graph's labels for a preview window)."""
    under = (track(tl, "A_MUS").get("duck") or {}).get("under", [])
    keys = [lab for tid, lab in (("V1", "csk"), ("A_VO", "vok")) if tid in under]
    fc = (f"{cs_in}aresample=48000,aformat=channel_layouts=stereo,asplit=2[cs][csk];"
          f"{vo_in}aresample=48000,aformat=channel_layouts=stereo,asplit=2[vo][vok];"
          "[cs][vo]amix=inputs=2:normalize=0[dlg];")
    unused = [lab for lab in ("csk", "vok") if lab not in keys or not has_music]
    fc += "".join(f"[{lab}]anullsink;" for lab in unused)
    if not has_music:
        return fc + f"[dlg]atrim=0:{total:.6f}[mix]"
    if not keys:
        return fc + f"[dlg][mus]amix=inputs=2:normalize=0,atrim=0:{total:.6f}[mix]"
    if len(keys) == 2:
        fc += "[csk][vok]amix=inputs=2:normalize=0[sc];"
    sc = "[sc]" if len(keys) == 2 else f"[{keys[0]}]"
    return fc + (f"[mus]{sc}sidechaincompress={DUCK}[duck];"
                 f"[dlg][duck]amix=inputs=2:normalize=0,atrim=0:{total:.6f}[mix]")


def premix_plan(tl, root, out_dir, cs, vo, total, cs_key=None, vo_key_=None, out=None):
    """(command, key, has_music) of the premix. The input keys default to the built stages' .key files; pass
    them (clip_sound_key, vo_key) to know the key without building anything. out: the output path written into
    the command (the keyed preview passes "OUT", so the key does not depend on the name)."""
    m_ins, m_fc, sigs, has_music = music_chain(tl, root, 2)
    fc = m_fc + mix_graph(tl, total, has_music)
    out = out_dir / "premix.wav" if out is None else out
    cmd = [*FF, "-i", cs, "-i", vo, *m_ins, "-filter_complex", fc, "-map", "[mix]", "-c:a", "pcm_s24le", out]
    cs_key = cs_key if cs_key is not None else cs.with_name(cs.name + ".key").read_text()
    vo_key_ = vo_key_ if vo_key_ is not None else vo.with_name(vo.name + ".key").read_text()
    return cmd, digest([[str(c) for c in cmd], [cs_key, vo_key_, sigs]]), has_music


def premix(tl, root, out_dir, cs, vo, total, keyed_=False, cs_key=None, vo_key_=None):
    if keyed_:
        cmd, key, has_music = premix_plan(tl, root, out_dir, cs, vo, total, cs_key, vo_key_, out="OUT")
        out = out_dir / f"premix-{key}.wav"
    else:
        cmd, key, has_music = premix_plan(tl, root, out_dir, cs, vo, total)
        out = out_dir / "premix.wav"
    stage(out, key, lambda o: run([*cmd[:-1], o], timeout=limit_for(total, 120, 1.0), label="premix"),
          "music + duck premix" if has_music else "premix (no music: VO + clip sound)", keyed_)
    return out


def loudnorm_measure(pre, am, total=600.0):
    """Pass 1: the loudnorm measurement of `pre` (dict of ffmpeg's JSON)."""
    target = f"loudnorm=I={am['lufs']:g}:TP={am['tp_db'] - AAC_HEADROOM_DB:g}:LRA={LRA}"
    r = run(["ffmpeg", "-nostdin", "-i", pre, "-af", target + ":print_format=json", "-f", "null", "-"],
            timeout=limit_for(total, 120, 1.0), label="loudnorm measure")
    js = r.stderr[r.stderr.rindex("{"):]
    return json.loads(js[:js.index("}") + 1])


def loudnorm_pass2(m, am, extra_db=0.0):
    """The pass-2 linear loudnorm filter from a pass-1 measurement; extra_db lowers the true-peak target further."""
    target = f"loudnorm=I={am['lufs']:g}:TP={round(am['tp_db'] - AAC_HEADROOM_DB - extra_db, 2):g}:LRA={LRA}"
    return (f"{target}:measured_I={m['input_i']}:measured_TP={m['input_tp']}:measured_LRA={m['input_lra']}:"
            f"measured_thresh={m['input_thresh']}:offset={m['target_offset']}:linear=true")


def loudnorm_filter(pre, am, total=600.0):
    """Pass 1: measure; returns the pass-2 linear loudnorm filter."""
    return loudnorm_pass2(loudnorm_measure(pre, am, total), am)


TP_RETRIES = 2  # re-muxes with a lower true-peak target when the AAC master still peaks over the limit


def mux_master(pic, pre, am, total, o, measure=None):
    """Mux picture + loudness-normalised sound into o. AAC can overshoot the true peak by more than AAC_HEADROOM_DB
    on dense, limited mixes (one trial: loudnorm gave -1.9 dBTP, the AAC master -1.0): the master is
    measured and, while over am['tp_db'], muxed again with the pass-2 true-peak target lowered by the excess + 0.2 dB
    (at most TP_RETRIES times). A master already under the limit is muxed once, exactly as before.
    Returns the list of extra dB tried (first is 0.0)."""
    measure = measure or (lambda f: ebur128(f, total))
    m = loudnorm_measure(pre, am, total)
    say("loudnorm pass 1 measured; muxing master")
    extra, tried = 0.0, []
    for k in range(TP_RETRIES + 1):
        tried.append(round(extra, 2))
        ln = loudnorm_pass2(m, am, extra)
        run([*FF, "-i", pic, "-i", pre, "-map", "0:v", "-map", "1:a", "-c:v", "copy", "-bsf:v", BT709_BSF,
             "-af", f"{ln},aresample={am['sample_rate']}", "-c:a", "aac", "-b:a", AAC_RATE,
             "-movflags", "+faststart", o], timeout=limit_for(total, 180, 2.0), label="master mux")
        peak = measure(o)[1]
        if peak <= am["tp_db"] or k == TP_RETRIES:
            break
        extra += peak - am["tp_db"] + 0.2
        say(f"master true peak {peak:.1f} dBTP is over {am['tp_db']:g}: muxing again with the peak target "
            f"{extra:.1f} dB lower")
    return tried


def ebur128(path, total=600.0):
    r = run(["ffmpeg", "-nostdin", "-i", path, "-map", "0:a", "-af", "ebur128=peak=true", "-f", "null", "-"],
            timeout=limit_for(total, 120, 1.0), label="loudness measure")
    tail = r.stderr[r.stderr.rindex("Summary"):]
    words = tail.split()
    lufs = float(words[words.index("I:") + 1])
    peak = float(words[words.index("Peak:") + 1])
    return lufs, peak


def overlay_sound_command(items, cs, fps, total, out):
    """The clip-sound track with connected (V2+) clips' own sound mixed in: input 0 is the V1 clip sound, each clip
    is cut from its source, gained, tempo'd, faded, placed by sample and mixed (ends with the clip sound)."""
    ins, fc = ((["-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo"] if cs is None else ["-i", cs]), "")
    for k, o in enumerate(items, start=1):
        d = o["dur_f"] / fps
        ins += ["-ss", ts(o["in_s"]), "-t", f"{d * o['speed']:.6f}", "-i", o["file"]]
        gain = f",volume={o['gain']:g}" if o["gain"] != 1 else ""
        tempo = "," + atempo_chain(o["speed"]) if o["speed"] != 1 else ""
        gp = gain_filter(o["gain_pts"], fps, 0.0, f"overlay item {o['id']} audio")
        gp = f"asetpts=N/48000/TB,{gp}," if gp else ""
        fade = ""
        if o["fade_in_f"]:
            fade += f"afade=t=in:d={o['fade_in_f'] / fps:g},"
        if o["fade_out_f"]:
            fo = min(o["fade_out_f"], o["dur_f"]) / fps
            fade += f"afade=t=out:st={d - fo:.6f}:d={fo:g},"
        fc += (f"[{k}:a]asetpts=PTS-STARTPTS{gain}{tempo},aresample=48000,aformat=channel_layouts=stereo,{gp}{fade}"
               f"atrim=0:{d:.6f},adelay={round(o['start_f'] * 48000 / fps)}S:all=1,asetpts=N/48000/TB[o{k}];")
    n = len(items)
    fc += ("[0:a]aresample=48000,aformat=channel_layouts=stereo[b];[b]" + "".join(f"[o{k}]" for k in range(1, n + 1))
           + f"amix=inputs={n + 1}:normalize=0:duration=first,atrim=0:{total:.6f}[a]")
    return [*FF, *ins, "-filter_complex", fc, "-map", "[a]", "-c:a", "pcm_s16le", "-ar", "48000", out]


def overlay_sound_keyed(items, cs, cs_key, out_dir, fps, total, only=False, build=True):
    """Content-addressed variant for the preview and dub stages: (path, key) of the clip sound with the connected
    clips mixed in, named by its key (cs_key = the V1 clip-sound key). No items: (cs, cs_key), nothing changes.
    only=True: the connected clips alone over silence (the preview's window audition replaces V1 pieces)."""
    if not items:
        return cs, cs_key
    key = digest(["ovkeyed", only, [str(c) for c in overlay_sound_command(items, None if only else "CS", fps, total, "OUT")],
                  cs_key, [file_sig(o["file"]) for o in items]])
    out = Path(out_dir) / f"clip_sound_ov{'only' if only else ''}-{key}.wav"
    if build:
        keyed(out, lambda o: run(overlay_sound_command(items, None if only else cs, fps, total, o),
                                 timeout=limit_for(total, 120, 1.0), label="connected clip sound"),
              f"connected clip sound ({len(items)})")
    return out, key


def with_overlay_sound(items, cs, out_dir, fps, total):
    """cs itself when no connected clip has sound (byte-identical commands and keys), else the stage that mixes them in."""
    if not items:
        return cs
    out = out_dir / "clip_sound_ov.wav"
    key = digest([[str(c) for c in overlay_sound_command(items, cs, fps, total, "OUT")],
                  cs.with_name(cs.name + ".key").read_text(), [file_sig(o["file"]) for o in items]])
    cached(out, key, lambda o: run(overlay_sound_command(items, cs, fps, total, o), timeout=limit_for(total, 120, 1.0),
                                   label="connected clip sound"), f"connected clip sound ({len(items)})")
    return out


def master(tl, root, out_dir, segs, pieces, total, ov_sound=()):
    """All mix stages and the final mux; returns measured loudness for the report."""
    pic = join_picture(segs, out_dir, total)
    cs = with_overlay_sound(list(ov_sound), clip_sound(pieces, out_dir), out_dir, tl["fps"], total)
    vo = vo_track(tl, root, out_dir, total)
    pre = premix(tl, root, out_dir, cs, vo, total)
    am = tl["audio_master"]
    out = out_dir / "master.mp4"

    def build(o):
        mux_master(pic, pre, am, total, o)
    key = digest([pic.with_name(pic.name + ".key").read_text(), pre.with_name(pre.name + ".key").read_text(),
                  canon(am), LRA, AAC_RATE, AAC_HEADROOM_DB, BT709_BSF])
    cached(out, key, build, "master")
    lufs, peak = ebur128(out, total)
    say(f"master loudness {lufs:.1f} LUFS, true peak {peak:.1f} dBTP")
    return {"lufs": lufs, "true_peak": peak, "total_seconds": round(total, 3)}
