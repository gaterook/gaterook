import AppKit
import ScreenCaptureKit

private func pictureSize(_ width: Int, _ height: Int) -> (Int, Int) {
    let fit = min(1, 1280 / Double(max(width, height)))
    return (max(1, Int((Double(width) * fit).rounded())), max(1, Int((Double(height) * fit).rounded())))
}

// Redraw into a fresh, bounded bitmap. No display metadata or files leave the chooser.
func screenshotJPEG(_ image: CGImage) throws -> Data {
    let (width, height) = pictureSize(image.width, image.height)
    guard let context = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0,
                                  space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)
    else { throw CocoaError(.coderInvalidValue) }
    context.interpolationQuality = .high
    context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
    guard let pixels = context.makeImage() else { throw CocoaError(.coderInvalidValue) }
    let bitmap = NSBitmapImageRep(cgImage: pixels)
    for quality in [0.85, 0.65, 0.45, 0.25] {
        if let data = bitmap.representation(using: .jpeg, properties: [.compressionFactor: quality]),
           data.count <= 1024 * 1024 { return data }
    }
    throw CocoaError(.coderInvalidValue)
}

// Match the app's activation guard. A click that brings the alert forward cannot authorize a picture.
struct ShareDelay {
    private var start: TimeInterval?
    mutating func focused(at now: TimeInterval) { start = now }
    mutating func blur() { start = nil }
    func ready(at now: TimeInterval) -> Bool { start.map { now - $0 >= 0.7 } ?? false }
}

@MainActor
private final class ShareButton: NSObject {
    private let button: NSButton
    private let menu: NSPopUpButton
    private var delay = ShareDelay()
    private var timer: Timer?

    init(alert: NSAlert, menu: NSPopUpButton) {
        self.menu = menu
        button = alert.addButton(withTitle: "Share once")
        button.isEnabled = false
        super.init()
        menu.target = self
        menu.action = #selector(enable)
        let center = NotificationCenter.default
        center.addObserver(self, selector: #selector(arm), name: NSWindow.didBecomeKeyNotification, object: alert.window)
        center.addObserver(self, selector: #selector(clear), name: NSWindow.didResignKeyNotification, object: alert.window)
    }

    @objc func clear() {
        timer?.invalidate()
        timer = nil
        delay.blur()
        button.isEnabled = false
    }

    @objc private func arm() {
        clear()
        delay.focused(at: ProcessInfo.processInfo.systemUptime)
        let timer = Timer(timeInterval: 0.71, target: self, selector: #selector(enable), userInfo: nil, repeats: false)
        self.timer = timer
        RunLoop.main.add(timer, forMode: .modalPanel)
    }

    @objc private func enable() {
        button.isEnabled = delay.ready(at: ProcessInfo.processInfo.systemUptime) && button.window?.isKeyWindow == true
            && menu.selectedTag() > 0
    }
}

@MainActor
struct TaskDisplay {
    private let id: CGDirectDisplayID
    private let bounds: CGRect
    private let name: String

    private init?(_ screen: NSScreen) {
        guard let number = screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber else {
            return nil
        }
        id = number.uint32Value
        bounds = CGDisplayBounds(id)
        guard CGDisplayIsActive(id) != 0, !bounds.isEmpty else { return nil }
        name = screen.localizedName
    }

    private var current: Bool {
        NSScreen.screens.compactMap(TaskDisplay.init).contains { $0.id == id && $0.bounds == bounds && $0.name == name }
    }

    // The agent cannot choose a display. The menu and names stay in this process.
    static func choose(for task: String) throws -> TaskDisplay? {
        let displays = NSScreen.screens.compactMap(TaskDisplay.init)
        guard !displays.isEmpty else { throw CocoaError(.featureUnsupported) }
        let alert = NSAlert()
        alert.messageText = "Share one screenshot?"
        alert.informativeText = "GateRook will send everything visible on the selected display to the agent for task "
            + task + " and its model provider. Hide any private information first."
        alert.addButton(withTitle: "Cancel")
        let menu = NSPopUpButton(frame: NSRect(x: 0, y: 0, width: 340, height: 28))
        menu.setAccessibilityLabel("Display to share")
        if displays.count > 1 { menu.addItem(withTitle: "Choose a display…") }
        for (index, display) in displays.enumerated() {
            let rect = display.bounds
            let place: String
            if display.id == CGMainDisplayID() { place = "Main" }
            else if rect.maxX <= 0 { place = "Left" }
            else if rect.minX >= CGDisplayBounds(CGMainDisplayID()).width { place = "Right" }
            else { place = rect.maxY <= 0 ? "Above" : "Below" }
            let title = "\(index + 1). \(display.name) — \(place) (\(Int(rect.width)) × \(Int(rect.height)))"
            menu.addItem(withTitle: title)
            menu.lastItem?.tag = index + 1
        }
        alert.accessoryView = menu
        let confirm = ShareButton(alert: alert, menu: menu)
        defer { confirm.clear() }
        NSApp.activate(ignoringOtherApps: true)
        guard alert.runModal() == .alertSecondButtonReturn, displays.indices.contains(menu.selectedTag() - 1)
        else { return nil }
        alert.window.orderOut(nil)
        return displays[menu.selectedTag() - 1]
    }

    func screenshot(check: () throws -> Void) async throws -> Data {
        try check()
        guard current else { throw CocoaError(.featureUnsupported) }
        let image: CGImage
        if #available(macOS 14, *) {
            let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
            guard let display = content.displays.first(where: { $0.displayID == id }), current
            else { throw CocoaError(.featureUnsupported) }
            let own = content.windows.filter { $0.owningApplication?.processID == getpid() }
            let filter = SCContentFilter(display: display, excludingWindows: own)
            let config = SCStreamConfiguration()
            (config.width, config.height) = pictureSize(display.width, display.height)
            config.capturesAudio = false
            try check()
            image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config)
        } else {
            // The single-image ScreenCaptureKit API arrived in macOS 14.
            guard let frame = CGDisplayCreateImage(id) else { throw CocoaError(.featureUnsupported) }
            image = frame
        }
        guard current else { throw CocoaError(.featureUnsupported) }
        return try screenshotJPEG(image)
    }
}
