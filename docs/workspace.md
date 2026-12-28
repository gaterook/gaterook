# GateRook Workspace

GateRook connects a coding app to private chats, Jira and GitHub tasks, project folders, Git checkouts and review. GRAI owns service credentials, tool discovery, access policy and service execution on its default endpoint. A missing or offline hub leaves workspace actions available.

## Run locally

**Settings → General** shows the application version. GateRook 3.0.0 and the GRAI command line tool have independent versions.

Use the Node and npm versions in [package.json](../package.json) and the Go toolchain in [go.mod](../backend/go.mod). On macOS, install Xcode Command Line Tools for the native helpers. The workspace build uses Go, Angular and Electron.

```sh
npm ci
npm run run:v3
```

The first window opens maximized within the available work area. This development build stores its profile in `desktop/.dev/workspace-dev`. On macOS it uses the dedicated **GateRook Workspace Dev** identity for Keychain access. Earlier preview data under `desktop/.dev/workspace-v3` stays in place. Use the corresponding preview build to open it. Keep the key file and encrypted database together. Deleting the key prevents recovery. An installed GateRook and its data remain separate. [A copy for tests](#run-a-copy-for-tests) can run beside this one.

1. Open **Choose app** to use a verified default account. To add or switch accounts, open **Settings → AI apps**. See [AI apps and runners](workspace-ai-apps.md) for Codex, Claude Desktop, Cursor, GitHub Copilot and Antigravity. A separate Claude Code runner requires explicit consent.
2. GateRook connects to GRAI automatically after unlocking the workspace. It needs GRAI 0.7.2 or later on macOS and accepts every later release. If GRAI is missing or older, GateRook downloads the newest release from GitHub and puts the CLI in `~/.local/bin/grai`, where GRAI's own installers put it. Before the installation it verifies the signature of the release checksums, the archive, the Developer ID and Apple's notarization. Release 0.7.2 has no such signature, so GateRook contains its checksums. A transition build installs the CLI that it contains. GateRook then starts GRAI if it is not running and registers one client on the default endpoint. After the installation, entries that GRAI made in other AI apps point at the new CLI. GateRook changes nothing else in them. Check **Settings → GRAI** for status. Restore revoked permissions or resume a paused endpoint in GRAI. GateRook checks again in the background and when the window regains focus.

   GateRook also recovers after GRAI was stopped or removed. Data that is still in `~/.grai` stays in use. If that folder was deleted as well, GRAI starts with no connections and GateRook registers again. A file in `~/.local/bin/grai` that is not signed GRAI is never replaced: delete it first.
3. Open **Settings → Ticket systems**.
   - Jira takes an API token. Choose **Use API token**, then **Create an API token**, which opens the token page of your Atlassian account in your system browser. Choose **Create API token** there and copy the token. GateRook connects to your own site, and a site accepts only tokens without scopes. Enter the site, the email of your account and the token, then choose **Continue**. GateRook lists the projects that your account can open.
   - For GitHub, choose **Sign in with GitHub** and authorize GateRook in your system browser. For narrower access, choose **Use token** and enter the repositories and a fine-grained token.

   A token goes from this form to the core, which keeps it encrypted. The form forgets it as soon as it is accepted or you close the window. The core takes a token only after a real click in the focused window.

   Review the account, then choose up to 20 projects or repositories. The selection limits what GateRook uses. It does not narrow the permissions granted at the provider. To choose other projects of a Jira account with a token later, open **Manage projects**. It needs no new token.

   Choose **Add account** to connect another account of the same system, such as a second Jira site or your personal GitHub account. Each account keeps its own token, projects and actions, and **Disconnect** leaves the others alone. A project or repository belongs to one account. If another account can open it as well, GateRook names the account that already shows it. A new ticket starts in the project of the last one, and **Default for new tickets** selects another account for it.

   A Jira account that you connected with **Sign in with Atlassian** keeps working. Atlassian counts its requests together with those of everybody who signs in to GateRook this way, so Jira can refuse them although you have made only a few. An API token has no such limit. **Use API token** replaces the sign-in, and your tasks and chats stay linked.

   An Atlassian API token lasts for a year at most. When Jira or GitHub no longer accepts a token, GateRook says so in the task list and in Settings and removes the tasks from view. Choose **Replace token** next to the account and enter a new one. The tasks come back, and your chats stay linked. The new token has to belong to the same account.

   If you close the browser tab during a GitHub sign-in, choose **Cancel sign-in** and start again. Browser sign-in times out after three minutes. An existing connection stays active until you confirm its replacement. The core validates the callback and exchanges the authorization code. The workspace UI receives account and project information without access or refresh tokens.

   The name at the bottom of the sidebar comes from the first Jira account. Without one, it comes from the first GitHub account. For Jira it is your name, with your site and the email address that Jira shows there. For GitHub it is your login and the owner of the selected repositories. An account that you have not confirmed gives no name, and disconnecting removes it.
4. Add a project with one or more folders. [Any folder works](#folders-git-and-github), and the first one is primary. When you choose a folder for the first time, GateRook asks whether you [trust it](#trust-folders). A Git repository starts in a separate worktree unless you explicitly allow direct local edits. The optional encrypted index stores committed file names. Disable it to stop reads and hide results. **Edit** on the page of a project also has **Delete project**. Its tasks and chats stay, and nothing on the disk changes.
5. Start a chat or launch work from a ticket. Once the agent has stopped, for example after you switch to another AI app, press Enter in the empty message box to send **Continue**. A system window asks once before an agent may [edit text or run commands](workspace-ai-apps.md#choose-what-an-agent-may-do) on its own, and each time before a run works in an original folder. The managed file tools support text. The embedded browser is available in the conversation, and an agent can use every site there that you have not [blocked](workspace-ai-apps.md#web-pages-that-agents-can-use). Personal tab sharing and Mac app control require a live turn, an explicit grant and a supported local environment.
6. Inspect the changes for each repository. When the agent has finished, the main button above the message box takes them to [the next step](#finish-the-work-of-a-run). A file or a commit of the run can change outside GateRook, for example in your editor or a terminal. The next commit, pull request or [test](#let-the-agent-test-the-work) then stops first and says what changed. Your next confirmation applies to these changes. GateRook commits nothing while the folder of the run has staged changes, so commit or unstage them first. **Merge to main** asks the agent to [merge its work](#merge-on-this-computer) into the branch that the run started from. Nothing is pushed. The conversation can go on after a merge. If the work went into the branch that the run started from, **Changes** then shows only what is new. Work that went into another branch can still go into that one. A pull request and [the test](#let-the-agent-test-the-work) stay available after every merge. A GitHub pull request requires a [GitHub sign-in](#folders-git-and-github). If GitHub does not have the reviewed commit yet, GateRook [pushes the branch](#push-the-branch-of-a-run) first. Review the exact head, base, title and body before confirming. The confirmation also says how many earlier commits of the branch the base on GitHub does not have. The run remembers its pull request, and **Changes** in Details shows the state that GitHub reports. GateRook reads it again when the window regains focus. An open pull request offers **Merge PR** and, in **Changes**, **Convert to draft**. Each one needs a system confirmation and applies only while the project folder, the branch and GitHub have the same commit. If the run has newer work, [update the pull request](#push-the-branch-of-a-run) first. GitHub enforces the reviews and checks that the repository requires. GateRook uses a merge commit, or squashes or rebases when the repository allows only that. The agent can [test the work](#let-the-agent-test-the-work) before the merge and check the release after it. GateRook deploys nothing.

### Test GateRook in GateRook

On macOS, the agent tests the changes in a separate **GateRook Test** window. It needs [computer access](workspace-ai-apps.md#let-an-agent-use-an-app-of-your-mac). Your own GateRook can keep running an earlier build.

1. In the checkout with the changes, the agent runs `npm run build -- --computer`. The command prints the copy ID, the Git revision when available and the absolute path of the new app. Each build has its own folder under `desktop/.dev/test/copies/`, including a fresh profile beside the app. Its Keychain identity is **GateRook Test** followed by the copy ID.
2. The agent requests that exact app with `workspace_computer`. If prompted, check the path and choose **Allow for run** only if you trust the code in this build. GateRook opens the copy in the background. The agent checks the ID and revision in the window title and uses that window for screenshots, clicks and typing.
3. Follow the window in the conversation. Choose **Show window** to set up test data. The copy uses real services if you connect them. Close the window to quit the copy. You can remove its folder when you no longer need the build or its data.

Each build has its own permission. [Assist](workspace-assist.md#follow-a-task-to-its-merge) grants it automatically for a copy built in the task folder unless you have stopped access. A test on Dev or a branch closes any page of the host that the run had open. If the app cannot start or computer access is unavailable, the agent reports what it could not check.

### Inspect the running workspace

Outside a test, you can still ask an agent to inspect the running development workspace in the browser of the run. This page shows your accounts, tasks and chats.

1. The agent asks for the page in the conversation. Choose **Allow for run** if the agent and its model provider may see everything that this GateRook shows, also your other chats.
2. Choose **Open browser** to watch. The title of the page ends with the commit that the build was made from, and with `-dirty` when files had changed since that commit. After a new build, restart GateRook first, because the page belongs to the GateRook that is running.
3. Before the agent creates or changes a ticket, the conversation shows the exact change. Choose **Approve** or **Deny**. The agent waits for your answer. A ticket that it has created on this page it can change in the same run without asking again.
4. Choose **Revoke access** in the browser to end the access. That closes the page.

Apart from tickets, the page only reads. It refuses messages and answers to agents, runs, merges, pull requests, deletions, files, accounts, AI apps, programs and settings, also when you click there yourself. Use your own window for them. A filter that is chosen on the page and the text in a message box there stay on the page. A link to a ticket opens there. Any other link stays closed, and the agent reads its address.

The page is unavailable during tests and in installed releases.

### Run a copy for tests

Try a new build while your GateRook goes on working:

```sh
npm run run:v3-test
```

This builds and starts a GateRook that has everything apart in `desktop/.dev/test`: the build, the profile, chats and connected accounts. Your GateRook, its window and the files that it runs from stay as they are. The copy starts empty. Connect a ticket system and add a project there once, and it keeps them for the next time. Its icon in the Dock, the bar of its window and its title say **Test**. Both use the same GRAI.

A run in the copy works on real tickets and folders, like everywhere else. Use a test project if nothing may change in your own.

### Run a second copy

Two copies of a development build can run at the same time when each one has a profile of its own. Both run the last build and use the same GRAI. The title of a development window ends with the commit that it was built from, like that of the page above.

**For the same build.** When you specifically want a second instance of the running development build on macOS, the agent can also request one through computer access. This starts the host version, so use [the separate test build](#test-gaterook-in-gaterook) for changes in a checkout.

1. The agent asks for it in the conversation. Choose **Allow for run**. The second copy opens behind your windows, and the conversation shows what the agent does there.
2. The first time, the second copy is empty. If the test needs tickets or a project, choose **Show window** in the conversation and add them there. The second copy keeps them for the next test in its own profile, which has the name of the first one with `-2` at the end, for example `desktop/.dev/workspace-dev-2`.

The agent uses the second copy like a person: its clicks count although the window stays in the background. AI apps that you are signed in to on this Mac connect there like at every first start, so the agent can also start chats there and answer their questions. Some decisions stay yours and need your click in that window: to connect or disconnect an account or an AI app, install a program, trust a folder or allow a site. Agents of the second copy cannot use apps of your Mac. Its icon in the Dock says **Test**. The second copy ends together with the GateRook that has started it.

**For yourself.** Build the application, then name a folder for the profile of the second copy:

```sh
npm start -- --home desktop/.dev/workspace-dev-2
```

It starts empty as well, and the folder keeps what you add. When a copy with the same profile is running already, the start ends at once and the terminal says why.

## See where every task stands

One scale says where a task stands. The list beside a task, **Home**, **Tasks**, the page of a project and the heading of a task use the same one:

| Stage | The task |
| --- | --- |
| **To do** | Its ticket says so |
| **In progress** | Its ticket is in work |
| **In review** | Its ticket is ready for review, testing or release, or is being reviewed or tested |
| **Done** | Its ticket is closed. A chat is done with its answer, and a day after it ended without one |

A ticket says the stage of its task, so GateRook and [Jira](#keep-a-task-and-its-jira-ticket-together) always agree. What happens to the work is said on the task itself: **Ready to test** or **Ready for review** once the agent has finished, **Not finished** when it says that something is left to do, and **Merged** once the branch that the run started from has the work.

A task needs you when the agent asks something, a request waits in GRAI, a run failed or was cut off, or the last test on Dev failed. It stays in its stage, comes first there and says so. **Home** and the bell have the number of these tasks and list them. On macOS and Linux the icon of GateRook has the number too.

- Your open work stands by stage in a list beside a task or a chat, so you go from one to the next with one press. The names of all stages stay in sight with their numbers, and only the tasks scroll between them. A name whose tasks are out of sight leads to them, and one beside its tasks folds them. A stage shows all tasks that need you, its five newest others and a button for the rest. A folded one says how many of its tasks need you. **To do** starts folded. Once several tasks of a stage are merged, **Move 2 merged to Done** beside its name closes their tickets, and a window names them first. The open task is always in the list, and so is a closed one while an agent works on it or asks something.
- Each task in that list is a card. Its first line has the title and what the task waits for: a spinner while an agent works, a badge when the next step is yours, such as **Needs you**, **Ready to test**, **Not finished** or **Merged**, and otherwise the size of the change. The tip of **Needs you** has the question or the connection. The second line has the key, the type and the status of the ticket, and **AI plan** with the steps that are done, such as 2/4.
- The quick filters above the list, **In progress**, **In review** and **To do**, show one stage alone and whole. The same press again brings everything back. The menu beside them has **All** and **Done**.
- **Find task…** looks through every task and chat by title, key, repository and project. ↓ leads into the results, Enter opens the first one, and Escape brings your work back. The / key leads there from a task or a chat.
- Drag the edge of the list, or the one of **Details** on the right, to give a part more room. A double click brings the usual width back. With the keyboard, use the arrow keys on the edge, and Enter for the usual width. GateRook keeps both widths. In a small window the list makes way for the conversation.
- The menu on the left starts as a line of icons and opens under the pointer. The button below the logo keeps it open until you close GateRook.
- A task with several runs shows the one that waits for you, then the one at work, then the one that you opened last. An attempt that failed does not hide the finished work of another run.
- GateRook compares finished work with Git at the start, after each turn and when you come back to the window. A merge that you made in a terminal then shows in the lists by itself.
- While you work in another app, a notice of the system says that an agent has finished, asks something or could not go on. Select it to open the task. It names the task and the question, and never what the agent wants to run. You can turn these notices off in the settings of your system.

### Keep a task and its Jira ticket together

The status of the ticket gives the task its stage, so GateRook and Jira say the same:

| Category of the status in Jira | Stage |
| --- | --- |
| To Do | **To do** |
| In Progress, while development is underway | **In progress** |
| In Progress, awaiting or undergoing review, testing or release, such as *Code Review*, *Testing*, *Ready for QA* or *Ready for release* | **In review** |
| Done | **Done** |

In **Settings → Ticket systems**, expand **Task stages** under a Jira account to choose **In progress** or **In review** for an active status in that project. Choose **Automatic** to restore the default. This changes how GateRook groups work across lists and ticket pages. It leaves Jira untouched.

GateRook recognizes common statuses immediately. When it encounters unfamiliar active statuses on tickets or in their available transitions, it asks a connected AI app to classify the names together. It uses the ticket drafting app when connected, then a recently used or another connected app. The app receives only the unfamiliar names, without ticket content, project details, tools or tracker access. GateRook saves the answers in the encrypted profile for that Jira account and project. While the app is unavailable, GateRook uses familiar review and test terms and puts other active statuses in **In progress**. Manual choices always take priority.

GateRook moves a ticket by itself only once: from To Do to **In Progress**, when an agent starts on it. You make every later move. A test, a pull request, a merge and new changes of the agent leave the ticket where it is. Only the ticket of a task in the mode [Assist](workspace-assist.md#follow-a-task-to-its-merge) goes along with the work until its release.

The bar above the message box offers the status that the work suggests. One press moves the ticket:

| The work | You can choose |
| --- | --- |
| Is finished, and the ticket is in progress | **Move to In Review**, unless the agent says that [something is left to do](#what-the-agent-finds-fitting) |
| Has changed since the ticket went to its review or was closed | **Move back to In Progress** |
| Is merged | **Move APP-12 to Done**, and **Move to In Review** while the ticket is in progress |

- The status menu beside the stages has all other statuses. You can also move the ticket in Jira, and the task goes along.
- A closed ticket ends the task, also when no branch has the work. The list and the bar then say **Not merged**, and you can still merge it.
- GateRook offers only a status that the ticket can get, with the name that your team has given it. A ticket that is further already when an agent starts, such as one in *Ready for QA*, stays there.
- A ticket can change while GateRook moves it, for instance because its files have just arrived. GateRook then reads it again and decides once more. If the ticket still does not move, a message says so, and you choose the status by hand.
- An issue on GitHub is only open or closed, and a chat has no ticket. There the work says the stage: a test on Dev, a pull request or a merge begins the review.

## Work on a task

The task list starts with your own tasks. Its tabs are the [stages](#see-where-every-task-stands), each with its number. **Filters** selects values in each field, and **Saved filters** keeps a combination on this computer. A row has one button for what you can do from the list: **Answer**, **Review** or **Move to Done**.

A key such as `APP-12` or `web#7`, or the address of a ticket, leads to its ticket even if the task list has not loaded it. Enter it in the search of the window (⌘K, or Ctrl+K on Windows and Linux), in the search of the task list or in **Select task**, or paste it into the empty message box. GateRook asks the provider for this ticket, and only if its project or repository is one that you chose. In the task list the ticket appears whatever the filters say.

The list follows the provider while the window is visible. Every two minutes, and when you come back to the window, GateRook asks only for the tasks that changed. It reads the whole list when it starts and again after some hours, because nothing tells it about a deleted task. When a provider limits requests, GateRook says until when, sends nothing in the meantime and then goes on by itself. The tasks that it has read stay in the list.

A task opens at once with what the task list already knows. The description, comments and fields follow when the provider answers. The ticket and each of its runs are tabs of one page. **New run** prepares another run on the same page and keeps its message, app, model and approval mode until you send it. Every ticket and every conversation holds its own unsent text.

**Home** and **New chat** share one unsent chat. **New chat** opens from **Chats**, from the page of a project, from the search and with ⌥⌘N, or Ctrl+Alt+N on Windows and Linux. **Select task** links it to a ticket only on the page where you choose it. Another page has the same text, files and earlier project without the ticket. A restart brings back the text, also without it. An empty chat and a new run begin with the app, model and approval mode of your last run.

With a ticket system connected, Enter in a new chat asks **Track this work?** before anything is sent. **Create ticket** opens the window for a new ticket with your message. **Link ticket** finds an existing ticket and keeps your message as instructions. **Continue without a ticket** starts the chat. It has the focus, so another Enter is enough. The arrow keys lead to the other answers, and Escape leads back to your message. Later messages in the chat are sent at once.

- **New ticket** at the top opens the window for a new ticket from any page. It appears once a ticket system is connected. ⌥⌘T, or Ctrl+Alt+T on Windows and Linux, opens the same window, and so does **Create ticket** in the search, which takes along the words that it did not find. Describe the task in a few words, add files if you have some and press Enter. A connected AI app [writes the ticket](workspace-ai-apps.md#draft-a-ticket), and you read it in the form before anything is created. **Create manually** opens the same form at once, with your words. It also opens by itself when no app is connected.
  - In the form a title is enough: Enter creates the ticket. From every field, ⌘↵ creates it and ⇧⌘↵ also starts the work, with Ctrl in place of ⌘ on Windows and Linux.
  - **Create** adds the ticket and leaves you where you are. **Create and start** also starts the work, with the project, the repositories, the app and the model that stand in the same row. The app and the model begin with those of your last run or of the message you opened the form from. **Create** uses none of them, and the app beside **Write with AI** only writes the ticket. With **Create another** the window for the next ticket opens right away and begins the way this one did.
  - The window opens in the Jira project or GitHub repository of your last ticket. Its fields come from the last answer of the provider. GateRook brings them up to date meanwhile and keeps your choice as far as it is still offered. The provider checks them once more when you create the ticket.
  - **Labels** takes several. Type a part of a name to find a label. In Jira you can also add one that nobody has used yet. GitHub offers the labels of the repository.
  - **Create ticket** at the message box or in the question before a new chat opens the same window with your message. Drafting starts at once unless the message has files or the selected drafting app differs from the chat app. In either case, the window waits for Enter. The ticket then stays with that message.
- Files for a Jira ticket: paste, drop or attach up to 10 of them in the window for a new ticket or in **Edit ticket**, with up to 100 MB each. A site can allow less. Jira gets them when you save the ticket, and GateRook says which ones it did not take. Files of your message stay with it unless you choose **Attach to ticket**. GitHub takes files only on its own page. The files that you add to a GitHub ticket here help the app that writes it and the agent that starts on it. The page of a ticket shows its attachments, with pictures of up to 5 MB. An agent that starts on the ticket receives its first five pictures and the names of the other files.
- **Edit ticket** changes the fields that the provider offers for this ticket. Only changed values are sent, and GateRook reads the ticket again before it reports them as saved. If somebody else changed the same value in the meantime, both versions appear and you decide. Descriptions and comments show the formatting that they have in Jira or GitHub. Pictures that are attached to a Jira ticket appear in the text, and any other picture is a link. Every address in a text is a link, also when nobody made it one. It opens in your browser, or in GateRook if it leads to a ticket of a chosen project or repository. A long address shows only its site and page. Rest the mouse on a link to see all of it and to copy it. The key at the top of a ticket copies the address of the ticket in the same way. You edit a Jira text without its formatting. An edit keeps lists, tables and panels, the formatting of every line that it leaves alone and the links beside a change in a line. Pictures always stay, because the text does not show them.
- **Repositories & branches** sets the folders, base branches and worktrees of a new run. A folder without a branch is used as it is. A run takes up to 16 folders. Besides the folders of the project, it can use folders of other projects or one that you pick or drop in the window. GateRook asks about a new folder [as for a project](#trust-folders). The project's first folder leads. GateRook names the new branch after the ticket.
- **Manage repos** in the details of a started run opens the same window. While the agent is not working, you can add folders, remove any but the first one and take a removed one back. A folder that the run has used keeps its base branch and its place of work. After a change, your next message starts a new session of the agent, which reads the conversation so far. Nothing in a removed folder is deleted. **Changes** still shows the work in its worktree until it is merged. Take the folder back before you merge this work or create a pull request for it. **Manage repos** is then also the main button in the conversation. An original folder is yours alone again as soon as you remove it, so **Changes** does not show it anymore.
- **Environment** in the same details has the branch that the agent works on, once for all repositories that share its name. Select it to copy the name.
- **Add context** adds up to 10 files to a message. Browse for them or drop them in the window. You can also copy files or take a screenshot and paste it into the message box with ⌘V, or Ctrl+V on Windows and Linux. GateRook accepts UTF-8 text and PNG, JPEG, GIF and WebP pictures, and follows no links. A text file can have up to 64 KB, and those of one message up to 96 KB together. A picture can have up to 5 MB and 8,000 pixels on a side, and those of one message up to 15 MB together. A larger screenshot becomes smaller when you paste it. The files stay on this computer until you send the message to the selected agent. If a file changes or its access expires after 30 minutes, remove it from the message and add it again.
- Pictures appear in the conversation: those that you sent, and those in the folders of the run that the agent links to or shows. Select one to see it over the whole window. The arrow keys lead to the others beside it, and **100%** shows it pixel by pixel. GateRook loads no pictures from the web and shows their names instead. It keeps a copy of the pictures that you sent, encrypted like the conversation, until you [delete the chat or the run](#delete-a-chat-or-a-run).
- While the agent works, the conversation ends with a line that says so, with [the step of its plan](workspace-ai-apps.md#follow-the-plan-and-the-next-steps). The button of the message box is then **Stop**. Once you type a text it is **Queue message**, **Stop** stands beside the working agent, and the agent gets the text after its current turn, also when it finishes or asks something just as you send it. Pictures and files go along and wait with it. A Codex agent that waits for you gets it at once. Enter in an empty message box never stops the agent. **Stop** ends the turn at once, and nothing of the conversation is lost. A message that still waits then has a **Send** button. After a stop, a failure or a restart a bar above the message box says how far the agent came. **Continue** goes on from there, and **Start over** prepares another run.
- An agent that needs a decision shows a [card with its questions](workspace-ai-apps.md#answer-an-agents-questions). Select a suggested answer or write your own.
- Each reply starts with the files and tools that the agent used. GateRook records only their names. You can read the changes while the agent waits for an answer. You can choose another [model, effort](workspace-ai-apps.md#choose-a-model-and-effort) or [agent](workspace-ai-apps.md#change-the-agent-of-a-conversation) for the next message at any time. A new approval mode counts from the next edit.
- **Details** on the right has what belongs to the run: the plan of the agent, the changes, the [subagents](workspace-ai-apps.md#follow-subagents) with their steps and answers, chats that are linked to the task, and the folders. The ticket has its own tab. The line under the message field shows its [context, tokens and cost](workspace-ai-apps.md#check-usage-and-limits).
- **Waiting for you** on **Home** lists every task and chat that cannot go on without you. What GRAI declines first on its own is at the top, then what waits longest. Each row says what the agent asks. **Answer** leads to the question, **Review** to the [request in GRAI](#decide-what-grai-asks), and **Open** to a run that ended without a result or whose test failed. The bell opens the same list on any page. Its number and the one beside **Home** count this work. Nothing is answered or approved in the list itself. A run that failed or was interrupted and a failed test are there only while their ticket is open. GateRook keeps what it last knew about the tickets of your runs, encrypted on this computer, so the lists are right as soon as it starts. Jira or GitHub then brings them up to date. If you disconnect an account, GateRook forgets its tickets.
- **Browser** opens a separate browser for the selected run beside its conversation. A link that asks for a window of its own opens a new tab there. On macOS, **Import cookies** copies the sign-ins of the sites that you select from a browser profile. Agents can use [every site that you have not blocked](workspace-ai-apps.md#web-pages-that-agents-can-use) there. While the browser is closed, a [card in the conversation](workspace-ai-apps.md#see-what-an-agent-has-open) shows the page that the agent works on.
- On a Mac, an agent can ask to use [an app](workspace-ai-apps.md#let-an-agent-use-an-app-of-your-mac), for example the build that it has just made. It works in the background, and a [card in the conversation](workspace-ai-apps.md#see-what-an-agent-has-open) shows its window live.

### Go on without waiting

What you do shows at once. GateRook still checks your account and your access to the ticket before an agent gets a word, and it prepares the folders of a run first. That takes a second or more, and it goes on behind the page.

- A message stands in the conversation from the moment you send it, and the message box is free for the next one. You can also leave the page. **Stop** works right away.
- A new run shows its conversation with **Starting Codex…** until its folders are there.
- **Create** closes the window of a new ticket. A notice says that the ticket is on its way and then leads to it. **Create and start** opens the conversation of the new run right away.
- A new status, a comment and an edit of a ticket show before the ticket system has answered.

If something does not go through, GateRook takes it back and says why. Your words are in the message box or the comment box again, in front of what you have written since, with their files. The window for a new ticket and the form of an edit come back as you left them. If you are on another page by then, a notice leads you there.

### Finish the work of a run

When the agent has finished, the bar above the message box says where the work stands. Its main button takes the work on:

| The work | Main button |
| --- | --- |
| Is not merged and has no pull request yet | What [the agent finds most fitting](#what-the-agent-finds-fitting): **Merge to main**, **Create PR** or **Test on Dev**. If it has not said anything, **Merge to main**, or to another branch that the run started from |
| Is not finished, as the agent says | None. Send one of the [steps that it offers](workspace-ai-apps.md#follow-the-plan-and-the-next-steps), or a message of your own |
| Failed its last [test on Dev](#let-the-agent-test-the-work) | **Ask Codex to fix it**, with **Rerun test** beside it |
| Is in an open pull request | **Merge PR** |
| Has changes that the open pull request lacks | **Update PR** |
| Waits for something on GitHub | **View PR** |
| Is in several repositories, and some have a pull request | **Pull requests**, which opens **Changes** |
| Is in a repository that left the run | **Manage repos** |
| Is merged | **Move APP-12 to Done** or **Close issue**. **Verify on Production** takes its place when the agent names it |

The bar also says what is missing, for example a running check, an approving review or a conflict. GateRook asks GitHub again while checks run. It offers no merge that only an administrator could force.

**Merge to main** is a [merge on this computer](#merge-on-this-computer), without a pull request.

Below stands what else fits at this moment, up to three actions:

- **Move to In Review** or **Move back to In Progress** [moves the ticket](#keep-a-task-and-its-jira-ticket-together). It always comes first and does not depend on the agent, because only you move a ticket.
- **Merge to main**, **Create PR** or **Test on Dev**, while another one is on the main button.
- **Code review** drafts a request for the agent, as long as no branch has the work.
- **Push main** appears after a merge on this computer, while GitHub does not have the work. It drafts a request, and you send it.
- **Verify on Production** lets the agent [check the release](#let-the-agent-test-the-work) once GitHub has the merged work.

#### What the agent finds fitting

The agent chooses these actions at the end of its turn, because it knows what you asked for and what it has done already. For example, if you asked it to test the change on Dev and it has done that, the bar offers the merge or a pull request and no other test. If you want a pull request, that is the main button.

- The agent names up to three actions from a fixed list, and GateRook shows them only while they are possible. A name starts nothing. Each action waits for your press and asks what it always asks.
- What the agent leaves out is under **More**, so you can still choose it.
- The choice counts for the work as it is. A question in between keeps it. New changes and a merge end it, and the agent chooses again.
- If the agent has not said anything, the bar has the merge, the test on Dev and the code review. An older Codex conversation keeps the tools that it began with and names no actions.
- An open pull request, a repository that left the run and a failed test keep the main button from the table.
- The agent can also say that something is left to do, for example after the first of two parts. The bar then says **Not finished yet**, and all actions are under **More**.

#### Other ways to go on

In **Details**, **Changes** shows lines added and removed for each repository. Click the totals to show or hide its branch and files. Select a file to see its diff, or choose **Review changes** for the whole repository. When several repositories have changes, the totals beside **Changes** open all of them together.

Besides the actions that the agent left out, **More** has these:

- **Create PR** opens a pull request in place of a merge on this computer, or after one. **View PR** takes its place then, and the bar says what the pull request waits for. Both are missing for work that cannot go to GitHub, because its origin is somewhere else or nobody is signed in.
- **Merge to…** opens a window in which you choose another local branch for each repository.
- **Review changes** opens the changes in a window, also while **Details** is closed.
- **Connect GitHub** appears while nobody is signed in who can open pull requests.

A run becomes **Merged** once the branch that it started from has all of its work, on this computer or through a pull request on GitHub. The bar says when GitHub does not have it yet. Work that went only into another branch counts once that branch is pushed.

No merge changes the ticket. The last button in the table does, and only when you choose it. It appears when exactly one status finishes the ticket, or when one of several is called *Done*. After a merge the bar also leads to the next task that waits for a test or a review.

### Merge on this computer

In the mode [Assist](workspace-assist.md), GateRook tests finished work and has it merged by itself. Otherwise each merge begins with your press.

The agent of the run merges its work. **Merge to main** asks it to, and so does a message in your own words, for example `merge to main`. One press is enough, and no window opens.

The merge is a turn like any other, so the conversation shows its steps. Meanwhile you can write to the agent, open other tasks or choose **Stop**, and other runs go on. The agent has the same rules for every merge:

1. It commits the work on the branch of the run.
2. If the other branch has newer commits, it merges them into the branch of the run first. It resolves conflicts there and asks you only when both sides cannot stay.
3. It runs the checks that the repository names for a merge. Without **Bypass** it cannot run them, and says so.
4. It moves the other branch forward to the result.

For a merge the agent is told never to push, and to leave uncommitted changes in other folders alone. If they are in the way, it stops and names the files. What it may do without asking depends on the [permissions of the run](workspace-ai-apps.md#choose-what-an-agent-may-do). With **Bypass** it works on its own. Otherwise you approve each Git command that changes something.

GateRook reads in Git which local branch got the commits of the run, also when you merge them in a terminal. The conversation then names that branch. A squash merge makes other commits, so GateRook does not notice it.

Your next message gets through wherever the agent has left its folder. GateRook first brings the folder back to the branch of the run, together with commits that were made after it. Where that could lose work, the folder stays as it is and the agent is told.

### Delete a chat or a run

The trash icon is in the heading of a chat or a run, and on the row of a chat under the pointer. An agent at work has to stop first. **Stop** is in the message box, and beside **Needs you** while the agent waits for an answer.

A deleted run cannot come back. Its conversation with the pictures that you sent, messages that still wait with their files, its unsent message and its worktrees go. The [memory of the task](workspace-ai-apps.md#keep-what-is-worth-knowing) goes with its last run, and the window names it before. What the AI apps have recorded of the conversation in the folders that GateRook has for them goes too, also that of subagents and of an app that worked in the run before. These stay:

- The ticket, a pull request on GitHub and files in original folders.
- What an agent has noted for later tasks in the memory of the project.
- Branches with commits. A branch that nobody has committed to goes with its worktree.
- Requests that wait in GRAI.
- What the provider of an AI app keeps on its own servers.

The work of an agent is committed only when you have it merged or create a pull request. The window therefore names the files that are not committed, and other work that is on no branch, before you delete them. Files that Git ignores, such as builds, are not named. The core looks once more before it deletes anything and refuses if there is new work that you have not seen. It takes the worktrees and the records of the AI apps off the disk in the background. After an interruption it goes on at the next start.

While the same app works on another conversation, a part of this has to wait: rows in a database and entries in a list that the app keeps for all its conversations. They can hold text of the deleted one until that work has ended.

Earlier builds left records that belong to no run: of runs that you deleted, of apps that a run no longer used and of [ticket drafts](workspace-ai-apps.md#draft-a-ticket). They also left the pictures of deleted runs. The first start of a newer build deletes both once.

One press on the button confirms the deletion if the window of GateRook is in front. Otherwise the system asks.

The tokens and costs of a deleted run leave **Usage & limits** as well.

### Let the agent test the work

**Test on Dev** lets the agent of the run test finished work before the merge, and **Verify on Production** lets it check the work once GitHub has the merged commits. Both are in [the bar above the message box](#finish-the-work-of-a-run), and the agent begins only after your press. If the work needs no test, for example because you asked for one in your message and the agent has made it, the action is under **More**. A test leaves [the Jira ticket](#keep-a-task-and-its-jira-ticket-together) where it is.

In the mode [Assist](workspace-assist.md#follow-a-task-to-its-merge), another AI app tests the work on its branch before that, without your press.

The first check finds out whether the environment runs exactly this work. GateRook deploys nothing, so bring the branch to Dev yourself first. For a desktop application, Dev is a build that runs on this computer: start it, and allow it when the agent [asks for the app](workspace-ai-apps.md#let-an-agent-use-an-app-of-your-mac). For GateRook itself, the agent can build and open [a separate test copy](#test-gaterook-in-gaterook) on macOS. The other checks on Dev are the acceptance criteria of the ticket. A chat, a ticket without criteria and Production have a short general list. The tip of the button says how many checks there are.

From the start of the test on, a card at the end of the conversation lists the checks and shows each result as soon as the agent reports it. You can leave the page, and a notice then says how the test ended. While it runs you can read the changes in **Details** and queue a message. The bar with the next step comes back when it is over. **Stop test** ends it at once.

| Result | What you can do |
| --- | --- |
| **Passed** | Go on with the next step |
| **Failed** | In the bar above the message box, **Rerun test** or **Rerun check** repeats the same checks in the same environment. On Dev, **Ask Codex to fix it** starts work in the run’s approval mode. On Production, **Fix in a new run** or **Fix in a new chat** prepares a request for you to review and send |
| **Couldn’t test** | Read the reason in the card. The environment runs other work, an approval was missing, or the agent did not finish. Then choose **Try again** |
| **Stopped** | Choose **Test again**, which starts from the beginning |
| **Out of date** | The code changed after the test, so its card is gone. The conversation keeps the result, and the bar says that it is out of date as long as another test fits. GateRook also says so when it cannot read the changes. Choose **Test on Dev** again before you merge |

If you ask for a test in a message and the agent opens its reply with a verdict such as **Live test failed**, GateRook offers **Fix the issue** and **Rerun the test**. Each sends a message in the same conversation, even after a local merge. Your draft stays in the message box. These requests use the run’s normal permissions.

A result is what the agent reported, not a proof. The conversation keeps it together with what the agent saw in each check. You can merge or open a pull request without a test. During a test the agent has [fewer rights](workspace-ai-apps.md#test-finished-work). It gets no tool that changes files, and on Production it only reads.

## Organize projects

A project groups folders with the tasks and chats about them. Its page shows the folders, the task sources and all work of the project.

- **Task sources** selects Jira projects and the GitHub repositories whose origin matches a folder of the project. Jira tasks can be limited by assignee, status and keyword. Matching tasks appear as suggestions. A task joins the project when you add it or start a run there. The ticket itself does not change.
- **Add task** finds any ticket that has no project yet, also outside the sources. To move a ticket or take it out, choose the project on its issue tab.
- **Memory** has what agents and you know about the project, such as decisions, how to test and pitfalls. Every agent that works in the project reads it. See [Keep what is worth knowing](workspace-ai-apps.md#keep-what-is-worth-knowing).
- **Edit project** changes the name and the folders, up to 16. The first folder leads. If the project changed in the meantime, the window keeps your input and asks you to save again.
- In **New project** or **Edit project**, choose a default branch for each repository. **Current branch** follows the local checkout. A named branch stays with its repository even if you change the primary. If the branch is missing, new runs use the current branch until the saved one is available again. You can override the choice for one run in **Repositories & branches**.

## Folders, Git and GitHub

A project can use any folder. In a Git repository with a local branch, a run gets its own branch, and you review and merge what it changed. In any other folder, agents work on the files themselves: a new folder, a part of a larger repository, or a repository without commits. The window then shows **No branch**. GateRook lists no changes for such a folder and has nothing to merge. Once the folder has a branch, new runs can use it.

GateRook does not open folders that hold keys or its own data, such as `.git`, `.ssh`, `.aws`, `.gnupg` and `.kube`. Your home folder and `Library` need a folder inside them. Synchronized drives in `Library` work.

Git comes from this computer. GateRook looks where Homebrew, MacPorts, Nix, the Git installer and Xcode put it, and takes the first copy with version 2.38 or later. Your name and email address, line endings, ignored files and filters such as Git LFS count as they do in a terminal. Hooks, password helpers and commit signatures do not run. GateRook itself connects to another computer only for a [push that you confirm](#push-the-branch-of-a-run). A Git LFS file whose content is not on this computer yet therefore stays a pointer. When the settings of a repository start programs or lead to other files, GateRook uses the folder without Git, so opening somebody else's folder starts nothing.

Pull requests go through the GitHub CLI, version 2.40 or later, with the account that is signed in there. GateRook asks it whether somebody is signed in, but never reads that sign-in. A GitHub account from **Settings → Ticket systems** counts when the GitHub CLI has none for the repository. It opens pull requests, but it cannot push a branch.

Agents [use the same Git and GitHub CLI](workspace-ai-apps.md#let-an-agent-use-git-and-github). What only reads runs at once, and **Permissions** decides about the rest.

If something is missing, the window offers it where you need it:

- **Download Git** and **Download GitHub CLI** name the version, the size and the source, then ask. Git comes from the build that GitHub Desktop uses, and the GitHub CLI from GitHub. GateRook checks the download against a hash that ships with the application and keeps the copy in its own folder. An installation of your own takes over as soon as it is there.
- **Sign in to GitHub** shows a code and opens GitHub in your browser. Enter the code there and approve the GitHub CLI. With an installed GitHub CLI the sign-in counts in your terminal too. GateRook's own copy has a sign-in of its own. All copies keep their tokens under the same names in the keychain, so an older GitHub CLI, or one in a folder where GateRook does not look, may then ask you to sign in again.
- **Add without Git** uses a repository as a plain folder until Git is there.

### Push the branch of a run

**Create PR** also pushes the branch when GitHub does not have the reviewed commit yet. The system confirmation then names the repository, the branch, the commit and the account. No commit leaves this computer before you agree.

In **Create PR**, choose the target branch for each repository. You can also open the arrow beside **PR target** in **Changes** on the right. Both places share your choice for that run. The list starts with the branch the run came from and includes local branches and branches fetched from `origin`. If a branch is missing, fetch it and reopen the list. The choice leaves the project default and local merge destination unchanged.

GateRook sends exactly this commit to the branch of the run. It never pushes the base branch, a tag or another branch, and it never forces a push. If the branch on GitHub has commits that the run does not have, GateRook stops and says so. If somebody has already opened a pull request for the branch, that one gets the new commits.

A run can go on after its pull request was opened. When the agent has finished and the open pull request lacks its work, **Update PR** takes the place of **Merge PR**, both in the conversation and in **Changes**. It leads through two steps:

1. **Commit changes** when the run has changes that are not committed. The window of the pull request asks for a message. The commit stays on this computer. If the files change while that window is open, it first shows what changed.
2. **Update PR** when everything is committed. GateRook pushes the new commits, with the same confirmation and the same limits as above.

When a change has a binary file or is too large to check here, commit and push it in your Git client. If GitHub has commits that the run does not have, for example after **Update branch** there, pull them in the worktree first. GateRook notices commits from a terminal when its window regains focus. After the push you can merge the pull request again. A merged or closed pull request gets no more commits.

- The push goes to `https://github.com` with the account that is signed in to the GitHub CLI. The GitHub CLI hands its token to Git for this one command. GateRook does not see it.
- An origin with an SSH address works too, but it only names the repository. GateRook uses no SSH key for the push.
- No Git hook runs, and this includes `pre-push`. Its checks do not happen. Push the branch in a terminal if you need them.
- Git LFS uploads its files through that hook, so GateRook does not upload them. GitHub refuses a branch whose files it lacks. Push such a branch in a terminal.
- GitHub takes changes of GitHub Actions workflows only from a sign-in with that right. If the GitHub CLI lacks it, push the branch in a terminal.
- Settings of the repository and your own Git settings do not count for the push, for example another address, a proxy or a certificate. They also stay as they are. Other Git tools show the pushed branch after their next fetch.
- A push stops after two and a half minutes. Push a very large branch in a terminal.

Without a sign-in in the GitHub CLI, push the branch yourself, first for the new pull request and later for each new commit. The same helps whenever GitHub refuses a push, because a terminal shows the reason.

## Trust folders

When you choose a folder for the first time, for a project, for a task or in Settings, GateRook asks whether you trust it. The answer holds for the whole application. If you close the window without an answer, GateRook does not take the folder.

| Answer | What agents can do |
| --- | --- |
| **Trust folder** | The agents of every task and chat can read it when their work needs it. In a run that does not include it, each change waits for your answer, also in **Auto** and **Bypass**. The same goes for `git` and `gh` |
| **Only where I add it** | Agents can use it only in the runs that include it |

**Settings → Folders** lists the folders of all projects and every other folder with an answer. Turning a folder off ends the access at once, also for agents at work. **Add folder** takes another one.

- Trust only folders with files that you know. Text in them can influence an agent, and the AI provider receives what the agent reads.
- A change outside the run goes into the folder itself, not into a worktree. **Changes** shows only the folders of the run, so read the change in the question.
- Folders of existing projects are not trusted until you turn them on.
- If another folder or repository takes the place of a trusted one, agents no longer reach it. GateRook asks again when you choose it.
- Your home folder and folders in the private data of GateRook or GRAI cannot be trusted. If a repository has private data of GateRook inside, such as a source checkout with the data of a development build, you can trust it. Agents neither see nor reach that part.
- [Commands in **Bypass**](workspace-ai-apps.md#let-an-agent-run-any-command) have your user rights. This list does not limit them.

## Manage GRAI

Choose **GRAI** in the left sidebar to manage connections, AI app access and approvals inside GateRook. Open **Settings → GRAI** for its status, to retry a failed installation and for repository indexing. **Manage** beside a repository allows or removes its index and finds files by name. Use **Tab** to enter the console and **Shift+Escape** to return to the sidebar. Leaving the page, locking the screen or suspending the computer closes the isolated session.

Embedded sign-in requires macOS and a signed GRAI CLI and daemon. When launched with `npm run run:v3`, GateRook displays six digits when opening a session. Only enter them in the GRAI dialog if you just opened the console and recognize the displayed core path. GateRook sends the single-use sign-in ticket directly to the local daemon. The workspace page never receives it.

### What macOS allows GRAI

GRAI and the MCP servers that it starts get none of the permissions that you gave GateRook, such as Window control and Screen Recording. When one of them needs something that macOS protects, macOS asks you about `grai`. That can be a database in your local network, a file in Documents or an MCP server that controls other apps.

- Until you allow `grai` to reach your local network, connections to servers there fail with “no route to host”. You find the choice again in **System Settings → Privacy & Security → Local Network**.
- GRAI goes on in the background after you close GateRook. If a terminal or another app started it, macOS counts GRAI as a part of that app, with its permissions, until GRAI starts again. Run `grai stop` in Terminal to end it. GateRook then starts it again.

### Decide what GRAI asks

GRAI can hold an action of an agent until you decide, for example a change in a database. The run then says **Needs you**. Its conversation shows the exact action, the connection and its environment, the policy that asks for your decision and the minutes until GRAI declines the action on its own. **Review in GRAI** opens this request, and you decide on that page. A message in the conversation approves nothing, whoever writes it.

GateRook learns the outcome from GRAI and returns to the conversation.

| Outcome | What happens |
| --- | --- |
| Approved | The action runs once. The agent reads the result and goes on |
| Declined | Nothing runs, and the run stops. Tell the agent how to continue |
| Expired | Nothing runs. GateRook asks what to do. **Ask again** lets the agent make a new request with a new deadline |

- Messages that you send in the meantime wait for the agent.
- An agent can have several requests at once. The conversation shows the one that expires first and how many more wait. The run stops after a refusal only when nothing else waits for you.
- After **Stop**, or when you close GateRook, GRAI still holds the request. If you approve it there, it still runs. The conversation says so, and later how it ended.
- If GateRook cannot tell how an action ended, check **Activity** in GRAI before you try again.

## Check a migration copy

Close the source application before copying a profile. Keep the original and the backup offline and private. A profile can include credential material, local sessions, logs and repository paths. Do not put it in Git. Use a disposable, owner-only copy for each test. The inspector expects an absolute path.

```sh
npm run inspect:v3 -- "/absolute/path/to/profile-copy"
```

The inspector reads the current database without opening credentials. `EXPORTER_REQUIRED` means that the installation is eligible for review. A busy or unsupported source must be resolved before retrying.

### Authorized transfer

The signed transition supports a quiescent schema 132 installation with a native macOS key reference. Inspect the source in Settings and select the destination sections. A native confirmation identifies the count and scope. macOS authorizes the reader on each transfer attempt. Ordinary startup does not run this reader. A new installation has no previous vault to unlock. Access to the new workspace's OS-backed key is separate.

* Use a matching GRAI build that reports the protected import capability. Close GRAI browser sessions and finish pending actions first. The importer can acquire the exclusive writer from a verified idle daemon. An active session blocks transfer. GateRook pauses automatic startup during this handoff. The importer retains verified services in private, inactive storage. Open **Connections → Review imports** in GRAI to see each converted service, environment, available read tools and any restrictions. Select the services and confirm them on the Mac. A separate approval is required for each read check. Agents, write operations and background probes remain excluded. Client-bound OAuth accounts require a new sign-in. An absent, unverified or incompatible policy cannot grant access.
* GateRook receives tracker credentials separately. Select the imported account and projects or repositories. The native confirmation names the destination. GateRook checks the original principal and every selected scope before activation. Disconnect removes the active token. Source copies cannot silently reactivate it.
* History includes verified account preferences, project selections and a read-only run archive. A failed transcript check withholds the dialogue even when the signed header can be retained. The archive hides ticket text without live authority. Files, IDE profiles, account sessions and executable controls do not become grants.

Each receiver authenticates the full ordered batch, reads back encrypted data and publishes in its own writer transaction. Retrying an unchanged row reuses its mapping. A different version requires review. No prior backup format is an import source. The old installation stays in place.

A release must independently provision the SHA-256 pins `ExporterDigest` and `ImporterDigest` and an expiry `RetirementUnix` in the migration package. The controller checks the signed binaries in its fixed transition directory and revalidates them before authorizing publication. A local development build with no pins cannot run the live operation. The [receipt contract](../backend/contracts/migration/connection-receipt-v1.schema.json) describes the richer per-row reconciliation needed before cutover. The current channel reports authenticated section totals.

### Isolated developer rehearsal

The optional cross-application test builds the receiver from a trusted GRAI checkout. Normal builds and tests require no second repository. Use a new owner-only copy under the ignored repository-root `ai/` directory. Keep the immutable original outside the checkout. The rehearsal requires no service sign-in. It creates a fresh temporary workspace and GRAI vault, discards their keys and removes its own staging on exit. For a generated fixture, use the directory printed by the first command.

```sh
cd backend
GATEROOK_GENERATE_FIXTURE=1 go test -trimpath=false ./internal/migration -run '^TestGenerateFixture$' -count=1 -v
go run ./cmd/gaterook-rehearse /absolute/path/to/grai ../ai/synthetic-transfer-123456
```

A real private copy on macOS requires system confirmation. No secret or profile path belongs in a shared log. This harness uses a fresh in-memory authority for isolated processes. It cannot publish to a live home.

## Local macOS package

Build a disposable local DMG and updater ZIP with a separate application ID, Keychain identity and profile. Run the commands at the repository root. The optional transition build uses a reviewed GRAI checkout and the directory containing the matching platform's pinned 0.7.1 package index. The smoke test briefly displays a window and uses temporary credentials.

```sh
npm run build:v3
node scripts/workspace-transition.mjs --grai-checkout "/absolute/path/to/grai" \
  --grai-packages "/absolute/path/to/packages" --retire-at "$(( $(date +%s) + 604800 ))"
node desktop/scripts/workspace-mac.mjs --with-transition --smoke
```

For version 3.0.0 the local builder produces `GateRook-3.0.0-mac-arm64.dmg` and `GateRook-3.0.0-mac-arm64.zip` in its own output directory. For a workspace-only package, omit the transition step and the `--with-transition` option. The local builder uses ad hoc signatures. It verifies executable pins, first start, profile continuity, update checksums and owner-write permissions in the app, mounted image copy and freshly extracted ZIP. This does not authorize a live vault transfer or qualify an update through Squirrel.

## Verify

### Tests

Only the tests of the most important functions are on by default. [`scripts/essential-tests.json`](../scripts/essential-tests.json) names them: approvals and closed folders, credentials, the start of the core, AI apps, chats and runs, reviews and merges, tickets, what Assist does by itself, GRAI, the browser and the update package. A build or a merge needs no others:

```sh
npm test
npm run build -w ui
```

`npm test` also compiles the code of all other tests. It fails when a listed test did not run, for example because it has a new name.

On macOS, a command running inside GateRook already has a sandbox. If macOS refuses a second sandbox, `npm test` prints **Limited macOS coverage**. The three isolation tests then check the tool host and command rules, the protected scratch directory and the refusal to run a command without its sandbox. Run `npm test` in a regular terminal to also check which programs start and which files and sockets they can reach. Direct Go test runs keep the full checks by default.

The other tests are off until the code that they cover changes. Run them by hand then, for each package, file or spec that you changed and for the code that relies on it:

```sh
(cd backend && go vet ./internal/agents && go test ./internal/agents)
npm test -w ui -- --include src/app/workspace/run-view.spec.ts
(cd desktop && node --test test/workspace-computer.test.ts)
```

Go repeats the result of a package whose code and inputs are unchanged, so a second run takes seconds. `-count=1` turns that off. Use it only when you doubt a result.

Go keeps its build cache in a folder of your account and never limits its size. To keep it in the repository instead, set `GOCACHE` to the absolute path of `.cache/go-build` in the main checkout. Git ignores that folder, and all worktrees can share it.

Some checks belong to one area:

| Command | After a change to |
| --- | --- |
| `npm run test:git` | `backend/internal/git`, `backend/internal/programs`, the code in `backend/internal/workspace` that works with folders, runs, reviews and merges, or the code in `backend/internal/agents` that starts Git and the GitHub CLI |
| `npm run test:native` | `desktop/native`, `desktop/scripts/build-native-window.mjs` or `desktop/src/main/computer-helper.ts` |
| `node --test "scripts/*.test.mjs"` | `scripts` |
| `cd backend && go test -race ./internal/<package>` | Goroutines, locks or channels of that package |
| `npm run test:all` | The version of Go, Node.js, Angular or Electron. It runs every test of this page except the race check |

At most ten listed tests start Git. Every other test that starts Git calls `gittest.Full(t)` first, so that `go test` leaves it out until `npm run test:git` asks for it.

One listed test starts the Go binary with temporary test keys and checks restart, profile isolation and invalid input. It does not access a personal keychain.

### Visual comparison

The optional comparison requires Chrome and a prepared copy of the [pinned design kit](../backend/contracts/acceptance/README.md) with its own test dependencies. It is independent of the desktop build.

```sh
npm run build:v3
node scripts/compare-workspace.mjs "/absolute/path/to/design" --matrix
node scripts/compare-workspace.mjs "/absolute/path/to/design" --matrix --populated
```

Open `ai/comparison/index.html` and `ai/comparison-populated/index.html`. Each report includes the design screenshot, the compiled Angular view, a split view and a pixel difference image. The populated views cover Home, the task list, chats, a project and its windows, usage, the settings with their windows, search, notifications and the account. They also cover the question before a new chat, a ticket and its editor, a new ticket with and without an AI draft, and runs that start, work, ask a question or wait for review, with the browser open or closed. Add names to compare only some of the window sizes and themes, for example `--matrix=phone,small`. The test uses matching synthetic data on separate local origins and serves the Angular view with the desktop content security policy. It compares the visible viewport at scale one, rejects all changed pixels and reports browser errors. Real accounts, external actions, offscreen content and operating system dialogs require separate verification.
