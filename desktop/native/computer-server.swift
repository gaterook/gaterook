import AppKit
import ApplicationServices

/// Carries out the requests of the desktop, those of one app after the other. Every request names the app that the person
/// allowed, and it is checked against the program that owns the window at that moment.
@available(macOS 14.0, *)
final class Server: @unchecked Sendable {
    private let channel = Channel()
    private let parent: pid_t
    private let apps: Apps
    private let camera = Camera()
    private let lock = NSLock()
    private var jobs: [Int: Job] = [:]
    private var seen: [CGWindowID: Seen] = [:]
    private var queues: [String: DispatchQueue] = [:]
    /// The request that watches a window.
    private var watched: [CGWindowID: Int] = [:]
    /// The apps that were asked to describe their pages.
    private var described: Set<pid_t> = []
    private var ending = false
    @MainActor private lazy var sign = PointerSign()

    init(parent: pid_t) {
        self.parent = parent
        apps = Apps(parent: parent)
    }

    private func locked<T>(_ work: () -> T) -> T {
        lock.lock()
        defer { lock.unlock() }
        return work()
    }

    func read() {
        var rest = Data()
        while true {
            let chunk = FileHandle.standardInput.availableData
            guard !chunk.isEmpty, getppid() == parent else { return finish() }
            rest.append(chunk)
            while let end = rest.firstIndex(of: 0x0a) {
                let line = rest[rest.startIndex..<end]
                rest = Data(rest[(end + 1)...])
                guard let call = try? JSONDecoder().decode(Call.self, from: line) else { exit(Failure.invalid.rawValue) }
                accept(call)
            }
            guard rest.count <= 256 * 1024 else { exit(Failure.invalid.rawValue) }
        }
    }

    /// Ends what is under way, so that no button stays down, and puts back what was set in other apps.
    func finish() {
        guard let left = locked({ () -> Set<pid_t>? in
            guard !ending else { return nil }
            ending = true
            for job in jobs.values { job.cancel() }
            return described
        }) else { return }
        for pid in left { AXUIElementSetAttributeValue(application(pid, patience: 0.2), "AXManualAccessibility" as CFString, kCFBooleanFalse) }
        for _ in 0..<40 where !locked({ jobs.isEmpty }) { usleep(20_000) }
        exit(0)
    }

    private func accept(_ call: Call) {
        if call.op == "cancel" {
            locked { call.target.flatMap { jobs[$0] } }?.cancel()
            return channel.send(["id": call.id])
        }
        let job = Job()
        locked {
            jobs[call.id] = job
            // A page can look away before its request had its turn.
            if let window = call.window, ["watch", "unwatch"].contains(call.op) { watched[window] = call.op == "watch" ? call.id : nil }
        }
        let work = { [self] in
            defer { locked { jobs[call.id] = nil } }
            do {
                try job.check()
                let (fields, picture) = try carry(call, job)
                channel.send(fields.merging(["id": call.id]) { _, id in id }, picture: picture)
            } catch let refusal as Refusal {
                channel.send(["id": call.id, "error": refusal.code, "words": refusal.words])
            } catch {
                channel.send(["id": call.id, "error": "unsupported", "words": "macOS could not do this. Take a new screenshot before you try again."])
            }
        }
        guard let app = call.app else { return DispatchQueue.global(qos: .userInitiated).async(execute: work) }
        queue(app).async(execute: work)
    }

    /// One request after the other within an app. Another app does not wait for it.
    private func queue(_ app: Grant) -> DispatchQueue {
        locked {
            if let queue = queues[app.key] { return queue }
            let queue = DispatchQueue(label: "app", qos: .userInitiated)
            queues[app.key] = queue
            return queue
        }
    }

