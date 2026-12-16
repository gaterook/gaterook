import AppKit
import ApplicationServices

// The parent passes one fixed action and run id. Window identity never crosses the process boundary.
enum Action: String {
    case focus, left, right, maximize, screenshot
    case listButtons = "list_buttons", pressButton = "press_button"
    var usesButtons: Bool { self == .listButtons || self == .pressButton }
    var description: String {
        switch self {
        case .focus: return "bring the chosen window to the front"
        case .left: return "move the chosen window to the left half of its screen"
        case .right: return "move the chosen window to the right half of its screen"
        case .maximize: return "expand the chosen window to its screen's available space"
        case .screenshot: return "share a screenshot of one display"
        case .listButtons: return "send the visible button names in the chosen window to the task agent and its model provider"
        case .pressButton: return "press one button in the chosen window"
        }
    }
}

enum Failure: Int32, Error {
    case denied = 1, permission, gone, empty, unsupported, cancelled, invalid, buttonUnavailable, protected
}

struct Request {
    let run: String
    let action: Action
    let parent: pid_t
    let button: String?
    let expires: TimeInterval
    let deadlineMs: Double

    init(_ args: [String]) throws {
        guard args.count == 4, args[1].utf8.count == 15,
              args[1].range(of: #"^dr_[a-z0-9]{12}$"#, options: .regularExpression) != nil,
              let action = Action(rawValue: args[2]), let pid = pid_t(args[3]), pid > 1, pid == getppid(),
              trustedWindowCaller(pid) else { throw Failure.invalid }
        var bytes = Data()
        while let chunk = try FileHandle.standardInput.read(upToCount: 4097 - bytes.count), !chunk.isEmpty {
            bytes.append(chunk)
            guard bytes.count <= 4096 else { throw Failure.invalid }
        }
        guard let fields = try? JSONSerialization.jsonObject(with: bytes) as? [String: Any],
              Set(fields.keys).isSubset(of: ["taskLabel", "button", "expiresAtMs"]),
              let until = fields["expiresAtMs"] as? NSNumber, CFGetTypeID(until) != CFBooleanGetTypeID(),
              until.doubleValue.isFinite else { throw Failure.invalid }
        deadlineMs = until.doubleValue
        let ttl = deadlineMs / 1000 - Date().timeIntervalSince1970
        guard ttl > 0 else { throw Failure.cancelled }
        expires = ProcessInfo.processInfo.systemUptime + min(ttl, 110)
        if let key = fields["taskLabel"] as? String, key != args[1], key.utf8.count <= 120,
           key.range(of: #"\A[A-Za-z0-9_./#:-]+\z"#, options: .regularExpression) != nil {
            run = key + " (" + args[1] + ")"
        } else {
            run = args[1]
        }
        button = fields["button"] as? String
        guard action == .pressButton ? button.map(plainButtonName) == true : fields["button"] == nil else {
            throw Failure.invalid
        }
        self.action = action
        parent = pid
    }

    func check() throws {
        guard getppid() == parent, ProcessInfo.processInfo.systemUptime < expires,
              Date().timeIntervalSince1970 * 1000 < deadlineMs else { throw Failure.cancelled }
    }
}

func attribute(_ element: AXUIElement, _ key: String) -> CFTypeRef? {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, key as CFString, &value) == .success else { return nil }
    return value
}

private func appWindows(_ app: AXUIElement) -> [AXUIElement] {
    var result: CFArray?
    guard AXUIElementCopyAttributeValues(app, kAXWindowsAttribute as CFString, 0, 100, &result) == .success
    else { return [] }
    return result as? [AXUIElement] ?? []
}

private func allowedApp(_ app: NSRunningApplication, _ parent: pid_t) -> Bool {
    guard !app.isTerminated, !app.isHidden, app.activationPolicy == .regular,
          app.processIdentifier != parent, let id = app.bundleIdentifier else { return false }
    return id != "ai.msrv.gaterook.desktop" && !id.hasPrefix("ai.msrv.gaterook.desktop.")
}

private func eligible(_ window: AXUIElement, pid: pid_t) -> Bool {
    var owner: pid_t = 0
    return AXUIElementGetPid(window, &owner) == .success && owner == pid
        && attribute(window, kAXSubroleAttribute) as? String == kAXStandardWindowSubrole
        && attribute(window, kAXMinimizedAttribute) as? Bool == false
}

// Only the chooser sees these strings. Keep app-controlled titles on one line in the native menu.
private func label(_ raw: String?) -> String {
    let clean = (raw ?? "").unicodeScalars.filter {
        $0.properties.generalCategory != .format && !CharacterSet.controlCharacters.contains($0)
            && !CharacterSet.newlines.contains($0)
    }
    return String(String(clean).prefix(100)).trimmingCharacters(in: .whitespaces)
}

