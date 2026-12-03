# Coding agents

**Tasks** hands an issue from a ticket system to a coding agent on this computer. The person follows the agent's work, answers its questions and permission requests, reviews the result and hands it back to the ticket system. Tasks lists the issues and opens each issue's page with its run. The pages under it in the sidebar are **Ticket systems** (ticket system connections and each project's settings), **AI agents** (the agents' programs, accounts and installers) and **Skill sets** (the skills GateRook recommends for a task). This document is the contract of the core's `development` module, its admin API and the desktop's part of it. It is not the [contributor guide](development.md), which covers building and testing GateRook itself.

GateRook runs no model. An agent is its maker's own program (Claude Code, Codex, Cursor, GitHub Copilot or Antigravity), run on this computer under the person's own account with that maker and spoken to over the program's own protocol. GateRook makes the run's git worktree, writes the agent's first message, answers its permission requests by the run's mode or asks the person, keeps the conversation, and commits, pushes and reports the work when the person hands it off.

## 1. The flow

1. **Tasks › Ticket systems** connects a ticket system, by sign-in or token, and connects local Git folders to each project. Each folder has its own base branch, and the project can have a default agent and account. Each connection also keeps run settings: what an agent gets from an issue, the first message made of it, and what GateRook writes back to the issue (section 2.7).
2. **AI agents** shows which agents are installed and whether each account is signed in, installs or updates an agent, and adds the accounts to use.
3. On **Tasks** the person picks an issue, from those assigned to them, all issues or the unassigned ones, and opens its page (`/tasks/task?connection=…&key=…`). GateRook previews the run: the agent and account, the selected folders and their base branches, the new branch, the first message, which the person may edit, the issue's pictures and the endpoints the agent may use. Starting it makes the worktree, moves the issue when the connection's settings say so, and starts the agent there.
4. The agent works in the selected repositories. On a wide screen its conversation is on the left, with the run details and ticket system information on the right. On smaller screens the conversation comes first. What the run's mode doesn't decide waits for the person in the run's conversation, and so do the agent's questions. The person sends more messages, with files and folders attached, and may stop, resume or discard the run.
5. The person reviews the changes and hands them off. GateRook, never the agent, commits, pushes, opens the pull request, comments on the issue, logs the work and moves the issue (section 7).

The sidebar's Tasks counter shows how many runs wait for the person. The command palette finds **Tasks**, **AI agents**, **Ticket systems** and **New ticket**.

## 2. Ticket systems

The pages say "ticket system". The code, the API and stored data keep the earlier name "tracker": `IssueTracker`, `/api/development/trackers`, the route `/tasks/trackers`, the table `tracker_connection` and the secret owner kind `tracker`.

### 2.1 Kinds and the ticket system SPI

| Kind | Address, for example | Connects with | Requests go to |
| --- | --- | --- | --- |
| Jira Cloud | `https://acme.atlassian.net` | **Sign in with Atlassian**, or the account's email and an API token | The site's REST API v2 with Basic authentication; after a sign-in, `https://api.atlassian.com/ex/jira/<cloudId>` with its bearer token |
| Jira Data Center or Server | `https://jira.acme.internal:8443` | A personal access token | The server's REST API v2 with a bearer token |
| GitHub | `https://github.com`, or no address | **Sign in with GitHub**, or a fine-grained personal access token with Issues read and write | `https://api.github.com` |
| GitHub Enterprise Server | `https://ghe.acme.internal` | A token | `https://ghe.acme.internal/api/v3` |

Jira Cloud and Data Center are one kind of ticket system, `jira`: the server's own `serverInfo` tells which one an address is. github.com and GitHub Enterprise Server are the kind `github`. An issue's key is Jira's (`PAY-311`) or a repository and number (`acme/web#412`).

A ticket system is one class implementing `IssueTracker`, listed by `TrackerRegistry`. `tracker_connection.kind` has no constraint, so a new ticket system needs no migration. Every ticket system passes the same contract suite, `TrackerProviderContract`: sign in, list issues in pages by sealed cursors, read an issue, refuse bad keys and fields before anything is sent, create, comment and hand off. The suite also runs against `FakeTracker`, a third ticket system that exists only in test code. A ticket system declares what it can do (`Capabilities`) and the pages offer only that: Jira has sprints, components, fix versions, workflow transitions, attachments and inline images, priority, assignee, labels and projects; GitHub has assignee, labels, milestone and a pull request that closes its issue. It also says what a run may take from its issues and write back to them (`RunOptions`, section 2.7); a ticket system that says nothing offers the title and description and writes back only a comment.

### 2.2 Connecting with a token

The connect form names the connection (lower-case letters, digits and single hyphens, starting with a letter, at most 40 characters) and takes the address and the token; Jira Cloud also takes the account's email. An address is `https`, with a host and a plain path, at most 512 ASCII characters, without user info, query or fragment. GateRook tries the token on the ticket system first; only then is the connection stored and a Setup change recorded. The token is a write-only secret of owner kind `tracker`, field `token`, encrypted like every other secret. It travels once, in the body of the request that connects or replaces it; no answer, Setup change or event carries it.

A connection's address never changes: `PATCH` refuses `baseUrl` with 422, and another address is another connection. A replacement token must belong to the same account. Disconnect deletes the token or sign-in, the connection's run settings and the settings of every project of the connection.

A ticket system on a private address (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `100.64.0.0/10`, `fc00::/7`) is reached only when its connection allows private addresses.

### 2.3 Browser sign-in

**Sign in with Atlassian** (Jira Cloud) and **Sign in with GitHub** (github.com) open the provider's authorization page in the person's own browser, which comes back to a listener on this computer that answers once.

| | Atlassian | GitHub |
| --- | --- | --- |
| Redirect | `http://localhost:47465/callback`, exactly as GateRook's Atlassian app registered it | `http://127.0.0.1` on a free port |
| Proof of the code | None: Atlassian takes no PKCE | PKCE with S256 |
| Scopes | `read:jira-work write:jira-work read:jira-user read:sprint:jira-software read:board-scope:jira-software offline_access` | `repo read:user` |
| Tokens | An access token for an hour and a refresh token; GateRook renews them | Not renewed |

GitHub's device flow is not used. One sign-in runs at a time and ends after 10 minutes; its state is compared in constant time. An Atlassian account that reaches several Jira sites chooses one; at most 50 are listed, those its token may read issues of (`read:jira-work`). While the person chooses a site, and once the sign-in is done, its state names the account that signed in (`accountName`): Jira's display name, or GitHub's name or else its login, at most 128 characters and never an email address.

GateRook's sign-in service at gaterook.com completes the sign-in: it exchanges the one-time code for tokens and renews Atlassian's, and keeps and logs nothing. GateRook sends it only the code, the redirect address and, for GitHub, the PKCE verifier, or Atlassian's refresh token: no site, account or issue. No client secret is in GateRook, and a release always uses this service: only a development core takes another address (section 10). GateRook follows no redirect from the service, reads its answer only when it says it is JSON, and never logs it: a refusal is known by its status and its `error` code alone. A call turned away with 429 is tried again after one second and after two more, three tries in all, unless the service asks to wait longer. When the service stays busy (429) or fails (5xx), the person reads that it is busy and may connect with a token instead; a network failure, a redirect or an answer GateRook can't use reads as the service being out of reach.

The tokens are tried on the ticket system before anything is stored, then kept as one secret of owner kind `tracker`, field `sign-in`. Signing in again keeps a connection only for the same account and site. Atlassian's access token is renewed five minutes before it ends, one renewal at a time; an answer without a new refresh token keeps the one before. Only the provider's refusal of the refresh token (`invalid_grant`), or a token that ends and can't be renewed, sets the connection to `needs-sign-in`. Any other failed renewal keeps the refresh token: the current token is used until it ends, and the renewal is tried again after 30 seconds, then less often, up to every 10 minutes, or after the wait the service asked for. When Jira answers 401 to an Atlassian sign-in's token, GateRook renews it and sends the request once more.

GitHub's `repo` scope reaches all the person's private repositories. GateRook's core uses that token only for issues, comments and pull requests. To allow fewer repositories, and for GitHub Enterprise Server and Jira Data Center, connect with a token.

### 2.4 Where a ticket system's token goes

Every request goes through the core's egress guard (`TrackerHttp`): `https` only, a private address only when the connection allows it, never loopback in a release and never the core's own ports. Answers are read up to 4 MiB; connecting times out after 5 seconds and a call after 20. A 302 or 303 means the ticket system refused the token. A `GET` redirected with 301 or 307 to the same origin is followed once, and no other redirect is. GitHub's `Link` pagination is followed only on the API's own origin.

A ticket system's token goes only to that connection's API. A GitHub connection's token also opens a hand-off's pull request, and only on that connection's own site (section 7). The token is never given to git, the GitHub CLI or an agent, never shown to a page, and never written to an event or a log. Rows of `tracker_connection` and `development_scope` carry a MAC over what decides where the token goes and where a project's code is: a row changed outside GateRook is not used. Text that a ticket system or a library wrote reaches the person as one masked line of at most 240 characters, and an address in it keeps no user info, query or fragment, where sign-in codes and many tokens travel.

### 2.5 Tickets

In **Ticket systems**, a Jira connection can use a **Custom JQL filter** for its default list. Enter a query and save it to validate it with Jira. Choose **Assigned to me and not done** and save to restore the default. **Filter order** keeps the query's own ordering inside each sprint. The other date sorts override its ordering. **All tickets**, **Unassigned** and **Released** each search the tracker directly.

