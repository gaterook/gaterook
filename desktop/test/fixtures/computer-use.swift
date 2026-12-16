import AppKit

@main
struct PermissionChecks {
    static func main() {
        let neither = MacGrants(control: false, screen: false)
        let screen = MacGrants(control: false, screen: true)
        let both = MacGrants(control: true, screen: true)
        precondition(!neither.complete && !neither.allows(.screen) && !neither.allows(.control))
        precondition(screen.allows(.screen) && !screen.complete && !screen.allows(.control))
        precondition(both.complete && both.allows(.screen) && both.allows(.control))
        // A modal helper can retain an old privacy decision. Consume the latest independent
        // preflight without blocking the window or keeping a grant after revocation.
        let pipe = Pipe()
        var live = neither
        func update(_ values: [UInt8]) {
            pipe.fileHandleForWriting.write(Data(values))
            precondition(live.refresh(from: pipe.fileHandleForReading.fileDescriptor))
        }
        precondition(live.refresh(from: pipe.fileHandleForReading.fileDescriptor))
        precondition(live == neither)
        update([screen.status])
        precondition(live == screen && live.allows(.screen))
        update([both.status, MacGrants(control: true, screen: false).status])
        precondition(!live.screen && live.control)
        update([both.status])
        precondition(live.complete)
        update([0xff])
        precondition(live == neither)
        update([screen.status])
        pipe.fileHandleForWriting.closeFile()
        precondition(!live.refresh(from: pipe.fileHandleForReading.fileDescriptor))
        precondition(live == neither)
        precondition(MacPermission.control.settings.absoluteString.hasSuffix("?Privacy_Accessibility"))
        precondition(MacPermission.screen.settings.absoluteString.hasSuffix("?Privacy_ScreenCapture"))

        let secondary = CGRect(x: -1440, y: 60, width: 1440, height: 860)
        let settings = CGRect(x: -1320, y: 80, width: 740, height: 800)
        let card = helperFrame(settings: settings, visible: secondary)
        precondition(secondary.contains(card) && card.maxX < settings.maxX && card.midX > settings.midX)
        precondition(card.maxY < settings.midY)
        let small = CGRect(x: 0, y: 50, width: 500, height: 500)
        precondition(small.contains(helperFrame(settings: nil, visible: small)))

        // Round-trip a file URL through a private drag pasteboard. Do not disturb the user's clipboard.
        let app = URL(fileURLWithPath: "/Applications/GateRook Test.app", isDirectory: true)
        let board = NSPasteboard.withUniqueName()
        defer { board.releaseGlobally() }
        let item = applicationDragItem(app)
        precondition(board.writeObjects([item.item as! NSPasteboardWriting]))
        let files = board.readObjects(forClasses: [NSURL.self], options: [.urlReadingFileURLsOnly: true]) as? [URL]
        precondition(files?.map(\.path) == [app.path])

        // Each activation starts a new wait, even if a previous activation was long enough ago.
        var approval = ShareDelay()
        precondition(!approval.ready(at: 10))
        approval.focused(at: 10)
        precondition(!approval.ready(at: 10.69) && approval.ready(at: 10.71))
        approval.focused(at: 20)
        precondition(!approval.ready(at: 20.1))
        approval.blur()
        precondition(!approval.ready(at: 99))

        // Exercise the real encoder without reading the person's screen.
        for (width, height, expected) in [(3840, 2160, 1280), (720, 1280, 720), (640, 480, 640)] {
            let context = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0,
                                    space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)!
            context.setFillColor(NSColor.systemBlue.cgColor)
            context.fill(CGRect(x: 0, y: 0, width: width, height: height))
            let data = try! screenshotJPEG(context.makeImage()!)
            precondition(data.count <= 1024 * 1024 && data.starts(with: [0xff, 0xd8, 0xff]))
            let image = NSBitmapImageRep(data: data)!
            precondition(image.pixelsWide == expected && image.pixelsHigh == height * expected / width)
        }
    }
}
