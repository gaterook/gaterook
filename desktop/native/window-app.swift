import AppKit
import Carbon.HIToolbox
import CryptoKit
import Security

// Launch Services also knows browsers beyond the built-in list. This queries local registrations only.
private let browsers = Set(NSWorkspace.shared.urlsForApplications(toOpen: URL(string: "https://example.invalid/")!)
    .map { $0.resolvingSymlinksInPath().path })

// Authentication, system consent, agents, shells and remote control can extend access outside the
// approved app. Browsers have their own tab-sharing flow. All actions use this same exclusion list.
private let protectedApps = [
    "ai.msrv.gaterook", "com.gaterook.", "com.openai.", "com.anthropic.", "com.todesktop.230313mzl4w4u92",
    "com.cursor.", "com.exafunction.", "com.google.antigravity", "ai.codium.", "com.microsoft.vscode",
    "com.apple.systempreferences", "com.apple.systemsettings", "com.apple.preferences.", "com.apple.security",
    "com.apple.keychainaccess", "com.apple.passwords", "com.apple.installer", "com.apple.packagekit.",
    "com.apple.loginwindow", "com.apple.settings.privacy", "com.apple.tcc", "com.apple.authorizationhost",
    "com.apple.authenticationservices", "com.apple.localauthentication", "com.apple.coreauth",
    "com.apple.softwareupdate", "com.apple.screensharing", "com.apple.remotedesktop",
    "com.apple.terminal", "com.apple.scripteditor", "com.apple.automator", "com.apple.shortcuts",
    "com.googlecode.iterm", "com.mitchellh.ghostty", "dev.warp.", "com.github.wez.", "org.alacritty",
    "net.kovidgoyal.kitty", "co.zeit.hyper", "org.tabby", "com.electron.terminus", "com.termius.",
    "com.agilebits.", "com.1password.", "com.bitwarden.", "com.lastpass.", "org.keepass", "com.dashlane.",
    "com.teamviewer.", "com.anydesk.", "com.microsoft.rdc", "com.apple.safari", "com.google.chrome",
    "com.brave.browser", "com.microsoft.edgemac", "org.mozilla.firefox", "org.mozilla.floorp",
    "org.chromium.", "com.operasoftware.", "com.vivaldi.", "company.thebrowser.", "org.torproject."
]

private func digest(_ fields: String...) -> String {
    SHA256.hash(data: Data(fields.joined(separator: "\0").utf8)).map { String(format: "%02x", $0) }.joined()
}

extension CaptureWindow {
    // Follow the original window across layout changes. The run and process instance are
    // unique to this grant, even if macOS later reuses a process or window number.
    func token(run: String, instance: String) -> String {
        digest("window", run, instance, String(owner), String(id))
    }
}