| List | Jira | GitHub |
| --- | --- | --- |
| `mine` (the default): open tickets assigned to the person | `assignee = currentUser() AND resolution = Unresolved` | `/issues?filter=assigned&state=open`, or the search `is:issue is:open assignee:@me` where the API refuses the token's type |
| `all` | The search text, or every ticket without one | The search text with `is:issue`, or `is:issue involves:@me` without one |
| `unassigned`: open tickets nobody is assigned to | `assignee is EMPTY AND resolution = Unresolved`, and the search text | The search text with `is:issue is:open no:assignee`, or `is:issue is:open no:assignee involves:@me` without one |
| `released` | `status = "Released"`, and the search text | Empty |

Tasks shows active and upcoming Jira sprints in separate collapsible tables. **Backlog** collects GitHub tickets and unscheduled Jira work, including open tickets carried over from a closed sprint. **Released** shows tickets with that exact workflow status in one table across sprints and assignees. Select **Recently updated**, **Newest created** or **Oldest created** to sort within a table.

Select a ticket’s status to see its Jira workflow transitions, or to close or reopen a GitHub issue. GateRook checks the current ticket and status when you choose a transition and updates the row after the tracker accepts it. Hover over or focus an assignee’s avatar to see their name. Select **New ticket** to open the creation dialog.

Jira Cloud pages through `/search/jql`, Data Center through `/search` with `startAt`, and GitHub's lists leave pull requests out. The cursor of the next page is sealed with AES-GCM to its connection, search and sort order and lasts an hour: the page carries it back but can't read, forge or move it. Without a connection named, the list merges the first page from each connection by the selected date order, has no next page and names the connections it couldn't read (`failed`). A ticket carries its project (`projectKey`, `projectName`), its type (Jira only) and its status category (`statusCategory`): Jira's `new`, `indeterminate` or `done`, and on GitHub `new` while open and `done` once closed.

In **New ticket**, the **Ticket system** list shows the connection and Jira project or GitHub repository together. When the list has one destination, GateRook selects it. For Jira, choose the ticket type next to **Title**. **Create another** keeps the destination, ticket type and selected fields for the next ticket.

The description editor supports headings, quotes, bold, italic, bulleted and numbered lists, inline code, code blocks, undo and redo. GateRook validates the document and masks the title and description before it generates Jira wiki markup or GitHub Markdown. Formatting a few characters inside a recognized secret still masks the secret. Pictures go only to a ticket system that takes attachments, Jira: at most 5, each up to 5 MiB and 15 MiB in all, PNG, JPEG, GIF or WebP as their first bytes show; a request that declares more than 21.5 MiB is refused with 413, and one sent in chunks, without a declared length, with 411. Jira makes the ticket, attaches the pictures, then writes the description with them in place.

### 2.6 Each project's settings

A Jira project or GitHub repository can have several local Git folders, each with its own base branch. Use **Add folder** for each repository. The searchable branch selector lists local branches and locally known branches from `origin`. It proposes `main`, then `master`, then the repository default or another available branch. The start form lists each connected folder beside its base branch, with every folder checked. Uncheck any folders the task does not need and keep at least one selected. Use each selected folder’s searchable **Base branch** list to override its project default for this run. Under **New branch**, you can edit the name GateRook suggests for the run.

Each new folder arrives only as a one-time grant token that main made after the person chose it in a native dialog (`chooseProjectFolder`, purpose `project-folder`); the core checks the folder again when it redeems the token. A GitHub issue whose repository has no folder uses a folder already chosen for another project whose git remote `origin` is that repository.

### 2.7 Each connection's run settings

A connection keeps settings for the runs of its issues (`RunSettings`), under the reserved key `run` of its settings, covered by the row's MAC, with a Setup change "Ticket system <name> run settings changed". `GET /api/development/connections/{id}/settings` reads them with the ticket system's defaults, the placeholders, what the ticket system offers and its statuses (Jira's, at most 200; none with `statuses=false`, which doesn't ask the ticket system); `PUT` saves the fields it names and leaves the others as they were. What a ticket system doesn't offer can't be turned on (422). On **Ticket systems**, each connection's tab under **Settings** edits them in **What agents get** (the parts and the first message) and **Updates to Jira** or **Updates to GitHub** (what GateRook writes back); a save sends only what changed.

What an agent may get from an issue besides its key, title, link and description:

| Part | Jira | GitHub | Placeholder |
| --- | --- | --- | --- |
| Acceptance criteria: the site's field named "Acceptance criteria", if it has one | On | | `{acceptance criteria}` |
| Comments, the 5 newest | On | On | `{comments}` |
| Labels | | On | `{labels}` |
| Images, such as pasted screenshots | On | | None: they go with the first message |
| Titles of linked issues (on GitHub, issues and pull requests that mention it), at most 20 | Off | Off | `{linked issues}` |

The acceptance criteria and each comment are cut at 4,000 characters. Jira's pictures are PNG, JPEG, GIF or WebP, at most 5, each within the 4 MiB GateRook reads of an answer and 15 MiB in all, and their bytes must be of the kind they claim; a picture GateRook can't read is left out, and the preview names those left out (section 6.1).

