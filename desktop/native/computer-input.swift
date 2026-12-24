import AppKit
import ApplicationServices
import Carbon.HIToolbox

private func onMain<T>(_ work: () throws -> T) rethrows -> T {
    Thread.isMainThread ? try work() : try DispatchQueue.main.sync(execute: work)
}

/// Keys with their modifiers, such as cmd+shift+s.
struct Chord: Equatable {
    let code: CGKeyCode
    let flags: CGEventFlags
    /// What the key writes. It does not depend on the keyboard layout of the person.
    let text: String?

    private static let named: [String: Int] = [
        "return": kVK_Return, "enter": kVK_Return, "tab": kVK_Tab, "escape": kVK_Escape, "esc": kVK_Escape, "space": kVK_Space,
        "delete": kVK_Delete, "backspace": kVK_Delete, "forward_delete": kVK_ForwardDelete, "up": kVK_UpArrow, "down": kVK_DownArrow,
        "left": kVK_LeftArrow, "right": kVK_RightArrow, "home": kVK_Home, "end": kVK_End, "pageup": kVK_PageUp, "pagedown": kVK_PageDown,
        "f1": kVK_F1, "f2": kVK_F2, "f3": kVK_F3, "f4": kVK_F4, "f5": kVK_F5, "f6": kVK_F6, "f7": kVK_F7, "f8": kVK_F8, "f9": kVK_F9,
        "f10": kVK_F10, "f11": kVK_F11, "f12": kVK_F12,
    ]
    private static let written: [Character: Int] = [
        "a": kVK_ANSI_A, "b": kVK_ANSI_B, "c": kVK_ANSI_C, "d": kVK_ANSI_D, "e": kVK_ANSI_E, "f": kVK_ANSI_F, "g": kVK_ANSI_G, "h": kVK_ANSI_H,
        "i": kVK_ANSI_I, "j": kVK_ANSI_J, "k": kVK_ANSI_K, "l": kVK_ANSI_L, "m": kVK_ANSI_M, "n": kVK_ANSI_N, "o": kVK_ANSI_O, "p": kVK_ANSI_P,
        "q": kVK_ANSI_Q, "r": kVK_ANSI_R, "s": kVK_ANSI_S, "t": kVK_ANSI_T, "u": kVK_ANSI_U, "v": kVK_ANSI_V, "w": kVK_ANSI_W, "x": kVK_ANSI_X,
        "y": kVK_ANSI_Y, "z": kVK_ANSI_Z, "0": kVK_ANSI_0, "1": kVK_ANSI_1, "2": kVK_ANSI_2, "3": kVK_ANSI_3, "4": kVK_ANSI_4, "5": kVK_ANSI_5,
        "6": kVK_ANSI_6, "7": kVK_ANSI_7, "8": kVK_ANSI_8, "9": kVK_ANSI_9, "-": kVK_ANSI_Minus, "=": kVK_ANSI_Equal, "[": kVK_ANSI_LeftBracket,
        "]": kVK_ANSI_RightBracket, ";": kVK_ANSI_Semicolon, "'": kVK_ANSI_Quote, ",": kVK_ANSI_Comma, ".": kVK_ANSI_Period, "/": kVK_ANSI_Slash,
        "\\": kVK_ANSI_Backslash, "`": kVK_ANSI_Grave,
    ]
    private static let shifted = Dictionary(uniqueKeysWithValues: zip("1234567890-=[];',./\\`", "!@#$%^&*()_+{}:\"<>?|~"))
    // These belong to the whole Mac or end the app. A person decides about them.
    private static let kept: Set<String> = ["q", "h", "m", "tab", "space", "`"]
    /// It gives a window the whole screen, and takes the person there.
    static let fullScreen = Chord(code: CGKeyCode(kVK_ANSI_F), flags: [.maskCommand, .maskControl], text: "f")

