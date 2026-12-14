# Cut.app (native part)

Mac shell + live viewer for the ai-cut editor (macOS 14+). Spec: `../docs/DESIGN.md` "Cut.app contract". The app is a
native window around the web editor (`ui/nle/`, served by `ai-cut serve` at `/cut-ui/nle/`) with an AVFoundation
player behind it; this folder is only the native side. It needs the daemon running: start `ai-cut serve --root <folder
holding your episodes>` first (the app shows a Retry sheet until it answers). Port: `CUT_DAEMON_PORT` or
`AI_CUT_PORT`, default 7878.

## Build and install

```bash
app/build.sh      # app/build/Cut.app (ad-hoc signed) + app/build/engine-test; swiftc only (Command Line Tools), no Xcode
```

Copy `app/build/Cut.app` to `/Applications` if you like. The build is ad-hoc signed, so the first launch of a copy
downloaded from elsewhere needs right-click > Open.

Launch: `open app/build/Cut.app` or `open app/build/Cut.app --args --root <episode>`; with no `--root` it reopens the last episode.
Dropping an episode folder on the Dock icon opens it.

## Files

| File | What |
|---|---|
| `Sources/Engine.swift` | playback plan JSON -> AVMutableComposition + video composition + audio mix; offline frames/audio (shared with engine-test) |
| `Sources/PlayerController.swift` | AVPlayer, the viewer view behind the web view, rebuild on new plan keeping time, transport |
| `Sources/AppDelegate.swift` | window, transparent WKWebView, bridge, panels, Open Recent, Finder drops, daemon-down sheet, navigation lock |
| `Sources/Menus.swift` | menu table (Final Cut names, Cmd equivalents); every item sends `menu {command}` |
| `Sources/Selftest.swift` | `Cut --selftest <plan>`: bridge end to end, window never shown |
| `engine-test/main.swift` | CLI on Engine.swift: frames (AVAssetImageGenerator, zero tolerance) and mixed audio |
| `engine-test/verify.py` | frames vs a compiled master (PSNR at f and f+-1) and audio offset by cross-correlation |

## Bridge notes (beyond the contract)

- `ready` also carries `engine` (engine version) and `root`. `window.cutApp = {version}` is set before page scripts run,
  so the page can tell it is in the app before `ready`.
- `plan {url}`: relative URLs resolve against the daemon (`http://127.0.0.1:<port>`); only that host or a `file://` URL is fetched.
  `plan-loaded` also has `total_ms` (fetch + parse + build) and `duration_f`; `warnings` = the plan's own warnings
  followed by `{kind:'engine', message}` entries from the engine (missing files, short sources).
- `drop {paths, x, y, source:'finder'}` for Finder drags (x, y in CSS px), `drop {paths, source:'panel'}` for the
  Import Media panel (`open-panel {kind:'media'}`).
- `open-panel {kind:'episode'}`, Cmd+O and Open Recent are done natively: the page reloads at the new root and gets
  `opened {root}`. The page still gets `menu {command}` for every item (Open Recent adds `root`).
- Cut/Copy/Paste/Select All/Delete menu items also send the standard action to the web view, so text fields work;
  the page should ignore those `menu` commands while an editable element has focus. The page should not handle
  Cmd+key itself in app mode (`app=1`): the menu does and sends `menu`.
- Menu fallbacks while no page listens (no `window.cutNative.on`): Reveal in Finder reveals the episode folder;
  Import Media / New Episode open the panel.
- Viewer rect: CSS px times page zoom, in points, so Retina is handled by the layer's contentsScale. The native view
  follows the last rect on window resize; the page should resend `viewer` when its layout changes.
- During a rebuild no `time` events are sent until the old time is restored (no flash to frame 0).

## Menu keys that act on a shot

These act on the selected shot or narration line, else the shot under the playhead (`feedbackTarget` in
`ui/nle/opbuild.js`), so they work from the keyboard (or a macro pad) without clicking first: Approve Ctrl+Shift+A,
Add Comment Cmd+K (opens a comment box at the playhead), Previous / Next Take Ctrl+[ / Ctrl+] (wraps, refuses a locked
shot), Play What Changed Ctrl+Shift+P (jumps to and plays the next clip an agent changed that the editor has not watched), Ask
an Agent Shift+Cmd+J (focuses the Ask box), Add Marker M. Hold Frame and Detach Audio are still menu items with no ai-cut
op behind them.

## Engine reading of the plan (keep py/plan.py in step)

- Source plays from `src_in_s` to `src_out_s` at `speed`, then the last shown frame is held to `dur_f`
  (without those fields: `src_in_f` at `src_fps` for `dur_f - hold_f` frames).
- Frames are picked as compile's ffmpeg does: `-ss` drops frames before src_in and the first kept frame becomes time
  zero (src_in snapped up to a frame), and the fps filter (round=near) samples the middle of each timeline frame.
- `fit` = scaled to exactly the frame (compile's `scale=W:H`), `fill` = cover + centre crop, `letterbox` = aspect kept.
- Overlays use the source's own alpha (checked with a ProRes 4444 overlay).
- Audio: `env` dB at absolute timeline seconds (plan `env_clock: 'seg'` switches to segment seconds), linear in dB
  (drawn as short linear-gain ramps); `fade_in_s`/`fade_out_s` linear amplitude; optional `src_out_s` on a seg ends
  its sound there. Speed changes keep pitch (spectral).
- Stills become a cached one-frame ProRes 4444 movie in `~/Library/Caches/dev.aicut.Cut/stills/`.

## Checks

On any episode, for example the quick-start sample (`examples/quickstart.sh <dir>`):

```bash
python3 py/plan.py --root <dir> --out /tmp/sample.plan.json
app/build/engine-test --plan /tmp/sample.plan.json --rebuilds 5 --validate
python3 app/engine-test/verify.py --plan /tmp/sample.plan.json --master <dir>/edit/cut/master.mp4 --cuts 20 --random 20 --audio
ai-cut serve --root <parent of dir> &            # the selftest loads the page from the daemon
app/build/Cut.app/Contents/MacOS/Cut --selftest /tmp/sample.plan.json --seek 120
```

`--seek` must be inside the cut (default 2000 frames). `verify.py`'s picture threshold suits natural footage: on busy
synthetic test patterns it can report FAIL at 28 dB while the frame alignment (best match at f, not f-1 or f+1) is right.
