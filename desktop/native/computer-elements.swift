import AppKit
import ApplicationServices

/// One element of a window, as the accessibility tree of its app describes it.
struct Node {
    let ref: AXUIElement
    let parent: Int
    let role: String
    let subrole: String
    var name: String
    let value: String
    let frame: CGRect
    /// The part that is not scrolled out of sight.
    let visible: CGRect
    let enabled: Bool
    let focused: Bool
    let selected: Bool
    /// It belongs to a web page.
    let web: Bool
}

private let words: [String: String] = [
    kAXButtonRole: "button", kAXCheckBoxRole: "checkbox", kAXRadioButtonRole: "radio button", kAXPopUpButtonRole: "pop-up",
    kAXMenuButtonRole: "menu button", kAXTextFieldRole: "text field", kAXTextAreaRole: "text area", kAXComboBoxRole: "combo box",
    "AXLink": "link", kAXSliderRole: "slider", kAXIncrementorRole: "stepper", kAXDisclosureTriangleRole: "disclosure",
    kAXRowRole: "row", kAXCellRole: "cell", kAXMenuItemRole: "menu item", kAXColorWellRole: "color well", "AXDateField": "date field",
    "AXSwitch": "switch", "AXTabButton": "tab", "AXHeading": "heading", kAXStaticTextRole: "text", kAXImageRole: "image",
    kAXGroupRole: "group", kAXTableRole: "table", kAXOutlineRole: "outline", kAXListRole: "list", kAXSheetRole: "dialog",
    "AXSecureTextField": "password field", "AXSearchField": "search field", "AXToggle": "switch", "AXPopover": "popover",
]
/// What a person can use. The list with a picture names these.
private let usable: Set<String> = [
    kAXButtonRole, kAXCheckBoxRole, kAXRadioButtonRole, kAXPopUpButtonRole, kAXMenuButtonRole, kAXTextFieldRole, kAXTextAreaRole,
    kAXComboBoxRole, "AXLink", kAXSliderRole, kAXIncrementorRole, kAXDisclosureTriangleRole, kAXRowRole, kAXMenuItemRole,
    kAXColorWellRole, "AXDateField",
]
private let windowButtons = [kAXCloseButtonSubrole: "Close window", kAXMinimizeButtonSubrole: "Minimize window",
                             kAXZoomButtonSubrole: "Zoom window", kAXFullScreenButtonSubrole: "Full screen"]
/// These say nothing to an agent and can have many parts.
private let skipped: Set<String> = [kAXScrollBarRole, kAXColumnRole, kAXMenuBarRole, kAXGrowAreaRole, kAXSplitterRole, kAXValueIndicatorRole]

private let keys = [kAXRoleAttribute, kAXSubroleAttribute, kAXTitleAttribute, kAXDescriptionAttribute, kAXValueAttribute, kAXPositionAttribute,
                    kAXSizeAttribute, kAXEnabledAttribute, kAXFocusedAttribute, kAXSelectedAttribute, kAXPlaceholderValueAttribute,
                    kAXHelpAttribute, kAXChildrenAttribute] as [String]

func isSecret(_ role: String, _ subrole: String) -> Bool { subrole == kAXSecureTextFieldSubrole || role == "AXSecureTextField" }

/// The elements of one window at the time of a picture.
struct Tree {
    private(set) var nodes: [Node] = []
    /// There was more than an agent can use.
    private(set) var cut = false

    static let most = 3000

    init(nodes: [Node]) { self.nodes = nodes }

