# GateRook Workspace

GateRook connects a coding app to private chats, Jira and GitHub tasks, Git checkouts and review. GRAI owns service credentials, tool discovery, access policy and service execution on its default endpoint. A missing or offline hub leaves workspace actions available.

## Run locally

Use the Node and npm versions in [package.json](../package.json) and the Go toolchain in [go.mod](../backend/go.mod). On macOS, install Xcode Command Line Tools for the native helpers. The workspace build uses Go, Angular and Electron.

```sh
npm ci
npm run build:v3
npm run start:v3
```

This development build stores its profile in `desktop/.dev/workspace-v3`. The operating system protects the storage key. If the profile cannot be unlocked, check key storage and whether another instance is open. Keep the key file and encrypted database together. Deleting the key prevents recovery. The Java build, default launcher, installed application and their data remain separate.

1. Open **Settings → AI apps**. On macOS the managed execution adapter uses the signed Codex CLI and an isolated profile. Sign in there even if Codex is already connected elsewhere. Other listed apps support discovery only.
2. Check **Settings → GRAI**. GateRook can install the pinned, signed macOS CLI into a private directory. Confirm the initial client grant when prompted. Restore revoked permissions in GRAI. An existing installation needs a compatible running daemon.
3. Open **Settings → Ticket systems** to authorize a GitHub or Jira Cloud account through native token entry on macOS. Review the account and selected scopes. Browser sign-in for trackers is unavailable. Jira descriptions use plain text.
4. Add a project with one or more Git repositories. The first folder is primary. Each selected repository starts in a separate worktree unless you explicitly allow direct local edits. The optional encrypted index stores committed file names. Disable it to stop reads and hide results.
5. Start a chat or launch work from a ticket. A request for direct access or automatic edits opens a system confirmation. The managed file tools support text. The embedded browser is available in the conversation. Personal tab sharing and Mac app control require a live turn, an explicit grant and a supported local environment.
6. Inspect the changes for each repository. A local merge requires the reviewed commit and a clean, unchanged target that can fast-forward. A GitHub pull request requires an already published branch. Review the exact head, base, title and body before confirming. The Dev and Production checklists record human observations. They run no deployments.

## Check a migration copy

Close the source application before copying a profile. Keep the original and the backup offline and private. A profile can include credential material, local sessions, logs and repository paths. Do not put it in Git. Use a disposable, owner-only copy for each test. The inspector expects an absolute path.

```sh
npm run inspect:v3 -- "/absolute/path/to/profile-copy"
```

The inspector checks the legacy database and returns counts and a status code. `EXPORTER_REQUIRED` means the inventory was read and the transfer is pending. No credential, tracker, account or history record is imported. A busy or unsupported source must be resolved before retrying. The [migration contract](../backend/contracts/migration/connection-receipt-v1.schema.json) requires a trusted exporter, a matching GRAI importer and authenticated receipts. The default launcher stays on the previous version until transfer, recovery and platform qualification succeed.

## Verify

```sh
npm run test:v3
(cd backend && go vet ./... && go test -race ./...)
npm test -w ui
npm run build -w ui
npm test -w desktop
GATEROOK_TEST_CORE=1 node --test desktop/test/workspace-core.test.ts
```

The last command starts the Go binary with temporary test keys and checks restart, profile isolation and invalid input. It does not access a personal keychain.

### Visual comparison

The optional comparison requires Chrome and a prepared copy of the [pinned design kit](../backend/contracts/acceptance/README.md) with its own test dependencies. It is independent of the desktop build.

```sh
npm run build:v3
node scripts/compare-workspace.mjs "/absolute/path/to/design" --matrix
node scripts/compare-workspace.mjs "/absolute/path/to/design" --matrix --populated
```

Open `ai/comparison/index.html` and `ai/comparison-populated/index.html`. Each report includes the design screenshot, the compiled Angular view, a split view and a pixel difference image. The test uses matching synthetic data on separate local origins. It compares the visible viewport at scale one, rejects all changed pixels and reports browser errors. Real accounts, external actions, offscreen content and operating system dialogs require separate verification.
