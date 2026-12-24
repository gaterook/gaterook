import AppKit
import ApplicationServices

// Accessibility names no window number of its own. Without this function a window is found by its place.
private typealias WindowNumber = @convention(c) (AXUIElement, UnsafeMutablePointer<CGWindowID>) -> AXError
private let windowNumber = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "_AXUIElementGetWindow")
    .map { unsafeBitCast($0, to: WindowNumber.self) }

func attribute(_ element: AXUIElement, _ key: String) -> CFTypeRef? {
    var value: CFTypeRef?
    return AXUIElementCopyAttributeValue(element, key as CFString, &value) == .success ? value : nil
}
func elementAttribute(_ element: AXUIElement, _ key: String) -> AXUIElement? {
    guard let value = attribute(element, key), CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
    return (value as! AXUIElement)
}
func elements(_ element: AXUIElement, _ key: String) -> [AXUIElement] {
    (attribute(element, key) as? [AnyObject])?.filter { CFGetTypeID($0) == AXUIElementGetTypeID() }.map { $0 as! AXUIElement } ?? []
}
func settable(_ element: AXUIElement, _ key: String) -> Bool {
    var yes = DarwinBoolean(false)
    return AXUIElementIsAttributeSettable(element, key as CFString, &yes) == .success && yes.boolValue
}
func point(_ value: CFTypeRef?) -> CGPoint? {
    var point = CGPoint.zero
    guard let value, CFGetTypeID(value) == AXValueGetTypeID(), AXValueGetValue(value as! AXValue, .cgPoint, &point) else { return nil }
    return point
}
func size(_ value: CFTypeRef?) -> CGSize? {
    var size = CGSize.zero
    guard let value, CFGetTypeID(value) == AXValueGetTypeID(), AXValueGetValue(value as! AXValue, .cgSize, &size) else { return nil }
    return size
}
/// The place of an element in points from the top left of the first screen, like that of a window.
func frame(_ element: AXUIElement) -> CGRect? {
    guard let origin = point(attribute(element, kAXPositionAttribute)), let size = size(attribute(element, kAXSizeAttribute))
    else { return nil }
    return CGRect(origin: origin, size: size)
}
func application(_ pid: pid_t, patience: Float = 1.5) -> AXUIElement {
    let app = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(app, patience)
    return app
}

/// A window as the window server has it.
struct ServerWindow: Equatable {
    let id: CGWindowID
    let pid: pid_t
    let frame: CGRect
    let layer: Int
    let title: String
    let shown: Bool

    init?(_ info: [String: Any]) {
        guard let id = info[kCGWindowNumber as String] as? CGWindowID, let pid = info[kCGWindowOwnerPID as String] as? pid_t,
              let bounds = info[kCGWindowBounds as String] as? NSDictionary, let frame = CGRect(dictionaryRepresentation: bounds),
              let alpha = info[kCGWindowAlpha as String] as? Double, alpha > 0 else { return nil }
        self.id = id
        self.pid = pid
        self.frame = frame
        layer = info[kCGWindowLayer as String] as? Int ?? 0
        title = info[kCGWindowName as String] as? String ?? ""
        shown = info[kCGWindowIsOnscreen as String] as? Bool ?? false
    }
    /// From front to back.
    static func list(_ options: CGWindowListOption = [.optionAll]) -> [ServerWindow] {
        (CGWindowListCopyWindowInfo(options, kCGNullWindowID) as? [[String: Any]] ?? []).compactMap(ServerWindow.init)
    }
    static func onScreen() -> [ServerWindow] { list([.optionOnScreenOnly, .excludeDesktopElements]) }
    static func find(_ id: CGWindowID) -> ServerWindow? {
        (CGWindowListCopyWindowInfo([.optionIncludingWindow], id) as? [[String: Any]] ?? []).compactMap(ServerWindow.init).first { $0.id == id }
    }
}

func windowId(_ element: AXUIElement) -> CGWindowID? {
    var id: CGWindowID = 0
    if let windowNumber, windowNumber(element, &id) == .success, id != 0 { return id }
    var pid: pid_t = 0
    guard AXUIElementGetPid(element, &pid) == .success, let place = frame(element) else { return nil }
    let same = ServerWindow.list().filter { $0.pid == pid && $0.layer == 0 && $0.frame == place }
    return same.count == 1 ? same[0].id : nil
}

