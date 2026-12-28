# Working on GateRook

## Security in every implementation

Prioritize security in every feature, fix, migration and operational change. Identify which actor is authorized to perform each sensitive action and enforce that decision where the action runs. Preserve least privilege, credential confidentiality and the integrity of persisted or transferred data. Treat network messages, stored identifiers and renderer input as untrusted.

For credential transfers, authenticate both devices, verify the original issuer's signature over the exact contents, and check the current recipient, scope, version, expiry and revocation before releasing or using a package. Keep secrets out of logs, notifications, the renderer and coordination services. When authority or freshness cannot be verified, stop the sensitive operation and report an actionable error. Include tests for unauthorized access, tampering, stale data and revocation when changing those boundaries.

## Performance and responsiveness

Keep GateRook fast and responsive. Minimize startup time and the delay between a user action and visible feedback. Keep slow work off the UI thread, reuse valid results, coalesce duplicate requests and refresh data in the background when possible. Preserve account isolation and recheck authority before sensitive actions. Verify latency-sensitive changes with realistic data and slow or unavailable dependencies.

## Language

All documentation and AI-authored repository content must be English only, including comments, docstrings, configuration explanations, commit messages, and pull request text. Translate imported prose without changing identifiers, technical meaning, or behavior. Preserve intentional Unicode test data. Do not edit the GateRook 2 migrations in `backend/internal/migration/testdata/schema/`, not even to translate comments: their exact bytes are part of the schema-history checksum contract. Chat replies may follow the user's language.

## Before making changes

Read `README.md`, `docs/repository-layout.md`, and the instructions for affected directories. Check the working tree, branch, and origin (`https://github.com/gaterook/gaterook`). Preserve existing changes and do not rewrite history or clean unrelated files.

Treat a merge request as authorization to merge into the named local branch. Push to a remote only when the user explicitly requests a push or a pull request that requires one.

## Release branches after AI work

Before finishing work in an AI-managed linked worktree, release its checked-out branch so other worktrees can use it. This also applies after checking out `develop`, `main`, or another target branch for an authorized merge.

- Keep completed commits reachable from the task branch or the authorized merge target, then run `git switch --detach` at the current commit.
- Verify with `git status` and `git worktree list --porcelain` that this worktree is detached and no longer holds the branch.
- Preserve all commits and uncommitted changes. Do not reset, force checkout, delete branches, or modify another worktree to release a branch. If detaching is blocked, report the blocker without discarding work.
- Leave a branch checked out only when the user explicitly asks for it. Do not change the user's primary checkout solely for this cleanup.

## Product addresses

Use `https://gaterook.com` for the application website, documentation links, OAuth metadata and update services. Public support is `support@gaterook.com`. Preserve technical application IDs; a website-domain change is not an application-identity rename.

## Repository scope

This repository contains the complete application source, tests and fixtures, runtime assets, curated research, and the manifests, lockfiles, toolchain pins, and scripts required to build, test, and run locally. Keep these inputs together so a clone builds without another checkout. Deployment credentials and production operations do not belong here.

Do not add production release orchestration or production installer workflows to this repository. Keep local development builds and reusable build inputs independent of release operations.

