import AppKit
import ApplicationServices

// Checks the rules of the helper on made-up apps, windows and elements. Nothing here reads or uses an app of this Mac.
// With --serve it is the helper itself, for the check of its channel to the desktop.
@main
struct ComputerChecks {
    @MainActor
    static func main() {
        if CommandLine.arguments.contains("--serve") {
            if #available(macOS 14.0, *) { serve(getppid()) }
            exit(Failure.unsupported.rawValue)
        }
        permissions()
        apps()
        calls()
        keys()
        text()
        pictures()
        windows()
        desk()
        wheel()
        elements()
        cancelled()
    }

    static func refusal<T>(_ work: () throws -> T) -> String? {
        do { _ = try work() } catch let refusal as Refusal { return refusal.code } catch { return "other" }
        return nil
    }

    // MARK: Permissions of macOS

    static func permissions() {
        let neither = MacGrants(control: false, screen: false)
        let screen = MacGrants(control: false, screen: true)
        let both = MacGrants(control: true, screen: true)
        precondition(!neither.complete && !neither.allows(.screen) && !neither.allows(.control))
        precondition(screen.allows(.screen) && !screen.complete && !screen.allows(.control))
        precondition(both.complete && both.allows(.screen) && both.allows(.control))
        // The window can keep an old answer of macOS. It takes the latest one of a new helper without waiting for it, and
        // keeps none after the permission was taken back.
        let pipe = Pipe()
        var live = neither
        func update(_ values: [UInt8]) {
            pipe.fileHandleForWriting.write(Data(values))
            precondition(live.refresh(from: pipe.fileHandleForReading.fileDescriptor))
        }
        precondition(live.refresh(from: pipe.fileHandleForReading.fileDescriptor) && live == neither)
        update([screen.status])
        precondition(live == screen)
        update([both.status, MacGrants(control: true, screen: false).status])
        precondition(!live.screen && live.control)
        update([both.status])
        precondition(live.complete)
        update([0xff])
        precondition(live == neither)
        update([screen.status])
        pipe.fileHandleForWriting.closeFile()
        precondition(!live.refresh(from: pipe.fileHandleForReading.fileDescriptor) && live == neither)
        precondition(MacPermission.control.settings.absoluteString.hasSuffix("?Privacy_Accessibility"))
        precondition(MacPermission.screen.settings.absoluteString.hasSuffix("?Privacy_ScreenCapture"))

        let secondary = CGRect(x: -1440, y: 60, width: 1440, height: 860)
        let settings = CGRect(x: -1320, y: 80, width: 740, height: 800)
        let card = helperFrame(settings: settings, visible: secondary)
        precondition(secondary.contains(card) && card.maxX < settings.maxX && card.midX > settings.midX && card.maxY < settings.midY)
        let small = CGRect(x: 0, y: 50, width: 500, height: 500)
        precondition(small.contains(helperFrame(settings: nil, visible: small)))

        // A private pasteboard, so that the clipboard of the person stays as it is.
        let app = URL(fileURLWithPath: "/Applications/GateRook Test.app", isDirectory: true)
        let board = NSPasteboard.withUniqueName()
        defer { board.releaseGlobally() }
        precondition(board.writeObjects([applicationDragItem(app).item as! NSPasteboardWriting]))
        let files = board.readObjects(forClasses: [NSURL.self], options: [.urlReadingFileURLsOnly: true]) as? [URL]
        precondition(files?.map(\.path) == [app.path])
    }

    // MARK: What an agent may do in an app

