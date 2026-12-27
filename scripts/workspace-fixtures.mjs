// Every weekday on which a plan of the kit's samples starts again is still ahead.
const TUESDAY = new Date("2026-12-22T10:00:00");

// Visual tests only. Read the kit's public synthetic records on the reference
// origin and pass plain values to the app's simulated desktop API. Neither page
// reads the other page's output, layout, screenshots or styles.
const views = {
  "settings-populated": {
    route: "settings",
    ready: "[data-system] .studio-accounts li",
  },
  "tasks-populated": { route: "tasks", ready: "#work-list .studio-row" },
  "ticket-populated": {
    task: "PAY-311",
    tab: "issue",
    ready: "#comments-heading",
  },
  // A ticket with everything that the editor of Jira makes, and with a comment in every format of this app's own editor.
  "ticket-content-populated": {
    task: "WEB-97",
    tab: "issue",
    query: "description=jira",
    ready: ".studio-media-group img",
    height: 3000,
  },
  "ticket-comment-populated": {
    task: "WEB-97",
    tab: "issue",
    query: "comment=formatted",
    ready: ".studio-comment img",
    height: 1800,
  },
  // Nobody writes the ticket here without an AI app, so the window starts with its form.
  "new-ticket-populated": {
    route: "tasks",
    ready: "#work-list .studio-row",
    press: "New ticket",
    opens: "dialog[open] #ticket-properties .studio-property :enabled",
  },
  "edit-ticket-populated": {
    task: "PAY-311",
    tab: "issue",
    ready: "#comments-heading",
    press: "Edit ticket",
    opens: "#issue-panel #ticket-properties .studio-property :enabled",
  },
  // The remaining views need connected AI apps.
  "compose-ticket-populated": {
    route: "tasks",
    query: "",
    ready: "#work-list .studio-row",
    press: "New ticket",
    opens: "#ticket-request",
  },
  "ticket-models-populated": {
    route: "tasks",
    query: "",
    sample: true,
    ready: "#work-list .studio-row",
    press: "New ticket",
    opens: "#ticket-request",
    draftModels: true,
  },
  "manual-ticket-populated": {
    route: "tasks",
    query: "",
    ready: "#work-list .studio-row",
    press: "New ticket",
    click: "#ticket-manual",
    opens: "dialog[open] .gw-dialog__footer",
  },
  // Enter in a new chat asks about a ticket first.
  "ticket-choice-populated": {
    route: "home",
    query: "dialog=ticket-choice",
    ready: "#prompt",
    ask: "Fix order sync timeouts",
    project: "orders-service",
    enter: true,
    opens: "#launch-choice",
  },
  // An app writes the ticket from a message on the start page. The kit has a sample for each step.
  "draft-ticket-populated": {
    route: "home",
    query: "dialog=new-ticket&draft=writing",
    ready: "#prompt",
    ask: "Fix order sync timeouts",
    project: "orders-service",
    opens: "#ticket-drafting",
  },
  "clarify-ticket-populated": {
    route: "home",
    query: "dialog=new-ticket&draft=question",
    ready: "#prompt",
    ask: "Fix order sync timeouts",
    project: "orders-service",
    opens: "#ticket-answer",
  },
  "review-ticket-populated": {
    route: "home",
    query: "dialog=new-ticket&draft=ready",
    ready: "#prompt",
    ask: "Retry failed refund webhooks when the payment provider is unavailable. Stop after three retries and log the refund ID.",
    project: "payments",
    opens: "dialog[open] #ticket-properties .studio-property :enabled",
  },
  // The tracker never answers here.
  "ticket-loading-populated": {
    task: "PAY-311",
    tab: "issue",
    query: "task=loading",
    ready: ".studio-brief .studio-loading",
  },
  "new-run-populated": { task: "ORD-485", query: "", ready: "#prompt" },
  "saved-filters-populated": {
    route: "tasks",
    query: "",
    ready: "#work-list .studio-row",
    press: "Save or apply a filter",
    opens: "dialog[open] #task-choose",
  },
  "add-context-populated": {
    task: "ORD-485",
    query: "",
    ready: "#prompt",
    press: "Add context",
    opens: "dialog[open] #files",
  },
  "run-populated": { task: "PAY-318", query: "", ready: ".studio-answer" },
  "allow-site-populated": {
    task: "PAY-318",
    query: "browser=open",
    ready: ".studio-answer",
    press: "Allow agent access to https://dev.acme.example",
    opens: "dialog[open] .gw-btn--primary",
  },
  // The desktop draws the page itself, so the app leaves its place empty here.
  "browser-populated": {
    task: "PAY-318",
    query: "browser=open",
    ready: ".studio-answer",
  },
  // The app reads a profile only after its choice. The kit starts with the first one.
  "import-cookies-populated": {
    task: "PAY-318",
    query: "browser=open",
    ready: ".studio-answer",
    press: "Import cookies",
    opens: "#signin-profile",
    profile: "Chrome · Work",
  },
  "home-populated": {
    route: "home",
    query: "",
    ready: "#work-list .studio-row",
  },
  "new-populated": { route: "new", query: "", ready: ".studio-suggestions" },
  "models-populated": {
    route: "new",
    query: "",
    ready: ".studio-suggestions",
    press: /^Model and effort/,
    opens: ".studio-models:popover-open",
  },
  "effort-populated": {
    route: "new",
    query: "",
    ready: ".studio-suggestions",
    press: /^Model and effort/,
    opens: ".studio-models:popover-open",
    submenu: "Effort",
  },
  "more-models-populated": {
    route: "new",
    query: "",
    ready: ".studio-suggestions",
    press: /^Model and effort/,
    opens: ".studio-models:popover-open",
    submenu: "More models",
  },
  "chats-populated": {
    route: "chats",
    query: "",
    ready: "#work-list .studio-row",
  },
  "project-populated": {
    route: "project/orders-service",
    query: "",
    ready: "#work-list .studio-row",
  },
  "project-sources-populated": {
    route: "project/orders-service",
    query: "",
    ready: "#work-list .studio-row",
    press: "Manage task sources",
    opens: "dialog[open] #project-sources",
  },
  "add-task-populated": {
    route: "project/orders-service",
    query: "",
    ready: "#work-list .studio-row",
    press: "Add task",
    opens: "dialog[open] #match-count",
  },
  "edit-project-populated": {
    route: "project/orders-service",
    query: "",
    ready: "#work-list .studio-row",
    press: "Edit project and repositories",
    opens: "dialog[open] #repo-choose",
  },
  "new-project-populated": {
    route: "home",
    query: "",
    ready: "#work-list .studio-row",
    press: "New project",
    opens: "dialog[open] #repo-choose",
  },
  "usage-populated": {
    route: "usage",
    query: "",
    ready: ".studio-usage-row",
    now: TUESDAY,
  },
  "usage-runs-populated": {
    route: "usage/runs",
    query: "",
    ready: ".studio-usage-row",
    now: TUESDAY,
  },
  // The same window opens from the list and from the conversation.
  "usage-window-populated": {
    route: "usage/runs",
    query: "",
    ready: ".studio-usage-row",
    now: TUESDAY,
    press: /^Show the refund reason/,
    opens: "dialog[open] .studio-usage-windows",
  },
  "run-usage-populated": {
    task: "PAY-318",
    query: "",
    ready: ".studio-answer",
    now: TUESDAY,
    press: /^Run usage/,
    opens: "dialog[open] .studio-usage-windows",
  },
  // The kit's sample apps: some are connected, some have a second account.
  "apps-populated": {
    route: "settings/apps",
    query: "",
    ready: "[data-ai-app]",
    sample: true,
  },
  "folders-populated": {
    route: "settings/folders",
    query: "",
    ready: "#folder-list .gw-switch",
  },
  // A folder that the person chooses for the first time.
  "trust-folder-populated": {
    route: "home",
    query: "",
    ready: "#work-list .studio-row",
    press: "New project",
    opens: "dialog[open] #repo-choose",
    folder: "catalog",
  },
  "browser-settings-populated": {
    route: "settings/browser",
    query: "",
    ready: "#web-settings",
  },
  "grai-populated": {
    route: "settings/grai",
    query: "",
    ready: "#preferences .gw-status--success",
  },
  "index-populated": {
    route: "settings/grai",
    query: "",
    ready: "#preferences .gw-status--success",
    press: /^Manage/,
    opens: "dialog[open] .gw-kv",
  },
  "disconnect-populated": {
    route: "settings/apps",
    query: "",
    ready: "[data-ai-app]",
    sample: true,
    press: "Disconnect Codex",
    opens: "dialog[open] .gw-btn--primary",
  },
  "search-populated": {
    route: "home",
    query: "",
    ready: ".studio-row",
    click: "#workspace-search",
    opens: "dialog[open] [role=option]",
  },
  "search-results-populated": {
    route: "home",
    query: "",
    ready: ".studio-row",
    click: "#workspace-search",
    opens: "dialog[open] [role=option]",
    type: "refund",
  },
  // The key of a ticket that no list has, while the ticket system is asked for it.
  "search-lookup-populated": {
    route: "home",
    query: "find=loading",
    ready: ".studio-row",
    click: "#workspace-search",
    opens: "dialog[open] [role=option]",
    type: "PAY-188",
  },
  "notifications-populated": {
    route: "home",
    query: "",
    ready: ".studio-row",
    click: "[data-action=inbox]",
    opens: "dialog[open] .studio-waiting",
  },
  "account-populated": {
    route: "home",
    query: "",
    ready: ".studio-row",
    click: "[data-action=account]",
    opens: "dialog[open] .gw-kv",
  },
  "question-populated": { task: "PAY-311", query: "", ready: "#questions" },
  "questions-populated": { task: "PAY-318", query: "question=several", ready: "#questions" },
  // An answer to the first of several questions leads to the next one.
  "questions-next-populated": {
    task: "PAY-318",
    query: "question=several",
    ready: "#questions",
    click: ".studio-question li:first-child button",
    opens: '.studio-question .gw-btn:text-is("Back")',
  },
  "question-multiple-populated": { task: "PAY-318", query: "question=multiple", ready: "#questions" },
  // An agent asks for apps of the Mac, with and without the permissions of macOS, and then works in one.
  // Its buttons rest for a moment, so that no earlier press answers.
  "apps-populated": { task: "PAY-318", query: "question=apps&mac=on", ready: "#app-access button:enabled" },
  "apps-permission-populated": {
    task: "PAY-318",
    query: "question=apps",
    ready: "#app-access:has(.gw-alert) [data-app-answer]:enabled",
  },
  // Another app has the same name, so the question says where this one is.
  "app-twin-populated": { task: "PAY-318", query: "question=app-twin&mac=on", ready: "#app-access button:enabled" },
  "app-window-populated": { task: "PAY-318", query: "mac=on&app=open", ready: "#app-window img" },
  "app-beside-populated": {
    task: "PAY-318",
    query: "mac=on&app=open",
    ready: "#app-window img",
    click: '#app-window [aria-label="Show beside the chat"]',
    opens: "#web-pane img",
  },
  "request-populated": {
    task: "SUP-1182",
    query: "",
    ready: ".gw-approval-request",
  },
  "review-populated": { task: "ORD-482", query: "", ready: "#review-actions" },
  // Finished work whose pull request GitHub has already, in each state that it reports.
  ...Object.fromEntries(
    ["open", "behind", "waiting", "draft", "merged"].map((pull) => [
      "pull-" + pull + "-populated",
      {
        task: "PAY-311",
        query: "review=ready&pr=" + pull,
        ready: "#review-actions .gw-btn--primary",
        pull,
      },
    ]),
  ),
  "pulls-populated": {
    task: "ORD-482",
    query: "pr=open",
    ready: "#review-actions .gw-btn--primary",
    pull: "open",
  },
  // A test of finished work by its agent, in each state that it can be in.
  ...Object.fromEntries(
    ["running", "passed", "failed", "blocked", "stopped", "outdated"].map((state) => [
      "test-" + state + "-populated",
      { task: "ORD-482", query: "test=" + state, ready: ".studio-check" },
    ]),
  ),
  "check-failed-populated": {
    task: "PAY-311",
    query: "review=ready&pr=merged&test=failed",
    ready: ".studio-check",
    pull: "merged",
  },
};
export const populatedRoutes = Object.keys(views);
/** A long page needs a high window to show all of it. */
export const heightOf = (route) => views[route]?.height ?? 848;

