// main.swift: Cut.app entry. `--selftest <plan>` runs headless (accessory app, window never shown).
import AppKit

let app = NSApplication.shared
let selftestConfig = SelftestConfig.fromArgs()
app.setActivationPolicy(selftestConfig == nil ? .regular : .accessory)
let delegate = AppDelegate(selftest: selftestConfig)
app.delegate = delegate
app.run()
