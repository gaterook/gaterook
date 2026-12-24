import AppKit
import ApplicationServices
import Carbon.HIToolbox

/// What the actions in a window leave behind for the next one.
final class Trail {
    /// The place of the last action, from the top left of the window.
    var last: CGVector?
    /// What happened after the answer to it. The next picture tells it.
    var later: String?
}

/// What an agent has seen of a window. The numbers and coordinates of its next actions mean this picture.
final class Seen {
    let shot: Shot
    let tree: Tree
    let trail: Trail
    /// What find has named since the picture. Its numbers go on after those of the picture.
    private var more: [Node] = []

    init(shot: Shot, tree: Tree, trail: Trail) {
        self.shot = shot
        self.tree = tree
        self.trail = trail
    }

    func node(_ number: Int) -> Node? {
        let first = tree.nodes.count
        return tree.nodes.indices.contains(number) ? tree.nodes[number] : more.indices.contains(number - first) ? more[number - first] : nil
    }

    /// The number of an element that was found later. A number never comes to mean another element.
    func number(_ node: Node) -> Int {
        if let known = (tree.nodes + more).firstIndex(where: { CFEqual($0.ref, node.ref) }) { return known }
        more.append(node)
        return tree.nodes.count + more.count - 1
    }
}

/// Where an action goes, and what is there now.
struct Place {
    let point: CGPoint
    let element: AXUIElement?
    let role: String
    let subrole: String
    let name: String
    /// The address of the web page around it.
    let page: URL?

    init(_ element: AXUIElement?, at point: CGPoint) {
        self.point = point
        self.element = element
        role = element.flatMap { attribute($0, kAXRoleAttribute) as? String } ?? ""
        subrole = element.flatMap { attribute($0, kAXSubroleAttribute) as? String } ?? ""
        let words = element.map { e in [kAXTitleAttribute, kAXDescriptionAttribute, kAXPlaceholderValueAttribute]
            .compactMap { attribute(e, $0) as? String }.first { !$0.isEmpty } ?? "" } ?? ""
        name = plainLine(words, limit: 60)
        page = element.flatMap(page(of:))
    }
    var shown: String { name.isEmpty ? "" : " \"" + name + "\"" }
}

private let editable: Set<String> = [kAXTextFieldRole, kAXTextAreaRole, kAXComboBoxRole, "AXSearchField"]
private let pressable: Set<String> = [kAXButtonRole, kAXCheckBoxRole, kAXRadioButtonRole, kAXDisclosureTriangleRole, "AXLink", kAXMenuItemRole]
private let openers: Set<String> = [kAXPopUpButtonRole, kAXMenuButtonRole]
/// The standard commands that quit or hide apps, hand something to another app, or take the whole screen. Only the person
/// gives these. They keep these names in every language.
private let keptCommands: Set<String> = [
    "terminate:", "NSAlternateQuitMenuItem", "hide:", "hideOtherApplications:", "unhideAllApplications:", "_processRequest:", "_configureServicesMenu:",
    "toggleFullScreen:",
]

/// The actions of an agent in one window. The accessibility interface of the app comes first, because it neither moves
/// a window nor needs the keyboard. Events are for what it can't do.
struct Hands {
    let window: ServerWindow
    let element: AXUIElement?
    /// The other windows of the app that stand for themselves.
    let independent: Set<CGWindowID>
    let seen: Seen?
    /// The ports of this computer whose pages an agent may use.
    let ports: Set<Int>
    let job: Job
    /// Does something later, but never during another action in this app.
    let later: (Double, @escaping () -> Void) -> Void
    let point: (CGPoint, String) -> Void

    private var app: AXUIElement { application(window.pid) }

    // MARK: Where

    private func hit(_ point: CGPoint) -> AXUIElement? {
        var found: AXUIElement?
        if window.shown {
            for _ in 0..<4 {
                var element: AXUIElement?
                guard AXUIElementCopyElementAtPosition(app, Float(point.x), Float(point.y), &element) == .success, let element,
                      let id = windowId(element), id == window.id || !independent.contains(id) else { break }
                found = element
                // Chromium first answers with the page as a whole, and with the element a moment later.
                guard attribute(element, kAXRoleAttribute) as? String == "AXWebArea" else { return element }
                usleep(50_000)
            }
        }
        let offset = seen.map { CGVector(dx: window.frame.minX - $0.shot.window.minX, dy: window.frame.minY - $0.shot.window.minY) } ?? .zero
        if let tree = seen?.tree, let index = tree.at(CGPoint(x: point.x - offset.dx, y: point.y - offset.dy)), index > 0,
           attribute(tree.nodes[index].ref, kAXRoleAttribute) != nil { return tree.nodes[index].ref }
        return found
    }

    private func aim(_ call: Call) throws -> Place? {
        if let index = call.element {
            guard let node = seen?.node(index) else {
                throw Refusal("stale", "The last screenshot of this window has no element [\(index)]. Take a new one.")
            }
            guard attribute(node.ref, kAXRoleAttribute) as? String == node.role, let now = frame(node.ref) else {
                throw Refusal("stale", "This element is gone. Take a new screenshot.")
            }
            var area = now.intersection(window.frame)
            if area.width < 1 || area.height < 1 {
                // A popover can lie beside the window.
                guard let id = windowId(node.ref), id != window.id, !independent.contains(id) else {
                    throw Refusal("stale", "This element is out of sight now. Scroll to it, then take a new screenshot.")
                }
                area = now
            }
            return Place(node.ref, at: CGPoint(x: area.midX, y: area.midY))
        }
        guard let x = call.x, let y = call.y else { return nil }
        guard let shot = seen?.shot else { throw Refusal("stale", "Take a screenshot of this window first. Coordinates mean its pixels.") }
        guard x >= 0, y >= 0, x < Double(shot.width), y < Double(shot.height) else {
            throw Refusal("invalid", "This point is outside the last screenshot, which has \(shot.width) x \(shot.height) pixels.")
        }
        guard abs(window.frame.width - shot.window.width) < 2, abs(window.frame.height - shot.window.height) < 2 else {
            throw Refusal("stale", "The window has another size now. Take a new screenshot.")
        }
        let point = shot.screen(x, y, now: window.frame)
        return Place(hit(point), at: point)
    }

