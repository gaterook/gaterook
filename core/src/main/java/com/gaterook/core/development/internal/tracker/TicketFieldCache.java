package com.gaterook.core.development.internal.tracker;

import com.gaterook.core.development.CreateMeta;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionException;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.Semaphore;
import java.util.function.Supplier;
import org.springframework.stereotype.Component;

/**
 * Issue types and assignable users for the projects of connected trackers, kept for one core run. A project is read
 * from its tracker once; a later read of the same connection and project reuses that result. A failure is not kept.
 * Forgetting a connection drops its projects, including a read that is still in flight, so the next read asks again.
 */
@Component
public class TicketFieldCache {

  /** How many projects may be read from trackers at once. Each one is several tracker calls of its own. */
  static final int PARALLEL = 4;

  private final Semaphore gate = new Semaphore(PARALLEL);
  private final ConcurrentHashMap<Key, Entry> values = new ConcurrentHashMap<>();
  private final ConcurrentHashMap<Key, Flight> loading = new ConcurrentHashMap<>();
  private final ConcurrentHashMap<String, Long> generations = new ConcurrentHashMap<>();

  private record Key(String connectionId, String scope) {}

  private record Entry(long generation, CreateMeta meta) {}

  private record Flight(long generation, CompletableFuture<CreateMeta> future) {}

  /**
   * The cached lists, or {@code load}'s result the first time. Callers of one project share that read. {@code null}
   * connection or scope is not cached.
   */
  public CreateMeta get(String connectionId, String scope, Supplier<CreateMeta> load) {
    if (connectionId == null || scope == null) {
      return load.get();
    }
    Key key = new Key(connectionId, scope);
    long generation = generations.getOrDefault(connectionId, 0L);
    Entry hit = values.get(key);
    if (hit != null && hit.generation == generation) {
      return hit.meta;
    }
    CompletableFuture<CreateMeta> created = new CompletableFuture<>();
    Flight flight = new Flight(generation, created);
    Flight existing = loading.putIfAbsent(key, flight);
    if (existing != null && existing.generation == generation) {
      return join(existing.future);
    }
    if (existing != null && !loading.replace(key, existing, flight)) {
      return get(connectionId, scope, load);
    }
    boolean acquired = false;
    try {
      gate.acquire();
      acquired = true;
      CreateMeta loaded = load.get();
      if (generations.getOrDefault(connectionId, 0L) == generation) {
        values.put(key, new Entry(generation, loaded));
      }
      created.complete(loaded);
      return loaded;
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
      IllegalStateException failure = new IllegalStateException("Ticket field caching was interrupted.");
      created.completeExceptionally(failure);
      throw failure;
    } catch (RuntimeException e) {
      created.completeExceptionally(e);
      throw e;
    } finally {
      if (acquired) {
        gate.release();
      }
      loading.remove(key, flight);
    }
  }

  /** Drops every project of one connection. A read still running does not put its result back. */
  public void forget(String connectionId) {
    if (connectionId == null) {
      return;
    }
    generations.merge(connectionId, 1L, Long::sum);
    values.keySet().removeIf(key -> connectionId.equals(key.connectionId));
    loading.keySet().removeIf(key -> connectionId.equals(key.connectionId));
  }

  private static CreateMeta join(CompletableFuture<CreateMeta> future) {
    try {
      return future.join();
    } catch (CompletionException e) {
      Throwable cause = e.getCause();
      if (cause instanceof RuntimeException runtime) {
        throw runtime;
      }
      if (cause instanceof Error error) {
        throw error;
      }
      throw e;
    }
  }
}