const samplePicture = {
  type: "image/png",
  size: 137,
  data: "iVBORw0KGgoAAAANSUhEUgAAADAAAAAwCAIAAADYYG7QAAAAUElEQVR42u3XsQkAIAwEQHcVHNzKUjdwhBgQbQ6+/lyXpPQxw9S2wtzqKUBAQEBAQEnQy2EnPUBAQEBAQFmQbQ8EBAQE5C9zfgABAQEBfQVtRAsLLdEqwoIAAAAASUVORK5CYII=",
};
const sampleFiles = [
  { id: "file-1", name: "Screenshot.png", size: samplePicture.size, picture: true },
  { id: "file-2", name: "trace.zip", size: 120_034, ticketOnly: true },
];

// Provider reports for the kit's fictional workspace. All values are independent
// of the machine's account state. Input, output, cache reads and writes, the cost
// in USD cents, the context left, its size, and whether the cost is an estimate.
const usage = {
  "PAY-311": [162500, 12500, 97500, 16000, 274, 58000, 200000],
  "PAY-318": [48720, 4120, 34120, 3200, 38, 152000, 200000],
  "SUP-1182": [23700, 1780, 18500, null, 12, 176000, 200000, true],
  "ORD-482": [368400, 14600, 279400, null, 147, 118000, 200000, true],
  "ORD-482/2": [61400, 3900, 52000, 3200, 45, 139000, 200000],
  "WEB-97": [92230, 7350, null, null, 104, 20480, 256000],
  "ORD-470": [218840, 18200, 138710, 18000, 174, 72000, 200000],
  "WEB-99": [45300, 7100, 12300, 4000, 58, 146000, 200000],
  "PAY-305": [418100, 12400, 353500, null, 168, 129000, 200000, true],
  "web#412": [74900, 8900],
  trace: [46900, 4320, 25000, null, 27, 158000, 200000, true],
  tests: [48500, 3980, 16200, 4000, 42, 161000, 200000],
  webhook: [27300, 2010, 12800, null, 16, 173000, 200000, true],
};
// What each plan has left in five hours and in a week, and when it starts again.
const limits = {
  "Claude Desktop · Work": [
    [64, "in 2h 12m"],
    [42, "Fri, 09:00"],
  ],
  "Claude Desktop · Personal": [
    [12, "in 38m"],
    [71, "Mon, 14:00"],
  ],
  "Codex · Work": [
    [81, "in 3h 10m"],
    [56, "Sun, 18:00"],
  ],
  "Cursor · Work": [null, [24, "Thu, 12:00"]],
};

// What the agent says about its suggested answers. The kit keeps this apart from its records.
const answers = {
  "PAY-311": {
    recommended: "5 retries",
    descriptions: {
      "3 retries": "Flag the failure after 4 delivery attempts.",
      "5 retries": "Allow up to 6 delivery attempts before flagging a failure.",
    },
  },
};

// The answers about the kit's folders. The kit keeps them apart from its records.
const trusted = { "orders-service": true, payments: false, web: true };

// The order of the kit's recent work. The kit keeps this apart from its records.
const recent = [
  "PAY-311",
  "PAY-318",
  "web#412",
  "trace",
  "ORD-482",
  "SUP-1182",
  "WEB-97",
];

