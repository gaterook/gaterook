import AppKit
import SwiftUI

enum MacPermission: CaseIterable {
    case control, screen

    var name: String {
        if self == .screen { return "Screen Recording" }
        if #available(macOS 27.3, *) { return "Window control" }
        if #available(macOS 27, *) { return "Device Control and Data Access" }
        return "Accessibility"
    }

    var settings: URL {
        let pane = self == .screen ? "ScreenCapture" : "Accessibility"
        return URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_" + pane)!
    }
}

struct MacGrants: Equatable {
    var control = AXIsProcessTrusted()
    var screen = CGPreflightScreenCaptureAccess()
    var complete: Bool { control && screen }

    func allows(_ permission: MacPermission) -> Bool { permission == .control ? control : screen }

    // One ASCII digit per preflight on the private pipe. Screen Recording and Accessibility
    // are independent. The panel uses these snapshots only for display and navigation.
    var status: UInt8 { UInt8(ascii: "0") + (screen ? 1 : 0) + (control ? 2 : 0) }

    mutating func refresh(from fd: Int32) -> Bool {
        var descriptor = pollfd(fd: fd, events: Int16(POLLIN), revents: 0)
        var bytes = [UInt8](repeating: 0, count: 64)
        // Never block the modal run loop. Drain queued changes before showing the result.
        while true {
            let ready = poll(&descriptor, 1, 0)
            if ready == 0 { return true }
            let count = ready > 0 ? read(fd, &bytes, bytes.count) : -1
            guard count > 0 else {
                self = MacGrants(control: false, screen: false)
                return false
            }
            let value = bytes[count - 1]
            screen = value == UInt8(ascii: "1") || value == UInt8(ascii: "3")
            control = value == UInt8(ascii: "2") || value == UInt8(ascii: "3")
        }
    }
}

// Window Server coordinates start at the top left of the primary screen. Before Accessibility is
// granted we can follow the Settings window by its bounds without reading its contents or title.
private func settingsFrame() -> CGRect? {
    guard let pid = NSRunningApplication.runningApplications(withBundleIdentifier: "com.apple.systempreferences")
        .first?.processIdentifier, let top = NSScreen.screens.first?.frame.maxY,
        let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
            as? [[String: Any]] else { return nil }
    for window in windows where window[kCGWindowOwnerPID as String] as? pid_t == pid
        && window[kCGWindowLayer as String] as? Int == 0 {
        if let bounds = window[kCGWindowBounds as String] as? NSDictionary,
           var frame = CGRect(dictionaryRepresentation: bounds), frame.width >= 540, frame.height >= 360 {
            frame.origin.y = top - frame.maxY
            return frame
        }
    }
    return nil
}

func helperFrame(settings: CGRect?, visible: CGRect) -> CGRect {
    let width = min(532, visible.width - 16)
    let height: CGFloat = 112
    let x = (settings?.maxX ?? (visible.midX + width / 2)) - width - 10
    // The recording pane normally has a second (audio-only) group below the list. Keep the top
    // group exposed on shorter displays. The person can move the panel by its background.
    let y = settings.map { $0.minY + min(168, max(0, $0.height - 800)) } ?? (visible.minY + 32)
    return CGRect(x: min(max(x, visible.minX + 8), visible.maxX - width - 8),
                  y: min(max(y, visible.minY + 8), visible.maxY - height - 8), width: width, height: height)
}

func applicationDragItem(_ bundle: URL) -> NSDraggingItem {
    // A real file URL, just like dragging the application in Finder. The system draws the drop target.
    NSDraggingItem(pasteboardWriter: bundle as NSURL)
}

private final class ApplicationRow: NSView, NSDraggingSource {
    let bundle: URL

    init(bundle: URL) {
        self.bundle = bundle
        super.init(frame: .zero)
        setAccessibilityElement(true)
        setAccessibilityRole(.image)
        setAccessibilityLabel("GateRook application")
        setAccessibilityHelp("Drag GateRook into the permissions list in System Settings.")
    }
    required init?(coder: NSCoder) { nil }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override var mouseDownCanMoveWindow: Bool { false }
    override func resetCursorRects() { addCursorRect(bounds, cursor: .openHand) }
    override func mouseDown(with event: NSEvent) {}

    override func mouseDragged(with event: NSEvent) {
        let item = applicationDragItem(bundle)
        let icon = NSWorkspace.shared.icon(forFile: bundle.path)
        let point = convert(event.locationInWindow, from: nil)
        item.setDraggingFrame(CGRect(x: point.x - 16, y: point.y - 16, width: 32, height: 32), contents: icon)
        beginDraggingSession(with: [item], event: event, source: self)
    }

