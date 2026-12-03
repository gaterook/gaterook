package com.gaterook.core.development.internal.run;

import com.gaterook.core.development.internal.broker.PermissionBroker;
import com.gaterook.core.development.internal.session.AgentSession;
import com.gaterook.core.development.internal.session.RunItem;
import com.gaterook.core.development.internal.session.SessionSink;
import com.gaterook.core.platform.ProblemException;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.regex.Pattern;
import tools.jackson.databind.node.ArrayNode;
import tools.jackson.databind.node.JsonNodeFactory;
import tools.jackson.databind.node.ObjectNode;

/**
 * A run whose agent is running: the sink of its session. Items go to its {@link ItemWriter}; permission requests are
 * decided by its {@link PermissionBroker}, and those the mode leaves to the person wait as items until the person
 * answers (or the turn or the run ends); questions wait the same way. State changes go to the {@link Host}, which
 * stores and announces them.
 */
public final class ActiveRun implements SessionSink {

  // Process diagnostics are terminal output. Remove styling before the item writer masks the text.
  private static final Pattern TERMINAL_CONTROL = Pattern.compile(
      "(?:\\x1b\\]|\\x9d)[^\\x07\\x1b\\x9c]*(?:\\x07|\\x1b\\\\|\\x9c|$)|(?:\\x1b\\[|\\x9b)[0-?]*[ -/]*[@-~]|[\\p{Cc}&&[^\\t]]");

  /** States of a run. */
  public static final String STARTING = "starting";
  public static final String WORKING = "working";
  public static final String IDLE = "idle";
  public static final String STOPPED = "stopped";
  public static final String FAILED = "failed";
  public static final String INTERRUPTED = "interrupted";
  public static final List<String> UNFINISHED = List.of(STARTING, WORKING, IDLE);

  /** Where an active run reports its state. */
  public interface Host {

    default boolean coreStopping() { return false; }

    /** The state, what the run waits for or its error changed. */
    void changed(ActiveRun run);

    /** The agent's program ended: the run is no longer active. */
    void ended(ActiveRun run);

    /** A turn ended, before the run waits for the person again: what the host adds goes into the conversation. */
    default void turnEnded(ActiveRun run) {}
  }

  private final String id;
  private final ItemWriter items;
  private final PermissionBroker broker;
  private final Host host;
  private final Map<String, CompletableFuture<String>> questions = new ConcurrentHashMap<>();
  private final Set<String> endedQuestions = ConcurrentHashMap.newKeySet();
  private final Map<String, Integer> permissionIds = new ConcurrentHashMap<>();
  private final AtomicInteger ids = new AtomicInteger();
  /** Ids of GateRook's own items are unique to this start of the run. */
  private final String epoch = Long.toString(System.currentTimeMillis(), 36);
  private volatile AgentSession session;
  private volatile String state = STARTING;
  private volatile String error;
  private volatile String endState;
  private volatile boolean exited;

  public ActiveRun(String id, ItemWriter items, PermissionBroker broker, Host host) {
    this.id = id;
    this.items = items;
    this.broker = broker;
    this.host = host;
  }

  public String id() {
    return id;
  }

  public ItemWriter items() {
    return items;
  }

  public PermissionBroker broker() {
    return broker;
  }

  public AgentSession session() {
    return session;
  }

  public void session(AgentSession session) {
    this.session = session;
  }

  public String state() {
    return state;
  }

  public String error() {
    return error;
  }

  /** What the run waits for: {@code permission}, {@code question} or {@code null}. */
  public String waiting() {
    return broker.anyWaiting() ? "permission" : questions.isEmpty() ? null : "question";
  }

  /** Whether GateRook is ending the run (stopped by the person, or the core stops). */
  public boolean ending() {
    return endState != null || exited;
  }

  /** Moves the run to {@code state} and reports it. */
  public void state(String state, String error) {
    this.state = state;
    this.error = error;
    host.changed(this);
  }

  /** A notice of GateRook's in the conversation. */
  public void notice(RunItem.Notice.Level level, String text) {
    items.notice(nextId("notice"), level, text);
  }