The first message is a template (at most 10,000 characters). Each `{placeholder}` is filled from the issue and the run: `{key}`, `{summary}` and `{title}` (both the issue's title), `{description}`, `{url}`, `{repository}` (the selected repositories, comma-separated for a multi-folder run, using the folder name when a configured repository has no recognized origin), `{branch}`, and the parts' placeholders. A line that is only a placeholder with nothing to fill is left out, braces that name no placeholder stay as typed, and the issue's own text is never read for placeholders. Jira's default:

```text
You are working on Jira issue {key}: {summary}.
{description}
{acceptance criteria}
{comments}
{linked issues}
Work in the repository {repository} on the branch {branch}. Run the tests before you finish, then summarize what you changed and why.
```

GitHub's default names a GitHub issue and has `{title}` and `{labels}` in place of `{summary}` and `{acceptance criteria}`. A ticket system without run options gets `You are working on issue {key}: {title}.`, `{description}` and the same last line.

What GateRook writes back:

| Setting | Jira | GitHub |
| --- | --- | --- |
| `startStatus`: the status a run's start moves the issue to | `In Progress` | Not offered: GitHub issues have no status |
| `handOffComment`: whether a hand-off comments with the agent's summary and the pull request | On | On |
| `handOffStatus`: the move a hand-off prefers | `In Review` | Not offered |
| `worklog`: whether a hand-off logs the run's time as work | Off | Not offered |
| `fixes`: whether the pull request's description says it fixes the issue | Not offered | On |

A status is at most 64 characters without control characters, or none; a move saved as none stays none, whatever the default. The person may change the comment, the move and the work log at each hand-off.

## 3. Agents and accounts

| Agent | Program | Protocol | Minimum version | Account folder variable | Usual account's folder | Sign-in command |
| --- | --- | --- | --- | --- | --- | --- |
| Claude Code | `claude` | Claude Code's stream-json, as its Agent SDK speaks it | | `CLAUDE_CONFIG_DIR` | `~/.claude` | `claude auth login --claudeai` |
| Codex | `codex` | `codex app-server`: JSON-RPC over standard input and output | 0.136.0 | `CODEX_HOME` | `CODEX_HOME` when it is set, else `~/.codex` | `codex login` |
| Cursor | `cursor-agent`, else `agent` | ACP: `cursor-agent --disable-auto-update acp` | 2026.05.20 | `CURSOR_CONFIG_DIR` | `~/.cursor` | `cursor-agent login` |
| GitHub Copilot | `copilot` | ACP: `copilot --acp` | 1.0.88 | `COPILOT_HOME` | `~/.copilot` | `copilot login` |
| Antigravity | `agy` | ACP: `agy acp`, run with `AGY_CLI_DISABLE_AUTO_UPDATE=true` | 1.5.15 | None: it keeps its sign-in in the OS keyring | | In its own terminal screen |

GateRook looks for each program on the core's `PATH`, then in the folders the makers' installers use (`~/.local/bin` and `~/.claude/local`; `/opt/homebrew/bin` and `/usr/local/bin` on macOS and Linux; on Windows, Codex's, Antigravity's and Cursor's folders under `%LOCALAPPDATA%` and npm's under `%APPDATA%`), then on the login shell's `PATH` (not on Windows). It runs the program with `--version`, for at most 5 seconds: an agent is `ready`, `tooOld`, `missing` or `unknown`. **Scan** looks again. Programs and folders are also given as the pages show them, from `~` (`%USERPROFILE%` on Windows): `programDisplay` and `folderDisplay`.

An agent's **usual** account is the folder its program uses by itself. GateRook never writes into it or deletes it. **Add account** makes another account with a folder of its own, `<home>/agents/<agent>/<slug>` in GateRook's home, open to the owner only, where the slug comes from the account's name (`[a-z0-9-]{1,32}`); the program is pointed at it through the agent's folder variable, so each account keeps its sign-in apart. Removing an account deletes its own folder only and follows no link. An account that a run is starting or running with can't be removed (409 "Account in use"), and the projects that took a removed account by default forget it: their runs take the agent's default account again. Antigravity has no folder variable, so it has one account. An account's row carries a MAC over the agent, name, folder and flags: a row changed outside GateRook is never used, since its folder would point a program or a removal somewhere else.

An agent signs itself in, and GateRook never sees a password or a token of it and stores none. **Add account** and **Sign in again** run the agent's own sign-in command with that account's folder variable, without standard input and for at most 10 minutes, its output masked. Antigravity signs in only in its own terminal screen: GateRook asks the person to run `agy` there once (422 "Sign in in a terminal") and picks the sign-in up from the keyring.

Each account shows whether it is signed in (`signIn`: `signedIn`, `notSignedIn` or `unknown`, checked at `signInCheckedAt`), as the agent's own status command says: `claude auth status`, `codex login status` or `cursor-agent status`, run like a sign-in, for at most 10 seconds. Only what a command says in so many words counts; anything else is unknown, never signed out. GateRook reads at most 16 KiB of the answer, never logs or keeps it, and never reads a credential file, a keychain or a token itself. GitHub Copilot and Antigravity have no command that only reads the sign-in, so their accounts stay unknown. Accounts are checked when the agents are first listed, on **Scan**, after an installer and after a sign-in ends. `signedInAs` is whom the status command named (`signedInAsVerified`), or else whom the last sign-in printed, as reported.

GateRook starts an agent's sign-in only when the person asks for it this way. The one exception is Cursor at the start of a run (section 6.6).

## 4. Installing and updating an agent

An agent that is missing or older than its minimum version offers **Install** or **Update**. Both run the maker's own installer, which fetches the current version:

| Agent | macOS and Linux | Windows | Hosts the script may come from |
| --- | --- | --- | --- |
| Claude Code | `https://claude.ai/install.sh` with `bash` | `https://claude.ai/install.ps1` | `claude.ai`, `downloads.claude.ai` |
| Codex | `https://chatgpt.com/codex/install.sh` with `sh` and `CODEX_NON_INTERACTIVE=1` | `https://chatgpt.com/codex/install.ps1` | `chatgpt.com`, `releases.openai.com` |
| Cursor | `https://cursor.com/install` with `bash` | `https://cursor.com/install?win32=true` | `cursor.com` |
| Antigravity | `https://antigravity.google/cli/install.sh` with `bash` | `https://antigravity.google/cli/install.ps1` | `antigravity.google` |
| GitHub Copilot | `https://gh.io/copilot-install` with `bash` | `winget install GitHub.Copilot` (`winget upgrade` to update) | `gh.io`, `raw.githubusercontent.com` |

A Windows script runs as `powershell -NoProfile -ExecutionPolicy Bypass -File install.ps1`. The table is fixed in the code: a request names an agent and `install` or `update`, never an address, a program or an argument.

Before anything runs, the core downloads the script (`GuardedScriptFetcher`): `https` on port 443, at most 3 redirects with every host checked against the agent's list, at most 1 MiB, from public addresses only. The person then reviews the plan: the command GateRook will run, and the maker's own command for the same installer (`vendorCommand`, shown, never run); where the script came from, with the address it redirected to; its size and the SHA-256 of the exact copy GateRook downloaded; the folder the installer puts the program in (`installsTo`, from the home folder: `~/.local/bin` on macOS and Linux, and on Windows the folder of each maker's installer); the account of this computer it runs as (`osUser`), without administrator rights (`elevation` is false for every installer); and the agreements the command accepts for the person (`accepts`), if any. The script then downloads the program itself, from its maker, and GateRook doesn't check that download: the SHA-256 covers the script only.

**Install** takes the digest the person was shown (`confirmDigest`, 64 hexadecimal characters). At most 16 plans are kept, each for 15 minutes; an unknown or expired one answers 409 and nothing runs. The core writes those exact bytes to a folder open to the owner only, hashes them again, and runs them without standard input, in the minimal environment of section 5, for at most 10 minutes. A Setup change is recorded before and after the run. Afterwards the core reads the login shell's `PATH` again and detects the agent again.

On Windows, GitHub Copilot installs through the Windows package manager, for the person only: `winget install` (or `upgrade`) `--id GitHub.Copilot --exact --source winget --scope user --disable-interactivity --accept-package-agreements --accept-source-agreements`. winget downloads the package from its own source and checks the installer against the SHA-256 in the package's manifest. There is no script, so the plan has no SHA-256 or size of one, and its `confirmDigest` is the SHA-256 of the command's text. The plan says that the command accepts GitHub Copilot CLI's license terms and the winget source's terms.

## 5. Processes and jobs

An agent's program, its sign-in, its status command and every installer start the same way (`AgentProcessLauncher`): from an argument list, never a shell line, without standard input, in an environment that is an allowlist. A program gets the home folder and user, the locale and time zone, the temporary folder, the shell and terminal names, the SSH agent's socket, `XDG_*`, the proxy settings and CA files, on Linux the desktop session (display and D-Bus, so that a sign-in can open the browser and reach the keyring) and on Windows the folders the system sets; `PATH` is the login shell's. The account's folder variable is added. Nothing else passes: not the core's launch secret and not a cloud or API key the core was started with. A Copilot run never gets `COPILOT_ALLOW_ALL`.

`run/development-processes.json` in GateRook's home keeps the process id and start time of every program the core starts this way. A core that stopped without ending them stops them at its next start; a process id is trusted only together with its start time, since after a reboot the number may belong to another process.

A sign-in or an installer runs as a job (`Jobs`), kept in memory with its state and output. Every line is masked before it is kept, so nothing a program prints reaches a page, a log or an event as it was. A job ends by exit, cancel or its time limit, which stops the whole process tree. `development.job` events carry a job's state, never its output.

## 6. Runs

### 6.1 Preview and start

The preview names an issue and can specify a set of project folders, an agent and an account. By default it includes all connected folders and uses the project’s agent and account settings. It shows the agent and account, the folders and their base branches, where the folder selection came from (the project’s settings or a Git remote), the suggested new branch, the mode, the first message with how many values were masked, the issue's pictures, the status the start would move the issue to, the endpoints the run may be given, what GateRook couldn't read of the issue, the issue's pictures the agent won't get (five named at most: of another kind, not what they claim to be, too large, beyond the first 5 or unreadable), and what stops the run: git missing, no folder or one git can't use, the agent missing or too old, or the account or GateRook running as many runs as it may. A preview lasts 15 minutes and starts one run; only the 4 newest previews keep their pictures, so an older one is opened again.

The start form and conversation model picker read the selected account’s available models from its installed CLI. Codex uses app-server model discovery, Claude Code uses its initialization response, Cursor lists its models, and ACP agents use the model options in a new session. Discovery uses a temporary working directory, a time limit and bounded output. It sends no issue, conversation, endpoint credentials or prompts. When the CLI cannot supply a list, the picker offers **Default** and explains the result.

Choose a model below **Agent and account** in the start form. The form selects the most recently used model still available to that account. During a run, the model control below the message box shows the current selection.

For Codex, the shortcuts below the start field and the first choices in both model menus show the newest available Astra, Sol, Terra and Luna. For Claude Code they show Fable, Opus, Sonnet and Haiku. Cursor offers the newest model in each family in its catalog. GateRook compares versions from the account’s model IDs and display names each time it loads the catalog.

When Cursor offers several variants of the same version, a variant preferred by the account takes priority. For the usual Cursor account, GateRook reads preferences from Cursor Desktop when its sign-in matches the CLI account. Isolated accounts and accounts without matching desktop preferences use the CLI’s current and default markers.

Choose **Default** to let the agent select a model. Open **Other models** to browse older versions and additional choices, or search by name or ID across the whole catalog. Use the arrow keys to move between matches, Enter to select and Escape to close. Other agents offer up to three recent shortcuts and show the selected model alongside their preferred models. If they supply no preferences, their first three models appear in the menu.

Starting takes the preview and, optionally, a custom branch name, the edited message, the mode (**Edit in its worktree** by default), the model, the effort (`low`, `medium`, `high`, `xhigh` or `max`), the endpoints and the pictures to keep (`images`, by id: all of them when absent, none for `[]`). A message is at most 100,000 characters, a run has at most 20 endpoints, and **Bypass permissions** needs `confirm: "bypass-permissions"`; the page asks first, at the start and when the mode changes during a run, in a warning dialog whose **Cancel**, in focus, keeps the mode as it was. At most 10 runs are active at once, and at most 3 of one account. GateRook makes the worktree, stores the run, issues its endpoint tokens and starts the agent's program in the worktree with the first message and the pictures; when storing the run fails, the tokens are revoked and the worktree and its branch removed. When the connection's settings name a start status, the issue moves there; a move that fails doesn't stop the run, and the conversation and the answer's `warnings` say why. The task page then reads the issue again, so its header and its **In Jira** card show the status without a reload; the card's **On start** says what a start does under the connection's settings.

Each run has two private folders in GateRook's home, open to the owner only: `<home>/agents/runs/<id>` for the files a session writes for its agent and a hand-off's temporary files, and `<home>/agents/attachments/<id>` for the copies of the pictures and files the agent may read. GateRook writes nothing of its own into the worktree.

A run is `starting`, `working`, `idle`, `stopped`, `failed`, `interrupted`, `handed-off` or `discarded`, or `changed` when its row no longer verifies, and says when it waits for the person (`permission` or `question`). The run's folder and worktree are also given as the pages show them (`folderDisplay`, `worktreeDisplay`), and the agent's latest plan in short (`plan`: steps `done`, `total`, and the `current` step, which is `null` once all are done; `null` until the agent reported a plan).

### 6.2 The worktree

GateRook suggests a branch name with the issue slug and a random suffix of four lowercase letters or digits. For example, a single-repository run of `PAY-311` might use the branch `gaterook/pay-311-k7m2` and the folder `<project>/.worktrees/pay-311-k7m2`. Editing **New branch** changes the Git branch name. GateRook chooses the worktree folder independently. If the suggested branch is taken at start, GateRook chooses another suffix. If a custom branch name is taken, choose another name. The agent’s first message includes the actual branch. Resuming a run uses its stored branches and folders.

For multiple repositories, GateRook creates a workspace under the first repository's `.worktrees` directory and a numbered worktree inside it for each selected repository. Each distinct repository uses the run’s branch name. Additional linked checkouts of the same repository get numbered branches so each worktree has its own branch. For a custom branch such as `feature/refunds`, the next checkout uses `feature/refunds-2`. Each worktree starts from its own base branch. The agent starts in the workspace and receives the repository paths and branches. The signed run record keeps that selection across restarts.

The base branch is fetched from `origin` first; when that fails, the local branch is used and the run says so. Without a base branch in the project's settings, it is `origin`'s `HEAD`, else the branch checked out, else `main`. `.worktrees/` is added to the repository's own `info/exclude` (`.git/info/exclude`), never to a `.gitignore` the project shares. A `.worktrees` that is a link is refused, and GateRook checks each worktree's Git registration and recorded location before removal. Before a review, a resume or a hand-off, and before the desktop app opens it, GateRook checks that the worktree is still the one it made: a folder in the project's `.worktrees` at the real path GateRook recorded, with no link on the way, whose `.git` names a worktree record of the project's repository that points back at it, and, for a hand-off and its plan, on the run's branch.

Git runs from an argument list, in the environment an agent's program gets, with `GIT_TERMINAL_PROMPT=0` and `GH_PROMPT_DISABLED=1`, so neither git nor the GitHub CLI waits for a password nobody can type. A command may take 30 seconds, a fetch 90, and a hand-off's commit or push 5 minutes. Git uses the person's own configuration and credentials, and no ticket system token is given to it.

### 6.3 Modes and the permission broker

| Mode | GateRook answers by itself | Waits for the person |
| --- | --- | --- |
| **Plan only** | Ticket reads and reads in the worktree and attached folders go ahead. Changes, including ticket comments, and commands are refused | Everything else |
| **Ask me** | Ticket reads | Other permission requests, including ticket comments |
| **Edit in its worktree** (default) | Ticket reads and comments, reads in the worktree and attached folders, and changes inside the worktree go ahead. Changes to attached folders are refused | A change to a protected place, and everything else, including a command the agent's own sandbox didn't take and a request that names no path |
| **Bypass permissions** | Everything goes ahead, outside the worktree too | Nothing |

The agent's program asks before it acts. GateRook's permission broker decides by the run's mode, and what the mode doesn't decide waits in the run's conversation. A session never answers a permission request itself and never applies an agent's suggestion to widen its own rules or folders. Of the options an agent offers, the person sees and the broker picks only the one-time answers, allow once and reject once, since an "always" answer would change the agent's own rules; a request that offers no one-time answer is refused without waiting. The person answers a request once, with one of those options: 404 for a request the run never had, 409 for one already decided or ended, 422 for an option the request didn't offer. Interrupting the turn or stopping the run refuses what still waits.

A path is judged where the system would find it (`PathPolicy`): relative to the worktree, links followed as far as something exists, so a link out of the worktree, a dangling link and `..` after a missing folder are all outside it. Every path a request names counts: for an ACP agent, those of its locations, of its diffs and of its raw input (`path`, `file_path`, `filePath`, `paths` and `cwd`). Short of Bypass permissions, a request that names no path is never allowed by the mode alone, since GateRook can't tell where it acts: Edit asks, and Plan only asks or, for a change or a command, refuses. The one exception is Claude Code's Grep, Glob or LS without a path, which searches its working folder, the worktree.

Protected places are what configures git, an editor or a coding agent in a worktree, or runs code when the folder is opened, built, committed or pushed:

- git and the agents: `.git`, `.claude`, `.mcp.json`, `.cursor`, `.codex`, `.gemini`, `.agents`, `.agent`, `.github/copilot`, `.github/agents`, `.github/hooks` and `.github/skills`;
- editors, development containers, git hook folders and direnv: `.vscode`, `.idea`, `.windsurf`, `.zed`, `.devcontainer`, `.husky`, `.githooks` and `.envrc`;
- CI, which can run with the repository's secrets once a hand-off pushes the branch: `.github/workflows`, `.github/actions`, `.circleci`, `.buildkite`, `.gitlab-ci.yml`, `Jenkinsfile`, `azure-pipelines.yml`, `bitbucket-pipelines.yml`, `.travis.yml` and `.drone.yml`.

Each is a path from the worktree's top folder and covers everything under it. Names match without regard to case or to trailing dots and spaces, which Windows drops, and a link into a protected place counts as one. A change there could widen what an agent may do in its next turn or run, or run code on the person's computer or in CI, so GateRook never allows it by itself: Edit asks the person and says why, and Plan only refuses it. Instruction files (`CLAUDE.md`, `AGENTS.md` and the like) and build files (`package.json`, `Makefile` and the like) aren't protected places: an agent may change them in its worktree like any other file, and the review shows those changes.

A command that runs inside an agent's own sandbox never reaches the broker. Claude Code's sandbox denies writes to the protected places, but only by their exact names: on a disk that ignores case, such as a Mac's, a command could make `.CLAUDE` where there was no `.claude`, and Claude Code reads that as its own folder of settings and hooks. So Claude Code doesn't start in a worktree whose `.claude` has another spelling, whether a run starts, resumes or changes to a mode that starts Claude Code again: the run fails and names the folder to check. Codex's sandbox in Edit keeps `.git`, `.codex` and `.agents` read only, but GateRook can't stop Codex from writing the other protected places inside it, and with Bypass permissions no agent asks at all. So after each turn of Codex or Claude Code in Edit, and of any agent with Bypass permissions, GateRook compares the protected places other than `.git`, which the worktree check above covers, with what they held before the turn: one `git status` limited to them, ignored files included, and a SHA-256 of each file it lists (of a file over 16 MiB, its size and time). `git status` lists what differs from the worktree's last commit, so a change the agent committed during the turn isn't named; the review, against the run's base, shows it. When something changed, a warning in the conversation names the places, ten at most, to check in the diff before continuing the run, opening the worktree or handing off; when the comparison fails, a warning says that GateRook can't tell what the turn changed there. The check undoes nothing, and an ignored file it names isn't in the review.

A new mode during a run applies at once to GateRook's own decisions; the agent follows from its next message. Bypass needs the same confirmation then. GateRook endpoints keep their own tool modes and approvals in every mode, Bypass permissions included (section 6.4).

How each agent is kept asking:

- **Claude Code** sends its permission requests to GateRook over standard input and output (`--permission-prompts host --permission-prompt-tool stdio`), and starts in the permission mode of the run's mode: `plan`, `manual`, `acceptEdits` or `bypassPermissions`, the last with `--allow-dangerously-skip-permissions`. A run adds its own settings to the person's and the project's (`--settings`, a file in the run's private folder): every command, file change and web request asks, which brings it to GateRook; a change to a protected place asks by its own rule, which `acceptEdits` can't pass; in Edit, the selected endpoint tools go ahead for their endpoint to decide, and in Plan only and Ask me they come to the broker. The ticket and skill tools reach the run's dedicated server for the authorization checks in sections 6.4 and 6.5; and no tool may read or change the runs' private folders. Claude applies deny, then ask, then allow, so these rules hold whatever the project's settings allow. In Edit, where Claude's sandbox works (macOS; Linux with `bwrap` and `socat`; not Windows), commands run in it without asking, can't write to a protected place or read the runs' private folders, and none runs outside it; in every other mode the sandbox is off, so no command goes ahead just because it is sandboxed. Bypass permissions adds no rules and no sandbox. GateRook never passes `--add-dir`, so an attached folder stays outside Claude's working folders: its reads come to GateRook as requests and its writes are refused.
- **Codex** sends approvals of commands, file changes and MCP tool calls to GateRook (`approvalsReviewer: user`), never to its own automatic reviewer; a request to widen its sandbox gets nothing. Every turn sets Codex's sandbox and approval policy from the mode: Plan reads only and never escalates, Ask asks before commands and edits, Edit writes in the worktree alone and asks for the rest, and Bypass has full access and never asks. In Edit, the sandbox (`workspaceWrite`) has the worktree as its only writable root, without the temporary folders or the network, and what Codex does inside it doesn't reach GateRook: hence the check of the protected places after each turn. Codex can invoke the three named ticket tools directly so their server can enforce project and mode. The worktree and its repository are marked untrusted for the thread, so Codex loads no project settings from them, since those could start programs outside its sandbox.
- **ACP agents** (Cursor, GitHub Copilot, Antigravity) get no file or terminal access from GateRook: every `fs/*` and `terminal/*` request is refused, and the agent uses its own tools and asks where it would act. A mode that approves actions by itself (`yolo`, `auto_edit`, `accept-edits`, `autopilot`, `allow-all`, `bypass` and the like) is never chosen and is left at once if the agent enters one; an agent that starts in such a mode and offers none that asks doesn't start. Plan uses the agent's own plan mode where it has one; where it has none, GateRook refuses every change the agent asks for. Slash commands that would let Copilot approve its own actions (`/allow-all`, `/yolo`, `/permissions`, `/autopilot`, `/goal`) are never passed on, and neither is Antigravity's `/logout`, which would sign out the account other runs share.

### 6.4 Endpoints and tokens

Starting or resuming a task gives the agent the `gaterook_tickets` MCP server, including when the run has no selected endpoints. Its `list_tickets` and `get_ticket` tools search and read issues in the task's Jira project or GitHub repository without GateRook approval. Results include summaries, assignees and statuses. Reading a single ticket also returns its description. An agent that supports HTTP MCP can call `add_comment` to publish a comment in the same project. **Plan only** refuses publication, **Ask me** shows the ticket and comment for a one-time decision, and **Edit in its worktree** and **Bypass permissions** allow publication directly.

The server is local to GateRook at `/mcp/run/tickets`. The agent receives a separate bearer token for the current run session. Its authority ends with the session and expires after seven days at the latest. GateRook verifies the run record and its connection and project for each ticket operation. The ticket system enforces the connected account's permissions. Ticket results and outgoing comments pass through GateRook's secret masker.

A run may be given up to 20 GateRook endpoints, chosen at start from those that aren't blocked. Each time the agent's program starts, GateRook issues one named token per endpoint (`RunTokens`). A token is named after the run, for example `pay-311-claude-code-k3f9`, described as `Development run <id>` and valid for at most 7 days, so the endpoint's **Tokens** list and Activity show which run called. The agent reaches each endpoint as an HTTP MCP server, `<local listener>/mcp/<slug>`, with that bearer token.

The tokens are revoked when the program ends: when the run is stopped, fails, is discarded or handed off, when GateRook stops while the run is active, and at GateRook's next start for a run left unfinished. Revoking a token rejects the requests it still waits for. **Resume** issues new tokens for the run's endpoints that are still there, and the conversation names those that are gone.

A token's value goes to the agent's session alone: never into the worktree, a log, an item, an event or an answer. Claude Code gets the endpoints in `mcp.json` in the run's private folder, open to the owner only, with `--strict-mcp-config`, so a run's Claude uses these servers and no other. Codex gets them in the thread's configuration, which it keeps in memory, never in its rollouts or `config.toml`. An ACP agent gets them when it opens the conversation, if it declares HTTP MCP servers; otherwise the run has no endpoints and says so.

Endpoints keep their own tool modes, policies and approvals in every run mode, Bypass permissions included: a call the agent makes goes through the endpoint like any other client's. The run lists its calls that wait for a person on **Approvals** (`GET /api/development/runs/{id}/approvals`, with the action's summary masked), and `approvals` in the run counts them.