struct Window {
    let app: NSRunningApplication
    let appElement: AXUIElement
    let element: AXUIElement
    let title: String

    func check(_ request: Request) throws {
        try request.check()
        guard AXIsProcessTrusted() else { throw Failure.permission }
        guard allowedApp(app, request.parent), eligible(element, pid: app.processIdentifier),
              appWindows(appElement).contains(where: { CFEqual($0, element) })
        else { throw Failure.gone }
    }
}

private func choose(_ request: Request) throws -> (Window, AXUIElement?) {
    var windows: [Window] = []
    for app in NSWorkspace.shared.runningApplications where allowedApp(app, request.parent) {
        if request.action.usesButtons && !buttonApp(app) { continue }
        try request.check()
        let ax = AXUIElementCreateApplication(app.processIdentifier)
        AXUIElementSetMessagingTimeout(ax, 0.3)
        for element in appWindows(ax) {
            try request.check()
            AXUIElementSetMessagingTimeout(element, 0.3)
            guard eligible(element, pid: app.processIdentifier) else { continue }
            let name = label(app.localizedName ?? app.bundleIdentifier)
            let title = label(attribute(element, kAXTitleAttribute) as? String)
            windows.append(Window(app: app, appElement: ax, element: element,
                                  title: name + " — " + (title.isEmpty ? "Untitled window" : title)))
        }
    }
    try request.check()
    // Two documents can have the same menu label. Include position in that case, and omit any choices
    // that the person still could not distinguish. The selection retains the original AX object.
    let titles = Dictionary(grouping: windows, by: { $0.title })
    let choices = windows.map { window -> (Window, String) in
        guard titles[window.title]?.count ?? 0 > 1, let frame = bounds(window.element) else {
            return (window, window.title)
        }
        return (window, window.title + " (" + String(format: "%.0f, %.0f", frame.minX, frame.minY) + ")")
    }
    let labels = Dictionary(grouping: choices, by: { $0.1 })
    let distinct = choices.filter { labels[$0.1]?.count == 1 }
    guard !distinct.isEmpty else { throw Failure.empty }
    let picker = WindowPicker(request: request, choices: distinct)
    return try picker.pick()

}

func bounds(_ element: AXUIElement) -> CGRect? {
    guard let origin = attribute(element, kAXPositionAttribute), CFGetTypeID(origin) == AXValueGetTypeID(),
          let size = attribute(element, kAXSizeAttribute), CFGetTypeID(size) == AXValueGetTypeID() else { return nil }
    var point = CGPoint.zero
    var dimensions = CGSize.zero
    guard AXValueGetValue(origin as! AXValue, .cgPoint, &point),
          AXValueGetValue(size as! AXValue, .cgSize, &dimensions) else { return nil }
    return CGRect(origin: point, size: dimensions)
}

private func layout(_ action: Action, for current: CGRect) throws -> CGRect {
    let screens = NSScreen.screens
    guard let top = screens.first?.frame.maxY else { throw Failure.unsupported }
    // AX measures down from the primary display's top. AppKit measures up from its bottom.
    func axFrame(_ frame: CGRect) -> CGRect {
        CGRect(x: frame.minX, y: top - frame.maxY, width: frame.width, height: frame.height)
    }
    func overlap(_ screen: NSScreen) -> CGFloat {
        let intersection = current.intersection(axFrame(screen.frame))
        return intersection.isNull ? 0 : intersection.width * intersection.height
    }
    guard let screen = screens.max(by: { overlap($0) < overlap($1) }), overlap(screen) > 0 else {
        throw Failure.unsupported
    }
    let frame = axFrame(screen.visibleFrame)
    if action == .maximize { return frame }
    let left = floor(frame.width / 2)
    return action == .left ? CGRect(x: frame.minX, y: frame.minY, width: left, height: frame.height)
        : CGRect(x: frame.minX + left, y: frame.minY, width: frame.width - left, height: frame.height)
}

private func settable(_ key: String, on element: AXUIElement) -> Bool {
    var yes = DarwinBoolean(false)
    return AXUIElementIsAttributeSettable(element, key as CFString, &yes) == .success && yes.boolValue
}

private func setFrame(_ frame: CGRect, on window: Window, request: Request) throws {
    var point = frame.origin
    var size = frame.size
    guard let position = AXValueCreate(.cgPoint, &point), let dimensions = AXValueCreate(.cgSize, &size)
    else { throw Failure.unsupported }
    try window.check(request)
    guard AXUIElementSetAttributeValue(window.element, kAXPositionAttribute as CFString, position) == .success
    else { throw Failure.unsupported }
    try window.check(request)
    guard AXUIElementSetAttributeValue(window.element, kAXSizeAttribute as CFString, dimensions) == .success
    else { throw Failure.unsupported }
    try window.check(request)
    guard AXUIElementSetAttributeValue(window.element, kAXPositionAttribute as CFString, position) == .success
    else { throw Failure.unsupported }
}

