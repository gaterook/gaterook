# GateRook

**Agentic Workspace for Developers**

GateRook is a desktop app for working with coding agents. Pick up Jira and GitHub tasks, let an agent work on each one in its own Git worktree, follow the conversation and review the changes before they are merged or published. GRAI manages the service connections available to agents.

**Works with Codex · Claude Desktop · Cursor · GitHub Copilot · Antigravity**

[![OpenSSF Best Practices](https://www.bestpractices.dev/projects/17310/badge)](https://www.bestpractices.dev/en/projects/17310)

[Website](https://gaterook.com) · [Workspace guide](docs/workspace.md) · [AI apps](docs/workspace-ai-apps.md) · [Assist](docs/workspace-assist.md) · [Build from source](#build-and-run-locally) · [Support](mailto:support@gaterook.com)

Version 3 is in development. [GateRook 2](#gaterook-2) is the released application.

## Build and run locally

This repository contains the complete application source, tests, runtime assets, and build inputs. The stack is Electron 45, Angular 22 and Go.

Install **Node.js 24.22.1** with npm **11.19.1** (see `.nvmrc`) and the **Go** toolchain named in [go.mod](backend/go.mod). On macOS, install Xcode Command Line Tools for the native helpers. Electron requires a graphical desktop session.

```bash
git clone https://github.com/gaterook/gaterook.git
cd gaterook
# If you use nvm: nvm install && nvm use
npm ci
npm run build
npm start
```

The development build keeps its profile in `desktop/.dev/workspace-dev`, apart from an installed GateRook and its data. Rebuild after source changes with `npm run build`. To run a second copy beside the first one, give it [a profile of its own](docs/workspace.md#run-a-second-copy). The [workspace guide](docs/workspace.md) describes the first start, tasks and reviews.

Run the tests of the most important functions before a build or a merge:

```bash
npm test                          # The tests that scripts/essential-tests.json names
```

All other tests are off by default. Run the ones of the part you changed:

```bash
npm run test:v3                   # Go core
npm test -w desktop               # Electron type checking and unit tests
npm test -w ui                    # Angular component and behavior tests
npm run test:git                  # All tests that start Git
npm run test:native               # The macOS helper for apps, compiled from Swift
npm run test:all                  # All of them, after an upgrade of Go, Node.js, Angular or Electron
```

The [workspace guide](docs/workspace.md#tests) shows how to run a single package or file.

A local build does not verify a signed installer or published release.

## GateRook 2

GateRook 2 is an MCP Firewall: a desktop app that puts scoped permissions, encrypted credentials, action approvals, and audit history between AI apps and connected infrastructure.

[![Download for macOS (Apple Silicon)](https://img.shields.io/badge/Download_for_macOS-Apple_Silicon-6C56EE?style=for-the-badge)](https://github.com/gaterook/gaterook/releases/download/v2.1.1/GateRook-2.1.1-mac-arm64.dmg)
[![Get GateRook for Windows from Microsoft Store](https://img.shields.io/badge/Windows-Microsoft_Store-6C56EE?style=for-the-badge)](https://apps.microsoft.com/detail/9ncv7wxz9wsv)

macOS: direct download of the **2.1.1 Apple Silicon `.dmg`**. Windows: install and update through Microsoft Store. [Release notes](https://github.com/gaterook/gaterook/releases/latest).

Its source, connector guides and security model are at the [`v2.1.1`](https://github.com/gaterook/gaterook/tree/v2.1.1#readme) tag.

## Documentation and support

| Resource | What you will find |
| --- | --- |
| [Workspace guide](docs/workspace.md) | Running the app, tasks, reviews, GRAI, migration checks and the local macOS package. |
| [AI apps](docs/workspace-ai-apps.md) | Supported apps and their runners, accounts, models and what agents can use: Git, sites and apps of the Mac. |
| [Assist](docs/workspace-assist.md) | How GateRook tests, merges and takes tasks by itself, prepares releases and looks for what could be better, and what stays with you. |
| [Repository layout](docs/repository-layout.md) / [Contributor rules](AGENTS.md) | Where code belongs and how to contribute. |
| [Governance](GOVERNANCE.md) / [Code of conduct](CODE_OF_CONDUCT.md) | Who makes project decisions, how to participate, and where to raise conduct concerns. |
| [Research](docs/research/README.md) | Curated technical investigations behind GateRook 2. |
| [Roadmap](docs/roadmap.md) | Priorities for team connection sharing, security review, and integrations. |

Report bugs or request features in [GitHub Issues](https://github.com/gaterook/gaterook/issues), or contact [support@gaterook.com](mailto:support@gaterook.com). Contributions are welcome; read [AGENTS.md](AGENTS.md) before making changes. Repository content is English only, and internal AI scratch work belongs in the ignored root `ai/` directory.

## Author

GateRook was created by [Vadym Dobroskok](https://www.linkedin.com/in/dobroskok/), Tech Lead at [ProvenBase Inc.](https://provenbase.com/)

## License

GateRook is licensed under the [Apache License, Version 2.0](LICENSE). Bundled third-party components retain their respective licenses and notices.
