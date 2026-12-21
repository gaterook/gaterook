import AppKit
import ApplicationServices

enum WindowInput: Equatable {
    case mouse(Action, CGPoint, end: CGPoint?, delta: Int?)
    case text(String)

    init(action: Action, data: [String: Any]) throws {
        guard action.usesInput else { throw Failure.invalid }
        if action == .typeText {
            guard data.count == 1, let text = data["text"] as? String, !text.isEmpty, text.utf8.count <= 512,
                  text.unicodeScalars.allSatisfy({ scalar in
                      switch scalar.properties.generalCategory {
                      case .control, .format, .lineSeparator, .paragraphSeparator: return false
                      default: return true
                      }
                  }) else { throw Failure.invalid }
            self = .text(text)
            return
        }
        func integer(_ key: String, in range: ClosedRange<Int> = 0...999) throws -> Int {
            guard let number = data[key] as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
                  let value = Int(exactly: number.doubleValue), range.contains(value) else { throw Failure.invalid }
            return value
        }
        let point = try CGPoint(x: integer("x"), y: integer("y"))
        var end: CGPoint?
        var delta: Int?
        if action == .drag {
            end = try CGPoint(x: integer("endX"), y: integer("endY"))
            guard data.count == 4, point != end else { throw Failure.invalid }
        } else if action == .scroll {
            delta = try integer("delta", in: -10...10)
            guard data.count == 3, delta != 0 else { throw Failure.invalid }
        } else {
            guard data.count == 2 else { throw Failure.invalid }
        }
        self = .mouse(action, point, end: end, delta: delta)
    }
}

// Input commands leave stdin open. After the native decision, main must check
// the exact pending command with the core before releasing one more byte.
func readRequestBody(_ pipe: FileHandle, interactive: Bool) throws -> Data {
    var bytes = Data()
    var chunk = [UInt8](repeating: 0, count: 4097)
    // FileHandle.read(upToCount:) can wait for EOF on a socket. The parent
    // keeps the socket open until it receives the review signal.
    while true {
        let count = Darwin.read(pipe.fileDescriptor, &chunk, 4097 - bytes.count)
        if count < 0 && errno == EINTR { continue }
        guard count >= 0 else { throw Failure.cancelled }
        if count == 0 { break }
        bytes.append(contentsOf: chunk.prefix(count))
        if interactive, let separator = bytes.firstIndex(of: 0x0a) {
            guard separator == bytes.count - 1 else { throw Failure.invalid }
            return bytes.dropLast()
        }
        guard bytes.count <= 4096 else { throw Failure.invalid }
    }
    guard !interactive else { throw Failure.invalid }
    return bytes
}

func confirmInputLease(_ input: FileHandle, _ output: FileHandle) throws {
    try output.write(contentsOf: Data([0x3f]))
    guard try input.read(upToCount: 2) == Data([1]),
          try input.read(upToCount: 1) == nil else { throw Failure.cancelled }
}

// This image stays inside the helper. Use the same window-local coordinates as
// dispatch, including for windows on displays with negative screen coordinates.
@MainActor
private final class MarkedWindow: NSView {
    override var isFlipped: Bool { true }
    var image: NSImage!
    var marker = NSBezierPath()

    override func draw(_ dirtyRect: NSRect) {
        image.draw(in: bounds, from: .zero, operation: .copy, fraction: 1, respectFlipped: true, hints: nil)
        marker.lineJoinStyle = .round
        for (color, thickness) in [(NSColor.black, 6.0), (.white, 4.0), (.systemRed, 2.5)] {
            color.setStroke()
            marker.lineWidth = thickness
            marker.stroke()
        }
    }
}

