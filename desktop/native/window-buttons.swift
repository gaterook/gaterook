import AppKit
import ApplicationServices

func plainButtonName(_ text: String) -> Bool {
    !text.isEmpty && text.utf16.count <= 100 && text == text.trimmingCharacters(in: .whitespacesAndNewlines)
        && text.unicodeScalars.allSatisfy {
            $0.properties.generalCategory != .format && !CharacterSet.controlCharacters.contains($0)
                && !CharacterSet.newlines.contains($0)
        }
}

// Launch Services also knows browsers beyond the built-in bundle-id list. This inspects local registrations.
private let registeredBrowsers = Set(NSWorkspace.shared.urlsForApplications(toOpen: URL(string: "https://example.invalid/")!)
    .map { $0.resolvingSymlinksInPath().path })

func buttonApp(_ app: NSRunningApplication) -> Bool {
    var info = proc_bsdinfo()
    let bytes = Int32(MemoryLayout<proc_bsdinfo>.size)
    guard geteuid() != 0,
          proc_pidinfo(app.processIdentifier, PROC_PIDTBSDINFO, 0, &info, bytes) == bytes,
          info.pbi_uid == geteuid(), info.pbi_ruid == getuid(),
          let id = app.bundleIdentifier?.lowercased(), let path = app.bundleURL?.resolvingSymlinksInPath().path,
          !registeredBrowsers.contains(path) else { return false }
    // Authentication, system permissions, remote control and agent consent surfaces grant authority outside
    // this window. Browser chrome belongs to the separately paired tab flow.
    let protected = [
        "ai.msrv.gaterook.", "com.gaterook.", "com.openai.", "com.anthropic.", "com.todesktop.230313mzl4w4u92",
        "com.apple.systempreferences", "com.apple.systemsettings", "com.apple.preferences.", "com.apple.security",
        "com.apple.keychainaccess", "com.apple.passwords", "com.apple.installer", "com.apple.packagekit.",
        "com.apple.loginwindow", "com.apple.settings.privacy", "com.apple.tcc", "com.apple.authorizationhost",
        "com.apple.authenticationservices", "com.apple.localauthentication", "com.apple.coreauth",
        "com.apple.softwareupdate", "com.apple.screensharing", "com.apple.remotedesktop",
        "com.agilebits.", "com.1password.", "com.bitwarden.", "com.lastpass.", "org.keepass",
        "com.teamviewer.", "com.anydesk.", "com.microsoft.rdc", "com.apple.safari", "com.google.chrome",
        "com.brave.browser", "com.microsoft.edgemac", "org.mozilla.firefox", "org.mozilla.floorp",
        "org.chromium.", "com.operasoftware.", "com.vivaldi.", "company.thebrowser.", "org.torproject."
    ]
    return !protected.contains(where: id.hasPrefix)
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

// Never read values. Inspect only a bounded native hierarchy; ambiguity, inaccessible branches and protected
// content prevent an action. Embedded web pages have their own permissions and tools.
private func buttons(_ request: Request, _ window: Window) throws -> [(String, AXUIElement)] {
    try window.check(request)
    guard buttonApp(window.app), attribute(window.element, kAXModalAttribute) as? Bool != true else { throw Failure.protected }
    if let focused = elementAttribute(window.appElement, kAXFocusedWindowAttribute),
       !CFEqual(focused, window.element), attribute(focused, kAXModalAttribute) as? Bool == true {
        throw Failure.protected
    }
    var queue = [window.element]
    var next = 0
    var found: [(String, AXUIElement)] = []
    while next < queue.count {
        try request.check()
        let node = queue[next]
        next += 1
        var pid: pid_t = -1
        guard AXUIElementGetPid(node, &pid) == .success, pid == window.app.processIdentifier,
              let role = attribute(node, kAXRoleAttribute) as? String else { throw Failure.protected }
        if role == "AXWebArea" { continue }
        let subrole = attribute(node, kAXSubroleAttribute) as? String
        guard role != kAXSheetRole, subrole != kAXSecureTextFieldSubrole, subrole != kAXDialogSubrole,
              subrole != kAXSystemDialogSubrole, attribute(node, "AXProtectedContent") as? Bool != true
        else { throw Failure.protected }
        if role == kAXButtonRole, let name = buttonName(node, window) { found.append((name, node)) }
        queue.append(contentsOf: try children(node, remaining: 512 - queue.count))
    }
    return found
}

func uniqueButton(_ request: Request, _ window: Window) throws -> AXUIElement {
    let matches = try buttons(request, window).filter { $0.0 == request.button }
    guard matches.count == 1 else { throw Failure.buttonUnavailable }
    return matches[0].1
}

func actOnButtons(_ request: Request, _ window: Window, _ retained: AXUIElement?) throws {
    switch request.action {
    case .listButtons:
        let found = try buttons(request, window)
        let grouped = Dictionary(grouping: found, by: { $0.0 })
        let names = Array(found.compactMap { grouped[$0.0]?.count == 1 ? $0.0 : nil }.prefix(32))
        let data = try JSONSerialization.data(withJSONObject: ["buttons": names])
        try window.check(request)
        guard trustedWindowCaller(request.parent) else { throw Failure.invalid }
        try request.check()
        FileHandle.standardOutput.write(data)
    case .pressButton:
        guard let retained, CFEqual(try uniqueButton(request, window), retained) else { throw Failure.buttonUnavailable }
        try window.check(request)
        guard buttonName(retained, window) == request.button else { throw Failure.buttonUnavailable }
        guard trustedWindowCaller(request.parent) else { throw Failure.invalid }
        try request.check()
        guard AXUIElementPerformAction(retained, kAXPressAction as CFString) == .success else { throw Failure.unsupported }
    default:
        throw Failure.invalid
    }
}

// Bind the control when the person chooses a window, before Allow once is even enabled. Changing the menu
// discards the old control. A similarly named replacement can never inherit a press.
final class WindowPicker: NSObject {
    private let alert = NSAlert()
    private let menu = NSPopUpButton(frame: NSRect(x: 0, y: 0, width: 360, height: 28))
    private let request: Request
    private let choices: [(Window, String)]
    private var selected: (Window, AXUIElement?)?

    init(request: Request, choices: [(Window, String)]) {
        self.request = request
        self.choices = choices
        super.init()
    }

    private var purpose: String {
        let detail = request.button.map { "press “" + $0 + "” in the chosen window" } ?? request.action.description
        return "GateRook task " + request.run + " wants to " + detail + "."
    }

    @objc private func changed() {
        selected = nil
        alert.buttons[1].isEnabled = false
        guard let tag = menu.selectedItem?.tag, tag > 0, tag <= choices.count else { return }
        let (window, title) = choices[tag - 1]
        do {
            try window.check(request)
            let button = request.action == .pressButton ? try uniqueButton(request, window) : nil
            selected = (window, button)
            alert.informativeText = purpose + "\n\nWindow: " + title
            alert.buttons[1].isEnabled = true
        } catch {
            alert.informativeText = purpose + "\n\nThis window has no eligible match. Choose another window or cancel."
        }
    }

    func pick() throws -> (Window, AXUIElement?) {
        alert.messageText = request.action == .listButtons ? "Share button names with this task?" : "Allow one window action?"
        alert.informativeText = purpose
        alert.addButton(withTitle: "Cancel")
        alert.addButton(withTitle: "Allow once").isEnabled = false
        menu.addItem(withTitle: "Choose a window…")
        for (index, choice) in choices.enumerated() {
            let item = NSMenuItem(title: choice.1, action: nil, keyEquivalent: "")
            item.tag = index + 1
            menu.menu?.addItem(item)
        }
        menu.setAccessibilityLabel("Window to control")
        menu.target = self
        menu.action = #selector(changed)
        alert.accessoryView = menu
        NSApp.activate(ignoringOtherApps: true)
        guard alert.runModal() == .alertSecondButtonReturn, let selected else { throw Failure.denied }
        return selected
    }
}
