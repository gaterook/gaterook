import AppKit
import ApplicationServices

/// The exit codes of this helper, which the desktop translates.
enum Failure: Int32, Error {
    case denied = 1, unsupported = 5, invalid = 7
}

#if !GATEROOK_WINDOW_TEST
@main
private struct ComputerMain {
    @MainActor
    private static func run(_ args: [String]) throws {
        guard args.count == 3, let parent = pid_t(args[2]), parent > 1, trustedWindowCaller(parent),
              let bundle = NSRunningApplication(processIdentifier: parent)?.bundleURL else { throw Failure.invalid }
        switch args[1] {
        case "--serve":
            guard #available(macOS 14.0, *) else { throw Failure.unsupported }
            serve(parent)
        case "--permissions":
            FileHandle.standardOutput.write(Data([MacGrants().status]))
        case "--review":
            _ = NSApplication.shared
            NSApp.setActivationPolicy(.accessory)
            NSApp.finishLaunching()
            guard PermissionPanel(bundle: bundle, grants: MacGrants()).run() else { throw Failure.denied }
        default: throw Failure.invalid
        }
    }

    @MainActor
    static func main() {
        do { try run(CommandLine.arguments) } catch let failure as Failure { exit(failure.rawValue) } catch { exit(Failure.unsupported.rawValue) }
    }
}
#endif

/// Answers the requests of the desktop until it ends.
@available(macOS 14.0, *)
@MainActor
func serve(_ parent: pid_t) {
    _ = NSApplication.shared
    NSApp.setActivationPolicy(.accessory)
    signal(SIGPIPE, SIG_IGN)
    signal(SIGTERM, SIG_IGN)
    let server = Server(parent: parent)
    let ending = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .global(qos: .userInitiated))
    ending.setEventHandler { server.finish() }
    ending.resume()
    Thread.detachNewThread { server.read() }
    NSApp.run()
}
