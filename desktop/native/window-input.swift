import AppKit
import ApplicationServices
import Carbon.HIToolbox

// Accessibility and Core Graphics both use points measured from the primary display's top left.
func inputPoint(_ point: CGPoint, in frame: CGRect) -> CGPoint {
    func axis(_ cell: CGFloat, _ length: CGFloat) -> CGFloat {
        let inset = min(0.5, length / 2)
        return min(length - inset, max(inset, (cell + 0.5) * length / 1000))
    }
    return CGPoint(x: frame.minX + axis(point.x, frame.width), y: frame.minY + axis(point.y, frame.height))
}

struct PointerStep {
    let type: CGEventType
    let point: CGPoint
    let clicks: Int64
    let lines: Int32

    init(_ type: CGEventType, _ point: CGPoint, clicks: Int64 = 0, lines: Int32 = 0) {
        self.type = type
        self.point = point
        self.clicks = clicks
        self.lines = lines
    }

    static func plan(_ input: WindowInput, in frame: CGRect) throws -> [PointerStep] {
        guard case let .mouse(action, start, end, delta) = input else { throw Failure.invalid }
        let p = inputPoint(start, in: frame)
        switch action {
        case .mouseMove: return [PointerStep(.mouseMoved, p)]
        case .click, .doubleClick:
            return (1...Int64(action == .click ? 1 : 2)).flatMap { n in
                [PointerStep(.leftMouseDown, p, clicks: n), PointerStep(.leftMouseUp, p, clicks: n)]
            }
        case .scroll:
            guard let delta, (-10...10).contains(delta), delta != 0 else { throw Failure.invalid }
            return [PointerStep(.scrollWheel, p, lines: Int32(-delta))]
        case .drag:
            guard let end else { throw Failure.invalid }
            let q = inputPoint(end, in: frame)
            guard p != q else { throw Failure.invalid }
            var path = [PointerStep(.leftMouseDown, p, clicks: 1)]
            for i in 1...12 {
                let t = CGFloat(i) / 12
                let at = i == 12 ? q : CGPoint(x: p.x + (q.x - p.x) * t, y: p.y + (q.y - p.y) * t)
                path.append(PointerStep(.leftMouseDragged, at, clicks: 1))
            }
            path.append(PointerStep(.leftMouseUp, q, clicks: 1))
            return path
        default: throw Failure.invalid
        }
    }

    @MainActor
    func event(in window: CaptureWindow) throws -> CGEvent {
        guard window.frame.contains(point), window.id != kCGNullWindowID,
              let top = NSScreen.screens.first?.frame.maxY,
              let kind = NSEvent.EventType(rawValue: UInt(type.rawValue)) else { throw Failure.invalid }
        // A PID alone doesn't route a mouse event to an AppKit window. Carry the
        // actual window number and its top-left offset in the event. AppKit flips
        // the y axis when it bridges an event for a window outside this process.
        let offset = CGPoint(x: point.x - window.frame.minX, y: point.y - window.frame.minY)
        let position = CGPoint(x: offset.x, y: top - offset.y)
        guard let mouse = NSEvent.mouseEvent(with: type == .scrollWheel ? .mouseMoved : kind,
                                             location: position, modifierFlags: [],
                                             timestamp: ProcessInfo.processInfo.systemUptime,
                                             windowNumber: Int(window.id), context: nil,
                                             eventNumber: Int(clicks), clickCount: Int(clicks),
                                             pressure: type == .leftMouseDown || type == .leftMouseDragged ? 1 : 0),
              let event = mouse.cgEvent,
              abs(event.location.x - offset.x) < 0.01, abs(event.location.y - offset.y) < 0.01
        else { throw Failure.unsupported }
        if type == .scrollWheel {
            // Retain the same native window assignment when building a line wheel event.
            event.type = .scrollWheel
            event.setIntegerValueField(.scrollWheelEventDeltaAxis1, value: Int64(lines))
        } else {
            event.setIntegerValueField(.mouseEventWindowUnderMousePointer, value: Int64(window.id))
            event.setIntegerValueField(.mouseEventWindowUnderMousePointerThatCanHandleThisEvent, value: Int64(window.id))
        }
        guard event.type == type, NSEvent(cgEvent: event)?.windowNumber == Int(window.id) else { throw Failure.unsupported }
        return event
    }
}

