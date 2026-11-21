package com.gaterook.core.teams.internal;

import com.gaterook.teams.protocol.Jcs;
import com.gaterook.teams.protocol.ProtocolException;
import com.gaterook.teams.protocol.TeamsJson;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * Whether a change of an organization's policy, or of a team's, loosens it (docs/teams.md §6): such a change is a
 * confirmed action, while one that keeps every setting as strict or makes it stricter is the page's.
 *
 * <p>An organization's policy stands for GateRook's default policy with the values it states in their place, as the
 * Team Service reads it: an empty policy, which every organization starts with, is those defaults, and a setting it
 * doesn't state is at its default. The defaults are fixed here ({@link #DEFAULTS}), the same as the Team Service's, so
 * what is in force is known from the verified history alone. A policy is compared with the one in force setting by
 * setting, each by the order of its values that the Team Service applies when it takes a team's policy, which may only
 * be stricter than its organization's: a lower number, a choice further along its list, a switch on its stricter
 * side. Whatever can't be shown to be as strict as before counts as looser: a value of a kind its setting doesn't
 * take, and a change of a setting this version doesn't know. A retired setting ({@link #RETIRED}) is neither: older
 * histories may state it, and nothing reads it any more.
 */
public final class OrgPolicies {

  /**
   * A setting the new policy loosens, or can't be shown to keep as strict: its path, and the new value in words for
   * the system's prompt; {@code null} words for a setting this version doesn't know or one the new policy leaves out.
   */
  public record Loosened(String path, String words) {}

  private enum Kind {
    /** {@code true} or {@code false}; {@code order} holds the looser value, then the stricter one. */
    SWITCH,
    /** One of {@code order}, from the loosest to the strictest. */
    CHOICE,
    /** A whole number of at least one; a lower one is stricter. */
    NUMBER,
    /** {@code auto}, looser than either of the others, which can't be compared with each other. */
    RELAY
  }

  private record Setting(String path, Kind kind, List<String> order) {

    /** Whether {@code v} is a value this setting takes. */
    boolean takes(JsonNode v) {
      return switch (kind) {
        case SWITCH -> v.isBoolean();
        case CHOICE, RELAY -> v.isString() && order.contains(v.stringValue());
        case NUMBER -> v.isIntegralNumber() && v.canConvertToLong() && v.longValue() >= 1;
      };
    }

    /** Whether {@code next} is at least as strict as {@code now}, both values this setting takes. */
    boolean asStrict(JsonNode next, JsonNode now) {
      return switch (kind) {
        case SWITCH -> next.booleanValue() == now.booleanValue()
            || String.valueOf(next.booleanValue()).equals(order.get(1));
        case CHOICE -> order.indexOf(next.stringValue()) >= order.indexOf(now.stringValue());
        case NUMBER -> next.longValue() <= now.longValue();
        case RELAY -> next.stringValue().equals(now.stringValue()) || "auto".equals(now.stringValue());
      };
    }

    /** Whether {@code v} is as strict as any value this setting takes. */
    boolean strictest(JsonNode v) {
      return switch (kind) {
        case SWITCH -> String.valueOf(v.booleanValue()).equals(order.get(1));
        case CHOICE -> v.stringValue().equals(order.getLast());
        case NUMBER -> v.longValue() <= 1;
        case RELAY -> false;
      };
    }
  }

  private static final List<String> ENVS = List.of("dev", "stage", "prod");
  private static final List<String> ALLOWED = List.of("allowed", "not-allowed");
  /** The settings of a policy as the Team Service keeps them, in the order the prompt names them. */
  private static final Map<String, Setting> SETTINGS = settings();
  /**
   * GateRook's default policy, which the Team Service applies to every setting a policy doesn't
   * state: an organization's empty policy is exactly these.
   */
  private static final ObjectNode DEFAULTS = defaults();
  /**
   * Settings older versions knew that nothing reads any more: {@code join.auto}, which let people of a company's
   * domains join without an admin, until joining became by invitation only (the owner's decision of 2026-11-21). A
   * policy this computer signs states none of them, and what an older history states is left out of every
   * comparison.
   */
  private static final Set<String> RETIRED = Set.of("join.auto");
  /** How many loosened settings a prompt names; it says how many more there are. */
  private static final int NAMED = 3;

  private OrgPolicies() {}