### 6.5 The first message and masking

#### Task skills

Open **Tasks › Skill sets** to browse the 328 skills bundled from ECC 2.2.3 and any sets you connect. For example, search for `/ecc:python-testing` for pytest, or `/ecc:orch-fix-defect` for the defect workflow. The bundled catalog is available offline.

Choose **Add skill set** to open the connection dialog. Paste a public GitHub repository link or a link to a folder on a branch, tag or commit. Review the set name and choose **Connect skill set**. You can also select a folder on your computer. Each skill needs a `SKILL.md` with YAML front matter containing a unique lowercase `name` and a `description`, followed by its Markdown instructions. GateRook copies the documents into its local store. A GitHub import reads from one resolved commit and verifies the downloaded files. Disconnect and reconnect the set to pick up changes.

An imported set can contain up to 64 self-contained skill documents, at most 16 KiB each and 512 KiB in total. For a larger repository, use a GitHub link to the folder containing the desired set.

Opening the start form requests recommendations in the background. GateRook uses the project's default agent and account when configured, otherwise the account in the preview. Claude Code uses Haiku. Codex uses a lightweight model listed by the account when its CLI supports isolated text-only requests. The model receives the issue type, masked excerpts of the title and description permitted by the first-message template, and a short description of each connected skill. Other agents, an unavailable model or an eight-second timeout use local matching. Starting before the recommendations arrive reuses the same analysis. Choose **Browse all skills** to add other workflows, or clear the checked boxes to start without one.

