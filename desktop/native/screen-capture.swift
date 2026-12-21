import AppKit
import ScreenCaptureKit

private func pictureSize(_ width: Int, _ height: Int) -> (Int, Int) {
    let fit = min(1, 1280 / Double(max(width, height)))
    return (max(1, Int((Double(width) * fit).rounded())), max(1, Int((Double(height) * fit).rounded())))
}

// Redraw into a fresh, bounded bitmap. Only JPEG pixels leave this process.
func screenshotJPEG(_ image: CGImage, pinned: Bool = false) throws -> Data {
    let (width, height) = pictureSize(image.width, image.height)
    guard let context = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0,
                                  space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)
    else { throw CocoaError(.coderInvalidValue) }
    context.interpolationQuality = .high
    context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
    guard let pixels = context.makeImage() else { throw CocoaError(.coderInvalidValue) }
    let bitmap = NSBitmapImageRep(cgImage: pixels)
    // Workspace images cross the 1 MiB authenticated IPC frame in two layers of base64.
    let limit = pinned ? 512 * 1024 : 1024 * 1024
    for quality in [0.85, 0.65, 0.45, 0.25] {
        if let data = bitmap.representation(using: .jpeg, properties: [.compressionFactor: quality]),
           data.count <= limit { return data }
    }
    throw CocoaError(.coderInvalidValue)
}

struct CaptureWindow: Equatable {
    let id: CGWindowID
    let owner: pid_t
    let frame: CGRect

    // AX and the window server both use top-left screen coordinates. Geometry disambiguates a
    // window ID within one PID, never a rectangle to copy from the display.
    static func select(_ windows: [CaptureWindow], owner: pid_t, focused: CGRect?) -> CaptureWindow? {
        let matches = windows.filter { $0.owner == owner && (focused == nil || $0.frame == focused) }
        return matches.count == 1 ? matches[0] : nil
    }

    // Multiple AX windows can have the same frame, including a window on another Space.
    // Reject ambiguity on either side of the match, even for an already approved token.
    static func match(_ sources: [CaptureWindow], owner: pid_t, frames: [CGRect?], index: Int) -> CaptureWindow? {
        guard let frame = frames[index], frames.filter({ $0 == frame }).count == 1,
              let source = select(sources, owner: owner, focused: frame),
              sources.filter({ $0.id == source.id }).count == 1 else { return nil }
        return source
    }

