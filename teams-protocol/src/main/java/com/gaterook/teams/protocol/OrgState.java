package com.gaterook.teams.protocol;

import java.security.interfaces.ECPublicKey;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Collection;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ArrayNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * What an organization's verified log says, through its head (docs/teams.md §6): its kind, name and settings, the root
 * set and its threshold, the sources, the members, the teams with their members, the host roles, the open
 * invitations, the policies and whether it was deleted. Admins are derived from the root set, hosts from the host
 * roles, clients from the rest. A state is immutable; {@link OrgLog} makes the next one from it and an entry.
 *
 * <p>The state also holds every key that may sign the next operation ({@link #attested}): the root signers, the device
 * each member was admitted from or that took its place, and the computer of each host designation until the
 * designation's end. A device id is attested for one account at a time, and one key is one signer. A computer that
 * {@code device.remove} took out ({@link #removed}) is attested for nobody again in this organization.
 *
 * <p>Beside what the organization is, the state keeps what the order of entries needs: the operations that may still
 * be appended a second time (those whose end hasn't passed), the position of the last change of the root set, for
 * each account the position of the last entry that took something from it, and the position of the last entry that
 * narrowed something given to no account (an address's membership or invitation, a source, external members, whom
 * hosts admit), so that nothing signed before a removal or a narrowing undoes it.
 *
 * <p>A state can be kept as {@link #toJson} and read back with {@link #fromJson}: a log extended from the state read
 * back gives the same states as one extended from the state itself.
 */
public final class OrgState {

  /**
   * A root signer: a device of an admin, with what its enroll certificate said when the signers verified it, or the
   * recovery key, which has no account.
   */
  public record Signer(String id, ECPublicKey key, OrgOperation.Account account, String address, String organization,
      String certificate) {

    public boolean recovery() {
      return account == null;
    }

    public ObjectNode toJson() {
      return recovery() ? OrgOperation.recoverySigner(key)
          : OrgOperation.deviceSigner(key, account, address, organization, certificate);
    }
  }

  /** A company's source: a provider and a Workspace domain or an Entra tenant. */
  public record Source(String provider, String value) {

    /** Whether it is a domain (every provider's but Entra's, whose sources are tenants). */
    public boolean domain() {
      return "domain".equals(OrgOperation.sourceMember(provider));
    }
  }

  /**
   * How a source was bound: {@code create} (the creator's own, at the genesis), {@code account} (an admin's own domain
   * or tenant, from their enroll certificate) or {@code trusted} (a domain an admin trusts that isn't their own); by
   * the admin {@code account} with the address {@code address}, at {@code at}.
   */
  public record Binding(String how, String account, String address, Instant at) {}

  /**
   * A member: the account, the address, the Workspace domain or Entra tenant their certificate named ({@code null}
   * for none), the device they were admitted from (or the one an admin put in its place) with its key, and the
   * certificate of that device the signer verified; whether they are external; and how and when they were admitted
   * ({@code create}, {@code invite}, {@code request} or {@code offer}, by the operation {@code by}). Once that device
   * was {@linkplain #removed removed} the record still names it, and it signs nothing for the member: until an admin
   * puts another computer in its place, the history names none of theirs but their admin computers and the computer
   * of their host role.
   */
  public record Member(OrgOperation.Account account, String address, boolean external, String organization,
      String device, ECPublicKey key, String certificate, String how, String by, Instant since) {

    /** The same member on another computer: what {@code member.device} leaves. */
    Member on(String device, ECPublicKey key, String certificate) {
      return new Member(account, address, external, organization, device, key, certificate, how, by, since);
    }

    /** The same member as one of the company's own: what binding a source of theirs leaves. */
    Member internal() {
      return new Member(account, address, false, organization, device, key, certificate, how, by, since);
    }
  }

  /** One administrator's device-bound assignment for an endpoint share. */
  public record ShareHost(String assignment, String account, String address, String device, String role) {}

  /** The role changes on top of one owner-signed root revision, keyed by the affected account. */
  public record ShareHosts(String owner, String anchor, long baseRevision, long revision, Map<String, ShareHost> members) {
    public ShareHosts {
      members = Collections.unmodifiableMap(new LinkedHashMap<>(members));
    }
  }

  /** A team: its name, policy and members by account key, each {@code member} or {@code admin}. */
  public record Team(String id, String name, ObjectNode policy, int policyVersion, Map<String, String> members) {

    public Team {
      policy = policy.deepCopy();
      members = Collections.unmodifiableMap(new LinkedHashMap<>(members));
    }

    @Override
    public ObjectNode policy() {
      return policy.deepCopy();
    }
  }

  /**
   * A host role: an admin's designation of one computer of a member (for the organization, or with {@code team} for
   * one team), naming that {@code device} with its key and the certificate of it the admin verified. The role waits
   * until that computer accepts it, and then holds until {@code until}.
   */
  public record HostRole(String designation, String account, String team, String device, ECPublicKey key,
      String certificate, List<String> roles, Instant until, String designatedBy, Instant designatedAt,
      Instant acceptedAt) {

    public HostRole {
      roles = List.copyOf(roles);
    }

    public boolean accepted() {
      return acceptedAt != null;
    }

    /** The device that holds the role: the designated one, once it accepted; {@code null} before. */
    public String holder() {
      return accepted() ? device : null;
    }

    /** Whether the designation hasn't ended at {@code now}: until then it attests its computer. */
    public boolean stands(Instant now) {
      return now.isBefore(until);
    }

    /** Whether the role was accepted and hasn't ended at {@code now}. */
    public boolean holds(Instant now) {
      return accepted() && now.isBefore(until);
    }

    /** Whether it holds at {@code now} with the role {@code serve}: what makes someone a host. */
    public boolean serves(Instant now) {
      return holds(now) && roles.contains("serve");
    }

    /** Whether it holds at {@code now} with the role {@code relay}. */
    public boolean relays(Instant now) {
      return holds(now) && roles.contains("relay");
    }

    HostRole accept(Instant at) {
      return new HostRole(designation, account, team, device, key, certificate, roles, until, designatedBy,
          designatedAt, at);
    }
  }

  /** A device the log attests: the account it signs for, and its key. */
  public record Attested(String device, String account, ECPublicKey key) {}

  /** An open invitation, by the {@code member.invite} operation's id. */
  public record Invitation(String id, String address, boolean external, List<String> teams, Instant until, String by,
      Instant at) {
    public Invitation {
      teams = List.copyOf(teams);
    }

    /** The single team understood by older readers. */
    public String team() {
      return teams.size() == 1 ? teams.getFirst() : null;
    }

    Invitation withTeams(List<String> changed) {
      return new Invitation(id, address, external, changed, until, by, at);
    }
  }

  /**
   * What a member may do with shares (docs/teams.md §6): an {@code ADMIN} hosts for everything; a {@code HOST} for the
   * whole organization or, with {@code team}, for one team; a {@code CLIENT} goes through a host.
   */
  public record Access(Kind kind, String team) {

    public enum Kind { ADMIN, HOST, CLIENT }

    public static final Access ADMIN = new Access(Kind.ADMIN, null);
    public static final Access CLIENT = new Access(Kind.CLIENT, null);

    /** Whether this access hosts for a share of {@code teamId}, {@code null} being one of the whole organization. */
    public boolean hostsFor(String teamId) {
      return kind == Kind.ADMIN || kind == Kind.HOST && (team == null || team.equals(teamId));
    }

    /** {@code admin}, {@code host} or {@code client}, as the Team Service answers it. */
    public String wire() {
      return kind.name().toLowerCase(java.util.Locale.ROOT);
    }
  }

  private final String id;
  private final String kind;
  private final String creator;
  private final String name;
  private final boolean allowExternal;
  private final String admissionHosts;
  private final boolean deleted;
  private final Map<String, Signer> roots;
  private final int k;
  private final List<Source> sources;
  private final Map<Source, Binding> bindings;
  private final ObjectNode policy;
  private final int policyVersion;
  private final Map<String, Member> members;
  private final Map<String, Team> teams;
  private final Set<String> teamIds;
  private final Map<String, HostRole> hosts;
  private final Map<String, ShareHosts> shareHosts;
  private final Map<String, Invitation> invitations;
  private final Map<String, Long> applied;
  private final Map<String, Long> taken;
  private final Map<String, Long> narrowed;
  private final Set<String> removed;
  private final long rootChangedAt;
  private final long seq;
  private final String head;
  private final Instant headAt;
  private final String genesis;
  private final Instant createdAt;

  private OrgState(Builder b) {
    this(b, false);
  }

  /**
   * A state of what {@code b} holds: a copy, or with {@code view} the builder's own collections behind read-only
   * views, which follow the builder's later changes. A view lives only while one entry is checked against it.
   */
  private OrgState(Builder b, boolean view) {
    this.id = b.id;
    this.kind = b.kind;
    this.creator = b.creator;
    this.name = b.name;
    this.allowExternal = b.allowExternal;
    this.admissionHosts = b.admissionHosts;
    this.deleted = b.deleted;
    this.roots = Collections.unmodifiableMap(view ? b.roots : new LinkedHashMap<>(b.roots));
    this.k = b.k;
    this.sources = view ? Collections.unmodifiableList(b.sources) : List.copyOf(b.sources);
    this.bindings = Collections.unmodifiableMap(view ? b.bindings : new LinkedHashMap<>(b.bindings));
    this.policy = view ? b.policy : b.policy.deepCopy();
    this.policyVersion = b.policyVersion;
    this.members = Collections.unmodifiableMap(view ? b.members : new LinkedHashMap<>(b.members));
    this.teams = Collections.unmodifiableMap(view ? b.teams : new LinkedHashMap<>(b.teams));
    this.teamIds = Collections.unmodifiableSet(view ? b.teamIds : new LinkedHashSet<>(b.teamIds));
    this.shareHosts = Collections.unmodifiableMap(view ? b.shareHosts : new LinkedHashMap<>(b.shareHosts));
    this.hosts = Collections.unmodifiableMap(view ? b.hosts : new LinkedHashMap<>(b.hosts));
    this.invitations = Collections.unmodifiableMap(view ? b.invitations : new LinkedHashMap<>(b.invitations));
    this.applied = Collections.unmodifiableMap(view ? b.applied : new LinkedHashMap<>(b.applied));
    this.taken = Collections.unmodifiableMap(view ? b.taken : new LinkedHashMap<>(b.taken));
    this.narrowed = Collections.unmodifiableMap(view ? b.narrowed : new LinkedHashMap<>(b.narrowed));
    this.removed = Collections.unmodifiableSet(view ? b.removed : new LinkedHashSet<>(b.removed));
    this.rootChangedAt = b.rootChangedAt;
    this.seq = b.seq;
    this.head = b.head;
    this.headAt = b.headAt;
    this.genesis = b.genesis;
    this.createdAt = b.createdAt;
  }

  // --- What the log says ---------------------------------------------------------------------------------------

  public String id() {
    return id;
  }

  /** {@code company} or {@code group}. */
  public String kind() {
    return kind;
  }

  public boolean company() {
    return "company".equals(kind);
  }

  /** Immutable identity-provider account of the verified genesis signer, if this snapshot records it. */
  public String creator() {
    return creator;
  }

  /** Whether this is a current root device of the verified creator. A recovery key has no account. */
  public boolean creatorDevice(String signerId) {
    return belongsToCreator(creator, roots.get(signerId));
  }

  /** Whether already verified signatures over one root operation satisfy the current authorization rule. */
  public boolean hasRootQuorum(OrgOperation.Op op, Collection<String> verifiedSignerIds) {
    return hasRootQuorum(op, verifiedSignerIds, roots, k, company(), creator);
  }

  static boolean hasRootQuorum(OrgOperation.Op op, Collection<String> verifiedSignerIds, Map<String, Signer> roots,
      int k, boolean company, String creator) {
    if (!op.root()) return false;
    Set<String> ids = new LinkedHashSet<>(verifiedSignerIds);
    if (ids.size() != verifiedSignerIds.size() || ids.size() < k || !roots.keySet().containsAll(ids)) return false;
    if (op == OrgOperation.Op.COMPANY_DELETE && !company) return false;
    return !company || op == OrgOperation.Op.ROOT_CHANGE || ids.stream().anyMatch(id -> belongsToCreator(creator, roots.get(id)));
  }

  private static boolean belongsToCreator(String creator, Signer root) {
    return creator != null && root != null && !root.recovery() && creator.equals(root.account().key());
  }

  public String name() {
    return name;
  }

  public boolean allowExternal() {
    return allowExternal;
  }

  /** Whom hosts may admit through their shares: {@code none} or {@code internal}. */
  public String admissionHosts() {
    return admissionHosts;
  }

  public boolean deleted() {
    return deleted;
  }

  /** The root signers, by id, in the order they joined. */
  public Map<String, Signer> roots() {
    return roots;
  }

  /** How many root signers a root operation needs. */
  public int k() {
    return k;
  }

  public List<Source> sources() {
    return sources;
  }

  /** How and by whom a bound source was bound; empty for a source that isn't bound. */
  public Optional<Binding> binding(Source source) {
    return Optional.ofNullable(bindings.get(source));
  }

  /**
   * Whether a person is one of the company's own by what their certificate names (docs/teams.md §6): the Workspace
   * domain or Entra tenant {@code organization} of {@code provider} is a source, or the domain of {@code address}, the
   * address their identity provider vouches for, is one of the company's domains (whichever provider's). A group
   * has no sources.
   */
  public boolean own(String provider, String organization, String address) {
    // Whom only GateRook's emailed code vouches for is external in every company (the owner's decision of 2026-11-21),
    // whatever the company's domains: their address is at a public mail domain, which no company trusts.
    if (EmailIdentity.PROVIDER.equals(provider)) {
      return false;
    }
    return byOrganization(provider, organization) || byAddress(address);
  }

  /** Whether the Workspace domain or Entra tenant {@code organization} of {@code provider} is a source. */
  public boolean byOrganization(String provider, String organization) {
    return organization != null && sources.contains(new Source(provider, organization));
  }

  /** Whether the domain of {@code address} is one of the company's domains, whichever provider's. */
  public boolean byAddress(String address) {
    String domain = DomainNames.ofAddress(address);
    return domain != null && sources.stream().anyMatch(s -> s.domain() && s.value().equals(domain));
  }

  public ObjectNode policy() {
    return policy.deepCopy();
  }

  /** Only a signed organization policy can authorize its administrators to grant host access for an endpoint owner. */
  public boolean adminsApproveHosts() {
    return "admins".equals(policy.path("hosting").path("approval").asString(""));
  }

  public int policyVersion() {
    return policyVersion;
  }

  /** The members, by account key, in the order they joined. */
  public Map<String, Member> members() {
    return members;
  }

  /** The teams, by id, in the order they were made. */
  public Map<String, Team> teams() {
    return teams;
  }

  /** The host roles, designated or accepted, by account key. */
  public Optional<ShareHosts> shareHosts(String root) {
    return Optional.ofNullable(shareHosts.get(root));
  }

  public Map<String, HostRole> hosts() {
    return hosts;
  }

  /** The open invitations, by the id of the operation that made each. */
  public Map<String, Invitation> invitations() {
    return invitations;
  }

  /**
   * Whether an operation with this id was applied and could still be appended again. An operation whose end is
   * before the head's time is forgotten: no later entry can carry it, since time never goes back.
   */
  public boolean applied(String opId) {
    return applied.containsKey(opId);
  }

  /**
   * The position of the last entry that took something from the account (its removal from the organization, from a
   * team or from the root set, the end or replacement of its host designation, the replacement of its computer), or
   * -1. An operation that gives the account something applies only when it was signed at or after that position.
   */
  public long takenAt(String accountKey) {
    Long at = taken.get(accountKey);
    return at == null ? -1 : at;
  }

  /**
   * The position of the last entry that closed the address's way in, or -1: the removal of a member with this address
   * (whatever the reason) or the withdrawal of its invitation. An invitation of the address applies only when it was
   * signed at or after that position.
   */
  public long addressClosedAt(String address) {
    return narrowedAt(ADDRESS + address);
  }

  /**
   * The position of the last entry that unbound the source, or -1: binding it again applies only when it was signed
   * at or after that position.
   */
  public long sourceUnboundAt(Source source) {
    return narrowedAt(SOURCE + source.provider() + ":" + source.value());
  }

  /**
   * The position of the last entry that narrowed a setting, or -1: {@code allowExternal} (external members turned off)
   * or {@code admissionHosts} (hosts no longer admitting colleagues). Widening it again applies only when it was
   * signed at or after that position.
   */
  public long settingNarrowedAt(String setting) {
    return narrowedAt(SETTING + setting);
  }

  long narrowedAt(String key) {
    Long at = narrowed.get(key);
    return at == null ? -1 : at;
  }

  static final String ADDRESS = "address:";
  static final String SOURCE = "source:";
  static final String SETTING = "setting:";

  /** The position of the last entry that changed the root set: a root operation signed before it doesn't apply. */
  public long rootChangedAt() {
    return rootChangedAt;
  }

  /**
   * Whether {@code device.remove} took this computer out: it was removed from its account, and the log attests it for
   * nobody again, whatever an earlier entry named it for.
   */
  public boolean removed(String deviceId) {
    return removed.contains(deviceId);
  }

  /** The computers {@code device.remove} took out, in the order it did. */
  public Set<String> removedDevices() {
    return removed;
  }

  /** Whether a team with this id was ever made. */
  public boolean teamIdUsed(String teamId) {
    return teamIds.contains(teamId);
  }

  /** The head's position. */
  public long seq() {
    return seq;
  }

  /** The head's hash. */
  public String head() {
    return head;
  }

  /** When the head was appended. */
  public Instant headAt() {
    return headAt;
  }

  /** The genesis entry's hash. */
  public String genesis() {
    return genesis;
  }

  /** When the organization was created. */
  public Instant createdAt() {
    return createdAt;
  }

  /** The company code: what two people compare to know they see the same organization. */
  public String companyCode() {
    return OrgIds.companyCode(genesis);
  }

  // --- What follows from it ------------------------------------------------------------------------------------

  /** Whether the account has a device in the root set of an organization that wasn't deleted. */
  public boolean admin(String accountKey) {
    return !deleted && roots.values().stream().anyMatch(s -> !s.recovery() && s.account().key().equals(accountKey));
  }

  /** The admins' account keys, in the order their first device joined the root set. */
  public List<String> admins() {
    List<String> out = new ArrayList<>();
    for (Signer s : roots.values()) {
      if (!s.recovery() && !out.contains(s.account().key())) {
        out.add(s.account().key());
      }
    }
    return out;
  }

  /** The account's devices in the root set. */
  public List<Signer> rootDevices(String accountKey) {
    return roots.values().stream().filter(s -> !s.recovery() && s.account().key().equals(accountKey)).toList();
  }

  /** The recovery signer, if the root set has one. */
  public Optional<Signer> recovery() {
    return roots.values().stream().filter(Signer::recovery).findFirst();
  }

  /** Whether the account is a member of an organization that wasn't deleted. */
  public boolean member(String accountKey) {
    return !deleted && members.containsKey(accountKey);
  }

  /** The member's role in the team: {@code member}, {@code admin}, or {@code null} when not in it. */
  public String teamRole(String teamId, String accountKey) {
    Team t = teams.get(teamId);
    return t == null ? null : t.members().get(accountKey);
  }

  /** The account's host role when it serves at {@code now}. */
  public Optional<HostRole> serving(String accountKey, Instant now) {
    HostRole r = hosts.get(accountKey);
    return r != null && r.serves(now) ? Optional.of(r) : Optional.empty();
  }

  /** What the account may do with shares at {@code now}; empty when it isn't a member. */
  public Optional<Access> access(String accountKey, Instant now) {
    if (!member(accountKey)) {
      return Optional.empty();
    }
    if (admin(accountKey)) {
      return Optional.of(Access.ADMIN);
    }
    return Optional.of(serving(accountKey, now).map(r -> new Access(Access.Kind.HOST, r.team()))
        .orElse(Access.CLIENT));
  }

  /** Whether the account hosts for a share of {@code teamId} ({@code null}: of the whole organization) at {@code now}. */
  public boolean hostsFor(String accountKey, String teamId, Instant now) {
    return access(accountKey, now).map(a -> a.hostsFor(teamId)).orElse(false);
  }

  /** The host role a device holds at {@code now}, if any. */
  public Optional<HostRole> heldBy(String deviceId, Instant now) {
    return hosts.values().stream().filter(r -> r.holds(now) && deviceId.equals(r.holder())).findFirst();
  }

  /**
   * The device the log attests under this id at {@code at}, with the account it signs for (docs/teams.md §11): a
   * device of the root set, the device a member was admitted from or that an admin put in its place, or the computer
   * of an account's host designation until the designation's end, unless {@code device.remove} took it out. Nothing
   * else signs an operation, and nothing outside the log adds to it.
   */
  public Optional<Attested> attested(String deviceId, Instant at) {
    if (removed.contains(deviceId)) {
      return Optional.empty();
    }
    Signer root = roots.get(deviceId);
    if (root != null && !root.recovery()) {
      return Optional.of(new Attested(deviceId, root.account().key(), root.key()));
    }
    for (Member m : members.values()) {
      if (m.device().equals(deviceId)) {
        return Optional.of(new Attested(deviceId, m.account().key(), m.key()));
      }
    }
    for (HostRole r : hosts.values()) {
      if (r.device().equals(deviceId) && r.stands(at)) {
        return Optional.of(new Attested(deviceId, r.account(), r.key()));
      }
    }
    return Optional.empty();
  }

  /**
   * The devices the log attests for the account at {@code at}, by device id: the one it was admitted from, its
   * devices in the root set, and the computer of its host designation until the designation's end; none that
   * {@code device.remove} took out. A member's own operations are signed by one of them.
   */
  public Map<String, ECPublicKey> devices(String accountKey, Instant at) {
    Map<String, ECPublicKey> out = new LinkedHashMap<>();
    Member m = members.get(accountKey);
    if (m != null && !removed.contains(m.device())) {
      out.put(m.device(), m.key());
    }
    for (Signer s : rootDevices(accountKey)) {
      out.putIfAbsent(s.id(), s.key());
    }
    HostRole r = hosts.get(accountKey);
    if (r != null && r.stands(at) && !removed.contains(r.device())) {
      out.putIfAbsent(r.device(), r.key());
    }
    return Collections.unmodifiableMap(out);
  }

  /** Whether {@code thumbprint} is the thumbprint of a key in the root set, a device's or the recovery key's. */
  public boolean rootKey(String thumbprint) {
    return roots.values().stream().anyMatch(s -> EcKeys.thumbprint(s.key()).equals(thumbprint));
  }

  /**
   * The state as canonical JSON: everything a replay derived, so that two states can be compared byte for byte and
   * a state can be kept beside the entries it came from.
   */
  public ObjectNode toJson() {
    ObjectNode o = TeamsJson.object();
    o.put("id", id);
    o.put("kind", kind);
    if (creator != null) o.put("creator", creator);
    o.put("name", name);
    o.put("allowExternal", allowExternal);
    o.put("admissionHosts", admissionHosts);
    o.put("deleted", deleted);
    ArrayNode r = o.putArray("roots");
    roots.values().forEach(s -> r.add(s.toJson()));
    o.put("k", k);
    ArrayNode src = o.putArray("sources");
    sources.forEach(s -> {
      ObjectNode e = OrgOperation.source(s.provider(), s.value());
      Binding how = bindings.get(s);
      e.put("how", how.how());
      e.put("account", how.account());
      e.put("address", how.address());
      e.put("at", OrgEntry.formatTime(how.at()));
      src.add(e);
    });
    o.set("policy", policy.deepCopy());
    o.put("policyVersion", policyVersion);
    ArrayNode m = o.putArray("members");
    members.values().forEach(x -> {
      ObjectNode e = m.addObject();
      e.set("account", x.account().toJson());
      e.put("address", x.address());
      e.put("external", x.external());
      e.put("organization", x.organization());
      e.set("device", OrgOperation.device(x.key()));
      e.put("certificate", x.certificate());
      e.put("how", x.how());
      e.put("by", x.by());
      e.put("since", OrgEntry.formatTime(x.since()));
    });
    ArrayNode t = o.putArray("teams");
    teams.values().forEach(x -> {
      ObjectNode e = t.addObject();
      e.put("id", x.id());
      e.put("name", x.name());
      e.set("policy", x.policy());
      e.put("policyVersion", x.policyVersion());
      ObjectNode tm = e.putObject("members");
      x.members().forEach(tm::put);
    });
    ArrayNode ids = o.putArray("teamIds");
    teamIds.forEach(ids::add);
    if (!shareHosts.isEmpty()) {
      var all = o.putObject("shareHosts");
      shareHosts.forEach((id, group) -> {
        var row = all.putObject(id).put("owner", group.owner()).put("anchor", group.anchor())
            .put("baseRevision", group.baseRevision()).put("revision", group.revision());
        var people = row.putObject("members");
        group.members().forEach((account, member) -> people.putObject(account).put("assignment", member.assignment())
            .put("address", member.address()).put("device", member.device()).put("role", member.role()));
      });
    }
    ArrayNode h = o.putArray("hosts");
    hosts.values().forEach(x -> {
      ObjectNode e = h.addObject();
      e.put("designation", x.designation());
      e.put("account", x.account());
      e.put("team", x.team());
      e.set("device", OrgOperation.device(x.key()));
      e.put("certificate", x.certificate());
      ArrayNode roles = e.putArray("roles");
      x.roles().forEach(roles::add);
      e.put("until", OrgEntry.formatTime(x.until()));
      e.put("designatedBy", x.designatedBy());
      e.put("designatedAt", OrgEntry.formatTime(x.designatedAt()));
      e.put("acceptedAt", x.acceptedAt() == null ? null : OrgEntry.formatTime(x.acceptedAt()));
    });
    ArrayNode inv = o.putArray("invitations");
    invitations.values().forEach(x -> {
      ObjectNode e = inv.addObject();
      e.put("id", x.id());
      e.put("address", x.address());
      e.put("external", x.external());
      e.put("team", x.team());
      if (x.teams().size() > 1) x.teams().forEach(e.putArray("teams")::add);
      e.put("until", OrgEntry.formatTime(x.until()));
      e.put("by", x.by());
      e.put("at", OrgEntry.formatTime(x.at()));
    });
    ObjectNode ops = o.putObject("applied");
    applied.forEach(ops::put);
    ObjectNode took = o.putObject("taken");
    taken.forEach(took::put);
    ObjectNode narrow = o.putObject("narrowed");
    narrowed.forEach(narrow::put);
    // Written only when a computer was taken out, so that a state of a log without one is what it always was.
    if (!removed.isEmpty()) {
      ArrayNode gone = o.putArray("removedDevices");
      removed.forEach(gone::add);
    }
    o.put("rootChangedAt", rootChangedAt);
    o.put("seq", seq);
    o.put("head", head);
    o.put("headAt", OrgEntry.formatTime(headAt));
    o.put("genesis", genesis);
    o.put("createdAt", OrgEntry.formatTime(createdAt));
    return o;
  }

  /**
   * Reads back a state that {@link #toJson} wrote: {@code fromJson(s.toJson())} equals {@code s}, and extending it
   * gives what extending {@code s} gives. Nothing is verified here; a state is only as good as the place it was kept,
   * and a log replayed from its genesis needs none.
   *
   * @throws ProtocolException when the JSON isn't a state of this form
   */
  public static OrgState fromJson(JsonNode o) {
    try {
      Builder b = new Builder();
      b.id = text(o, "id");
      b.kind = text(o, "kind");
      b.name = text(o, "name");
      b.allowExternal = flag(o, "allowExternal");
      b.admissionHosts = text(o, "admissionHosts");
      b.deleted = flag(o, "deleted");
      for (JsonNode r : array(o, "roots")) {
        Signer signer = OrgLog.rootSigner(r);
        b.roots.put(signer.id(), signer);
      }
      b.k = number(o, "k").intValue();
      for (JsonNode source : array(o, "sources")) {
        Source bound = new Source(text(source, "provider"), OrgOperation.sourceValue(source));
        b.sources.add(bound);
        // A state kept before sources said how they were bound was replayed by older rules, under which binding a
        // source or an address of a trusted domain left people external: it isn't read, and the log is replayed from
        // its genesis instead.
        b.bindings.put(bound, new Binding(text(source, "how"), text(source, "account"), text(source, "address"),
            time(source, "at")));
      }
      b.policy = object(o, "policy").deepCopy();
      b.policyVersion = number(o, "policyVersion").intValue();
      for (JsonNode m : array(o, "members")) {
        OrgOperation.Account account = OrgOperation.account(m.get("account"));
        ECPublicKey key = OrgOperation.deviceKey(m.get("device"));
        b.members.put(account.key(), new Member(account, text(m, "address"), flag(m, "external"),
            optionalText(m, "organization"), text(m.get("device"), "id"), key, text(m, "certificate"), text(m, "how"),
            text(m, "by"), time(m, "since")));
      }
      for (JsonNode t : array(o, "teams")) {
        Map<String, String> members = new LinkedHashMap<>();
        object(t, "members").properties().forEach(e -> members.put(e.getKey(), e.getValue().stringValue()));
        b.teams.put(text(t, "id"), new Team(text(t, "id"), text(t, "name"), object(t, "policy"),
            number(t, "policyVersion").intValue(), members));
      }
      for (JsonNode id : array(o, "teamIds")) {
        b.teamIds.add(id.stringValue());
      }
      if (o.has("shareHosts")) {
        object(o, "shareHosts").properties().forEach(group -> {
          var row = group.getValue();
          Map<String, ShareHost> people = new LinkedHashMap<>();
          object(row, "members").properties().forEach(entry -> {
            var member = entry.getValue();
            people.put(entry.getKey(), new ShareHost(text(member, "assignment"), entry.getKey(),
                text(member, "address"), text(member, "device"), text(member, "role")));
          });
          b.shareHosts.put(group.getKey(), new ShareHosts(text(row, "owner"), text(row, "anchor"),
              number(row, "baseRevision").longValue(), number(row, "revision").longValue(), people));
        });
      }
      for (JsonNode h : array(o, "hosts")) {
        List<String> roles = new ArrayList<>();
        array(h, "roles").forEach(r -> roles.add(r.stringValue()));
        ECPublicKey key = OrgOperation.deviceKey(h.get("device"));
        b.hosts.put(text(h, "account"), new HostRole(text(h, "designation"), text(h, "account"),
            optionalText(h, "team"), text(h.get("device"), "id"), key, text(h, "certificate"), roles, time(h, "until"),
            text(h, "designatedBy"), time(h, "designatedAt"), optionalText(h, "acceptedAt") == null ? null
                : time(h, "acceptedAt")));
      }
      for (JsonNode i : array(o, "invitations")) {
        String legacy = optionalText(i, "team");
        List<String> selected = i.has("teams") ? OrgOperation.invitationTeams((ObjectNode) i)
            : legacy == null ? List.of() : List.of(legacy);
        // Older snapshots kept a pending invitation's single team after that team was deleted.
        var current = selected.stream().filter(b.teams::containsKey).toList();
        b.invitations.put(text(i, "id"), new Invitation(text(i, "id"), text(i, "address"), flag(i, "external"),
            current, time(i, "until"), text(i, "by"), time(i, "at")));
      }
      positions(object(o, "applied"), b.applied);
      positions(object(o, "taken"), b.taken);
      positions(object(o, "narrowed"), b.narrowed);
      if (o.has("removedDevices")) {
        for (JsonNode d : array(o, "removedDevices")) {
          if (!d.isString() || !OrgOperation.isDeviceId(d.stringValue()) || !b.removed.add(d.stringValue())) {
            throw new ProtocolException("malformed", "A removed computer isn't a device id, or appears twice");
          }
        }
      }
      b.rootChangedAt = number(o, "rootChangedAt").longValue();
      b.seq = number(o, "seq").longValue();
      b.head = text(o, "head");
      b.headAt = time(o, "headAt");
      b.genesis = text(o, "genesis");
      b.creator = optionalText(o, "creator");
      if (b.creator == null) {
        // Earlier authenticated snapshots retained the genesis admission until the creator left.
        // If it is gone, a full replay can recover the identity. A new admin cannot replace it.
        b.creator = b.members.values().stream().filter(m -> "create".equals(m.how()))
            .map(m -> m.account().key()).findFirst().orElse(null);
      }
      b.createdAt = time(o, "createdAt");
      return b.build();
    } catch (ProtocolException e) {
      throw new ProtocolException("malformed", "Not a state of an organization's log: " + e.getMessage());
    } catch (RuntimeException e) {
      throw new ProtocolException("malformed", "Not a state of an organization's log");
    }
  }

  private static String text(JsonNode o, String name) {
    JsonNode n = o.get(name);
    if (n == null || !n.isString()) {
      throw new ProtocolException("malformed", name + " is missing");
    }
    return n.stringValue();
  }

  private static String optionalText(JsonNode o, String name) {
    JsonNode n = o.get(name);
    return n == null || n.isNull() ? null : text(o, name);
  }

  private static boolean flag(JsonNode o, String name) {
    JsonNode n = o.get(name);
    if (n == null || !n.isBoolean()) {
      throw new ProtocolException("malformed", name + " is missing");
    }
    return n.booleanValue();
  }

  private static JsonNode number(JsonNode o, String name) {
    JsonNode n = o.get(name);
    if (n == null || !n.isIntegralNumber()) {
      throw new ProtocolException("malformed", name + " is missing");
    }
    return n;
  }

  private static JsonNode array(JsonNode o, String name) {
    JsonNode n = o.get(name);
    if (n == null || !n.isArray()) {
      throw new ProtocolException("malformed", name + " is missing");
    }
    return n;
  }

  private static ObjectNode object(JsonNode o, String name) {
    JsonNode n = o.get(name);
    if (!(n instanceof ObjectNode on)) {
      throw new ProtocolException("malformed", name + " is missing");
    }
    return on;
  }

  private static Instant time(JsonNode o, String name) {
    return OrgEntry.parseTime(text(o, name));
  }

  private static void positions(ObjectNode from, Map<String, Long> into) {
    from.properties().forEach(e -> {
      if (!e.getValue().isIntegralNumber()) {
        throw new ProtocolException("malformed", "A position isn't a number");
      }
      into.put(e.getKey(), e.getValue().longValue());
    });
  }

  @Override
  public boolean equals(Object other) {
    return other instanceof OrgState s && Jcs.text(toJson()).equals(Jcs.text(s.toJson()));
  }

  @Override
  public int hashCode() {
    return Jcs.text(toJson()).hashCode();
  }

  @Override
  public String toString() {
    return "OrgState[" + id + " at " + seq + "]";
  }

  Builder toBuilder() {
    return new Builder(this);
  }

  /** The mutable state of one entry being applied: changed only after every check passed. */
  static final class Builder {

    String id;
    String kind;
    String creator;
    String name;
    boolean allowExternal;
    String admissionHosts = "internal";
    boolean deleted;
    final Map<String, Signer> roots = new LinkedHashMap<>();
    int k;
    final List<Source> sources = new ArrayList<>();
    final Map<Source, Binding> bindings = new LinkedHashMap<>();
    ObjectNode policy = TeamsJson.object();
    int policyVersion;
    final Map<String, Member> members = new LinkedHashMap<>();
    final Map<String, Team> teams = new LinkedHashMap<>();
    final Set<String> teamIds = new LinkedHashSet<>();
    final Map<String, ShareHosts> shareHosts = new LinkedHashMap<>();
    final Map<String, HostRole> hosts = new LinkedHashMap<>();
    final Map<String, Invitation> invitations = new LinkedHashMap<>();
    final Map<String, Long> applied = new LinkedHashMap<>();
    final Map<String, Long> taken = new LinkedHashMap<>();
    final Map<String, Long> narrowed = new LinkedHashMap<>();
    final Set<String> removed = new LinkedHashSet<>();
    long rootChangedAt;
    long seq = -1;
    String head;
    Instant headAt;
    String genesis;
    Instant createdAt;

    Builder() {}

    Builder(OrgState s) {
      id = s.id;
      kind = s.kind;
      creator = s.creator;
      name = s.name;
      allowExternal = s.allowExternal;
      admissionHosts = s.admissionHosts;
      deleted = s.deleted;
      roots.putAll(s.roots);
      k = s.k;
      sources.addAll(s.sources);
      bindings.putAll(s.bindings);
      policy = s.policy.deepCopy();
      policyVersion = s.policyVersion;
      members.putAll(s.members);
      teams.putAll(s.teams);
      teamIds.addAll(s.teamIds);
      hosts.putAll(s.hosts);
      shareHosts.putAll(s.shareHosts);
      invitations.putAll(s.invitations);
      applied.putAll(s.applied);
      taken.putAll(s.taken);
      narrowed.putAll(s.narrowed);
      removed.addAll(s.removed);
      rootChangedAt = s.rootChangedAt;
      seq = s.seq;
      head = s.head;
      headAt = s.headAt;
      genesis = s.genesis;
      createdAt = s.createdAt;
    }

    OrgState build() {
      return new OrgState(this);
    }

    /** What the builder holds now, without a copy: valid only until the builder changes what is read. */
    OrgState view() {
      return new OrgState(this, true);
    }
  }
}
