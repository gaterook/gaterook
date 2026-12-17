import AppKit
import ApplicationServices

// The parent passes one fixed action and run id. Window identity never crosses the process boundary.
enum Action: String {
    case focus, left, right, maximize, screenshot
    case listButtons = "list_buttons", pressButton = "press_button"
    var usesButtons: Bool { self == .listButtons || self == .pressButton }
}

enum Failure: Int32, Error {
    case denied = 1, permission, gone, empty, unsupported, cancelled, invalid, buttonUnavailable, protected
}

struct RequestBody {
    let instance: String
    let button: String?
    let deadlineMs: Double
    let expires: TimeInterval

    init(_ bytes: Data, action: Action) throws {
        guard bytes.count <= 4096, let fields = try? JSONSerialization.jsonObject(with: bytes) as? [String: Any],
              Set(fields.keys).isSubset(of: ["instance", "taskLabel", "button", "expiresAtMs"]),
              let instance = fields["instance"] as? String, instance.utf8.count == 64,
              instance.range(of: #"\A[a-f0-9]{64}\z"#, options: .regularExpression) != nil,
              let until = fields["expiresAtMs"] as? NSNumber, CFGetTypeID(until) != CFBooleanGetTypeID(),
              until.doubleValue.isFinite else { throw Failure.invalid }
        if let value = fields["taskLabel"] {
            guard let label = value as? String, label.utf8.count <= 120,
                  label.range(of: #"\A[A-Za-z0-9_./#:-]+\z"#, options: .regularExpression) != nil
            else { throw Failure.invalid }
        }
        self.instance = instance
        deadlineMs = until.doubleValue
        let ttl = deadlineMs / 1000 - Date().timeIntervalSince1970
        guard ttl > 0 else { throw Failure.cancelled }
        expires = ProcessInfo.processInfo.systemUptime + min(ttl, 110)
        button = fields["button"] as? String
        guard action == .pressButton ? button.map(plainButtonName) == true : fields["button"] == nil else {
            throw Failure.invalid
        }
    }
}

struct Request {
    let action: Action
    let parent: pid_t
    let body: RequestBody
    var instance: String { body.instance }
    var button: String? { body.button }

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
        body = try RequestBody(bytes, action: action)
        self.action = action
        parent = pid
    }

    func check() throws {
        guard getppid() == parent, ProcessInfo.processInfo.systemUptime < body.expires,
              Date().timeIntervalSince1970 * 1000 < body.deadlineMs else { throw Failure.cancelled }
    }
}

func attribute(_ element: AXUIElement, _ key: String) -> CFTypeRef? {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, key as CFString, &value) == .success else { return nil }
    return value
}

// Missing optional AX attributes are normal. A timeout or malformed reply is not evidence that
// a field is safe or that a modal has gone away.
func checkedAttribute<T>(_ element: AXUIElement, _ key: String, as type: T.Type) throws -> T? {
    var raw: CFTypeRef?
    let result = AXUIElementCopyAttributeValue(element, key as CFString, &raw)
    if result == .attributeUnsupported || result == .noValue { return nil }
    guard result == .success, let value = raw as? T else { throw Failure.protected }
    return value
}

// Resolve only within the approved app. A focused dialog or missing focused window must never
// redirect an action to a document underneath it.
struct Window {
    let target: TaskApplication
    let appElement: AXUIElement
    let element: AXUIElement
    var app: NSRunningApplication { target.app }