/// One window of an allowed app, as an agent reads about it.
struct AppWindow {
    let server: ServerWindow
    /// Nil when the app tells nothing about the window, for example while it is on another desktop.
    let element: AXUIElement?
    let title: String
    let main: Bool
    let minimized: Bool
    let hidden: Bool
    /// It is on another desktop of this Mac.
    var away: Bool { !server.shown && !minimized && !hidden }

    /// The windows of an app from front to back. Parts that only the app itself needs are left out.
    static func list(_ apps: [NSRunningApplication]) -> [AppWindow] {
        let pids = Set(apps.map(\.processIdentifier))
        let all = ServerWindow.list().filter { pids.contains($0.pid) }
        var found: [CGWindowID: (AXUIElement, Bool)] = [:]
        for app in apps {
            let ax = application(app.processIdentifier)
            let main = elementAttribute(ax, kAXMainWindowAttribute) ?? elementAttribute(ax, kAXFocusedWindowAttribute)
            for window in elements(ax, kAXWindowsAttribute) {
                guard let id = windowId(window) else { continue }
                found[id] = (window, main.map { CFEqual($0, window) } ?? false)
            }
            // The list leaves out windows on other desktops, but the main one can be there.
            if let main, let id = windowId(main), found[id] == nil { found[id] = (main, true) }
        }
        let hidden = Dictionary(uniqueKeysWithValues: apps.map { ($0.processIdentifier, $0.isHidden) })
        return all.compactMap { server in
            let known = found[server.id]
            guard known != nil || server.layer == 0 && !server.title.isEmpty && server.frame.width >= 80 && server.frame.height >= 60 else { return nil }
            let element = known?.0
            let title = element.flatMap { attribute($0, kAXTitleAttribute) as? String } ?? ""
            return AppWindow(server: server, element: element, title: plainLine(title.isEmpty ? server.title : title, limit: 120), main: known?.1 ?? false,
                             minimized: element.map { attribute($0, kAXMinimizedAttribute) as? Bool == true } ?? false,
                             hidden: hidden[server.pid] ?? false)
        }
    }

    /// Dialogs, popovers and menus that lie over this window. They have no entry of their own in the list.
    static func attached(to window: ServerWindow, among windows: [ServerWindow], independent: Set<CGWindowID>) -> [ServerWindow] {
        guard let at = windows.firstIndex(where: { $0.id == window.id }) else { return [] }
        let near = window.frame.insetBy(dx: -12, dy: -12)
        // The list goes from front to back, and a picture is drawn the other way round.
        return windows[..<at].filter {
            $0.pid == window.pid && !independent.contains($0.id) && $0.frame.intersects(near) && $0.frame.width > 4 && $0.frame.height > 4
        }.reversed()
    }
}

/// How the windows of the person lay before an action. Some apps bring a window to the front when something happens in it.
struct Desk {
    private let front: pid_t?
    /// The window that has the keyboard of the person.
    private let own: AXUIElement?
    private let order: [ServerWindow]
    private let started = ProcessInfo.processInfo.systemUptime

    init() {
        front = NSWorkspace.shared.frontmostApplication?.processIdentifier
        own = front.flatMap(Self.keyboard)
        order = Self.now()
    }

    private static func now() -> [ServerWindow] { ServerWindow.onScreen().filter { $0.layer == 0 } }
    private static func keyboard(_ pid: pid_t) -> AXUIElement? { elementAttribute(application(pid, patience: 0.4), kAXFocusedWindowAttribute) }

    /// Whether the person has clicked nowhere since then. A click can bring any window to the front, and that is their decision.
    var untouched: Bool { Person.sinceClick() > ProcessInfo.processInfo.systemUptime - started }