    func draggingSession(_ session: NSDraggingSession, sourceOperationMaskFor context: NSDraggingContext) -> NSDragOperation {
        context == .outsideApplication ? .copy : []
    }
    func ignoreModifierKeys(for session: NSDraggingSession) -> Bool { true }
}

private struct DragSurface: NSViewRepresentable {
    let bundle: URL
    func makeNSView(context: Context) -> ApplicationRow { ApplicationRow(bundle: bundle) }
    func updateNSView(_ view: ApplicationRow, context: Context) {}
}

private struct PermissionRow: View {
    let permission: MacPermission
    let granted: Bool
    let allow: () -> Void

    var body: some View {
        HStack(spacing: 14) {
            Image(systemName: permission == .screen ? "camera.viewfinder" : "cursorarrow.click.2")
                .font(.system(size: 26, weight: .medium)).foregroundStyle(Color.accentColor)
                .frame(width: 38).accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 4) {
                Text(permission.name).font(.system(size: 15, weight: .semibold))
                Text(permission == .screen ? "Share one screenshot when you approve it."
                    : "Arrange windows and press buttons you choose.")
                    .foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 4)
            if granted {
                Label("Done", systemImage: "checkmark").font(.system(size: 13, weight: .medium))
            } else {
                Button("Allow", action: allow).buttonStyle(.borderedProminent)
                    .accessibilityLabel("Allow " + permission.name)
            }
        }
        .padding(.horizontal, 18).frame(height: 82)
        .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
        .shadow(color: .black.opacity(0.09), radius: 5, y: 2)
    }
}

struct PermissionContent: View {
    let bundle: URL
    let grants: MacGrants
    let selection: MacPermission?
    let failed: Bool
    let select: (MacPermission?) -> Void
    let finish: () -> Void
    var task: MacPermission? = nil

    var body: some View {
        content.frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(Color(nsColor: .windowBackgroundColor)).ignoresSafeArea()
    }

    @ViewBuilder private var content: some View {
        if let selection {
            HStack(alignment: .bottom, spacing: 16) {
                Button { select(nil) } label: {
                    Image(systemName: "chevron.left").font(.headline).frame(width: 24, height: 24)
                }
                .buttonStyle(.borderless).background(.regularMaterial, in: Circle()).padding(.bottom, 9)
                .accessibilityLabel("Back to Computer Use permissions").keyboardShortcut(.cancelAction)
                VStack(alignment: .leading, spacing: 8) {
                    HStack(spacing: 8) {
                        Image(systemName: "arrow.up").font(.system(size: 26, weight: .heavy))
                            .foregroundStyle(Color.accentColor).frame(width: 32)
                        if #available(macOS 27.3, *), selection == .control {
                            Text("Drag **GateRook** to the list above and choose the apps to allow.")
                        } else {
                            Text("Drag **GateRook** to the list above, then turn it on.")
                        }
                    }
                    HStack(spacing: 8) {
                        Image(nsImage: NSWorkspace.shared.icon(forFile: bundle.path)).resizable().frame(width: 30, height: 30)
                        Text("GateRook")
                        Spacer()
                    }
                    .padding(.horizontal, 8).frame(height: 42)
                    .background(Color(nsColor: .controlBackgroundColor), in: RoundedRectangle(cornerRadius: 7))
                    .overlay(RoundedRectangle(cornerRadius: 7).strokeBorder(.separator))
                    .overlay(DragSurface(bundle: bundle))
                    .help("Drag to " + selection.name + ". If GateRook is listed, turn it on.")
                }
            }.padding(.horizontal, 20)
        } else {
            VStack(spacing: 12) {
                if let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: "com.apple.systempreferences") {
                    Image(nsImage: NSWorkspace.shared.icon(forFile: url.path)).resizable()
                        .frame(width: 64, height: 64).accessibilityHidden(true)
                }
                Text("Computer Use on Mac").font(.system(size: 26, weight: .bold))
                Group {
                    switch task {
                    case .control: Text("Your task agent needs permission to work with a window.")
                    case .screen: Text("Your task agent is asking for a screenshot.")
                    case nil: Text("Choose what GateRook can do in your tasks.")
                    }
                }.font(.system(size: 14))
                VStack(spacing: 14) {
                    ForEach(MacPermission.allCases, id: \.self) { permission in
                        PermissionRow(permission: permission, granted: grants.allows(permission)) { select(permission) }
                    }
                }.padding(.horizontal, 36).padding(.top, 16)
                Spacer(minLength: 0)
                HStack {
                    if failed {
                        Text("Open Privacy & Security in System Settings and try again.").foregroundStyle(.red)
                    } else if task == .control {
                        Text("You approve each window action separately.").foregroundStyle(.secondary)
                    } else if task == .screen {
                        Text("Continue enables Computer Use. You approve each screenshot.").foregroundStyle(.secondary)
                    } else if !grants.screen {
                        Text("Screen Recording is required for screenshots.").foregroundStyle(.secondary)
                    } else if !grants.control {
                        Text("You can continue with screenshots only.").foregroundStyle(.secondary)
                    }
                    Spacer()
                    Button("Continue", action: finish).keyboardShortcut(.defaultAction)
                        .disabled(!grants.allows(task ?? .screen))
                }.padding(.horizontal, 22)
            }.padding(.top, 44).padding(.bottom, 22)
        }
    }
}

