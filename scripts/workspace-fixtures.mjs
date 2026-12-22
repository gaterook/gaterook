// Visual tests only. Read the kit's public synthetic records on the reference
// origin and pass plain values to the app's simulated desktop API. Neither page
// reads the other page's output, layout, screenshots or styles.
const views = {
  "settings-populated": {
    route: "settings",
    ready: "[data-system] .gw-card__body",
  },
  "tasks-populated": { route: "tasks", ready: "#work-list .studio-row" },
  "ticket-populated": {
    task: "PAY-311",
    tab: "issue",
    ready: "#comments-heading",
  },
  "new-ticket-populated": { route: "tasks", ready: "#work-list .studio-row" },
  // The remaining views need connected AI apps. In the first, the tracker never answers.
  "ticket-loading-populated": {
    task: "PAY-311",
    tab: "issue",
    query: "task=loading",
    ready: ".studio-loading",
  },
  "new-run-populated": { task: "ORD-485", query: "", ready: "#prompt" },
  "run-populated": { task: "PAY-318", query: "", ready: ".studio-answer" },
  "question-populated": { task: "PAY-311", query: "", ready: "#questions" },
  "review-populated": { task: "ORD-482", query: "", ready: "#review-actions" },
};
export const populatedRoutes = Object.keys(views);

// Provider reports for the kit's fictional workspace. All values are independent
// of the machine's account state. Amounts are in USD cents.
const usage = {
  "PAY-311": [175000, 58000, 200000, 274],
  "PAY-318": [52840, 152000, 200000, 38],
  "SUP-1182": [25480, 176000, 200000, 12, true],
  "ORD-482": [383000, 118000, 200000, 147, true],
  "WEB-97": [99580, 20480, 256000, 104],
  "ORD-470": [237040, 72000, 200000, 174],
  "WEB-99": [52400, 146000, 200000, 58],
  "PAY-305": [430500, 129000, 200000, 168, true],
  "web#412": [83800],
};

