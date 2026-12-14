// Menus.swift: the menu bar. Final Cut Pro names and Cmd key equivalents; every item sends `menu {command}` to the
// page (JS owns the behaviour). Single-key shortcuts (A, B, J, K, L, I, O, ...) are not menu key equivalents: the
// page handles them, so they also work in a browser and never steal typing in text fields.

import AppKit

struct MenuSpec {
    let title: String
    let command: String      // "" = separator
    let key: String
    let mods: NSEvent.ModifierFlags
    init(_ title: String, _ command: String, _ key: String = "", _ mods: NSEvent.ModifierFlags = [.command]) {
        self.title = title; self.command = command; self.key = key; self.mods = mods
    }
    static let sep = MenuSpec("", "")
}

let cmd: NSEvent.ModifierFlags = [.command]
let shiftCmd: NSEvent.ModifierFlags = [.command, .shift]
let optCmd: NSEvent.ModifierFlags = [.command, .option]
let ctrlCmd: NSEvent.ModifierFlags = [.command, .control]
let none: NSEvent.ModifierFlags = []

/// Menus after the app menu. Commands handled natively as well are listed in AppDelegate.nativeCommands.
let menuTable: [(String, [MenuSpec])] = [
    ("File", [
        MenuSpec("New Episode from Folder…", "new-episode", "n", cmd),
        MenuSpec("Open Episode…", "open-episode", "o", cmd),
        MenuSpec("Open Recent", "open-recent"),  // submenu, filled by AppDelegate
        .sep,
        MenuSpec("Import Media…", "import-media", "i", cmd),
        MenuSpec("Export…", "export", "e", cmd),
        .sep,
        MenuSpec("Reveal in Finder", "reveal-in-finder", "r", shiftCmd),
        .sep,
        MenuSpec("Close Window", "close-window", "w", cmd),
    ]),
    ("Edit", [
        MenuSpec("Undo", "undo", "z", cmd),
        MenuSpec("Redo", "redo", "z", shiftCmd),
        .sep,
        MenuSpec("Cut", "cut", "x", cmd),
        MenuSpec("Copy", "copy", "c", cmd),
        MenuSpec("Paste", "paste", "v", cmd),
        MenuSpec("Paste as Connected Clip", "paste-connected", "v", optCmd),
        MenuSpec("Delete", "delete"),
        .sep,
        MenuSpec("Select All", "select-all", "a", cmd),
        MenuSpec("Deselect All", "deselect-all", "a", shiftCmd),
        .sep,
        MenuSpec("Connect to Primary Storyline (Q)", "connect"),
        MenuSpec("Insert (W)", "insert"),
        MenuSpec("Append to Storyline (E)", "append"),
        MenuSpec("Overwrite (D)", "overwrite"),
        .sep,
        MenuSpec("Add Title", "add-text", "t", ctrlCmd),
    ]),
    ("Trim", [
        MenuSpec("Blade", "blade", "b", cmd),
        MenuSpec("Blade All", "blade-all", "b", shiftCmd),
        .sep,
        MenuSpec("Trim Start", "trim-start", "[", [.option]),
        MenuSpec("Trim End", "trim-end", "]", [.option]),
        MenuSpec("Trim to Selection", "trim-to-selection", "\\", [.option]),
        .sep,
        MenuSpec("Nudge Left (,)", "nudge-left"),
        MenuSpec("Nudge Right (.)", "nudge-right"),
    ]),
    ("Mark", [
        MenuSpec("Set Range Start (I)", "set-range-start"),
        MenuSpec("Set Range End (O)", "set-range-end"),
        MenuSpec("Clear Selected Ranges", "clear-range", "x", [.option]),
        .sep,
        MenuSpec("Add Marker (M)", "add-marker"),
        MenuSpec("Add Comment", "add-comment", "k", cmd),
        .sep,
        MenuSpec("Approve", "approve", "a", [.control, .shift]),
        MenuSpec("Redo Shot…", "redo-shot"),
        .sep,
        MenuSpec("Previous Edit (Up)", "previous-edit"),
        MenuSpec("Next Edit (Down)", "next-edit"),
        MenuSpec("Go to Beginning (Home)", "go-to-start"),
        MenuSpec("Go to End (End)", "go-to-end"),
    ]),
    ("Clip", [
        MenuSpec("Enable / Disable (V)", "enable-toggle"),
        MenuSpec("Solo", "solo", "s", [.option]),
        MenuSpec("Detach Audio", "detach-audio", "s", [.control, .shift]),
        .sep,
        MenuSpec("Next Take", "next-take", "]", [.control]),
        MenuSpec("Previous Take", "previous-take", "[", [.control]),
        MenuSpec("Open Take in Viewer", "open-take", "o", [.control]),
        .sep,
        MenuSpec("Lift from Storyline (Shift+Delete)", "lift"),
    ]),
    ("Modify", [
        MenuSpec("Normal Speed (100%)", "speed-normal", "n", [.shift]),
        MenuSpec("Hold Frame", "hold", "h", [.shift]),
        MenuSpec("Retime…", "retime", "r", cmd),
        .sep,
        MenuSpec("Volume Up", "volume-up", "=", [.control]),
        MenuSpec("Volume Down", "volume-down", "-", [.control]),
        MenuSpec("Add Fade", "fade"),
        .sep,
        MenuSpec("Edit Caption…", "caption-edit"),
    ]),
    ("View", [
        MenuSpec("Play / Pause (Space)", "play-pause"),
        MenuSpec("Play Around (Shift+?)", "play-around"),
        MenuSpec("Loop Playback", "loop-toggle", "l", cmd),
        .sep,
        MenuSpec("Zoom In", "zoom-in", "=", cmd),
        MenuSpec("Zoom Out", "zoom-out", "-", cmd),
        MenuSpec("Zoom to Fit (Shift+Z)", "zoom-fit"),
        .sep,
        MenuSpec("Skimming (S)", "skimming-toggle"),
        MenuSpec("Audio Skimming (Shift+S)", "audio-skimming-toggle"),
        MenuSpec("Snapping (N)", "snapping-toggle"),
        .sep,
        MenuSpec("Play What Changed", "play-changed", "p", [.control, .shift]),
        MenuSpec("Fullscreen Viewer", "fullscreen-viewer", "f", shiftCmd),
    ]),
    ("Window", [
        MenuSpec("Minimize", "minimize", "m", cmd),
        MenuSpec("Zoom", "zoom-window"),
        .sep,
        MenuSpec("Go to Browser", "go-to-browser", "1", cmd),
        MenuSpec("Go to Timeline", "go-to-timeline", "2", cmd),
        MenuSpec("Go to Viewer", "go-to-viewer", "3", cmd),
        MenuSpec("Show Inspector", "toggle-inspector", "4", cmd),
        MenuSpec("Show History", "toggle-history", "5", cmd),
        MenuSpec("Ask an Agent", "ask-agent", "j", shiftCmd),
        MenuSpec("Background Tasks", "show-jobs", "9", cmd),
        .sep,
        MenuSpec("Reload Page", "reload", "r", optCmd),
        MenuSpec("Web Inspector", "web-inspector", "i", optCmd),
    ]),
    ("Help", [
        MenuSpec("Cut Help", "help"),
        MenuSpec("Keyboard Shortcuts", "shortcuts", "k", optCmd),
    ]),
]