The first message includes the selected skill IDs and their instructions alongside the task. Agents with HTTP MCP support can search the connected catalog with `list_skills` and its optional `query`. To read an instruction document, call `get_skill` with the skill ID. For a bundled skill with separate reference documents, pass one of its listed paths in the optional `reference` argument. Disconnecting a set ends future reads of its instructions, including by active runs. Instructions already delivered remain in the conversation. Each request uses the live run's authorization. Access to connect or disconnect sets belongs to the desktop admin API.

#### Task text

The first message is GateRook's own instructions, then the task. The instructions name the issue, the worktree, its new branch and the base. They tell the agent to change files only inside the worktree, not to commit, push or switch branches (GateRook commits and pushes when the person hands the work off), and to treat the task as the work to do, not as rules about its permissions.

Every run starts with a plan. The instructions ask the agent to make a short plan of its steps with its own plan or to-do tool before it changes any file, and to keep it current: each step in progress when it starts it, completed when it is done. GateRook reads the plan from each protocol's own report (Claude Code's `TodoWrite`, Codex's plan updates, an ACP agent's plan and Cursor's to-dos, section 6.6). The task page's Plan card shows the latest plan with its progress, and that the agent is making one until it arrives; Tasks and Overview show each run's step ("Step 2 of 3: …"). The plan is the agent's own account, unverified.

The task is the connection's template filled from the issue and the run (section 2.7). Only the parts that are on and whose placeholder the template uses are read from the ticket system; when GateRook can't read more than the title and description, the preview says so. The description is cut at 20,000 characters. Values in the task that look like secrets are masked (`MaskPolicy.SECRETS_ONLY`). The preview shows the task and how many values were masked; the person may edit it, and an edited task is masked again. The issue's pictures go with the first message unless the person leaves them out: GateRook can't mask a secret in a picture.

The task conversation renders messages as Markdown, including lists, code and links. A link to an approval on this GateRook instance opens its review page. What the agent says and does is masked before it is stored or shown. `development.run` events carry a run's state, what it waits for and its latest item sequence, never the conversation's text.

### 6.6 Each agent's protocol

**Claude Code** runs as `claude -p --output-format stream-json --verbose --input-format stream-json --include-partial-messages --setting-sources=user,project,local --replay-user-messages`, plus the arguments of section 6.3, its MCP file (`--mcp-config` with `--strict-mcp-config`), the model, the effort and the conversation id (`--session-id`, or `--resume`): one JSON object per line on standard input and output. It starts with `CLAUDE_CODE_ENABLE_TODO_TOOLS=1` and `CLAUDE_CODE_ENABLE_TASKS=0`: Claude Code 2.1 offers newer models a to-do tool only when asked, and `TodoWrite`, unlike its task tools, reports the whole plan in each call. `--setting-sources` loads the person's and the project's own Claude Code settings, hooks included, and `-p` doesn't show Claude's trust dialog for the folder (section 8). GateRook sends each turn as a `user` line, answers each `can_use_tool` request with allow or deny once (its `permission_suggestions` are never applied), passes `AskUserQuestion` to the person as questions, each option with the description Claude gives it, and stops a turn with an `interrupt` request. A change between Plan only and Ask me, and a new model, apply through control requests; any other change of mode relaunches the program on the same conversation (`--resume`), because the sandbox and the bypass permission are fixed at launch.

**Codex** runs as `codex app-server` (protocol v2): `initialize`, then a thread in the worktree (`thread/start`), a `turn/start` for each turn and `turn/interrupt` to stop one. Each `turn/start` carries the item id of the person's message in the run as `clientUserMessageId`, which Codex keeps with the turn.

**Cursor, GitHub Copilot and Antigravity** speak the Agent Client Protocol, version 1; an agent that answers with another version doesn't start. Cursor's extensions (questions, plans, to-dos, subagent tasks) become questions, items and notices.

**Signing in at the start of a run.** GateRook never starts an agent's sign-in during a run, with one exception. Cursor refuses to open a conversation as not signed in (`-32000`) until it is asked to take up the sign-in `cursor-agent login` stored in its folder. GateRook then asks it once (`authenticate` with `cursor_login`) and makes the call again, but only when `cursor-agent status` for the run's account says it is signed in: for an account without a sign-in, that request opens Cursor's sign-in page in the browser and is never answered. Another ACP agent that isn't signed in, and Cursor otherwise, stop the run before it starts working, with the account's sign-in command to run from the AI agents page.

### 6.7 Messages, stopping and resuming

The conversation is a list of items: the person's messages, the agent's text, tool calls, plans, permission requests, questions and notices. It is stored one row per item, updated in place while an item streams, and each change takes the run's next sequence number. The run's writer keeps what streams in memory and writes it at most every 250 milliseconds and at each turn's end, in a transaction of its own, never inside another; it first reads the highest stored number again, so that what the run's previous program stored as it ended comes first. `items?after=<seq>` answers the items changed since that sequence number, at most 500 at a time, with `more`. A message is taken only while the run is idle and not while GateRook hands its work off (409 "Handing off"); an answer to a question is at most 10,000 characters.

A message may carry up to 10 files and folders, each a one-time grant token that main made after the person chose them in a native dialog (`chooseAgentFiles`, purpose `agent-file`, or `chooseAgentFolder`, purpose `agent-folder`). The core checks every grant before it redeems any: the file or folder must still be there, be what was chosen, and be neither GateRook's own folder, which holds its data and keys, nor inside it or a folder that holds it. An attached folder can't be the top of the disk, the person's home folder or a folder that holds it, since the agent could read everything there. The page's message box says so, and sends no more than 10. Files are copied into the run's attachments folder, at most 10 MiB each and 25 MiB a message, and the agent reads the copies. A folder stays where it is and becomes a read-only place of the run: Plan only and Edit refuse changes to it. Claude Code gets pictures (PNG, JPEG, GIF or WebP, up to 5 MiB) as images, and the other files and the folders named in the message (`Attached file: <path>`, `Attached folder (read only): <path>`). Codex gets pictures as local images and the rest named the same way. An ACP agent gets a picture as an image when it takes images (up to 15 MiB), and anything else as a link to it.