    static func parse(_ words: String) throws -> Chord {
        var parts = words.lowercased().replacingOccurrences(of: " ", with: "").split(separator: "+", omittingEmptySubsequences: false).map(String.init)
        // The plus key itself.
        if parts.count > 1, parts.suffix(2) == ["", ""] { parts = parts.dropLast(2) + ["shift", "="] }
        guard let name = parts.popLast(), !name.isEmpty else { throw unknown }
        var flags: CGEventFlags = []
        for part in parts {
            switch part {
            case "cmd", "command", "meta", "super": flags.insert(.maskCommand)
            case "shift": flags.insert(.maskShift)
            case "alt", "opt", "option": flags.insert(.maskAlternate)
            case "ctrl", "control": flags.insert(.maskControl)
            default: throw unknown
            }
        }
        if flags.contains(.maskCommand), kept.contains(name) {
            throw Refusal("denied", "This shortcut hides, quits or leaves the app, so it stays with the developer. Use menu for a command of the app.")
        }
        if let code = named[name] {
            let arrows = [kVK_UpArrow, kVK_DownArrow, kVK_LeftArrow, kVK_RightArrow, kVK_Home, kVK_End, kVK_PageUp, kVK_PageDown, kVK_ForwardDelete]
            // A real keyboard marks these too.
            if arrows.contains(code) { flags.insert(.maskSecondaryFn) }
            return Chord(code: CGKeyCode(code), flags: flags, text: nil)
        }
        guard name.count == 1, let key = name.first else { throw unknown }
        let shown = flags.contains(.maskShift) ? shifted[key].map(String.init) ?? name.uppercased() : name
        let chord = Chord(code: CGKeyCode(written[key] ?? 0), flags: flags, text: shown)
        if chord == fullScreen { throw Refusal("denied", "This shortcut gives the window the whole screen, so it stays with the developer.") }
        return chord
    }
    private static let unknown = Refusal("invalid", "Unknown key. Use names such as return, tab, escape, down or cmd+s.")

    /// Whether two shortcuts mean the same. cmd+shift+[ writes the same as cmd+{.
    func same(as other: Chord) -> Bool {
        guard let text, text.lowercased() == text.uppercased() else { return self == other }
        return text == other.text && flags.subtracting(.maskShift) == other.flags.subtracting(.maskShift)
    }

    /// The same shortcut as the keyboard layout of the person writes it. AppKit takes no shortcut that brings a text of its
    /// own, and looks at the key instead. That key is another one on many layouts, where cmd+a could then quit the app.
    func pressed() throws -> Chord {
        guard let text, !flags.isDisjoint(with: [.maskCommand, .maskControl, .maskAlternate]) else { return self }
        let letter = text.lowercased() != text.uppercased()
        for shift in letter ? [false] : [false, true] {
            guard let code = Self.keys(shift: shift).firstIndex(of: letter ? text.lowercased() : text) else { continue }
            let rest = letter ? flags : shift ? flags.union(.maskShift) : flags.subtracting(.maskShift)
            return Chord(code: CGKeyCode(code), flags: rest, text: nil)
        }
        throw Refusal("unsupported", "The keyboard layout of this Mac has no key for this shortcut. Nothing was done. Use menu instead.")
    }

    /// What every key writes while cmd is down, or shift. With cmd, layouts for other scripts have Latin letters.
    private static func keys(shift: Bool) -> [String] {
        onMain {
            guard let source = TISCopyCurrentKeyboardLayoutInputSource()?.takeRetainedValue(), let raw = TISGetInputSourceProperty(source, kTISPropertyUnicodeKeyLayoutData)
            else { return [] }
            let data = Unmanaged<CFData>.fromOpaque(raw).takeUnretainedValue() as Data
            return data.withUnsafeBytes { bytes in
                guard let layout = bytes.bindMemory(to: UCKeyboardLayout.self).baseAddress else { return [] }
                return (UInt16(0)..<128).map { code in
                    var dead: UInt32 = 0, length = 0, units = [UniChar](repeating: 0, count: 4)
                    let status = UCKeyTranslate(layout, code, UInt16(kUCKeyActionDown), UInt32((shift ? shiftKey : cmdKey) >> 8), UInt32(LMGetKbdType()),
                                                OptionBits(kUCKeyTranslateNoDeadKeysMask), &dead, units.count, &length, &units)
                    return status == noErr ? String(utf16CodeUnits: units, count: length) : ""
                }
            }
        }
    }
}