    static func apps() {
        func level(_ id: String, _ path: String = "/Applications/Example.app") -> String? {
            access(bundleId: id, path: path).map { $0.level.rawValue + ($0.kind.map { " " + $0 } ?? "") }
        }
        for id in ["com.1password.1password", "com.apple.keychainaccess", "com.apple.Passwords", "com.apple.SecurityAgent", "com.apple.loginwindow",
                   "com.bitwarden.desktop", "org.keepassxc.keepassxc", "com.apple.LocalAuthentication.UIAgent", "com.apple.installer"] {
            precondition(level(id) == nil, id)
        }
        for (id, expected) in ["com.apple.TextEdit": "full", "org.example.notes": "full", "": "full", "com.apple.finder": "full files",
                               "com.openai.codex": "full agents", "com.anthropic.claudefordesktop": "full agents", "ai.msrv.gaterook.desktop": "full agents",
                               "com.apple.Terminal": "click commands", "com.googlecode.iterm2": "click commands", "com.microsoft.VSCode": "click commands",
                               "com.jetbrains.intellij": "click commands", "com.apple.dt.Xcode": "click commands", "com.apple.ScriptEditor2": "click commands",
                               "com.apple.Safari": "view browser", "com.google.Chrome": "view browser", "org.mozilla.firefox": "view browser",
                               "com.apple.systempreferences": "view settings", "com.parallels.desktop.console": "view computers",
                               "com.microsoft.rdc.macos": "view computers", "com.ledger.live": "view money"] {
            precondition(level(id) == expected, id + ": " + (level(id) ?? "closed"))
        }
        precondition(AccessLevel.full.allows(.click) && AccessLevel.click.allows(.view) && AccessLevel.view.allows(.view))
        precondition(!AccessLevel.view.allows(.click) && !AccessLevel.click.allows(.full))

        func record(_ id: String = "org.example.editor", path: String = "/Applications/Editor.app", signer: String? = nil, name: String = " Edi\u{202e}tor\n ") -> AppRecord? {
            AppRecord(name: name, bundleId: id, path: path, signer: signer, running: false)
        }
        // The key of a signed app stays with its signer, and the one of another app with its place.
        let signed = record(signer: "TEAM:one")!, plain = record()!
        precondition(signed.name == "Editor" && signed.signed && !plain.signed)
        precondition(signed.key.utf8.count == 64 && signed.key == record(path: "/Users/example/Editor.app", signer: "TEAM:one")!.key)
        precondition(signed.key != record(signer: "TEAM:two")!.key && signed.key != record("org.example.other", signer: "TEAM:one")!.key)
        precondition(plain.key != signed.key && plain.key != record(path: "/Users/example/Editor.app")!.key)
        precondition(record("com.apple.Passwords", signer: "Apple:x") == nil && record(name: "\u{202e}\n") == nil)
        precondition(record(name: String(repeating: "a", count: 300))!.name.count == 81)
        // Nobody signed this program itself, so it can't pass for an app of a known developer.
        precondition(Apps(parent: getppid()).record(NSRunningApplication.current) == nil)

        // An installed release, two builds of the developer and this app itself can all have the same name.
        let release = record("org.example.shop", path: "/Applications/Shop.app", signer: "TEAM:one", name: "Shop")!
        let copy = record("org.example.shop.dev", path: "/Users/example/new/Shop.app", name: "Shop")!
        let old = record("org.example.shop.dev", path: "/Users/example/old/Shop.app", name: "Shop")!
        func found(_ fitting: [AppRecord?], own: String? = nil) -> String {
            let match = Match.among(fitting, own: own)
            precondition(match.app == nil || match.choices.isEmpty && !match.closed && !match.own)
            return match.app?.path ?? ([match.own ? "own" : "", match.closed ? "closed" : ""] + match.choices.map(\.path)).filter { !$0.isEmpty }.joined(separator: " ")
        }
        precondition(found([release]) == release.path && found([nil, release, release]) == release.path && found([nil]) == "closed" && found([]) == "")
        // Nobody is asked about one of several apps, because it could be the wrong one.
        precondition(found([release, copy]) == release.path + " " + copy.path && found([copy, old]) == copy.path + " " + old.path)
        // The name of this app means another copy of it. One that only has the same name is no answer.
        precondition(found([], own: copy.bundleId) == "own" && found([copy], own: copy.bundleId) == copy.path)
        precondition(found([release], own: copy.bundleId) == "own " + release.path && found([nil], own: copy.bundleId) == "own")
        precondition(found([release, copy], own: copy.bundleId) == "own " + release.path + " " + copy.path)
        // A second copy of this app counts for its own identifier. Beside another app with the same name the agent has to choose.
        let second = AppRecord(name: "Shop", bundleId: copy.bundleId, path: copy.path, signer: nil, running: false, copy: true)!
        precondition(second.copy && !copy.copy && second.key == copy.key)
        precondition(Match.among([second], own: copy.bundleId).app == second && Match.among([release, second], own: copy.bundleId).choices == [release, second])
        // Nothing but a running app has one.
        precondition(Apps(parent: getpid()).spare() == nil && !Apps(parent: getppid()).own(URL(fileURLWithPath: "/System/Applications/TextEdit.app")))
        precondition(Match.among((0..<20).map { record("org.example.shop", path: "/Users/example/\($0)/Shop.app") }).choices.count == 8)

        precondition(Apps.labels([("Shop", release.path, false), ("Notes", "/Applications/Notes.app", false), ("Shop", copy.path, true)])
            == ["Notes", "Shop (/Applications/Shop.app)"])
        precondition(Apps.labels([("Shop", release.path, false), ("Shop", copy.path, false), ("Shop", copy.path, false)])
            == ["Shop (/Applications/Shop.app)", "Shop (/Users/example/new/Shop.app)"])
        precondition(Apps.labels([("Shop", copy.path, false), ("Shop", copy.path, true)]) == ["Shop (/Users/example/new/Shop.app)"])
        precondition(Apps.labels([("Shop", release.path, false), ("Shop", release.path, false)]) == ["Shop"])
    }