    init(window: AXUIElement, frame: CGRect, job: Job) throws {
        let started = ProcessInfo.processInfo.systemUptime
        var waiting: [(ref: AXUIElement, parent: Int, clip: CGRect, web: Bool, depth: Int)] = [(window, -1, frame, false, 0)]
        while let next = waiting.popLast() {
            if nodes.count % 64 == 0 { try job.check() }
            guard nodes.count < Self.most, next.depth < 80, ProcessInfo.processInfo.systemUptime - started < 2.5 else {
                cut = true
                break
            }
            var raw: CFArray?
            guard AXUIElementCopyMultipleAttributeValues(next.ref, keys as CFArray, [], &raw) == .success,
                  let list = raw as? [AnyObject], list.count == keys.count else { continue }
            func text(_ i: Int) -> String { (list[i] as? String) ?? "" }
            func flag(_ i: Int) -> Bool? { CFGetTypeID(list[i]) == CFBooleanGetTypeID() ? (list[i] as! Bool) : nil }
            let role = text(0), subrole = text(1)
            guard !role.isEmpty, !skipped.contains(role) else { continue }
            let place = CGRect(origin: point(list[5]) ?? .zero, size: size(list[6]) ?? .zero)
            // A dialog and a popover lie over the window and can be larger than it.
            let over = role == kAXSheetRole || role == "AXPopover"
            // A group can be empty itself while its parts are not.
            let visible = place.isEmpty ? .null : over ? place : place.intersection(next.clip)
            let holds = role == kAXScrollAreaRole || role == "AXWebArea" || role == kAXTableRole || role == kAXOutlineRole
            if holds, !place.isEmpty, visible.isNull || visible.isEmpty { continue }
            let secret = isSecret(role, subrole)
            let value = secret ? "" : list[4] is NSString ? text(4) : (list[4] as? NSNumber).map { "\($0)" } ?? ""
            let name = [text(2), text(3), windowButtons[subrole] ?? "", role == kAXStaticTextRole || role == "AXHeading" ? value : "", text(10), text(11)]
                .first { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty } ?? ""
            let index = nodes.count
            nodes.append(Node(ref: next.ref, parent: next.parent, role: role, subrole: subrole, name: plainLine(name, limit: 100),
                              value: plainLine(value, limit: 100), frame: place, visible: visible, enabled: flag(7) ?? true,
                              focused: flag(8) ?? false, selected: flag(9) ?? false, web: next.web || role == "AXWebArea"))
            var children = (list[12] as? [AnyObject])?.filter { CFGetTypeID($0) == AXUIElementGetTypeID() }.map { $0 as! AXUIElement } ?? []
            // A table can have many thousand rows, and only a few are in sight.
            if role == kAXTableRole || role == kAXOutlineRole {
                let rows = elements(next.ref, kAXVisibleRowsAttribute)
                if !rows.isEmpty { children = rows + (elementAttribute(next.ref, kAXHeaderAttribute).map { [$0] } ?? []) }
            } else if role == kAXListRole, children.count > 200 {
                let near = elements(next.ref, kAXVisibleChildrenAttribute)
                if !near.isEmpty { children = near }
            }
            let clip = (holds || over) && !visible.isNull ? visible : next.clip
            for child in children.prefix(600).reversed() {
                waiting.append((child, index, clip, next.web || role == "AXWebArea", next.depth + 1))
            }
        }
        // The name of a row is what stands in it.
        for index in nodes.indices where nodes[index].role == kAXRowRole && nodes[index].name.isEmpty {
            var texts: [String] = []
            for other in nodes.indices.dropFirst(index + 1).prefix(60) where texts.count < 5 {
                guard inside(other, of: index) else { break }
                let text = [nodes[other].name, nodes[other].value].first { !$0.isEmpty } ?? ""
                if !text.isEmpty, texts.last != text { texts.append(text) }
            }
            nodes[index].name = plainLine(texts.joined(separator: " · "), limit: 120)
        }
    }

    private func inside(_ index: Int, of ancestor: Int) -> Bool {
        var at = nodes[index].parent
        while at >= 0 {
            if at == ancestor { return true }
            at = nodes[at].parent
        }
        return false
    }

    private func row(of index: Int) -> Int? {
        var at = nodes[index].parent
        for _ in 0..<4 where at >= 0 {
            if nodes[at].role == kAXRowRole { return at }
            at = nodes[at].parent
        }
        return nil
    }

    /// The element that a person sees at a point. Parts come after what holds them, and what is on top comes last.
    func at(_ point: CGPoint) -> Int? { nodes.lastIndex { $0.visible.contains(point) } }

    /// A dialog of the window has to be answered before anything under it.
    var dialog: Int? { nodes.lastIndex { $0.role == kAXSheetRole } }

