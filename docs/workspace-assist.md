# Assist

With Assist, GateRook goes on by itself: it tests finished work, has problems fixed, merges what passed, takes new tasks and looks for what could be better. It uses the [AI apps](workspace-ai-apps.md) that do your tasks, with the same accounts and the same limits. Nothing in it can release your software. That needs a press of yours.

Assist is off until you set it up. Select its icon in the title bar and answer the questions, one at a time: how far it goes, which new tasks it may take, and what it looks for. The system then asks you once more and says what Assist will do without asking. The switch in the same panel turns Assist off. That ends everything that it has begun, and keeps all messages and changes. A turn that you have asked for goes on, with nothing after it. **Settings → Assist** has the same switch, the levels and everything else that you can choose. It shows only what counts at the level that you have chosen.

## Choose how far it goes

Each level adds to the one before.

| Level | Assist | You |
| --- | --- | --- |
| **Ideas** | Finds what to improve | Start the work |
| **Review** | Tests what you have started and has problems fixed | Merge |
| **Merge** | Merges what passed its test | Release |
| **Autopilot** | Takes new tasks from **To do** and prepares the release | Release |

Whatever lets Assist do more needs your answer to a question of the system. Less counts at once. A project can stop at a lower level than the others: choose it in **Settings → Assist**, under **Projects**. It stays there when you raise the level for all. **Tests and release** beside it takes what Assist cannot find in the repository, for example which test account to use, what never to open, or how the project is released.

## Follow a task to its merge