    static func visible() throws -> [[String: Any]] {
        guard CGPreflightScreenCaptureAccess() else { throw Failure.permission }
        guard let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements],
                                                     kCGNullWindowID) as? [[String: Any]] else { throw Failure.gone }
        return list
    }

    static func candidates(_ list: [[String: Any]], owner: pid_t) throws -> [CaptureWindow] {
        try list.compactMap { info -> CaptureWindow? in
            guard info[kCGWindowOwnerPID as String] as? pid_t == owner else { return nil }
            guard let layer = info[kCGWindowLayer as String] as? Int,
                  layer != NSWindow.Level.modalPanel.rawValue else { throw Failure.protected }
            guard layer == NSWindow.Level.normal.rawValue else { return nil }
            guard let id = info[kCGWindowNumber as String] as? CGWindowID, id != kCGNullWindowID,
                  let sharing = info[kCGWindowSharingState as String] as? UInt32,
                  sharing != CGWindowSharingType.none.rawValue,
                  info[kCGWindowIsOnscreen as String] as? Bool == true,
                  let alpha = info[kCGWindowAlpha as String] as? Double, alpha > 0,
                  let bounds = info[kCGWindowBounds as String] as? NSDictionary,
                  let frame = CGRect(dictionaryRepresentation: bounds), !frame.isEmpty, !frame.isInfinite
            else { throw Failure.protected }
            return CaptureWindow(id: id, owner: owner, frame: frame)
        }
    }

    static func resolve(_ list: [[String: Any]], owner: pid_t, focused: CGRect?) throws -> CaptureWindow {
        guard let selected = select(try candidates(list, owner: owner), owner: owner, focused: focused)
        else { throw Failure.empty }
        return selected
    }

    @MainActor
    static func reviewImage(_ target: TaskApplication, request: Request) async throws -> (Data, CGRect) {
        guard CGPreflightScreenCaptureAccess() else { throw Failure.permission }
        // Only legacy, unpinned requests support a single visible window without Accessibility.
        let pinned = request.body.windowToken != nil
        let window = try (pinned || AXIsProcessTrusted()) ? Window(target, request: request) : nil
        func current() throws -> CaptureWindow {
            try target.check(request)
            guard CGPreflightScreenCaptureAccess() else { throw Failure.permission }
            var focused: CGRect?
            if let window {
                try inspectWindow(request, window)
                try window.check(request)
                guard let frame = bounds(window.element) else { throw Failure.gone }
                focused = frame
            }
            let source = try resolve(visible(), owner: target.app.processIdentifier, focused: focused)
            if let token = request.body.windowToken {
                guard source.token(run: request.run, instance: request.instance) == token else { throw Failure.gone }
            }
            return source
        }
        let selected = try current()
        let image: CGImage
        if #available(macOS 14, *) {
            let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true)
            guard let source = content.windows.first(where: { $0.windowID == selected.id }),
                  source.owningApplication?.processID == selected.owner,
                  source.owningApplication?.bundleIdentifier == target.grant.bundleId,
                  source.isOnScreen, source.windowLayer == 0, source.frame == selected.frame,
                  try current() == selected else { throw Failure.gone }
            let filter = SCContentFilter(desktopIndependentWindow: source)
            let config = SCStreamConfiguration()
            (config.width, config.height) = pictureSize(Int(source.frame.width), Int(source.frame.height))
            config.ignoreShadowsSingleWindow = true
            config.capturesAudio = false
            config.showsCursor = false
            if #available(macOS 14.2, *) { config.includeChildWindows = false }
            image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config)
        } else {
            // Older systems support a single-window image tied to this exact WindowServer ID.
            guard let frame = CGWindowListCreateImage(.null, .optionIncludingWindow, selected.id, [.boundsIgnoreFraming])
            else { throw Failure.unsupported }
            image = frame
        }
        let data = try screenshotJPEG(image, pinned: pinned)
        guard try current() == selected else { throw Failure.gone }
        return (data, selected.frame)
    }

    @MainActor
    static func screenshot(_ target: TaskApplication, request: Request) async throws -> Data {
        guard request.action == .screenshot else { throw Failure.invalid }
        let (data, frame) = try await reviewImage(target, request: request)
        if request.body.windowToken != nil {
            // Preview the encoded bytes once. Never capture again after the user approves.
            guard let picture = NSImage(data: data), let screen = NSScreen.main else { throw Failure.unsupported }
            let size = screen.visibleFrame.size
            let scale = min(1, min(size.width - 120, 860) / picture.size.width,
                            min(size.height - 320, 620) / picture.size.height)
            guard scale > 0 else { throw Failure.unsupported }
            let preview = NSImageView(frame: NSRect(origin: .zero, size: NSSize(width: picture.size.width * scale,
                                                                                height: picture.size.height * scale)))
            preview.image = picture
            preview.imageScaling = .scaleProportionallyDown
            preview.setAccessibilityLabel("Screenshot of the selected \(target.grant.name) window")
            try reviewWindow(request, message: "Share this screenshot with Codex?",
                             detail: "\(target.grant.name) · \(target.grant.bundleId)\nCodex and its model provider will receive this image. Check it for private information before sharing.",
                             accessory: preview, button: "Share screenshot")
            let window = try Window(target, request: request)
            try inspectWindow(request, window)
            try window.check(request)
            guard bounds(window.element) == frame else { throw Failure.gone }
        }
        return data
    }
}