    private func previous() -> Place? {
        guard let last = seen?.trail.last else { return nil }
        let point = CGPoint(x: window.frame.minX + last.dx, y: window.frame.minY + last.dy)
        return Place(hit(point), at: point)
    }

    private func remember(_ place: Place, _ action: String) {
        seen?.trail.last = CGVector(dx: place.point.x - window.frame.minX, dy: place.point.y - window.frame.minY)
        point(place.point, action)
    }

    /// The person decides about the requests of agents on a page of this computer. The desktop knows its port. The name
    /// in the address proves nothing, because any name can lead to this computer.
    private func check(_ page: URL?) throws {
        guard let port = page?.port, !ports.contains(port) else { return }
        throw Refusal("port", String(port))
    }

    /// Events only reach a window that is on the desktop in front.
    private func present() throws {
        guard !window.shown else { return }
        throw Refusal("hidden", "This window is minimized, hidden or on another desktop, so it takes no pointer or keys. Use show first.")
    }

    /// Carries out an action and leaves the windows and the keyboard of the person as they were. `menu` is true for one
    /// that opens a menu itself and closes it again.
    private func act(menu: Bool = false, _ work: () throws -> String) throws -> String {
        let desk = Desk()
        let open = Set(menuWindows().map(\.id))
        try job.check()
        defer {
            // Some apps bring their window to the front, or open a menu, a moment later.
            for delay in [0.45, 1.3] {
                DispatchQueue.global().asyncAfter(deadline: .now() + delay) { desk.restore(over: window.pid, window: window.id) }
                later(delay) {
                    guard desk.untouched, let late = shownMenu(except: open) else { return }
                    seen?.trail.later = "After the last action a menu opened. " + told(late.element)
                }
            }
        }
        var text = try work()
        usleep(70_000)
        if !menu, let shown = shownMenu(except: open) { text += " It opened a menu. " + told(shown.element) }
        return text + (desk.restore(over: window.pid, window: window.id) ? " The app came to the front, so the app of the developer was put back." : "")
    }

    /// Reads a menu that nobody asked for, and closes it.
    private func told(_ menu: AXUIElement?) -> String {
        if let menu { AXUIElementSetMessagingTimeout(menu, 0.5) }
        let items = menu.map(menuItems) ?? []
        close(menu)
        guard !items.isEmpty else { return "It is closed again, and the app does not say what was in it." }
        return "It is closed again. Options:\n" + listed(items) + "\nChoose one with select at the same place."
    }

    /// Commands such as Save and Undo look for the window that is in use, and an app in the background has none. During
    /// `work` this app takes the window of the agent for it. The app of the person stays in front and keeps the keyboard.
    private func awake<T>(_ work: () throws -> T) throws -> T {
        func used() -> Bool { NSWorkspace.shared.frontmostApplication?.processIdentifier == window.pid }
        try takeKeyboard()
        guard window.shown, !used() else { return try work() }
        Input.tell(.applicationActivated, window.pid)
        defer {
            // The person can have come to this app meanwhile.
            if !used() { Input.tell(.applicationDeactivated, window.pid) }
        }
        let until = ProcessInfo.processInfo.systemUptime + 0.3
        while attribute(app, kAXFrontmostAttribute) as? Bool != true, ProcessInfo.processInfo.systemUptime < until { usleep(4_000) }
        try takeKeyboard()
        let result = try work()
        // An app answers before it carries out a command.
        try job.pause(0.05)
        _ = attribute(app, kAXFrontmostAttribute)
        return result
    }

    // An open menu has the keyboard of the whole Mac until it closes.
    private func menuWindows() -> [ServerWindow] {
        ServerWindow.onScreen().filter { $0.pid == window.pid && $0.layer == Int(CGWindowLevelForKey(.popUpMenuWindow)) }
    }
    /// A menu that has opened since then. Its element is nil when the app does not describe it.
    private func shownMenu(except open: Set<CGWindowID>) -> (window: CGWindowID, element: AXUIElement?)? {
        for shown in menuWindows() where !open.contains(shown.id) {
            var node: AXUIElement?
            AXUIElementCopyElementAtPosition(app, Float(shown.frame.midX), Float(shown.frame.minY + min(14, shown.frame.height / 2)), &node)
            // A list of suggestions looks the same to the window server, but it is no menu and takes no keys.
            let suggestions = node.flatMap(windowId) == shown.id
            for _ in 0..<4 {
                guard let current = node else { break }
                if attribute(current, kAXRoleAttribute) as? String == kAXMenuRole { return (shown.id, current) }
                node = elementAttribute(current, kAXParentAttribute)
            }
            if !suggestions { return (shown.id, nil) }
        }
        return nil
    }
    private func close(_ menu: AXUIElement?) {
        if let menu, AXUIElementPerformAction(menu, kAXCancelAction as CFString) == .success { return }
        if let escape = try? Chord.parse("escape") { try? Input.press(escape, pid: window.pid) }
    }