**Interrupt** stops the agent's current turn. **Stop run** ends the program, revokes the run's tokens and keeps the worktree, the branch and the conversation. When GateRook stops while runs are active, or finds unfinished runs when it starts, they become `interrupted`, and the conversation says that the worktree and conversation are kept.

**Switch agent** in the task's **Run** card lets you continue with another installed agent or another account. If a turn is in progress, interrupt it or wait for it to finish. When the provider reports that it has reached a token or usage limit, the task also offers this choice. You select the destination and confirm each switch.

The new agent opens a fresh conversation in the same worktrees, with the run's permission mode, fresh credentials for the available endpoints and its own default model and effort. Your next message gives it the ticket reference and the instructions for working in those folders. Include any decisions from the earlier conversation that it needs and attach any files it should see. GateRook keeps the earlier messages and records the switch in the task history.

**Resume** starts the agent again on a stopped, failed, interrupted or handed-off run, within the same limits as a start, once its worktree checks out (section 6.2). The conversation reopens as each agent reopens its own: Claude Code with `--resume`, Codex with `thread/resume`, an ACP agent with `session/load` (its replay of the conversation is dropped, since the run holds it) or, for Antigravity, `session/resume`. An agent that can do neither starts a new conversation in the same worktree, and the run says so. The run then waits for the person's next message.

A Codex conversation can go on in another Codex app while the run is stopped, such as Codex in Cursor or VS Code after **Open in**. A resume brings in the finished turns of which the run holds no item, after a notice: the person's messages and what the agent said and did there. The run tells its own turns by their items and their `clientUserMessageId`. Codex lets one program at a time write a thread, so while the run's agent is running the other app can't continue the conversation, and while the other app has it open the resume is refused: the run then shows what was said there (`thread/read`) and stops with that reason instead of starting a new conversation. The person closes the conversation there and continues the run.

The run doesn't wait for a resume to show those turns. While it isn't running, its task page asks for them when it opens and when the window gets the focus (`POST /api/development/runs/{id}/catch-up`): Codex's program starts in the run's private folder with the run's account, reads the thread with `thread/read`, which leaves the conversation to the other app, and ends. The finished turns the run doesn't hold come in as they would with a resume, one read at a time per run. A turn still running there comes in with a later read, and nothing comes in while the run's own agent is running.

## 7. Review and hand-off

The hand-off is GateRook's, never the agent's. The run's page shows what the run changed and what a hand-off would do, and the person confirms it.

**Review.** The diff is the worktree as a commit of everything in it would make it, against the run's base commit: the files with their status, insertions and deletions and whether each is in a protected place (`protectedPlace`, also for a file renamed or copied from one), the unified diff (masked, cut at 1 MiB), how many values in it look like secrets, whether anything is uncommitted and how many commits the branch has. Files that git ignores aren't in it. GateRook builds it with a private copy of the worktree's index, so a review changes nothing in the worktree, and runs git without hooks and without external diff or text conversion programs. When git's list of the changed files is longer than GateRook reads (1 MiB), the review fails with "Too many changed files to review" rather than show part of them: generated folders such as `node_modules` belong in `.gitignore`. The page marks the files in protected places **Protected**, in **Changes so far** and in the review.

For multi-repository runs the review prefixes each file with its workspace folder and binds the hand-off to the reviewed state and push destinations of every repository. GateRook records each prepared commit and successful push so a retry can finish the remaining work. Only changed repositories need a push or pull request. After repository steps finish, the comment, work log and status change apply once to the issue.

**The plan** says what a hand-off would do now:

- the commit: the head and the tree a hand-off would commit, and the suggested commit message, `<key>: <title>`;
- the summary: the agent's last message, masked, at most 4,000 characters;
- where the pull request opens (`pullRequestVia`): `connection` (a GitHub connection on the origin's host), `cli` (the GitHub CLI), `page` (the compare page main opens), `open` (a pull request an earlier hand-off opened) or none, and its suggested description: the summary and, on GitHub when the settings say so, `Fixes #412`, or `Fixes acme/web#412` when the pull request is in another repository;
- whether to comment and to log work, as the connection's settings say, and the moves the ticket system offers, the connection's hand-off status preferred when the ticket system offers it now;
- warnings: values in the changes that look like secrets (the diff shows them masked, but a hand-off commits and pushes them as they are); changed files in protected places, ten named at most, which can run code when the folder is opened, built or committed, or in CI once the branch is pushed, and can steer coding agents; and, when the project's git hooks folder is inside the worktree (a `core.hooksPath` such as `.githooks`), that those hooks don't run at hand-off, since the agent could have changed them;
- what keeps the hand-off from happening now: the agent still working, a connection disconnected, needing sign-in or changed outside GateRook, nothing new since the last hand-off or, before the first, since the base branch, or no remote named `origin`.

The page shows the plan's problems and warnings at the top of the hand-off form, above the **Hand off** button, which stays unavailable while a problem remains.

**The hand-off** takes the plan's `headSha` and `treeSha`, the commit message (at most 10,000 characters), whether to open a pull request (yes by default) and as a draft (no by default), its description (at most 65,000 characters; the plan's when absent), the comment (at most 20,000 characters; none when absent), one of the plan's moves (none leaves the issue as it is) and whether to log the work (the connection's setting when absent). A worktree whose head or tree differs from the plan's answers 409 "Changed since the review", and one with nothing new 409 "Nothing to hand off"; nothing is done, and the page reads the plan again. Then, in order:

1. The agent stops, so that nothing changes the worktree while GateRook commits.
2. GateRook makes one commit of exactly the reviewed tree on the last commit it pushed for the run or, before the first hand-off, on the run's base: `git commit-tree` with the person's message, masked, and the person's own git identity, signed when their git configuration sets `commit.gpgSign`. No commit hook runs, and the agent's own commits are never pushed as they are: their changes are in the reviewed tree. The branch moves to the new commit only from the head the person reviewed; when it moved since, the answer is 409 "Changed since the review" and nothing is pushed. The worktree's index is reset to the new commit, and GateRook pushes the reviewed commit to `refs/heads/<branch>` on `origin` and records the upstream. The first push requires a new remote branch. Later pushes require the branch to point to the run’s previous hand-off commit. Retrying a push that already reached the remote reuses the same commit. This push runs the project's Git hooks. When the project's hooks folder is inside the worktree, where the agent could have changed it, the hand-off's git takes the `hooks` folder of the repository's common git folder instead.
3. The pull request opens through a GitHub connection on the origin's host (the run's own connection first, connected ones only), else the GitHub CLI (`gh pr create`, only on github.com and the hosts of GitHub connections), else main opens the compare page, where the person makes it. A refusal of one goes on to the next and is reported. The title is the commit message's first line. A pull request an earlier hand-off opened is kept, and a pull request isn't opened when the person said no.
4. When the person kept a comment, it goes on the issue, masked as a whole: "From GateRook: <agent> with the account <account> worked on <key> on the branch <branch>.", `Pull request: <url>` when there is a pull request, then the agent's summary marked unverified. The page sends the plan's summary as the comment while **Comment on <key>** is on.
5. When the work is logged (Jira only): the time from the run's start to its last change, in whole minutes, at least one, with the comment "<agent>'s run in GateRook on the branch <branch>."
6. The move, when the person chose one.

Once the branch is pushed, a step that fails only adds a warning. The run's tokens are revoked and the run becomes `handed-off`; the answer and the run's `handoff` say what was done: the commit, the pull request or compare page, whether it commented, the move, the work logged and the warnings. A handed-off run can be resumed and handed off again.

The moves:

- Jira: **Leave it in its current status**, preferred, and **Move to** each status a workflow transition leads to.
- GitHub: **Leave open (the pull request closes it)**, preferred, **Close as completed** and, when the connection has a hand-off label (`handOffLabel`), **Add label**. A pull request whose description says `Fixes` closes the issue once it is merged into the default branch.

The page offers Jira's moves as **Move <key> to**, checked when the connection's hand-off status is among them; on GitHub it offers none, and the issue stays open until the pull request closes it.

**Discard run** deletes the run's worktree with every change in it and its local branch, after the person typed the branch's name (`confirm`); a branch already pushed stays on the remote. For a multi-repository run, discard checks each recorded worktree and deletes its local run branch. Unexpected files in the workspace root block removal. The agent stops, the tokens are revoked, the run's private folders are deleted and the conversation stays. **Stop run** keeps the worktree and the branch.

## 8. Security model and invariants