  /**
   * An organization's policy as it is in force: the defaults with the values {@code policy} states in
   * their place, settings this version doesn't know included. Every setting this version knows is in it.
   */
  public static ObjectNode complete(JsonNode policy) {
    ObjectNode out = DEFAULTS.deepCopy();
    if (policy != null && policy.isObject()) {
      merge(out, policy);
    }
    return withoutRetired(out);
  }

  /**
   * {@code policy} without the {@linkplain #RETIRED retired settings} it states, in place: an object they leave empty
   * goes too.
   */
  public static ObjectNode withoutRetired(ObjectNode policy) {
    for (String path : RETIRED) {
      String[] parts = path.split("\\.");
      List<ObjectNode> chain = new ArrayList<>();
      ObjectNode at = policy;
      for (int i = 0; i < parts.length - 1 && at != null; i++) {
        chain.add(at);
        at = at.get(parts[i]) instanceof ObjectNode inner ? inner : null;
      }
      if (at == null || !at.has(parts[parts.length - 1])) {
        continue;
      }
      at.remove(parts[parts.length - 1]);
      for (int i = parts.length - 2; i >= 0 && at.isEmpty(); i--) {
        chain.get(i).remove(parts[i]);
        at = chain.get(i);
      }
    }
    return policy;
  }

  /** The settings {@code next}, an organization's new policy, loosens against {@code now}, the one in force. */
  public static List<Loosened> organization(JsonNode now, JsonNode next) {
    return compare(leaves(complete(now)), leaves(complete(next)));
  }

  /**
   * The settings a team's new overrides {@code next} loosen against its overrides in force {@code now}, where its
   * organization's policy is {@code org}: compared by what the team's shares get, a setting's override where it is
   * at least as strict as the organization's value, and the organization's value otherwise.
   */
  public static List<Loosened> team(JsonNode org, JsonNode now, JsonNode next) {
    Map<String, JsonNode> base = leaves(complete(org));
    return compare(effective(base, leaves(now)), effective(base, leaves(next)));
  }

  /** Signed settings of one scope, including the built-in defaults and stricter team overrides. */
  static boolean permits(Map<String, JsonNode> policy, String mode, String env, boolean external) {
    if (policy.isEmpty()) return false;
    JsonNode enabled = policy.get("sharing.enabled");
    JsonNode selected = policy.get("modes." + mode + "." + env);
    JsonNode outside = policy.get("sharing.external." + env);
    return enabled != null && enabled.asBoolean(false) && selected != null && "allowed".equals(selected.asString())
        && (!external || outside != null && "allowed".equals(outside.asString()));
  }

  static Map<String, JsonNode> enforced(com.gaterook.teams.protocol.OrgState state, String team) {
    if (state.deleted() || team != null && !state.teams().containsKey(team)) {
      return Map.of();
    }
    Map<String, JsonNode> base = leaves(complete(state.policy()));
    Map<String, JsonNode> values = team == null ? base : effective(base, leaves(state.teams().get(team).policy()));
    for (Setting setting : SETTINGS.values()) {
      JsonNode value = values.get(setting.path());
      if (value == null || !setting.takes(value)) return Map.of();
    }
    return Map.copyOf(values);
  }

  static Map<String, JsonNode> enforced(com.gaterook.teams.protocol.OrgState state, String team,
      com.gaterook.teams.protocol.Distribution plan) {
    return enforcedScopes(state, team, plan == null ? List.of() : plan.audience().teams());
  }

  /** Both copying credentials and serving from an assigned host must be allowed in every selected scope. */
  public static boolean hostCopiesAllowed(com.gaterook.teams.protocol.OrgState state,
      com.gaterook.teams.protocol.Distribution.Audience audience, String env, boolean external) {
    var policy = enforcedScopes(state, audience.team(), audience.teams());
    var serve = policy.get("proxies.serve." + env);
    return !"prod".equals(env) && permits(policy, "copy", env, external) && serve != null && "allowed".equals(serve.asString());
  }

  private static Map<String, JsonNode> enforcedScopes(com.gaterook.teams.protocol.OrgState state, String team,
      List<String> scopes) {
    Map<String, JsonNode> values = enforced(state, team);
    for (String scope : scopes) {
      Map<String, JsonNode> limits = enforced(state, scope);
      if (limits.isEmpty() || values.isEmpty()) return Map.of();
      var route = SETTINGS.get("transport.relay");
      JsonNode a = values.get(route.path());
      JsonNode b = limits.get(route.path());
      if (!route.asStrict(a, b) && !route.asStrict(b, a)) return Map.of();
      values = effective(values, limits);
    }
    return Map.copyOf(values);
  }

