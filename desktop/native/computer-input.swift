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
        return Chord(code: CGKeyCode(written[key] ?? 0), flags: flags, text: shown)
    }
    private static let unknown = Refusal("invalid", "Unknown key. Use names such as return, tab, escape, down or cmd+s.")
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
        for (from, to) in zip(points, points.dropFirst()) {
            let steps = max(4, min(24, Int(hypot(to.x - from.x, to.y - from.y) / 12)))
            for step in 1...steps {
                let part = CGFloat(step) / CGFloat(steps)
                post(try event(.leftMouseDragged, at: CGPoint(x: from.x + (to.x - from.x) * part, y: from.y + (to.y - from.y) * part),
                               in: window, clicks: 1), window.pid)
                usleep(9_000)
            }
        }
        usleep(40_000)
    }

    /// Scrolls by points. A positive number leads toward the end.
    static func scroll(_ point: CGPoint, dx: Double, dy: Double, in window: ServerWindow, job: Job) throws {
        let steps = max(1, min(40, Int(max(abs(dx), abs(dy)) / 60)))
        for _ in 0..<steps {
            try job.check()
            let wheel = try event(.mouseMoved, at: point, in: window, clicks: 0)
            wheel.type = .scrollWheel
            wheel.setIntegerValueField(.scrollWheelEventIsContinuous, value: 1)
            for (points, lines, fixed, amount) in [
                (CGEventField.scrollWheelEventPointDeltaAxis1, CGEventField.scrollWheelEventDeltaAxis1, CGEventField.scrollWheelEventFixedPtDeltaAxis1, -dy),
                (CGEventField.scrollWheelEventPointDeltaAxis2, CGEventField.scrollWheelEventDeltaAxis2, CGEventField.scrollWheelEventFixedPtDeltaAxis2, -dx),
            ] {
                let part = amount / Double(steps)
                wheel.setIntegerValueField(points, value: Int64(part.rounded()))
                wheel.setIntegerValueField(lines, value: Int64((part / 10).rounded()))
                wheel.setDoubleValueField(fixed, value: part / 10)
            }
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
    static func type(_ text: String, web: Bool, pid: pid_t, job: Job) throws {
        let line = Chord(code: CGKeyCode(kVK_Return), flags: web ? .maskShift : .maskAlternate, text: nil)
        for character in text {
            try job.check()
            if character.isNewline {
                try press(line, pid: pid)
                continue
            }
            if character == "\t" {
                try press(Chord(code: CGKeyCode(kVK_Tab), flags: [], text: nil), pid: pid)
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
