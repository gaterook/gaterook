import AppKit

/// Shows the person where an agent acts. The arrow lies right over the window of the agent, so other windows cover it
/// like that window. It takes no clicks, and it is in none of the pictures.
@MainActor
final class PointerSign {
    private final class Drawing: NSView {
        static let size = NSSize(width: 240, height: 76)
        /// The tip of the arrow, from the top left.
        static let tip = CGPoint(x: 26, y: 24)
        var words = ""
        override var isFlipped: Bool { true }

        override func draw(_ dirtyRect: NSRect) {
            let color = NSColor(srgbRed: 108 / 255, green: 86 / 255, blue: 238 / 255, alpha: 1)
            let tip = Self.tip
            color.withAlphaComponent(0.16).setFill()
            NSBezierPath(ovalIn: CGRect(x: tip.x - 20, y: tip.y - 20, width: 40, height: 40)).fill()
            let arrow = NSBezierPath()
            arrow.move(to: tip)
            for (x, y) in [(3.5, 19.0), (8.2, 13.6), (15.4, 13.2)] { arrow.line(to: CGPoint(x: tip.x + x, y: tip.y + y)) }
            arrow.close()
            arrow.lineJoinStyle = .round
            arrow.lineWidth = 3.5
            NSColor.white.setStroke()
            arrow.stroke()
            color.setFill()
            arrow.fill()
            guard !words.isEmpty else { return }
            let text = NSAttributedString(string: words, attributes: [.font: NSFont.systemFont(ofSize: 12, weight: .semibold), .foregroundColor: NSColor.white])
            let width = min(text.size().width, bounds.width - tip.x - 32), height = text.size().height
            let label = CGRect(x: tip.x + 12, y: tip.y + 20, width: width + 18, height: height + 8)
            color.setFill()
            NSBezierPath(roundedRect: label, xRadius: 8, yRadius: 8).fill()
            text.draw(with: CGRect(x: label.minX + 9, y: label.minY + 4, width: width + 1, height: height), options: [.usesLineFragmentOrigin, .truncatesLastVisibleLine])
        }
    }

    private let panel = NSPanel(contentRect: NSRect(origin: .zero, size: Drawing.size), styleMask: [.borderless, .nonactivatingPanel],
                                backing: .buffered, defer: true)
    private let drawing = Drawing(frame: NSRect(origin: .zero, size: Drawing.size))
    private var rest: Timer?

    init() {
        panel.contentView = drawing
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = false
        panel.ignoresMouseEvents = true
        panel.hidesOnDeactivate = false
        panel.isReleasedWhenClosed = false
        panel.animationBehavior = .none
        panel.collectionBehavior = [.transient, .ignoresCycle, .fullScreenAuxiliary]
        panel.setAccessibilityElement(false)
    }

    /// The point is in points from the top left of the first screen.
    func show(at point: CGPoint, over window: CGWindowID, words: String) {
        guard let top = NSScreen.screens.first?.frame.maxY, ServerWindow.find(window)?.shown == true else { return hide() }
        let origin = NSPoint(x: point.x - Drawing.tip.x, y: top - point.y - (Drawing.size.height - Drawing.tip.y))
        drawing.words = words
        drawing.needsDisplay = true
        let moves = panel.isVisible && !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
        if moves {
            NSAnimationContext.runAnimationGroup { context in
                context.duration = 0.18
                panel.animator().setFrameOrigin(origin)
            }
        } else { panel.setFrameOrigin(origin) }
        panel.order(.above, relativeTo: Int(window))
        rest?.invalidate()
        rest = Timer.scheduledTimer(withTimeInterval: 2.5, repeats: false) { [weak self] _ in
            MainActor.assumeIsolated { self?.hide() }
        }
    }

    func hide() {
        rest?.invalidate()
        rest = nil
        panel.orderOut(nil)
    }
}