    // MARK: Requests

    static func calls() {
        func call(_ json: String) -> Call? { try? JSONDecoder().decode(Call.self, from: Data(json.utf8)) }
        func needs(_ op: String, _ rest: String = "") -> AccessLevel { call("{\"id\":1,\"op\":\"\(op)\"\(rest)}")!.needs }
        for op in ["windows", "launch", "capture", "zoom", "find", "front", "watch", "release"] { precondition(needs(op) == .view, op) }
        for op in ["click", "select", "scroll", "show"] { precondition(needs(op) == .click, op) }
        for op in ["type", "key", "drag", "focus", "menu", "anything"] { precondition(needs(op) == .full, op) }
        precondition(needs("click", ",\"right\":true") == .full && needs("select", ",\"right\":true") == .full)
        let grant = call("{\"id\":7,\"op\":\"click\",\"x\":0,\"y\":12.5,\"app\":{\"key\":\"k\",\"bundleId\":\"b\",\"path\":\"/p\",\"level\":\"click\"}}")!
        precondition(grant.app?.level == .click && grant.x == 0 && grant.y == 12.5 && grant.element == nil)
        // A level that nobody knows allows nothing, because the whole request is wrong.
        precondition(call("{\"id\":7,\"op\":\"click\",\"app\":{\"key\":\"k\",\"bundleId\":\"b\",\"path\":\"/p\",\"level\":\"admin\"}}") == nil)
        precondition(call("{\"op\":\"click\"}") == nil)
    }

    static func keys() {
        func chord(_ words: String) -> Chord? { try? Chord.parse(words) }
        precondition(chord("return") == Chord(code: 36, flags: [], text: nil) && chord("Enter") == chord("return") && chord("esc")?.code == 53)
        precondition(chord("cmd+s") == Chord(code: 1, flags: .maskCommand, text: "s"))
        precondition(chord("CMD + Shift + S") == Chord(code: 1, flags: [.maskCommand, .maskShift], text: "S"))
        precondition(chord("ctrl+alt+down") == Chord(code: 125, flags: [.maskControl, .maskAlternate, .maskSecondaryFn], text: nil))
        precondition(chord("q")?.text == "q" && chord("tab")?.code == 48 && chord("space")?.code == 49)
        precondition(chord("cmd++") == Chord(code: 24, flags: [.maskCommand, .maskShift], text: "+") && chord("+")?.text == "+" && chord("cmd+=")?.text == "=")
        precondition(chord("shift+/")?.text == "?" && chord("shift+1")?.text == "!" && chord("é")?.text == "é")
        // The person quits, hides and leaves apps.
        for words in ["cmd+q", "cmd+h", "cmd+m", "cmd+tab", "cmd+space", "cmd+shift+q", "option+cmd+h", "cmd+`", "ctrl+cmd+f"] {
            precondition(refusal { try Chord.parse(words) } == "denied", words)
        }
        for words in ["", "cmd+", "hyper+a", "save", "cmd+saveas"] { precondition(refusal { try Chord.parse(words) } == "invalid", words) }

        precondition(chord("cmd+{")!.same(as: chord("cmd+shift+[")!) && chord("cmd+shift+s")!.same(as: chord("shift+cmd+S")!) && chord("cmd+up")!.same(as: chord("cmd+up")!))
        precondition(!chord("cmd+s")!.same(as: chord("cmd+shift+s")!) && !chord("cmd+[")!.same(as: chord("cmd+{")!) && !chord("cmd+k")!.same(as: chord("option+cmd+k")!))

        // A shortcut goes to an app as the key of the current keyboard layout, without a text of its own. Another key could
        // mean another command, such as quit in place of select all on a French keyboard.
        for words in ["cmd+a", "cmd+shift+s", "control+k", "option+cmd+f"] {
            guard let key = try? chord(words)!.pressed() else { continue }
            precondition(key.text == nil && key.flags == chord(words)!.flags, words)
            let event = CGEvent(keyboardEventSource: nil, virtualKey: key.code, keyDown: true)!
            event.flags = .maskCommand
            precondition(NSEvent(cgEvent: event)?.characters?.lowercased() == String(words.last!), words)
        }
        for words in ["cmd++", "cmd+shift+/", "cmd+?", "cmd+/"] {
            guard let key = try? chord(words)!.pressed() else { continue }
            let event = CGEvent(keyboardEventSource: nil, virtualKey: key.code, keyDown: true)!
            event.flags = key.flags.contains(.maskShift) ? .maskShift : []
            precondition(key.text == nil && key.flags.contains(.maskCommand) && NSEvent(cgEvent: event)?.characters == chord(words)!.text, words)
        }
        precondition(try! chord("x")!.pressed() == chord("x") && chord("shift+a")!.pressed().text == "A" && chord("cmd+return")!.pressed() == chord("cmd+return"))
    }