// Check the window that would receive a click. Comparing rectangles alone
// incorrectly blocks input under click-through overlays. Inspect the whole
// drag before pressing, then hit-test each real event again during dispatch.
func clearInputPath(_ path: [CGPoint], window: CaptureWindow, hit: (CGPoint) -> CGWindowID?) -> Bool {
    guard let first = path.first, path.allSatisfy(window.frame.contains), hit(first) == window.id else { return false }
    var previous = first
    var remaining = 8192
    for point in path.dropFirst() where point != previous {
        let dx = point.x - previous.x, dy = point.y - previous.y
        guard let count = Int(exactly: ceil(max(abs(dx), abs(dy)))), count > 0, count <= remaining else { return false }
        remaining -= count
        for i in 1...count {
            let t = CGFloat(i) / CGFloat(count)
            let p = i == count ? point : CGPoint(x: previous.x + t * dx, y: previous.y + t * dy)
            if hit(p) != window.id { return false }
        }
        previous = point
    }
    return true
}

@MainActor
private func inputWindow(at point: CGPoint) -> CGWindowID? {
    guard let top = NSScreen.screens.first?.frame.maxY else { return nil }
    let screenPoint = CGPoint(x: point.x, y: top - point.y)
    guard NSScreen.screens.contains(where: { $0.frame.contains(screenPoint) }) else { return nil }
    return CGWindowID(exactly: NSWindow.windowNumber(at: screenPoint, belowWindowWithWindowNumber: 0))
}

private func inputElement(_ element: AXUIElement, _ key: String) throws -> AXUIElement {
    guard let value = attribute(element, key), CFGetTypeID(value) == AXUIElementGetTypeID()
    else { throw Failure.gone }
    return value as! AXUIElement
}

func allowedInputNode(role: String, subrole: String?, enabled: Bool?, modal: Bool, protected: Bool) -> Bool {
    guard safeElement(role: role, subrole: subrole, modal: modal, protected: protected), enabled != false,
          !["AXWebArea", kAXWindowRole, kAXUnknownRole, kAXGrowAreaRole,
            kAXMenuRole, kAXMenuItemRole, kAXMenuBarRole, kAXMenuBarItemRole].contains(role)
    else { return false }
    return ![kAXCloseButtonSubrole, kAXMinimizeButtonSubrole, kAXZoomButtonSubrole,
             kAXFullScreenButtonSubrole].contains(subrole ?? "")
}

// Both hit tests must identify the same leaf in the selected window. Walk its parents
// as a web view can expose a native-looking text field or button below AXWebArea.
private func inputHit(_ point: CGPoint, window: Window, containing field: AXUIElement? = nil) throws -> AXUIElement {
    var display: CGDirectDisplayID = 0
    var count: UInt32 = 0
    guard CGGetDisplaysWithPoint(point, 1, &display, &count) == .success, count > 0 else { throw Failure.gone }
    let system = AXUIElementCreateSystemWide()
    var appHit: AXUIElement?
    var globalHit: AXUIElement?
    guard AXUIElementCopyElementAtPosition(window.appElement, Float(point.x), Float(point.y), &appHit) == .success,
          AXUIElementCopyElementAtPosition(system, Float(point.x), Float(point.y), &globalHit) == .success,
          let leaf = appHit, let globalHit, CFEqual(leaf, globalHit),
          CFEqual(try inputElement(leaf, kAXWindowAttribute), window.element) else { throw Failure.gone }
    var node = leaf
    var found = field == nil
    for _ in 0..<32 {
        if CFEqual(node, window.element) && found && !CFEqual(leaf, window.element) { return leaf }
        var pid: pid_t = -1
        guard AXUIElementGetPid(node, &pid) == .success, pid == window.app.processIdentifier,
              let role = attribute(node, kAXRoleAttribute) as? String,
              try allowedInputNode(role: role, subrole: checkedAttribute(node, kAXSubroleAttribute, as: String.self),
                                   enabled: checkedAttribute(node, kAXEnabledAttribute, as: Bool.self),
                                   modal: checkedAttribute(node, kAXModalAttribute, as: Bool.self) == true,
                                   protected: checkedAttribute(node, "AXProtectedContent", as: Bool.self) == true)
        else { throw Failure.protected }
        if let field, CFEqual(node, field) { found = true }
        node = try inputElement(node, kAXParentAttribute)
    }
    throw Failure.protected
}