    // MARK: Click

    private func ancestor(_ element: AXUIElement?, among roles: Set<String>, within steps: Int = 6) -> AXUIElement? {
        var node = element
        for _ in 0..<steps {
            guard let current = node, let role = attribute(current, kAXRoleAttribute) as? String,
                  ![kAXWindowRole, "AXWebArea", kAXScrollAreaRole, kAXSheetRole].contains(role) else { return nil }
            if roles.contains(role) { return current }
            node = elementAttribute(current, kAXParentAttribute)
        }
        return nil
    }

    private func enabled(_ element: AXUIElement, _ place: Place) throws {
        guard attribute(element, kAXEnabledAttribute) as? Bool == false else { return }
        let name = Place(element, at: place.point).shown
        throw Refusal("disabled", (name.isEmpty ? "This element" : "The element" + name) + " is disabled. Nothing was done.")
    }

    func click(_ call: Call) throws -> String {
        guard let place = try aim(call) ?? previous() else {
            throw Refusal("invalid", "Say where to click: x and y in the last screenshot, or an element.")
        }
        let count = min(3, max(1, call.count ?? 1))
        try check(place.page)
        remember(place, "Clicking")
        if call.right == true { return try act(menu: true) { try context(place, option: nil) } }
        if let opener = ancestor(place.element, among: openers, within: 3) {
            try enabled(opener, place)
            if place.page == nil { return try act(menu: true) { try popUp(opener, place, option: nil) } }
            if webList(opener) {
                throw Refusal("list", "This is a list of a web page\(Place(opener, at: place.point).shown). It shows \"\(plainLine(attribute(opener, kAXValueAttribute) as? String ?? "", limit: 60))\". Use select with the text of an option.")
            }
        }
        if place.page == nil, count == 1 {
            if let button = ancestor(place.element, among: pressable) {
                try enabled(button, place)
                guard attribute(button, kAXSubroleAttribute) as? String != kAXFullScreenButtonSubrole else {
                    throw Refusal("denied", "This gives the window the whole screen, so it stays with the developer.")
                }
                let name = Place(button, at: place.point).shown
                return try act { try press(button) ? "Pressed\(name)." : pointed(place, count: 1) }
            }
            // The first click in a table selects a row, also on a field in it.
            if let row = ancestor(place.element, among: [kAXRowRole]), attribute(row, kAXSelectedAttribute) as? Bool == false, settable(row, kAXSelectedAttribute) {
                return try act {
                    guard AXUIElementSetAttributeValue(row, kAXSelectedAttribute as CFString, kCFBooleanTrue) == .success
                    else { return try pointed(place, count: 1) }
                    return "Selected the row."
                }
            }
            if let field = ancestor(place.element, among: editable, within: 3) {
                return try act {
                    guard focus(field) else { return try pointed(place, count: 1) }
                    caret(field, at: place.point)
                    return "The field\(Place(field, at: place.point).shown) has the caret."
                }
            }
        }
        return try act {
            // Something can lie over an element of a page, such as a bar that stays in place.
            var covered = false
            if window.shown, call.element != nil, let element = place.element, let top = hit(place.point) {
                covered = !contains(element, top, 20) && !contains(top, element, 40)
            }
            if covered || !window.shown, count == 1, let element = place.element, try press(element) { return "Pressed\(place.shown)." }
            guard !covered else {
                throw Refusal("unsupported", "Something else lies over this element. Scroll, or close what covers it, and take a new screenshot.")
            }
            return try pointed(place, count: count)
        }
    }

    /// Presses an element without the pointer. False when the app has no such action there.
    private func press(_ element: AXUIElement) throws -> Bool {
        // An app that shows a dialog or a menu at once answers only after it.
        AXUIElementSetMessagingTimeout(element, 0.4)
        let result = AXUIElementPerformAction(element, kAXPressAction as CFString)
        guard result != .invalidUIElement else { throw gone }
        return result == .success || result == .cannotComplete
    }
    private var gone: Refusal { Refusal("stale", "This element is gone. Take a new screenshot.") }

    /// The window that takes an event. A dialog has a number that the window server does not list.
    private func receiver(_ place: Place) -> ServerWindow {
        guard let element = place.element, let id = windowId(element), id != window.id, !independent.contains(id) else { return window }
        return ServerWindow.find(id) ?? window
    }

    private func pointed(_ place: Place, count: Int) throws -> String {
        try present()
        var role: CFTypeRef?
        if let element = place.element, AXUIElementCopyAttributeValue(element, kAXRoleAttribute as CFString, &role) == .invalidUIElement { throw gone }
        try Input.click(place.point, in: receiver(place), count: count, job: job)
        return (count == 1 ? "Clicked" : count == 2 ? "Double-clicked" : "Triple-clicked") + place.shown + "."
    }

    // MARK: Text

    @discardableResult
    private func focus(_ field: AXUIElement) -> Bool {
        AXUIElementSetAttributeValue(field, kAXFocusedAttribute as CFString, kCFBooleanTrue) == .success
    }

    private func caret(_ field: AXUIElement, at point: CGPoint) {
        var point = point
        var range: CFTypeRef?
        guard let place = AXValueCreate(.cgPoint, &point),
              AXUIElementCopyParameterizedAttributeValue(field, kAXRangeForPositionParameterizedAttribute as CFString, place, &range) == .success,
              let range else { return }
        AXUIElementSetAttributeValue(field, kAXSelectedTextRangeAttribute as CFString, range)
    }