function snapshot({ usage: reports, limits, answers, ask, recent }) {
  const {
    issues,
    systems,
    assignees,
    member,
    chats,
    ticketPhase,
    pullTargets,
    outside,
  } = window.gwStudioData;
  const sprints = window.gwTaskWorkspaceSprints;
  const now = Date.now();
  function revision(age) {
    const minutes =
      (parseInt(age, 10) || 0) *
      (age.endsWith("d") ? 1440 : age.endsWith("h") ? 60 : 1);
    return new Date(now - minutes * 60000).toISOString();
  }
  function posted(time) {
    const [h, m] = time?.split(", ").pop().split(":").map(Number) ?? [];
    const date = new Date(now);
    if (Number.isInteger(h) && Number.isInteger(m)) date.setHours(h, m, 0, 0);
    return date.toISOString();
  }
  function reset(text) {
    const date = new Date(now);
    if (text.startsWith("in ")) {
      const [minutes, hours = 0] = text.match(/\d+/g).map(Number).reverse();
      date.setMinutes(date.getMinutes() + hours * 60 + minutes);
      return date.toISOString();
    }
    const [day, time] = text.split(", ");
    const days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
    const ahead = (days.indexOf(day) - date.getDay() + 7) % 7 || 7;
    date.setDate(date.getDate() + ahead);
    date.setHours(...time.split(":").map(Number), 0, 0);
    return date.toISOString();
  }
  const agentIDs = {
    "Claude Desktop": "claude-desktop",
    Codex: "codex",
    Antigravity: "antigravity",
    Cursor: "cursor",
    "GitHub Copilot": "copilot",
  };
  const picker = window.gwStudioPicker;
  const accounts = picker.apps.flatMap((app) =>
    app.accounts.map((key) => {
      const name = key.split(" · ")[1];
      const connected = picker.enabled(app.name, name);
      const [fiveHour, weekly] = ((connected && limits[key]) || []).map(
        (limit) =>
          limit
            ? { left: limit[0], reset: reset(limit[1]), checked: revision("now") }
            : undefined,
      );
      return {
        id: agentIDs[app.name] + "-" + name,
        agent: agentIDs[app.name],
        name,
        connected,
        limits: { fiveHour, weekly },
      };
    }),
  );
  const owner = member("alex-acme");
  const bindings = systems.map(({ name, scopes }) => {
    const jira = name === "Jira";
    return {
      id: name.toLowerCase(),
      provider: name.toLowerCase(),
      account: jira ? owner.name : owner.login,
      host: jira ? "acme.atlassian.net" : "github.com",
      method: "token",
      pending: false,
      checked: revision("2m"),
      scopes: scopes.map((s) => (jira ? s.key : s.name)),
      scopeNames: jira
        ? Object.fromEntries(scopes.map((s) => [s.key, s.name]))
        : {},
    };
  });
  const folder = (name) => "folder-" + name;
  const projects = window.gwStudioProjects.list.map(
    ({ id, name, repos, jira, github }) => ({
      id,
      name,
      folders: repos.map(folder),
      sources: [
        ...jira.keys.map((key) => "jira:" + key),
        ...github.map((repo) => "github:" + repo),
      ],
      assignee: member(jira.assignee ?? "").me ? "You" : jira.assignee || "",
      status: jira.status || "",
      keyword: jira.keyword || "",
      memory: "",
      revision: 1,
    }),
  );
  // The core lists only the folders of projects.
  const folders = Object.fromEntries(
    window.gwStudioProjects.list
      .flatMap(({ repos }) => repos)
      .map((name) => [folder(name), name]),
  );
  const assignments = {};
  // Every status can follow every other one here.
  const moves = (source) =>
    (source === "jira"
      ? [
          ["To do", "todo"],
          ["In progress", "active"],
          ["In review", "active"],
          ["Done", "done"],
        ]
      : [
          ["Open", "todo"],
          ["Closed", "done"],
        ]
    ).map(([name, phase], n) => ({ id: String(n + 1), name, phase }));
  const phaseOf = ({ status }) => {
    const phase = ticketPhase(status);
    return phase === "pending" ? "todo" : phase;
  };
  // Only a ticket from a project of the connection has an id.
  const linked = ({ key, relationship }) => {
    const known = issues.find((issue) => issue.key === key);
    const issue = known ?? outside.find((other) => other.key === key);
    return {
      ...(known ? { id: "jira." + key } : {}),
      ...{ key, relationship, title: issue.title, status: issue.status, phase: phaseOf(issue) },
      url: "https://acme.atlassian.net/browse/" + key,
    };
  };
  const rows = issues.map((i) => {
    const source = i.tracker.toLowerCase();
    const id = source + "." + i.key;
    const sprint = sprints[i.sprint];
    const { parent, children, links, pages } = i.related;
    const project =
      projects.find((p) => p.folders[0] === folder(i.repo)) ??
      projects.find((p) => p.sources.includes("jira:" + i.key.split("-")[0]));
    if (project && i.messages.length) assignments[id] = project.id;
    const criteria = i.criteria?.length
      ? "\nAcceptance criteria\n- " + i.criteria.join("\n- ")
      : "";
    return {
      id,
      source,
      key: i.key,
      revision: revision(i.ago),
      scope: source === "jira" ? i.scopeKey || i.key.split("-")[0] : i.project,
      title: i.title,
      project: i.project,
      description: i.description.join("\n") + criteria,
      status: i.status,
      phase: phaseOf(i),
      type: i.type,
      priority: i.priority,
      due: i.due,
      points: i.points,
      reporter: i.reporter,
      labels: i.labels,
      components: i.components,
      fixVersions: i.fixVersions,
      milestone: i.milestone,
      assignees: assignees(i)
        .filter((name) => name !== "Unassigned")
        .map((name) => (member(name).me ? "You" : name)),
      sprints: sprint
        ? [
            {
              id: Object.keys(sprints).indexOf(i.sprint) + 1,
              name: i.sprint,
              state: sprint.state,
              startDate: sprint.start,
              endDate: sprint.end,
            },
          ]
        : [],
      parent: parent && linked({ key: parent, relationship: "Parent" }),
      subtasks: children.map((key) => linked({ key })),
      issueLinks: links.map(linked),
      webLinks: pages,
      transitions: moves(source).filter(({ name }) => name !== i.status),
      comments: i.comments.map((comment, n) => ({
        id: String(n + 1),
        revision: posted(comment.time),
        author: comment.mine ? "You" : comment.author,
        body: comment.text ?? "",
        own: !!comment.mine,
        edited: false,
      })),
    };
  });
  // A patch with the kit's line counts. Its samples hold only the changed lines.
  function patch({ path, before, after, added, removed }) {
    const lines = (text, size, mark) =>
      Array.from(
        { length: size },
        (_, n) => mark + (text.split("\n")[n] ?? ""),
      );
    return [
      "diff --git a/" + path + " b/" + path,
      ...(before
        ? ["--- a/" + path, "+++ b/" + path]
        : ["new file mode 100644", "--- /dev/null", "+++ b/" + path]),
      `@@ -${removed ? 41 : 0},${removed} +${removed ? 41 : 1},${added} @@`,
      ...lines(before || "", removed, "-"),
      ...lines(after || "", added, "+"),
      "",
    ].join("\n");
  }
  // The app names the files an agent worked with. The kit writes its own summary of them.
  function steps({ activity }, files) {
    if (!activity) return undefined;
    const changed = /files? changed/.test(activity.label);
    return changed
      ? files.map(({ path }) => ({ kind: "changed", name: path }))
      : activity.lines.map((name) => ({ kind: "read", name }));
  }
  // The kit writes how long a helper works, and the app counts from its start.
  function helper({ title, state, time, steps, answer }, n) {
    return {
      id: "helper-" + n,
      title,
      state: state === "done" ? "finished" : state,
      started: new Date(now - (parseInt(time, 10) || 0) * 1000).toISOString(),
      steps: steps.map(({ text, code }) => ({
        kind: text === "Read" ? "read" : "used",
        name: code,
      })),
      answer,
    };
  }
  // The kit keeps its tests to itself, so this is what it shows of the one on screen.
  const card = document.querySelector(".studio-check");
  const { status: shown, check: place } = card?.dataset ?? {};
  const test = card &&
    shown !== "idle" && {
      environment: place === "prod" ? "Production" : "Dev",
      // The core knows how a test ended and whether the work has changed since.
      state: shown === "outdated" ? "passed" : shown,
      checks: Array.from(
        card.querySelectorAll(".studio-check-list .gw-text-small, .studio-bullets li"),
        (line) => {
          const result = line.previousElementSibling?.textContent.toLowerCase().slice(0, -1);
          return {
            title: line.firstChild.textContent,
            ...(["passed", "failed"].includes(result)
              ? { result, finding: line.querySelector(".gw-text-caption").textContent }
              : {}),
          };
        },
      ),
      ...(shown === "blocked"
        ? { why: card.querySelector(".gw-card__description").textContent }
        : {}),
      ...(shown === "running" ? {} : { ended: posted("14:31") }),
    };
  const threads = {};
  const changes = {};
  function run(i, n, ticket = "", more = false) {
    const report = reports[i.key + (more ? "/2" : "")] ?? [];
    const [input, output, cacheReads, cacheWrites, cents] = report;
    const [contextLeft, contextSize, estimated] = report.slice(5);
    const id = (ticket ? "run-" : "chat-") + n + (more ? "-more" : "");
    const agent = agentIDs[i.agent];
    const repos = i.repos?.length ? i.repos : [];
    const asked = i.question && { ...answers[i.key], ...i.question };
    const questions =
      asked &&
      [asked, ...(asked.more ?? [])].map((part, at) => ({
        id: "ask-" + n + "-" + at,
        title: [part.title, part.text].filter(Boolean).join("\n"),
        options: part.choices.map((choice) =>
          choice === part.recommended ? choice + " (Recommended)" : choice,
        ),
        multiple: part.multiple,
        details: part.choices.map((choice) => part.descriptions?.[choice]),
        by: part.by,
        ...(part.apps
          ? {
              options: ["Deny", "Allow for run", "Always allow"],
              reason: part.reason,
              // The app has a word for why the level is lower, and the kit the sentence that follows from it.
              apps: part.apps.map(({ name, level, note, unsigned, path }) => ({ name, level, unsigned, path, kind: note && "commands" })),
            }
          : {}),
      }));
    // What GRAI holds. The minutes last until the page is drawn.
    const held = i.request && {
      id: i.request.id,
      connection: i.request.connection,
      tool: i.request.tool,
      change: true,
      deadline: new Date(
        now + (parseInt(i.request.left, 10) + 0.75) * 60000,
      ).toISOString(),
    };
    const own = !more && test && location.hash === "#task/" + i.key && { ...test, agent };
    // The kit has the agent say how a test ended. In the app that is a line of GateRook.
    const last = own && !["running", "outdated"].includes(shown) && i.messages.at(-1);
    threads[id] = {
      messages: i.messages.map((m) => ({
        role: m.by === "you" ? "You" : agent,
        text: m.text,
        time: posted(m.time),
        ...(m === last
          ? { role: "Status", note: true, test: own }
          : { steps: steps(m, i.files ?? []) }),
      })),
      ...(own ? { tests: { [own.environment]: own }, outdated: shown === "outdated" } : {}),
      questions: questions ?? null,
      ...(held
        ? {
            request: {
              ...held,
              environment: i.request.env,
              endpoint: i.request.endpoint,
              policy: i.request.policy,
              language: i.request.language.toLowerCase(),
              text: i.request.action,
            },
            decisions: {},
          }
        : {}),
      plan: i.steps?.map(({ text, state }) => ({ text, state })) ?? null,
      next: more ? null : (i.next ?? null),
      subagents: more ? undefined : i.subagents?.map(helper),
      stoppable: ["claude-desktop", "codex"].includes(agent),
    };
    // The kit says "Done" of merged work and of a chat that has its answer. Its other states have the same names here.
    const status = i.stateLabel !== "Done" ? i.stateLabel : ticket ? "Merged" : "In review";
    const files = i.files ?? [];
    const total = (field) => files.reduce((sum, file) => sum + file[field], 0);
    const plan = i.steps ?? [];
    const at = plan.findIndex(({ state }) => state !== "done");
    changes[id] = {};
    for (const file of files) {
      const place = folder(file.repo || i.repo);
      changes[id][place] = (changes[id][place] ?? "") + patch(file);
    }
    return {
      id,
      title: ticket ? i.key + " · " + i.title : i.title,
      ticket,
      linked: "",
      project: ticket
        ? assignments[ticket] || ""
        : (projects.find((p) => p.id === i.repo)?.id ?? ""),
      agent,
      account: agent + "-" + i.account,
      messages: i.messages.length,
      checkouts: repos.map((name) => ({
        id: folder(name),
        name,
        base: pullTargets[name]?.base ?? "main",
        branch: i.branch,
        direct: false,
        merged: false,
      })),
      model: i.model || picker.defaults(i.agent, i.account).model,
      status,
      // What Git says about finished work, and how far the plan of other work is.
      ...(["In review", "Merged"].includes(status)
        ? {
            standing: {
              ...{ files: files.length, added: total("added"), removed: total("removed") },
              ...(status === "Merged" ? { into: ["main"] } : {}),
              failed: !!own && own.state === "failed" && own.environment === "Dev",
            },
          }
        : at < 0
          ? {}
          : { steps: { done: at, total: plan.length, now: plan[at].text } }),
      mode: "manual",
      effort: i.effort?.toLowerCase() || "",
      revision: 1,
      branch: i.branch || "",
      base: "main",
      repository: i.repo || "",
      tokens: input ? input + output : 0,
      ...(input
        ? { counts: { input, output, cacheReads, cacheWrites } }
        : {}),
      ...(contextSize ? { usage: { contextLeft, contextSize } } : {}),
      ...(cents ? { cost: { micros: cents * 10000, estimated } } : {}),
      updated: revision(i.ago),
      asked: revision((recent.indexOf(i.key) + 1 || 99) + "m"),
      ...(own
        ? {
            test: {
              ...{ environment: own.environment, state: own.state, ended: own.ended },
              done: own.checks.filter((c) => c.result).length,
              total: own.checks.length,
            },
          }
        : {}),
      ...(i.stateLabel === "Needs you"
        ? {
            waits: {
              since: revision(i.ago),
              question: asked?.title,
              request: held,
            },
          }
        : {}),
    };
  }
  // The core lists the runs in the order they were started. The kit's latest chat comes first.
  const runs = [
    ...chats.map((i, n) => run(i, n)).reverse(),
    ...issues.flatMap((i, n) =>
      i.messages.length
        ? [
            run(i, n, rows[n].id),
            ...(i.otherRuns ?? []).map((other) =>
              run(
                {
                  ...i,
                  question: undefined,
                  files: [],
                  ...other,
                  stateLabel: "Stopped",
                },
                n,
                rows[n].id,
                true,
              ),
            ),
          ]
        : [],
    ),
  ];
  // What the kit's agent makes of the request.
  const written = ask && window.gwStudioDraft.generate(ask);
  const open = ask && window.gwStudioDraft.clarify(ask);
  const proposal = written && {
    title: written.title,
    type: written.type,
    description: written.paragraphs.join("\n"),
    criteria: written.criteria,
    ...(open ? { question: open.question, options: open.suggestions } : {}),
  };
  // What each app offers. The first model is its default. Cursor names a variant by its settings.
  const newest = window.gwTaskWorkspaceModels;
  const others = window.gwTaskWorkspaceOtherModels;
  const catalog = (key) => [...newest[key], ...others[key]];
  const variants = window.gwTaskWorkspaceCursorVariants.flatMap((variant) =>
    [variant.standard, variant.fast].map((id) => [id, variant]),
  );
  return {
    draftModels: window.gwTaskWorkspaceDraftModels,
    models: {
      "claude-desktop": catalog("Claude Code · Personal"),
      codex: catalog("Codex · Work"),
      antigravity: ["Gemini Pro", "Gemini Helium", "Gemini Flash"],
      cursor: catalog("Cursor · Work"),
      copilot: ["Auto", "GPT-5", "Claude Sonnet", "Claude Haiku 5.5"],
    },
    // An app names only some of its variants.
    labels: Object.fromEntries(
      variants.flatMap(([id, { name }]) => (id ? [[id, name]] : [])),
    ),
    fast: window.gwTaskWorkspaceFastModels,
    ultra: window.gwTaskWorkspaceUltraModels,
    bindings,
    pulls: Object.fromEntries(
      Object.entries(pullTargets).map(([repo, { number }]) => [repo, number]),
    ),
    proposal,
    rows,
    systems,
    sprints,
    threads,
    changes,
    state: {
      started: true,
      capabilities: { browserAuth: true, simulated: true, serviceCount: 100 },
      identity: {
        name: owner.name,
        workspace: "Acme",
        account: "alex@acme.example",
      },
      runs,
      accounts,
      projects,
      assignments,
      folders,
      connected: {},
      drafts: {},
      indexed: {},
      migration: { present: false },
    },
  };
}