    private func carry(_ call: Call, _ job: Job) throws -> ([String: Any], Data?) {
        switch call.op {
        case "permissions": return (["control": AXIsProcessTrusted(), "screen": CGPreflightScreenCaptureAccess()], nil)
        case "apps":
            let spare = call.copy == nil ? nil : apps.spare()
            return (["names": apps.names()].merging(spare.map { ["copy": $0] } ?? [:]) { names, _ in names }, nil)
        case "resolve":
            return (["found": try (call.names ?? []).prefix(12).map { name -> [String: Any] in
                let match = apps.resolve(name, copies: call.copy != nil)
                return ["app": try match.app.map(record) ?? NSNull(), "twin": match.twin, "closed": match.closed, "own": match.own,
                        "choices": try match.choices.map(record), "similar": match.similar]
            }], nil)
        case "unwatch": return ([:], nil)
        default: break
        }
        guard let grant = call.app, grant.level.allows(call.needs) else {
            throw Refusal("level", "The developer allows less than this in this app.")
        }
        if call.op == "release" {
            release(call, grant)
            return ([:], nil)
        }
        if Person.locked { throw Refusal("locked", "The screen of this Mac is locked. Nothing was done. Try again when the developer is back.") }
        if call.op == "launch" { return try launch(grant, call.copy, job) }
        let running = apps.running(grant)
        guard !running.isEmpty else { throw Refusal("gone", "This app is not running. Start it with open.") }
        guard AXIsProcessTrusted() || ["capture", "watch", "windows"].contains(call.op) else {
            throw Refusal("permission", "macOS does not allow GateRook to control windows.")
        }
        let windows = AppWindow.list(running)
        if call.op == "windows" { return (["text": describe(windows), "windows": windows.map { Int($0.server.id) }], nil) }
        guard let window = try choose(call, windows) else {
            throw Refusal("gone", call.window == nil ? "This app has no window now." : "This window is closed. List the windows again.")
        }
        guard apps.belongs(window.server.pid, to: grant) else { throw Refusal("gone", "This window belongs to another program now.") }
        guard apps.allows(window.server.pid, call.needs) else {
            throw Refusal("level", "An agent can do less in this app than it could before. Ask for it again with request.")
        }
        var reply: [String: Any] = ["window": Int(window.server.id), "title": window.title]
        switch call.op {
        case "capture":
            let (text, picture, size) = try capture(call, window, windows, job)
            reply["text"] = text
            reply["width"] = size.0
            reply["height"] = size.1
            return (reply, picture)
        case "zoom":
            let picture = try zoom(call, window, windows, job)
            return (reply, picture)
        case "find":
            guard let last = locked({ seen[window.server.id] }) else { throw Refusal("stale", "Take a screenshot of this window first.") }
            // The window can have changed since the picture, so its elements are read again. Coordinates stay those of the picture.
            guard let element = window.element else { throw Refusal("unsupported", "The app describes no elements here. Use coordinates.") }
            let tree = try Tree(window: element, frame: window.server.frame, job: job)
            reply["text"] = tree.find(call.text ?? "", role: call.role ?? "", number: last.number) {
                last.shot.pixels($0.offsetBy(dx: last.shot.window.minX - window.server.frame.minX, dy: last.shot.window.minY - window.server.frame.minY))
            }
            return (reply, nil)
        case "show": reply["text"] = try show(window, job: job)
        case "front": bringToFront(window)
        case "watch": watch(window.server.id, grant, call.id, fps: min(8, max(0.5, call.fps ?? 3)), side: min(1600, max(200, call.side ?? 900)))
        default:
            // What the person has done in the app meanwhile can have changed everything in the window.
            guard try !Person.yield(window.server.pid, job: job) else {
                throw Refusal("stale", "The developer has just used this app, so the window can have changed. Nothing was done. Take a new screenshot.")
            }
            let queue = queue(grant)
            let hands = Hands(window: window.server, element: window.element, independent: Set(windows.filter { $0.element != nil }.map(\.server.id)),
                              seen: locked { seen[window.server.id] }, ports: Set(call.ports ?? []), job: job,
                              later: { queue.asyncAfter(deadline: .now() + $0, execute: $1) }) { [self] point, words in
                announce(point, words, window.server, call.by)
            }
            reply["text"] = try {
                switch call.op {
                case "click": return try hands.click(call)
                case "type": return try hands.type(call)
                case "key": return try hands.key(call)
                case "scroll": return try hands.scroll(call)
                case "drag": return try hands.drag(call)
                case "focus": return try hands.focus(call)
                case "select": return try hands.select(call)
                case "menu": return try hands.menuBar(call)
                default: throw Refusal.arguments
                }
            }()
        }
        return (reply, nil)
    }