    private func select(_ field: AXUIElement, from start: Int, count: Int) -> Bool {
        var range = CFRange(location: start, length: count)
        guard let value = AXValueCreate(.cfRange, &range) else { return false }
        return AXUIElementSetAttributeValue(field, kAXSelectedTextRangeAttribute as CFString, value) == .success
    }

    /// Keys go to the app, and there to the window that has its keyboard. This makes it ours, while the app stays where
    /// it is behind the windows of the person.
    private func takeKeyboard() throws {
        guard let element, window.shown else { return }
        for attempt in 0..<12 {
            let now = elementAttribute(app, kAXFocusedWindowAttribute).flatMap(windowId)
            if attribute(element, kAXMainAttribute) as? Bool != false, let now, now == window.id || !independent.contains(now) { return }
            if attempt % 4 == 0 { AXUIElementSetAttributeValue(element, kAXMainAttribute as CFString, kCFBooleanTrue) }
            try job.pause(0.02)
        }
    }

    /// What has the keyboard of this app, or nil when the app does not say. While another of its windows has it, nothing
    /// is typed.
    private func focused() throws -> AXUIElement? {
        let element = elementAttribute(app, kAXFocusedUIElementAttribute)
        guard let place = element ?? elementAttribute(app, kAXFocusedWindowAttribute), let id = windowId(place) else { return element }
        guard id == window.id || !independent.contains(id) else {
            throw Refusal("unsupported", "Another window of this app has its keyboard, and the app did not give it to this one. Nothing was done. Click into this window first.")
        }
        return element
    }

    private func contains(_ outer: AXUIElement, _ inner: AXUIElement, _ depth: Int = 5) -> Bool {
        var node: AXUIElement? = inner
        for _ in 0..<depth {
            guard let current = node else { return false }
            if CFEqual(current, outer) { return true }
            node = elementAttribute(current, kAXParentAttribute)
        }
        return false
    }

    /// Waits until the keyboard is in a field. A text for one field must never reach another.
    private func settle(on field: AXUIElement) throws {
        for _ in 0..<25 {
            guard let now = (try? focused()) ?? (elementAttribute(app, kAXFocusedUIElementAttribute) == nil ? field : nil) else {
                try job.pause(0.02)
                continue
            }
            // The page around a field has the keyboard before the field gets it.
            if contains(field, now) || editable.contains(attribute(now, kAXRoleAttribute) as? String ?? "") && contains(now, field) { return }
            try job.pause(0.02)
        }
        throw Refusal("unsupported", "The app did not move the keyboard there. Nothing was typed. Click there, look again, and then type without a place.")
    }

    private func secret(_ field: AXUIElement) -> Bool {
        isSecret(attribute(field, kAXRoleAttribute) as? String ?? "", attribute(field, kAXSubroleAttribute) as? String ?? "")
    }

    /// Finds the field for a text and gives it the caret. Without a place it is the one that has the keyboard, and nil
    /// means that the app says nothing about it.
    private func field(_ call: Call) throws -> (AXUIElement?, URL?) {
        if let place = try aim(call) {
            // A text for this place must never reach another field.
            guard let field = ancestor(place.element, among: editable, within: 4) else {
                throw Refusal("invalid", "There is no text field at this place\(place.name.isEmpty ? "" : ", only" + place.shown). Nothing was typed. "
                    + "If the app draws a text cursor of its own, click there and then type without a place.")
            }
            try check(place.page)
            guard !secret(field) else { throw password }
            remember(place, "Typing")
            if call.element == nil, place.page != nil, window.shown {
                try Input.click(place.point, in: receiver(place), job: job)
                try job.pause(0.05)
            } else {
                focus(field)
                if call.element == nil { caret(field, at: place.point) }
                else if call.replace != true, let count = attribute(field, kAXNumberOfCharactersAttribute) as? Int { _ = select(field, from: count, count: 0) }
            }
            if window.shown { try settle(on: field) }
            return (field, place.page)
        }
        let field = try focused()
        let page = field.flatMap(page(of:))
        try check(page)
        if let field {
            guard !secret(field) else { throw password }
            if let area = frame(field) { point(CGPoint(x: area.midX, y: min(area.midY, area.minY + 40)), "Typing") }
        }
        return (field, page)
    }
    private var password: Refusal { Refusal("secret", "This field is for a password. Ask the developer to fill it in.") }

    func type(_ call: Call) throws -> String {
        guard let text = call.text, text.utf16.count <= 20_000 else { throw Refusal.arguments }
        return try act {
            try takeKeyboard()
            let (field, page) = try field(call)
            try present()
            let web = page != nil || electron(window.pid)
            if call.replace == true { try clear(field, web: web) }
            var last = field
            try Input.type(text, web: web, pid: window.pid, job: job) { tab in
                var now = try reached()
                // A page needs a moment to say where a tab has led.
                for _ in 0..<10 where tab && web && now != nil && last != nil && CFEqual(now, last) {
                    try job.pause(0.03)
                    now = try reached()
                }
                last = now
                if let now, secret(now) {
                    throw Refusal("secret", "The keyboard has moved to a field for a password, so the text ends there. Ask the developer to fill that field in.")
                }
            }
            try job.pause(0.12)
            guard let field, let value = attribute(field, kAXValueAttribute) as? String else {
                return "Typed the text. The app does not say what the field has now, so check it with a screenshot."
            }
            return "Typed the text. The field\(Place(field, at: .zero).shown) now has: \"\(plainLine(value, limit: 300))\""
        }
    }

