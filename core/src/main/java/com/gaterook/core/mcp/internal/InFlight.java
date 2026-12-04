package com.gaterook.core.mcp.internal;

import java.util.List;
import java.util.Map;
import java.util.stream.Stream;
import java.util.concurrent.ConcurrentHashMap;
import org.springframework.stereotype.Component;
import tools.jackson.databind.JsonNode;

/**
 * The calls that run now, by who sent them and the JSON-RPC id they sent, so that a client's
 * {@code notifications/cancelled} stops its own call and nobody else's: the principal, the client of a bridge that
 * several clients share ({@code X-Gateway-Bridge-Client}), the id. A cancel stops the call as its deadline would (the
 * connector's {@code onCancel}: an MCP server hears its own {@code notifications/cancelled}); it never touches an
 * approval, whose request a person decides. Agents that share a token both number their requests from 1, so two calls
 * can run under one key: a cancel can't say whose call it means, so it stops neither, and each call removes only itself.
 */
@Component
public class InFlight {

  /** One running call. */
  record Key(String principal, String client, String id) {

    static Key of(McpRequest r) {
      return new Key(r.caller().principalId(), r.client() == null ? "" : r.client(), text(r.env().id()));
    }

    static Key of(String principal, String client, JsonNode requestId) {
      return new Key(principal, client == null ? "" : client, text(requestId));
    }

    private static String text(JsonNode id) {
      return id == null ? "" : id.isString() ? "s:" + id.asString() : "n:" + id.asString();
    }
  }

  private final Map<Key, List<Runnable>> calls = new ConcurrentHashMap<>();

  /** {@code cancel} stops this call of {@code key} until {@link #done}. */
  void started(Key key, Runnable cancel) {
    calls.merge(key, List.of(cancel), (running, added) -> Stream.concat(running.stream(), added.stream()).toList());
  }

  /** The call that started with {@code cancel} ended ({@code null}: it never started); others of its key stay. */
  void done(Key key, Runnable cancel) {
    if (cancel != null) {
      calls.computeIfPresent(key, (k, running) -> {
        List<Runnable> rest = running.stream().filter(c -> c != cancel).toList();
        return rest.isEmpty() ? null : rest;
      });
    }
  }

  /** @return whether the one call of {@code key} ran and was told to stop */
  boolean cancel(Key key) {
    Runnable[] only = new Runnable[1];
    calls.computeIfPresent(key, (k, running) -> {
      if (running.size() != 1) {
        return running;
      }
      only[0] = running.getFirst();
      return null;
    });
    if (only[0] == null) {
      return false;
    }
    only[0].run();
    return true;
  }
}