  /** Puts the members of {@code from} into {@code into}: objects member by member, every other value in place. */
  private static void merge(ObjectNode into, JsonNode from) {
    for (var member : from.properties()) {
      JsonNode mine = into.get(member.getKey());
      if (mine instanceof ObjectNode inner && member.getValue().isObject()) {
        merge(inner, member.getValue());
      } else {
        into.set(member.getKey(), member.getValue().deepCopy());
      }
    }
  }

  /**
   * The loosened settings for the prompt: the first few by name, then how many more, so the prompt stays one short
   * line ("sharing is on; production shares last up to 365 days and 4 more settings").
   */
  public static String words(List<Loosened> loosened) {
    List<String> named = new ArrayList<>();
    int unnamed = 0;
    for (Loosened l : loosened) {
      if (l.words() != null && named.size() < NAMED) {
        named.add(l.words());
      } else {
        unnamed++;
      }
    }
    if (named.isEmpty()) {
      return unnamed == 1 ? "one setting that GateRook can't name" : unnamed + " settings that GateRook can't name";
    }
    String out = String.join("; ", named);
    return unnamed == 0 ? out : out + " and " + unnamed + (unnamed == 1 ? " more setting" : " more settings");
  }

  private static List<Loosened> compare(Map<String, JsonNode> before, Map<String, JsonNode> after) {
    Set<String> paths = new LinkedHashSet<>();
    for (String path : SETTINGS.keySet()) {
      if (before.containsKey(path) || after.containsKey(path)) {
        paths.add(path);
      }
    }
    List<String> others = new ArrayList<>();
    for (String path : union(before.keySet(), after.keySet())) {
      if (!SETTINGS.containsKey(path)) {
        others.add(path);
      }
    }
    Collections.sort(others);
    paths.addAll(others);
    List<Loosened> out = new ArrayList<>();
    for (String path : paths) {
      JsonNode was = before.get(path);
      JsonNode is = after.get(path);
      Setting s = SETTINGS.get(path);
      boolean looser;
      if (s == null) {
        looser = !same(was, is);
      } else if (is == null || !s.takes(is)) {
        looser = true;
      } else if (was == null || !s.takes(was)) {
        looser = !s.strictest(is);
      } else {
        looser = !s.asStrict(is, was);
      }
      if (looser) {
        out.add(new Loosened(path, s == null || is == null || !s.takes(is) ? null : words(path, is)));
      }
    }
    return out;
  }

  /** What a team's shares get: each override at least as strict as its organization's value, else that value. */
  private static Map<String, JsonNode> effective(Map<String, JsonNode> org, Map<String, JsonNode> team) {
    Map<String, JsonNode> out = new LinkedHashMap<>(org);
    team.forEach((path, v) -> {
      Setting s = SETTINGS.get(path);
      JsonNode base = org.get(path);
      if (s == null || base == null || !s.takes(v) || !s.takes(base) || s.asStrict(v, base)) {
        out.put(path, v);
      }
    });
    return out;
  }

  /**
   * The values of a policy by their dotted paths: every member that isn't an object of further members, but the
   * {@linkplain #RETIRED retired settings}.
   */
  private static Map<String, JsonNode> leaves(JsonNode policy) {
    Map<String, JsonNode> out = new LinkedHashMap<>();
    if (policy != null && policy.isObject()) {
      walk(policy, "", out);
    }
    out.keySet().removeAll(RETIRED);
    return out;
  }

  private static void walk(JsonNode node, String prefix, Map<String, JsonNode> out) {
    for (var member : node.properties()) {
      String path = prefix.isEmpty() ? member.getKey() : prefix + "." + member.getKey();
      if (member.getValue().isObject() && !member.getValue().isEmpty()) {
        walk(member.getValue(), path, out);
      } else {
        out.put(path, member.getValue());
      }
    }
  }

  private static Set<String> union(Set<String> a, Set<String> b) {
    Set<String> out = new LinkedHashSet<>(a);
    out.addAll(b);
    return out;
  }