@MainActor
private func perform(_ request: Request) async throws {
    _ = NSApplication.shared
    NSApp.setActivationPolicy(.accessory)
    NSApp.finishLaunching()
    try request.check()
    if request.action == .screenshot {
        func check() throws {
            try request.check()
            guard trustedWindowCaller(request.parent) else { throw Failure.invalid }
            guard CGPreflightScreenCaptureAccess() else { throw Failure.permission }
        }
        try check()
        guard let display = try TaskDisplay.choose(for: request.run) else { throw Failure.denied }
        let jpeg = try await display.screenshot(check: check)
        try check()
        FileHandle.standardOutput.write(jpeg)
        return
    }
    if !AXIsProcessTrusted() {
        let alert = NSAlert()
        alert.messageText = "Allow GateRook to request Accessibility access?"
        alert.informativeText = "Task " + request.run + " wants to " + request.action.description
            + ". macOS requires Accessibility access to use windows and their controls."
        alert.addButton(withTitle: "Cancel")
        alert.addButton(withTitle: "Request permission")
        NSApp.activate(ignoringOtherApps: true)
        guard alert.runModal() == .alertSecondButtonReturn else { throw Failure.denied }
        try request.check()
        guard trustedWindowCaller(request.parent) else { throw Failure.invalid }
        _ = AXIsProcessTrustedWithOptions([kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true]
            as CFDictionary)
        throw Failure.permission
    }
    let (window, button) = try choose(request)
    try apply(request, to: window, button: button)
}

func apply(_ request: Request, to window: Window, button: AXUIElement? = nil) throws {
    try window.check(request)
    guard trustedWindowCaller(request.parent) else { throw Failure.invalid }
    if request.action.usesButtons {
        try actOnButtons(request, window, button)
        return
    }
    if request.action == .focus {
        let activated: Bool
        if #available(macOS 14.0, *) {
            NSApp.yieldActivation(to: window.app)
            activated = window.app.activate(from: NSRunningApplication.current, options: [])
        } else {
            activated = window.app.activate(options: [.activateIgnoringOtherApps])
        }
        guard activated else { throw Failure.unsupported }
        try window.check(request)
        guard AXUIElementPerformAction(window.element, kAXRaiseAction as CFString) == .success else {
            throw Failure.unsupported
        }
        // Activation can finish asynchronously. Only acknowledge the exact window the person picked.
        for _ in 0..<10 {
            try window.check(request)
            if NSWorkspace.shared.frontmostApplication?.processIdentifier == window.app.processIdentifier,
               let focused = attribute(window.appElement, kAXFocusedWindowAttribute), CFEqual(focused, window.element) {
                return
            }
            RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.04))
        }
        throw Failure.unsupported
    }
    guard attribute(window.element, "AXFullScreen") as? Bool != true,
          settable(kAXPositionAttribute, on: window.element), settable(kAXSizeAttribute, on: window.element),
          let before = bounds(window.element) else { throw Failure.unsupported }
    let target = try layout(request.action, for: before)
    do {
        try setFrame(target, on: window, request: request)
        guard let actual = bounds(window.element), abs(actual.minX - target.minX) <= 2,
              abs(actual.minY - target.minY) <= 2, abs(actual.width - target.width) <= 2,
              abs(actual.height - target.height) <= 2 else { throw Failure.unsupported }
    } catch {
        // Apps may clamp sizes or refuse the second write. Restore only while this same window is still authorized.
        try? setFrame(before, on: window, request: request)
        throw error
    }
}

@main
private struct WindowMain {
    @MainActor
    static func setup(_ args: [String]) throws {
        guard ["--enable", "--review", "--screen-access"].contains(args[1]),
              let pid = pid_t(args[2]), pid > 1, trustedWindowCaller(pid),
              let bundle = NSRunningApplication(processIdentifier: pid)?.bundleURL else { throw Failure.invalid }
        if args[1] == "--screen-access" {
            guard CGPreflightScreenCaptureAccess() else { throw Failure.permission }
            return
        }
        let grants = MacGrants()
        if args[1] == "--enable" && grants.complete { return }
        _ = NSApplication.shared
        NSApp.setActivationPolicy(.accessory)
        NSApp.finishLaunching()
        guard PermissionPanel(bundle: bundle, grants: grants).run() else { throw Failure.denied }
        guard trustedWindowCaller(pid), CGPreflightScreenCaptureAccess() else { throw Failure.permission }
    }

    static func main() async {
        do {
            let args = CommandLine.arguments
            if args.count == 3 { try setup(args) }
            else { try await perform(Request(args)) }
        }
        catch let failure as Failure { exit(failure.rawValue) }
        catch { exit(Failure.unsupported.rawValue) }
    }
}