/// The pointer and the keyboard for one app. Its events go to that app alone, so the real pointer stays where it is
/// and the person can go on in another app.
enum Input {
    private static let source = CGEventSource(stateID: .privateState)

    /// An event carries its window and the place in it. AppKit measures from the bottom.
    private static func event(_ type: NSEvent.EventType, at screen: CGPoint, in window: ServerWindow, clicks: Int) throws -> CGEvent {
        try onMain {
            guard let top = NSScreen.screens.first?.frame.maxY else { throw Refusal("unsupported", "This Mac has no screen now.") }
            let place = CGPoint(x: screen.x - window.frame.minX, y: top - (screen.y - window.frame.minY))
            guard let event = NSEvent.mouseEvent(with: type, location: place, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
                                                 windowNumber: Int(window.id), context: nil, eventNumber: 0, clickCount: clicks,
                                                 pressure: [.leftMouseDown, .leftMouseDragged].contains(type) ? 1 : 0)?.cgEvent
            else { throw Refusal("unsupported", "macOS could not make this event.") }
            event.setIntegerValueField(.mouseEventWindowUnderMousePointer, value: Int64(window.id))
            event.setIntegerValueField(.mouseEventWindowUnderMousePointerThatCanHandleThisEvent, value: Int64(window.id))
            return event
        }
    }
    private static func post(_ event: CGEvent, _ pid: pid_t) {
        event.timestamp = DispatchTime.now().uptimeNanoseconds
        event.postToPid(pid)
    }

    /// Tells an app that a person begins or stops to use it. Nothing changes for the app that they really use.
    static func tell(_ news: NSEvent.EventSubtype, _ pid: pid_t) {
        let event = onMain {
            NSEvent.otherEvent(with: .appKitDefined, location: .zero, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: 0,
                               context: nil, subtype: news.rawValue, data1: 0, data2: 0)?.cgEvent
        }
        if let event { post(event, pid) }
    }

    static func click(_ point: CGPoint, in window: ServerWindow, right: Bool = false, count: Int = 1, job: Job) throws {
        let down: NSEvent.EventType = right ? .rightMouseDown : .leftMouseDown, up: NSEvent.EventType = right ? .rightMouseUp : .leftMouseUp
        post(try event(.mouseMoved, at: point, in: window, clicks: 0), window.pid)
        try job.pause(0.015)
        for n in 1...count {
            // Both halves exist before the button goes down, so it never stays down.
            let pair = try (event(down, at: point, in: window, clicks: n), event(up, at: point, in: window, clicks: n))
            post(pair.0, window.pid)
            usleep(25_000)
            post(pair.1, window.pid)
            usleep(25_000)
        }
    }

    static func drag(_ points: [CGPoint], in window: ServerWindow, job: Job) throws {
        guard let first = points.first, let last = points.last, points.count > 1 else { throw Refusal.arguments }
        let up = try event(.leftMouseUp, at: last, in: window, clicks: 1)
        try job.check()
        post(try event(.leftMouseDown, at: first, in: window, clicks: 1), window.pid)
        // Whatever happens on the way, the button comes up again.
        defer { post(up, window.pid) }
        usleep(40_000)
        // An object on its way to another app follows the real pointer of the person, and would land there.
        func carried() throws {
            guard ServerWindow.onScreen().contains(where: { $0.pid == window.pid && $0.layer == Int(CGWindowLevelForKey(.draggingWindow)) }) else { return }
            try press(Chord.parse("escape"), pid: window.pid)
            throw Refusal("unsupported", "This drag picks up an object, and in the background it would land at the pointer of the developer. It was cancelled. Use a menu, a shortcut or cut and paste.")
        }
        for (from, to) in zip(points, points.dropFirst()) {
            let steps = max(4, min(24, Int(hypot(to.x - from.x, to.y - from.y) / 12)))
            for step in 1...steps {
                try job.check()
                if step % 4 == 0 { try carried() }
                let part = CGFloat(step) / CGFloat(steps)
                post(try event(.leftMouseDragged, at: CGPoint(x: from.x + (to.x - from.x) * part, y: from.y + (to.y - from.y) * part),
                               in: window, clicks: 1), window.pid)
                usleep(9_000)
            }
        }
        usleep(40_000)
        try carried()
    }

