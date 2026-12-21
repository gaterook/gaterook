import AppKit

@main
struct PermissionChecks {
    static func main() {
        // Exercise the production pipe framing with the actual desktop transport.
        // This fixture never calls an input API against a running application.
        if CommandLine.arguments.count > 1 {
            let fields = try! readRequestBody(.standardInput, interactive: true)
            let body = try! RequestBody(fields, action: .typeText)
            precondition(body.windowToken == String(repeating: "a", count: 64))
            precondition(body.input == .text("Résumé 💡"))
            precondition(!CommandLine.arguments.joined().contains("Résumé"))
            do { try confirmInputLease(.standardInput, .standardOutput) }
            catch { exit(Failure.cancelled.rawValue) }
            return
        }
        let neither = MacGrants(control: false, screen: false)
        let screen = MacGrants(control: false, screen: true)
        let both = MacGrants(control: true, screen: true)
        precondition(!neither.complete && !neither.allows(.screen) && !neither.allows(.control))
        precondition(screen.allows(.screen) && !screen.complete && !screen.allows(.control))
        precondition(both.complete && both.allows(.screen) && both.allows(.control))
        // A modal helper can retain an old privacy decision. Consume the latest independent
        // preflight without blocking the window or keeping a grant after revocation.
        let pipe = Pipe()
        var live = neither
        func update(_ values: [UInt8]) {
            pipe.fileHandleForWriting.write(Data(values))
            precondition(live.refresh(from: pipe.fileHandleForReading.fileDescriptor))
        }
        precondition(live.refresh(from: pipe.fileHandleForReading.fileDescriptor))
        precondition(live == neither)
        update([screen.status])
        precondition(live == screen && live.allows(.screen))
        update([both.status, MacGrants(control: true, screen: false).status])
        precondition(!live.screen && live.control)
        update([both.status])
        precondition(live.complete)
        update([0xff])
        precondition(live == neither)
        update([screen.status])
        pipe.fileHandleForWriting.closeFile()
        precondition(!live.refresh(from: pipe.fileHandleForReading.fileDescriptor))
        precondition(live == neither)
        precondition(MacPermission.control.settings.absoluteString.hasSuffix("?Privacy_Accessibility"))
        precondition(MacPermission.screen.settings.absoluteString.hasSuffix("?Privacy_ScreenCapture"))

        let secondary = CGRect(x: -1440, y: 60, width: 1440, height: 860)
        let settings = CGRect(x: -1320, y: 80, width: 740, height: 800)
        let card = helperFrame(settings: settings, visible: secondary)
        precondition(secondary.contains(card) && card.maxX < settings.maxX && card.midX > settings.midX)
        precondition(card.maxY < settings.midY)
        let small = CGRect(x: 0, y: 50, width: 500, height: 500)
        precondition(small.contains(helperFrame(settings: nil, visible: small)))

        // Round-trip a file URL through a private drag pasteboard. Do not disturb the user's clipboard.
        let app = URL(fileURLWithPath: "/Applications/GateRook Test.app", isDirectory: true)
        let board = NSPasteboard.withUniqueName()
        defer { board.releaseGlobally() }
        let item = applicationDragItem(app)
        precondition(board.writeObjects([item.item as! NSPasteboardWriting]))
        let files = board.readObjects(forClasses: [NSURL.self], options: [.urlReadingFileURLsOnly: true]) as? [URL]
        precondition(files?.map(\.path) == [app.path])

        // Use synthetic process records. No running apps, real windows or permission prompts.
        func grant(_ id: String = "org.example.Editor", start: UInt64 = 123,
                   signer: String? = nil, name: String = " E\n\u{202e}ditor ") -> ApplicationGrant? {
            ApplicationGrant(name: name, bundleId: id, pid: 42, started: start,
                             executable: "/Applications/Editor.app/Contents/MacOS/Editor", verifiedSigner: signer)
        }
        let task = grant()!
        // The actual test binary carries this identifier in an ad-hoc signature.
        precondition(verifiedSigner(pid: getpid(), bundleId: task.bundleId) == nil)
        precondition(task.name == "Editor" && task.identity == nil)
        precondition(task.instance.count == 64 && task.instance == grant()!.instance)
        precondition(task.instance != grant(start: 124)!.instance)
        precondition(grant(name: String(repeating: "🏔", count: 80))!.name.utf16.count <= 100)
        precondition(grant(name: "\u{202e}\n") == nil)
        for id in ["org.example.Bad\n", "bad\" and anchor apple", "com.apple.Terminal", "com.googlecode.iterm2",
                   "com.apple.systempreferences", "org.mozilla.firefox", "com.openai.codex", "com.1password.app",
                   "com.apple.SecurityAgent", "ai.msrv.gaterook.desktop.dev", "com.apple.Passwords"] {
            precondition(grant(id) == nil)
        }
        let signed = grant(signer: "verified A")!
        let relaunched = grant(start: 124, signer: "verified A")!
        precondition(signed.identity?.count == 64 && signed.identity == relaunched.identity)
        precondition(signed.instance != relaunched.instance && signed.instance != task.instance)
        precondition(signed.identity != grant(signer: "verified B")!.identity)
        precondition(signed.identity != grant("org.example.Other", signer: "verified A")!.identity)
        precondition(uniqueBundleIds(["org.example.A", "org.example.a", "org.example.B"]) == ["org.example.b"])
        let json = try! JSONSerialization.jsonObject(with: JSONEncoder().encode(task)) as! [String: Any]
        precondition(Set(json.keys) == ["name", "bundleId", "identity", "instance"] && json["identity"] is NSNull)

        func body(_ fields: [String: Any], _ action: Action = .screenshot) -> RequestBody? {
            try? RequestBody(JSONSerialization.data(withJSONObject: fields), action: action)
        }
        let expiry = Date().timeIntervalSince1970 * 1000 + 30000
        let valid: [String: Any] = ["instance": task.instance, "expiresAtMs": expiry]
        precondition(body(valid)?.instance == task.instance)
        for forged in ["", "42", task.instance.uppercased(), task.instance + "\n", String(repeating: "z", count: 64)] {
            precondition(body(["instance": forged, "expiresAtMs": expiry]) == nil)
        }
        precondition(body(["expiresAtMs": expiry]) == nil)
        precondition(body(["instance": task.instance, "expiresAtMs": 1]) == nil)
        precondition(body(["instance": task.instance, "expiresAtMs": true]) == nil)
        precondition(body(["instance": task.instance, "expiresAtMs": expiry, "taskLabel": ["pid": 42]]) == nil)
        for key in ["pid", "windowID", "title", "display", "bundleId", "identity", "button"] {
            precondition(body(valid.merging([key: "Save"]) { _, new in new }) == nil)
        }
        precondition(body(valid, .pressButton) == nil)
        precondition(body(valid.merging(["button": "Save"]) { _, new in new }, .pressButton)?.button == "Save")
        precondition(Action(rawValue: "select_window") == .selectWindow)
        precondition(body(valid, .selectWindow)?.windowToken == nil && body(valid, .selectWindow) != nil)
        precondition(windowTitle(" \u{202e}Example\n ") == "Example")
        precondition(windowTitle(" \n ") == "Untitled window")
        precondition(windowTitle(String(repeating: "a", count: 200)).count == 160)

        let first = CaptureWindow(id: 1, owner: 42, frame: settings)
        let second = CaptureWindow(id: 2, owner: 42, frame: small)
        let samePosition = CaptureWindow(id: 3, owner: 42, frame: settings)
        let unrelated = CaptureWindow(id: 4, owner: 43, frame: settings)
        let run = "dr_123456789abc"
        let token = first.token(run: run, instance: signed.instance)
        let pinned = valid.merging(["windowToken": token]) { _, new in new }
        let click = ["x": 0, "y": 999]
        let clickFields = pinned.merging(["input": click]) { _, new in new }
        precondition(body(valid.merging(["input": click]) { _, new in new }, .click) == nil)
        precondition(body(clickFields, .focus) == nil && body(clickFields, .pressButton) == nil)
        precondition(body(pinned, .typeText) == nil && body(pinned, .click) == nil)
        precondition(body(clickFields, .click)?.input == .mouse(.click, CGPoint(x: 0, y: 999), end: nil, delta: nil))
        for bad in [["x": -1, "y": 20], ["x": 1000, "y": 20], ["x": true, "y": 20], ["x": 1.5, "y": 20],
                    ["x": 3, "y": 20, "button": "Delete"], ["x": 2]] as [[String: Any]] {
            precondition(body(pinned.merging(["input": bad]) { _, new in new }, .click) == nil)
        }
        for bad in ["", "\nConfirm", "\u{202e}text", "\u{0000}", String(repeating: "💡", count: 129)] {
            precondition(body(pinned.merging(["input": ["text": bad]]) { _, new in new }, .typeText) == nil)
        }
        let textInput = pinned.merging(["input": ["text": "Résumé 💡"]]) { _, new in new }
        precondition(body(textInput, .typeText)?.input == .text("Résumé 💡"))
        precondition(body(textInput, .scroll) == nil)
        let scroll = try? WindowInput(action: .scroll, data: ["x": 1, "y": 99, "delta": -10])
        precondition(scroll != nil)
        for delta in [-11, 0, 11] {
            let bad = try? WindowInput(action: .scroll, data: ["x": 1, "y": 99, "delta": delta])
            precondition(bad == nil)
        }
        let drag = try? WindowInput(action: .drag, data: ["x": 1, "y": 99, "endX": 1, "endY": 99])
        precondition(drag == nil)
        precondition(token.utf8.count == 64 && token != signed.instance)
        precondition(body(pinned, .selectWindow) == nil)
        for action in [Action.screenshot, .focus, .maximize, .left, .right, .listButtons] {
            precondition(body(pinned, action)?.windowToken == token)
        }
        precondition(body(pinned.merging(["button": "Save"]) { _, new in new }, .pressButton)?.windowToken == token)
        for forged: Any in ["", token.uppercased(), token + "\n", String(token.dropFirst()), 42, NSNull()] as [Any] {
            precondition(body(valid.merging(["windowToken": forged]) { _, new in new }) == nil)
        }
        let moved = CaptureWindow(id: 1, owner: 42, frame: small)
        precondition(moved.token(run: run, instance: signed.instance) == token)
        precondition(samePosition.token(run: run, instance: signed.instance) != token)
        precondition(first.token(run: run, instance: relaunched.instance) != token)
        precondition(first.token(run: "dr_abc123456789", instance: signed.instance) != token)
        precondition(CaptureWindow(id: 1, owner: 43, frame: settings).token(run: run, instance: signed.instance) != token)
        func choose(_ windows: [CaptureWindow], _ focused: CGRect? = nil) -> CaptureWindow? {
            CaptureWindow.select(windows, owner: 42, focused: focused)
        }
        precondition(choose([unrelated]) == nil && choose([first, unrelated]) == first)
        precondition(choose([first, second]) == nil && choose([first, second], small) == second)
        precondition(choose([first, samePosition], settings) == nil && choose([second], settings) == nil)
        precondition(CaptureWindow.match([second, first], owner: 42, frames: [settings, small], index: 0) == first)
        precondition(CaptureWindow.match([first, second], owner: 42, frames: [settings, small], index: 1) == second)
        precondition(CaptureWindow.match([first], owner: 42, frames: [settings, settings], index: 0) == nil)
        precondition(CaptureWindow.match([first], owner: 42, frames: [nil], index: 0) == nil)
        precondition(CaptureWindow.match([first, samePosition], owner: 42, frames: [settings], index: 0) == nil)
        precondition(CaptureWindow.match([first, moved], owner: 42, frames: [settings], index: 0) == nil)
        let info: [String: Any] = [
            kCGWindowOwnerPID as String: NSNumber(value: 42), kCGWindowNumber as String: NSNumber(value: 1),
            kCGWindowLayer as String: NSNumber(value: 0), kCGWindowSharingState as String: NSNumber(value: 1),
            kCGWindowIsOnscreen as String: true, kCGWindowAlpha as String: 1.0,
            kCGWindowBounds as String: settings.dictionaryRepresentation
        ]
        let metadata = try? CaptureWindow.resolve([info], owner: 42, focused: nil)
        precondition(metadata == first)
        for (key, value) in [(kCGWindowSharingState, 0), (kCGWindowLayer, 1), (kCGWindowOwnerPID, 43),
                              (kCGWindowIsOnscreen, 0), (kCGWindowAlpha, 0), (kCGWindowNumber, 0)] {
            let unsafe = info.merging([key as String: NSNumber(value: value)]) { _, new in new }
            let selected = try? CaptureWindow.resolve([unsafe], owner: 42, focused: nil)
            precondition(selected == nil)
        }
        let panel = info.merging([kCGWindowLayer as String: NSWindow.Level.modalPanel.rawValue]) { _, new in new }
        let blocked = try? CaptureWindow.resolve([info, panel], owner: 42, focused: nil)
        precondition(blocked == nil)
        precondition(!safeElement(role: kAXSheetRole, subrole: nil, modal: false, protected: false))
        precondition(!safeElement(role: kAXTextFieldRole, subrole: kAXSecureTextFieldSubrole, modal: false, protected: false))
        precondition(!safeElement(role: kAXWindowRole, subrole: kAXDialogSubrole, modal: false, protected: false))
        precondition(!safeElement(role: kAXWindowRole, subrole: nil, modal: true, protected: false))
        precondition(!safeElement(role: kAXWindowRole, subrole: nil, modal: false, protected: true))

        // Lay out a private, off-screen review without starting a modal session.
        _ = NSApplication.shared
        NSApp.setActivationPolicy(.prohibited)
        runWindowInputTests()
        for input in [WindowInput.text("Résumé 💡"), .mouse(.click, .zero, end: nil, delta: nil),
                      .mouse(.drag, .zero, end: CGPoint(x: 999, y: 999), delta: nil)] {
            let rect = input == .text("Résumé 💡") ? settings.insetBy(dx: 30, dy: 35) : nil
            let preview = try! inputPreview(NSImage(size: settings.size), frame: settings, input: input,
                                            field: rect, screen: CGSize(width: 1280, height: 720))
            precondition(preview.frame.height <= 395 && preview.frame.width <= 820)
            if let scroll = preview.subviews.last as? NSScrollView {
                let view = scroll.documentView as! NSTextView
                precondition(!view.isEditable && !view.isSelectable && view.string == "Résumé 💡")
            } else { precondition(rect == nil) }
            let prompt = windowReviewAlert(message: "Review", detail: "Review the target.", accessory: preview, button: "Click")
            prompt.layout()
            precondition(prompt.window.defaultButtonCell === prompt.buttons[0].cell && !prompt.window.isVisible)
        }
        for action in ["Share window", "Share screenshot"] {
            let view = NSImageView(frame: NSRect(x: 0, y: 0, width: 400, height: 200))
            let alert = windowReviewAlert(message: "Review", detail: "Review the selection.", accessory: view, button: action)
            alert.layout()
            precondition(!alert.window.isVisible && alert.accessoryView === view)
            precondition(alert.buttons.map(\.title) == ["Cancel", action])
            precondition(alert.window.defaultButtonCell === alert.buttons[0].cell)
            precondition(alert.buttons[0].keyEquivalent == "\r" && alert.buttons[1].keyEquivalent == "")
        }

        // Exercise the real encoder without reading the person's screen.
        for (width, height, expected) in [(3840, 2160, 1280), (720, 1280, 720), (640, 480, 640)] {
            let context = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0,
                                    space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)!
            context.setFillColor(NSColor.systemBlue.cgColor)
            context.fill(CGRect(x: 0, y: 0, width: width, height: height))
            let data = try! screenshotJPEG(context.makeImage()!)
            precondition(data.count <= 1024 * 1024 && data.starts(with: [0xff, 0xd8, 0xff]))
            let preview = try! screenshotJPEG(context.makeImage()!, pinned: true)
            precondition(preview.count <= 512 * 1024 && NSImage(data: preview) != nil)
            let image = NSBitmapImageRep(data: data)!
            precondition(image.pixelsWide == expected && image.pixelsHigh == height * expected / width)
        }
    }
}