function install({
  samplePicture,
  pictures,
  bindings,
  pulls,
  proposal,
  rows,
  state,
  systems,
  sprints,
  threads,
  changes,
  connected,
  sample,
  waiting,
  writing,
  launch,
  profile,
  picked,
  trusted,
  models,
  draftModels,
  labels,
  fast,
  ultra,
  pulled,
  mac,
  used,
  paged,
}) {
  const options = (names) =>
    names.map((name, index) => ({ id: String(index + 1), name }));
  function fields(id, scope) {
    const people = options([
      state.identity.name,
      ...new Set(
        rows.flatMap((row) => row.assignees).filter((v) => v !== "You"),
      ),
    ]);
    if (id === "github")
      return {
        me: "1",
        assignees: people,
        labels: options(["bug", "enhancement", "mobile", "documentation"]),
        milestones: options(["October release", "November release"]),
        sprints: null,
      };
    const destination = systems
      .find((system) => system.name === "Jira")
      .scopes.find((d) => d.key === scope);
    return {
      me: "1",
      assignees: [
        people[0],
        { id: "unassigned", name: "Unassigned" },
        ...people.slice(1),
      ],
      types: options(["Task", "Bug", "Story"]),
      priorities: options(["Highest", "High", "Medium", "Low", "Lowest"]),
      sprints: Object.entries(sprints)
        .map(([name, sprint], index) => ({ id: index + 1, name, ...sprint }))
        .filter(
          (s) =>
            s.project === destination.name &&
            ["active", "future"].includes(s.state),
        ),
      components: options(destination.components),
      versions: options(["2.5.0", "2.6.0"]),
    };
  }
  /** The options of a ticket together with the ones it has now. */
  function chosen(issue) {
    const offered = fields(issue.source, issue.scope);
    const ids = (list, names) =>
      (list ?? []).filter((o) => names?.includes(o.name)).map((o) => o.id);
    const [first] = issue.sprints ?? [];
    const owners = issue.assignees.map((name) =>
      name === "You" ? state.identity.name : name,
    );
    return {
      ...offered,
      revision: issue.revision,
      current: {
        type: ids(offered.types, [issue.type])[0] ?? "",
        priority: ids(offered.priorities, [issue.priority])[0] ?? "",
        milestone: ids(offered.milestones, [issue.milestone])[0] ?? "",
        sprint: first ? String(first.id) : "",
        labels: ids(offered.labels, issue.labels),
        assignees: owners.length
          ? ids(offered.assignees, owners)
          : issue.source === "jira"
            ? ["unassigned"]
            : [],
        components: ids(offered.components, issue.components),
        versions: ids(offered.versions, issue.fixVersions),
      },
    };
  }
  const ok = (value) => async () => ({ value });
  const agents = [
    "Claude Desktop",
    "Codex",
    "Antigravity",
    "Cursor",
    "GitHub Copilot",
  ];
  const ids = ["claude-desktop", "codex", "antigravity", "cursor", "copilot"];
  // The same accounts and connections as in the kit's list of apps.
  const accounts = sample && {
    "claude-desktop": { account: "Personal", connected: true },
    codex: { account: "Work", connected: true, local: true },
    antigravity: { account: "Work", connected: false, local: true },
    cursor: { account: "Work", connected: true },
    copilot: { account: "Work", connected: false },
  };
  // Only an app that uses the account of this computer offers a separate sign-in.
  const row = (id, name) => {
    const app = { id, name, installed: true, runner: "1.0.0" };
    app.desktop = id !== "codex";
    const alternate = { ...app, ready: false, canSignIn: true };
    return { ...accounts[id], ...(accounts[id].local ? { alternate } : {}) };
  };
  if (connected) {
    state.connected = Object.fromEntries(
      ids.map((id) => [id, accounts ? accounts[id].connected : true]),
    );
    state.indexed = Object.fromEntries(
      Object.keys(state.folders).map((id) => [id, true]),
    );
    // The settings of the last chat, which a first run on a task starts with.
    state.drafts.launch = {
      text: "",
      ...launch,
      model: models[launch.agent][0],
      effort: "high",
      mode: "manual",
      ticket: "",
      revision: 1,
    };
  }
  const head = "0f3c9d2b7a6e4c1d8b5a90e2f7c3d6a1b4e8f905";
  // Actions change only these records. No repository and no GitHub account exists here.
  const requests = new Map();
  const part = ({ id, folder }) =>
    state.runs.find((r) => r.id === id).checkouts.find((c) => c.id === folder);
  const landed = (run, { id }) =>
    requests.get(run.id + "/" + id)?.landed === head;
  const alter = (change) => async (input) => {
    const key = input.id + "/" + input.folder;
    requests.set(key, { ...requests.get(key), ...change });
    // The sample has a GitHub account, so a run is over once GitHub has all of its work.
    const run = state.runs.find((r) => r.id === input.id);
    const left = run.checkouts.filter((c) => changes[run.id][c.id] && !landed(run, c));
    if (!left.length) run.status = "Merged";
    if (Object.keys(change).length) run.revision++;
    return { value: requests.get(key) };
  };
  const request = ({ base, branch, name }) => ({
    ...{ base, head: branch, headSHA: head, draft: false, method: "merge" },
    ...{ scope: "acme/" + name, account: "alex-acme", state: "open" },
    ...{ number: 0, pushable: true },
  });
  const address = (name) => ({
    number: pulls[name],
    url: `https://github.com/acme/${name}/pull/${pulls[name]}`,
  });
  const states = {
    open: {},
    behind: { headSHA: "b16af88ea5fb0c1d7e94a2f6358bd0471ce9a3f2" },
    waiting: { waits: ["checks"], running: 2 },
    draft: { draft: true },
    merged: { state: "merged", landed: head },
  };
  if (pulled) {
    const run = state.runs.find((r) => r.id === pulled.run);
    for (const c of run.checkouts) {
      c.pull = pulls[c.name];
      requests.set(run.id + "/" + c.id, {
        ...{ ...request(c), ...address(c.name) },
        ...{ title: run.title.split(" · ")[1], body: "" },
        ...states[pulled.state],
      });
    }
  }
  // The agent of the sample never reports anything, so its test and its fix go on until the person stops them.
  const report = async ({ id, environment = "Dev" }, change) => {
    const run = state.runs.find((r) => r.id === id);
    const thread = threads[id];
    const test = { ...thread.tests?.[environment], environment, agent: run.agent, ...change };
    thread.tests = { ...thread.tests, [environment]: test };
    thread.outdated = false;
    const works = test.state === "running" || test.fixing;
    Object.assign(run, {
      status: works ? "Running" : environment === "Dev" ? "In review" : "Merged",
      revision: run.revision + 1,
      test: {
        ...{ environment, state: test.state, fixing: test.fixing, ended: test.ended },
        done: test.checks.filter((c) => c.result).length,
        total: test.checks.length,
      },
    });
    return { value: true };
  };
  // The kit's list starts with everyone's tasks, and its next ticket goes to Payments.
  const preferences = new Map([
    ["tasksMine", false],
    ["newTicket", { account: "jira", scope: "PAY" }],
  ]);
  window.workspace = {
    "check.start": (input) => {
      const build = input.environment === "Dev" ? "Dev runs the reviewed" : "The release contains the merged";
      const checks = [build + " commits", ...input.checks].map((title) => ({ title }));
      return report(input, { state: "running", checks, ended: undefined, why: undefined });
    },
    "check.stop": (input) => {
      const { tests } = threads[input.id];
      const { environment } = Object.values(tests).find((test) => test.state === "running");
      const ended = new Date().toISOString();
      return report({ ...input, environment }, { state: "stopped", ended });
    },
    "check.fix": (input) => report(input, { fixing: true }),
    "run.merge": async ({ id }) => {
      const run = state.runs.find((r) => r.id === id);
      Object.assign(run, { status: "Running", revision: run.revision + 1 });
      return { value: run };
    },
    "run.next": async ({ id, label }) => {
      const run = state.runs.find((r) => r.id === id);
      Object.assign(run, { status: "Running", revision: run.revision + 1 });
      threads[id].messages.push({ role: "You", text: label, time: new Date().toISOString() });
      threads[id].next = null;
      return { value: run };
    },
    "runs.survey": ok(false),
    "pull.preview": async (input) => {
      const { id, folder, title, body, draft, update } = input;
      const key = id + "/" + folder;
      const now = update
        ? { ...requests.get(key), headSHA: head, push: true }
        : { ...request(part(input)), title, body, draft };
      requests.set(key, now);
      return { value: { preview: "sample", pull: now } };
    },
    "pull.create": async (input) => {
      const { name } = part(input);
      part(input).pull = pulls[name];
      return alter(address(name))(input);
    },
    "pull.read": alter({}),
    "pull.merge": alter({ state: "merged", landed: head }),
    "pull.draft": alter({ draft: true }),
    "run.checkouts.set": async ({ id, checkouts }) => {
      const at = state.runs.findIndex((r) => r.id === id);
      const run = state.runs[at];
      const had = [...run.checkouts, ...(run.removed ?? [])];
      const taken = ({ id, base, direct }) => ({
        ...{ id, name: state.folders[id], base, direct, merged: false },
        branch: direct ? base : run.branch,
      });
      state.runs[at] = {
        ...run,
        checkouts: checkouts.map((row) => had.find((c) => c.id === row.id) ?? taken(row)),
        removed: had.filter((c) => !checkouts.some((row) => row.id === c.id)),
        revision: run.revision + 1,
      };
      return { value: state.runs[at] };
    },
    // The desktop hands over a copy too.
    "workspace.snapshot": async () => ({ value: structuredClone(state) }),
    "usage.refresh": ok(true),
    "run.items": async ({ id }) => ({
      value: structuredClone({ run: state.runs.find((r) => r.id === id), ...threads[id] }),
    }),
    "review.diff": async ({ id, folder }) => {
      const run = state.runs.find((r) => r.id === id);
      if (run.status === "Running" && run.test?.state !== "running")
        return { error: "BUSY" };
      const patches = changes[id];
      const diff = (of) => ({
        digest: of,
        patch: patches[of] ?? "",
        truncated: false,
      });
      const away = (run.removed ?? []).filter((c) => !c.direct && patches[c.id] && !c.merged);
      const all = [...run.checkouts, ...away.map((c) => ({ ...c, removed: true }))];
      const others = all.filter((c) => c.id !== folder && patches[c.id]);
      return {
        value: {
          checkouts: all.map((c) => ({
            ...c,
            head,
            changed: !!patches[c.id],
            // An agent commits its work with a merge or a pull request.
            dirty: !!patches[c.id] && !pulled && run.status !== "Merged",
            github: true,
            landed: landed(run, c),
            done: landed(run, c),
          })),
          branch: run.branch,
          head,
          dirty: false,
          diff: diff(folder),
          others: Object.fromEntries(others.map((c) => [c.id, diff(c.id)])),
          tested: threads[id].outdated ? [] : Object.keys(threads[id].tests ?? {}),
        },
      };
    },
    "repository.branches": async ({ id }) => {
      const used = state.runs.flatMap((r) => r.checkouts ?? []);
      const base = used.find((c) => c.id === id)?.base ?? "main";
      return {
        value: {
          branch: base,
          head,
          branches: [base, "develop"],
          heads: { [base]: head, develop: head },
          dirty: false,
        },
      };
    },
    "repository.origins": async ({ ids }) => ({
      value: Object.fromEntries(
        ids.map((id) => [id, "acme/" + id.slice("folder-".length)]),
      ),
    }),
    "repository.pick": ok({ id: "folder-" + picked, name: picked }),
    // A browser does not tell the kit where a chosen folder is.
    "repository.folders": async ({ ids = Object.keys(state.folders) }) => ({
      value: ids
        .map((id) => {
          const name = state.folders[id] ?? picked;
          return {
            id,
            name,
            place: name in trusted ? "~/Projects/" + name : name,
            trusted: trusted[name],
            projects: state.projects
              .filter((p) => p.folders.includes(id))
              .map((p) => p.name),
          };
        })
        .sort((a, b) => a.name.localeCompare(b.name)),
    }),
    // Nothing leaves the page here, so the files are samples.
    "context.pick": async ({ files, ticket }) => ({
      value: {
        files: [
          ...files.map((id) => sampleFiles.find((f) => f.id === id)),
          ...sampleFiles.filter((f) => !files.includes(f.id)),
        ].filter((f) => f && (ticket || !f.ticketOnly)),
        refused: [],
      },
    }),
    "context.picture": ok(samplePicture),
    "issue.picture": async ({ file }) => ({ value: pictures[file] ?? samplePicture }),
    "issue.attach": ok([]),
    "draft.save": async ({ revision = 0 }) => ({ value: revision + 1 }),
    "issue.workProject.set": async ({ ticket, project }) => {
      if (project) state.assignments[ticket] = project;
      else delete state.assignments[ticket];
      return { value: null };
    },
    "agent.list": ok(
      agents.map((name, i) => ({
        name,
        id: ids[i],
        installed: !!connected,
        ready: !!connected,
        ...(connected
          ? {
              connected: true,
              desktop: ids[i] !== "codex",
              runner: "1.0.0",
              account: "Personal",
              models: models[ids[i]],
              draftModels: draftModels[name],
              modelLabels: labels,
              defaultModel: models[ids[i]][0],
              fastModels: models[ids[i]].filter((m) => fast.includes(m)),
              ultraModels: models[ids[i]].filter((m) => ultra.includes(m)),
              efforts: ["low", "medium", "high"],
              modelsCheckedAt: Date.now(),
            }
          : {}),
        ...(accounts ? row(ids[i], name) : {}),
      })),
    ),
    "preferences.get": async ({ id }) => ({ value: preferences.get(id) ?? null }),
    "preferences.save": async ({ id, value }) => {
      preferences.set(id, value);
      return { value: true };
    },
    "integration.status": ok(bindings),
    "issue.list": async ({ id }) => ({
      value: { issues: rows.filter((i) => i.source === id), partial: false },
    }),
    "issue.resolve": () => new Promise(() => {}),
    "issue.get": ({ id }) =>
      waiting
        ? new Promise(() => {})
        : Promise.resolve({ value: rows.find((i) => i.id === id) }),
    "issue.transition": async ({ id, status }) => {
      const issue = rows.find((row) => row.id === id);
      const { name, phase } = issue.transitions.find((t) => t.id === status);
      const before = { id: "before", name: issue.status, phase: issue.phase };
      Object.assign(issue, {
        ...{ status: name, phase, revision: issue.revision + "+" },
        transitions: issue.transitions.map((t) => (t.id === status ? before : t)),
      });
      return { value: structuredClone(issue) };
    },
    "issue.fields": async ({ id, scope }) => {
      const issue = rows.find((i) => i.id === id);
      return { value: issue ? chosen(issue) : fields(id, scope) };
    },
    "issue.draft": writing ? () => new Promise(() => {}) : ok(proposal),
    "issue.draft.cancel": ok(true),
    "issue.draft.prepare": ok(true),
    "issue.create": async ({ id, scope, title, description, sprint }) => {
      if (!bindings.some((b) => b.id === id && b.scopes.includes(scope)))
        return { error: "DENIED" };
      const key =
        (id === "jira" ? scope + "-" : scope.split("/").at(-1) + "#") +
        (rows.length + 1);
      const planned = fields(id, scope).sprints?.find(
        (s) => String(s.id) === sprint,
      );
      const value = {
        id: id + "." + key,
        source: id,
        scope,
        key,
        title,
        description,
        revision: new Date().toISOString(),
        phase: "todo",
        status: "To do",
        type: "Task",
        assignees: [],
        sprints: planned ? [planned] : [],
      };
      rows.unshift(value);
      return { value };
    },
    "services.status": ok(
      connected
        ? { state: "ready", version: "0.7.1", count: 6, message: "" }
        : {
            state: "missing",
            count: 0,
            message:
              "Installation failed. Check your connection and try again. You can still use chat.",
          },
    ),
  };
  const browser = {
    capabilities: { tabPairing: true, sampleData: true },
    enabled: true,
    sites: [],
    excluded: [],
    profiles: profile
      ? [
          {
            id: "profile",
            browser: profile.split(" · ")[0],
            profile: profile.split(" · ")[1],
          },
        ]
      : [],
    unavailable: null,
  };
  // One run has a page open. No run asks for access to this computer.
  const page = (title, address) => ({
    current: "tab",
    imported: "",
    tabs: [{ id: "tab", title }],
    address,
    failed: false,
    loading: false,
    back: false,
    forward: false,
    selecting: false,
    sites: [],
  });
  const opened = state.runs.find((r) => r.title.startsWith("PAY-318"))?.id;
  const pages = new Map([
    [
      opened,
      page("Refund RF-2048", "https://dev.acme.example/refunds/RF-2048"),
    ],
  ]);
  // The cookies and storage items of each site in the sample profile of the kit.
  const signins = {
    "dev.acme.example": [8, 3],
    "github.com": [12, 4],
    "acme.atlassian.net": [9, 6],
    "staging.acme.example": [5, 2],
    "figma.com": [6, 1],
  };
  window.workspaceBrowser = async (action, input) => {
    if (action === "shareState" || action === "hide") return { value: null };
    if (action === "sites")
      return {
        value: Object.entries(signins).map(([site, [cookies, storage]]) => ({
          site,
          cookies,
          storage,
          excluded: false,
          imported: false,
        })),
      };
    if (action === "access")
      return {
        value: { agent: "Claude Desktop", tabPairing: true },
      };
    if (!input?.runId) return { value: browser };
    if (action === "card" || action === "watch") {
      const shown = input.runId === opened && paged;
      // The desktop sends the picture of a page once its card is in sight.
      if (action === "watch" && input.seen && shown) pageNews.forEach((listener) => listener({ run: opened, picture: shown.picture }));
      return { value: action === "card" && shown ? shown.card : null };
    }
    if (action === "show" && !pages.has(input.runId))
      pages.set(input.runId, page("New tab", ""));
    if (action === "end") pages.delete(input.runId);
    const open = pages.get(input.runId);
    if (!open) return { value: { closed: true } };
    if (action === "site") return { value: { connected: true } };
    const others = open.sites.filter((site) => site !== input.origin);
    if (action === "siteAllow")
      return { value: (open.sites = [...others, input.origin]) };
    if (action === "siteRevoke") return { value: (open.sites = others) };
    return { value: open };
  };
  const pageNews = new Set();
  window.onWorkspaceBrowser = (listener) => {
    pageNews.add(listener);
    return () => pageNews.delete(listener);
  };
  // The desktop sends the picture of a window once the page asks for it.
  const permissions = { control: !!mac, screen: !!mac };
  const listeners = [];
  const tell = (news) => listeners.forEach((listener) => listener(news));
  window.onWorkspaceComputer = (listener) => listeners.push(listener);
  window.workspaceComputer = async (action, input) => {
    if (action === "question" || action === "permissions") return { value: permissions };
    if (action === "settings") return { value: { on: true, apps: [], permissions } };
    if (action === "watch" && input.side && used) {
      const { frame, width, height } = used;
      const place = { width, height, left: 0, top: 0, across: 1, down: 1 };
      tell({ run: input.runId, frame, place });
      tell({ run: input.runId, pointer: { x: 0.42, y: 0.5, words: "Clicking" } });
    }
    return { value: { app: used ? used.app : null, permissions } };
  };
}