    /// Sets how far a wheel event scrolls, in points. The lines come first, because macOS works out the points from them.
    static func turn(_ wheel: CGEvent, dx: Double, dy: Double) {
        wheel.type = .scrollWheel
        wheel.setIntegerValueField(.scrollWheelEventIsContinuous, value: 1)
        for (points, lines, fixed, part) in [
            (CGEventField.scrollWheelEventPointDeltaAxis1, CGEventField.scrollWheelEventDeltaAxis1, CGEventField.scrollWheelEventFixedPtDeltaAxis1, -dy),
            (CGEventField.scrollWheelEventPointDeltaAxis2, CGEventField.scrollWheelEventDeltaAxis2, CGEventField.scrollWheelEventFixedPtDeltaAxis2, -dx),
        ] {
            wheel.setIntegerValueField(lines, value: Int64((part / 10).rounded()))
            wheel.setDoubleValueField(fixed, value: part / 10)
            wheel.setIntegerValueField(points, value: Int64(part.rounded()))
        }
    }

    /// Scrolls by points. A positive number leads toward the end.
    static func scroll(_ point: CGPoint, dx: Double, dy: Double, in window: ServerWindow, job: Job) throws {
        let steps = max(1, min(40, Int(max(abs(dx), abs(dy)) / 60)))
        for _ in 0..<steps {
            try job.check()
            let wheel = try event(.mouseMoved, at: point, in: window, clicks: 0)
            turn(wheel, dx: dx / Double(steps), dy: dy / Double(steps))
            post(wheel, window.pid)
            usleep(8_000)
        }
    }

    static func press(_ chord: Chord, pid: pid_t) throws {
        for down in [true, false] {
            guard let event = CGEvent(keyboardEventSource: source, virtualKey: chord.code, keyDown: down) else { throw Refusal.arguments }
            event.flags = chord.flags
            if let text = chord.text {
                let units = Array(text.utf16)
                event.keyboardSetUnicodeString(stringLength: units.count, unicodeString: units)
            }
            post(event, pid)
            usleep(6_000)
        }
    }

    /// Writes a text at the caret. Chromium takes one UTF-16 unit at a time, and other apps a whole character. A line break
    /// is the one of a text, because the Return key alone sends a message or closes a form in many apps.
    /// `check` looks where the keyboard is now, because a tab and some pages move it on. It hears whether a tab came before.
    static func type(_ text: String, web: Bool, pid: pid_t, job: Job, check: (Bool) throws -> Void) throws {
        let line = Chord(code: CGKeyCode(kVK_Return), flags: web ? .maskShift : .maskAlternate, text: nil)
        for (at, character) in text.enumerated() {
            try job.check()
            if at > 0, at % 24 == 0 { try check(false) }
            if character.isNewline {
                try press(line, pid: pid)
                continue
            }
            if character == "\t" {
                try press(Chord(code: CGKeyCode(kVK_Tab), flags: [], text: nil), pid: pid)
                try job.pause(0.06)
                try check(true)
                continue
            }
            let units = Array(String(character).utf16)
            for part in web ? units.map({ [$0] }) : [units] {
                for down in [true, false] {
                    guard let event = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: down) else { throw Refusal.arguments }
                    event.flags = []
                    event.keyboardSetUnicodeString(stringLength: part.count, unicodeString: part)
                    post(event, pid)
                }
                usleep(1_500)
            }
        }
    }
}