    static func text() {
        precondition(plainLine("  One\n\ttwo   three ", limit: 40) == "One two three")
        precondition(plainLine("a\u{202e}b\u{200b}c\u{0007}d", limit: 40) == "abcd")
        precondition(plainLine("👨\u{200d}👩\u{200d}👧 Привет", limit: 40) == "👨\u{200d}👩\u{200d}👧 Привет")
        precondition(plainLine("abcdef", limit: 3) == "abc…" && plainLine("abc", limit: 3) == "abc" && plainLine(" \n ", limit: 3).isEmpty)
    }

    // MARK: Pictures and places

    static func pictures() {
        // A window at the left of the first screen, with a popover that hangs over its edge.
        let shot = Shot(jpeg: Data(), width: 1100, height: 800, area: CGRect(x: -1500, y: 100, width: 550, height: 400), window: CGRect(x: -1500, y: 100, width: 500, height: 400))
        precondition(shot.pixels(CGRect(x: -1490, y: 110, width: 20, height: 10)) == CGRect(x: 20, y: 20, width: 40, height: 20))
        let point = shot.screen(20, 20, now: shot.window)
        precondition(abs(point.x + 1489.75) < 0.01 && abs(point.y - 110.25) < 0.01)
        // The window has moved since the picture.
        let moved = shot.screen(20, 20, now: shot.window.offsetBy(dx: 1600, dy: -50))
        precondition(abs(moved.x - 110.25) < 0.01 && abs(moved.y - 60.25) < 0.01)
        precondition(pictureScale(CGSize(width: 400, height: 300), side: 1568) == 2)
        for size in [CGSize(width: 1600, height: 1000), CGSize(width: 5120, height: 2880), CGSize(width: 300, height: 4000)] {
            let scale = pictureScale(size, side: 1568)
            precondition(max(size.width, size.height) * scale <= 1568.5 && size.width * size.height * scale * scale <= 1_200_001)
        }
        let context = CGContext(data: nil, width: 1568, height: 760, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(),
                                bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)!
        for n in 0..<4000 {
            context.setFillColor(CGColor(red: Double(n % 7) / 7, green: Double(n % 13) / 13, blue: Double(n % 5) / 5, alpha: 1))
            context.fill(CGRect(x: n * 37 % 1568, y: n * 71 % 760, width: 9, height: 9))
        }
        let data = try! jpeg(context.makeImage()!)
        precondition(data.count <= 512 * 1024 && data.starts(with: [0xff, 0xd8, 0xff]))
        precondition(refusal { try jpeg(context.makeImage()!, limit: 1000) } == "unsupported")
    }

