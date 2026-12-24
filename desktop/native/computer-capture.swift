import AppKit
import ScreenCaptureKit

/// A picture of a window, and which part of the screen its pixels stand for.
struct Shot {
    let jpeg: Data
    let width: Int
    let height: Int
    /// In points from the top left of the first screen. It is larger than the window when a popover hangs over the edge.
    let area: CGRect
    /// Where the window was.
    let window: CGRect

    /// The point of the screen under a pixel, also after the window has moved.
    func screen(_ x: Double, _ y: Double, now: CGRect) -> CGPoint {
        CGPoint(x: area.minX + (x + 0.5) * area.width / CGFloat(width) + now.minX - window.minX,
                y: area.minY + (y + 0.5) * area.height / CGFloat(height) + now.minY - window.minY)
    }
    func pixels(_ rect: CGRect) -> CGRect {
        let scale = CGFloat(width) / area.width
        return CGRect(x: ((rect.minX - area.minX) * scale).rounded(), y: ((rect.minY - area.minY) * scale).rounded(),
                      width: (rect.width * scale).rounded(), height: (rect.height * scale).rounded())
    }
}

/// How large a picture gets: sharp on a small window, and within what the models read on a large one.
func pictureScale(_ area: CGSize, side: CGFloat, pixels: CGFloat = 1_200_000) -> CGFloat {
    guard area.width > 0, area.height > 0 else { return 1 }
    return min(2, side / max(area.width, area.height), (pixels / (area.width * area.height)).squareRoot())
}

func jpeg(_ image: CGImage, limit: Int = 512 * 1024, qualities: [Double] = [0.75, 0.6, 0.45, 0.3]) throws -> Data {
    let bitmap = NSBitmapImageRep(cgImage: image)
    for quality in qualities {
        if let data = bitmap.representation(using: .jpeg, properties: [.compressionFactor: quality]), data.count <= limit { return data }
    }
    throw Refusal("unsupported", "The picture is too large. Ask for a smaller part with zoom.")
}

/// Takes pictures of single windows. What lies over them on the screen never gets into a picture.
@available(macOS 14.0, *)
final class Camera {
    private let lock = NSLock()
    private var known: [CGWindowID: SCWindow] = [:]

    private func wait<T>(_ work: @escaping () async throws -> T) throws -> T {
        let done = DispatchSemaphore(value: 0)
        var result: Result<T, Error> = .failure(Refusal("unsupported", "The window could not be captured. Try again."))
        let task = Task.detached {
            do { result = .success(try await work()) } catch { result = .failure(error) }
            done.signal()
        }
        if done.wait(timeout: .now() + 8) == .timedOut {
            task.cancel()
            throw Refusal("unsupported", "The window could not be captured in time. Try again.")
        }
        return try result.get()
    }

    private func source(_ id: CGWindowID, fresh: Bool = false) throws -> SCWindow {
        lock.lock()
        let kept = known[id]
        lock.unlock()
        if let kept, !fresh { return kept }
        let content = try wait { try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false) }
        guard let window = content.windows.first(where: { $0.windowID == id }) else {
            throw Refusal("gone", "This window is closed. List the windows again.")
        }
        lock.lock()
        if known.count > 40 { known.removeAll() }
        known[id] = window
        lock.unlock()
        return window
    }

    private func image(_ window: ServerWindow, scale: CGFloat) throws -> CGImage {
        func take(_ source: SCWindow) throws -> CGImage {
            let filter = SCContentFilter(desktopIndependentWindow: source)
            let options = SCStreamConfiguration()
            options.width = max(1, Int((window.frame.width * scale).rounded()))
            options.height = max(1, Int((window.frame.height * scale).rounded()))
            // Without this a small window stays small in a corner of the picture on a screen with one pixel to a point.
            options.scalesToFit = true
            options.showsCursor = false
            options.capturesAudio = false
            options.ignoreShadowsSingleWindow = true
            // A popover would change the scale of the whole picture, so it is drawn into it afterwards.
            if #available(macOS 14.2, *) { options.includeChildWindows = false }
            return try wait { try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: options) }
        }
        do { return try take(source(window.id)) } catch let refusal as Refusal { throw refusal } catch {
            guard CGPreflightScreenCaptureAccess() else { throw Refusal("permission", "macOS does not allow GateRook to record the screen.") }
            return try take(source(window.id, fresh: true))
        }
    }

    /// Draws a window with the dialogs and popovers that lie over it.
    func picture(_ window: ServerWindow, with attached: [ServerWindow], side: CGFloat, pixels: CGFloat = 1_200_000) throws -> (image: CGImage, area: CGRect) {
        let area = attached.reduce(window.frame) { $0.union($1.frame) }.integral
        let scale = pictureScale(area.size, side: side, pixels: pixels)
        let width = max(1, Int((area.width * scale).rounded())), height = max(1, Int((area.height * scale).rounded()))
        guard let context = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0,
                                      space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)
        else { throw Refusal("unsupported", "The window could not be captured.") }
        context.setFillColor(CGColor(gray: 1, alpha: 1))
        context.fill(CGRect(x: 0, y: 0, width: width, height: height))
        context.interpolationQuality = .high
        for part in [window] + attached {
            let picture = try image(part, scale: scale)
            let place = CGRect(x: (part.frame.minX - area.minX) * scale, y: CGFloat(height) - (part.frame.maxY - area.minY) * scale,
                               width: part.frame.width * scale, height: part.frame.height * scale)
            context.draw(picture, in: place)
        }
        guard let image = context.makeImage() else { throw Refusal("unsupported", "The window could not be captured.") }
        return (image, area)
    }

    /// Waits until the window stops changing, but not for one that never does.
    func settle(_ window: ServerWindow, job: Job) throws {
        try job.pause(0.12)
        var last: Data?
        for _ in 0..<8 {
            let small = try image(window, scale: min(1, 180 / max(window.frame.width, window.frame.height)))
            let pixels = small.dataProvider?.data as Data?
            if let pixels, pixels == last { return }
            last = pixels
            try job.pause(0.07)
        }
    }
}
