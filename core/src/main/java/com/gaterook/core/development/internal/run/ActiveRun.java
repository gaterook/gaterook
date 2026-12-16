package com.gaterook.core.development.internal.run;

import com.gaterook.core.development.internal.broker.PermissionBroker;
import com.gaterook.core.development.internal.session.AgentSession;
import com.gaterook.core.development.internal.session.RunItem;
import com.gaterook.core.development.internal.session.SessionSink;
import com.gaterook.core.development.internal.session.WorktreeGit;
import com.gaterook.core.platform.ProblemException;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.StringJoiner;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;
import java.util.function.Supplier;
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

  public static final String SHUTDOWN_WARNING = "GateRook stopped while this run was active. Its worktree and "
      + "conversation are kept.";

  /** States of a run. */
  public static final String STARTING = "starting";
  public static final String WORKING = "working";
  public static final String IDLE = "idle";
  /** The agent's program ended between turns. The conversation can resume on the next message. */
  public static final String READY = "ready";
  public static final String STOPPED = "stopped";
  public static final String FAILED = "failed";
  public static final String INTERRUPTED = "interrupted";
  public static final List<String> UNFINISHED = List.of(STARTING, WORKING, IDLE);
  /** Orders the state changes of all runs: the run whose turn ended first is idle longest. */
  private static final AtomicLong STATE_CHANGES = new AtomicLong();

  /** Where an active run reports its state. */
  public interface Host {

    default boolean coreStopping() { return false; }

    default List<WorktreeGit> worktreeGit(ActiveRun run) { return List.of(); }

    /** Check the trusted branch-action snapshot at the point an external command asks and again before release. */
    default boolean reviewedTargetsCurrent(ActiveRun run) { return false; }

    /** A literal command for this action's selected task repository and branch, if one matches. */
    default WorktreeGit reviewedGit(ActiveRun run, PermissionAsk ask) { return null; }

    /** An empty revision means that the operation cannot be authorized. */
    default String gitRevision(ActiveRun run, WorktreeGit invocation) { return ""; }

    default void usage(ActiveRun run, String source, String id, RunItem.ModelUsage usage, boolean cumulative,
        boolean resumed) {}

    default void commandFinished(ActiveRun run) {}

    /** The state, what the run waits for or its error changed. */
    void changed(ActiveRun run);

    /** The agent's program ended: the run is no longer active. */
    void ended(ActiveRun run);

    /**
     * A turn ended ({@code stopReason} as the agent said, such as {@code end_turn}), before the run waits for the
     * person again: what the host adds goes into the conversation, and what it queues starts the next turn.
     */
    default void turnEnded(ActiveRun run, String stopReason) {}

    /** A provider refused a turn for lack of quota. The transition to idle has been persisted. */
    default void usageLimited(ActiveRun run) {}

    /** The turn ended and {@code messages} waited for that: together they start the next turn. Under the run's lock. */
    void send(ActiveRun run, List<Queued> messages);

    /** Offers the message to the active agent without starting another turn. Called outside the run's lock. */
    boolean steer(ActiveRun run, Queued message) throws AgentSession.SessionException;

    /** A waiting message's delivery state changed. */
    void queueChanged(ActiveRun run);

    /** How many tasks the agent runs in the background changed ({@link ActiveRun#background()}); the state didn't. */
    default void backgroundChanged(ActiveRun run) {}
  }

  /** The most messages of the person that wait for the agent at once. */
  public static final int MAX_QUEUED = 10;

  /**
   * A message the person sent while the agent worked. Its text is masked and its files
   * are copied already. Its id stays with its conversation item when it is sent or the run ends. A {@code later}
   * message waits for the end of the turn in progress and is never offered to that turn.
   */
  public record Queued(String id, String text, List<AgentSession.Attachment> attachments, Instant at, long afterSeq,
      boolean later, boolean gateRook, boolean reviewedBranchAction) {

    public Queued {
      attachments = List.copyOf(attachments);
    }

    public Queued(String id, String text, List<AgentSession.Attachment> attachments, Instant at, long afterSeq,
        boolean later, boolean gateRook) {
      this(id, text, attachments, at, afterSeq, later, gateRook, false);
    }

    public Queued(String id, String text, List<AgentSession.Attachment> attachments, Instant at, long afterSeq,
        boolean later) {
      this(id, text, attachments, at, afterSeq, later, false);
    }

    public Queued(String id, String text, List<AgentSession.Attachment> attachments, Instant at, long afterSeq) {
      this(id, text, attachments, at, afterSeq, false, false);
    }

    /**
     * GateRook's own message to the agent, such as a notification of completed workers. It waits
     * for the end of a turn in progress.
     */
    public static Queued fromGateRook(String id, String text, Instant at, long afterSeq) {
      return new Queued(id, text, List.of(), at, afterSeq, true, true);
    }

    public AgentSession.Prompt prompt() {
      return new AgentSession.Prompt(text, attachments, id, reviewedBranchAction);
    }

    /** Agents read a slash command only at the start of a message. */
    boolean command() {
      return reviewedBranchAction || text.stripLeading().startsWith("/");
    }

    /**
     * Messages that start one turn together, as one: their texts in order a blank line apart, all their files, and
     * the first one's id.
     */
    public static AgentSession.Prompt prompt(List<Queued> messages) {
      if (messages.size() == 1) return messages.getFirst().prompt();
      StringJoiner text = new StringJoiner("\n\n");
      List<AgentSession.Attachment> files = new ArrayList<>();
      for (Queued m : messages) {
        if (!m.text().isBlank()) text.add(m.text());
        files.addAll(m.attachments());
      }
      return new AgentSession.Prompt(text.toString(), files, messages.getFirst().id());
    }
  }

  private final String id;
  private final ItemWriter items;
  private final PermissionBroker broker;
  private final Host host;
  private record WaitingQuestion(Question question, CompletableFuture<String> answer) {}
  private final Map<String, WaitingQuestion> questions = new ConcurrentHashMap<>();
  private final Set<String> endedQuestions = ConcurrentHashMap.newKeySet();
  private final Map<String, Integer> permissionIds = new ConcurrentHashMap<>();
  private final AtomicInteger ids = new AtomicInteger();
  /** Ids of GateRook's own items are unique to this start of the run. */
  private final String epoch = Long.toString(System.currentTimeMillis(), 36);
  /** The person's messages waiting for delivery, the oldest first; read and changed under this lock. */
  private final List<Queued> queue = new ArrayList<>();
  private final AtomicBoolean switchContextClaimed = new AtomicBoolean();
  private final AtomicBoolean reviewReminder = new AtomicBoolean();
  private final AtomicBoolean conversationContext = new AtomicBoolean();
  private volatile String conversationSummary;
  private final AtomicBoolean turnCutShort = new AtomicBoolean();
  /** The message requested for the next turn, even if the current turn was interrupted. */
  private String sendNow;
  /** Claimed while a provider is acknowledging mid-turn input. The queue retains it until the outcome is known. */
  private Queued steering;
  private boolean anotherOpportunity;
  /** The turn ended during a steering request. Its outcome determines which message can start the next turn. */
  private TurnEnd deferredEnd;
  private volatile AgentSession session;
  private volatile String state = STARTING;
  /** When {@link #state} last changed, in {@link #STATE_CHANGES} order. */
  private volatile long stateSince = STATE_CHANGES.incrementAndGet();
  /** GateRook ends the program so that another run takes the place. */
  private volatile boolean madeRoom;
  /** Completes once the run has given up its place and its tokens, whatever ended it. */
  private final CompletableFuture<Void> released = new CompletableFuture<>();
  private volatile String error;
  private volatile String endState;
  private volatile boolean exited;
  /** How many tasks the agent left running in the background still run, as its session last said. */
  private volatile int background;
  /** A session reports an unfinished turn as an error just before reporting the program's exit. */
  private boolean lastTurnFailed;
  /** When the turn in progress began, and whether the agent has said, done or asked anything in it since. */
  private Instant turnStart;
  private volatile boolean answering;
  private volatile long workerEpoch;
  private volatile boolean workerGrantsRevoked;
  private volatile boolean turnInProgress;
  private volatile long turnNumber;

  /** A queued Git operation belongs to a single live turn, including when two turns run without an idle gap. */
  public long activeTurn() {
    return turnInProgress && !workerGrantsRevoked && !ending() ? turnNumber : -1;
  }

  public synchronized void revokeWorkerGrants() {
    workerEpoch++;
    workerGrantsRevoked = true;
  }

  public long workerEpoch() { return workerEpoch; }

  public boolean acceptsWorkerGrant(long epoch) {
    return workerEpoch == epoch && !workerGrantsRevoked && !ending();
  }

  /** An interrupted turn may still be unwinding its calls when its authority has already been withdrawn. */
  public boolean allowsPersonalControl() {
    return turnInProgress && !workerGrantsRevoked && !ending();
  }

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

  /** A provider can finish its turn before the dispatch thread records that the switch context was sent. */
  public boolean switchContextClaimed() {
    return switchContextClaimed.get();
  }

  public boolean claimSwitchContext() {
    return switchContextClaimed.compareAndSet(false, true);
  }

  public void releaseSwitchContext() {
    switchContextClaimed.set(false);
  }

  /** A restored conversation may predate Review. Its first ordinary prompt includes the final-reply format. */
  public void requestReviewReminder() {
    reviewReminder.set(true);
  }

  public boolean reviewReminderPending() {
    return reviewReminder.get();
  }

  public boolean takeReviewReminder() {
    return reviewReminder.getAndSet(false);
  }

  /**
   * The agent couldn't reopen its conversation and started a new one: its first ordinary prompt gives it the task's
   * context, as a first message does, with {@code summary}, GateRook's summary of the earlier conversation.
   */
  public void requestConversationContext(String summary) {
    conversationSummary = summary;
    conversationContext.set(true);
  }

  /** The context is owed again, with the same summary: a slash command went alone, or the delivery failed. */
  public void requestConversationContext() {
    conversationContext.set(true);
  }

  public boolean conversationContextPending() {
    return conversationContext.get();
  }

  public String conversationSummary() {
    return conversationSummary;
  }

  public boolean takeConversationContext() {
    return conversationContext.getAndSet(false);
  }

  /** GateRook stopped during the agent's last turn (the run was interrupted): the reopened agent is told so once. */
  public void noteTurnCutShort() {
    turnCutShort.set(true);
  }

  public boolean turnCutShort() {
    return turnCutShort.get();
  }

  public void turnCutShortTold() {
    turnCutShort.set(false);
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

  /** Only the live agent's free-text questions can use a draft. Browser handovers need a personal decision. */
  public Question questionForDraft(String itemId) {
    WaitingQuestion pending = questions.get(itemId);
    if (pending == null || pending.answer().isDone() || ending()) return null;
    Question question = pending.question();
    return Boolean.FALSE.equals(question.allowOther()) || question.itemId().startsWith("browser-takeover-")
        ? null : question;
  }

  /** The provider has no active turn, even if a final steering acknowledgment is still outstanding. */
  public synchronized boolean betweenTurns() {
    return IDLE.equals(state) || deferredEnd != null;
  }

  /** Whether GateRook is ending the run (stopped by the person, or the core stops). */
  public boolean ending() {
    return endState != null || exited;
  }

  /** When the state last changed, in the order of all runs' state changes: a smaller value changed earlier. */
  public long stateSince() {
    return stateSince;
  }

  /**
   * How many tasks the agent left running in the background still run: commands, subagents and monitors. When one ends,
   * the agent goes on by itself, so a run whose turn ended while they run works in the background rather than waiting
   * for the person. Zero once the agent's program ended, since they ended with it.
   */
  public int background() {
    return exited ? 0 : background;
  }

  /** Under the run's lock, as its other changes, so that the pages hear them in the order they happened. */
  @Override
  public synchronized void background(int tasks) {
    int now = Math.max(0, tasks);
    if (exited || background == now) return;
    background = now;
    host.backgroundChanged(this);
  }

  /**
   * Whether the agent waits idle for the person with nothing in hand: its turn ended, and no message, request,
   * question, subagent or other work it left running in the background waits. Its program then holds a place that a
   * run with work to do can take; closing it would also end that work, whose end the agent waits for.
   */
  public synchronized boolean vacant() {
    return !ending() && IDLE.equals(state) && deferredEnd == null && steering == null && sendNow == null
        && queue.isEmpty() && waiting() == null && !items.subagentWorking() && background() == 0;
  }

  /**
   * Ends the program of a {@link #vacant()} run so that another run takes its place; the end leaves the conversation
   * ready for the person's next message. False, changing nothing, when the run has something in hand.
   */
  public synchronized boolean makeRoom() {
    if (!vacant()) return false;
    madeRoom = true;
    end(READY);
    return true;
  }

  /** Whether the program ends to make room for another run (see {@link #makeRoom()}). */
  public boolean madeRoom() {
    return madeRoom;
  }

  /** The host has taken the run's place and tokens back. */
  public void released() {
    released.complete(null);
  }

  /** Waits up to {@code limit} for the run to give up its place: whether it has. */
  public boolean awaitReleased(Duration limit) {
    try {
      released.get(limit.toMillis(), TimeUnit.MILLISECONDS);
      return true;
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
      return false;
    } catch (ExecutionException | TimeoutException e) {
      return false;
    }
  }

  /**
   * A turn of the run's own begins at {@code at}: the agent hasn't answered in it yet, and it may have TurboCode workers
   * and personal control again.
   */
  public synchronized void working(Instant at) {
    workerGrantsRevoked = false;
    begin(at);
  }

  private void begin(Instant at) {
    turnNumber++;
    turnInProgress = true;
    turnStart = at;
    answering = false;
    state(WORKING, null);
  }

  /** Moves the run to {@code state} and reports it. */
  public void state(String state, String error) {
    if (!state.equals(this.state)) stateSince = STATE_CHANGES.incrementAndGet();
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

  /** The messages that wait for the agent, the oldest first. */
  public synchronized List<Queued> queue() {
    return List.copyOf(queue);
  }

  /** Try the current turn first, unless the message waits for its end. Without an input window it stays queued. */
  public synchronized void enqueue(Queued message) {
    queue.add(message);
    steerable();
  }

  public synchronized boolean sending(String id) {
    return steering != null && steering.id().equals(id);
  }

  /** The agent's turn in progress takes the person's messages now: it reads them at its next step. */
  public synchronized boolean takesInput() {
    return !ending() && WORKING.equals(state) && sendNow == null && deferredEnd == null && session != null
        && session.supportsSteering();
  }

  /**
   * A message for the turn in progress starts the turn again instead, as in Claude Desktop: the agent hasn't said,
   * done or asked anything in it yet, or it began less than {@code window} ago. Little work is lost, and the agent
   * reads the message at once rather than after its next step. Never while the agent waits for the person.
   */
  public synchronized boolean restartsFor(Instant now, Duration window) {
    return takesInput() && steering == null && waiting() == null
        && (!answering || turnStart != null && now.isBefore(turnStart.plus(window)));
  }

  @Override
  public synchronized void steerable() {
    if (!takesInput()) return;
    Queued message = queue.stream().filter(q -> !q.later()).findFirst().orElse(null);
    if (message == null) return;
    if (steering != null) {
      anotherOpportunity = true;
      return;
    }
    steering = message;
    anotherOpportunity = false;
    Thread.ofVirtual().name("development-steer-" + id).start(() -> steer(message));
    host.queueChanged(this);
  }

  private void steer(Queued message) {
    boolean accepted = false;
    boolean uncertain = false;
    try {
      accepted = host.steer(this, message);
    } catch (AgentSession.SessionException | RuntimeException e) {
      uncertain = true;
    }
    synchronized (this) {
      if (steering != message) return; // The run already archived this outstanding request.
      steering = null;
      try {
        if (accepted || uncertain) {
          queue.remove(message);
          if (accepted) recordSent(message, true);
          else unconfirmed(message);
          items.flush();
        }
      } finally {
        host.queueChanged(this);
        if (deferredEnd != null) {
          TurnEnd end = deferredEnd;
          deferredEnd = null;
          nextTurn(end);
        } else if (accepted || uncertain || anotherOpportunity) {
          steerable();
        }
      }
    }
  }

  /** Records a delivered message. Only a confirmed steer belongs to an already running turn. */
  public void recordSent(Queued message, boolean steered) {
    ObjectNode fields = JsonNodeFactory.instance.objectNode().put("text", message.text())
        .put("submittedAt", message.at().toString()).put("afterSeq", message.afterSeq());
    if (steered) fields.put("steered", true);
    if (message.gateRook()) fields.put("by", "gaterook");
    recordAttachments(fields, message.attachments());
    items.put(message.id(), "user", fields, true);
  }

  /** Only the core creates these bindings, from the bytes it copied. ItemWriter signs them with their message. */
  public static void recordAttachments(ObjectNode fields, List<AgentSession.Attachment> attachments) {
    if (attachments.isEmpty()) return;
    ArrayNode list = fields.putArray("attachments");
    for (var a : attachments) {
      var entry = list.addObject().put("kind", a.kind().name().toLowerCase(Locale.ROOT)).put("name", a.name());
      if (a.previewDigest() != null) {
        entry.putObject("preview").put("folder", a.path().getParent().getFileName().toString())
            .put("file", a.path().getFileName().toString()).put("sha256", a.previewDigest());
      }
    }
  }

  private void unconfirmed(Queued message) {
    items.notice(message.id(), RunItem.Notice.Level.WARNING, "GateRook could not confirm delivery. Check the agent's "
        + "response before sending this message again:\n\n" + message.text());
  }

  /** Takes a waiting message out; {@code null} for one that no longer waits. */
  public synchronized Queued unqueue(String messageId) {
    if (sending(messageId)) {
      throw ProblemException.conflict("Message is being delivered", "Wait for the agent to acknowledge this message.");
    }
    for (Queued q : queue) {
      if (q.id().equals(messageId)) {
        queue.remove(q);
        if (q.id().equals(sendNow)) sendNow = null;
        return q;
      }
    }
    return null;
  }

  /** {@code message} goes first, and the end of the turn in progress sends it. */
  public synchronized void sendNow(Queued message) {
    queue.addFirst(message);
    sendNow = message.id();
  }

  /**
   * {@code message} goes first and joins the turn in progress at the agent's next step, even if it waited for the
   * turn's end. False, and nothing changes, when that turn can't take it.
   */
  public synchronized boolean promote(Queued message) {
    if (!takesInput()) return false;
    queue.addFirst(message.later() ? new Queued(message.id(), message.text(), message.attachments(), message.at(),
        message.afterSeq(), false, message.gateRook(), message.reviewedBranchAction()) : message);
    steerable();
    return true;
  }

  /**
   * Takes the waiting messages that start the next turn together, the oldest first. A slash command goes alone, since
   * an agent reads one only at the start of a message.
   */
  public synchronized List<Queued> takeTurn() {
    if (queue.isEmpty()) return List.of();
    Queued first = queue.removeFirst();
    List<Queued> turn = new ArrayList<>(List.of(first));
    while (!first.command() && !queue.isEmpty() && !queue.getFirst().command()) turn.add(queue.removeFirst());
    return turn;
  }

  /** The run ends: the messages that still waited, which no turn takes any more. */
  public synchronized List<Queued> dropQueue() {
    if (steering != null) {
      queue.remove(steering);
      unconfirmed(steering);
      steering = null;
    }
    List<Queued> left = List.copyOf(queue);
    queue.clear();
    return left;
  }

  /** The person's answer to a question; 404 for one this run never asked, 409 for one already answered or ended. */
  public void answer(String itemId, String text) {
    WaitingQuestion q = questions.get(itemId);
    if (q == null) {
      if (endedQuestions.contains(itemId)) {
        throw ProblemException.conflict("Already answered", "This question was already answered or is no longer "
            + "waiting.");
      }
      throw ProblemException.notFound("No such question", "This run has no question " + itemId + ".");
    }
    synchronized (q) {
      if (q.answer().isDone()) {
        throw ProblemException.conflict("Already answered", "This question was already answered or is no longer waiting.");
      }
      if (Boolean.FALSE.equals(q.question().allowOther()) && !q.question().choices().contains(text)) {
        throw ProblemException.unprocessable("Question answer", "Choose one of the offered answers.", "/text");
      }
      finishQuestion(itemId, q, text);
    }
    host.changed(this);
  }

  /** Commit the transcript before releasing the agent or returning the answer through the API. Called under q's lock. */
  private void finishQuestion(String itemId, WaitingQuestion q, String text) {
    ObjectNode end = JsonNodeFactory.instance.objectNode().put("state", text == null ? "ended" : "answered");
    if (text != null) end.put("answer", text);
    items.put(itemId, "question", end, true);
    items.flush();
    endedQuestions.add(itemId);
    questions.remove(itemId, q);
    q.answer().complete(text);
  }

  /** Ends whatever waits for the person: the turn was interrupted or the run ends. */
  public void endWaits(String reason) {
    broker.endAll(reason);
    questions.values().forEach(q -> {
      synchronized (q) { q.answer().complete(null); }
    });
  }

  /** GateRook ends the run; the program's end then moves it to {@code endState}. */
  public synchronized void end(String endState) {
    this.endState = endState;
    if (STOPPED.equals(endState)) items.stopSubagents();
    endWaits(STOPPED.equals(endState) ? "The person stopped the run." : "GateRook stopped.");
  }

  /** Both bean destruction and the process exit callback can see the same core shutdown. */
  public synchronized String endForShutdown() {
    if (endState == null) {
      end(betweenTurns() ? READY : INTERRUPTED);
      if (INTERRUPTED.equals(endState)) notice(RunItem.Notice.Level.WARNING, SHUTDOWN_WARNING);
    }
    return endState;
  }

  // ── The session ───────────────────────────────────────────────────────────────────────────────────────────

  @Override
  public void item(RunItem item) {
    if (item instanceof RunItem.AgentText || item instanceof RunItem.Thinking || item instanceof RunItem.ToolCall
        || item instanceof RunItem.Plan) answering = true;
    boolean commandFinished;
    synchronized (items) {
      commandFinished = !ending() && items.write(item);
    }
    if (commandFinished) host.commandFinished(this);
  }

  @Override
  public void usage(String id, RunItem.ModelUsage usage) {
    recordUsage("main", id, usage, false, false);
  }

  @Override
  public void cumulativeUsage(String id, RunItem.ModelUsage usage, boolean resumed) {
    recordUsage("main", id, usage, true, resumed);
  }

  public void recordUsage(String source, String id, RunItem.ModelUsage usage, boolean cumulative, boolean resumed) {
    host.usage(this, source, id, usage, cumulative, resumed);
  }

  @Override
  public boolean known(String itemId) {
    return itemId != null && items.has(itemId);
  }

  @Override
  public void restoreSubagentOutcome(RunItem.ToolCall outcome) {
    if (!ending()) items.restoreSubagentOutcome(outcome);
  }

  @Override
  public List<WorktreeGit> worktreeGit() {
    return ending() ? List.of() : host.worktreeGit(this);
  }

  @Override
  public PermissionDecision gitPermission(WorktreeGit git, PermissionAsk ask) {
    if (!git.command().equals(ask.command()) || ending() || !allowsWorktreeGit()) {
      return PermissionDecision.deny(null, "The Git request no longer belongs to the active worktree session.");
    }
    String before = host.gitRevision(this, git);
    if (before.isEmpty()) return PermissionDecision.deny(null, "The task checkout or Git target could not be verified.");
    return permission(ask, () -> !ending() && allowsWorktreeGit() && before.equals(host.gitRevision(this, git))
        ? null : "The task checkout or Git target changed while the request was waiting. Inspect it and ask again.");
  }

  private boolean allowsWorktreeGit() {
    AgentSession.Mode mode = broker.mode();
    return mode == AgentSession.Mode.EDIT || mode == AgentSession.Mode.BYPASS;
  }

  @Override
  public PermissionDecision permission(PermissionAsk offered) {
    return permission(offered, null);
  }

  @Override
  public PermissionDecision reviewedCommand(PermissionAsk ask) {
    AgentSession.Mode mode = broker.mode();
    if (ending() || mode == null || ask.command() == null || ask.command().isBlank()
        || !items.visibleInFull(ask.command()) || ask.paths().stream().anyMatch(path -> !items.visibleInFull(path))
        || !host.reviewedTargetsCurrent(this)) {
      return PermissionDecision.deny(null, "Refresh the branch review before running this command.");
    }
    WorktreeGit git = host.reviewedGit(this, ask);
    String before = git == null ? null : host.gitRevision(this, git);
    if (git != null && before.isEmpty()) return PermissionDecision.deny(null, "The task checkout or Git target could not be verified.");
    // Confirmed Bypass answers every command of the action; the targets (and a registered Git command's checkout)
    // are checked when it asks and again before it is released, so a stale review still stops it.
    return permission(ask, () -> !ending() && (broker.mode() == mode || broker.mode() == AgentSession.Mode.BYPASS)
        && host.reviewedTargetsCurrent(this) && (git == null || git.equals(host.reviewedGit(this, ask))
            && before.equals(host.gitRevision(this, git)))
        ? null : "The run or its selected target changed while the command was waiting.");
  }

  private PermissionDecision permission(PermissionAsk offered, Supplier<String> staleReason) {
    answering = true;
    long generation = broker.waitGeneration();
    // An "always" answer would change the agent's own rules: the page never sees one, and nothing picks one.
    PermissionAsk ask = new PermissionAsk(offered.itemId(), offered.kind(), offered.title(), offered.command(),
        offered.paths(), offered.options().stream().filter(o -> o.kind() == PermissionOption.Kind.ALLOW_ONCE
            || o.kind() == PermissionOption.Kind.REJECT_ONCE).toList(), offered.wholeWorktree(), offered.detail());
    String itemId = permissionId(ask.itemId());
    ObjectNode fields = JsonNodeFactory.instance.objectNode().put("toolItemId", items.agentId(ask.itemId()))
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
      PermissionDecision decision = checkGrant(auto.get(), staleReason, ask.kind() == RunItem.ToolKind.EXECUTE, generation);
      if (!decision.allowed()) {
        // What the mode refused shows in the conversation; what it allowed shows as the tool call itself.
        items.put(itemId, "permission", fields.put("state", "denied").put("by", "mode")
            .put("reason", decision.message()), true);
      }
      return decision;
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
    boolean bypassed = !answer.byPerson() && answer.decision().allowed();
    ObjectNode end = JsonNodeFactory.instance.objectNode().put("state", answer.decision().allowed() ? "allowed"
        : answer.byPerson() ? "denied" : "ended").put("by", answer.byPerson() ? "person" : bypassed ? "mode" : "run")
        .put("answer", answer.optionLabel());
    if (!answer.byPerson() && !bypassed) {
      end.put("reason", answer.decision().message());
    }
    if (answer.note() != null) {
      end.put("message", answer.note());
    }
    PermissionDecision decision = checkGrant(answer.decision(), staleReason, bypassed, generation);
    if (answer.decision().allowed() && !decision.allowed()) {
      end.put("state", "denied").put("by", "run").put("reason", decision.message());
    }
    items.put(itemId, "permission", end, true);
    items.flush();
    host.changed(this);
    return decision;
  }

  private PermissionDecision checkGrant(PermissionDecision decision, Supplier<String> staleReason, boolean bypassed,
      long generation) {
    if (!decision.allowed()) return decision;
    String stale = staleReason == null ? null : staleReason.get();
    if (stale != null) return PermissionDecision.deny(null, stale);
    if (bypassed && (broker.mode() != AgentSession.Mode.BYPASS || ending() || generation != broker.waitGeneration())) {
      return PermissionDecision.deny(null, "The command is no longer authorized by Bypass permissions.");
    }
    return decision;
  }

  @Override
  public String question(Question question) {
    answering = true;
    String itemId = items.agentId("question:" + question.itemId());
    ObjectNode fields = JsonNodeFactory.instance.objectNode().put("text", question.text())
        .put("multiple", question.multiple()).put("state", "waiting");
    ArrayNode choices = fields.putArray("choices");
    question.choices().forEach(choices::add);
    if (question.allowOther() != null) fields.put("allowOther", question.allowOther().booleanValue());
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
    var q = new WaitingQuestion(question, new CompletableFuture<>());
    synchronized (q) {
      if (endState != null || endedQuestions.contains(itemId) || questions.putIfAbsent(itemId, q) != null) return null;
      items.put(itemId, "question", fields, false);
      items.flush();
      if (endState != null) q.answer().complete(null);
    }
    host.changed(this);
    try {
      String answer = q.answer().get();
      if (answer != null) return answer;
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
    } catch (ExecutionException e) {
      // End the question if the provider lost the request.
    }
    synchronized (q) {
      // An answer may already have committed while this request was being withdrawn.
      if (questions.get(itemId) != q) return q.answer().getNow(null);
      finishQuestion(itemId, q, null);
    }
    host.changed(this);
    return null;
  }

  /**
   * The agent began a turn by itself while the run waited for the person, as Claude Code goes on when a command it left
   * running in the background ends: the run works again, so what the agent asks in that turn waits for the person and
   * the person's messages go to it, as in any turn. What an interrupt, a mode change or a turn that didn't end on its
   * own took back (TurboCode workers, personal control) stays taken until the person's next message. False, changing
   * nothing, while the run is in a turn of its own (its message is on its way to the agent) or ending.
   */
  @Override
  public synchronized boolean turnStarted() {
    if (ending() || !IDLE.equals(state)) return false;
    begin(Instant.now());
    return true;
  }

  @Override
  public void turnEnded(TurnEnd end) {
    turnInProgress = false;
    if (host.coreStopping()) return;
    if (endState == null && ("max_tokens".equals(end.stopReason()) || "usage_limit".equals(end.stopReason()))) {
      RunItem.Limit reported = end.usage() == null ? null : end.usage().status();
      boolean turnLimit = "max_tokens".equals(end.stopReason());
      Long reset = !turnLimit && reported != null && reported.reached()
          ? reported.resetsAt() : null;
      // A new refusal after an old window reset has no known reset time of its own.
      RunItem.Limit limit = turnLimit ? new RunItem.Limit(true, null, RunItem.Limit.Scope.TURN)
          : new RunItem.Limit(true, reset != null && reset > Instant.now().getEpochSecond() ? reset : null);
      items.write(new RunItem.Usage(nextId("limit"), null, null, null, null, limit));
    }
    if (end.error() != null) {
      notice(RunItem.Notice.Level.ERROR, "The turn ended with an error: " + end.error());
    } else if ("cancelled".equals(end.stopReason()) && endState == null) {
      notice(RunItem.Notice.Level.INFO, "The turn was interrupted.");
    }
    if (endState == null) {
      host.turnEnded(this, end.stopReason());
    }
    items.flush();
    // Shutdown and new messages share this lock with the steering acknowledgment and the next turn.
    synchronized (this) {
      if (!ending()) {
        lastTurnFailed = "error".equals(end.stopReason());
        if (steering == null) nextTurn(end);
        else deferredEnd = end;
      }
    }
  }

  /** A message asked for now starts the next turn on its own; a turn that ended on its own sends what waited. */
  private void nextTurn(TurnEnd end) {
    if (ending()) return;
    List<Queued> next = sendNow != null && !queue.isEmpty() ? List.of(queue.removeFirst())
        : "end_turn".equals(end.stopReason()) ? takeTurn() : List.of();
    sendNow = null;
    if (next.isEmpty()) {
      state(IDLE, null);
    } else {
      host.send(this, next);
    }
    if ("usage_limit".equals(end.stopReason())) host.usageLimited(this);
  }

  @Override
  public synchronized void exited(Integer exitCode, List<String> lastLines) {
    exited = true;
    try {
      if (host.coreStopping()) endForShutdown();
      endWaits("The agent's program ended.");
      if (endState != null || betweenTurns() && !lastTurnFailed && Integer.valueOf(0).equals(exitCode)) {
        items.flush();
        state(endState != null ? endState : READY, null);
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
    return items.agentId(n == 1 ? base : base + "-" + n);
  }

  private static String rejectOnce(PermissionAsk ask) {
    return ask.options().stream().filter(o -> o.kind() == PermissionOption.Kind.REJECT_ONCE)
        .map(PermissionOption::id).findFirst().orElse(null);
  }
}