    private func record(_ app: AppRecord) throws -> Any { try JSONSerialization.jsonObject(with: JSONEncoder().encode(app)) }

    // MARK: Windows

    private func describe(_ windows: [AppWindow]) -> String {
        guard !windows.isEmpty else { return "The app has no window now." }
        return windows.map { window in
            var words = ["window \(window.server.id): \"\(window.title)\"", "\(Int(window.server.frame.width))x\(Int(window.server.frame.height))"]
            if window.main { words.append("main") }
            if window.minimized { words.append("minimized") }
            if window.hidden { words.append("hidden") }
            if window.away { words.append("on another desktop") }
            return words.joined(separator: ", ")
        }.joined(separator: "\n")
    }

    /// The named window, the main one, or the one that lies in front.
    private func choose(_ call: Call, _ windows: [AppWindow]) throws -> AppWindow? {
        if let id = call.window { return windows.first { $0.server.id == id } }
        let free = windows.filter { !(call.taken ?? []).contains($0.server.id) }
        guard !free.isEmpty || windows.isEmpty else {
            throw Refusal("busy", "Another run of GateRook uses the window of this app now. Nothing was done. Wait, or open another window of the app.")
        }
        return free.first { $0.main && $0.server.shown } ?? free.first { $0.server.shown && $0.element != nil } ?? free.first { $0.main } ?? free.first
    }

    private func launch(_ grant: Grant, _ copy: Copy?, _ job: Job) throws -> ([String: Any], Data?) {
        let running = apps.running(grant)
        // An app without a window opens one when it is started again.
        guard AppWindow.list(running).isEmpty else { return (["text": "The app is running.\n" + describe(AppWindow.list(running))], nil) }
        var desk = Desk()
        // The person can go on to another window while the app starts.
        func look() {
            let pids = Set(apps.running(grant).map(\.processIdentifier))
            guard !pids.contains(NSWorkspace.shared.frontmostApplication?.processIdentifier ?? 0), !ServerWindow.onScreen().contains(where: { pids.contains($0.pid) })
            else { return }
            desk = Desk()
        }
        try apps.launch(grant, copy: copy, job: job, meanwhile: look)
        var windows: [AppWindow] = []
        for _ in 0..<100 {
            windows = AppWindow.list(apps.running(grant))
            if windows.contains(where: { $0.server.shown }) { break }
            look()
            try job.pause(0.1)
        }
        // Some apps come to the front when they start, although they were asked not to. A copy of this one stays behind.
        if testBuild(grant.bundleId) {
            guard !windows.isEmpty else {
                throw Refusal("gone", "The test copy has no window yet. Check windows before continuing. Do not use a different build.")
            }
        } else if !apps.own(URL(fileURLWithPath: grant.path)) {
            let restore = { [apps, desk] in for app in apps.running(grant) { desk.restore(over: app.processIdentifier) } }
            restore()
            for delay in [0.5, 1.5] { DispatchQueue.global().asyncAfter(deadline: .now() + delay, execute: restore) }
        }
        return (["text": (running.isEmpty ? "Started the app" : "Opened the app again, because it had no window,") + " behind the windows of the developer.\n" + describe(windows)], nil)
    }

    // MARK: Pictures

    /// Chromium builds the description of a page only when it is asked to, and needs a moment.
    private func open(_ window: AppWindow, _ job: Job) throws {
        let pid = window.server.pid
        guard AXIsProcessTrusted(), electron(pid), locked({ described.insert(pid).inserted }) else { return }
        AXUIElementSetAttributeValue(application(pid), "AXManualAccessibility" as CFString, kCFBooleanTrue)
        for _ in 0..<25 {
            try job.pause(0.1)
            var level = window.element.map { [$0] } ?? []
            for _ in 0..<12 where !level.isEmpty {
                if let area = level.first(where: { attribute($0, kAXRoleAttribute) as? String == "AXWebArea" }),
                   !elements(area, kAXChildrenAttribute).isEmpty { return }
                level = level.flatMap { elements($0, kAXChildrenAttribute) }.prefix(60).map { $0 }
            }
        }
    }