function snapshot(reports) {
  const {
    issues,
    systems,
    assignees,
    member,
    chats,
    ticketPhase,
    pullTargets,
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
  const owner = member("alex-acme");
  const bindings = systems.map(({ name, scopes }) => {
    const jira = name === "Jira";
    return {
      id: name.toLowerCase(),
      provider: name.toLowerCase(),
      account: jira ? owner.name : "@" + owner.login,
      host: jira ? "acme.atlassian.net" : "github.com/acme",
      method: jira ? "signin" : "token",
      pending: false,
      checked: revision("2m"),
      scopes: scopes.map((s) => (jira ? s.key : s.name)),
      scopeNames: jira
        ? Object.fromEntries(scopes.map((s) => [s.key, s.name]))
        : {},
    };
  });
  const folders = {};
  const folder = (name) => {
    const id = "folder-" + name;
    folders[id] = name;
    return id;
  };
  const projects = window.gwStudioProjects.list.map(
    ({ id, name, repos, jira, github }) => ({
      id,
      name,
      folders: repos.map(folder),
      sources: [
        ...jira.keys.map((key) => "jira:" + key),
        ...github.map((repo) => "github:" + repo),
      ],
      keyword: jira.keyword || "",
      memory: "",
      revision: 1,
    }),
  );
  const assignments = {};
  const rows = issues.map((i) => {
    const source = i.tracker.toLowerCase();
    const id = source + "." + i.key;
    const sprint = sprints[i.sprint];
    const phase = ticketPhase(i.status);
    const project = projects.find((p) => p.id === i.repo);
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
      phase: phase === "pending" ? "todo" : phase,
      type: i.type,
      priority: i.priority,
      due: i.due,
      points: i.points,
      reporter: i.reporter,
      labels: i.labels,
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
      transitions: [{ id: "4", name: "To do" }],
      comments: i.comments.map((comment, n) => ({
        id: String(n + 1),
        revision: posted(comment.time),
        author: comment.mine ? "You" : comment.author,
        body: comment.text,
        own: !!comment.mine,
        edited: false,
      })),
    };
  });
  const agentIDs = {
    "Claude Desktop": "claude-desktop",
    Codex: "codex",
    Antigravity: "antigravity",
    Cursor: "cursor",
    "GitHub Copilot": "copilot",
  };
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
  const threads = {};
  const changes = {};
  function run(i, n, ticket = "", more = false) {
    const [tokens = 0, contextLeft, contextSize, cents, estimated] =
      (!more && reports[i.key]) || [];
    const id = (ticket ? "run-" : "chat-") + n + (more ? "-more" : "");
    const agent = agentIDs[i.agent];
    const repos = i.repos?.length ? i.repos : [];
    threads[id] = {
      messages: i.messages.map((m) => ({
        role: m.by === "you" ? "You" : agent,
        text: m.text,
        time: posted(m.time),
      })),
      questions: i.question
        ? [
            {
              id: "ask-" + n,
              title: i.question.title + "\n" + i.question.text,
              options: i.question.choices,
            },
          ]
        : null,
      plan: i.steps?.map(({ text, state }) => ({ text, state })) ?? null,
    };
    changes[id] = {};
    for (const file of i.files ?? []) {
      const at = folder(file.repo || i.repo);
      changes[id][at] = (changes[id][at] ?? "") + patch(file);
    }
    return {
      id,
      title: ticket ? i.key + " · " + i.title : i.title,
      ticket,
      linked: "",
      project: assignments[ticket] || "",
      agent,
      checkouts: repos.map((name) => ({
        id: folder(name),
        name,
        base: pullTargets[name]?.base ?? "main",
        branch: i.branch,
        direct: false,
        merged: false,
      })),
      model: i.model || "",
      status: i.stateLabel,
      mode: "manual",
      effort: i.effort?.toLowerCase() || "",
      revision: 1,
      branch: i.branch || "",
      base: "main",
      repository: i.repo || "",
      tokens,
      ...(contextSize
        ? { usage: { contextLeft, contextSize, cents, estimated } }
        : {}),
      updated: revision(i.ago),
    };
  }
  const runs = [
    ...chats.map((i, n) => run(i, n)),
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
  return {
    bindings,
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
        initials: owner.name
          .split(" ")
          .map((w) => w[0])
          .join(""),
        workspace: "Acme",
      },
      runs,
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
  bindings,
  rows,
  state,
  systems,
  sprints,
  threads,
  changes,
  connected,
  waiting,
}) {
  const options = (names) =>
    names.map((name, index) => ({ id: String(index + 1), name }));
  function fields(id, scope) {
    const assignees = options([
      state.identity.name,
      ...new Set(
        rows.flatMap((row) => row.assignees).filter((v) => v !== "You"),
      ),
    ]);
    if (id === "github")
      return {
        assignees,
        labels: options(["bug", "enhancement"]),
        milestones: options(["Next release"]),
      };
    const destination = systems
      .find((system) => system.name === "Jira")
      .scopes.find((d) => d.key === scope);
    return {
      assignees,
      types: options(["Task", "Bug", "Story"]),
      priorities: options(["Highest", "High", "Medium", "Low", "Lowest"]),
      sprints: options(
        Object.keys(sprints).filter(
          (key) => sprints[key].project === destination.name,
        ),
      ),
      components: options(destination.components),
      versions: options(["2.5.0", "2.6.0"]),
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
  // The first choice of the kit's model menu for each app.
  const samples = {
    "claude-desktop": ["Opus 5.5", "Sonnet 5.5"],
    codex: ["gpt-6.2-sol", "gpt-5-codex"],
    antigravity: ["Gemini 3 Pro"],
    cursor: ["Composer 2"],
    copilot: ["GPT-5.5"],
  };
  if (connected)
    state.connected = Object.fromEntries(ids.map((id) => [id, true]));
  const head = "0f3c9d2b7a6e4c1d8b5a90e2f7c3d6a1b4e8f905";
  window.workspace = {
    "workspace.snapshot": ok(state),
    "run.items": async ({ id }) => ({
      value: { run: state.runs.find((r) => r.id === id), ...threads[id] },
    }),
    "review.diff": async ({ id, folder }) => {
      const run = state.runs.find((r) => r.id === id);
      if (run.status === "Running") return { error: "BUSY" };
      const patches = changes[id];
      return {
        value: {
          checkouts: run.checkouts.map((c) => ({
            ...c,
            head,
            changed: !!patches[c.id],
            dirty: false,
          })),
          branch: run.branch,
          head,
          dirty: false,
          diff: {
            digest: folder,
            patch: patches[folder] ?? "",
            truncated: false,
          },
          saved: {},
          outdated: false,
        },
      };
    },
    "repository.branches": ok({
      branch: "main",
      head,
      branches: ["main", "develop"],
      heads: { main: head, develop: head },
      dirty: false,
    }),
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
              account: state.identity.name,
              models: samples[ids[i]],
              efforts: ["low", "medium", "high"],
              modelsCheckedAt: Date.now(),
            }
          : {}),
      })),
    ),
    // The kit's list starts with everyone's tasks.
    "preferences.get": async ({ id }) => ({
      value: id === "tasksMine" ? false : null,
    }),
    "integration.status": ok(bindings),
    "issue.list": async ({ id }) => ({
      value: { issues: rows.filter((i) => i.source === id), partial: false },
    }),
    "issue.get": ({ id }) =>
      waiting
        ? new Promise(() => {})
        : Promise.resolve({ value: rows.find((i) => i.id === id) }),
    "issue.fields": async ({ id, scope }) => ({ value: fields(id, scope) }),
    "issue.create": async ({ id, scope, title, description, preview }) => {
      if (!bindings.some((b) => b.id === id && b.scopes.includes(scope)))
        return { error: "DENIED" };
      const key =
        (id === "jira" ? scope + "-" : scope.split("/").at(-1) + "#") +
        (rows.length + 1);
      const sprint = fields(id, scope).sprints?.find(
        (s) => s.id === preview?.sprint,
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
        sprints: sprint
          ? [
              {
                id: Object.keys(sprints).indexOf(sprint.name) + 1,
                name: sprint.name,
                ...sprints[sprint.name],
              },
            ]
          : [],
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
    enabled: true,
    sites: [],
    excluded: [],
    profiles: [],
    computer: { control: false, screen: false },
    unavailable: null,
  };
  // One run has a page open. No run asks for access to this computer.
  const page = {
    current: "tab",
    imported: false,
    tabs: [{ id: "tab", title: "Refund RF-2048" }],
    address: "https://dev.acme.example/refunds/RF-2048",
    failed: false,
    loading: false,
    back: false,
    forward: false,
    selecting: false,
  };
  const opened = state.runs.find((r) => r.title.startsWith("PAY-318"))?.id;
  window.workspaceBrowser = async (action, input) => {
    if (action === "shareState") return { value: null };
    if (action !== "status" && action !== "open") return { value: browser };
    return { value: input?.runId === opened ? page : { closed: true } };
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
  const create = route === "new-ticket-populated";
  const view = views[route];
  const connected = view.query !== undefined;
  const path = (key) =>
    view.route ??
    "task/" + encodeURIComponent(key) + (view.tab ? "/" + view.tab : "");
  await reference.goto(
    referenceURL +
      "/pages/workspace.html?" +
      (view.query ?? "apps=missing&grai=error") +
      "#" +
      path(view.task),
  );
  const data = await reference.evaluate(snapshot, usage);
  const waiting = route === "ticket-loading-populated";
  await app.addInitScript(install, { ...data, connected, waiting });
  // The kit opens the first run of a task and the app the latest one.
  const ticket = "jira." + view.task;
  const run = !view.tab && data.state.runs.find((r) => r.ticket === ticket);
  await app.goto(appURL + "/#" + path(ticket) + (run ? "/" + run.id : ""));
  await app.waitForSelector(view.ready, { timeout: 6000 });
  if (create) {
    await Promise.all(
      [reference, app].map(async (page) => {
        await page
          .getByRole("button", { name: "New issue", exact: true })
          .click({ timeout: 5000 });
        await page.waitForSelector(
          "dialog[open] #ticket-properties .studio-property",
          { timeout: 5000 },
        );
      }),
    );
  }
}
