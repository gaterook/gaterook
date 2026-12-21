# Managed AI apps

When the [v3 workspace](workspace.md) starts, each verified runner becomes available as soon as its account check finishes. Open **Choose app** while the scan runs to see the results so far. GateRook automatically connects a verified default account the first time it finds one at startup. **Disconnect** preserves the runner's login and prevents automatic reconnection. Choose **Use account** to reconnect a local CLI profile.

In **Settings → AI apps**, check the account beside each runner. Choose **Sign in with another account** for a second profile. **Switch to** selects a previously verified account without a new browser visit. A completed switch stops active work for that app. Return to the original account to continue an existing conversation. Cancelling sign-in keeps the current account.

If a runner needs a browser login, **Sign in** starts it explicitly. The progress indicator and **Cancel** appear immediately. Complete authorization in the browser. Antigravity sends the result back to its CLI through a local callback. If you close the tab early, cancel and try again. If the CLI cannot confirm the result, check the account and choose **Scan again**. A desktop app and its runner can be signed into different accounts.

GateRook opens the selected desktop app at the start of a new conversation for Claude Desktop, Cursor, Antigravity and GitHub Copilot. The separate runner receives the prompt through a private local channel. Opening the GUI does not inject a message into an existing conversation there. Codex uses its own app-server directly.

## Required software on macOS

| Workspace selection | Managed runner | Checks before use |
| --- | --- | --- |
| Codex | Codex app-server 0.173.0 | Signed executable, private profile, provider account and model list |
| Claude Desktop | Explicitly selected Claude Code CLI | Separate signed app and CLI, first-party account and matching stream identity |
| Cursor | Cursor Agent CLI 2026.12.15-99da7c2 on Apple Silicon | Verified Cursor app, signed Node interpreter and pinned contents of the official CLI package |
| Antigravity | Antigravity CLI 1.5.25 | Verified Antigravity or Antigravity IDE app, Google-signed CLI, account identity and isolated session worker |
| GitHub Copilot | GitHub Copilot CLI 1.0.129 | Verified GitHub Copilot app and CLI, signed-in GitHub.com account reported by the runner |

**CLI not found** means the desktop application is present but its command line runner could not be located. **Check CLI** means the runner or its protocol could not be verified. **Sign in** indicates that the runner needs an account. **Connected** requires a matching verified account.

Use **Locate** to select an installed application or compatible runner. A matching filename alone cannot establish trust. For Cursor, select the original `cursor-agent` entry in the supported version's package. GateRook uses its verified interpreter and package directly. A command alias that points to a different product is ineligible.

If GitHub Copilot is installed without its CLI, **Install** is available on Apple Silicon. Choosing **Install** downloads the pinned `@github/copilot-darwin-arm64` package from npm. GateRook verifies the archive and executable hashes, GitHub's code signature and Apple notarization before placing the executable in private workspace storage. It runs no package scripts and leaves the system search path unchanged. A failed download, failed verification or existing destination prevents replacement.

## Local accounts on macOS

- GateRook checks the signed CLI using its own status or account protocol. The workspace keeps a separate configuration for each profile. The renderer receives a display name and connection state. It cannot supply a credential, profile path or sign-in URL.
- Codex and Antigravity can use their standard, owner-only CLI credential files through read-only links. The original CLI owns credential refresh. Cursor uses its default login Keychain through the system security helper, with workspace-specific configuration and project data. Claude Code and Copilot use verified workspace profiles.
- When Antigravity omits an email address, GateRook shows a short profile label. The signed CLI must return a successful authenticated usage report with a stable credential file generation. Replacing or updating that credential invalidates the binding and may require reconnecting and starting a new chat.

## Access and recovery

- A successful connection records an account binding. An older profile without a binding needs a fresh connection. A resumed conversation must match its original account, runner profile and ordered folder grants. Disconnecting cancels active work for that app. An interrupted operation is never sent again automatically.
- Cursor, Antigravity and Copilot use Agent Client Protocol (ACP) version 1. The runner must advertise HTTP MCP support and enumerate the private tool channel before a prompt is sent. GateRook accepts only supported session load or resume operations. If the runner cannot resume, the existing conversation stays separate.
- The first ACP conversation can use the runner's default model. Later model and effort options come from the runner's session capabilities for that account. A missing option or rejected configuration stops the request. A successful protocol handshake alone does not establish an authenticated account.
- Each managed turn has a separate service channel. GRAI applies its current discovery, authorization and approval rules on the default endpoint. File tools use the selected project folders and enforce text and revision limits. A chat without a project has no project file tools. The ACP client exposes no general terminal or filesystem callbacks. Personal browser and window controls remain limited to Codex with an explicit live grant.
- **Stop** cancels the active turn. Check its transcript and working files before continuing. Confirm any uncertain service outcome in GRAI before issuing another request.

## Verification

From the repository root, run the local protocol, binding and cancellation tests.

```sh
cd backend
go test -race -count=1 ./internal/agents ./internal/workspace
```

For the optional checks below, use a Mac with the applications and compatible runners in the table. Supply a trusted Copilot CLI executable and its original npm archive. The checks use disposable profiles, verify the archive and probe the runner protocols without submitting an inference prompt or launching a sign-in.

```sh
GATEROOK_TEST_CODEX=1 \
GATEROOK_TEST_CLAUDE=1 \
GATEROOK_TEST_ACP=1 \
GATEROOK_TEST_COPILOT="/absolute/path/to/copilot" \
GATEROOK_TEST_COPILOT_ARCHIVE="/absolute/path/to/copilot-darwin-arm64-1.0.129.tgz" \
go test -race -count=1 -v ./internal/agents
```

A signed-out handshake establishes protocol compatibility and refusal of unauthorized access. Live account selection, inference, conversation resumption and changes to GRAI permissions during active sessions require separate authenticated acceptance tests for each runner.
