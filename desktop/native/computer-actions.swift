import AppKit
import ApplicationServices
import Carbon.HIToolbox

/// What an agent has seen of a window. The numbers and coordinates of its next actions mean this picture.
final class Seen {
    let shot: Shot
    let tree: Tree
    /// The place of the last action, from the top left of the window.
    var last: CGVector?

    init(shot: Shot, tree: Tree) {
        self.shot = shot
        self.tree = tree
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
            guard let nodes = seen?.tree.nodes, nodes.indices.contains(index) else {
                throw Refusal("stale", "The last screenshot of this window has no element [\(index)]. Take a new one.")
            }
            let node = nodes[index]
            guard attribute(node.ref, kAXRoleAttribute) as? String == node.role, let now = frame(node.ref) else {
                throw Refusal("stale", "This element is gone. Take a new screenshot.")
            }
            let part = now.intersection(window.frame)
            let area = part.isNull || part.isEmpty ? now : part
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
        guard let last = seen?.last else { return nil }
        let point = CGPoint(x: window.frame.minX + last.dx, y: window.frame.minY + last.dy)
        return Place(hit(point), at: point)
    }

    private func remember(_ place: Place, _ action: String) {
        seen?.last = CGVector(dx: place.point.x - window.frame.minX, dy: place.point.y - window.frame.minY)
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

    /// Lets the person go first, and leaves their windows as they were.
    private func act(_ work: () throws -> String) throws -> String {
        try Person.yield(window.pid, job: job)
        let desk = Desk(around: window)
        defer {
            // Some apps bring their window to the front a moment later.
            DispatchQueue.global().asyncAfter(deadline: .now() + 0.45) { desk.restore() }
        }
        let text = try work()
        usleep(70_000)
        return text + (desk.restore() ? " The app came to the front, so the app of the developer was put back." : "")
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
        if call.right == true { return try act { try context(place, option: nil) } }
        if let opener = ancestor(place.element, among: openers, within: 3) {
            try enabled(opener, place)
            if place.page == nil { return try act { try popUp(opener, place, option: nil) } }
            if webList(opener) {
                throw Refusal("list", "This is a list of a web page\(Place(opener, at: place.point).shown). It shows \"\(plainLine(attribute(opener, kAXValueAttribute) as? String ?? "", limit: 60))\". Use select with the text of an option.")
            }
        }
        if place.page == nil, count == 1 {
            if let button = ancestor(place.element, among: pressable) {
                try enabled(button, place)
                let name = Place(button, at: place.point).shown
                return try act {
                    let result = AXUIElementPerformAction(button, kAXPressAction as CFString)
                    // An app that shows a dialog at once answers only after it.
                    guard result == .success || result == .cannotComplete else { return try pointed(place, count: 1) }
                    return "Pressed\(name)."
                }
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
        if !window.shown, count == 1, let element = place.element,
           AXUIElementPerformAction(element, kAXPressAction as CFString) == .success { return "Pressed\(place.shown)." }
        return try act { try pointed(place, count: count) }
    }

    /// The window that takes an event. A dialog has a number that the window server does not list.
    private func receiver(_ place: Place) -> ServerWindow {
        guard let element = place.element, let id = windowId(element), id != window.id, !independent.contains(id) else { return window }
        return ServerWindow.find(id) ?? window
    }

    private func pointed(_ place: Place, count: Int) throws -> String {
        try present()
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

    private func contains(_ outer: AXUIElement, _ inner: AXUIElement) -> Bool {
        var node: AXUIElement? = inner
        for _ in 0..<5 {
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
            if contains(field, now) || contains(now, field) { return }
            try job.pause(0.02)
        }
        throw Refusal("unsupported", "The app did not move the keyboard to this field. Nothing was typed. Click the field, look again, and then type without a place.")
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
            try Input.type(text, web: web, pid: window.pid, job: job)
            try job.pause(0.12)
            guard let field, let value = attribute(field, kAXValueAttribute) as? String else {
                return "Typed the text. The app does not say what the field has now, so check it with a screenshot."
            }
            return "Typed the text. The field\(Place(field, at: .zero).shown) now has: \"\(plainLine(value, limit: 300))\""
        }
    }

    private func clear(_ field: AXUIElement?, web: Bool) throws {
        if let field, let count = attribute(field, kAXNumberOfCharactersAttribute) as? Int ?? (attribute(field, kAXValueAttribute) as? String)?.utf16.count {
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
            for _ in 0..<min(50, max(1, call.count ?? 1)) {
                try job.check()
                try Input.press(chord, pid: window.pid)
            }
            return "Sent \(plainLine(words, limit: 40))."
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
        if call.right == true { return try act { try context(place, option: option) } }
        guard let opener = ancestor(place.element, among: openers, within: 3) else {
            throw Refusal("invalid", "There is no list at this place. Use click, or select with button right for a context menu.")
        }
        try enabled(opener, place)
        guard place.page != nil else { return try act { try popUp(opener, place, option: option) } }
        return try act {
            try present()
            guard webList(opener), focus(opener) else { throw Refusal("unsupported", "This is a menu of the web page itself. Click it, then click the option.") }
            try job.pause(0.05)
            // A closed list goes to the option whose text is typed.
            try Input.type(option, web: true, pid: window.pid, job: job)
            try job.pause(0.25)
            let now = plainLine(attribute(opener, kAXValueAttribute) as? String ?? "", limit: 200)
            guard now.compare(option, options: [.caseInsensitive, .diacriticInsensitive]) == .orderedSame else {
                throw Refusal("unsupported", "The list now shows \"\(now)\". It has no option \"\(plainLine(option, limit: 60))\", or it takes another way.")
            }
            return "Chose \"\(now)\"."
        }
    }

    private func menuItems(_ menu: AXUIElement) -> [(element: AXUIElement, title: String, enabled: Bool, marked: Bool, more: Bool)] {
        elements(menu, kAXChildrenAttribute).compactMap {
            let title = plainLine(attribute($0, kAXTitleAttribute) as? String ?? "", limit: 100)
            guard !title.isEmpty else { return nil }
            return ($0, title, attribute($0, kAXEnabledAttribute) as? Bool ?? true, !(attribute($0, kAXMenuItemMarkCharAttribute) as? String ?? "").isEmpty,
                    !elements($0, kAXChildrenAttribute).isEmpty)
        }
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
        try open()
        let until = ProcessInfo.processInfo.systemUptime + 0.7
        var menu: AXUIElement?
        repeat {
            usleep(12_000)
            menu = openMenu(near: element)
        } while menu == nil && ProcessInfo.processInfo.systemUptime < until
        guard let menu else { return nil }
        AXUIElementSetMessagingTimeout(menu, 0.5)
        let items = menuItems(menu)
        let chosen = option.flatMap { wanted in items.first { same($0.title, wanted) } }
        if let chosen, chosen.enabled, !chosen.more {
            AXUIElementPerformAction(chosen.element, kAXPressAction as CFString)
            return "Chose \"\(chosen.title)\"."
        }
        if AXUIElementPerformAction(menu, kAXCancelAction as CFString) != .success { try Input.press(Chord.parse("escape"), pid: window.pid) }
        let list = items.map { "- " + $0.title + ($0.marked ? " (chosen)" : "") + ($0.enabled ? "" : " (disabled)") }.joined(separator: "\n")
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

    /// The menu bar of the app. It works without opening a menu on the screen.
    func menuBar(_ call: Call) throws -> String {
        guard let bar = elementAttribute(app, kAXMenuBarAttribute) else { throw Refusal("unsupported", "This app has no menu bar.") }
        func inside(_ item: AXUIElement) -> [(element: AXUIElement, title: String, enabled: Bool, marked: Bool, more: Bool)] {
            let list = elements(item, kAXChildrenAttribute)
            if list.count == 1, attribute(list[0], kAXRoleAttribute) as? String == kAXMenuRole { return menuItems(list[0]) }
            return menuItems(item)
        }
        func listed(_ items: [(element: AXUIElement, title: String, enabled: Bool, marked: Bool, more: Bool)]) -> String {
            items.map { "- " + $0.title + ($0.more ? " ▸" : "") + ($0.marked ? " (on)" : "") + ($0.enabled ? "" : " (disabled)") }.joined(separator: "\n")
        }
        let path = call.menu ?? []
        guard path.count <= 8 else { throw Refusal.arguments }
        var items = inside(bar)
        var chosen: (element: AXUIElement, title: String, enabled: Bool, marked: Bool, more: Bool)?
        for name in path {
            guard let next = items.first(where: { same($0.title, name) }) else {
                throw Refusal("invalid", "There is no \"\(plainLine(name, limit: 60))\"\(chosen.map { " in \"" + $0.title + "\"" } ?? ""). There are:\n" + listed(items))
            }
            chosen = next
            items = inside(next.element)
        }
        guard let chosen, items.isEmpty else { return (chosen.map { "\"" + $0.title + "\":\n" } ?? "Menus:\n") + listed(items) }
        point(CGPoint(x: window.frame.midX, y: window.frame.minY + 14), chosen.title)
        return try act {
            // An app validates a nested menu only when it opens. Its shortcut does the same without that.
            if !chosen.enabled {
                guard path.count > 2, let shortcut = shortcut(chosen.element) else {
                    throw Refusal("disabled", "\"\(chosen.title)\" is disabled now. Nothing was done.")
                }
                try present()
                try Input.press(shortcut, pid: window.pid)
                return "Sent the shortcut of \"\(chosen.title)\". Check with a screenshot what it did."
            }
            let result = AXUIElementPerformAction(chosen.element, kAXPressAction as CFString)
            guard result == .success || result == .cannotComplete else { throw Refusal("unsupported", "The app did not carry out \"\(chosen.title)\".") }
            return "Chose \"\(chosen.title)\" in the menu bar."
        }
    }

    private func shortcut(_ item: AXUIElement) -> Chord? {
        guard let key = attribute(item, kAXMenuItemCmdCharAttribute) as? String, key.count == 1, let flags = attribute(item, kAXMenuItemCmdModifiersAttribute) as? Int
        else { return nil }
        // The numbers are those of Carbon: shift, option, control, and no command.
        let words = (flags & 8 == 0 ? ["cmd"] : []) + (flags & 1 != 0 ? ["shift"] : []) + (flags & 2 != 0 ? ["option"] : []) + (flags & 4 != 0 ? ["control"] : [])
        return try? Chord.parse((words + [key.lowercased()]).joined(separator: "+"))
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
    let desk = Desk(around: window.server)
    if window.hidden { NSRunningApplication(processIdentifier: window.server.pid)?.unhide() }
    if window.minimized, let element = window.element { AXUIElementSetAttributeValue(element, kAXMinimizedAttribute as CFString, kCFBooleanFalse) }
    let until = ProcessInfo.processInfo.systemUptime + 3
    while ServerWindow.find(window.server.id)?.shown != true, ProcessInfo.processInfo.systemUptime < until { try job.pause(0.05) }
    desk.restore()
    // It grows out of the Dock, and only at the end its place is the one that counts.
    var last = CGRect.null
    while let now = ServerWindow.find(window.server.id)?.frame, now != last, ProcessInfo.processInfo.systemUptime < until {
        last = now
        try job.pause(0.12)
    }
    DispatchQueue.global().asyncAfter(deadline: .now() + 0.5) { desk.restore() }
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