// Keep one native window throughout. Resizing it (rather than minimizing to the Dock) keeps
// the drag source above System Settings without taking key focus from the destination.
@MainActor
final class PermissionPanel: NSObject, NSWindowDelegate {
    private let bundle: URL
    private let task: MacPermission?
    private let panel = NSPanel(contentRect: .zero, styleMask: [.titled, .closable, .fullSizeContentView, .nonactivatingPanel],
                                backing: .buffered, defer: false)
    private var grants: MacGrants
    private var selected: MacPermission?
    private var failed = false
    private var previousSettings: CGRect?
    private var overview = CGRect(x: 0, y: 0, width: 592, height: 472)

    init(bundle: URL, grants: MacGrants, task: MacPermission? = nil) {
        self.bundle = bundle
        self.grants = grants
        self.task = task
        super.init()
        panel.title = "GateRook Computer Use"
        panel.titleVisibility = .hidden
        panel.titlebarAppearsTransparent = true
        panel.isMovableByWindowBackground = true
        panel.isReleasedWhenClosed = false
        panel.hidesOnDeactivate = false
        panel.delegate = self
        panel.setFrame(overview, display: false)
        panel.center()
        overview = panel.frame
    }

    func windowShouldClose(_ sender: NSWindow) -> Bool {
        NSApp.stopModal(withCode: .cancel)
        return false
    }

    private func render() {
        let view = PermissionContent(bundle: bundle, grants: grants, selection: selected, failed: failed,
            select: { [weak self] in self?.choose($0) }, finish: { [weak self] in
                guard let self, self.selected == nil else { return }
                self.refresh()
                guard self.grants.allows(self.task ?? .screen) else { return }
                NSApp.stopModal(withCode: .OK)
            }, task: task)
        if let host = panel.contentView as? NSHostingView<PermissionContent> {
            host.rootView = view
        } else {
            let host = NSHostingView(rootView: view)
            if #available(macOS 13, *) { host.sizingOptions = [] }
            panel.contentView = host
        }
    }

    private func move(to frame: CGRect) {
        let animate = !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
        panel.setFrame(frame, display: true, animate: animate)
    }

    private func followSettings() {
        let settings = settingsFrame()
        if previousSettings == settings && panel.frame.height <= 112 { return }
        previousSettings = settings
        let display = NSScreen.screens.first { screen in
            guard let settings else { return false }
            return screen.frame.contains(CGPoint(x: settings.midX, y: settings.midY))
        } ?? panel.screen ?? NSScreen.main
        if let display {
            move(to: helperFrame(settings: settings, visible: display.visibleFrame))
        }
    }

    private func choose(_ permission: MacPermission?) {
        failed = false
        if let permission {
            guard selected == nil, !grants.allows(permission) else { return }
            guard NSWorkspace.shared.open(permission.settings) else {
                failed = true
                render()
                return
            }
            overview = panel.frame
        }
        selected = permission
        panel.collectionBehavior = permission == nil ? [] : [.canJoinAllSpaces, .fullScreenAuxiliary]
        panel.standardWindowButton(.closeButton)?.isHidden = permission != nil
        panel.level = permission == nil ? .normal : .floating
        render()
        if permission == nil {
            move(to: overview)
            NSApp.activate(ignoringOtherApps: true)
            panel.makeKeyAndOrderFront(nil)
        } else {
            followSettings()
            panel.orderFrontRegardless()
        }
    }

    @objc private func refresh() {
        let previous = grants
        guard grants.refresh(from: STDIN_FILENO) else {
            NSApp.stopModal(withCode: .cancel)
            return
        }
        if grants != previous {
            if let selected, grants.allows(selected) { choose(nil) }
            else { render() }
        }
        if selected != nil { followSettings() }
    }

    func run() -> Bool {
        render()
        NSApp.activate(ignoringOtherApps: true)
        let timer = Timer(timeInterval: 0.75, target: self, selector: #selector(refresh), userInfo: nil, repeats: true)
        RunLoop.main.add(timer, forMode: .modalPanel)
        defer {
            timer.invalidate()
            panel.orderOut(nil)
        }
        return NSApp.runModal(for: panel) == .OK
    }
}
