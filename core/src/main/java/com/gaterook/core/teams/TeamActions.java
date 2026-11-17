package com.gaterook.core.teams;

import com.gaterook.core.platform.ProblemException;
import com.gaterook.teams.protocol.B64;
import com.gaterook.teams.protocol.Hashes;
import com.gaterook.teams.protocol.TeamsJson;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Set;
import org.springframework.stereotype.Service;
import tools.jackson.databind.node.ObjectNode;

/**
 * The team actions a person confirms to the operating system before they happen (docs/teams.md §6): approving a
 * teammate's request, accepting a proxy role, changing how a share runs, and sharing more tools. The desktop's main
 * process asks for the action's description, shows it in the system's verification prompt, and only then runs it.
 *
 * <p>The description is made here, from what this home verified itself, never from words the page sent. It comes
 * with {@code confirmed}, a digest of everything the description stands for (the requester's device and address, the
 * designation's id, the tools to add). Running the action takes that digest back and happens only if the same facts
 * still hold, so what the Team Service or the page changed in between is never what runs.
 */
@Service
public class TeamActions {

  /**
   * One action. {@code kind}: {@code approve-request} ({@code share}, {@code request}), {@code accept-proxy}
   * ({@code org}), {@code share-settings} ({@code share} and the settings to change), {@code share-new-tools}
   * ({@code share}).
   */
  public record Action(String kind, String share, String request, String org, String approvals, String access,
      String updates) {}

  /**
   * What the person is asked to confirm.
   *
   * @param text      the rest of the sentence "GateRook is trying to …"
   * @param confirmed what the text stands for; {@link #run} takes it back
   */
  public record Described(String text, String confirmed) {}

  /** The description and the facts an action will be run with. */
  private record Prepared(String text, String device, String address, String designation, List<String> tools) {}

  private static final Set<String> KINDS = Set.of("approve-request", "accept-proxy", "share-settings",
      "share-new-tools");
  private static final int LABEL = 80;

  private final Shares shares;
  private final Proxies proxies;
  private final Organizations orgs;

  public TeamActions(Shares shares, Proxies proxies, Organizations orgs) {
    this.shares = shares;
    this.proxies = proxies;
    this.orgs = orgs;
  }

  /**
   * What the action does, for the system's prompt.
   *
   * @throws ProblemException when the action can't be taken (an unknown request, a request that doesn't verify)
   */
  public Described describe(Action a) {
    Prepared p = prepare(a);
    return new Described(p.text(), digest(a, p));
  }

  /**
   * Runs the action the person confirmed; the desktop called {@link #describe} and verified the person first.
   *
   * @throws ProblemException 409 when what {@code confirmed} stands for no longer holds
   */
  public Object run(Action a, String confirmed) {
    Prepared p = prepare(a);
    if (confirmed == null || !Hashes.same(digest(a, p).getBytes(StandardCharsets.US_ASCII),
        confirmed.getBytes(StandardCharsets.US_ASCII))) {
      throw ProblemException.conflict("Changed meanwhile", "This changed while you were confirming it. Look at it "
          + "again, then confirm.");
    }
    return switch (a.kind()) {
      case "approve-request" -> shares.approve(a.share(), a.request(), p.device(), p.address());
      case "accept-proxy" -> proxies.accept(a.org(), p.designation());
      case "share-settings" -> shares.update(a.share(), a.approvals(), a.access(), a.updates());
      default -> shares.shareNewTools(a.share(), p.tools());
    };
  }