    static func server(_ id: Int, pid: Int = 42, _ frame: CGRect, layer: Int = 0, shown: Bool = true) -> ServerWindow {
        ServerWindow([kCGWindowNumber as String: CGWindowID(id), kCGWindowOwnerPID as String: pid_t(pid), kCGWindowLayer as String: layer,
                      kCGWindowBounds as String: frame.dictionaryRepresentation, kCGWindowAlpha as String: 1.0, kCGWindowIsOnscreen as String: shown])!
    }

    /// The person works in one window, and an app comes over some of the others.
    static func desk() {
        let area = CGRect(x: 0, y: 0, width: 600, height: 400), aside = CGRect(x: 900, y: 0, width: 200, height: 200)
        let editor = server(1, pid: 1, area), notes = server(2, pid: 2, area), far = server(3, pid: 3, aside), under = server(4, pid: 4, area)
        let agent = server(9, pid: 9, area), dialog = server(10, pid: 9, area)
        let before = [editor, notes, far, agent, under]
        func passed(_ now: [ServerWindow]) -> [ServerWindow] { Desk.passed(by: 9, before: before, now: now) }
        precondition(passed(before).isEmpty && passed([notes, editor, far, agent, under]).isEmpty)
        // It is over the notes now, not over the window far away, and the one that was below it stays there. The editor lay
        // over the notes and has to come back after them.
        precondition(passed([editor, agent, notes, far, under]) == [editor, notes])
        precondition(passed([agent, far, under]).isEmpty && passed([agent, notes, under]) == [notes])
        // A new window of the app counts too. One that the person has opened meanwhile does not have to come back.
        precondition(passed([dialog, server(5, pid: 5, area), editor, notes, far, agent, under]) == [editor, notes])
    }

    static func wheel() {
        let event = CGEvent(source: nil)!
        Input.turn(event, dx: -30, dy: 25)
        precondition(event.type == .scrollWheel && event.getIntegerValueField(.scrollWheelEventIsContinuous) == 1)
        precondition(event.getIntegerValueField(.scrollWheelEventPointDeltaAxis1) == -25 && event.getIntegerValueField(.scrollWheelEventPointDeltaAxis2) == 30)
        precondition(event.getDoubleValueField(.scrollWheelEventFixedPtDeltaAxis1) == -2.5 && event.getDoubleValueField(.scrollWheelEventFixedPtDeltaAxis2) == 3)
    }

    static func windows() {
        let main = server(1, CGRect(x: 100, y: 100, width: 600, height: 400))
        let popover = server(2, CGRect(x: 650, y: 200, width: 200, height: 200), layer: 101)
        let other = server(3, CGRect(x: 120, y: 120, width: 300, height: 300))
        let foreign = server(4, pid: 43, CGRect(x: 100, y: 100, width: 600, height: 400))
        let far = server(5, CGRect(x: 1200, y: 100, width: 200, height: 200))
        let below = server(6, CGRect(x: 100, y: 100, width: 600, height: 400))
        // A dialog of the same app over the window belongs into its picture. Another window, another app and one far away do not.
        let found = AppWindow.attached(to: main, among: [foreign, popover, other, far, main, below], independent: [1, 3, 6])
        precondition(found == [popover])
        precondition(AppWindow.attached(to: main, among: [popover], independent: []).isEmpty)
        precondition(ServerWindow([:]) == nil)
    }

    // MARK: Elements

