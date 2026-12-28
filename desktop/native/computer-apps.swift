import AppKit
import CryptoKit
import Security

/// What an agent may do in an app once the person has allowed it. They see this before they decide.
enum AccessLevel: String, Codable {
    case view, click, full
    private var rank: Int { self == .view ? 0 : self == .click ? 1 : 2 }
    func allows(_ other: AccessLevel) -> Bool { rank >= other.rank }
}

// The beginnings of bundle identifiers, in lower case.

// Apps that keep passwords, and the questions of the system itself. No agent ever gets one of them.
private let closedApps = [
    "com.agilebits.", "com.1password.", "com.bitwarden.", "com.lastpass.", "org.keepass", "org.keepassxc.", "com.dashlane.",
    "me.proton.pass", "com.nordsec.nordpass", "com.nordpass.", "in.sinew.enpass", "com.callpod.keeper", "com.keepersecurity.",
    "com.apple.keychainaccess", "com.apple.passwords", "com.apple.securityagent", "com.apple.loginwindow", "com.apple.coreauth",
    "com.apple.localauthentication", "com.apple.authenticationservices", "com.apple.authorizationhost", "com.apple.tcc",
    "com.apple.installer", "com.apple.packagekit.", "com.apple.usernotificationcenter",
]
// An agent can look at these. Web pages have the browser of the run. The other kinds reach far beyond their own windows.
private let browsers = [
    "com.apple.safari", "com.google.chrome", "com.brave.browser", "com.microsoft.edgemac", "org.mozilla.", "org.chromium.",
    "com.operasoftware.", "com.vivaldi.", "company.thebrowser.", "org.torproject.", "com.duckduckgo.macos.browser", "app.zen-browser.",
]
private let settings = ["com.apple.systempreferences", "com.apple.systemsettings", "com.apple.preferences."]
private let otherComputers = [
    "com.apple.screensharing", "com.apple.remotedesktop", "com.teamviewer.", "com.anydesk.", "com.philandro.anydesk", "com.microsoft.rdc",
    "com.parallels.", "com.vmware.", "org.virtualbox.", "com.utmapp.", "com.realvnc.", "com.apple.screencontinuity",
]
private let money = [
    "com.ledger.", "com.trezor.", "io.trezor.", "io.exodus.", "exodus.", "org.electrum.", "com.binance.", "com.coinbase.", "com.kraken.",
    "com.interactivebrokers.", "com.tradingview.", "net.metaquotes.",
]
// An agent can also click in these. Typing there runs commands, and a run has a tool of its own for that.
private let terminals = [
    "com.apple.terminal", "com.googlecode.iterm", "com.mitchellh.ghostty", "dev.warp.", "com.github.wez.", "org.alacritty", "net.kovidgoyal.kitty",
    "co.zeit.hyper", "org.tabby", "com.electron.terminus", "com.termius.", "com.panic.prompt", "com.apple.scripteditor", "com.apple.automator",
    "com.apple.shortcuts", "com.stairways.keyboardmaestro", "org.hammerspoon.", "com.hegenberg.bettertouchtool", "com.raycast.",
    "com.runningwithcrayons.alfred", "com.microsoft.vscode", "com.vscodium", "com.visualstudio.code.", "com.todesktop.230313mzl4w4u92",
    "com.exafunction.", "com.google.antigravity", "com.jetbrains.", "com.google.android.studio", "com.apple.dt.xcode", "com.sublimetext.",
    "com.panic.nova", "dev.zed.", "com.github.atom", "com.macromates.", "com.barebones.bbedit",
]
// These get everything, with a warning in the question.
private let files = ["com.apple.finder", "com.binarynights.forklift", "com.cocoatech.pathfinder"]
private let agents = ["com.anthropic.", "com.openai.", "com.github.copilot", "com.github.githubcopilot", "ai.msrv.gaterook", "com.gaterook."]

/// Every app that opens web pages is a browser, also one that the list above does not know.
private let webHandlers = Set((URL(string: "https://example.invalid/").map(NSWorkspace.shared.urlsForApplications(toOpen:)) ?? [])
    .map { $0.resolvingSymlinksInPath().path })

