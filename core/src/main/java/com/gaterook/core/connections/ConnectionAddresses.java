package com.gaterook.core.connections;

import java.util.ArrayList;
import java.util.Iterator;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ArrayNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * Where a connection's settings say it goes, read from the text alone: nothing is looked up. A teammate's copy shows
 * how far each connection reaches (docs/teams.md §8), and a connection that reaches this computer itself stays out of
 * a copy, which would run it from another computer.
 */
public final class ConnectionAddresses {

  /** Keys whose value names where a connection goes: one address, or a list of them. */
  private static final Set<String> ADDRESS_KEYS = Set.of("host", "hostname", "server", "address", "endpoint", "hosts",
      "servers", "nodes", "brokers", "contactpoints", "bootstrapservers", "urls", "uris", "endpoints", "addresses",
      "proxy");

  private ConnectionAddresses() {}

  /**
   * Whether a setting (its key in lower case, without {@code _} and {@code -}) names where a connection goes: a URL
   * ({@code url}, {@code serverUrl}), a list of them ({@code baseUrls}), a host beside its port, an address, a proxy
   * it goes through or a connection string. An SSH {@code knownHosts} list holds the keys of hosts, not where it goes.
   */
  public static boolean addressKey(String key) {
    if (key.equals("knownhosts")) {
      return false;
    }
    String one = key.endsWith("s") ? key.substring(0, key.length() - 1) : key;
    return ADDRESS_KEYS.contains(key) || one.endsWith("url") || one.endsWith("uri") || one.endsWith("host")
        || key.endsWith("address") || key.endsWith("addresses") || key.endsWith("connectionstring")
        || key.equals("dsn");
  }

  /**
   * The cluster that a pasted kubeconfig, a secret, names for context {@code context} (or its current one): where
   * the Kubernetes connector goes and how it checks the server, as written; {@code null} when it names none.
   */
  public static JsonNode kubeconfigCluster(String kubeconfig, String context) {
    return com.gaterook.core.connections.internal.KubeconfigCopies.cluster(kubeconfig, context);
  }

  /** Every address {@code config} names, at most 64, as written. */
  public static List<String> of(JsonNode config) {
    List<String> out = new ArrayList<>();
    hosts(config, out, 0);
    return out;
  }

  private static void hosts(JsonNode node, List<String> out, int depth) {
    if (depth > 16 || out.size() > 64 || !(node instanceof ObjectNode o)) {
      if (node instanceof ArrayNode a && depth <= 16) {
        a.forEach(v -> hosts(v, out, depth + 1));
      }
      return;
    }
    for (Iterator<Map.Entry<String, JsonNode>> it = o.properties().iterator(); it.hasNext(); ) {
      Map.Entry<String, JsonNode> e = it.next();
      String key = e.getKey().toLowerCase(Locale.ROOT).replace("_", "").replace("-", "");
      JsonNode v = e.getValue();
      if (addressKey(key) && v.isString()) {
        // A list in one string: "a:9042,b:9042".
        for (String one : v.asString().split(",")) {
          out.add(one);
        }
      } else if (addressKey(key) && v.isArray()) {
        v.forEach(item -> {
          if (item.isString()) {
            out.add(item.asString());
          } else {
            hosts(item, out, depth + 1);
          }
        });
      } else {
        hosts(v, out, depth + 1);
      }
    }
  }

  /**
   * How far one address reaches: {@code this-computer} (loopback), {@code private-network} (a private, link-local or
   * unqualified address), or {@code internet}.
   */
  public static String reachOf(String value) {
    String h = value.strip().toLowerCase(Locale.ROOT);
    int scheme = h.indexOf("://");
    if (scheme >= 0) {
      h = h.substring(scheme + 3);
    }
    for (char end : new char[] {'/', '?', '#'}) {
      int i = h.indexOf(end);
      if (i >= 0) {
        h = h.substring(0, i);
      }
    }
    int at = h.lastIndexOf('@');
    if (at >= 0) {
      h = h.substring(at + 1);
    }
    if (h.startsWith("[")) {
      int close = h.indexOf(']');
      h = close > 0 ? h.substring(1, close) : h.substring(1);
    } else if (h.indexOf(':') == h.lastIndexOf(':') && h.indexOf(':') > 0) {
      h = h.substring(0, h.indexOf(':'));
    }
    while (h.endsWith(".")) {
      h = h.substring(0, h.length() - 1);
    }
    if (h.isEmpty()) {
      return "internet";
    }
    if (h.equals("localhost") || h.endsWith(".localhost")) {
      return "this-computer";
    }
    if (h.matches("[0-9.]+") || h.contains(":")) {
      try {
        java.net.InetAddress a = java.net.InetAddress.ofLiteral(h);
        if (a.isLoopbackAddress() || a.isAnyLocalAddress()) {
          return "this-computer";
        }
        byte[] b = a.getAddress();
        boolean ula = b.length == 16 && (b[0] & 0xfe) == 0xfc;
        boolean cgnat = b.length == 4 && (b[0] & 0xff) == 100 && (b[1] & 0xc0) == 64;
        return a.isSiteLocalAddress() || a.isLinkLocalAddress() || ula || cgnat ? "private-network" : "internet";
      } catch (IllegalArgumentException e) {
        return "private-network";
      }
    }
    if (!h.contains(".") || h.endsWith(".local") || h.endsWith(".internal") || h.endsWith(".lan")
        || h.endsWith(".home.arpa") || h.endsWith(".corp")) {
      return "private-network";
    }
    return "internet";
  }
}