// An identifier or path is never sufficient for a permanent grant. Check the running code against an
// independent Apple or distribution requirement before incorporating its own designated requirement.
// Development, ad-hoc and unsigned builds can be selected only for their current process lifetime.
func verifiedSigner(pid: pid_t, bundleId: String) -> String? {
    var guest: SecCode?
    var code: SecStaticCode?
    var info: CFDictionary?
    guard ApplicationGrant.eligible(bundleId),
          SecCodeCopyGuestWithAttributes(nil, [kSecGuestAttributePid as String: pid] as CFDictionary, [], &guest) == errSecSuccess,
          let guest, SecCodeCopyStaticCode(guest, [], &code) == errSecSuccess, let code,
          SecCodeCopySigningInformation(code, SecCSFlags(rawValue: kSecCSSigningInformation), &info) == errSecSuccess,
          let details = info as? [String: Any], details[kSecCodeInfoIdentifier as String] as? String == bundleId
    else { return nil }
    let identifier = "identifier \"" + bundleId + "\" and "
    func matches(_ rule: String) -> Bool {
        var requirement: SecRequirement?
        return SecRequirementCreateWithString((identifier + rule) as CFString, [], &requirement) == errSecSuccess
            && requirement != nil && SecCodeCheckValidity(guest, [], requirement) == errSecSuccess
    }
    let issuer: String
    if matches("anchor apple") {
        issuer = "Apple"
    } else {
        guard let team = details[kSecCodeInfoTeamIdentifier as String] as? String,
              team.range(of: #"\A[A-Z0-9]{10}\z"#, options: .regularExpression) != nil,
              matches("anchor apple generic and certificate leaf[subject.OU] = \"" + team + "\" and "
                  + "(certificate leaf[field.1.2.840.113635.100.6.1.13] exists or "
                  + "certificate leaf[field.1.2.840.113635.100.6.1.9] exists)") else { return nil }
        issuer = team
    }
    var requirement: SecRequirement?
    var data: CFData?
    guard SecCodeCopyDesignatedRequirement(code, [], &requirement) == errSecSuccess, let requirement,
          SecCodeCheckValidity(guest, [], requirement) == errSecSuccess,
          SecRequirementCopyData(requirement, [], &data) == errSecSuccess, let data else { return nil }
    return issuer + ":" + (data as Data).base64EncodedString()
}

struct ApplicationGrant: Encodable, Equatable {
    let name: String
    let bundleId: String
    let instance: String
    let identity: String?

    static func eligible(_ id: String) -> Bool {
        id.utf8.count <= 255
            && id.range(of: #"\A[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+\z"#, options: .regularExpression) != nil
            && !protectedApps.contains(where: id.lowercased().hasPrefix)
    }

    init?(name: String, bundleId: String, pid: pid_t, started: UInt64, executable: String, verifiedSigner: String?) {
        guard Self.eligible(bundleId) else { return nil }
        var label = ""
        for scalar in name.unicodeScalars where scalar.properties.generalCategory != .format
            && !CharacterSet.controlCharacters.contains(scalar) && !CharacterSet.newlines.contains(scalar) {
            guard label.utf16.count + scalar.utf16.count <= 100 else { break }
            label.unicodeScalars.append(scalar)
        }
        self.name = label.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !self.name.isEmpty else { return nil }
        self.bundleId = bundleId
        identity = verifiedSigner.map { digest("signed", bundleId, $0) }
        instance = digest("running", String(pid), String(started), executable, bundleId, identity ?? "")
    }

    // Explicit null distinguishes a task-only app from a malformed or incomplete record.
    enum CodingKeys: CodingKey { case name, bundleId, instance, identity }
    func encode(to encoder: Encoder) throws {
        var values = encoder.container(keyedBy: CodingKeys.self)
        try values.encode(name, forKey: .name)
        try values.encode(bundleId, forKey: .bundleId)
        try values.encode(instance, forKey: .instance)
        try values.encode(identity, forKey: .identity)
    }
}

// Multiple launches or copies can have the same name and bundle ID, including an unsigned
// lookalike alongside the signed original. The person cannot distinguish them in chat.
func uniqueBundleIds(_ ids: [String]) -> Set<String> {
    let grouped = Dictionary(grouping: ids, by: { $0.lowercased() })
    return Set(grouped.filter { $0.value.count == 1 }.keys)
}

struct TaskApplication {
    let app: NSRunningApplication
    let grant: ApplicationGrant

    private init?(_ app: NSRunningApplication, parent: pid_t) {
        let pid = app.processIdentifier
        var info = proc_bsdinfo()
        let size = Int32(MemoryLayout<proc_bsdinfo>.size)
        var path = [CChar](repeating: 0, count: 4 * Int(MAXPATHLEN))
        guard pid > 1, pid != parent, geteuid() != 0, !app.isTerminated, !app.isHidden,
              app.activationPolicy == .regular, app.isFinishedLaunching,
              let bundleId = app.bundleIdentifier, ApplicationGrant.eligible(bundleId),
              let name = app.localizedName, let bundle = app.bundleURL?.resolvingSymlinksInPath(),
              bundle.pathExtension.lowercased() == "app", !browsers.contains(bundle.path),
              let executable = app.executableURL?.resolvingSymlinksInPath().path,
              executable.hasPrefix(bundle.path + "/Contents/MacOS/"),
              proc_pidpath(pid, &path, UInt32(path.count)) > 0,
              URL(fileURLWithPath: String(cString: path)).resolvingSymlinksInPath().path == executable,
              proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, size) == size,
              info.pbi_uid == geteuid(), info.pbi_ruid == getuid(), info.pbi_start_tvsec > 0,
              let grant = ApplicationGrant(name: name, bundleId: bundleId, pid: pid,
                  started: info.pbi_start_tvsec * 1_000_000 + info.pbi_start_tvusec,
                  executable: executable, verifiedSigner: verifiedSigner(pid: pid, bundleId: bundleId)),
              !app.isTerminated else { return nil }
        self.app = app
        self.grant = grant
    }

    private static func candidates() -> [NSRunningApplication] {
        let apps = NSWorkspace.shared.runningApplications.filter { !$0.isTerminated && $0.activationPolicy == .regular }
        let unique = uniqueBundleIds(apps.compactMap(\.bundleIdentifier))
        return apps.filter { unique.contains($0.bundleIdentifier?.lowercased() ?? "") }
    }

    static func running(parent: pid_t) -> [TaskApplication] {
        candidates().compactMap { TaskApplication($0, parent: parent) }
    }

    static func resolve(_ request: Request) throws -> TaskApplication {
        let matches = running(parent: request.parent).filter { $0.grant.instance == request.instance }
        guard matches.count == 1 else { throw Failure.gone }
        try matches[0].check(request)
        return matches[0]
    }

    func check(_ request: Request) throws {
        try request.check()
        guard !app.isTerminated, grant.instance == request.instance,
              let current = Self.candidates().first(where: { $0.processIdentifier == app.processIdentifier }),
              TaskApplication(current, parent: request.parent)?.grant == grant else { throw Failure.gone }
        guard trustedWindowCaller(request.parent) else { throw Failure.invalid }
        guard !IsSecureEventInputEnabled() else { throw Failure.protected }
        try request.check()
    }
}