    private func attached(_ window: AppWindow, _ windows: [AppWindow]) -> [ServerWindow] {
        guard window.server.shown else { return [] }
        return AppWindow.attached(to: window.server, among: ServerWindow.onScreen(), independent: Set(windows.filter { $0.element != nil }.map(\.server.id)))
    }

    private func capture(_ call: Call, _ window: AppWindow, _ windows: [AppWindow], _ job: Job) throws -> (String, Data, (Int, Int)) {
        guard CGPreflightScreenCaptureAccess() else { throw Refusal("permission", "macOS does not allow GateRook to record the screen.") }
        try open(window, job)
        if call.settle == true { try camera.settle(window.server, job: job) }
        // The picture and the elements belong to the same moment.
        var tree: Result<Tree, Error>?
        let read = DispatchGroup()
        if AXIsProcessTrusted(), let element = window.element {
            DispatchQueue.global(qos: .userInitiated).async(group: read) {
                tree = Result { try Tree(window: element, frame: window.server.frame, job: job) }
            }
        }
        let shot = Result { try camera.picture(window.server, with: attached(window, windows), side: call.side ?? 1568) }
        read.wait()
        try job.check()
        let (image, area) = try shot.get()
        let whole = Shot(jpeg: try jpeg(image), width: image.width, height: image.height, area: area, window: window.server.frame)
        let nodes = try tree?.get()
        let trail = locked { () -> Trail in
            let trail = seen[window.server.id]?.trail ?? Trail()
            seen[window.server.id] = Seen(shot: whole, tree: nodes ?? Tree(nodes: []), trail: trail)
            return trail
        }
        var text = "Window \(window.server.id) \"\(window.title)\". The picture has \(whole.width) x \(whole.height) pixels, and coordinates mean these."
        if window.minimized || window.hidden { text += " The window is \(window.minimized ? "minimized" : "hidden"). Use show before you click or type." }
        if window.away { text += " The window is on another desktop." }
        if let later = trail.later { text += "\n" + later }
        trail.later = nil
        text += "\n" + (nodes?.summary(whole.pixels) ?? "The app describes no elements here. Use coordinates.")
        // A smaller picture takes less room. Coordinates stay those of the whole one.
        let scale = min(1, max(0.1, call.scale ?? 1))
        guard scale < 0.99, let small = resized(image, scale) else { return (text, whole.jpeg, (whole.width, whole.height)) }
        return (text + "\nThe picture is shown at \(Int((scale * 100).rounded())) %.", try jpeg(small), (whole.width, whole.height))
    }

    private func resized(_ image: CGImage, _ scale: Double) -> CGImage? {
        let width = max(1, Int(Double(image.width) * scale)), height = max(1, Int(Double(image.height) * scale))
        guard let context = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpace(name: CGColorSpace.sRGB)!,
                                      bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else { return nil }
        context.interpolationQuality = .high
        context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
        return context.makeImage()
    }

