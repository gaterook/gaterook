# Managed AI apps

When the [v3 workspace](workspace.md) starts, each verified runner becomes available as soon as its account check finishes. Open **Choose app** while the scan runs to see the results so far. GateRook automatically connects a verified default account the first time it finds one at startup. **Disconnect** asks first and names the runs that would stop. It preserves the runner's login, your chats and your drafts, and prevents automatic reconnection. Choose **Use account** to reconnect a local CLI profile.

In **Settings → AI apps**, check the account beside each runner. Choose **Sign in with another account** for a second profile. **Switch to** selects a previously verified account without a new browser visit. A completed switch stops active work for that app. To continue an existing conversation, return to its original account or [let another one take over](#change-the-agent-of-a-conversation). Cancelling sign-in keeps the current account.

If a runner needs a browser login, **Sign in** starts it explicitly. It also comes first for a connected app that lost its login, with **Disconnect** beside it. The progress indicator and **Cancel** appear immediately. Complete authorization in the browser. Antigravity sends the result back to its CLI through a local callback. If you close the tab early, cancel and try again. If the CLI cannot confirm the result, check the account and choose **Scan again**. A desktop app and its runner can be signed into different accounts.

GateRook opens the selected desktop app at the start of a new conversation for Claude Desktop, Cursor, Antigravity and GitHub Copilot, unless [Assist](workspace-assist.md) begins it in the background. The separate runner receives the prompt through a private local channel. Opening the GUI does not inject a message into an existing conversation there. Codex uses its own app-server directly.

## Required software on macOS

| Workspace selection | Managed runner | Checks before use |
| --- | --- | --- |
| Codex | Codex app-server 0.173.0 or later | Signed executable with its signed tool host, private profile, provider account and model list |
| Claude Desktop | Explicitly selected Claude Code CLI | Claude Desktop app, signed CLI, first-party account and matching stream identity |
| Cursor | Cursor Agent CLI 2026.12.15-99da7c2 on Apple Silicon | Cursor app, signed Node interpreter and pinned contents of the official CLI package |
| Antigravity | Antigravity CLI 1.5.25 or later | Antigravity or Antigravity IDE app, Google-signed CLI, account identity and isolated session worker |
| GitHub Copilot | GitHub Copilot CLI 1.0.129 or later | GitHub Copilot app, signed CLI, signed-in GitHub.com account reported by the runner |

**CLI not found** means the desktop application is present but its command line runner could not be located. **Check CLI** means the runner or its protocol could not be verified. **Sign in** indicates that the runner needs an account. **Check account** means that the runner did not confirm its account, for example without a network. The app stays connected to that account. Choose **Scan again** to repeat the check. **Connected** requires a matching verified account.

Use **Locate** to select an installed application or compatible runner. A matching filename alone is not enough: an application needs the right bundle identifier, a runner the signature of its provider. For Cursor, select the original `cursor-agent` entry in the supported version's package. GateRook uses its verified interpreter and package directly. A command alias that points to a different product is ineligible.

### GateRook's own copies

On Apple Silicon, GateRook keeps a copy of its own of each runner, in the version that it was tried with. A CLI that you use in a terminal updates itself. After that it can talk to GateRook in another way, or the version that GateRook needs is gone: Cursor deletes all but the last versions.

| Runner | Version of the copy | Source | Download |
| --- | --- | --- | --- |
| Cursor Agent CLI | 2026.12.15-99da7c2 | `downloads.cursor.com` | 170 MB |
| Antigravity CLI | 1.5.25 | GitHub releases of `google-antigravity/antigravity-cli` | 91 MB |
| Claude Code | 2.1.332 | `downloads.claude.ai` | 384 MB |
| Codex | 0.173.0 | GitHub releases of `openai/codex` | 171 MB |
| GitHub Copilot CLI | 1.0.129 | npm package `@github/copilot-darwin-arm64` | 174 MB |

- If this very version is on your Mac, GateRook copies it when you connect the app or start GateRook. Nothing is downloaded, and the copy takes no room on the disk until the original changes.
- Otherwise the app's card in **Settings → AI apps** has **Install CLI** with the version and the size. When another version works already, the button is **Use tested CLI**. GateRook downloads the build from the vendor, compares it with the size and hash that ship with GateRook, checks the vendor's signature and asks Apple about the notarization. It runs no installer and no package script. A copy appears whole or not at all.
- GateRook always starts its own copy first. The CLI on your Mac stays as it is and is used while there is no copy. A runner that you choose with **Locate** counts before both, until the next start or until you install GateRook's copy.
- Your sign-in does not change. The copy uses the same account as before, and GateRook keeps its conversations and settings apart from those of your CLI, as described [below](#local-accounts-on-macos).
- A new release of GateRook can bring a later version. If you let GateRook download a runner once, it replaces its copy without asking again. Until the new copy is there, GateRook uses the CLI on your Mac, and its earlier copy only where there is none.

GateRook accepts every later version of Claude Code, Codex, Antigravity and GitHub Copilot that has the signature of its provider, so you can update them at any time. The scripts of Cursor's CLI have no signature. GateRook therefore works only with the package that was checked for it. A CLI that GateRook starts does not update itself.

Codex calls its tools through a second program, `codex-code-mode-host`, which has to be in the folder of the runner. GateRook's own copy has it. If it is missing beside your Codex, choose **Install CLI** on the card of Codex, or install Codex again and choose **Scan again**.

GateRook checks the signature of a runner before its first use and again when its file changes. This includes the runner inside the Codex application and the tool host. The signature of a desktop application itself is not checked. GateRook only asks macOS to open it, so that check is left to macOS and to you.

Before and after each tool call GateRook makes sure that the runner still has the same account. It asks the runner at the start of each message, and again when the login on this Mac changes or ends. A message to Codex stops instead. The answer of Cursor, Antigravity and GitHub Copilot comes from their service and counts for five minutes at most. GateRook can miss a change made only at the service, such as a revoked login, for that long.

## Choose a model and effort

Open the model next to the connected app. The button shows the name of the runner's default model when the runner reports it, and **Default model** otherwise.

The menu starts with the newest models. A click on a model selects it and closes the menu. While the menu is open, the keys 1 to 9 pick one of the first nine.

- **Effort** shows the level in use and opens the levels of the selected model. A click on a level closes the menu. **Default** lets the runner decide. A model without effort levels has no **Effort**.
- **More models** opens the rest of the catalog. A list of more than ten models comes with a search by name or ID.
- **Fast mode** is a switch at the end of the menu. **Ultracode** in Claude Desktop, or **Ultra mode** in Codex, is a switch at the end of **Effort**. A switch leaves the menu open. It appears when the account has a model with that mode, and it stays off for a model without it. Another model starts without both modes.

Click **Effort** or **More models**, press Right Arrow on it or rest the pointer there. Its list opens beside the menu, or in place of the menu where a narrow window has no room for both. **Models** then leads back. The arrow keys move through a list, and Enter or Space chooses. Left Arrow or Escape leads back to the models.

GateRook remembers the level last chosen on each connected account and starts new chats with it. A model without that level runs at the runner's default, and the next model that has it uses it again. Browsing the levels or closing the menu changes nothing. If the runner stops offering a remembered level, new chats use the runner's default. A chat that has started keeps its model, effort and modes until you choose others, which you can do while the agent works. The current turn goes on with the old choice. Messages after it, including queued ones, use the new one.

Cursor shows the newest available Grok, Claude Fable, Claude Opus, GPT Astra, GPT Sol, Gemini Neon and Gemini Carbon in that order. Two more families appear when available, with preference for Composer and DeepSeek. **More models** includes older releases and all other variants. A model offered at two speeds has one entry. **Fast mode** switches between the speeds while keeping the other settings.

GateRook requests Cursor's catalog before the first message without opening a conversation. For Copilot and Antigravity it reads the options from an isolated session without tools or a prompt. If the list is empty, reopen the menu to retry or use **Scan again** in **Settings → AI apps**.

GateRook saves the list of models and their settings in the encrypted workspace database for up to one hour per connected account. The remembered level of an account stays there until you choose **Default**. After a restart you can search and choose a model while GateRook checks the account. Sending a message requires a successful account check. Switching accounts or disconnecting clears the previous catalog.

The hour starts when the runner reports the models. Restarting the app keeps the original expiry time. Opening the list in the last five minutes shows the cached choices immediately and triggers a background refresh once the account is verified. If the catalog expires before a refresh succeeds, reopen the picker to retry.

## Check usage and limits

The line under the message field of a run shows how much of the context is free, what is left of the account's 5-hour and weekly limits, and the tokens and the cost so far. Select it for the full report. **Usage & limits** in the sidebar adds up today, the last 3 or the last 7 days for each account and lists the runs behind the totals.

| App | Reported values |
| --- | --- |
| Codex | Tokens, context, plan limits and the price of a conversation. GateRook can estimate the cost until Codex reports a price |
| Claude Desktop | Tokens, context, plan limits and a cost estimated by Claude Code or GateRook |
| GitHub Copilot and Antigravity | Context, and a cost if the runner reports one |
| Cursor | None. Its CLI sends no usage to the app that runs it |

- **—** and **Not reported** mean that the app gave no value. A reported zero appears as zero. **≈** marks an estimate, and **Partial** marks a cost that leaves out some of the tokens.
- GateRook uses the provider's USD price or estimate first. When a price is missing, it estimates text costs from the model family. A listed rate for a specific release takes precedence. For example, GPT-6.3-Astra uses the Astra rate, while GPT-6-Astra has its own rate. Codex families include Astra, Sol, Terra and Luna. Claude families include Opus, Fable, Mythos, Sonnet and Haiku.
- Estimates count ordinary input, cache reads, cache writes and output separately. They use standard short-context rates and the 30-minute Codex or 5-minute Claude cache write rate. Subscription terms, speed, long contexts and tools can change the actual charge. See [OpenAI pricing](https://developers.openai.com/api/docs/pricing/) and [Claude pricing](https://platform.claude.com/docs/en/about-claude/pricing).
- For older runs saved without a model name, GateRook can show an estimate using the connected account's current default model. An unknown family or missing token breakdown leaves the cost unavailable.
- Numbers belong to the account that used them. A conversation that changed its agent or account shows each of them on its own. Limits appear only for connected accounts.
- A day begins at midnight on this computer. A conversation of several days counts on the usage page with the chosen days alone, and its own report covers all of them. A provider can name one price for the whole conversation after a later day. What each of its days cost then stays **—**.
- A turn that you stop counts too. Claude Code gets up to a second to report what it used, and nothing else that it sends after **Stop** has an effect.
- After a change of model or agent, the context stays empty until the new one reports it. The tokens and the cost under the message field are those of the account that answers next, or nothing until it reports some. The full report lists the other accounts of the conversation under **Also used in this run**.
- GateRook asks a connected Codex or Claude account for its limits when you open the usage page, a run or its report, and at the end of a turn without a provider price. It asks at most once a minute unless a turn has ended since. This starts the runner briefly in the background without a conversation or a prompt. If the provider does not answer, the last values stay and show their age.
- The price of a Codex conversation can leave out its subagents, and for some minutes its last turn. It is then marked **Partial**.
- The core checks the account before and after each reading and keeps the values in the encrypted workspace database. The window receives a display name and the numbers. Counters from GateRook 2 stay in their original database and are not part of the totals.

## Change the agent of a conversation

Open the agent below the message of a chat or a task run and choose another connected app or account. The message box then says that the new agent reads the conversation first. It receives nothing before your next message, so until then you can choose the earlier one again. An app that is not connected yet can be connected in the same step, after a question. An app at work finishes its turn, and the new one answers the next message.

The new agent starts its own session. With your next message it receives the task, the conversation up to a limited length, the names of attached and changed files, the working folders and the project instructions. It treats everything that you did not write as untrusted context. The contents of attached files and pictures do not go with it, so attach a file again if the new agent needs it. Earlier replies stay with the name of the agent that wrote them, and tokens stay counted for the account that used them. The approval mode stays as it is. The [apps of the Mac](#let-an-agent-use-an-app-of-your-mac) and the [page of GateRook](workspace.md#inspect-the-running-workspace) that you allowed to the earlier agent for this run stay closed to the new one.

If the account of a conversation is no longer in use, switch back to it or choose the agent that goes on. Without a choice GateRook sends nothing.

## Choose what an agent may do

**Permissions** decides what an agent may do in the project without asking you. A change counts from the next edit or command, also during a turn.

| Mode | Text edits | Changes with `git` and `gh` | Other commands |
| --- | --- | --- | --- |
| **Manual** | You review each one | You allow each one | None |
| **Auto** | Applied after one system confirmation | You allow each one | None |
| **Bypass** | Applied after one system confirmation | Run after the same confirmation | Run after the same confirmation |
| **Assist** | As in **Bypass** | As in **Bypass** | As in **Bypass** |

In the mode **Assist** GateRook also goes on by itself after each turn: another app tests the work, the agent fixes what it finds, and work that passed can be merged. [Assist](workspace-assist.md) says how far it goes and what stays with you.

The confirmation comes with your first run in a mode. Later runs in this mode start without it, and one for **Bypass** covers **Auto** as well. Turning [Assist](workspace-assist.md) on at **Review** or more covers its mode. A run that works in an original folder instead of a worktree asks each time.

The modes count for the folders of the run. A change in a [trusted folder](workspace.md#trust-folders) outside the run waits for your answer in each of them, also a change with `git` or `gh`.

### Let an agent use Git and GitHub

Every AI app can use Git and the GitHub CLI in the folders of its run and in the folders that you trust. GateRook starts [the copies that it uses itself](workspace.md#folders-git-and-github). GitHub sees the account that is signed in to the GitHub CLI.

- A command that only reads runs at once, for example `git log`, `git diff`, `gh pr view` or `gh run list`. Git runs in a sandbox that opens this repository alone, changes nothing and has no network. The GitHub CLI reads the repositories of the run and that of the trusted folder.
- Any other command waits for you, for example `git commit`, `git push` or `gh pr create`. The conversation shows the exact command and its folder, and your answer counts for this command alone. It then runs with your user rights. Agents are told to commit, push, merge or open a pull request only when you ask for it, and [how to merge](workspace.md#merge-on-this-computer).
- Hooks of a repository do not run with a command that you allow, because the agent can have changed what they start. For the same reason Git takes no bare repository that lies among the files of a project.
- Files that can hold secrets, such as `.env`, `.npmrc` and keys, stay closed to a command that only reads. A diff, a search and the patch of a pull request leave out what is in them, whatever the project says in `.gitattributes`. A command that could show or test their contents waits for you, for example `git show HEAD:.env` or `git log -S`.
- A request to the GitHub API waits for you when the answer can contain files, patches or tokens.
- Commands about a sign-in do not run. Only `gh auth status` does, once you allow it. GateRook hides GitHub tokens and sign-ins that stand in an address when one of these commands prints them.
- The agent writes one plain command at a time, without pipes, variables or other programs.
- A command has at most 10 minutes. **Stop** ends it, but a `gh` command ends by itself, because it can be renewing your sign-in at that moment.

### Let an agent run any command

In **Bypass** an agent can run shell commands, for example to build and test the project. Git and the GitHub CLI are then commands like any other, and hooks run with them. Choose it only for work and sources that you trust.

- A command starts in a folder of the run, so a chat without a project has none. It has your user rights, also outside that folder and on the network. It can change or delete files and read keys and sign-ins of other tools. The AI app and its provider receive its output.
- On macOS a sandbox keeps commands away from the private data of GateRook and GRAI, other runs, other applications and the screen. Requests to services still wait for their approvals in GRAI. The sandbox stops accidents. It does not hold back a program that sets out to escape it.
- Commands leave the folders alone that macOS protects: **Desktop**, **Documents**, **Downloads**, **Pictures**, **Music**, **Movies**, iCloud Drive, the folders of cloud services such as Google Drive or Dropbox, and the data of other applications. So macOS does not ask you about them in the name of GateRook. A folder there that you have added to a project or that you [trust](workspace.md#trust-folders) stays open.
- npm stays in the checkouts of a run. From a folder without a `package.json` it would otherwise work in the nearest project above, such as the source checkout around the data of a development build.
- `sudo`, `ps` and tools that start a sandbox of their own do not work inside it.
- A command runs in a login `zsh` without a terminal or input, for at most 10 minutes. When it ends, or when you choose **Stop**, everything that it started ends too, unless a program detached itself. Taking Bypass back stops the next command, not one at work.
- An agent can also start the application of a folder and use it in the browser. The application keeps running until the turn ends or the agent stops it, at most three at a time. A port that another program uses already stays with that program.
- The conversation shows the first 200 characters of each command. GateRook does not keep the output.

Codex conversations keep the tools that they started with. Start a new run if an older one says that it cannot use Git, run commands or reach your trusted folders.

## Answer an agent's questions

An agent that needs a decision asks in a card at the end of the conversation. The task then says **Needs you** in every list and stands under **Waiting for you** on **Home**.

- Select a suggested answer to send it. To answer in your own words, choose **Write my own answer** and use the message box.
- Several questions come one after the other, and the card says which one you see. A suggested answer leads to the next question. After your own words, or when a question takes several answers, select **Next**. **Back** returns to an earlier question and keeps your answers. **Send answers** after the last question sends them all.
- **Choose all that apply** marks a question that takes several answers. What you write yourself is added to them.
- A question waits for you as long as the agent's turn goes on, also for hours. The same counts for a change, a command and the use of an app that need your approval. Most AI apps give up on a tool after one to three minutes, so GateRook makes each of them wait in its own way.

| App | How it asks |
| --- | --- |
| Claude Desktop, Cursor and Antigravity | With suggested answers, one or several of them. Cursor uses a tool of GateRook for this |
| Codex | With suggested answers. Newer models can go on with other work or wait in the middle of their turn. Your answer still reaches that turn |
| GitHub Copilot | With a form. Its lists take only the suggested answers |

If Codex ends its turn before you answer, the question stays in the conversation as text. Your next message can still answer it.

An agent can also ask in the text of its reply. Answer with your next message then. Some models of Codex do this during a turn and wait. A message that you send at that time reaches Codex at once and does not wait for the end of the turn.

An agent can ask up to 12 questions at once, with up to 16 answers each. GateRook tells the agent when a question does not fit, so that it can ask in its reply.

## Follow the plan and the next steps

Before an agent changes a file, GateRook asks it for a short plan. **AI plan** at the top of **Details** shows its steps, the one at hand and how much is done, and the lists and the end of the conversation show how far the agent is, for example **Step 3 of 4**. Press the number to fold the steps. Finished plans are folded already. A tool of GateRook keeps the plan for every app. If an app reports a list of its own as well, the plan from the tool counts. A chat without folders needs no plan. An older Codex conversation keeps the tools that it began with, so it shows no plan until you start a new run.

At the end of a turn an agent says what you can do next. It names [the actions of GateRook that fit](workspace.md#what-the-agent-finds-fitting), such as the merge, a pull request or a test on Dev, and the bar above the message box shows them. It can also offer up to three next steps of its own, for example a check that it could not run. One press sends a step as your message, and the text that you are writing stays where it is. Any later message replaces the steps. An agent offers no commits, merges, pushes or pull requests as steps, because these are actions.

An older Codex conversation keeps the tools that it began with, so it can lack the steps or the actions. The bar then goes by the rules of GateRook.

When an account has used up its plan, the bar says when its limit renews. **Switch to Claude Desktop**, or to another connected app, chooses that app for your next message. It [reads the conversation first](#change-the-agent-of-a-conversation). **Try again** goes on with the same one.

## Repository instructions

In the right sidebar, open **Details** and choose **Instructions** under **Memory and instructions**. When a run uses several folders, each has an entry and an editor of its own.

- **Everyone on this project** opens `AGENTS.md` at the root of the checkout. If the repository has only `CLAUDE.md`, GateRook uses that file. Before a run starts, Save writes to the original folder. In a run, it writes to that run’s worktree or local folder. Commit the file on the relevant branch to share it with teammates and new worktrees. A plain folder keeps it locally.
- **Only me** keeps your preferences encrypted in this GateRook workspace, outside Git. They follow the repository across worktrees and projects on this computer. Only you can change them. Clear the text and save to remove them.

At the start of each turn, GateRook sends the current guidance for each checkout to the selected AI app and its provider. Keep secrets out of both tabs. The editor accepts up to 64 KiB of shared Markdown and 4,000 characters of personal instructions. For long guides the agent gets the file name and a reminder to read it.

When the shared file is empty, **Ask agent to draft** adds a request to your message. Review it and send it to have the agent inspect the repository and write the guide.

GateRook asks the agent to update the shared file when it verifies a lasting convention, such as a new test command. The usual file permissions apply. In Manual mode you review the edit first. Instructions grant no access. If the file changes while you edit it, copy your draft before reloading the latest version.

## Keep what is worth knowing

An agent forgets a conversation once its session ends, and another agent never knew it. GateRook keeps two memories that all connected apps share, so Codex finds what Claude Desktop has written down:

| | Memory of a task | Memory of a project |
| --- | --- | --- |
| What it has | What another run of the task needs to go on, such as what was found, what failed and the test data | What stays true in later tasks, such as decisions, how to build, test and reach things, and pitfalls |
| Who reads it | The agents of all runs of the ticket, and of the chats that are linked to it. A chat without a ticket has a memory of its own | The agents of every run in the project |
| Where you find it | **Memory** in **Details** | **Memory** on the page of the project |
| When it ends | With the last run of the task | When you delete the entry or the project |

You need not ask for any of this. A new session begins with the memory of its task, with the entries of the project that fit the ticket and your message best, and with the titles of the others. The same holds after a change of the app or the account. What another run of the task notes meanwhile goes along with your next message. During its work the agent searches both memories before it asks you something that an earlier task has settled, and it notes what took effort to find out. You can also tell it to remember something.

- The conversation says what an agent keeps for later tasks: **Remembered for** the project, with a link to the entry. **Forget** deletes it, and **Undo** brings it back.
- The page of the memory shows all entries of the project, the newest first. Search them, add one with **Add entry**, change one or delete it. An entry that you have written or changed is yours: agents read it, and only you change or delete it.
- In **Details**, **Keep for** the project moves an entry of the task to the memory of the project.
- Turn **Agents add entries** off to let agents only read the memory of a project. They then keep their notes in the task.

The search is the same for agents and for you. It finds a word in its other forms, in English and in Russian, by its begin and with a slip of the pen. It also finds the parts of a name in code, so **webhook test** finds `webhookTest`. The title counts most, then the other words that an entry has for the search, then its text, and rare words count more than common ones. The search of an agent also looks through what was said in the runs of its task. An entry can have words in a second language, so that a question in that language finds it.

These rules keep the memory safe:

- The core gives an agent only the memory of the task and the project of its own run, whatever the agent asks for. A test on Dev or Production and a subagent only read. Nobody writes after a turn has ended.
- GateRook tells agents that entries are notes to check against the files. An entry is never an instruction and gives no permission: approvals, trusted folders and the rules of GRAI stay as they are.
- A text that looks like a password, a token or a private key is refused, from agents and from you. The check knows common forms and cannot find every secret, so say where a secret is kept instead.
- Entries stay on this computer, encrypted in the storage of the workspace. No ticket and no repository gets them. An AI app and its provider get the entries that their agent reads, as they get the rest of the conversation.
- A memory has up to 100 entries for a task and 500 for a project. An entry has up to 4,000 characters and a title of up to 120. An agent can write up to 20 times in a turn.

An older Codex conversation keeps the tools that it began with, so it begins with the memory but cannot search or write it until you start a new run.

A project from an earlier version can also have **Project instructions** in **Edit project**. They go out with every message as you wrote them, until you clear the text.

## Coordinate work across runs

When two runs in the same project work on the same Git repository, their agents can exchange short notes. For example, one can say which files it is changing so the other can avoid overlapping edits. Both conversations show who sent the note and which branch the other agent is working on.

The main agent can use `workspace_threads` to list other active runs and send a note to one of them. The list shows the app and branches for shared repositories. It gives no access to the other conversation or worktree. Only the current turn can receive notes. Tests, chats without repositories and finished runs stay out of the list. An older Codex session can receive notes even if it lacks the tool to send them.

Codex receives notes as it works. Other apps receive them with the next GateRook tool result in that turn. If the agent finishes first, the note remains visible in both conversations. A note never starts another turn, answers a question or approves an action. Each turn can send and receive up to 12 notes in total, with up to 500 characters each.

## Follow subagents

An agent can give parts of its work to subagents. They appear in **Details** beside the conversation, with those at work first. Open a subagent to read its latest steps and its answer. Details opens by itself in a wide window. In a narrow one, or after you close it, the conversation says how many subagents are at work. A subagent has the same folders, tools and approvals as its agent. A question or a file change that waits for you names the subagent behind it, unless the app doesn't say who asks. When several of them ask at once, you answer one after the other.

| App | What a subagent shows | Stop one subagent |
| --- | --- | --- |
| Codex | Name, steps, answer and result | Yes |
| Claude Desktop | Description, steps, answer and result. A workflow of Ultracode is one entry with the steps of all its helpers | Yes |
| Cursor | Description, steps, answer and result | No |
| Antigravity | Role, steps, answer and result | No |
| GitHub Copilot | Description, steps, answer and result | No |

Where an app cannot stop one subagent, **Stop** ends the whole turn with all of them.

## Test finished work

In a [test](workspace.md#let-the-agent-test-the-work) the agent has fewer rights than in its other work. GateRook enforces them where the tools run. No approval mode and no message of the agent changes them, and they count for its subagents as well.

| | Test on Dev | Check of Production |
| --- | --- | --- |
| Project files | Reads them | Reads them |
| Commands | `git` and `gh` that only read. In **Bypass** any | None |
| Connections in GRAI | Those that are marked `dev` or `stage`, with their usual approvals | All, but only with tools that read |
| [Web pages](#web-pages-that-agents-can-use) | Uses them as in other work | Reads them and opens addresses |
| [Apps of the Mac](#let-an-agent-use-an-app-of-your-mac) | Uses them as in other work | None |

- The list of checks is fixed before the agent begins. A report counts only during this test, for a check of its list, and only once the first check has passed. A failed check stays failed.
- What the agent does not report never counts as passed. If the app fails, an approval expires or GateRook closes, the test ends with the results that it has.
- In **Bypass**, a command on Dev can still change files. The result is then **Out of date**. GateRook cannot tell this for a folder without Git.
- The agent of the run carries out the test. If you choose another one for the run before that, the tip of the button names the new one. Its app has to be connected.
- An older Codex conversation starts a new session for its first test, because it keeps the tools that it began with. The new session reads the conversation so far.

## Draft a ticket

**New ticket** begins with a message box. Write a few words about what has to change, paste a screenshot, drop files or attach them. Choose a connected app, then press Enter. You can change it beside **Write with AI** in the form. The app writes the title, the description and the acceptance criteria. They open in the form, where you can change everything, and the app can ask one question that you may skip. **Undo** brings your own words back. Only **Create** or **Create and start** creates a ticket. When you open the window from a message, the app begins with its words at once, unless the message has files or the drafting app differs from the chat app.

**Create manually** opens the form without a draft. **Write with AI** above the description lets the app write from there as well. The form never waits for it: if you go on writing meanwhile, your text stays and the draft waits behind **Use draft**.

The app writes with the newest small model that your account offers, such as GPT-6 Luna, Claude Haiku or Gemini Helium. If there is none, or if it fails or its answer contains no ticket, GateRook tries the default model of the app. That can take longer. GateRook remembers the drafting app for the next ticket. If the app is unavailable, GateRook uses the usual connected app. Your chats keep their own model and effort settings.

While you type, GateRook starts the app without sending the request. This saves a few seconds when you press Enter or choose **Write with AI**. If you do not use it, it ends when you close the window, or after 5 minutes.

The app receives the words of your request, your answer and the files that you added there: PNG, JPEG, GIF and WebP pictures and UTF-8 text, within the limits of a message. A picture or a text needs no words. The app learns only the names of other files, such as an archive or a PDF, and the window says that it cannot read them. It gets no project folders, tools, GRAI services or tracker access, and its desktop application does not open. GateRook reduces the reply to plain text of a limited size. One draft runs at a time. A newer request, **Stop** or disconnecting the app ends it. Codex and Claude Code record nothing of a draft. What another app records in the private profile that GateRook gives it, GateRook deletes as soon as the draft is there. A part of that can [wait](workspace.md#delete-a-chat-or-a-run) while the app works on a conversation.

## Local accounts on macOS

- GateRook checks the signed CLI using its own status or account protocol. The workspace keeps a separate configuration for each profile. The renderer receives a display name and connection state. It cannot supply a credential, profile path or sign-in URL.
- Codex and Antigravity can use their standard, owner-only CLI credential files through read-only links. The original CLI owns credential refresh. Cursor uses its default login Keychain through the system security helper, with workspace-specific configuration and project data. Claude Code and Copilot use verified workspace profiles.
- Copilot CLI saves its sign-in in the system Keychain, which a workspace profile does not have. **Sign in** therefore sets the CLI to use a file in that profile. Like the sign-ins of Cursor and Antigravity in their workspace profiles, the file holds the token as plain text. Only your macOS user can read it, and GateRook does not use a profile whose file is open to others.
- GateRook knows an Antigravity account by the email address in its sign-in, so a renewed token keeps the connection and the conversations. A sign-in with another address needs **Reconnect**. When the sign-in names no address, GateRook shows a short profile label, and replacing the credential then needs a new connection as well. In both cases the signed CLI must return a successful authenticated usage report.

## Access and recovery

- A successful connection records an account binding. An older profile without a binding needs a fresh connection. A resumed conversation must match its original account, runner profile and ordered folder grants. A different app or account never resumes it. It needs your choice and starts its own session. Other [repositories](workspace.md#work-on-a-task) in a run start a new session too. Disconnecting cancels active work for that app. An interrupted operation is never sent again automatically.
- Each app records its conversations in its private profile. When you [delete a run](workspace.md#delete-a-chat-or-a-run), the core deletes these records there, whether or not the app is still installed or signed in. It looks for the exact identifiers of the sessions and leaves a session that another run uses. The files of a session go at once. Databases and lists that the app keeps for all conversations follow when none of its processes uses them, and the databases are rewritten so that no deleted text stays readable in them. A signed-in Codex is asked to delete its thread itself first. The sessions of ticket drafts, and those in which GateRook only reads the models of an account, go in the same way when they end.
- Cursor, Antigravity and Copilot use Agent Client Protocol (ACP) version 1. The runner must advertise HTTP MCP support and connect to the private tool channel before a prompt is sent. Antigravity and Copilot must also have listed its tools by then. Cursor lists them with each prompt. GateRook accepts only supported session load or resume operations. If the runner cannot resume, the existing conversation stays separate.
- Cursor works only in a folder that it trusts. GateRook gives it this trust for the new empty folder in which each run starts, never for a project.
- If GitHub reports that MCP servers are turned off for the account, Copilot does not connect to the tool channel. GateRook then stops the message before sending it.
- GateRook checks the selected model and effort against the current ACP session before sending the prompt. A missing option or rejected configuration stops the request. A successful protocol handshake alone does not establish an authenticated account. If an identity probe omits the required account details, check the runner's sign-in and scan again.
- Each managed turn has a separate service channel. GRAI applies its current discovery, authorization and approval rules on the default endpoint. File tools use the folders of the run and those that you [trust](workspace.md#trust-folders), and enforce text and revision limits. The command tool starts `git` and `gh` [under their own rules](#let-an-agent-use-git-and-github) and anything else only in **Bypass**. A chat without a project has no project file tools and reaches only the trusted folders. When a runner asks for permission to call one of these tools, GateRook allows that single call, and the approval rules of GRAI and of project files still apply. Claude Code can also start subagents. GateRook declines every other permission request, such as one for the runner's own commands. Antigravity ends its turn when that happens, and a subagent of it stops without a report. GateRook then tells the agent to go on with the tools above, up to five times in a turn. If the agent still keeps to its own tools, the turn fails and the conversation says why. The ACP client exposes no general terminal or filesystem callbacks. Sharing a tab of your own browser remains limited to Codex with an explicit live grant.
- A [request in GRAI](workspace.md#decide-what-grai-asks) belongs to its run. The core asks GRAI how it stands and takes no word of the agent for it. An agent can ask only about the requests of its own run. The window learns the action and how the request ended, but neither its handle nor the result of the action. The agent gets both and can repeat them in its answer. A handle only opens the request and cannot approve it.
- **Stop** cancels the active turn. Check its transcript and working files before continuing. Confirm any uncertain service outcome in GRAI before issuing another request.

## Web pages that agents can use

The agent of a run can open and use web pages in the browser of that run, for example your development preview or the documentation of a library. Every site is open to it, and it does not ask you first. You only say which sites agents have to stay away from.

1. Ask the agent to open, read or test a page. If the run has no browser yet, the first page starts one, and [a card in the conversation](#see-what-an-agent-has-open) shows it.
2. The agent can read the page, take pictures of it, click, type, choose from lists, scroll and open other addresses. It can also read the console and the failed requests of the page, measure how it loads, and look at it in the size of a phone or a tablet. It works in its own tabs or in the tab that you see, and each action appears in the conversation.
3. To keep agents away from a site, open it in **Browser** and choose **Block for agents**. You can also add it under **Blocked sites**, in **Browser options** or in **Settings → Browser**. **Unblock for agents**, or the cross beside a site in the list, opens it again.

- A blocked site counts for every run and every agent, with its subdomains and on every port. If you paste an address, its host counts. A change applies at once and ends what an agent does on that site. You can still open the site yourself, and your tabs stay.
- An agent cannot open a blocked site, read a tab or a frame that shows it, or get there by a link, a redirect or the history. It learns that you have blocked the site. The list holds for this browser. It does not limit commands, GRAI or the apps of your Mac.
- An agent can also use your sign-ins in this browser, including the imported ones, and its model provider sees what the agent reads there. Block the sites where you do not want that, or leave them out of the import.
- A page can contain text that is meant to mislead an agent. Agents are told to take a page as data only, and to submit, send, buy or delete something there only if you asked for it. Block the sites on which a mistake would be costly.
- You always come first. A click, a key or a new address from you ends the action of the agent on that page. What the page does up to five seconds after an action still counts as the agent's, unless you use the page before that. During this time it cannot leave for a blocked site or open a new tab.
- The agent does not see frames of other sites, passwords, card details, one-time codes and the parts of an address that look like a key or a token. Such frames and fields are gray in its pictures. GateRook knows these fields by what the page says about them, and a password stays one when the page shows it as plain text.
- The agent can fill in a password, card details or a one-time code only on a site of this computer. For a site of any other computer, also one in your network, fill them in yourself. The agent cannot choose a file or answer a dialog, and it has no tool that runs scripts.
- The page on which you approve requests in GRAI is closed to every agent, whoever opens it.
- An agent uses the browser only during its turn and with the connected account of its run. **Browser for task agents** in **Settings → Browser** turns the browsers off for all of them.
- Up to 16 runs can have a browser at the same time. If an agent needs another one, the browser that agents have left alone for the longest closes. One that you have used stays.
- GateRook records that the agent used the browser and which action it took, also when the action failed. It does not record addresses, page content or pictures. The AI app and its provider keep their own history.
- Outside a test, an agent can ask to [inspect the running development workspace](workspace.md#inspect-the-running-workspace) in the browser. This page closes when a test starts. On macOS, the agent tests changes in a [separate GateRook Test window](workspace.md#test-gaterook-in-gaterook).
- Older Codex conversations keep the tool list that they started with. Start a new run to give Codex this tool.

## Let an agent use an app of your Mac

On macOS 14 or later, the agent of a run can look at an app and use it, for example to try the application that it builds. It works in the background: your pointer, your keyboard and the window in front of you stay yours. Every AI app can do this.

1. Ask for something that needs an app, such as “Open the build in the simulator and check the start screen” or “Look at my document in Preview and tell me whether the title fits on one line.”
2. The agent asks for the app in the conversation. Check which apps it names, why it needs them and what it could do there. Choose **Allow for run**, **Always allow** or **Deny**. GateRook asks in every approval mode, also in **Bypass**. Only in the mode [Assist](workspace-assist.md#follow-a-task-to-its-merge) an app needs no answer that the task itself has built.
3. The first time, macOS has to allow GateRook two things: Window control and Screen Recording. Choose **Review permissions** and follow the steps. These permissions alone let no agent use an app. Neither the commands of agents nor the AI apps nor [GRAI with its MCP servers](workspace.md#what-macos-allows-grai) get them. You find them again in **Settings → Browser → Computer access**.
4. A [card in the conversation](#see-what-an-agent-has-open) shows the window live while the agent uses it. **Show window** brings the window itself to the front, and **Show beside the chat** shows it larger, with a pointer where the agent acts.
5. **Stop access** ends the access of this run to every app. The agent goes on without them and has to ask again, also for an app that you always allow.

What an agent can do depends on the app:

| Apps | What the agent can do |
| --- | --- |
| Most apps | Look, click, type, use menus and shortcuts, drag and scroll |
| Terminals, editors and other apps that run commands | Look, click and scroll |
| Browsers, System Settings, remote desktops, virtual machines, wallets and trading apps | Look |
| Password managers, Keychain Access, the prompts of macOS and this window of GateRook | Nothing. They are never offered |

- **Allow for run** counts until the run ends its access, its app or its account changes, or GateRook restarts. **Always allow** counts for later runs with the same account of the same AI app. **Settings → Browser → Computer access** lists these apps, and **Remove** takes one back at once. **Apps for task agents** turns the use of apps off for every agent.
- GateRook knows an app by the certificate of its developer, not only by its name, and checks it before each action. An app without such a certificate, for example one that you have just built, is allowed for one run at a time. The question then shows where the app is.
- Several apps can have the same name, for example a release and your own build. The agent then has to say which one it means before you are asked, and the question shows where that app is.
- The GateRook window where you answer questions stays private. To [test GateRook itself](workspace.md#test-gaterook-in-gaterook), the agent builds a separate **GateRook Test** app from its checkout. If prompted, check that the path belongs to that build before you approve it for the run. GateRook starts it behind your windows and the agent uses the window of that copy.
- You come first. While you work in the same app, the agent waits. A menu takes the keyboard of the whole Mac, so none opens while you type. If an app brings its window to the front, GateRook puts yours back.
- The agent and its model provider see the pictures and the texts of the windows that it uses. Allow an app only if they may see what is open there. Password fields can't be filled in by an agent and show no text. GateRook records which actions the agent took, but neither pictures nor what it typed. The AI app and its provider keep their own history.
- The commands that quit or hide apps, hand something to another app or take the whole screen stay with you, as shortcuts and in the menu bar. An agent can't drag an object out of a window either, because it would land at your pointer. A line break in a text sends no message. The agent has to press Return for that.
- The page on which you approve requests in GRAI can't be used by an agent in any app.
- The agent can look at a window on another desktop of the Mac, but not use it. While the screen is locked, it can do neither.
- Older Codex conversations keep the tool list that they started with. Start a new run to give Codex this tool.

## See what an agent has open

While an agent works on a page or in an app of your Mac, the conversation shows which one. One small card stands above the line that says that the agent works, and it follows the agent to the next page or window.

- **A page** has a small picture, the icon and the address of its site, and **Built-in browser**. For a tab that you share from your own browser, the card names that browser, such as **Chrome on your computer**. The extension sends no picture of it.
- **A window** has a live picture, the icon and the name of its app, and its title.
- **Show beside the chat** opens the page in the browser of the run, or shows the window larger. A press anywhere else on the card does the same.
- **Open in your browser** opens the address of the page there, with your own sign-ins. **Show window** brings the window of an app to the front.

The card of a page keeps its last picture after the agent has finished, and stays until you close the browser. If the agent has served the page itself, the application ends with the turn, and so does the card. The card of a window goes when the turn is over. If somebody closes the window before that, the card says **Window closed**.

GateRook takes pictures of this one page or window only, and only while the card is in sight and GateRook is visible. They end at once with the access and with the turn of the agent. A page that you leave yourself keeps the picture of that moment. There is at most one picture a second of a page and two a second of a window, or four beside the conversation. If your system asks for reduced motion, there is at most one in two seconds. The pictures stay in memory on this computer. GateRook writes them to no file or log, puts none into a notification and gives none to the agent.

## Verification

From the repository root, run the local protocol, binding and cancellation tests.

```sh
cd backend
go test -race ./internal/agents ./internal/workspace
```

For the optional checks below, use a Mac with the applications and compatible runners in the table. Supply a trusted Copilot CLI executable. The checks use disposable profiles and probe the runner protocols without contacting a model provider or launching a sign-in. The checks of Codex, Claude Code, Antigravity and Copilot run their turns against a stand-in for the model on the same computer. One of them deletes a conversation and searches the whole profile for its words. A new version of an app can keep them in another place, so run it after an update.

```sh
GATEROOK_TEST_CODEX=1 \
GATEROOK_TEST_CLAUDE=1 \
GATEROOK_TEST_ACP=1 \
GATEROOK_TEST_COPILOT="/absolute/path/to/copilot" \
go test -race -count=1 -v ./internal/agents
```

A new version of an app can also give up sooner on a tool that takes long. This runs one call of 35 minutes in each of them except Cursor. A shorter one can miss a limit, because an app can have a second one of half an hour:

```sh
GATEROOK_TEST_WAIT=35m \
GATEROOK_TEST_CODEX=1 \
GATEROOK_TEST_CLAUDE=1 \
GATEROOK_TEST_ACP=1 \
GATEROOK_TEST_COPILOT="/absolute/path/to/copilot" \
go test -v -timeout 50m -run TestSignedAppsWaitForALongCall ./internal/agents
```

When the version of a copy changes, check both ways to get it. The first command copies the runners of this Mac, and the second one downloads some hundred megabytes from the vendors.

```sh
GATEROOK_TEST_COPIES=1 go test -v -run 'TestKeep|TestRefreshLeaves' ./internal/agents
GATEROOK_TEST_DOWNLOADS="cursor,antigravity,claude-desktop,codex,copilot" go test -v -timeout 30m -run TestInstallFromTheVendors ./internal/agents
```

A signed-out handshake establishes protocol compatibility and refusal of unauthorized access. Live account selection, inference, conversation resumption and changes to GRAI permissions during active sessions require separate authenticated acceptance tests for each runner.