The source of GateRook 2, a Java core with its connectors, plugins and interface, is on the `develop` branch and at the release tag `v2.1.1`. It is not part of this tree. When you merge from there, keep the removed files out. The connector modules of the public modules repository, [gaterook/gaterook-plugins](https://github.com/gaterook/gaterook-plugins), are built against that source.

Preserve runtime behavior, dependency relationships, resources, and third-party notices. Use **GateRook** as the product name and `gaterook` as its slug. Existing protocol names, persisted paths, application IDs, and client settings are compatibility contracts: do not rename them indiscriminately. Do not choose or replace the application license without an explicit instruction.

## Internal AI work

- Put temporary files, scratch scripts, investigation notes, research drafts, task plans, and progress logs under the repository-root `ai/` directory.
- **Never commit anything in `ai/`. Never force-add it, remove its ignore rule, or move internal AI material elsewhere to commit it.** Verify the staged file list before every commit.
- Keep the ignore rule anchored at the root: `/ai/`, not `ai/`.
- `docs/research/` contains the curated product research explicitly requested for publication. New working research belongs in `ai/`; create or update public documentation only when it is an intentional deliverable, after removing internal notes and sensitive information.
- Keep builds and caches in the ignored folders of the repository: `/.cache/` for caches, `/build/`, `/dist/` and the established output folders of the build tools for builds, `ai/` for one-off builds, downloads and test homes. Do not create them in the home directory, in `~/.cache` or in the system's temporary folder. A test that needs a short path, such as one with a Unix socket, may use a temporary folder and removes it when it ends.
- Create linked worktrees inside the repository, in `.claude/worktrees/` or `ai/`. When the commits of a worktree you created are merged and nothing runs in it, move its notes to the `ai/` folder of the main checkout and remove it with `git worktree remove`. Its branch stays.
- Do not commit generated runtime homes, logs, private keys, installed dependencies, or build outputs.

## Design and documentation

Read `ui/README.md` before changing the interface. Reuse existing Angular components, semantic CSS variables, and bundled runtime assets. Preserve keyboard behavior, accessible names, focus handling, and all four themes. Treat the compiled styles and bundled assets in `assets/` as a read-only distribution; do not introduce a second editable styling system.

Website page templates, marketing compositions, website guide content, and static-site generators are outside this application repository.

Keep README commands and links aligned with actual scripts. Record architectural contracts and research findings, not implementation progress logs. Do not publish internal repository names, private infrastructure, real user configurations, credentials, or personal filesystem paths. Examples must use fictional values or explicit placeholders.

## Verification

Only the tests of the most important functions are on by default. `npm test` runs the ones that `scripts/essential-tests.json` names, and a build or a merge needs no others. Every other test is off until the code that it covers changes. Then you run it yourself. `docs/workspace.md` lists the commands.

- After a change, run all tests of the packages, files and specs you changed, and the tests of code that relies on a behavior you changed. `npm test` does not do this for you.
- Run `npm test` once before a merge or a build, on the merged tree. Do not repeat it when nothing has changed since.
- A new test stays out of the list. Add one only if its failure means that data is lost or leaked, that something happens without the person's permission, or that a main function does not work: the start, AI apps, chats and runs, reviews and merges, tickets, GRAI, the browser or updates. Look first for a listed test that it can replace. The run has to stay under half a minute on an idle computer.
- When you rename or remove a listed test, change the list too. `npm test` fails when a listed test did not run.
- Run `npm run test:all` only after an upgrade of Go, Node.js, Angular or Electron, or when the person asks for it.
- Run the slow checks of one area only after a change there: `npm run test:git` for repositories, `npm run test:native` for the Swift helper, `go test -race` for the changed package when goroutines, locks or channels change. Do the same with connectors and Java where a branch still has them.
- Do not add `-count=1` by habit. It turns off Go's cache of results.
- At most ten listed tests start Git. A new test that starts Git calls `gittest.Full(t)`, so that only `npm run test:git` and the list run it.
- Run one full test run at a time on a computer.

On macOS, `npm test` reports **Limited macOS coverage** when the enclosing sandbox prevents a second sandbox from starting. Report that limitation. The three isolation tests then verify the rules and that commands cannot run after a refusal. A regular terminal runs the full checks of the tool host, commands, files and sockets. Keep the native assertions and the check for missing tests intact.

Test GateRook itself on macOS in a standalone copy of the current checkout. Run `npm run build -- --computer` after the checks above. In `workspace_computer`, use `request` with the exact absolute `.app` path printed by the build, then `open` with that path. Check the copy ID and revision in the window title with `windows`. Use the same app path and window number for screenshots and interactions. Rebuild and request the new path after changes. Each build has a separate profile. The host window is private. Do not use the chat browser, the host's second copy or a different build in place of the test window. If the window is unavailable, report the missing check.

For UI changes, also run `npm run build -w ui`. For documentation, check local links, English-only prose, file selection, ignore behavior, and `git diff --check`. Report checks actually completed and any limitations; a local build is not proof of a signed installer or published release.

For macOS packaging or updater changes, preserve the canonical `afterPack` hook: it creates update metadata and makes packaged resources owner-writable before signing. Keep license notices, file contents, executable bits, and symbolic links intact. Run `npm test -w desktop` and `node desktop/scripts/verify-mac-update-permissions.mjs /path/to/GateRook.app` against the packaged app and a fresh extraction of its final updater ZIP. Every real file and directory needs the owner-write mode bit; a privileged process's ability to write is not sufficient. A permission-check failure blocks acceptance of that artifact. Successful signing or notarization does not prove that Squirrel can install it. Diagnose failures after restart using Squirrel's log, `~/Library/Caches/<application ID>.ShipIt/ShipIt_stderr.log`.