    private func zoom(_ call: Call, _ window: AppWindow, _ windows: [AppWindow], _ job: Job) throws -> Data {
        guard CGPreflightScreenCaptureAccess() else { throw Refusal("permission", "macOS does not allow GateRook to record the screen.") }
        guard let shot = locked({ seen[window.server.id]?.shot }) else { throw Refusal("stale", "Take a screenshot of this window first. The region means its pixels.") }
        guard let r = call.region, r.count == 4, r[0] >= 0, r[1] >= 0, r[2] <= Double(shot.width), r[3] <= Double(shot.height), r[2] - r[0] >= 4, r[3] - r[1] >= 4 else {
            throw Refusal("invalid", "Give the region as left, top, right and bottom within the \(shot.width) x \(shot.height) pixels of the last screenshot.")
        }
        // At twice the size of a point, small text gets as sharp as the screen shows it.
        let (image, area) = try camera.picture(window.server, with: attached(window, windows), side: 8000, pixels: 40_000_000)
        try job.check()
        let across = CGFloat(image.width) / CGFloat(shot.width), down = CGFloat(image.height) / CGFloat(shot.height)
        guard abs(area.width - shot.area.width) < 2, abs(area.height - shot.area.height) < 2,
              let part = image.cropping(to: CGRect(x: r[0] * across, y: r[1] * down, width: (r[2] - r[0]) * across, height: (r[3] - r[1]) * down).integral) else {
            throw Refusal("stale", "The window has another size now. Take a new screenshot.")
        }
        let fit = min(1, 1568 / Double(max(part.width, part.height)), (1_200_000 / Double(part.width * part.height)).squareRoot())
        return try jpeg(resized(part, fit) ?? part)
    }

    // MARK: What the person sees

    private func announce(_ point: CGPoint, _ words: String, _ window: ServerWindow, _ by: String?) {
        channel.send(["event": "pointer", "window": Int(window.id), "x": Double((point.x - window.frame.minX) / max(1, window.frame.width)),
                      "y": Double((point.y - window.frame.minY) / max(1, window.frame.height)), "words": words])
        let label = plainLine(by.map { $0 + " · " + words } ?? words, limit: 40)
        DispatchQueue.main.async { MainActor.assumeIsolated { self.sign.show(at: point, over: window.id, words: label) } }
    }

    /// Sends a small picture of the window whenever it has changed.
    private func watch(_ id: CGWindowID, _ grant: Grant, _ token: Int, fps: Double, side: Double) {
        DispatchQueue.global(qos: .utility).async { [self] in
            var last: Data?
            while locked({ watched[id] }) == token {
                let started = ProcessInfo.processInfo.systemUptime
                guard let window = ServerWindow.find(id), apps.belongs(window.pid, to: grant) else {
                    locked { if watched[id] == token { watched[id] = nil } }
                    channel.send(["event": "gone", "window": Int(id)])
                    return
                }
                if !Person.locked, let windows = Optional(AppWindow.list([NSRunningApplication(processIdentifier: window.pid)].compactMap { $0 })),
                   let own = windows.first(where: { $0.server.id == id }),
                   let (image, area) = try? camera.picture(window, with: attached(own, windows), side: side, pixels: 900_000),
                   let data = try? jpeg(image, limit: 400 * 1024, qualities: [0.7, 0.5, 0.3]), data != last, locked({ watched[id] }) == token {
                    last = data
                    // The pointer is given within the window, and a popover can make the picture larger.
                    channel.send(["event": "frame", "window": Int(id), "width": image.width, "height": image.height,
                                  "left": Double((window.frame.minX - area.minX) / area.width), "top": Double((window.frame.minY - area.minY) / area.height),
                                  "across": Double(window.frame.width / area.width), "down": Double(window.frame.height / area.height)], picture: data)
                }
                let rest = 1 / fps - (ProcessInfo.processInfo.systemUptime - started)
                usleep(useconds_t(max(0.03, rest) * 1_000_000))
            }
        }
    }

    private func release(_ call: Call, _ grant: Grant) {
        let pids = call.last == true ? Set(apps.running(grant).map(\.processIdentifier)) : []
        let gone = locked { () -> Set<pid_t> in
            for id in call.windows ?? [] {
                seen[id] = nil
                watched[id] = nil
            }
            // Windows that are closed by now are of no use to anybody.
            for id in Array(seen.keys) where ServerWindow.find(id) == nil { seen[id] = nil }
            let gone = described.intersection(pids)
            described.subtract(pids)
            return gone
        }
        for pid in gone { AXUIElementSetAttributeValue(application(pid, patience: 0.4), "AXManualAccessibility" as CFString, kCFBooleanFalse) }
        DispatchQueue.main.async { MainActor.assumeIsolated { self.sign.hide() } }
    }
}