    static func elements() {
        let own = AXUIElementCreateApplication(getpid())
        func node(_ role: String, _ name: String = "", parent: Int = 0, value: String = "", subrole: String = "", frame: CGRect = CGRect(x: 10, y: 10, width: 80, height: 20),
                  enabled: Bool = true, focused: Bool = false, selected: Bool = false) -> Node {
            Node(ref: own, parent: parent, role: role, subrole: subrole, name: name, value: value, frame: frame, visible: frame, enabled: enabled,
                 focused: focused, selected: selected, web: false)
        }
        let place = { (rect: CGRect) in CGRect(x: rect.minX * 2, y: rect.minY * 2, width: rect.width * 2, height: rect.height * 2) }
        let window = node(kAXWindowRole, "Orders", parent: -1, frame: CGRect(x: 0, y: 0, width: 400, height: 300))
        let nodes = [window, node(kAXButtonRole, "", subrole: kAXCloseButtonSubrole, frame: CGRect(x: 5, y: 5, width: 14, height: 14)),
                     node(kAXGroupRole, frame: CGRect(x: 0, y: 40, width: 400, height: 200)),
                     node(kAXCheckBoxRole, "Paid", parent: 2, value: "1", frame: CGRect(x: 20, y: 60, width: 80, height: 20), selected: true),
                     node(kAXTextFieldRole, "Name", parent: 2, value: "Résumé", frame: CGRect(x: 20, y: 90, width: 200, height: 20), focused: true),
                     node(kAXButtonRole, "Save", parent: 2, frame: CGRect(x: 20, y: 120, width: 80, height: 20), enabled: false),
                     node(kAXStaticTextRole, "Total 42", parent: 2, value: "Total 42", frame: CGRect(x: 20, y: 150, width: 80, height: 20)),
                     node(kAXTextFieldRole, "Password", parent: 2, subrole: kAXSecureTextFieldSubrole, frame: CGRect(x: 20, y: 180, width: 80, height: 20))]
        let tree = Tree(nodes: nodes)
        let lines = tree.summary(place).split(separator: "\n").map(String.init)
        // What a person can use comes first, and the buttons of the window come last. Plain text is for find.
        precondition(lines == ["[3] checkbox \"Paid\" (40,120 160x40) on selected", "[4] text field \"Name\" (40,180 400x40) value=\"Résumé\" focused",
                               "[5] button \"Save\" (40,240 160x40) disabled", "[7] password field \"Password\" (40,360 160x40)",
                               "[1] button (10,10 28x28)"], lines.joined(separator: " | "))
        precondition(tree.find("total", role: "", place) == "[6] text \"Total 42\" (40,300 160x40)")
        precondition(tree.find("resume", role: "text field", place).hasPrefix("[4]") && tree.find("", role: "button", place).split(separator: "\n").count == 2)
        precondition(tree.find("save", role: "checkbox", place).hasPrefix("Nothing in this window matches."))
        precondition(tree.at(CGPoint(x: 25, y: 65)) == 3 && tree.at(CGPoint(x: 390, y: 230)) == 2 && tree.at(CGPoint(x: 900, y: 9)) == nil)
        precondition(tree.summary(place, limit: 2).hasSuffix("… 3 more. Use find."))
        // While a dialog is open, only its own elements count.
        let asking = Tree(nodes: nodes + [node(kAXSheetRole, "", frame: CGRect(x: 100, y: 60, width: 200, height: 100)),
                                         node(kAXButtonRole, "Delete", parent: 8, frame: CGRect(x: 120, y: 120, width: 60, height: 20))])
        precondition(asking.summary(place) == "A dialog is open. Answer it first.\n[9] button \"Delete\" (240,240 120x40)")
        precondition(Tree(nodes: []).summary(place) == "The app describes no elements here. Use coordinates.")
        // An element keeps its number. What find names later goes on after the numbers of the picture.
        func other(_ pid: pid_t) -> Node {
            Node(ref: AXUIElementCreateApplication(pid), parent: 0, role: kAXButtonRole, subrole: "", name: "\(pid)", value: "", frame: .zero, visible: .zero,
                 enabled: true, focused: false, selected: false, web: false)
        }
        let seen = Seen(shot: Shot(jpeg: Data(), width: 1, height: 1, area: .zero, window: .zero), tree: Tree(nodes: [other(1), other(2)]), trail: Trail())
        precondition(seen.number(other(2)) == 1 && seen.number(other(7)) == 2 && seen.number(other(8)) == 3 && seen.number(other(7)) == 2)
        precondition(seen.node(1)?.name == "2" && seen.node(3)?.name == "8" && seen.node(4) == nil && seen.node(-1) == nil)
        precondition(tree.find("save", role: "", number: { _ in 42 }, place).hasPrefix("[42] button"))
        precondition(isSecret(kAXTextFieldRole, kAXSecureTextFieldSubrole) && isSecret("AXSecureTextField", "") && !isSecret(kAXTextFieldRole, ""))
    }

    static func cancelled() {
        let job = Job()
        precondition(refusal { try job.pause(0.01) } == nil)
        DispatchQueue.global().asyncAfter(deadline: .now() + 0.05) { job.cancel() }
        let started = ProcessInfo.processInfo.systemUptime
        precondition(refusal { try job.pause(10) } == "cancelled" && ProcessInfo.processInfo.systemUptime - started < 2)
        precondition(refusal { try job.check() } == "cancelled")
    }
}