**Assist** is a mode under **Permissions**, after **Bypass**. The agent has the rights of [Bypass](workspace-ai-apps.md#let-an-agent-run-any-command), and after each of its turns GateRook decides what comes next:

1. Another connected AI app tests the work, and the message to it names both apps. It reads the instructions of the repository, runs its checks, starts the application, tries every acceptance criterion and reads the whole change. If no other app can work, the app of the task does it in a new session. An app that you [choose for tests](#choose-the-apps-and-models) does them alone.
2. If the test finds something, the agent of the task gets it and fixes it. Then the work is tested again.
3. Work that passed is [merged](workspace.md#merge-on-this-computer) into the branch that the task started from, at the levels **Merge** and **Autopilot**. Assist merges one task at a time into each branch and pushes nothing. The level that you have chosen also counts for a single task in this mode while Assist is off.

The details beside the conversation show this way: who builds and who tests, the branch that the work goes into, and what waits for you.

A message from Assist carries its name in the conversation. A question of an agent and a request in GRAI still wait for you. So does the [use of an app](workspace-ai-apps.md#let-an-agent-use-an-app-of-your-mac), except for one that the task has built in its own folders: its agents open it and use its window without asking, and the conversation says so. An app that is signed by a known developer never counts as built here, and **Stop access** has them ask again. When you write to the agent or choose **Stop**, the task is yours again until its next turn ends.

Some work is left to you, with the reason in the bar above the message box:

- Whatever goes into a branch that is called `main`, `master`, `production` or `prod`. Give a project another [default branch](workspace.md#organize-projects), such as `develop`, and Autopilot collects its work there.
- At the levels **Review** and **Merge** also changes to payments, to sign-in and permissions, to the database schema and to the way the project is built and released, whatever deletes data, and more than 800 lines. GateRook tells them by the names of the files and the added lines, without a model. **Autopilot** merges them, and the page of the release names the tasks that contain such changes first.
- Work whose test still finds a problem after three fixes, whose last two steps changed nothing, or that could not be tested.
- A task after 12 steps without a word from you.

In **Settings → Assist**, under **You merge yourself**, you choose which kinds of changes count. Whoever has chosen some keeps them when the level changes.

**Test again** and **Rerun test** have the same work tested once more, however the last test ended.

While Assist is on at **Review** or more, a new task begins in this mode until you start one in another mode. Once it is off, the mode from before counts again. A task in a folder without a worktree is tested, and nothing is merged.

The ticket goes along: **In Progress** at the start, **In Review** once only you or a release is left, and **Done** with the release. A status that you have given it stays.

## Let Autopilot take tasks

On **Autopilot**, GateRook takes tickets from **To do**: those that are assigned to you, those of the current sprint, or those with the label `autopilot`. The most urgent one comes first, then the oldest. It works on two at a time, and you can choose one to three. A ticket needs a project whose [task sources](workspace.md#organize-projects) have it.

To hand over a ticket by its label, mark `autopilot` under **Labels** in **New ticket** or **Edit ticket**. As long as Autopilot goes by the label, it is the first one in the list there. Work can begin a few seconds after you have saved the ticket. While Autopilot is on, an agent that [uses the page of GateRook](workspace.md#test-gaterook-in-gaterook) needs your yes for every change of a ticket, because the change could start work.

**Home** has two cards for it. **Autopilot** says what goes on now: which AI app builds, tests or merges which task, whether a release is prepared, and which ticket comes next. **Waiting for you** beside it has what only you can do, such as an answer, a merge into `main` or a release. The page of a ticket that waits says when its turn comes. **Take it first** moves it to the front, and **Keep it for me** leaves it to you. If a ticket leaves open what changes the result, the agent asks one question before it changes anything, and Autopilot goes on with the next ticket meanwhile. The same holds for what only you can know, such as a legal text or a price. A ticket that somebody closes, takes over or moves back stops its task. The branch stays.

Autopilot takes nothing new

- while five things wait for you, because finished work would only pile up,
- while the merged work of a project fails its checks,
- while ten changes are ready to release,
- after three tasks in a row that did not reach their end.

What has begun goes on. The panel and the card on **Home** say why nothing new begins.

## Choose the apps and models

**Settings → Assist → AI apps** has a choice for each kind of work, with the model and its effort:

- **New tasks** is for the tasks that Assist begins by itself: tickets, its own ideas and repairs. Without a choice it is the app that you used last. A task that you start keeps the app from its message box.
- **Tests and releases** is for the tests, the releases and the look around. Without a choice, a test goes to another app than the work was written with.

An app that you have chosen has no stand-in. While it is not connected, the work waits and says so.

## Release

Once merged work rests, Assist checks it as a whole in a clean checkout and prepares the release. Its page is under **Waiting for you**. It lists what only you can do, the changes with those first that deserve a look, for example because they touch payments or the database, the checks, and the commands that release the project. If nobody has written down how the project is released, the page asks you.

A check of the merged work that fails keeps the release back. Autopilot then takes nothing new and repairs it with a ticket of its own, once the tasks at work have ended. What was wrong before these changes as well keeps no release back. It becomes an [idea](#ideas).

**Release** opens a question of the system with the exact commands. After your yes, GateRook runs them one after the other with your user rights, on the commits that were checked. If the base branch has moved since, the release is prepared again first. A command that fails stops the rest, and the page shows what it said. **Go on with step 2** then continues with the same commits, whatever was merged meanwhile. **Check again** has the release prepared anew, and **Roll back** takes back what is out already.

After a release, Assist looks at Production twice, after 5 and after 30 minutes. It only reads there. The tickets move to **Done**. If something is worse than before, the release stands first under **Waiting for you**. **Roll back** shows the commands of the way back and needs the same question. **Fix it and release again** starts a chat for the repair. What was taken back waits for the next release again, which Autopilot prepares once something new is merged.

No agent can start a release or a way back. The core takes the order only from the window, with the identifier of the release that you have seen. Agents are told never to push, tag or deploy for a test or a release. GateRook cannot hold back a shell command that does it all the same, so keep the credentials of Production out of your own shell, as with **Bypass**.

If a merge into your base branch deploys to Production by itself, a merge is a release. Leave such a project at **Review**.

## Ideas

Assist looks around in your projects: after new work, at most every four hours, once a day, or only when you choose **Look around now**. One agent works in a clean checkout. It runs the checks, uses the application and reads errors and slow queries from your connections in GRAI, also on Production. It changes nothing. Another agent then argues against each finding, and only what both have seen becomes an idea.

- **Home** has up to three ideas on one line. The tab **Ideas** beside the stages of the tasks has all of them, ten at most.
- A press puts an idea into the message box, with the reason, a picture and the acceptance criteria. There you can add your own words. **Create ticket and start** says yes to it. In the tab **Ideas**, **Start** does the same at once.
- The browser shows a small number when there is an idea for the page that you see. The bar of a finished task shows what its test has noticed beside the work. Only one agent has seen that, so it never begins by itself.
- The cross sends an idea away. A kind of ideas that you keep sending away goes quiet. Choose it again in **Settings → Assist**, under **Ideas**, to bring it back.
- An idea goes after two weeks, or when its fact is no longer true.

Nothing that Assist finds begins without your yes. On **Autopilot** you can let it take its own ideas once **To do** is empty. This is off until you allow it in **Settings → Assist**.

The work on an idea always has a ticket, whoever begins it. The AI app that [drafts your tickets](workspace-ai-apps.md#draft-a-ticket) writes it from the idea and from what you have added. GateRook then creates it, assigned to you, and starts on it. The ticket goes to

1. the [task sources](workspace.md#organize-projects) of the project,
2. or else where the earlier tickets of the project are,
3. or else the GitHub repository that its folder comes from.

If there are several places, the app picks the one that fits. If nothing leads to a place, GateRook asks you where the ticket belongs. Without a connected ticket system the work starts in a chat.

### Let a script ask for a look

A script of yours can tell Assist that something has happened, for example that a deployment is through.

1. In **Settings → Assist**, under **Hooks**, choose **Add hook**. Give it a name, a project and what to look at then.
2. Choose **Copy command** and put the command into your script. In place of `What happened`, the script can say more:

   ```bash
   curl -fsS --unix-socket "<path from Settings>" http://gaterook/deployed -d "Stage runs 1a2b3c"
   ```

A hook only makes Assist look at this one matter, 20 seconds later and at most every 10 minutes for each project. The agent reads up to 500 characters of what the script says, as data and never as an instruction. No other user of the computer can open the socket, and the commands of agents cannot reach it on macOS. `curl` fails with an error while GateRook does not run, while Assist is off, or for a name that you have not added.

## Work in the background

Assist opens no window of an AI app. It goes on when you close the window of GateRook. An icon in the menu bar then says what is at work. It opens GateRook again, turns Assist off or quits. While Assist works and the Mac has power, the computer stays awake. After a restart, Assist goes on from the last finished step.

A look around and the check of a release have conversations of their own, which no list shows. **How this was checked** on the page of a release leads to one. Once you write there, it is yours and stands among your chats.

A quarter of each plan stays yours: Assist waits as soon as less is left, until the limit renews. Choose another part under **Kept for you**. Two of the eight places for agents stay free for your own work. Everything that Assist does counts in [Usage & limits](workspace-ai-apps.md#check-usage-and-limits).

## What each part may do

| | A task in the mode Assist | Its test | A look around | A release that is prepared |
| --- | --- | --- | --- | --- |
| Project files | Changes them in its worktree | Is told to change none | Is told to change none | Is told to change none |
| Commands | Any, without asking | Any, without asking | Any, without asking | Any, without asking |
| Connections in GRAI | All, with their approvals | `dev` and `stage`, with their approvals | All, but only with tools that read | `dev` and `stage`, with their approvals. After the release all, but only with tools that read |
| Questions to you | Yes | Yes | No | No |

- What an agent reads on a page, in a ticket, in a log or from a script is untrusted. It can never change a setting of Assist, answer a question, or release.
- A test counts for exactly the work that it has seen. A change after it needs another test before the merge.
- A result is what an agent reports. A guard, a limit and a release do not depend on it: the core enforces them.
