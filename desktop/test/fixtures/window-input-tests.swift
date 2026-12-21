import AppKit
import ApplicationServices

// Build events in memory. Never post them or inspect any live application in this fixture.
@MainActor
func runWindowInputTests() {
    let frame = CGRect(x: -2000, y: 100, width: 2000, height: 1000)
    let start = CGPoint(x: 0, y: 0)
    let end = CGPoint(x: 999, y: 999)
    let p = inputPoint(start, in: frame)
    let q = inputPoint(end, in: frame)
    precondition(p == CGPoint(x: -1999, y: 100.5) && q == CGPoint(x: -1, y: 1099.5))
    let tiny = CGRect(x: 0, y: 0, width: 5, height: 1)
    precondition(tiny.contains(inputPoint(end, in: tiny)))
    func plan(_ action: Action, end: CGPoint? = nil, delta: Int? = nil) -> [PointerStep]? {
        try? PointerStep.plan(.mouse(action, start, end: end, delta: delta), in: frame)
    }
    precondition(plan(.click)?.map(\.type) == [.leftMouseDown, .leftMouseUp])
    let twice = plan(.doubleClick)!
    precondition(twice.map(\.clicks) == [1, 1, 2, 2])
    precondition(twice.map(\.type) == [.leftMouseDown, .leftMouseUp, .leftMouseDown, .leftMouseUp])
    precondition(plan(.mouseMove)?.map(\.type) == [.mouseMoved])
    precondition(plan(.scroll, delta: 10)?.first?.lines == -10)
    precondition(plan(.scroll, delta: -1)?.first?.lines == 1)
    precondition(plan(.scroll, delta: 11) == nil && plan(.scroll, delta: 0) == nil)
    precondition(plan(.drag, end: start) == nil && plan(.drag) == nil)
    let drag = plan(.drag, end: end)!
    precondition(drag.count == 14 && drag.first?.type == .leftMouseDown && drag.last?.type == .leftMouseUp)
    precondition(drag.dropFirst().dropLast().allSatisfy { $0.type == .leftMouseDragged && frame.contains($0.point) })
    precondition(drag.first?.point == p && drag.last?.point == q)

    let window = CaptureWindow(id: 123, owner: 4, frame: frame)
    for step in twice + drag + plan(.mouseMove)! + plan(.scroll, delta: 3)! {
        let event = try! step.event(in: window)
        precondition(event.type == step.type && NSEvent(cgEvent: event)?.windowNumber == Int(window.id))
        precondition(abs(event.location.x - (step.point.x - frame.minX)) < 0.01)
        precondition(abs(event.location.y - (step.point.y - frame.minY)) < 0.01)
        precondition(event.flags.isEmpty)
        if step.type != .scrollWheel {
            precondition(event.getIntegerValueField(.mouseEventWindowUnderMousePointer) == 123)
            precondition(event.getIntegerValueField(.mouseEventWindowUnderMousePointerThatCanHandleThisEvent) == 123)
        }
        if step.clicks > 0 {
            precondition(event.getIntegerValueField(.mouseEventClickState) == step.clicks)
        }
        if step.type == .scrollWheel {
            precondition(event.getIntegerValueField(.scrollWheelEventDeltaAxis1) == -3)
        }
    }

    let points = drag.map(\.point)
    precondition(clearInputPath(points, window: window) { _ in window.id })
    precondition(!clearInputPath(points, window: window) { point in abs(point.x + 970) <= 0.5 ? 124 : window.id })
    precondition(!clearInputPath([p], window: window) { _ in 124 })
    precondition(!clearInputPath([p], window: window) { _ in nil })
    precondition(!clearInputPath([.zero], window: window) { _ in window.id })
    precondition(!clearInputPath([], window: window) { _ in window.id })

    func node(_ role: String, subrole: String? = nil, enabled: Bool? = true, modal: Bool = false, secret: Bool = false) -> Bool {
        allowedInputNode(role: role, subrole: subrole, enabled: enabled, modal: modal, protected: secret)
    }
    precondition(node(kAXButtonRole) && node(kAXGroupRole, enabled: nil))
    precondition(!node("AXWebArea") && !node(kAXMenuItemRole) && !node(kAXWindowRole))
    precondition(!node(kAXSheetRole) && !node(kAXTextFieldRole, subrole: kAXSecureTextFieldSubrole))
    precondition(!node(kAXGroupRole, modal: true) && !node(kAXGroupRole, secret: true))
    precondition(!node(kAXButtonRole, enabled: false) && !node(kAXButtonRole, subrole: kAXCloseButtonSubrole))

    func field(_ role: String = kAXTextFieldRole, subrole: String? = nil, start: Int = 0, length: Int = 0,
               count: Int = 0, writable: Bool = false, whole: Bool = true) -> EditSelection? {
        try? EditSelection(role: role, subrole: subrole, range: CFRange(location: start, length: length),
                           count: count, selectedWritable: writable, valueWritable: whole)
    }
    precondition(field()?.key == kAXValueAttribute && field(whole: false) == nil)
    precondition(field(count: 1) == nil && field(length: 1, count: 1) == nil && field(kAXTextAreaRole) == nil)
    precondition(field(start: 1) == nil && field(count: -1) == nil && field(length: .max, count: 1, writable: true) == nil)
    precondition(field(subrole: kAXSecureTextFieldSubrole, writable: true) == nil)
    precondition(field(kAXStaticTextRole, writable: true) == nil)
    let edit = field(kAXTextAreaRole, start: 2, length: 4, count: 8, writable: true)
    precondition(edit?.key == kAXSelectedTextAttribute && edit?.length == 4)
    precondition(edit != field(kAXTextAreaRole, start: 3, length: 4, count: 8, writable: true))
    precondition(edit != field(kAXTextAreaRole, start: 2, length: 4, count: 9, writable: true))
}