  /** A new id for an item of GateRook's ({@code user}, {@code notice}). */
  public String nextId(String prefix) {
    return prefix + "-" + epoch + "-" + ids.incrementAndGet();
  }

  // ── The person ────────────────────────────────────────────────────────────────────────────────────────────

  /** The person's answer to a question; 404 for one this run never asked, 409 for one already answered or ended. */
  public void answer(String itemId, String text) {
    CompletableFuture<String> q = questions.get(itemId);
    if (q == null) {
      if (endedQuestions.contains(itemId)) {
        throw ProblemException.conflict("Already answered", "This question was already answered or is no longer "
            + "waiting.");
      }
      throw ProblemException.notFound("No such question", "This run has no question " + itemId + ".");
    }
    if (!q.complete(text)) {
      throw ProblemException.conflict("Already answered", "This question was already answered or is no longer "
          + "waiting.");
    }
  }

  /** Ends whatever waits for the person: the turn was interrupted or the run ends. */
  public void endWaits(String reason) {
    broker.endAll(reason);
    questions.values().forEach(q -> q.complete(null));
  }

  /** GateRook ends the run; the program's end then moves it to {@code endState}. */
  public void end(String endState) {
    this.endState = endState;
    endWaits(STOPPED.equals(endState) ? "The person stopped the run." : "GateRook stopped.");
  }

  /** Both bean destruction and the process exit callback can see the same core shutdown. */
  public synchronized void interruptForShutdown() {
    if (endState == null) {
      end(INTERRUPTED);
      notice(RunItem.Notice.Level.WARNING, "GateRook stopped while this run was active. Its worktree and "
          + "conversation are kept.");
    }
  }

  // ── The session ───────────────────────────────────────────────────────────────────────────────────────────

  @Override
  public void item(RunItem item) {
    items.write(item);
  }

  @Override
  public boolean known(String itemId) {
    return itemId != null && items.has(itemId);
  }

  @Override
  public PermissionDecision permission(PermissionAsk offered) {
    long generation = broker.waitGeneration();
    // An "always" answer would change the agent's own rules: the page never sees one, and nothing picks one.
    PermissionAsk ask = new PermissionAsk(offered.itemId(), offered.kind(), offered.title(), offered.command(),
        offered.paths(), offered.options().stream().filter(o -> o.kind() == PermissionOption.Kind.ALLOW_ONCE
            || o.kind() == PermissionOption.Kind.REJECT_ONCE).toList(), offered.wholeWorktree(), offered.detail());
    String itemId = permissionId(ask.itemId());
    ObjectNode fields = JsonNodeFactory.instance.objectNode().put("toolItemId", ItemWriter.storedId(ask.itemId()))
        .put("kind", ask.kind() == null ? "other" : ask.kind().name().toLowerCase(Locale.ROOT))
        .put("title", ask.title()).put("command", ask.command());
    if (ask.detail() != null) {
      fields.put("detail", ask.detail());
    }
    ArrayNode paths = fields.putArray("paths");
    ask.paths().forEach(paths::add);
    ArrayNode options = fields.putArray("options");
    ask.options().forEach(o -> options.addObject().put("id", o.id()).put("label", o.label())
        .put("kind", o.kind().name().toLowerCase(Locale.ROOT)));
    Optional<PermissionDecision> auto = ending() ? Optional.of(PermissionDecision.deny(rejectOnce(ask),
        "The run is ending.")) : ask.options().isEmpty() ? Optional.of(PermissionDecision.deny(null, "GateRook "
            + "answers a request once, and this one offered no one-time answer.")) : broker.auto(ask);
    if (auto.isPresent()) {
      if (!auto.get().allowed()) {
        // What the mode refused shows in the conversation; what it allowed shows as the tool call itself.
        items.put(itemId, "permission", fields.put("state", "denied").put("by", "mode")
            .put("reason", auto.get().message()), true);
      }
      return auto.get();
    }
    String reason = broker.reason(ask);
    if (reason != null) {
      // A protected place: the person sees why GateRook didn't decide alone.
      fields.put("reason", reason);
    }
    items.put(itemId, "permission", fields.put("state", "waiting"), false);
    PermissionBroker.Answer answer = broker.await(itemId, ask, generation, () -> {
      items.flush();
      host.changed(this);
    });
    ObjectNode end = JsonNodeFactory.instance.objectNode().put("state", !answer.byPerson() ? "ended"
        : answer.decision().allowed() ? "allowed" : "denied").put("by", answer.byPerson() ? "person" : "run")
        .put("answer", answer.optionLabel());
    if (!answer.byPerson()) {
      end.put("reason", answer.decision().message());
    }
    if (answer.note() != null) {
      end.put("message", answer.note());
    }
    items.put(itemId, "permission", end, true);
    items.flush();
    host.changed(this);
    return answer.decision();
  }