    private static func selected(_ ax: AXUIElement, pid: pid_t) throws -> AXUIElement {
        var count = 0
        var raw: CFArray?
        let key = kAXWindowsAttribute as CFString
        guard AXUIElementGetAttributeValueCount(ax, key, &count) == .success, (1...100).contains(count),
              AXUIElementCopyAttributeValues(ax, key, 0, count, &raw) == .success,
              let windows = raw as? [AXUIElement], windows.count == count else { throw Failure.empty }
        var preferred: AXUIElement?
        for key in [kAXFocusedWindowAttribute, kAXMainWindowAttribute] {
            var value: CFTypeRef?
            let result = AXUIElementCopyAttributeValue(ax, key as CFString, &value)
            if result == .noValue || result == .attributeUnsupported { continue }
            guard result == .success, let value, CFGetTypeID(value) == AXUIElementGetTypeID()
            else { throw Failure.gone }
            preferred = (value as! AXUIElement)
            break
        }
        let choices = try windows.filter { candidate in
            AXUIElementSetMessagingTimeout(candidate, 0.3)
            var owner: pid_t = 0
            guard AXUIElementGetPid(candidate, &owner) == .success, owner == pid,
                  try checkedAttribute(candidate, kAXModalAttribute, as: Bool.self) != true else { throw Failure.protected }
            if let preferred, !CFEqual(candidate, preferred) { return false }
            guard attribute(candidate, kAXMinimizedAttribute) as? Bool == false else { return false }
            guard attribute(candidate, kAXRoleAttribute) as? String == kAXWindowRole,
                  attribute(candidate, kAXSubroleAttribute) as? String == kAXStandardWindowSubrole,
                  try checkedAttribute(candidate, "AXProtectedContent", as: Bool.self) != true else { throw Failure.protected }
            return true
        }
        guard choices.count == 1 else { throw Failure.empty }
        return choices[0]
    }

    init(_ target: TaskApplication, request: Request) throws {
        try target.check(request)
        guard AXIsProcessTrusted() else { throw Failure.permission }
        self.target = target
        let ax = AXUIElementCreateApplication(target.app.processIdentifier)
        AXUIElementSetMessagingTimeout(ax, 0.3)
        appElement = ax
        element = try Self.selected(ax, pid: target.app.processIdentifier)
    }

    func check(_ request: Request) throws {
        try request.check()
        guard AXIsProcessTrusted() else { throw Failure.permission }
        guard CFEqual(try Self.selected(appElement, pid: app.processIdentifier), element) else { throw Failure.gone }
        try target.check(request)
    }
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
    let target = try TaskApplication.resolve(request)
    if request.action == .screenshot {
        let jpeg = try await CaptureWindow.screenshot(target, request: request)
        try target.check(request)
        guard CGPreflightScreenCaptureAccess() else { throw Failure.permission }
        FileHandle.standardOutput.write(jpeg)
        return
    }
    // A revoked permission never triggers another prompt mid-action.
    let window = try Window(target, request: request)
    try apply(request, to: window)
    try target.check(request)
    guard AXIsProcessTrusted() else { throw Failure.permission }
}

func apply(_ request: Request, to window: Window) throws {
    if request.action.usesButtons {
        try actOnButtons(request, window)
        return
    }
    try inspectWindow(request, window)
    try window.check(request)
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
        // Activation can finish asynchronously. Only acknowledge the exact window resolved for this request.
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

#if !GATEROOK_WINDOW_TEST
@main
private struct WindowMain {
    @MainActor
    static func setup(_ args: [String]) throws {
        guard ["--apps", "--enable", "--review", "--permissions", "--screen-access", "--control-access", "--task-screen", "--task-control"].contains(args[1]),
              let pid = pid_t(args[2]), pid > 1, trustedWindowCaller(pid),
              let bundle = NSRunningApplication(processIdentifier: pid)?.bundleURL else { throw Failure.invalid }
        if args[1] == "--apps" {
            let data = try JSONEncoder().encode(TaskApplication.running(parent: pid).map(\.grant))
            guard trustedWindowCaller(pid) else { throw Failure.invalid }
            FileHandle.standardOutput.write(data)
            return
        }
        if args[1] == "--permissions" {
            FileHandle.standardOutput.write(Data([MacGrants().status]))
            return
        }
        if args[1] == "--screen-access" || args[1] == "--control-access" {
            let granted = args[1] == "--screen-access" ? CGPreflightScreenCaptureAccess() : AXIsProcessTrusted()
            guard granted else { throw Failure.permission }
            return
        }
        let task: MacPermission? = args[1] == "--task-control" ? .control : (args[1] == "--task-screen" ? .screen : nil)
        let grants = MacGrants()
        if args[1] == "--enable" && grants.complete { return }
        _ = NSApplication.shared
        NSApp.setActivationPolicy(.accessory)
        NSApp.finishLaunching()
        guard PermissionPanel(bundle: bundle, grants: grants, task: task).run() else { throw Failure.denied }
        // Main verifies the requested permission in a fresh helper after Continue. An action
        // still checks its own permission here before touching a window or sharing its image.
        guard trustedWindowCaller(pid) else { throw Failure.invalid }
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
#endif