  /** Whether two values of a setting this version doesn't know are the same, whatever form a number took. */
  private static boolean same(JsonNode a, JsonNode b) {
    if (a == null || b == null) {
      return a == b;
    }
    if (a.isNumber() && b.isNumber()) {
      return a.decimalValue().compareTo(b.decimalValue()) == 0;
    }
    if (a.isContainer() || b.isContainer()) {
      try {
        return Jcs.text(a).equals(Jcs.text(b));
      } catch (ProtocolException e) {
        return false;
      }
    }
    return a.equals(b);
  }

  /** A loosened setting's new value in words: what it lets happen now. */
  private static String words(String path, JsonNode v) {
    String env = env(path);
    String choice = v.isString() ? v.stringValue() : "";
    boolean allowed = "allowed".equals(choice);
    long n = v.isIntegralNumber() ? v.longValue() : 0;
    String setting = env == null ? path : path.replace("." + envKey(path), "");
    return switch (setting) {
      case "hosting.approval" -> "admins".equals(choice)
          ? "any organization administrator can authorize a host to receive credentials from an assigned host while the endpoint owner is offline"
          : "the endpoint owner approves new hosts";
      case "sharing.enabled" -> v.booleanValue() ? "sharing is on" : "sharing is off";
      case "sharing.external" -> allowed ? env + " shares may go to people outside the organization"
          : env + " shares go to the organization's own people only";
      case "modes.remote" -> allowed ? env + " endpoints may be shared by remote access"
          : env + " endpoints aren't shared by remote access";
      case "modes.copy" -> allowed ? "copies of " + env + " endpoints may be shared"
          : "copies of " + env + " endpoints aren't shared";
      case "remote.access" -> "anytime".equals(choice) ? "people use " + env + " shares at any time"
          : "people ask before each use of a " + env + " share";
      case "lease.days.default" -> "a copy of a " + env + " endpoint runs " + days(n) + " on a lease by default";
      case "lease.days.max" -> "a copy of a " + env + " endpoint runs up to " + days(n) + " on a lease";
      case "verification.code" -> switch (choice) {
        case "never" -> "nobody compares security codes for " + env + " shares";
        case "new-devices" -> "security codes are compared only for new devices on " + env + " shares";
        default -> "security codes are compared for every device on " + env + " shares";
      };
      case "reconfirm.days" -> "people confirm who they are every " + days(n) + " for " + env + " shares";
      case "share.maxDays" -> env + " shares last up to " + days(n);
      case "updates.widen" -> "auto".equals(choice) ? "tools added later join " + env + " shares by themselves"
          : "tools added later wait for a confirmation before they join " + env + " shares";
      case "proxies.serve" -> allowed ? "hosts may serve " + env + " endpoints" : "hosts don't serve " + env
          + " endpoints";
      case "proxies.relay" -> allowed ? "members' computers may relay sessions"
          : "no member's computer relays sessions";
      case "remote.limits.callsPerMinute" -> "teammates make up to " + n + " calls a minute";
      case "remote.limits.concurrent" -> "teammates make up to " + n + " calls at once";
      case "remote.limits.bytesPerHour" -> "teammates get up to " + n + " bytes an hour";
      case "copy.requireProtection" -> v.booleanValue() ? "copies go only to computers that protect GateRook's key"
          : "copies may go to computers that don't protect GateRook's key";
      case "recipient.showSettings" -> v.booleanValue() ? "people who receive a copy see its settings"
          : "people who receive a copy don't see its settings";
      case "transport.relay" -> switch (choice) {
        case "relay-only" -> "sessions go through a relay only";
        case "direct-only" -> "sessions go directly only";
        default -> "sessions go directly or through a relay";
      };
      case "invite.members" -> v.booleanValue() ? "members may invite people" : "only admins invite people";
      default -> null;
    };
  }

  private static String days(long n) {
    return n == 1 ? "1 day" : n + " days";
  }

  /** The environment a setting is of, in words ({@code production}); {@code null} for one of every environment. */
  private static String env(String path) {
    return switch (envKey(path)) {
      case "dev" -> "development";
      case "stage" -> "staging";
      case "prod" -> "production";
      default -> null;
    };
  }

  private static String envKey(String path) {
    for (String part : path.split("\\.")) {
      if (ENVS.contains(part)) {
        return part;
      }
    }
    return "";
  }