    /// Where the keyboard is while a longer text goes in.
    private func reached() throws -> AXUIElement? {
        do { return try focused() } catch {
            throw Refusal("unsupported", "Another window of this app has its keyboard now, so the text ends there. Take a screenshot to see how much of it was typed.")
        }
    }

    private func clear(_ field: AXUIElement?, web: Bool) throws {
        guard let field, editable.contains(attribute(field, kAXRoleAttribute) as? String ?? "") else {
            throw Refusal("unsupported", "The app does not say which text would be replaced. Nothing was done. Select the text yourself, then type without replace.")
        }
        if let count = attribute(field, kAXNumberOfCharactersAttribute) as? Int ?? (attribute(field, kAXValueAttribute) as? String)?.utf16.count {
            if count == 0 { return }
            if select(field, from: 0, count: count), let range = attribute(field, kAXSelectedTextRangeAttribute), CFGetTypeID(range) == AXValueGetTypeID() {
                var now = CFRange()
                if AXValueGetValue(range as! AXValue, .cfRange, &now), now.length == count {
                    try Input.press(Chord.parse("delete"), pid: window.pid)
                    try job.pause(0.03)
                    return
                }
            }
        }
        guard web else { throw Refusal("unsupported", "The app did not select the text of this field. Nothing was done. Select it yourself, then type without replace.") }
        try Input.press(Chord.parse("cmd+a"), pid: window.pid)
        try job.pause(0.05)
        try Input.press(Chord.parse("delete"), pid: window.pid)
        try job.pause(0.03)
    }

    func focus(_ call: Call) throws -> String {
        guard let place = try aim(call), let element = place.element else { throw Refusal.arguments }
        try check(place.page)
        remember(place, "Pointing")
        return try act {
            let target = ancestor(element, among: editable.union(pressable).union(openers).union([kAXListRole, kAXTableRole, kAXOutlineRole, kAXSliderRole])) ?? element
            guard focus(target) else { throw Refusal("unsupported", "The app did not move the keyboard there. Use click.") }
            return "The keyboard goes to\(Place(target, at: place.point).shown.isEmpty ? " this element" : Place(target, at: place.point).shown) now."
        }
    }

    func key(_ call: Call) throws -> String {
        guard let words = call.key else { throw Refusal.arguments }
        let chord = try Chord.parse(words)
        return try act {
            try takeKeyboard()
            if let place = try aim(call) {
                try check(place.page)
                remember(place, "Pressing " + plainLine(words, limit: 20))
                if let element = place.element { focus(ancestor(element, among: editable) ?? element) }
                try job.pause(0.03)
            }
            let field = try focused()
            try check(field.flatMap(page(of:)))
            // Letters would fill in a password one by one, and a shortcut could paste one.
            if let field, secret(field), chord.text != nil { throw password }
            if call.x == nil, call.element == nil, let field, let area = frame(field) {
                point(CGPoint(x: area.midX, y: min(area.midY, area.minY + 40)), "Pressing " + plainLine(words, limit: 20))
            }
            // A dialog of an app in the background does not get these keys, but it says which button they mean.
            if chord.flags.isEmpty, [CGKeyCode(kVK_Return), CGKeyCode(kVK_Escape)].contains(chord.code), let dialog = dialog() {
                let key = chord.code == CGKeyCode(kVK_Return) ? kAXDefaultButtonAttribute : kAXCancelButtonAttribute
                if let button = elementAttribute(dialog, key) {
                    let name = Place(button, at: .zero).shown
                    if AXUIElementPerformAction(button, kAXPressAction as CFString) == .success { return "Pressed\(name)." }
                }
            }
            try present()
            let web = electron(window.pid), times = min(50, max(1, call.count ?? 1)), said = plainLine(words, limit: 40)
            func press() throws {
                for _ in 0..<times {
                    try job.check()
                    try Input.press(web ? chord : chord.pressed(), pid: window.pid)
                }
            }
            guard chord.flags.contains(.maskCommand) else {
                try press()
                return "Sent \(said)."
            }
            // The item of the menu bar does the same on every keyboard layout, and it says what that is.
            let done: String? = try awake {
                let item = menuItem(for: chord)
                guard let item, item.enabled else {
                    // A page gets its own shortcuts without all this.
                    guard !web else { return nil }
                    try press()
                    return "Sent \(said)." + (item.map { " \"\($0.title)\" is disabled in the menu bar now," } ?? " It is not in the menu bar,") + " so check with a screenshot what it did."
                }
                guard !keptCommands.contains(item.command) else { throw kept(item) }
                for _ in 0..<times {
                    try job.check()
                    AXUIElementPerformAction(item.element, kAXPressAction as CFString)
                    usleep(20_000)
                }
                return "Sent \(said), which is \"\(item.title)\"."
            }
            if let done { return done }
            try press()
            return "Sent \(said)."
        }
    }

    private func dialog() -> AXUIElement? {
        guard let element else { return nil }
        return elements(element, kAXChildrenAttribute).last { attribute($0, kAXRoleAttribute) as? String == kAXSheetRole }
    }

    // MARK: Pointer

    func scroll(_ call: Call) throws -> String {
        let dx = min(20_000, max(-20_000, call.dx ?? 0)), dy = min(20_000, max(-20_000, call.dy ?? 0))
        guard dx != 0 || dy != 0 else { throw Refusal.arguments }
        let middle = CGPoint(x: window.frame.midX, y: window.frame.midY)
        let place = try aim(call) ?? previous() ?? Place(hit(middle), at: middle)
        try present()
        remember(place, "Scrolling")
        let scale = seen.map { $0.shot.area.width / CGFloat($0.shot.width) } ?? 1
        return try act {
            try Input.scroll(place.point, dx: dx * scale, dy: dy * scale, in: receiver(place), job: job)
            return "Scrolled."
        }
    }

