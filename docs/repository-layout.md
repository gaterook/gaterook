# Repository layout

GateRook lives in a single application source tree: a Go core, an Electron app and an Angular interface. A local build does not require another repository.

| Path | Responsibility |
| --- | --- |
| `package.json`, `package-lock.json`, `.nvmrc` | Application version, Node toolchain, workspace dependencies, and local commands |
| `.gitattributes` | Portable source line endings and exact-byte preservation of the GateRook 2 database schema |
| `backend/cmd/` | The core that the app starts, and the tools that inspect, export, import and rehearse a migration |
| `backend/internal/` | Agents and their protocols, Git checkouts, the programs that they need, GitHub through its command line tool, the GRAI client, trackers, the encrypted store, the private desktop transport, migration, and the workspace that orchestrates them |
| `backend/contracts/` | Acceptance inputs and the migration contracts, checked by tests |
| `desktop/src/workspace/` | Electron main and preload: windows, reviews, the run browser, sign-in and the core's process |
| `desktop/src/main/`, `desktop/src/preload/`, `desktop/src/shared/` | Modules that they use: the app protocol, browser profiles and cookies, and the helper for apps of the Mac |
| `desktop/native/`, `desktop/browser-extension/` | macOS helpers and the extension that shares a browser tab |
| `desktop/scripts/`, `desktop/build/`, `desktop/electron-builder.yml` | Development runner and local macOS packaging |
| `ui/src/app/workspace/` | The Angular interface |
| `ui/src/app/kit/`, `ui/src/app/code/`, `ui/src/app/pages/task/` | Shared components: the design kit's behavior, code and text display, and the model picker |
| `assets/` | Compiled interface styles, fonts, icons, installer artwork, theme bootstrap, and third-party notices used by local builds |
| `scripts/` | Build and start commands, version and asset synchronization, and the visual comparison |
| `docs/` | Workspace guides, roadmap and curated research |
| `ai/` (ignored) | Internal scratch files, temporary research, experiments, and logs; never commit |

Installed dependencies, runtime homes, build outputs, generated test keys, and editor state are ignored. Generated design assets needed by consumers remain versioned and are regenerated from canonical sources. The `/ai/` ignore rule is anchored at the root.

The source of GateRook 2, a Java core with its connectors, plugins and interface, is on the `develop` branch and at the release tag [`v2.1.1`](https://github.com/gaterook/gaterook/tree/v2.1.1).