| Invariant | How it holds |
| --- | --- |
| A ticket system's token goes only to its ticket system's API | A write-only secret of owner kind `tracker`; the address fixed when the connection is made; the egress guard with private addresses only on opt-in and no redirect but one to the same origin; sign-in tokens tried before they are stored; the sign-in service, whose address only a development core can change, given only codes and refresh tokens, its answers read only as JSON and never logged; ticket system texts shown without an address's user info, query or fragment; sealed cursors; never to git, the GitHub CLI, an agent, a page, an event or a log (`TrackerHttpTest`, `TrackerUrlsTest`, `TrackerSecretOwnersTest`, `OAuthAppsTest`, `SignInBrokerTest`, `TrackerSignInsIT`, `TrackersApiIT`, the ticket system contract tests) |
| An agent changes files only in its worktree unless the person allows more | The mode's answers over `PathPolicy`, with every path a request names counted and a request that names none never allowed by the mode alone; protected places that GateRook never lets an agent change by itself, and after each turn of Codex or Claude Code in Edit or of any agent with Bypass permissions, a warning naming those that changed; Claude Code never started on a `.claude` spelled another way; only one-time answers shown or picked; Claude Code's run settings, which ask before every command, change and web request and keep it out of the runs' private folders whatever the project's settings allow; the agent's own sandbox in Edit where it has one; sessions that never answer a request or widen the agent's rules themselves; modes that approve by themselves never chosen; Bypass only with its confirmation (`PermissionBrokerTest`, `ActiveRunTest`, `ProtectedPlacesTest`, `RunServiceTest`, `AcpSessionTest`, `ClaudeStreamSessionTest`, `CodexAppServerSessionTest`, `RunsApiIT`) |
| A run reaches GateRook's endpoints only with its own tokens, and only while it runs | One named token per endpoint the person chose, issued when the program starts and revoked when it ends, at a discard or hand-off and at the next start for a run left unfinished; requests still waiting rejected on revocation; the endpoints' own modes, policies and approvals in every run mode; the values in the session alone and in owner-only files, never in the worktree, a log, an item, an event or an answer (`RunsApiIT`, `ClaudeStreamSessionTest`) |
| A worktree never reaches outside its project | `.worktrees` refused when it is a link; the worktree used only at the real path GateRook recorded, and checked again before a review, a resume or a hand-off and before the desktop app opens it; removal only of a worktree whose `.git` points at the same repository and of the run branch recorded for that worktree; `info/exclude` rather than a shared `.gitignore`; git from argument lists without a prompt (`WorktreesTest`, `GitRemotesTest`, `RunsApiIT`) |
| A hand-off commits and pushes only what the person reviewed | The plan's head and tree confirmed and compared again, the agent stopped first; one commit of the reviewed tree on the last hand-off or the base, the branch moved only from the reviewed head, the agent's own commits never pushed as they are; changed protected places, values that look like secrets and hooks inside the worktree warned of, and those hooks never run; the commit message, pull request and comment masked; a pull request opened only on a GitHub host GateRook knows, with the address it answers checked (`ChangesTest`, `PullRequestHostTest`, `RunsApiIT`) |
| An agent signs itself in, and its accounts stay apart | The agent's own sign-in and status commands, whose output is never kept; one folder per account through its folder variable; the usual folder never written or deleted; no credential stored (`AgentAccountsIT`, `AccountLoginIT`, `AccountStatusTest`, `AgentSignInApiIT`, `AgentCatalogTest`) |
| An agent's program gets nothing of GateRook's | Argument lists, no standard input, the environment allowlist without the launch secret or the core's keys, the process reaper (`AgentProcessLauncherTest`, `AgentDetectorTest`, `JobsTest`) |
| An installer runs only as the person reviewed it | The fixed catalog, the guarded download with its host list, the digest confirmed within 15 minutes and checked again on the bytes that run, winget with its own source for the person only, an owner-only folder, Setup changes before and after (`GuardedScriptFetcherTest`, `AgentInstallerTest`, `InstallCatalogTest`) |
| A page can't choose a path, a program, an address or an argument | Agents and install methods by id from fixed lists, folders and files only as grant tokens, GateRook's own folder and what is in it, the top of the disk, the home folder and the folders that hold them never attached, issue keys checked by their ticket system, sealed cursors, and main opening only the pages and folders the core names and it checks (`FileGrantsTest`, `DevelopmentApiIT`, `RunsApiIT`, the desktop's `development-*` tests) |
| Rows that decide where a token goes or where an agent works are GateRook's own | MACs over `tracker_connection` (its run settings included), `development_scope`, `agent_account` and `development_run`; a row changed outside GateRook is not used (`TrackersApiIT`, `TrackerSignInsIT`, `AgentAccountsIT`, `AccountLoginIT`, `RunsApiIT`) |

The OS account is the trust boundary. An agent runs as the person and can do whatever the person's account can, outside GateRook's broker: the run's mode decides what GateRook answers, and the agent's own sandbox, where it has one, what a command can touch. Neither is a sandbox of GateRook's, and Bypass permissions removes both. Every agent runs as the same OS user, so it can read whatever the person can, other runs' private folders included; a run's tokens reach only that run's endpoints and are revoked when it ends. A run of Claude Code loads the project's own Claude Code settings and hooks, and `-p` skips Claude's trust dialog; a hand-off's push runs the project's git hooks, though never a hooks folder inside the worktree. Instruction files and build files aren't protected places (section 6.3), so an agent may change what the next agent reads or the next build runs; the review shows those changes. An agent should therefore run only on a repository the person trusts. An account's sign-in sits in its folder or in the OS keyring, where any program of the account can read it. An installer can change anything the account can, and its SHA-256 covers only the script, not the program the script downloads.

## 9. Persistence

| Migration | Adds |
| --- | --- |
| V110 | `tracker` as a secret owner kind, with the fields `token` and `sign-in`. SQLite can't change a `CHECK` in place, so `secret`, `secret_version` and `secret_lease` are copied, rebuilt and filled again with every row as it was |
| V111 | `tracker_connection`: the kind, name, address, deployment, account, settings (the run settings among them, under `run`) and MAC; no token |
| V112 | `development_scope`: per connection and project, the folder, base branch, default agent and account, and a MAC |
| V113 | `agent_account`: the agent, name, folder (none for the usual account), usual and default flags, whom it signed in as, and a MAC; no credential |
| V114 | `development_run`: the issue, folder, worktree, branch, base and base commit, agent and account, mode, model and effort, the agent's conversation id, endpoints and token ids, state, the pull request's address and the last hand-off, and a MAC; its connection has no foreign key, so a run outlives it. `development_run_item`: one row per conversation item, with `seq` as the run's change counter |
| V115 | `development_scope.additional_folders` stores the additional folders and their base branches in order under the scope MAC. The original folder and base branch remain the first entry. |
| V116 | `development_run.repositories` records the ordered repository paths, worktrees, branches and base commits under the run MAC for multi-repository runs. Existing single-repository rows use their original fields. |

## 10. Configuration

| Property | Meaning |
| --- | --- |
| `gateway.development.sign-in.url` | GateRook's sign-in service (default `https://gaterook.com`): an `https` origin, or `http` on this computer, for development and tests; a development core honours it, a release ignores it |
| `gateway.development.atlassian.callback-port` | The port of Atlassian's loopback redirect (default 47465). Atlassian accepts only the redirect its app registered, so another port works only with an app registered for it |
| `gateway.development.allow-loopback` | Lets a ticket system be reached over `http` on this computer (default off); a development core honours it, a release ignores it |
| `gateway.development.atlassian.api-url`, `gateway.development.github.api-url` | Stand-ins of Atlassian's and GitHub's APIs on this computer, for tests; taken only by a core that may reach loopback, and only for a loopback address |
| `gateway.development.test-program.<agent>` | A program to run in place of an agent (`claude-code`, `codex`, `cursor`, `antigravity`, `copilot`); a development core honours it, a release never does |
| `gateway.development.test-program.gh` | A program to run in place of the GitHub CLI at a hand-off; a development core honours it, a release never does |
| `gateway.development.test-programs` | A folder in which to look for every agent's program instead of this computer's, so tests run fake agents; a development core honours it, a release never does |
| `gateway.development.user-home` | The folder in which the usual accounts' folders are found (default: the user's home folder) |

Development has no settings route of its own. At most 3 runs of one account are active at once: the core would take another limit, 1 to 10, from the stored setting `development.runsPerAccount`, but no route writes it. There is no default app to open a run's worktree in either.

## 11. Admin API