/** The texts and files of a ticket as the core sends them. The kit keeps its texts as HTML, and its pictures are on the page. */
async function contentOf(key) {
  const { attachments = [], descriptionHtml, criteria, comments } = window.gwStudioData.issues.find((i) => i.key === key);
  const files = attachments.map((name) => ({
    ...{ id: name, name, size: 20_000 },
    type: name.endsWith(".png") ? "image/png" : "text/csv",
  }));
  const text = (words) => ({ type: "text", text: words });
  const marks = { b: "strong", i: "em", s: "del", u: "underline", sub: "sub", sup: "sup" };
  const inside = (node) => Array.from(node.childNodes, part);
  // Whole lines have a paragraph around their words. A cell and an item of a list have none.
  const blocks = (nodes) => {
    const tokens = nodes.map(part);
    return tokens.some(({ type }) => ["paragraph", "heading", "list", "code"].includes(type)) ? tokens : [{ type: "paragraph", tokens }];
  };
  const item = (tokens) => ({ type: "list_item", tokens: [{ type: "text", tokens }] });
  function media({ dataset, src, alt }) {
    if (!dataset.file) return { type: "media", mediaType: "external", href: src, text: alt };
    const { id, name, size, type } = files.find((file) => file.name === dataset.file);
    return { type: "media", file: id, title: name, text: name, mediaType: type, size };
  }
  const cell = (node) => ({
    ...{ tokens: inside(node), colspan: node.colSpan, rowspan: node.rowSpan },
    headerCell: node.localName === "th" && !node.closest("thead"),
  });
  function task(node) {
    const [box, state] = /^\[([ x])\] /.exec(node.textContent) ?? [];
    if (!box) return item(inside(node));
    node.firstChild.data = node.firstChild.data.slice(box.length);
    const { tokens } = item(inside(node));
    return { type: "list_item", tokens: [{ type: "checkbox", checked: state === "x" }, ...tokens] };
  }
  const shapes = {
    p: (node) =>
      node.firstChild.dataset?.file
        ? { type: "media_single", items: [media(node.firstChild)] }
        : { type: "paragraph", align: node.dataset.align, tokens: inside(node) },
    h3: (node) => ({ type: "heading", depth: 3, align: node.dataset.align, tokens: inside(node) }),
    hr: () => ({ type: "hr" }),
    pre: (node) => ({ type: "code", text: node.textContent }),
    code: (node) => ({ type: "codespan", text: node.textContent }),
    time: (node) => ({ type: "date", text: node.textContent }),
    mark: (node) => ({ type: "mark", tone: node.dataset.tone, tokens: inside(node) }),
    blockquote: (node) => ({ type: "blockquote", tokens: blocks([...node.childNodes]) }),
    aside: (node) => ({ type: "panel", tone: node.dataset.tone ?? "info", tokens: blocks([...node.childNodes]) }),
    ol: (node) => ({ type: "list", ordered: true, start: 1, items: Array.from(node.children, task) }),
    ul: (node) =>
      "decisions" in node.dataset
        ? { type: "decision_list", items: Array.from(node.children, (li) => ({ tokens: inside(li) })) }
        : { type: "list", items: Array.from(node.children, task) },
    a: (node) =>
      "card" in node.dataset
        ? { type: "inline_card", href: node.href, text: node.textContent }
        : { type: "link", href: node.href, tokens: inside(node) },
    span: (node) => {
      const { mention, status, tone } = node.dataset;
      if (mention !== undefined) return { type: "mention", text: node.textContent };
      return status === undefined ? { type: "color", tone, tokens: inside(node) } : { type: "status", tone, text: node.textContent };
    },
    details: ({ firstChild, childNodes }) => ({ type: "expand", title: firstChild.textContent, tokens: blocks([...childNodes].slice(1)) }),
    section: (node) => ({ type: "layout", items: Array.from(node.children, (column) => ({ tokens: blocks([...column.childNodes]) })) }),
    table: ({ tHead, tBodies }) => ({
      type: "table",
      header: Array.from(tHead.rows[0].cells, cell),
      rows: Array.from(tBodies[0].rows, (row) => Array.from(row.cells, cell)),
    }),
    figure: (node) => {
      const caption = node.querySelector("figcaption");
      const items = [...node.children].filter((child) => child !== caption);
      if (items[0].href) return { type: "card", href: items[0].href, title: items[0].textContent };
      return { type: items[1] ? "media_group" : "media_single", items: items.map(media), tokens: caption ? inside(caption) : [] };
    },
  };
  function part(node) {
    const { nodeType, data, localName: name } = node;
    if (nodeType === Node.TEXT_NODE) return text(data);
    return marks[name] ? { type: marks[name], tokens: inside(node) } : shapes[name](node);
  }
  const rich = (html) => html && inside(Object.assign(document.createElement("template"), { innerHTML: html }).content);
  const pictures = {};
  for (const image of document.querySelectorAll("#issue-panel [data-picture] img")) {
    const bytes = new Uint8Array(await (await fetch(image.src)).arrayBuffer());
    const data = btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(""));
    pictures[image.parentElement.dataset.picture] = { type: "image/svg+xml", size: bytes.length, data };
  }
  return {
    files,
    pictures,
    rich: descriptionHtml && [
      ...rich(descriptionHtml),
      { type: "heading", depth: 2, tokens: [text("Acceptance criteria")] },
      { type: "list", items: criteria.map((line) => item([text(line)])) },
    ],
    comments: comments.map(({ html }) => rich(html)),
  };
}

