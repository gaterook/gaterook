import Foundation

/// Why something was not done. The code is for the desktop, the words are for the agent.
struct Refusal: Error, Equatable {
    let code: String
    let words: String
    init(_ code: String, _ words: String) {
        self.code = code
        self.words = words
    }
    static let ended = Refusal("cancelled", "The action was cancelled.")
    static let arguments = Refusal("invalid", "Check the action and its arguments. Nothing was done.")
}

/// The app that the person allowed. The key names its signer, or its place on the disk when it has none.
struct Grant: Decodable {
    let key: String
    let bundleId: String
    let path: String
    let level: AccessLevel
}

/// How the desktop starts a second copy of itself, with data of its own. Only a development build can do that.
struct Copy: Decodable {
    let arguments: [String]
    let environment: [String: String]
}

/// One request of the desktop. Which fields it needs depends on the operation.
struct Call: Decodable {
    let id: Int
    let op: String
    var app: Grant?
    var copy: Copy?
    var window: UInt32?
    /// The windows that other runs use. None of them is chosen for a request without a window.
    var taken: [UInt32]?
    /// The windows that a run lets go of, and whether nobody uses the app any more.
    var windows: [UInt32]?
    var last: Bool?
    // A place in the last picture of the window, one of its elements, or neither for the last place.
    var x: Double?
    var y: Double?
    var element: Int?
    var text: String?
    var key: String?
    var option: String?
    var menu: [String]?
    var right: Bool?
    var count: Int?
    var replace: Bool?
    var dx: Double?
    var dy: Double?
    var path: [Double]?
    var region: [Double]?
    var scale: Double?
    var side: Double?
    var role: String?
    var names: [String]?
    var fps: Double?
    /// Wait until the window stops changing before the picture.
    var settle: Bool?
    /// Who acts, for the pointer that the person sees.
    var by: String?
    /// The ports of this computer whose pages an agent may use.
    var ports: [Int]?
    /// The request that `cancel` ends.
    var target: Int?

    /// What the person has to allow for it. An operation that this list does not know needs everything.
    var needs: AccessLevel {
        switch op {
        case "windows", "launch", "capture", "zoom", "find", "front", "watch", "release": return .view
        case "click", "select": return right == true ? .full : .click
        case "scroll", "show": return .click
        default: return .full
        }
    }
}

/// The channel to the desktop: one line of JSON for each message, and a picture right after the line that names its size.
final class Channel {
    private let lock = NSLock()

    func send(_ fields: [String: Any], picture: Data? = nil) {
        var fields = fields
        if let picture { fields["bytes"] = picture.count }
        guard var line = try? JSONSerialization.data(withJSONObject: fields, options: [.withoutEscapingSlashes]) else { return }
        line.append(0x0a)
        lock.lock()
        defer { lock.unlock() }
        do {
            try FileHandle.standardOutput.write(contentsOf: line)
            if let picture { try FileHandle.standardOutput.write(contentsOf: picture) }
        } catch {
            // Nobody reads any more, so nobody can stop what goes on here.
            exit(0)
        }
    }
}

/// A request at work. The desktop can end it between two steps.
final class Job {
    private let lock = NSLock()
    private var ended = false

    func cancel() {
        lock.lock()
        ended = true
        lock.unlock()
    }
    func check() throws {
        lock.lock()
        defer { lock.unlock() }
        if ended { throw Refusal.ended }
    }
    /// Waits in small steps, so that a cancelled request ends at once.
    func pause(_ seconds: Double) throws {
        let until = ProcessInfo.processInfo.systemUptime + seconds
        repeat {
            try check()
            usleep(useconds_t(min(0.02, max(0, until - ProcessInfo.processInfo.systemUptime)) * 1_000_000))
        } while ProcessInfo.processInfo.systemUptime < until
        try check()
    }
}

/// Text of another app for an agent: one line without control or invisible characters, and of a limited length.
func plainLine(_ text: String, limit: Int) -> String {
    var line = ""
    var length = 0
    var gap = false
    for scalar in text.unicodeScalars {
        // A joiner belongs to an emoji, and other invisible characters only disguise a text.
        if scalar.properties.generalCategory == .format, scalar != "\u{200d}" { continue }
        if CharacterSet.whitespacesAndNewlines.contains(scalar) {
            gap = !line.isEmpty
            continue
        }
        if CharacterSet.controlCharacters.contains(scalar), scalar != "\u{200d}" { continue }
        if length >= limit { return line + "…" }
        if gap { line.append(" ") }
        gap = false
        line.unicodeScalars.append(scalar)
        length += 1
    }
    return line
}