    private func line(_ index: Int, _ place: (CGRect) -> CGRect, number: Int? = nil) -> String {
        let node = nodes[index]
        let at = place(node.visible)
        var parts = ["[\(number ?? index)]", words[node.subrole] ?? words[node.role] ?? node.role.replacingOccurrences(of: "AX", with: "").lowercased()]
        if !node.name.isEmpty { parts.append("\"" + node.name + "\"") }
        parts.append("(\(Int(at.minX)),\(Int(at.minY)) \(Int(at.width))x\(Int(at.height)))")
        if !node.value.isEmpty, node.value != node.name, ![kAXStaticTextRole, "AXHeading", kAXButtonRole, "AXLink"].contains(node.role) {
            if [kAXCheckBoxRole, kAXRadioButtonRole].contains(node.role) || node.subrole == "AXSwitch" || node.subrole == "AXToggle" {
                if node.value != "0" { parts.append(node.value == "2" ? "mixed" : "on") }
            } else { parts.append("value=\"" + node.value + "\"") }
        }
        if !node.enabled { parts.append("disabled") }
        if node.focused { parts.append("focused") }
        if node.selected { parts.append("selected") }
        return parts.joined(separator: " ")
    }

    /// What can be used in the window, one line each.
    func summary(_ place: (CGRect) -> CGRect, limit: Int = 80) -> String {
        let dialog = dialog
        let list = nodes.indices.filter { index in
            let node = nodes[index]
            guard usable.contains(node.role), node.visible.width >= 2, node.visible.height >= 2 else { return false }
            // The cells of a row only repeat its name.
            if node.role == kAXTextFieldRole, !node.focused, let row = row(of: index), nodes[row].name.contains(node.value) { return false }
            return dialog.map { inside(index, of: $0) } ?? true
        }
        // The buttons of the window itself come last.
        let ordered = list.filter { windowButtons[nodes[$0].subrole] == nil } + list.filter { windowButtons[nodes[$0].subrole] != nil }
        var lines = ordered.prefix(limit).map { line($0, place) }
        if dialog != nil { lines.insert("A dialog is open. Answer it first.", at: 0) }
        if ordered.count > limit { lines.append("… \(ordered.count - limit) more. Use find.") }
        if lines.isEmpty { lines.append("The app describes no elements here. Use coordinates.") }
        return lines.joined(separator: "\n")
    }

    /// `number` gives an element the number that an agent uses for it.
    func find(_ text: String, role: String, limit: Int = 50, number: ((Node) -> Int)? = nil, _ place: (CGRect) -> CGRect) -> String {
        let wanted = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let kind = role.lowercased()
        let list = nodes.indices.filter {
            let node = nodes[$0]
            guard node.visible.width >= 1, node.visible.height >= 1 else { return false }
            let word = words[node.subrole] ?? words[node.role] ?? ""
            guard kind.isEmpty || word == kind || node.role.lowercased() == kind || node.role.lowercased() == "ax" + kind else { return false }
            return wanted.isEmpty || node.name.range(of: wanted, options: [.caseInsensitive, .diacriticInsensitive]) != nil
                || node.value.range(of: wanted, options: [.caseInsensitive, .diacriticInsensitive]) != nil
        }
        guard !list.isEmpty else { return "Nothing in this window matches." + (cut ? " It has more elements than can be read, so look at the picture too." : "") }
        return list.prefix(limit).map { line($0, place, number: number?(nodes[$0])) }.joined(separator: "\n") + (list.count > limit ? "\n… \(list.count - limit) more." : "")
    }
}

/// The page that an element belongs to, if any.
func page(of element: AXUIElement) -> URL? {
    var node: AXUIElement? = element
    for _ in 0..<80 {
        guard let current = node else { return nil }
        if attribute(current, kAXRoleAttribute) as? String == "AXWebArea" {
            let address = attribute(current, kAXURLAttribute)
            return (address as? URL) ?? (address as? String).flatMap(URL.init(string:)) ?? URL(string: "about:blank")
        }
        node = elementAttribute(current, kAXParentAttribute)
    }
    return nil
}