/** The window that the kit shows, with its picture as text. */
async function windowOf() {
  const image = document.querySelector("#app-window .studio-preview-picture > img");
  const bytes = new Uint8Array(await (await fetch(image.src)).arrayBuffer());
  const title = document.querySelector("#app-window-title");
  return {
    app: { name: title.textContent.trim(), title: title.title, window: 1 },
    frame: btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join("")),
    width: image.naturalWidth,
    height: image.naturalHeight,
  };
}

/** The page on the card of the kit, with its picture as text and the drawing of its site as an icon. */
async function pageOf() {
  const image = document.querySelector("#web-preview .studio-preview-picture > img");
  if (!image) return null;
  const bytes = new Uint8Array(await (await fetch(image.src)).arrayBuffer());
  const title = document.querySelector("#web-preview-title");
  const drawing = title.querySelector("svg").cloneNode(true);
  drawing.setAttribute("xmlns", "http://www.w3.org/2000/svg");
  drawing.setAttribute("stroke", getComputedStyle(title).color);
  const icon = "data:image/svg+xml," + encodeURIComponent(drawing.outerHTML);
  return {
    card: { tab: "tab", host: title.textContent.trim(), title: title.title, icon },
    picture: btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join("")),
  };
}

/** Both pages must have the caller's local-only request policy applied before navigation. */
export async function openPopulated(
  route,
  reference,
  app,
  referenceURL,
  appURL,
) {
  if (!populatedRoutes.includes(route))
    throw new Error("Unknown populated workspace view");
  const view = views[route];
  const connected = view.query !== undefined;
  const path = (key) =>
    view.route ??
    "task/" + encodeURIComponent(key) + (view.tab ? "/" + view.tab : "");
  if (view.now) {
    await Promise.all(
      [reference, app].map((page) => page.clock.setFixedTime(view.now)),
    );
  }
  if (view.folder) {
    await reference.addInitScript((name) => {
      window.showDirectoryPicker = async () => ({ name });
    }, view.folder);
  }
  await reference.goto(
    referenceURL +
      "/pages/workspace.html?" +
      (view.query ?? "apps=missing&grai=error") +
      "#" +
      path(view.task),
  );
  const data = await reference.evaluate(snapshot, {
    usage,
    limits,
    answers,
    ask: view.ask,
    recent,
  });
  if (view.route && !view.ask && !view.now) {
    // Until a person opens another run, the kit lists the first run of a task and the app the latest.
    const { runs } = data.state;
    const first = (run) =>
      run.ticket && runs.find((r) => r.ticket === run.ticket) === run;
    data.state.runs = [
      ...runs.filter((run) => !first(run)),
      ...runs.filter(first),
    ];
  }
  const content = view.tab && (await reference.evaluate(contentOf, view.task));
  if (content) {
    const row = data.rows.find(({ key }) => key === view.task);
    Object.assign(row, { files: content.files, rich: content.rich });
    content.comments.forEach((rich, n) => Object.assign(row.comments[n], { rich }));
  }
  const waiting = route === "ticket-loading-populated";
  // The kit opens the first run of a task and the app the latest one.
  const ticket = "jira." + view.task;
  const run = !view.tab && data.state.runs.find((r) => r.ticket === ticket);
  // The kit has one word for a merged run and a chat that is over.
  if (view.pull === "merged") run.status = "Merged";
  const launch = {
    project: view.project ?? "",
    agent: view.route ? "claude-desktop" : "codex",
  };
  await app.addInitScript(install, {
    ...data,
    samplePicture,
    pictures: content?.pictures ?? {},
    connected,
    sample: view.sample,
    waiting,
    writing: view.query?.includes("draft=writing"),
    launch,
    profile: view.profile,
    picked: view.folder,
    trusted,
    pulled: view.pull && { run: run.id, state: view.pull },
    mac: view.query?.includes("mac=on"),
    used: view.query?.includes("app=") && (await reference.evaluate(windowOf)),
    paged: await reference.evaluate(pageOf),
  });
  await app.goto(appURL + "/#" + path(ticket) + (run ? "/" + run.id : ""));
  await app.waitForSelector(view.ready, { timeout: 6000 });
  if (view.query === "browser=open") {
    await app.locator("#browser-toggle").click({ timeout: 5000 });
    await app.waitForSelector("#web-pane .studio-web-tab", { timeout: 5000 });
  }
  if (view.ask) {
    await app.locator("#prompt").fill(view.ask);
    if (view.enter) await app.locator("#prompt").press("Enter");
    else {
      await app.locator('#composer [data-action="ticket"]').click();
      // The pointer would rest on a field of the window.
      await app.mouse.move(0, 0);
    }
    await Promise.all(
      [reference, app].map((page) =>
        page.waitForSelector(view.opens, { timeout: 5000 }),
      ),
    );
  }
  if (view.press) {
    await Promise.all(
      [reference, app].map(async (page) => {
        await page
          .getByRole("button", { name: view.press, exact: true })
          .first()
          .click({ timeout: 5000 });
        await page.waitForSelector(view.opens, { timeout: 5000 });
      }),
    );
  }
  if (view.draftModels) {
    await Promise.all(
      [reference, app].map(async (page) => {
        await page.locator('[aria-controls="draft-agent"]').click();
        await page.getByRole("option", { name: /Cursor/ }).click();
        const picker = page.locator('[aria-controls="draft-model"]');
        await picker.click();
        await page.getByRole("option", { name: "Haiku 5.5" }).click();
        await picker.click();
        await page.waitForSelector('#draft-model [aria-selected="true"][data-value="claude-haiku-5-5"]');
      }),
    );
  }
  if (view.submenu) {
    await Promise.all(
      [reference, app].map((page) =>
        page.getByRole("menuitem", { name: view.submenu }).click({ timeout: 5000 }),
      ),
    );
  }
  if (view.folder) {
    await Promise.all(
      [reference, app].map(async (page) => {
        await page
          .getByRole("button", { name: "Choose folder", exact: true })
          .click({ timeout: 5000 });
        await page.waitForSelector("#trust-place", { timeout: 5000 });
      }),
    );
  }
  // The name of a button can be out of sight in a narrow window.
  if (view.click) {
    await Promise.all(
      [reference, app].map(async (page) => {
        await page.locator(view.click).click({ timeout: 5000 });
        await page.waitForSelector(view.opens, { timeout: 5000 });
        if (view.type) await page.keyboard.type(view.type);
      }),
    );
  }
  if (view.profile) {
    await app.locator("#signin-profile").selectOption(view.profile);
    await app.waitForSelector("#signin-sites li", { timeout: 5000 });
  }
}