@MainActor
func inputPreview(_ image: NSImage, frame: CGRect, input: WindowInput, field: CGRect?,
                  screen: CGSize) throws -> NSView {
    let width = min(820, screen.width - 140)
    let textHeight: CGFloat = field == nil ? 0 : 104
    let height = min(540, screen.height - 325 - textHeight)
    guard height >= 100, width >= 300, frame.width > 0, frame.height > 0 else { throw Failure.unsupported }
    let scale = min(1, width / frame.width, height / frame.height)
    let size = CGSize(width: frame.width * scale, height: frame.height * scale)
    let container = NSView(frame: CGRect(x: 0, y: 0, width: max(min(width, 440), size.width), height: size.height + textHeight))
    let view = MarkedWindow(frame: CGRect(origin: CGPoint(x: (container.frame.width - size.width) / 2, y: textHeight), size: size))
    view.image = image
    container.addSubview(view)
    let marker = view.marker
    switch input {
    case .mouse(_, let raw, let end, _):
        func local(_ p: CGPoint) -> CGPoint {
            let location = inputPoint(p, in: frame)
            return CGPoint(x: (location.x - frame.minX) * scale, y: (location.y - frame.minY) * scale)
        }
        let start = local(raw)
        marker.appendOval(in: CGRect(x: start.x - 10, y: start.y - 10, width: 20, height: 20))
        if let end {
            let destination = local(end)
            let angle = atan2(destination.y - start.y, destination.x - start.x)
            marker.move(to: start)
            marker.line(to: destination)
            for offset in [-0.55, 0.55] {
                marker.move(to: destination)
                marker.line(to: CGPoint(x: destination.x - 14 * cos(angle + offset),
                                        y: destination.y - 14 * sin(angle + offset)))
            }
        }
    case .text(let text):
        guard let field, !field.isEmpty, frame.contains(field) else { throw Failure.protected }
        marker.appendRect(CGRect(x: (field.minX - frame.minX) * scale, y: (field.minY - frame.minY) * scale,
                                 width: field.width * scale, height: field.height * scale))
        let scroll = NSScrollView(frame: CGRect(x: 0, y: 0, width: container.frame.width, height: textHeight - 10))
        scroll.borderType = .bezelBorder
        scroll.hasVerticalScroller = true
        let content = NSTextView(frame: CGRect(origin: .zero, size: scroll.contentSize))
        content.isEditable = false
        content.isSelectable = false
        content.isRichText = false
        content.isVerticallyResizable = true
        content.autoresizingMask = [.width]
        content.textContainer?.widthTracksTextView = true
        content.textContainerInset = NSSize(width: 4, height: 6)
        content.font = .monospacedSystemFont(ofSize: 14, weight: .regular)
        content.string = text
        content.setAccessibilityLabel("Text to insert")
        scroll.documentView = content
        container.addSubview(scroll)
    }
    return container
}

@MainActor
func reviewInput(_ request: Request, _ window: Window) async throws {
    guard let input = request.body.input, request.body.windowToken != nil else { throw Failure.invalid }
    try inspectWindow(request, window)
    try focusWindow(request, window)
    let target = try InputTarget(request, window)
    let (data, frame) = try await CaptureWindow.reviewImage(window.target, request: request)
    guard frame == target.frame, let image = NSImage(data: data), let screen = NSScreen.main,
          NSWorkspace.shared.frontmostApplication?.processIdentifier == window.app.processIdentifier
    else { throw Failure.gone }
    let preview = try inputPreview(image, frame: frame, input: input, field: target.fieldFrame,
                                   screen: screen.visibleFrame.size)
    let action: String
    let detail: String
    switch input {
    case .mouse(let kind, let start, let end, let delta):
        switch kind {
        case .mouseMove: action = "Move pointer"
        case .click: action = "Click"
        case .doubleClick: action = "Double-click"
        case .scroll:
            guard let delta else { throw Failure.invalid }
            action = "Scroll " + (delta > 0 ? "down" : "up") + " " + String(abs(delta)) + (abs(delta) == 1 ? " line" : " lines")
        case .drag: action = "Drag"
        default: throw Failure.invalid
        }
        func percent(_ point: CGPoint) -> String {
            String(format: "%.1f%% across, %.1f%% down", point.x / 10, point.y / 10)
        }
        detail = "The circle marks the target at " + percent(start) + "." +
            (end.map { " Drag to the arrow at " + percent($0) + "." } ?? "")
    case .text:
        action = target.replacementLength == 0 ? "Insert text" : "Replace selection"
        detail = target.replacementLength == 0 ? "Insert the text below in the marked field." :
            "Replace the current selection in the marked field with the text below."
    }
    preview.setAccessibilityLabel(detail)
    try window.check(request)
    try reviewWindow(request, message: "Allow Codex to act in " + window.target.grant.name + "?",
                     detail: window.target.grant.bundleId + "\n" + detail + " This preview stays on your Mac.",
                     accessory: preview, button: action)
    try window.check(request)
    // macOS may already have restored the reviewed window as the alert closed.
    guard NSApp.isActive || NSWorkspace.shared.frontmostApplication?.processIdentifier == window.app.processIdentifier,
          let focused = attribute(window.appElement, kAXFocusedWindowAttribute), CFEqual(focused, window.element)
    else { throw Failure.gone }
    try focusWindow(request, window)
    try request.check()
    try confirmInputLease(.standardInput, .standardOutput)
    try target.perform()
}
