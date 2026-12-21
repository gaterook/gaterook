import AppKit
import Security

// Verify the running main process, the installed executable location, and the signing identity before requesting
// any Accessibility permission. A copy of the helper launched by a shell is never an authorized desktop.
func trustedWindowCaller(_ pid: pid_t) -> Bool {
    guard pid == getppid(), let app = NSRunningApplication(processIdentifier: pid), !app.isTerminated,
          let rawBundle = app.bundleURL, let executable = app.executableURL?.resolvingSymlinksInPath(),
          let own = Bundle.main.executableURL?.resolvingSymlinksInPath() else { return false }
    let bundle = rawBundle.resolvingSymlinksInPath()
    let id: String
    if own == bundle.appendingPathComponent("Contents/Resources/native/gaterook-window"),
       executable == bundle.appendingPathComponent("Contents/MacOS/GateRook") {
        #if GATEROOK_WINDOW_DEV
        // The local workspace rehearsal has its own app ID. Never admit that identity in release helpers.
        id = app.bundleIdentifier == "ai.msrv.gaterook.desktop.dev.workspace"
            ? "ai.msrv.gaterook.desktop.dev.workspace" : "ai.msrv.gaterook.desktop"
        #else
        id = "ai.msrv.gaterook.desktop"
        #endif
    } else {
        #if GATEROOK_WINDOW_DEV
        // The development launcher signs and caches its GateRook.app beside this checkout's dist directory.
        let desktop = own.deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        let cache = bundle.deletingLastPathComponent()
        guard own == desktop.appendingPathComponent("dist/native/gaterook-window"),
              bundle.lastPathComponent == "GateRook.app",
              cache.deletingLastPathComponent().standardizedFileURL.path == desktop.appendingPathComponent(".dev/runtime").path,
              cache.lastPathComponent.range(of: #"^[0-9a-f]{24}$"#, options: .regularExpression) != nil,
              executable == bundle.appendingPathComponent("Contents/MacOS/Electron") else { return false }
        id = "ai.msrv.gaterook.desktop.dev"
        #else
        return false
        #endif
    }
    guard app.bundleIdentifier == id else { return false }
    var me: SecCode?
    var parent: SecCode?
    var ownStatic: SecStaticCode?
    var info: CFDictionary?
    guard SecCodeCopySelf([], &me) == errSecSuccess, let me,
          SecCodeCopyStaticCode(me, [], &ownStatic) == errSecSuccess, let ownStatic,
          SecCodeCopySigningInformation(ownStatic, SecCSFlags(rawValue: kSecCSSigningInformation), &info) == errSecSuccess,
          let details = info as? [String: Any],
          SecCodeCopyGuestWithAttributes(nil, [kSecGuestAttributePid as String: pid] as CFDictionary, [], &parent) == errSecSuccess,
          let parent else { return false }
    var constraint = "identifier \"" + id + "\""
    if let team = details[kSecCodeInfoTeamIdentifier as String] as? String {
        guard team.range(of: #"^[A-Z0-9]{10}$"#, options: .regularExpression) != nil else { return false }
        constraint += " and anchor apple generic and certificate leaf[subject.OU] = \"" + team + "\""
    }
    var requirement: SecRequirement?
    return SecRequirementCreateWithString(constraint as CFString, [], &requirement) == errSecSuccess
        && SecCodeCheckValidity(parent, [], requirement) == errSecSuccess
}