struct EditSelection: Equatable {
    let role: String
    let subrole: String?
    let location: Int
    let length: Int
    let count: Int
    let key: String

    init(role: String, subrole: String?, range: CFRange, count: Int, selectedWritable: Bool, valueWritable: Bool) throws {
        guard role == kAXTextAreaRole || role == kAXTextFieldRole,
              subrole == nil || subrole == kAXSearchFieldSubrole,
              range.location >= 0, range.length >= 0, range.location <= count, range.length <= count - range.location
        else { throw Failure.protected }
        self.role = role
        self.subrole = subrole
        self.location = range.location
        self.length = range.length
        self.count = count
        if selectedWritable {
            key = kAXSelectedTextAttribute
        } else if role == kAXTextFieldRole && count == 0 && valueWritable {
            key = kAXValueAttribute
        } else { throw Failure.unsupported }
    }

    init(_ field: AXUIElement) throws {
        func writable(_ key: String) -> Bool {
            var result = DarwinBoolean(false)
            return AXUIElementIsAttributeSettable(field, key as CFString, &result) == .success && result.boolValue
        }
        // Inspect only selection metadata. Never fetch AXValue or AXSelectedText.
        let selected = writable(kAXSelectedTextAttribute)
        let whole = writable(kAXValueAttribute)
        let subrole = try checkedAttribute(field, kAXSubroleAttribute, as: String.self)
        if let ranges = try checkedAttribute(field, kAXSelectedTextRangesAttribute, as: [Any].self),
           ranges.count != 1 { throw Failure.protected }
        var range = CFRange()
        guard attribute(field, kAXEnabledAttribute) as? Bool == true,
              attribute(field, kAXFocusedAttribute) as? Bool == true,
              let role = attribute(field, kAXRoleAttribute) as? String,
              let raw = attribute(field, kAXSelectedTextRangeAttribute), CFGetTypeID(raw) == AXValueGetTypeID(),
              AXValueGetValue(raw as! AXValue, .cfRange, &range),
              let number = attribute(field, kAXNumberOfCharactersAttribute), CFGetTypeID(number) == CFNumberGetTypeID(),
              let count = number as? Int else { throw Failure.protected }
        try self.init(role: role, subrole: subrole, range: range, count: count, selectedWritable: selected,
                      valueWritable: whole)
    }
}

@MainActor
struct InputTarget {
    private let request: Request
    private let window: Window
    private let source: CaptureWindow
    private let steps: [PointerStep]
    private let hits: [AXUIElement]
    private let field: AXUIElement?
    private let selection: EditSelection?
    let fieldFrame: CGRect?
    var frame: CGRect { source.frame }
    var replacementLength: Int { selection?.length ?? 0 }

