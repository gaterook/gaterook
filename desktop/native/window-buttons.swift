import AppKit
import ApplicationServices

func plainButtonName(_ text: String) -> Bool {
    !text.isEmpty && text.utf16.count <= 100 && text == text.trimmingCharacters(in: .whitespacesAndNewlines)
        && text.unicodeScalars.allSatisfy {
            $0.properties.generalCategory != .format && !CharacterSet.controlCharacters.contains($0)
                && !CharacterSet.newlines.contains($0)
        }
}

private func children(_ element: AXUIElement, remaining: Int) throws -> [AXUIElement] {
    var count = 0
    let key = kAXChildrenAttribute as CFString
    let status = AXUIElementGetAttributeValueCount(element, key, &count)
    if status == .attributeUnsupported || status == .noValue { return [] }
    guard status == .success, count >= 0, count <= remaining else { throw Failure.protected }
    if count == 0 { return [] }
    var raw: CFArray?
    guard AXUIElementCopyAttributeValues(element, key, 0, count, &raw) == .success,
          let children = raw as? [AXUIElement], children.count == count else { throw Failure.protected }
    return children
}

private func elementAttribute(_ element: AXUIElement, _ key: String) -> AXUIElement? {
    guard let value = attribute(element, key), CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
    return (value as! AXUIElement)
}

// The hit test stays inside this app. A control scrolled out of view, covered by another of its windows, or
// referenced only as a hidden AX child cannot become a press target.
private func hittable(_ button: AXUIElement, in window: Window) -> Bool {
    guard let owner = elementAttribute(button, kAXWindowAttribute), CFEqual(owner, window.element),
          let frame = bounds(button), let area = bounds(window.element), !frame.isEmpty,
          let top = NSScreen.screens.first?.frame.maxY else { return false }
    let visible = frame.intersection(area)
    guard !visible.isNull, !visible.isEmpty,
          NSScreen.screens.contains(where: { $0.frame.contains(CGPoint(x: visible.midX, y: top - visible.midY)) })
    else { return false }
    var hit: AXUIElement?
    guard AXUIElementCopyElementAtPosition(window.appElement, Float(visible.midX), Float(visible.midY), &hit) == .success
    else { return false }
    for _ in 0..<16 {
        guard let node = hit else { break }
        if CFEqual(node, button) { return true }
        if CFEqual(node, window.element) { break }
        hit = elementAttribute(node, kAXParentAttribute)
    }
    return false
}

private func buttonName(_ node: AXUIElement, _ window: Window) -> String? {
    guard attribute(node, kAXRoleAttribute) as? String == kAXButtonRole, attribute(node, kAXSubroleAttribute) == nil,
          attribute(node, kAXEnabledAttribute) as? Bool == true,
          let name = (attribute(node, kAXTitleAttribute) as? String).flatMap({ $0.isEmpty ? nil : $0 })
            ?? attribute(node, kAXDescriptionAttribute) as? String,
          plainButtonName(name), hittable(node, in: window) else { return nil }
    var names: CFArray?
    guard AXUIElementCopyActionNames(node, &names) == .success,
          (names as? [String])?.contains(kAXPressAction) == true else { return nil }
    return name
}

func safeElement(role: String, subrole: String?, modal: Bool, protected: Bool) -> Bool {
    !modal && !protected && role != kAXSheetRole && subrole != kAXSecureTextFieldSubrole
        && subrole != kAXDialogSubrole && subrole != kAXSystemDialogSubrole
}

// Never read values. Bound the native hierarchy and reject protected content, cross-process
// elements and inaccessible branches. Embedded web pages have their own permissions and tools.
func inspectWindow(_ request: Request, _ window: Window,
                   visitButton: ((AXUIElement) -> Void)? = nil) throws {
    try window.check(request)
    var queue = [window.element]
    var next = 0
    while next < queue.count {
        try request.check()
        let node = queue[next]
        next += 1
        var pid: pid_t = -1
        guard AXUIElementGetPid(node, &pid) == .success, pid == window.app.processIdentifier,
              let role = attribute(node, kAXRoleAttribute) as? String,
              try safeElement(role: role, subrole: checkedAttribute(node, kAXSubroleAttribute, as: String.self),
                              modal: checkedAttribute(node, kAXModalAttribute, as: Bool.self) == true,
                              protected: checkedAttribute(node, "AXProtectedContent", as: Bool.self) == true)
        else { throw Failure.protected }
        if role == "AXWebArea" { continue }
        if role == kAXButtonRole { visitButton?(node) }
        queue.append(contentsOf: try children(node, remaining: 512 - queue.count))
    }
}

private func buttons(_ request: Request, _ window: Window) throws -> [(String, AXUIElement)] {
    var found: [(String, AXUIElement)] = []
    try inspectWindow(request, window) { node in
        if let name = buttonName(node, window) { found.append((name, node)) }
    }
    return found
}

private func uniqueButton(_ request: Request, _ window: Window) throws -> AXUIElement {
    let matches = try buttons(request, window).filter { $0.0 == request.button }
    guard matches.count == 1 else { throw Failure.buttonUnavailable }
    return matches[0].1
}

func actOnButtons(_ request: Request, _ window: Window) throws {
    switch request.action {
    case .listButtons:
        let found = try buttons(request, window)
        let grouped = Dictionary(grouping: found, by: { $0.0 })
        let names = Array(found.compactMap { grouped[$0.0]?.count == 1 ? $0.0 : nil }.prefix(32))
        let data = try JSONSerialization.data(withJSONObject: ["buttons": names])
        try window.check(request)
        FileHandle.standardOutput.write(data)
    case .pressButton:
        // Re-resolve immediately before the press. A replacement with the same label is stale.
        let retained = try uniqueButton(request, window)
        guard CFEqual(try uniqueButton(request, window), retained) else { throw Failure.buttonUnavailable }
        guard buttonName(retained, window) == request.button else { throw Failure.buttonUnavailable }
        try window.check(request)
        guard AXUIElementPerformAction(retained, kAXPressAction as CFString) == .success else { throw Failure.unsupported }
    default:
        throw Failure.invalid
    }
}