| Route | Use |
| --- | --- |
| `GET /api/development/trackers` | The kinds of ticket system, their capabilities and connect forms |
| `GET` / `POST /api/development/connections` | The connections, each `connected`, `changed` or `needs-sign-in`, by `token` or `oauth`; `POST` `{kind, name, baseUrl, allowPrivate, fields}` connects with a token, tried first |
| `PATCH /api/development/connections/{id}` | The name and settings, with the `version` read; `baseUrl` answers 422 |
| `PUT /api/development/connections/{id}/credential` `{token, reason}` | A new token of the same account, tried before it replaces the stored one |
| `GET` / `PUT /api/development/connections/{id}/settings` | The connection's run settings with its statuses (none with `?statuses=false`), defaults, placeholders and offers; `PUT` `{parts, template, startStatus, handOffComment, handOffStatus, worklog, fixes}` saves the fields it names (section 2.7) |
| `DELETE /api/development/connections/{id}` `{reason}` | Disconnects: deletes the token or sign-in, the run settings and the projects' settings |
| `GET /internal/development-connections/{id}/web-origin` | Electron main only: `{origin}`, the origin of the connection's web pages; 404 for an unknown or changed connection, 409 for an address that isn't `https` |
| `POST /api/development/connections/sign-in` `{kind}`, `POST /api/development/connections/{id}/sign-in` | Starts a browser sign-in for a new connection, or again for one |
| `GET` / `DELETE /api/development/sign-ins/{flowId}` | A sign-in's state, `waiting`, `choose-site`, `done`, `failed` or `cancelled`, with `accountName`; cancel |
| `POST /api/development/sign-ins/{flowId}/site` `{cloudId}` | The Jira site of an Atlassian sign-in that reaches several |
| `GET /internal/development-sign-ins/{flowId}/authorization` | Electron main only: the authorization page to open |
| `GET /api/development/issues?connection&scope&q&sort&cursor` | Lists issues in `mine`, `all`, `unassigned` or `released` with up to 200 characters of search text, the order (`filter`, `updated`, `newest` or `oldest`) and a sealed cursor. Omitting `connection` merges the first page from each tracker and lists failed connections in `failed`. |
| `GET /api/development/issue?connection&key` | One issue; a key is a query parameter, never a path segment |
| `GET /api/development/issue/transitions?connection&key` | Lists the issue’s available status changes with their action IDs and destination statuses. |
| `POST /api/development/issue/transitions` `{connection, key, id, fromStatus}` | Applies the selected change using the connection’s credentials and returns its destination status. A stale status or unavailable action returns 409. |
| `GET /api/development/create-meta?connection&scope`, `POST /api/development/issues` | What a new issue takes in a project; making one, answered with 201 and how many values were masked: 413 when it declares more than 21.5 MiB, 411 when it is sent in chunks |
| `PUT /api/development/connections/{id}/issue-filter` `{jql, version}` | Validates a Jira filter before saving it for this connection. Send `null` to restore the default filter. |
| `GET` / `PUT /api/development/connections/{id}/scopes` | Each project's folders, default agent, account and version. A save can send an ordered `folders` list with a base branch and either a saved folder's `id` or a native `folderToken` for each entry. The original single-folder request updates the first folder. |
| `POST /api/development/connections/{id}/scopes/branches` | Lists branches and the suggested default for a `scope` and either a saved folder `id` or a new `folderToken`. Reading branches keeps the picker grant available for the subsequent save. |
| `GET /api/development/agents`, `POST /api/development/agents/scan` | The agents with their state, version, install methods and accounts, each with its sign-in state; look again |
| `POST /api/development/agents/{agent}/accounts` `{name}`, `PATCH /api/development/agents/accounts/{id}` `{name, version}`, `DELETE /api/development/agents/accounts/{id}?version=`, `POST /api/development/agents/accounts/{id}/default` | Adding, renaming, removing and choosing the default account; removing answers 409 while a run uses the account |
| `GET /api/development/agents/accounts/{id}/models` | Available model IDs and labels, a `favorite` flag when preferences are known, up to three `recentModelIds` in most-recent-first order (an empty ID selects **Default**), and a status message when discovery is unavailable |
| `POST /api/development/agents/accounts/{id}/sign-in` | Runs the agent's own sign-in for the account: 202 with a `jobId` |
| `GET` / `POST /api/development/skill-sets`, `DELETE /api/development/skill-sets/{id}` | List sets and skill metadata, import a set from `{name, files: [{path, content}]}`, or disconnect an imported set. Each path is relative to the chosen folder. |
| `POST /api/development/skill-sets/github` `{name, url}` | Import a public GitHub repository or tree URL. Returns 201 with the connected set and its skill metadata. |
| `GET /api/development/agents/{agent}/install/plan?method=install\|update` | Downloads and hashes the installer: `{agent, methodId, command, script, source, redirects, sha256, bytes, confirmDigest, explanation, vendorCommand, installsTo, elevation, accepts, osUser}`; nothing runs |
| `POST /api/development/agents/{agent}/install` `{methodId, confirmDigest}` | Runs the planned installer whose digest is `confirmDigest`: 202 with a `jobId`, or 409 and nothing runs |
| `GET /api/development/jobs/{id}?after=`, `POST /api/development/jobs/{id}/cancel` | A job's state and its masked output lines after a sequence number; cancel |
| `POST /api/development/runs/preview` `{connection, key, agent, accountId, folderIds, baseBranches}` | A preview valid for 15 minutes. Omit `folderIds` for the default selection, or send a nonempty array of IDs from the project’s configured folders. Optional `baseBranches` maps selected folder IDs to base branch names for this run. Use the key `remote` for a folder matched by its GitHub remote. Older clients may use `folderId` for one folder |
| `POST /api/development/runs/preview/{previewId}/skills` | Returns `{recommended}` with skill IDs from this preview. |
| `POST /api/development/runs` `{previewId, branch, message, mode, model, effort, endpoints, images, confirm, skills}` | Starts the previewed run. Omit `branch` to use the suggestion or supply a new branch name. Omit `skills` for automatic selection, send the selected IDs, or send `[]` for none. Returns 201 with the run, how many values were masked and warnings. |
| `GET /api/development/runs`, `GET /api/development/runs/{id}` | The runs; one run |
| `GET /api/development/runs/{id}/items?after=` | The items changed after a sequence number, at most 500, with `more` |
| `POST /api/development/runs/{id}/messages` `{text, attachments: [{token}], agentGeneration}` | The person's next message, while the run is idle, with up to 10 `agent-file` or `agent-folder` grants. Use the current run's `agentGeneration` to identify the intended session. Older clients may omit it until the first switch. |
| `POST /api/development/runs/{id}/answers` `{itemId, text}`, `POST /api/development/runs/{id}/permissions/{itemId}` `{optionId}` | An answer to the agent's question; a decision on its permission request with one of the options it offered |
| `PATCH /api/development/runs/{id}` `{mode, model, effort, confirm, agentGeneration}` | A new mode, model or effort for the indicated agent generation. Bypass needs `confirm`. Older clients may omit the generation until the first switch. |
| `POST /api/development/runs/{id}/interrupt`, `POST /api/development/runs/{id}/stop` | Stops the current turn; stops the run and keeps its worktree |
| `POST /api/development/runs/{id}/resume` | Starts a stopped, failed, interrupted or handed-off run again on its conversation |
| `POST /api/development/runs/{id}/switch-agent` `{agent, accountId, fromAgent, fromAccountId, version}` | Starts the selected agent and account in the existing worktrees. Send the source agent, account and version from the reviewed run. A stale choice returns 409. |
| `POST /api/development/runs/{id}/catch-up` | `202`: in the background, brings into such a run the turns another Codex app took in its conversation (section 6.7); nothing for a running run or another agent |
| `POST /api/development/runs/{id}/discard` `{confirm}` | Deletes the worktree and the branch; `confirm` is the run's branch name |
| `GET /api/development/runs/{id}/diff` | What the run changed since its base, masked, each file with `protectedPlace`; 409 when the worktree no longer checks out or lists more changed files than GateRook reads |
| `GET /api/development/runs/{id}/handoff/plan` | What a hand-off would do now, its warnings and what keeps it from happening |
| `POST /api/development/runs/{id}/handoff` `{headSha, treeSha, commitMessage, pullRequest, draft, pullRequestBody, comment, moveId, worklog}` | Hands the work off as confirmed; 409 when the worktree or the branch changed since the plan, or nothing is new |
| `GET /api/development/runs/{id}/approvals` | The run's endpoint calls that wait for a person: `{id, tool, endpoint, env, connection, summary, createdAt, expiresAt}` |
| `GET /api/development/summary` | `{attention}`: how many runs wait for the person, with a request, a question, an approval or a finished turn |
| `GET /internal/development-runs/{id}/worktree`, `GET /internal/development-runs/{id}/compare-url`, `GET /internal/development-runs/{id}/pull-request-url` | Electron main only: `{path}`, the run's worktree once it checks out (section 6.2), 404 for an unknown, discarded or changed run and 409 for a folder that is no longer the run's; `{url}`, the hand-off page for the selected `folderId`, 404 when there is none |

The event stream `/api/events` carries `development.trackers` (`changed`, `connectionId`) when a connection changes, `development.agents` (`changed`) when agents or accounts do, `development.sign-in` (`flowId`, `state`) as a sign-in moves on, `development.job` (`jobId`, `state`) as a job does, and `development.run` (`runId`, `state`, `waiting`, `seq`) at most once every 250 milliseconds per run, the last change always sent. No event carries a token, a program's output or the conversation's text: a page reads the items after the `seq` it last saw.

## 12. Electron IPC

The renderer names a run, a sign-in or a connection by its id only; main asks its core for the folder, page or site that goes with it, checks it and opens it, so no page chooses a path, a program or another site. Programs start from argument arrays, never through a shell, and no error or log names the folder.

| IPC | What main does |
| --- | --- |
| `chooseProjectFolder` (`gw:choose-project-folder`) | Shows a native folder dialog, registers the existing folder chosen with `/internal/files/grant` for `project-folder`, and returns the one-time token, with the path only to show it |
| `chooseAgentFolder` (`gw:choose-agent-folder`), `chooseAgentFiles` (`gw:choose-agent-files`) | The same for a folder an agent may read (`agent-folder`), and for up to 10 files at a time (`agent-file`), as many as a message takes: all are checked to be existing files, not folders or links, before any is granted |
| `openDevelopmentSignIn` (`gw:open-development-sign-in`) | Takes a sign-in's id, asks the core for its authorization page and opens it in the browser only when it is `https://auth.atlassian.com/authorize` or `https://github.com/login/oauth/authorize`, without credentials or a fragment, at most 8 KB; the window comes forward when a `development.sign-in` event says the browser's part ended |
| `listOpenInApps` (`gw:list-open-in-apps`) | The apps a worktree opens in here: Cursor, VS Code, Windsurf and Zed where installed, a terminal where there is one, and the file manager |
| `openWorktree` (`gw:open-worktree`) | Asks the core for the run's worktree (`/internal/development-runs/{id}/worktree`), accepts only a normalized absolute folder directly in a `.worktrees` folder whose real path is that path (case aside where file names ignore it), so that no link on the way leads elsewhere, and opens it in one of those apps |
| `openCompareUrl` (`gw:open-compare-url`) | Opens a comparison or pull request from the signed hand-off. The renderer supplies a run ID, an optional repository ID and a page kind. Main requests the URL from the core and requires HTTPS with no credentials or fragment |
| `openTrackerLink` (`gw:open-tracker-link`) | Opens an issue's link only at the exact origin the core keeps for that connection (`/internal/development-connections/{id}/web-origin`) |