    func drag(_ call: Call) throws -> String {
        guard let path = call.path, path.count >= 4, path.count <= 80, path.count % 2 == 0, let shot = seen?.shot else {
            throw seen == nil ? Refusal("stale", "Take a screenshot of this window first. Coordinates mean its pixels.") : Refusal.arguments
        }
        var points: [CGPoint] = []
        for at in stride(from: 0, to: path.count, by: 2) {
            guard path[at] >= 0, path[at + 1] >= 0, path[at] < Double(shot.width), path[at + 1] < Double(shot.height) else {
                throw Refusal("invalid", "The path leaves the last screenshot, which has \(shot.width) x \(shot.height) pixels.")
            }
            points.append(shot.screen(path[at], path[at + 1], now: window.frame))
        }
        guard abs(window.frame.width - shot.window.width) < 2, abs(window.frame.height - shot.window.height) < 2 else {
            throw Refusal("stale", "The window has another size now. Take a new screenshot.")
        }
        let first = Place(hit(points[0]), at: points[0]), last = Place(hit(points.last!), at: points.last!)
        try check(first.page)
        try check(last.page)
        try present()
        remember(first, "Dragging")
        return try act {
            try Input.drag(points, in: receiver(first), job: job)
            remember(last, "Dragging")
            return "Dragged."
        }
    }

    // MARK: Lists and menus

    /// A list of a web page has a value. A button that opens a menu of the page itself has none.
    private func webList(_ element: AXUIElement) -> Bool {
        attribute(element, kAXRoleAttribute) as? String == kAXPopUpButtonRole
            && !(attribute(element, kAXValueAttribute) as? String ?? "").isEmpty
            && elements(element, kAXChildrenAttribute).contains { attribute($0, kAXRoleAttribute) as? String == kAXMenuItemRole }
    }

    func select(_ call: Call) throws -> String {
        guard let option = call.option?.trimmingCharacters(in: .whitespacesAndNewlines), !option.isEmpty, option.count <= 300 else { throw Refusal.arguments }
        guard let place = try aim(call) ?? previous() else { throw Refusal("invalid", "Say which list: x and y in the last screenshot, or an element.") }
        try check(place.page)
        remember(place, "Choosing")
        if call.right == true { return try act(menu: true) { try context(place, option: option) } }
        let opener = ancestor(place.element, among: openers, within: 3)
        if let opener { try enabled(opener, place) }
        guard let opener, place.page == nil || webList(opener) else {
            // A button of a page or of the app can open a menu of the system too.
            return try act(menu: true) {
                let button = place.page == nil ? ancestor(place.element, among: pressable) : nil
                guard let said = try menu(near: place.element, option: option, open: { if try button.map(press) != true { _ = try pointed(place, count: 1) } }) else {
                    throw Refusal("unsupported", "It was clicked, but no menu of the system opened. Take a screenshot. If the window shows a list of its own, click the option there.")
                }
                return said
            }
        }
        guard place.page != nil else { return try act(menu: true) { try popUp(opener, place, option: option) } }
        return try act {
            try present()
            try takeKeyboard()
            guard focus(opener) else { throw Refusal("unsupported", "The page did not move the keyboard to this list. Click it, look again, and click the option.") }
            try settle(on: opener)
            // A closed list goes to the option whose text is typed.
            try Input.type(option, web: true, pid: window.pid, job: job) { _ in try settle(on: opener) }
            try job.pause(0.25)
            let now = plainLine(attribute(opener, kAXValueAttribute) as? String ?? "", limit: 200)
            guard now.compare(option, options: [.caseInsensitive, .diacriticInsensitive]) == .orderedSame else {
                throw Refusal("unsupported", "The list now shows \"\(now)\". It has no option \"\(plainLine(option, limit: 60))\", or it takes another way.")
            }
            return "Chose \"\(now)\"."
        }
    }

    private struct MenuItem {
        let element: AXUIElement
        let title: String
        let enabled, marked, more: Bool
        /// The name of the command within the app. The standard ones are the same in every app.
        let command: String
        /// Its shortcut, such as cmd+shift+s.
        let shortcut: String?

        private static let keys = [kAXTitleAttribute, kAXEnabledAttribute, kAXMenuItemMarkCharAttribute, kAXChildrenAttribute, kAXIdentifierAttribute,
                                   kAXMenuItemCmdCharAttribute, kAXMenuItemCmdModifiersAttribute] as CFArray

        init?(_ element: AXUIElement) {
            var raw: CFArray?
            guard AXUIElementCopyMultipleAttributeValues(element, Self.keys, [], &raw) == .success, let list = raw as? [AnyObject], list.count == 7 else { return nil }
            title = plainLine(list[0] as? String ?? "", limit: 100)
            guard !title.isEmpty else { return nil }
            self.element = element
            enabled = list[1] as? Bool ?? true
            marked = !(list[2] as? String ?? "").isEmpty
            more = (list[3] as? [AnyObject])?.isEmpty == false
            command = list[4] as? String ?? ""
            shortcut = Self.shortcut(list[5] as? String ?? "", list[6] as? Int ?? 0)
        }

