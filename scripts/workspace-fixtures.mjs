// Visual tests only. Read the kit's public synthetic records on the reference
// origin and pass plain values to the app's simulated desktop API. Neither page
// reads the other page's output, layout, screenshots or styles.
export const populatedRoutes = [
  "settings-populated",
  "tasks-populated",
  "ticket-populated",
  "new-ticket-populated",
];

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
  const { issues, systems, assignees, member, chats, ticketPhase } =
    window.gwStudioData;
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
  const projects = window.gwStudioProjects.list.map(
    ({ id, name, jira, github }) => ({
      id,
      name,
      folders: [],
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
  function run(i, n, ticket = "") {
    const [tokens = 0, contextLeft, contextSize, cents, estimated] =
      reports[i.key] ?? [];
    return {
      id: (ticket ? "run-" : "chat-") + n,
      title: i.title,
      ticket,
      linked: "",
      project: assignments[ticket] || "",
      agent: i.agent,
      model: i.model || "",
      status: i.stateLabel,
      mode: "manual",
      effort: "",
      revision: 1,
      branch: i.branch || "",
      base: "main",
      repository: i.repo || "",
      tokens,
      usage: { contextLeft, contextSize, cents, estimated },
      updated: revision(i.ago),
    };
  }
  const runs = [
    ...chats.map((i, n) => run(i, n)),
    ...issues.flatMap((i, n) =>
      i.messages.length ? [run(i, n, rows[n].id)] : [],
    ),
  ];
  return {
    bindings,
    rows,
    systems,
    sprints,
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
      folders: {},
      connected: {},
      drafts: {},
      indexed: {},
      migration: { present: false },
    },
  };
}

function install({ bindings, rows, state, systems, sprints }) {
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
  window.workspace = {
    "workspace.snapshot": ok(state),
    "agent.list": ok(
      agents.map((name, i) => ({
        name,
        id: ["claude-desktop", "codex", "antigravity", "cursor", "copilot"][i],
        installed: false,
        ready: false,
      })),
    ),
    "preferences.get": ok(null),
    "integration.status": ok(bindings),
    "issue.list": async ({ id }) => ({
      value: { issues: rows.filter((i) => i.source === id), partial: false },
    }),
    "issue.get": async ({ id }) => ({ value: rows.find((i) => i.id === id) }),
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
    "services.status": ok({
      state: "missing",
      count: 0,
      message:
        "Installation failed. Check your connection and try again. You can still use chat.",
    }),
  };
  window.workspaceBrowser = ok({
    enabled: true,
    sites: [],
    excluded: [],
    profiles: [],
    computer: { control: false, screen: false },
    unavailable: null,
  });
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
  const target = create ? "tasks" : route.split("-")[0];
  const ticket = target === "ticket";
  await reference.goto(
    referenceURL +
      "/pages/workspace.html?apps=missing&grai=error#" +
      (ticket ? "task/PAY-311/issue" : target),
  );
  const data = await reference.evaluate(snapshot, usage);
  await app.addInitScript(install, data);
  await app.goto(appURL + "/#" + (ticket ? "task/jira.PAY-311" : target));
  await app.waitForSelector(
    ticket
      ? "#issue-panel"
      : target === "tasks"
        ? "#work-list .studio-row"
        : "[data-system] .gw-card__body",
    { timeout: 6000 },
  );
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