  @Override
  public String question(Question question) {
    String itemId = ItemWriter.storedId("question:" + question.itemId());
    ObjectNode fields = JsonNodeFactory.instance.objectNode().put("text", question.text())
        .put("multiple", question.multiple()).put("state", "waiting");
    ArrayNode choices = fields.putArray("choices");
    question.choices().forEach(choices::add);
    if (question.header() != null) {
      fields.put("header", question.header());
    }
    if (!question.descriptions().isEmpty()) {
      ArrayNode descriptions = fields.putArray("descriptions");
      question.descriptions().forEach(descriptions::add);
    }
    if (question.count() > 1) {
      fields.put("position", question.position()).put("count", question.count());
    }
    CompletableFuture<String> answer = new CompletableFuture<>();
    if (endState != null || questions.putIfAbsent(itemId, answer) != null) {
      return null;
    }
    items.put(itemId, "question", fields, false);
    items.flush();
    host.changed(this);
    String text;
    try {
      text = answer.get();
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
      text = null;
    } catch (ExecutionException e) {
      text = null;
    } finally {
      endedQuestions.add(itemId);
      questions.remove(itemId);
    }
    ObjectNode end = JsonNodeFactory.instance.objectNode().put("state", text == null ? "ended" : "answered");
    if (text != null) {
      end.put("answer", text);
    }
    items.put(itemId, "question", end, true);
    items.flush();
    host.changed(this);
    return text;
  }

  @Override
  public void turnEnded(TurnEnd end) {
    if (host.coreStopping()) return;
    if (end.error() != null) {
      notice(RunItem.Notice.Level.ERROR, "The turn ended with an error: " + end.error());
    } else if ("cancelled".equals(end.stopReason()) && endState == null) {
      notice(RunItem.Notice.Level.INFO, "The turn was interrupted.");
    }
    if (endState == null) {
      host.turnEnded(this);
    }
    items.flush();
    if (endState == null) {
      state(IDLE, null);
    }
  }

  @Override
  public synchronized void exited(Integer exitCode, List<String> lastLines) {
    exited = true;
    try {
      if (host.coreStopping()) interruptForShutdown();
      endWaits("The agent's program ended.");
      if (endState != null) {
        items.flush();
        state(endState, null);
      } else {
        String text = Integer.valueOf(130).equals(exitCode) ? "The agent was interrupted (exit code 130)."
            : "The agent's program ended" + (exitCode == null ? "." : " with exit code " + exitCode + ".");
        ObjectNode fields = JsonNodeFactory.instance.objectNode().put("level", "error").put("text", text);
        for (String line : lastLines.reversed()) {
          String detail = TERMINAL_CONTROL.matcher(line).replaceAll("").strip();
          if (!detail.isEmpty()) {
            fields.put("detail", detail);
            break;
          }
        }
        items.put(nextId("notice"), "notice", fields, true);
        items.flush();
        state(FAILED, text);
      }
    } finally {
      // The run gives up its place and its tokens whatever failed above.
      host.ended(this);
    }
  }

  /** The item id of a permission request: one per request, even when the agent asks for the same call again. */
  private String permissionId(String toolItemId) {
    String base = "perm:" + toolItemId;
    int n = permissionIds.merge(base, 1, Integer::sum);
    return ItemWriter.storedId(n == 1 ? base : base + "-" + n);
  }

  private static String rejectOnce(PermissionAsk ask) {
    return ask.options().stream().filter(o -> o.kind() == PermissionOption.Kind.REJECT_ONCE)
        .map(PermissionOption::id).findFirst().orElse(null);
  }
}
