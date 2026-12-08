package com.gaterook.core.development.internal.run;

import com.gaterook.core.platform.EventBus;
import java.time.Duration;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import tools.jackson.databind.node.JsonNodeFactory;
import tools.jackson.databind.node.ObjectNode;

/**
 * {@code development.run} on the event stream: a run's state, what it waits for and its latest item sequence, at most
 * once per {@link #GAP} per run, the last change always sent. Never any text of the conversation: the page reads the
 * items it hasn't seen ({@code items?after=seq}).
 */
public final class RunEvents implements AutoCloseable {

  public static final String TYPE = "development.run";
  static final Duration GAP = Duration.ofMillis(250);

  private static final class Slot {
    ObjectNode latest;
    long sentAt;
    boolean sent;
    boolean scheduled;
    boolean forgotten;
  }

  private final EventBus bus;
  private final ScheduledExecutorService timer = Executors.newSingleThreadScheduledExecutor(
      Thread.ofVirtual().name("development-run-events").factory());
  private final Map<String, Slot> slots = new ConcurrentHashMap<>();

  public RunEvents(EventBus bus) {
    this.bus = bus;
  }

  /**
   * The run changed; {@code waiting} is {@code permission}, {@code question} or {@code null}. The caller sends a run's
   * changes in the order it read them (RunService reads and sends them under the run's lock).
   */
  public void changed(String runId, String state, String waiting, long seq) {
    Slot slot = slots.computeIfAbsent(runId, id -> new Slot());
    synchronized (slot) {
      slot.latest = JsonNodeFactory.instance.objectNode().put("runId", runId).put("state", state)
          .put("waiting", waiting).put("seq", seq);
      if (slot.scheduled) {
        return;
      }
      long wait = slot.sent ? slot.sentAt + GAP.toNanos() - System.nanoTime() : 0;
      if (wait <= 0) {
        send(slot);
        return;
      }
      slot.scheduled = true;
    }
    timer.schedule(() -> {
      synchronized (slot) {
        slot.scheduled = false;
        send(slot);
        if (slot.forgotten) {
          slots.remove(runId, slot);
        }
      }
    }, Math.max(1, slot.sentAt + GAP.toNanos() - System.nanoTime()), TimeUnit.NANOSECONDS);
  }

  /** Refresh tracker-backed views after the agent has applied a confirmed status. */
  public void issueStatus(String connectionId, String key) {
    bus.publish("development.issue-status", JsonNodeFactory.instance.objectNode().put("connectionId", connectionId).put("key", key));
  }

  /** A run that ended for good: its slot goes once the last change is out. */
  public void forget(String runId) {
    Slot slot = slots.get(runId);
    if (slot != null) {
      synchronized (slot) {
        if (slot.scheduled) {
          slot.forgotten = true;
        } else {
          slots.remove(runId, slot);
        }
      }
    }
  }

  private void send(Slot slot) {
    bus.publish(TYPE, slot.latest);
    slot.sent = true;
    slot.sentAt = System.nanoTime();
  }

  @Override
  public void close() {
    timer.shutdownNow();
  }
}