    init(_ request: Request, _ window: Window) throws {
        guard let input = request.body.input, let token = request.body.windowToken,
              window.target.grant.identity != nil else { throw Failure.invalid }
        try inspectWindow(request, window)
        guard let area = bounds(window.element) else { throw Failure.gone }
        source = try CaptureWindow.resolve(CaptureWindow.visible(), owner: window.app.processIdentifier, focused: area)
        guard source.token(run: request.run, instance: request.instance) == token else { throw Failure.gone }
        self.request = request
        self.window = window
        switch input {
        case .mouse:
            field = nil
            selection = nil
            fieldFrame = nil
            steps = try PointerStep.plan(input, in: area)
            hits = try steps.map { try inputHit($0.point, window: window) }
        case .text:
            let focus = try inputElement(window.appElement, kAXFocusedUIElementAttribute)
            guard let rect = bounds(focus) else { throw Failure.protected }
            let visible = rect.intersection(area)
            guard !visible.isEmpty else { throw Failure.protected }
            field = focus
            fieldFrame = visible
            selection = try EditSelection(focus)
            steps = []
            hits = [try inputHit(CGPoint(x: visible.midX, y: visible.midY), window: window, containing: focus)]
        }
        try check()
    }

    private func check() throws {
        try window.check(request)
        let path = fieldFrame.map { [CGPoint(x: $0.midX, y: $0.midY)] } ?? steps.map(\.point)
        guard clearInputPath(path, window: source, hit: inputWindow) else { throw Failure.gone }
        try live()
    }

    private func live() throws {
        guard !window.app.isTerminated, !window.app.isHidden,
              NSWorkspace.shared.frontmostApplication?.processIdentifier == source.owner,
              CFEqual(try inputElement(window.appElement, kAXFocusedWindowAttribute), window.element),
              bounds(window.element) == frame else { throw Failure.gone }
        guard AXIsProcessTrusted(), CGPreflightScreenCaptureAccess(), !IsSecureEventInputEnabled()
        else { throw Failure.permission }
        if !steps.isEmpty && !CGPreflightPostEventAccess() { throw Failure.permission }
        try request.check()
    }

    func perform() throws {
        try inspectWindow(request, window)
        try check()
        if let field, let rect = fieldFrame, let selection, case .text(let text) = request.body.input {
            let point = CGPoint(x: rect.midX, y: rect.midY)
            guard CFEqual(try inputHit(point, window: window, containing: field), hits[0]),
                  bounds(field)?.intersection(frame) == rect,
                  CFEqual(try inputElement(field, kAXWindowAttribute), window.element),
                  CFEqual(try inputElement(window.appElement, kAXFocusedUIElementAttribute), field),
                  CFEqual(try inputElement(AXUIElementCreateSystemWide(), kAXFocusedUIElementAttribute), field)
            else { throw Failure.gone }
            try live()
            guard inputWindow(at: point) == source.id, try EditSelection(field) == selection else { throw Failure.gone }
            try request.check()
            guard AXUIElementSetAttributeValue(field, selection.key as CFString, text as CFString) == .success
            else { throw Failure.unsupported }
            return
        }
        guard !steps.isEmpty else { throw Failure.invalid }
        // Allocate both halves and verify the entire path before any button can go down.
        let events = try steps.map { try $0.event(in: source) }
        for (step, hit) in zip(steps, hits) {
            guard CFEqual(try inputHit(step.point, window: window), hit) else { throw Failure.gone }
        }
        var started: TimeInterval?
        for (index, event) in events.enumerated() {
            let step = steps[index]
            // A mouse-up immediately follows a verified down or the last drag step at
            // the same point. Avoid a slow app signature scan between those two events.
            if step.type != .leftMouseUp {
                try window.check(request)
                guard CFEqual(try inputHit(step.point, window: window), hits[index]) else { throw Failure.gone }
            }
            try live()
            guard inputWindow(at: step.point) == source.id else { throw Failure.gone }
            if step.type == .leftMouseDown {
                let now = ProcessInfo.processInfo.systemUptime
                guard request.body.expires - now > (request.action == .drag ? 1 : 0.25),
                      started.map({ now - $0 < NSEvent.doubleClickInterval }) ?? true else { throw Failure.cancelled }
                started = now
            }
            event.timestamp = DispatchTime.now().uptimeNanoseconds
            event.postToPid(source.owner)
        }
    }
}
