package com.gaterook.teams.protocol;

import java.time.Instant;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ObjectNode;

/** The administrator's immutable assignment of hosts and clients for one shared endpoint. */
public record Distribution(String root, Audience audience, List<Participant> participants, String access,
    String approvals, String parentGrant, long revision) {

  public static final int MAX_PARTICIPANTS = 51;

  public record Audience(String kind, List<String> teams, List<String> addresses) {
    public Audience {
      teams = unique(teams, false);
      addresses = unique(addresses, true);
      if (!("organization".equals(kind) && teams.isEmpty() && addresses.isEmpty()
          || "teams".equals(kind) && !teams.isEmpty() && addresses.isEmpty()
          || "people".equals(kind) && teams.isEmpty() && !addresses.isEmpty())) {
        throw malformed("Choose a company, one or more teams, or one or more people");
      }
    }

    public String team() {
      return teams.size() == 1 ? teams.getFirst() : null;
    }
  }

  public record Participant(String address, String role) {
    public Participant {
      address = Addresses.normalize(address);
      if (!("host".equals(role) || "client".equals(role))) throw malformed("Choose Host or Client for each person");
    }
  }

  public Distribution {
    if (revision < 1 || !TeamsJson.isId(root) || !root.startsWith("sh_") || audience == null
        || parentGrant != null && (!TeamsJson.isId(parentGrant) || !parentGrant.startsWith("gr_"))) {
      throw malformed("The distribution has an invalid share, audience or parent grant");
    }
    if (!("anytime".equals(access) || "ask".equals(access))
        || !("host".equals(approvals) || "recipient".equals(approvals))) {
      throw malformed("The distribution has unknown access settings");
    }
    if (participants == null || participants.isEmpty() || participants.size() > MAX_PARTICIPANTS
        || participants.stream().anyMatch(java.util.Objects::isNull)) throw malformed("The participant list is invalid");
    participants = List.copyOf(participants);
    if (participants.stream().map(Participant::address).distinct().count() != participants.size()
        || participants.stream().noneMatch(p -> "host".equals(p.role()))) {
      throw malformed("List each person once and assign at least one host");
    }
  }

  public boolean assigned(String address, String role) {
    return participants.stream().anyMatch(p -> Addresses.same(p.address(), address) && p.role().equals(role));
  }

  public Distribution withParent(String grant) {
    return new Distribution(root, audience, participants, access, approvals, grant, revision);
  }

  /** Resolves an audience against a verified snapshot; the creator always participates. Values mark external people. */
  public Map<String, Boolean> resolve(OrgState state, String creatorAccount, Instant at) {
    OrgState.Member creator = state.members().get(creatorAccount);
    if (state.deleted() || creator == null || !state.admin(creatorAccount)) {
      throw malformed("An active administrator must create this share");
    }
    if (!state.teams().keySet().containsAll(audience.teams())) throw malformed("A selected team no longer exists");
    Map<String, Boolean> roster = roster(state, creator.address(), at);
    Set<String> selected = new LinkedHashSet<>(participants.stream().map(Participant::address).toList());
    if (!roster.keySet().equals(selected) || !selected.containsAll(audience.addresses())) {
      throw malformed("The company roster changed; review the people and their roles again");
    }
    String byCode = emailCodeHost(state, creator.address());
    if (byCode != null) {
      throw malformed(byCode + " signs in with a code GateRook emails, so can't be a host. Make them a client.");
    }
    return Map.copyOf(roster);
  }

  /**
   * The first host of this plan other than its creator whom only GateRook's emailed code vouches for ({@link
   * #byEmailCode}), or {@code null}: a host other than the creator gets a sealed copy and serves the clients, which
   * such a person never does (the owner's decision of 2026-11-21).
   */
  public String emailCodeHost(OrgState state, String creatorAddress) {
    for (Participant p : participants) {
      if ("host".equals(p.role()) && !Addresses.same(p.address(), creatorAddress) && byEmailCode(state, p.address())) {
        return p.address();
      }
    }
    return null;
  }

  /**
   * Whether only GateRook's emailed code vouches for the person at {@code address} in {@code state}: a member whose
   * account is an emailed code's, or somebody not yet a member at an address only an emailed code may vouch for. Such
   * a person never hosts a share, and no copy goes to them (the owner's decision of 2026-11-21).
   */
  public static boolean byEmailCode(OrgState state, String address) {
    for (OrgState.Member m : state.members().values()) {
      if (Addresses.same(m.address(), address)) {
        return EmailIdentity.PROVIDER.equals(m.account().provider());
      }
    }
    try {
      return EmailIdentity.offeredFor(Addresses.normalize(address));
    } catch (RuntimeException e) {
      return false;
    }
  }

  /** Eligible clients now; later company or team members default to Client. A removed member cannot reconnect. */
  public Map<String, Boolean> clients(OrgState state, String creatorAddress, Instant at) {
    Map<String, Boolean> roster = roster(state, creatorAddress, at);
    roster.keySet().removeIf(a -> assigned(a, "host"));
    return Map.copyOf(roster);
  }

  public Map<String, Boolean> roster(OrgState state, String creatorAddress, Instant at) {
    Set<String> members = new LinkedHashSet<>();
    for (String id : audience.teams()) {
      OrgState.Team team = state.teams().get(id);
      if (team != null) members.addAll(team.members().keySet());
    }
    Map<String, Boolean> roster = new LinkedHashMap<>();
    state.members().forEach((key, member) -> {
      if (Addresses.same(member.address(), creatorAddress) || includes(member.address(), members.contains(key))) roster.put(member.address(), member.external());
    });
    state.invitations().values().stream().filter(i -> at.isBefore(i.until())).forEach(i -> {
      if (includes(i.address(), i.teams().stream().anyMatch(audience.teams()::contains))) roster.putIfAbsent(i.address(), i.external());
    });
    return roster;
  }

  private boolean includes(String address, boolean teamMember) {
    return switch (audience.kind()) {
      case "organization" -> true;
      case "teams" -> teamMember;
      default -> audience.addresses().contains(address);
    };
  }

  public ObjectNode toJson() {
    ObjectNode out = TeamsJson.object().put("root", root).put("revision", revision).put("access", access).put("approvals", approvals);
    ObjectNode a = out.putObject("audience").put("kind", audience.kind());
    var teams = a.putArray("teams");
    audience.teams().forEach(teams::add);
    var addresses = a.putArray("addresses");
    audience.addresses().forEach(addresses::add);
    var people = out.putArray("participants");
    participants.forEach(p -> people.addObject().put("address", p.address()).put("role", p.role()));
    if (parentGrant != null) out.put("parentGrant", parentGrant);
    return out;
  }

  public static Distribution parse(JsonNode node) {
    TeamsJson.onlyMembers(node, Set.of("root", "audience", "participants", "access", "approvals", "parentGrant", "revision"),
        "The distribution");
    JsonNode a = node.path("audience");
    TeamsJson.onlyMembers(a, Set.of("kind", "teams", "addresses"), "The audience");
    Audience audience = new Audience(a.path("kind").asString(""), strings(a.path("teams")), strings(a.path("addresses")));
    JsonNode people = node.path("participants");
    if (!people.isArray() || people.size() > MAX_PARTICIPANTS) throw malformed("The participant list is invalid");
    List<Participant> participants = new ArrayList<>();
    for (var p : people) {
      TeamsJson.onlyMembers(p, Set.of("address", "role"), "The participant");
      participants.add(new Participant(TeamsJson.text(p, "address", 320, "The participant"),
          TeamsJson.text(p, "role", 6, "The participant")));
    }
    return new Distribution(TeamsJson.id(node, "root", "The distribution"), audience, participants,
        TeamsJson.text(node, "access", 8, "The distribution"), TeamsJson.text(node, "approvals", 10, "The distribution"),
        node.has("parentGrant") ? TeamsJson.id(node, "parentGrant", "The distribution") : null,
        TeamsJson.integer(node, "revision", "The distribution"));
  }

  private static List<String> strings(JsonNode list) {
    if (!list.isArray() || list.size() > MAX_PARTICIPANTS) throw malformed("The audience list is invalid");
    List<String> out = new ArrayList<>();
    for (var s : list) {
      if (!s.isString()) throw malformed("The audience list contains an invalid value");
      out.add(s.asString());
    }
    return out;
  }

  private static List<String> unique(List<String> values, boolean addresses) {
    if (values == null || values.size() > MAX_PARTICIPANTS) throw malformed("The audience list is invalid");
    Set<String> ids = new LinkedHashSet<>();
    for (String value : values) {
      if (!addresses && !TeamsJson.isId(value)) throw malformed("The audience contains an invalid team");
      if (!ids.add(addresses ? Addresses.normalize(value) : value)) throw malformed("The audience contains a duplicate");
    }
    return List.copyOf(ids);
  }

  private static ProtocolException malformed(String message) {
    return new ProtocolException("malformed", message);
  }
}