  private Prepared prepare(Action a) {
    check(a);
    return switch (a.kind()) {
      case "approve-request" -> {
        Shares.Request r = shares.request(a.share(), a.request());
        if (r.problem() != null) {
          throw ProblemException.conflict("Can't approve", r.problem());
        }
        Shares.Share s = share(a.share());
        yield new Prepared("share " + quoted(s.title()) + " with " + label(r.email())
            + (r.external() ? ", who is outside your organization" : "")
            + ("recipient".equals(s.approvals()) ? ", and run their calls without your approval" : ""),
            r.device(), r.email(), null, List.of());
      }
      case "accept-proxy" -> {
        Proxies.Designation d = proxies.designation(a.org());
        boolean relay = d.roles().contains("relay");
        boolean serve = d.roles().contains("serve");
        yield new Prepared("let " + quoted(orgs.get(a.org()).name()) + " use this computer "
            + (relay && serve ? "to relay encrypted sessions and serve shared endpoints"
                : serve ? "to serve shared endpoints" : "to relay encrypted sessions")
            + (d.admin() == null ? "" : ", as " + label(d.admin()) + " asked"), null, null, d.id(), List.of());
      }
      case "share-settings" -> {
        Shares.Share s = share(a.share());
        List<String> changes = new java.util.ArrayList<>();
        if (a.approvals() != null && !a.approvals().equals(s.approvals())) {
          changes.add("recipient".equals(a.approvals()) ? "teammates' calls run on this computer without your "
              + "approval" : "you approve teammates' calls again");
        }
        if (a.access() != null && !a.access().equals(s.access())) {
          changes.add("anytime".equals(a.access()) ? "approved people connect at any time"
              : "people ask you before each use");
        }
        if (a.updates() != null && !a.updates().equals(s.updates())) {
          changes.add("auto".equals(a.updates()) ? "tools added later are shared automatically"
              : "tools added later wait for your confirmation");
        }
        if (changes.isEmpty()) {
          throw ProblemException.conflict("Nothing to change", quoted(s.title()) + " already has these settings.");
        }
        yield new Prepared("change " + quoted(s.title()) + ": " + String.join("; ", changes), null, null, null,
            List.of());
      }
      default -> {
        Shares.Share s = share(a.share());
        List<String> added = s.newTools();
        if (added.isEmpty()) {
          throw ProblemException.conflict("Nothing new", quoted(s.title()) + " already shares every tool that is "
              + "on.");
        }
        long people = s.grants().stream().filter(g -> "live".equals(g.state())).count();
        yield new Prepared("share " + added.size() + (added.size() == 1 ? " more tool" : " more tools") + " of "
            + quoted(s.title()) + (people == 0 ? "" : " with " + people + (people == 1 ? " person" : " people"))
            + ": " + String.join(", ", added.subList(0, Math.min(3, added.size()))
                .stream().map(TeamActions::label).toList()) + (added.size() > 3 ? " and others" : ""),
            null, null, null, added);
      }
    };
  }

  /** A digest of the action and of everything its description stands for. */
  private static String digest(Action a, Prepared p) {
    ObjectNode facts = TeamsJson.object();
    facts.put("kind", a.kind()).put("share", a.share()).put("request", a.request()).put("org", a.org())
        .put("approvals", a.approvals()).put("access", a.access()).put("updates", a.updates())
        .put("text", p.text()).put("device", p.device()).put("address", p.address())
        .put("designation", p.designation());
    p.tools().forEach(facts.putArray("tools")::add);
    return B64.encode(Hashes.sha256(TeamsJson.MAPPER.writeValueAsBytes(facts)));
  }

  private Shares.Share share(String id) {
    return shares.list().stream().filter(s -> s.id().equals(id)).findFirst().orElseThrow(() ->
        ProblemException.notFound("No such share", "This share isn't offered from this computer."));
  }

  private static String quoted(String name) {
    return "“" + label(name) + "”";
  }

  /**
   * A name as the system's prompt may show it: one line of at most {@value #LABEL} characters, without control or
   * formatting characters (which could reorder or hide the prompt's words).
   */
  static String label(String name) {
    if (name == null) {
      return "this person";
    }
    StringBuilder out = new StringBuilder();
    name.codePoints().forEach(c -> {
      int type = Character.getType(c);
      boolean hidden = type == Character.CONTROL || type == Character.FORMAT || type == Character.SURROGATE
          || type == Character.PRIVATE_USE || type == Character.UNASSIGNED || type == Character.LINE_SEPARATOR
          || type == Character.PARAGRAPH_SEPARATOR;
      if (hidden) {
        return;
      }
      out.appendCodePoint(Character.isWhitespace(c) || c == '“' || c == '”' ? ' ' : c);
    });
    String t = out.toString().strip().replaceAll(" {2,}", " ");
    if (t.isEmpty()) {
      return "(no name)";
    }
    return t.codePointCount(0, t.length()) > LABEL ? t.substring(0, t.offsetByCodePoints(0, LABEL)) + "…" : t;
  }

  private static void check(Action a) {
    if (a == null || a.kind() == null || !KINDS.contains(a.kind())) {
      throw ProblemException.unprocessable("Unknown action", "GateRook doesn't know this action.", "/kind");
    }
    boolean needsShare = !a.kind().equals("accept-proxy");
    if (needsShare && (a.share() == null || a.share().isBlank())) {
      throw ProblemException.unprocessable("Share needed", "Name the share.", "/share");
    }
    if (a.kind().equals("approve-request") && (a.request() == null || a.request().isBlank())) {
      throw ProblemException.unprocessable("Request needed", "Name the request.", "/request");
    }
    if (a.kind().equals("accept-proxy") && (a.org() == null || a.org().isBlank())) {
      throw ProblemException.unprocessable("Organization needed", "Name the organization.", "/org");
    }
  }
}