  private static Map<String, Setting> settings() {
    Map<String, Setting> m = new LinkedHashMap<>();
    add(m, "hosting.approval", Kind.CHOICE, "admins", "owner");
    add(m, "sharing.enabled", Kind.SWITCH, "true", "false");
    for (String env : ENVS) {
      add(m, "sharing.external." + env, Kind.CHOICE, ALLOWED.toArray(String[]::new));
      add(m, "modes.remote." + env, Kind.CHOICE, ALLOWED.toArray(String[]::new));
      add(m, "modes.copy." + env, Kind.CHOICE, ALLOWED.toArray(String[]::new));
      add(m, "remote.access." + env, Kind.CHOICE, "anytime", "ask");
      add(m, "lease.days." + env + ".default", Kind.NUMBER);
      add(m, "lease.days." + env + ".max", Kind.NUMBER);
      add(m, "verification.code." + env, Kind.CHOICE, "never", "new-devices", "always");
      add(m, "reconfirm.days." + env, Kind.NUMBER);
      add(m, "share.maxDays." + env, Kind.NUMBER);
      add(m, "updates.widen." + env, Kind.CHOICE, "auto", "confirm");
      add(m, "proxies.serve." + env, Kind.CHOICE, ALLOWED.toArray(String[]::new));
    }
    add(m, "proxies.relay", Kind.CHOICE, ALLOWED.toArray(String[]::new));
    add(m, "remote.limits.callsPerMinute", Kind.NUMBER);
    add(m, "remote.limits.concurrent", Kind.NUMBER);
    add(m, "remote.limits.bytesPerHour", Kind.NUMBER);
    add(m, "copy.requireProtection", Kind.SWITCH, "false", "true");
    add(m, "recipient.showSettings", Kind.SWITCH, "true", "false");
    add(m, "transport.relay", Kind.RELAY, "auto", "relay-only", "direct-only");
    add(m, "invite.members", Kind.SWITCH, "true", "false");
    return Collections.unmodifiableMap(m);
  }

  private static void add(Map<String, Setting> m, String path, Kind kind, String... order) {
    m.put(path, new Setting(path, kind, List.of(order)));
  }

  /**
   * GateRook's default policy, setting by setting; the Team Service's is the same. People outside the organization
   * may use shares of every environment, production included (the owner's decision of 2026-11-21): an admin who
   * wants otherwise locks it in the policy.
   */
  private static ObjectNode defaults() {
    ObjectNode p = TeamsJson.object();
    p.putObject("hosting").put("approval", "owner");
    ObjectNode sharing = p.putObject("sharing");
    sharing.put("enabled", true);
    perEnv(sharing.putObject("external"), "allowed", "allowed", "allowed");
    ObjectNode modes = p.putObject("modes");
    perEnv(modes.putObject("remote"), "allowed", "allowed", "allowed");
    perEnv(modes.putObject("copy"), "allowed", "allowed", "not-allowed");
    ObjectNode remote = p.putObject("remote");
    perEnv(remote.putObject("access"), "anytime", "anytime", "ask");
    ObjectNode limits = remote.putObject("limits");
    limits.put("callsPerMinute", 60);
    limits.put("concurrent", 4);
    limits.put("bytesPerHour", 64L * 1024 * 1024);
    ObjectNode days = p.putObject("lease").putObject("days");
    for (String env : ENVS) {
      ObjectNode d = days.putObject(env);
      d.put("default", env.equals("prod") ? 1 : 7);
      d.put("max", env.equals("prod") ? 3 : 30);
    }
    perEnv(p.putObject("verification").putObject("code"), "never", "never", "new-devices");
    ObjectNode reconfirm = p.putObject("reconfirm").putObject("days");
    reconfirm.put("dev", 30);
    reconfirm.put("stage", 30);
    reconfirm.put("prod", 7);
    p.putObject("copy").put("requireProtection", true);
    p.putObject("recipient").put("showSettings", false);
    p.putObject("transport").put("relay", "auto");
    p.putObject("invite").put("members", true);
    ObjectNode maxDays = p.putObject("share").putObject("maxDays");
    maxDays.put("dev", 365);
    maxDays.put("stage", 365);
    maxDays.put("prod", 90);
    perEnv(p.putObject("updates").putObject("widen"), "auto", "auto", "confirm");
    ObjectNode proxies = p.putObject("proxies");
    proxies.put("relay", "allowed");
    perEnv(proxies.putObject("serve"), "allowed", "allowed", "not-allowed");
    return p;
  }

  private static void perEnv(ObjectNode node, String dev, String stage, String prod) {
    node.put("dev", dev);
    node.put("stage", stage);
    node.put("prod", prod);
  }
}