        /// The numbers are those of Carbon: shift, option, control, and no command.
        static func shortcut(_ key: String, _ flags: Int) -> String? {
            guard key.count == 1 else { return nil }
            let parts = (flags & 8 == 0 ? ["cmd"] : []) + (flags & 1 != 0 ? ["shift"] : []) + (flags & 2 != 0 ? ["option"] : []) + (flags & 4 != 0 ? ["control"] : [])
            return (parts + [key.lowercased()]).joined(separator: "+")
        }
    }
    private func menuItems(_ menu: AXUIElement) -> [MenuItem] { elements(menu, kAXChildrenAttribute).compactMap(MenuItem.init) }

    private func listed(_ items: [MenuItem], mark: String = "chosen") -> String {
        items.map { "- " + $0.title + ($0.more ? " ▸" : "") + ($0.marked ? " (\(mark))" : "") + ($0.enabled ? "" : " (disabled)") }.joined(separator: "\n")
    }

    /// Menus are compared without the dots at their end, because agents leave them out.
    private func same(_ a: String, _ b: String) -> Bool {
        func bare(_ text: String) -> String {
            var text = text.trimmingCharacters(in: .whitespaces)
            while text.hasSuffix("…") || text.hasSuffix(".") { text.removeLast() }
            return text
        }
        return bare(a).compare(bare(b), options: [.caseInsensitive, .diacriticInsensitive]) == .orderedSame
    }

    private func openMenu(near element: AXUIElement?) -> AXUIElement? {
        func menu(_ parent: AXUIElement) -> AXUIElement? {
            elementAttribute(parent, "AXShownMenuUIElement")
                ?? elements(parent, kAXChildrenAttribute).first { attribute($0, kAXRoleAttribute) as? String == kAXMenuRole }
        }
        var node = element
        for _ in 0..<4 {
            guard let current = node else { break }
            if let found = menu(current) { return found }
            node = elementAttribute(current, kAXParentAttribute)
        }
        if let found = menu(app) { return found }
        var level = self.element.map { [$0] } ?? []
        for _ in 0..<5 {
            level = level.flatMap { elements($0, kAXChildrenAttribute) }.prefix(300).map { $0 }
            if let found = level.first(where: { attribute($0, kAXRoleAttribute) as? String == kAXMenuRole }) { return found }
        }
        return nil
    }

    /// Opens a menu just long enough to read it or to choose from it. Until it closes, it has the keyboard of the whole Mac.
    private func menu(near element: AXUIElement?, option: String?, open: () throws -> Void) throws -> String? {
        try Person.quiet(job)
        guard try !Person.yield(window.pid, job: job) else {
            throw Refusal("stale", "The developer has just used this app, so the window can have changed. Nothing was done. Take a new screenshot.")
        }
        let before = Set(menuWindows().map(\.id))
        try open()
        let until = ProcessInfo.processInfo.systemUptime + 0.7
        var menu: AXUIElement?
        repeat {
            usleep(12_000)
            menu = openMenu(near: element) ?? shownMenu(except: before)?.element
        } while menu == nil && ProcessInfo.processInfo.systemUptime < until
        guard let menu else {
            guard shownMenu(except: before) != nil else { return nil }
            // One that the app does not describe would stay open and keep the keyboard.
            close(nil)
            throw Refusal("unsupported", "A menu opened, but the app does not say what is in it. It is closed again, and nothing was chosen. Look for the command in the menu bar.")
        }
        AXUIElementSetMessagingTimeout(menu, 0.5)
        let items = menuItems(menu)
        let chosen = option.flatMap { wanted in items.first { same($0.title, wanted) } }
        if let chosen, chosen.enabled, !chosen.more {
            AXUIElementPerformAction(chosen.element, kAXPressAction as CFString)
            return "Chose \"\(chosen.title)\"."
        }
        close(menu)
        let list = listed(items)
        guard let option else { return "Options:\n" + list + "\nThe menu is closed again. Choose one with select." }
        throw Refusal("invalid", (chosen == nil ? "There is no option \"\(plainLine(option, limit: 60))\"." : "This option can't be chosen now.") + " Nothing was chosen. Options:\n" + list)
    }

    private func popUp(_ opener: AXUIElement, _ place: Place, option: String?) throws -> String {
        // The app answers only when the menu is closed.
        AXUIElementSetMessagingTimeout(opener, 0.25)
        // An app that is still closing its last menu lets a press go by.
        for _ in 0..<(option == nil ? 1 : 2) {
            let said = try menu(near: opener, option: option) {
                let result = AXUIElementPerformAction(opener, kAXPressAction as CFString)
                guard result == .success || result == .cannotComplete else { throw Refusal("unsupported", "The app did not open this list.") }
            }
            if let said { return said }
        }
        guard option == nil else { throw Refusal("unsupported", "The list did not open, so nothing was chosen. Take a new screenshot.") }
        return "Pressed\(Place(opener, at: place.point).shown). No menu opened."
    }

    private func context(_ place: Place, option: String?) throws -> String {
        try present()
        let said = try menu(near: place.element, option: option) { try Input.click(place.point, in: receiver(place), right: true, job: job) }
        guard said != nil || option == nil else {
            throw Refusal("unsupported", "The app opened no menu of the system here, so nothing was chosen. Take a screenshot to see what it did.")
        }
        return said ?? "Clicked with the right button\(place.shown). The app opened no menu of the system. Take a screenshot to see what it did."
    }