    /// The windows to raise again after an app has passed some of them, or covers them with a new one, from front to back.
    /// What lay over them comes along, because a raised window goes over everything else.
    static func passed(by pid: pid_t, before: [ServerWindow], now: [ServerWindow]) -> [ServerWindow] {
        func places(_ list: [ServerWindow]) -> [CGWindowID: Int] { Dictionary(list.enumerated().map { ($1.id, $0) }) { first, _ in first } }
        let was = places(before), at = places(now)
        let own = now.filter { $0.pid == pid }
        // A new window belongs beside the first one that the app had.
        let first = before.firstIndex { $0.pid == pid } ?? .max
        let last = before.lastIndex { other in
            guard other.pid != pid, let place = at[other.id] else { return false }
            return own.contains { at[$0.id]! < place && was[$0.id] ?? first > was[other.id]! && $0.frame.intersects(other.frame) }
        }
        return last.map { before[...$0].filter { $0.pid != pid && at[$0.id] != nil } } ?? []
    }

    /// Puts the windows of the person back over those of an app. Tells whether that app had taken the keyboard.
    @discardableResult
    func restore(over pid: pid_t, window: CGWindowID? = nil) -> Bool {
        guard untouched, let front else { return false }
        let took = front != pid && NSWorkspace.shared.frontmostApplication?.processIdentifier == pid
        if took { AXUIElementSetAttributeValue(application(front, patience: 0.4), kAXFrontmostAttribute as CFString, kCFBooleanTrue) }
        let id = own.flatMap(windowId), now = Self.keyboard(front)
        let same = own != nil && now != nil && CFEqual(now, own), typing = Person.sinceKey() < 0.5
        var moved = false
        // From back to front, so that they end up in the order that they had.
        for other in Self.passed(by: pid, before: order, now: Self.now()).prefix(12).reversed() {
            // In the app of the person a raised window takes the keyboard. So nothing moves there while they type, or when
            // they have gone on to another window of it.
            if other.pid == front, !same || typing && other.id != id { continue }
            let list = elements(application(other.pid, patience: 0.25), kAXWindowsAttribute)
            guard let element = list.first(where: { windowId($0) == other.id }) else { continue }
            AXUIElementPerformAction(element, kAXRaiseAction as CFString)
            if other.pid == front, other.id != id { moved = true }
        }
        // The agent works in another window of the same app. One that the person has opened meanwhile took a key.
        if front == pid, !same, let now { moved = windowId(now) == window || Person.sinceKey() > ProcessInfo.processInfo.systemUptime - started }
        if moved, let own { AXUIElementPerformAction(own, kAXRaiseAction as CFString) }
        return took
    }
}

/// How long ago the person used the keyboard and the mouse. Events that this program sends to one app do not count.
enum Person {
    static func sinceKey() -> Double { CGEventSource.secondsSinceLastEventType(.hidSystemState, eventType: .keyDown) }
    static func sinceClick() -> Double {
        min(CGEventSource.secondsSinceLastEventType(.hidSystemState, eventType: .leftMouseDown),
            CGEventSource.secondsSinceLastEventType(.hidSystemState, eventType: .leftMouseDragged),
            CGEventSource.secondsSinceLastEventType(.hidSystemState, eventType: .rightMouseDown))
    }
    static var locked: Bool {
        (CGSessionCopyCurrentDictionary() as? [String: Any])?["CGSSessionScreenIsLocked"] as? Bool == true
    }

    /// Lets the person finish. In their own app they come first, whatever they do there. Tells whether it had to wait.
    static func yield(_ pid: pid_t, job: Job) throws -> Bool {
        let until = ProcessInfo.processInfo.systemUptime + 8
        var waited = false
        while NSWorkspace.shared.frontmostApplication?.processIdentifier == pid, min(sinceKey(), sinceClick()) < 1.2 {
            guard ProcessInfo.processInfo.systemUptime < until else {
                throw Refusal("busy", "The developer is using this app right now. Nothing was done. Wait a moment, then try again.")
            }
            waited = true
            try job.pause(0.2)
        }
        return waited
    }

    /// An open menu takes the keyboard, so none opens while the person types.
    static func quiet(_ job: Job) throws {
        let until = ProcessInfo.processInfo.systemUptime + 8
        while sinceKey() < 2 {
            guard ProcessInfo.processInfo.systemUptime < until else {
                throw Refusal("busy", "The developer is typing, and an open menu would take the keyboard from them. Nothing was done. Try again in a moment.")
            }
            try job.pause(0.2)
        }
    }
}