/// Nil when no agent may use the app. The kind explains the level to the person.
func access(bundleId: String, path: String) -> (level: AccessLevel, kind: String?)? {
    let id = bundleId.lowercased()
    func among(_ list: [String]) -> Bool { list.contains(where: id.hasPrefix) }
    if among(closedApps) { return nil }
    if among(terminals) { return (.click, "commands") }
    if among(agents) { return (.full, "agents") }
    if among(settings) { return (.view, "settings") }
    if among(otherComputers) { return (.view, "computers") }
    if among(money) { return (.view, "money") }
    if among(browsers) || webHandlers.contains(path) { return (.view, "browser") }
    if among(files) { return (.full, "files") }
    return (.full, nil)
}

private func digest(_ fields: String...) -> String {
    SHA256.hash(data: Data(fields.joined(separator: "\0").utf8)).map { String(format: "%02x", $0) }.joined()
}

// An identifier or a path alone proves nothing about an app. The requirement of its own signature counts only when Apple,
// the App Store or the certificate of a registered developer stands behind it. A build that a developer signs for their
// own Mac counts as unsigned.
private func signer(_ code: SecStaticCode, bundleId: String, valid: (SecRequirement) -> Bool) -> String? {
    var info: CFDictionary?
    guard bundleId.range(of: #"\A[A-Za-z0-9._-]{1,255}\z"#, options: .regularExpression) != nil,
          SecCodeCopySigningInformation(code, SecCSFlags(rawValue: kSecCSSigningInformation), &info) == errSecSuccess,
          let details = info as? [String: Any], details[kSecCodeInfoIdentifier as String] as? String == bundleId
    else { return nil }
    func matches(_ rule: String) -> Bool {
        var requirement: SecRequirement?
        return SecRequirementCreateWithString(("identifier \"" + bundleId + "\" and " + rule) as CFString, [], &requirement) == errSecSuccess
            && requirement.map(valid) == true
    }
    let issuer: String
    if matches("anchor apple") {
        issuer = "Apple"
    } else if matches("anchor apple generic and certificate leaf[field.1.2.840.113635.100.6.1.9] exists") {
        issuer = "App Store"
    } else {
        guard let team = details[kSecCodeInfoTeamIdentifier as String] as? String,
              team.range(of: #"\A[A-Z0-9]{10}\z"#, options: .regularExpression) != nil,
              matches("anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists and "
                  + "certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = \"" + team + "\"")
        else { return nil }
        issuer = team
    }
    var requirement: SecRequirement?
    var data: CFData?
    guard SecCodeCopyDesignatedRequirement(code, [], &requirement) == errSecSuccess, let requirement, valid(requirement),
          SecRequirementCopyData(requirement, [], &data) == errSecSuccess, let data else { return nil }
    return issuer + ":" + (data as Data).base64EncodedString()
}

/// The signer of a running program, checked against the program itself.
private func runningSigner(_ pid: pid_t, bundleId: String) -> String? {
    var guest: SecCode?
    var code: SecStaticCode?
    guard SecCodeCopyGuestWithAttributes(nil, [kSecGuestAttributePid as String: pid] as CFDictionary, [], &guest) == errSecSuccess,
          let guest, SecCodeCopyStaticCode(guest, [], &code) == errSecSuccess, let code else { return nil }
    return signer(code, bundleId: bundleId) { SecCodeCheckValidity(guest, [], $0) == errSecSuccess }
}

/// The signer of an app that does not run yet. The running program is checked again before anything happens in it.
private func storedSigner(_ bundle: URL, bundleId: String) -> String? {
    var code: SecStaticCode?
    guard SecStaticCodeCreateWithPath(bundle as CFURL, [], &code) == errSecSuccess, let code else { return nil }
    return signer(code, bundleId: bundleId) {
        SecStaticCodeCheckValidity(code, SecCSFlags(rawValue: kSecCSDoNotValidateExecutable | kSecCSDoNotValidateResources), $0) == errSecSuccess
    }
}

/// Each standalone test build has a new identifier. It still needs the normal permission for an unsigned app.
func testBuild(_ id: String) -> Bool {
    id.hasPrefix("ai.msrv.gaterook.desktop.dev.test.") &&
        id.range(of: #"\Aai\.msrv\.gaterook\.desktop\.dev\.test\.[0-9a-f]{16}\z"#, options: .regularExpression) != nil
}

/// Bind the grant to the local signature, including the bundled workspace. A rebuild in place needs a new decision.
private func testSeal(_ path: String, _ id: String, pid: pid_t?) -> String? {
    var code: SecStaticCode?
    if let pid {
        var guest: SecCode?
        guard SecCodeCopyGuestWithAttributes(nil, [kSecGuestAttributePid as String: pid] as CFDictionary, [], &guest) == errSecSuccess,
              let guest, SecCodeCopyStaticCode(guest, [], &code) == errSecSuccess else { return nil }
    } else {
        guard SecStaticCodeCreateWithPath(URL(fileURLWithPath: path) as CFURL, [], &code) == errSecSuccess else { return nil }
    }
    var info: CFDictionary?
    guard let code, SecStaticCodeCheckValidity(code, [], nil) == errSecSuccess,
          SecCodeCopySigningInformation(code, [], &info) == errSecSuccess, let details = info as? [String: Any],
          details[kSecCodeInfoIdentifier as String] as? String == id,
          let seal = details[kSecCodeInfoUnique as String] as? Data else { return nil }
    return seal.base64EncodedString()
}

/// An app as the person reads it in a question and as the desktop names it from then on.
struct AppRecord: Encodable, Equatable {
    let name: String
    let bundleId: String
    let key: String
    let path: String
    let signed: Bool
    let running: Bool
    /// A second copy of the app that runs this helper.
    let copy: Bool
    let level: AccessLevel
    let kind: String?

    init?(name: String, bundleId: String, path: String, signer: String?, running: Bool, copy: Bool = false, pid: pid_t? = nil) {
        self.name = plainLine(name, limit: 80)
        guard !self.name.isEmpty, !path.isEmpty, let access = access(bundleId: bundleId, path: path) else { return nil }
        self.bundleId = bundleId
        self.path = path
        self.running = running
        self.copy = copy
        if testBuild(bundleId) {
            guard let seal = testSeal(path, bundleId, pid: pid) else { return nil }
            signed = false
            key = digest("test", bundleId, path, seal)
        } else {
            signed = signer != nil
            key = signer.map { digest("signed", bundleId, $0) } ?? digest("path", bundleId, path)
        }
        (level, kind) = access
    }
}

/// What the name that an agent gives for an app means on this Mac.
struct Match {
    var app: AppRecord?
    /// Another app that runs has the same name. Only the place tells the person which one this is.
    var twin = false
    /// No agent may use it.
    var closed = false
    /// The name fits the app that runs this helper, and no agent may use that one either.
    var own = false
    /// The apps that the name can mean. The agent asks again for one of them, so that nobody decides about the wrong one.
    var choices: [AppRecord] = []
    var similar: [String] = []

    /// Takes the app that a name fits, if there is only one. An app that no agent may use has no record. `own` is the
    /// identifier of this app when the name fits it too. Then another copy of it is meant, and nothing that is only
    /// called the same.
    static func among(_ fitting: [AppRecord?], own: String? = nil) -> Match {
        var apps: [AppRecord] = []
        for app in fitting.compactMap({ $0 }) where !apps.contains(where: { $0.key == app.key }) { apps.append(app) }
        if apps.count == 1, own == nil || apps[0].bundleId == own { return Match(app: apps[0]) }
        return Match(closed: apps.isEmpty && !fitting.isEmpty && own == nil, own: own != nil, choices: Array(apps.prefix(8)))
    }
}

/// The apps of this Mac. Checking a signature takes a moment, so the answer is kept for each running program.
final class Apps {
    private struct Running: Hashable {
        let pid: pid_t
        let started: UInt64
    }
    private let parent: pid_t
    private let lock = NSLock()
    private var known: [Running: AppRecord?] = [:]
    private var installed: (at: TimeInterval, list: [(name: String, url: URL)])?

    init(parent: pid_t) { self.parent = parent }

    private static func started(_ pid: pid_t) -> UInt64? {
        var info = proc_bsdinfo()
        let size = Int32(MemoryLayout<proc_bsdinfo>.size)
        guard proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, size) == size, info.pbi_uid == geteuid(), info.pbi_ruid == getuid(),
              info.pbi_start_tvsec > 0 else { return nil }
        return info.pbi_start_tvsec * 1_000_000 + info.pbi_start_tvusec
    }

    // Foundation can shorten /private/tmp to /tmp. Use the same physical path as the build command
    // for both the stored bundle and its running process. The core matches that path exactly.
    private static func buildPath(_ url: URL, id: String) -> String? {
        guard testBuild(id) else { return url.path }
        guard let path = realpath(url.path, nil) else { return nil }
        defer { free(path) }
        return String(validatingUTF8: path)
    }

    private static func place(_ app: NSRunningApplication) -> URL? { (app.bundleURL ?? app.executableURL)?.resolvingSymlinksInPath() }

    private static func path(_ app: NSRunningApplication) -> String? {
        place(app).flatMap { buildPath($0, id: app.bundleIdentifier ?? "") }
    }

    /// Whether the app that runs this helper is in this place. Another copy of it can run from there too.
    func own(_ url: URL) -> Bool {
        NSRunningApplication(processIdentifier: parent).flatMap(Self.place)?.path == url.resolvingSymlinksInPath().path
    }

    /// Nil for this app itself, for programs without windows and for those that no agent may use.
    func record(_ app: NSRunningApplication) -> AppRecord? {
        let pid = app.processIdentifier
        guard pid > 1, pid != parent, pid != getpid(), !app.isTerminated, app.activationPolicy != .prohibited,
              let started = Self.started(pid), let url = Self.place(app) else { return nil }
        let id = Running(pid: pid, started: started)
        lock.lock()
        let kept = known[id]
        lock.unlock()
        if let kept { return kept }
        let bundleId = app.bundleIdentifier ?? ""
        guard let path = Self.buildPath(url, id: bundleId) else { return nil }
        let record = AppRecord(name: app.localizedName ?? url.deletingPathExtension().lastPathComponent, bundleId: bundleId, path: path,
                               signer: bundleId.isEmpty ? nil : runningSigner(pid, bundleId: bundleId), running: true, copy: own(url), pid: pid)
        lock.lock()
        known = known.filter { kill($0.key.pid, 0) == 0 }
        known[id] = record
        lock.unlock()
        return record
    }

    /// The running programs of an app that the person allowed. A copy with another signer or in another place is another app.
    func running(_ grant: Grant) -> [NSRunningApplication] {
        NSWorkspace.shared.runningApplications.filter {
            guard ($0.bundleIdentifier ?? "") == grant.bundleId, let record = record($0) else { return false }
            return record.key == grant.key
        }
    }

    /// Whether a program is the allowed app at this moment.
    func belongs(_ pid: pid_t, to grant: Grant) -> Bool {
        guard let app = NSRunningApplication(processIdentifier: pid) else { return false }
        return record(app)?.key == grant.key
    }

    /// Whether an agent may do this in a program now. The lists of this version count, also when the app was allowed before.
    func allows(_ pid: pid_t, _ level: AccessLevel) -> Bool {
        NSRunningApplication(processIdentifier: pid).flatMap(record)?.level.allows(level) == true
    }

    /// The names of the apps with a window of their own on this Mac now, without those that no agent may use.
    func names() -> [String] {
        Self.labels(NSWorkspace.shared.runningApplications.compactMap { app in
            let own = app.processIdentifier == parent
            guard own || app.activationPolicy == .regular, let path = Self.path(app), access(bundleId: app.bundleIdentifier ?? "", path: path) != nil,
                  let name = app.localizedName.map({ plainLine($0, limit: 60) }), !name.isEmpty else { return nil }
            return (name, path, own)
        })
    }

    /// Adds its place to an app whose name another one has too. This app itself is left out, but its name counts.
    static func labels(_ apps: [(name: String, path: String, own: Bool)]) -> [String] {
        let labels = apps.filter { !$0.own }.map { app in
            apps.contains { $0.name == app.name && ($0.own || $0.path != app.path) } ? app.name + " (" + plainLine(app.path, limit: 300) + ")" : app.name
        }
        return Array(Set(labels)).sorted { $0.localizedCaseInsensitiveCompare($1) == .orderedAscending }
    }

    private static func name(_ url: URL) -> String {
        let shown = FileManager.default.displayName(atPath: url.path)
        return shown.hasSuffix(".app") ? String(shown.dropLast(4)) : shown
    }

    private func stored() -> [(name: String, url: URL)] {
        lock.lock()
        defer { lock.unlock() }
        let now = ProcessInfo.processInfo.systemUptime
        if let installed, now - installed.at < 60 { return installed.list }
        var list: [(name: String, url: URL)] = []
        func look(_ folder: URL, deeper: Bool) {
            for url in (try? FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil, options: .skipsHiddenFiles)) ?? [] {
                if url.pathExtension == "app" { list.append((Self.name(url), url)) }
                else if deeper, url.hasDirectoryPath { look(url, deeper: false) }
            }
        }
        // Safari lives in a part of the system that the other folders do not show.
        for folder in ["/Applications", "/System/Applications", "/System/Cryptexes/App/System/Applications", NSHomeDirectory() + "/Applications"] {
            look(URL(fileURLWithPath: folder, isDirectory: true), deeper: true)
        }
        list.append(("Finder", URL(fileURLWithPath: "/System/Library/CoreServices/Finder.app")))
        installed = (now, list)
        return list
    }

    private func record(at url: URL) -> AppRecord? {
        let url = url.resolvingSymlinksInPath()
        guard let bundle = Bundle(url: url), let id = bundle.bundleIdentifier, bundle.executableURL != nil,
              let path = Self.buildPath(url, id: id) else { return nil }
        let running = NSWorkspace.shared.runningApplications.compactMap { $0.bundleIdentifier == id ? record($0) : nil }
        return running.first { $0.path == path }
            ?? AppRecord(name: Self.name(url), bundleId: id, path: path, signer: storedSigner(url, bundleId: id), running: false, copy: own(url))
    }

    /// Where this app is while no second copy of it runs. An agent asks for one with this place.
    func spare() -> String? {
        guard let place = NSRunningApplication(processIdentifier: parent).flatMap(Self.place), record(at: place)?.running == false else { return nil }
        return place.path
    }

    /// Finds an app by its name, its identifier or its place on the disk. Without a match it names similar ones. With
    /// `copies` a second copy of this app counts also when it does not run yet.
    func resolve(_ text: String, copies: Bool) -> Match {
        let running = NSWorkspace.shared.runningApplications.filter { $0.activationPolicy != .prohibited }
        var match = find(text.trimmingCharacters(in: .whitespacesAndNewlines), running, copies)
        if let app = match.app {
            match.twin = running.contains {
                $0.localizedName.map { plainLine($0, limit: 80) } == app.name
                    && ($0.processIdentifier == parent || $0.activationPolicy == .regular && Self.path($0) != app.path)
            }
        }
        return match
    }

    private func find(_ wanted: String, _ running: [NSRunningApplication], _ copies: Bool) -> Match {
        guard !wanted.isEmpty, wanted.utf8.count <= 1024 else { return Match() }
        if wanted.hasPrefix("/") || wanted.hasPrefix("~/") {
            let url = URL(fileURLWithPath: (wanted as NSString).expandingTildeInPath)
            guard url.pathExtension == "app", Bundle(url: url)?.bundleIdentifier != nil else { return Match() }
            let app = record(at: url)
            return own(url) && app?.running != true && !copies ? Match(own: true) : Match(app: app, closed: app == nil)
        }
        func same(_ a: String?, _ b: String) -> Bool { a?.compare(b, options: [.caseInsensitive, .diacriticInsensitive]) == .orderedSame }
        // What runs comes first, because older builds of an app can lie anywhere on the disk.
        let identified = running.filter { same($0.bundleIdentifier, wanted) }
        let fitting = identified.isEmpty ? running.filter { same($0.localizedName, wanted) } : identified
        if !fitting.isEmpty {
            let own = fitting.first { $0.processIdentifier == parent }, others = fitting.filter { $0.processIdentifier != parent }
            // A service in the background can have the name of an app. It counts only when no app has it.
            let shown = others.filter { $0.activationPolicy == .regular }
            var apps = (shown.isEmpty ? others : shown).map(record)
            if copies, let place = own.flatMap(Self.place), !apps.contains(where: { $0?.copy == true }) { apps.append(record(at: place)) }
            return .among(apps, own: own.map { $0.bundleIdentifier ?? "" })
        }
        let list = stored()
        // The one that macOS itself would open comes first.
        var places = [NSWorkspace.shared.urlForApplication(withBundleIdentifier: wanted)].compactMap { $0 } + NSWorkspace.shared.urlsForApplications(withBundleIdentifier: wanted)
        if places.isEmpty { places = list.filter { same($0.name, wanted) || same($0.url.deletingPathExtension().lastPathComponent, wanted) }.map(\.url) }
        if !places.isEmpty { return .among(places.prefix(12).map(record(at:))) }
        func bare(_ text: String) -> String {
            text.folding(options: [.caseInsensitive, .diacriticInsensitive], locale: nil).filter { !$0.isWhitespace && $0 != "-" }
        }
        let short = bare(wanted)
        var seen = Set<String>()
        let similar = (running.compactMap(\.localizedName) + list.map(\.name)).filter {
            let name = bare($0)
            return name.count > 2 && short.count > 2 && (name.contains(short) || short.contains(name))
        }.map { plainLine($0, limit: 60) }.filter { seen.insert($0).inserted }
        return Match(similar: Array(similar.prefix(6)))
    }

    /// Starts an allowed app without giving it the keyboard. One that runs already gets the wish to show a window.
    func launch(_ grant: Grant, copy: Copy?, job: Job, meanwhile: () -> Void) throws {
        // An app with a known signer can have moved since then.
        let places = [URL(fileURLWithPath: grant.path)] + NSWorkspace.shared.urlsForApplications(withBundleIdentifier: grant.bundleId)
        guard let url = places.first(where: { record(at: $0)?.key == grant.key }) else {
            throw Refusal("gone", "This app has changed or moved since the developer allowed it. Ask for it again with request.")
        }
        let options = NSWorkspace.OpenConfiguration()
        if testBuild(grant.bundleId) {
            // The app contains its own entry point and profile selection. Never pass it the host's files.
            guard running(grant).isEmpty else { return }
            options.createsNewApplicationInstance = true
            options.environment = ["GW_DEV_HOST": String(parent)]
        } else if own(url) {
            // macOS would turn to the app that runs this helper instead of starting another copy.
            guard let copy else {
                throw Refusal("unsupported", "Only the developer can start another copy of GateRook or open its window. Ask them.")
            }
            // One that runs opens its window by itself. A second one with the same data would end at once.
            guard running(grant).isEmpty else { return }
            options.createsNewApplicationInstance = true
            options.arguments = copy.arguments
            options.environment = copy.environment
        }
        if options.createsNewApplicationInstance, let last = ServerWindow.onScreen().last(where: { $0.layer == 0 }) {
            options.environment["GW_DEV_ABOVE"] = String(last.id)
        }
        options.activates = false
        options.addsToRecentItems = false
        options.promptsUserIfNeeded = false
        let done = DispatchSemaphore(value: 0)
        var failed = false
        try job.check()
        NSWorkspace.shared.openApplication(at: url, configuration: options) { _, error in
            failed = error != nil
            done.signal()
        }
        let until = ProcessInfo.processInfo.systemUptime + 15
        while done.wait(timeout: .now() + 0.1) == .timedOut, ProcessInfo.processInfo.systemUptime < until {
            meanwhile()
            try job.check()
        }
        if failed { throw Refusal("unsupported", "macOS could not start this app. Ask the developer to open it.") }
    }
}