    /// The menus of the app. The first one of the bar belongs to macOS, and only the person uses that.
    private func menus() -> [MenuItem] {
        elementAttribute(app, kAXMenuBarAttribute).map { Array(elements($0, kAXChildrenAttribute).dropFirst()).compactMap(MenuItem.init) } ?? []
    }
    private func inside(_ item: AXUIElement) -> [MenuItem] {
        let list = elements(item, kAXChildrenAttribute)
        return list.count == 1 && attribute(list[0], kAXRoleAttribute) as? String == kAXMenuRole ? menuItems(list[0]) : menuItems(item)
    }

    /// What a shortcut does, looked up in the menus and one level below them.
    private func menuItem(for chord: Chord) -> MenuItem? {
        func does(_ item: MenuItem) -> Bool { item.shortcut.flatMap { try? Chord.parse($0) }?.same(as: chord) == true }
        for menu in menus() {
            for item in inside(menu.element) {
                if does(item) { return item }
                if item.more, let found = inside(item.element).first(where: does) { return found }
            }
        }
        return nil
    }
    private func kept(_ item: MenuItem) -> Refusal {
        Refusal("denied", "\"\(item.title)\" quits or hides apps, hands something to another app or takes the whole screen, so it stays with the developer.")
    }

    /// The menu bar of the app. It works without opening a menu on the screen.
    func menuBar(_ call: Call) throws -> String {
        let path = call.menu ?? []
        guard path.count <= 8 else { throw Refusal.arguments }
        return try act {
            try awake {
                var items = menus(), chosen: MenuItem?
                guard let own = items.first else { throw Refusal("unsupported", "This app has no menu bar.") }
                for name in path {
                    guard let next = items.first(where: { same($0.title, name) }) else {
                        throw Refusal("invalid", "There is no \"\(plainLine(name, limit: 60))\"\(chosen.map { " in \"" + $0.title + "\"" } ?? ""). There are:\n" + listed(items, mark: "on"))
                    }
                    chosen = next
                    items = inside(next.element)
                }
                guard let chosen, items.isEmpty else { return (chosen.map { "\"" + $0.title + "\":\n" } ?? "Menus:\n") + listed(items, mark: "on") }
                // An app can do the same with a command of its own, but it keeps the usual shortcut.
                let usual = same(path[0], own.title) && ["cmd+q", "cmd+option+q", "cmd+h", "cmd+option+h"].contains(chosen.shortcut)
                guard !usual, chosen.shortcut != "cmd+control+f", !keptCommands.contains(chosen.command) else { throw kept(chosen) }
                guard chosen.enabled else {
                    throw Refusal("disabled", "\"\(chosen.title)\" is disabled now. Nothing was done." + (window.shown ? "" : " The window is minimized, hidden or on another desktop, so use show first."))
                }
                point(CGPoint(x: window.frame.midX, y: window.frame.minY + 14), chosen.title)
                let result = AXUIElementPerformAction(chosen.element, kAXPressAction as CFString)
                guard result == .success || result == .cannotComplete else { throw Refusal("unsupported", "The app did not carry out \"\(chosen.title)\".") }
                return "Chose \"\(chosen.title)\" in the menu bar."
            }
        }
    }
}

/// Apps on Chromium describe their pages only when somebody asks for it.
func electron(_ pid: pid_t) -> Bool {
    guard let bundle = NSRunningApplication(processIdentifier: pid)?.bundleURL else { return false }
    let frameworks = (try? FileManager.default.contentsOfDirectory(atPath: bundle.appendingPathComponent("Contents/Frameworks").path)) ?? []
    return frameworks.contains { $0 == "Electron Framework.framework" || $0 == "Chromium Embedded Framework.framework" || $0.hasSuffix(" Framework.framework") }
}

/// Brings a window back that is minimized or hidden, behind the windows of the person.
func show(_ window: AppWindow, job: Job) throws -> String {
    guard !window.server.shown else { return "This window is on the desktop already." }
    let desk = Desk(), pid = window.server.pid
    if window.hidden { NSRunningApplication(processIdentifier: window.server.pid)?.unhide() }
    if window.minimized, let element = window.element { AXUIElementSetAttributeValue(element, kAXMinimizedAttribute as CFString, kCFBooleanFalse) }
    let until = ProcessInfo.processInfo.systemUptime + 3
    while ServerWindow.find(window.server.id)?.shown != true, ProcessInfo.processInfo.systemUptime < until { try job.pause(0.05) }
    desk.restore(over: pid)
    // It grows out of the Dock, and only at the end its place is the one that counts.
    var last = CGRect.null
    while let now = ServerWindow.find(window.server.id)?.frame, now != last, ProcessInfo.processInfo.systemUptime < until {
        last = now
        try job.pause(0.12)
    }
    DispatchQueue.global().asyncAfter(deadline: .now() + 0.5) { desk.restore(over: pid) }
    guard ServerWindow.find(window.server.id)?.shown == true else {
        throw Refusal("hidden", "This window is on another desktop of the Mac. You can look at it. To use it, ask the developer to open it on this desktop.")
    }
    return "The window is back on the desktop, behind the windows of the developer."
}

/// The person wants to see the window itself.
func bringToFront(_ window: AppWindow) {
    if window.hidden { NSRunningApplication(processIdentifier: window.server.pid)?.unhide() }
    if window.minimized, let element = window.element { AXUIElementSetAttributeValue(element, kAXMinimizedAttribute as CFString, kCFBooleanFalse) }
    let app = application(window.server.pid)
    AXUIElementSetAttributeValue(app, kAXFrontmostAttribute as CFString, kCFBooleanTrue)
    if let element = window.element { AXUIElementPerformAction(element, kAXRaiseAction as CFString) }
}
