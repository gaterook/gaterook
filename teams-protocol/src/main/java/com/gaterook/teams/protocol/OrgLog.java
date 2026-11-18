package com.gaterook.teams.protocol;

import java.security.interfaces.ECPublicKey;
import java.time.Duration;
import java.time.Instant;
import java.time.temporal.ChronoUnit;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * Replaying an organization's log (docs/teams.md §6): a pure, deterministic function from the entries and what the
 * verifier knows besides them (the devices outside the root set, how far a checkpoint it verified covers the log, and
 * optionally when it sees new entries) to the organization's state, or to a refusal that names the entry and the rule
 * it broke. The Team Service and every GateRook run the same code, the service before it appends and every GateRook
 * when it syncs.
 *
 * <p>An entry applies only when all of these hold, against the state before it: its position and previous hash
 * follow the head, and its time doesn't go back; every JWS has the form of an operation, all over one payload, by
 * distinct signers whose keys verify them and who together satisfy the operation's rule; the operation names this
 * organization and its id was never applied; it was appended while it was valid ({@code iat} less five minutes to
 * {@code exp}); its {@code base} isn't ahead of the head; and the operation's preconditions hold. An entry that breaks a
 * rule makes the log invalid from that position: the state stays the one before it.
 */
public final class OrgLog {

  /** How far before its {@code iat} an operation may be appended (clock difference). */
  public static final Duration CLOCK_SKEW = Duration.ofMinutes(5);

  /** How late after its {@code exp} a synced, online verifier may first see an entry. */
  public static final Duration LATE = Duration.ofMinutes(10);

  /** Why an entry doesn't apply. */
  public enum Rule {
    /** Its position, previous hash or time doesn't follow the head. */
    CHAIN("broken-chain"),
    /** It, or one of its operation's JWS, doesn't have the form of an entry or an operation. */
    MALFORMED("malformed"),
    /** A JWS doesn't verify, the JWS are over different payloads, or a signer signed twice. */
    SIGNATURE("bad-signature"),
    /** The signers don't satisfy the operation's rule. */
    SIGNER("signer-not-allowed"),
    /** The operation names another organization. */
    ORG("wrong-org"),
    /** An operation with its id was applied before. */
    REPLAYED("replayed"),
    /** It was appended outside the operation's validity, or seen too late. */
    EXPIRED("expired"),
    /** Its base is ahead of the head. */
    STALE("stale"),
    /** A precondition of the operation doesn't hold. */
    PRECONDITION("precondition-failed"),
    /**
     * This verifier can't decide yet: a signer's key or binding to its account isn't known to it. Not proof that the
     * log is invalid; the state stays the one before, and the verifier may try again once it knows more.
     */
    UNVERIFIABLE("unverifiable");

    private final String wire;

    Rule(String wire) {
      this.wire = wire;
    }

    public String wire() {
      return wire;
    }
  }

  /** The entry that didn't apply, the rule it broke, and a message safe to show and log. */
  public record Refusal(long seq, Rule rule, String message) {}

  /** An entry didn't apply. */
  public static final class Refused extends RuntimeException {

    private static final long serialVersionUID = 1L;

    private final transient Refusal refusal;

    Refused(Refusal refusal) {
      super(refusal.message());
      this.refusal = refusal;
    }

    public Refusal refusal() {
      return refusal;
    }

    public Rule rule() {
      return refusal.rule();
    }
  }

  /**
   * A device outside the root set as this verifier knows it: its key, the account its certificates bind it to, the
   * hashes of the certificates of it this verifier holds, whether that binding verified now (a certificate that
   * verifies with the identity provider's keys, or a pin), and when its own device revocation took effect.
   *
   * @param id           the device id, which must be {@code key}'s thumbprint
   * @param key          the device's key, from its certificates
   * @param account      the account key its certificates name, or {@code null} when unknown
   * @param certificates the hashes of the certificates this verifier holds for the device
   * @param verified     whether the binding to {@code account} verified now
   * @param revokedAt    when the device's own revocation took effect, or {@code null}; the device signs nothing
   *                     in an entry appended after the second of that moment
   */
  public record Device(String id, ECPublicKey key, String account, Set<String> certificates, boolean verified,
      Instant revokedAt) {

    public Device {
      certificates = certificates == null ? Set.of() : Set.copyOf(certificates);
    }
  }

  /** What this verifier knows of devices besides the log. */
  @FunctionalInterface
  public interface Devices {

    /** Knows no device: only root signers can be verified. */
    Devices NONE = id -> null;

    /** The device with this id, or {@code null} when this verifier doesn't know it. */
    Device device(String id);
  }

  /**
   * The verifier's inputs besides the entries.
   *
   * @param devices        the devices outside the root set
   * @param coveredThrough the highest position a checkpoint this verifier verified covers, or {@code -1}; an entry
   *                       up to it that is a member's own operation is accepted when the certificate of its signer
   *                       can no longer be verified (providers retire their keys)
   * @param seenAt         when this verifier, online and synced, sees the entries for the first time; an entry seen
   *                       later than ten minutes after its operation's {@code exp} is refused. {@code null} skips the
   *                       check (a first replay, or a verifier that was offline)
   */
  public record Context(Devices devices, long coveredThrough, Instant seenAt) {

    public Context {
      devices = devices == null ? Devices.NONE : devices;
    }

    public static Context of(Devices devices, long coveredThrough) {
      return new Context(devices, coveredThrough, null);
    }
  }

  /** An entry that applied: its operation and the ids of the signers that made it. */
  public record Applied(OrgEntry entry, OrgOperation.Parsed op, List<String> signers) {}

  /** The state after applying one entry, and what applied. */
  public record Step(OrgState state, Applied applied) {}

  /**
   * The outcome of a replay: the state through the last entry that applied ({@code null} when not even the genesis
   * did), the entries that applied, and the refusal of the first that didn't, if any.
   */
  public record Result(OrgState state, List<Applied> applied, Refusal refusal) {

    public Result {
      applied = List.copyOf(applied);
    }

    public boolean valid() {
      return refusal == null;
    }
  }

  private OrgLog() {}

  /** Replays a log from its genesis. */
  public static Result replay(List<OrgEntry> entries, Context ctx) {
    return extend(null, entries, ctx);
  }

  /** Applies {@code entries} after {@code state} ({@code null}: from the genesis), stopping at the first refusal. */
  public static Result extend(OrgState state, List<OrgEntry> entries, Context ctx) {
    List<Applied> applied = new ArrayList<>(entries.size());
    OrgState s = state;
    for (OrgEntry e : entries) {
      try {
        Step step = apply(s, e, ctx);
        s = step.state();
        applied.add(step.applied());
      } catch (Refused r) {
        return new Result(s, applied, r.refusal());
      }
    }
    return new Result(s, applied, null);
  }

  /**
   * Applies one entry to {@code before} ({@code null} for the genesis).
   *
   * @throws Refused when it doesn't apply
   */
  public static Step apply(OrgState before, OrgEntry entry, Context ctx) {
    return new Applier(before, entry, ctx).apply();
  }

  // --- One entry -----------------------------------------------------------------------------------------------

  /** A signer of the entry being applied, as this verifier resolved it. */
  private record Signer(String id, ECPublicKey key, Kind kind, String account, Device device) {

    enum Kind { ROOT_DEVICE, RECOVERY, DEVICE }

    boolean root() {
      return kind == Kind.ROOT_DEVICE || kind == Kind.RECOVERY;
    }
  }

  private static final class Applier {

    private final OrgState before;
    private final OrgEntry entry;
    private final Context ctx;
    private final Instant at;
    private OrgOperation.Parsed op;
    private List<Signer> signers;

    Applier(OrgState before, OrgEntry entry, Context ctx) {
      this.before = before;
      this.entry = entry;
      this.ctx = ctx == null ? Context.of(Devices.NONE, -1) : ctx;
      this.at = entry.at();
    }

    Step apply() {
      chain();
      List<OrgOperation.Signed> signed = parse();
      op = signed.getFirst().op();
      if (before == null && op.op() != OrgOperation.Op.ORG_CREATE) {
        throw refuse(Rule.MALFORMED, "A log starts with org.create");
      }
      if (before != null && op.op() == OrgOperation.Op.ORG_CREATE) {
        throw refuse(Rule.MALFORMED, "A log has one genesis");
      }
      if (before != null && !op.org().equals(before.id())) {
        throw refuse(Rule.ORG, "The operation names another organization");
      }
      signers = resolve(signed);
      authorize();
      if (before != null && before.applied(op.id())) {
        throw refuse(Rule.REPLAYED, "This operation was applied before");
      }
      long t = at.getEpochSecond();
      if (t < op.iat() - CLOCK_SKEW.toSeconds() || t > op.exp()) {
        throw refuse(Rule.EXPIRED, "The operation was appended outside its validity");
      }
      if (ctx.seenAt() != null && ctx.seenAt().isAfter(op.expiresAt().plus(LATE))) {
        throw refuse(Rule.EXPIRED, "The entry was first seen long after its operation expired");
      }
      if (before != null && op.base() > entry.seq() - 1) {
        throw refuse(Rule.STALE, "The operation's base is ahead of the head");
      }
      OrgState.Builder b = before == null ? new OrgState.Builder() : before.toBuilder();
      effect(b);
      b.applied.add(op.id());
      b.invitations.values().removeIf(i -> !i.until().isAfter(at));
      b.seq = entry.seq();
      b.head = entry.hash();
      b.headAt = at;
      return new Step(b.build(), new Applied(entry, op, signers.stream().map(Signer::id).toList()));
    }

    private void chain() {
      if (before == null) {
        if (entry.seq() != 0 || entry.prev() != null) {
          throw refuse(Rule.CHAIN, "A log starts at position 0");
        }
        return;
      }
      if (before.deleted()) {
        throw refuse(Rule.PRECONDITION, "The organization was deleted");
      }
      if (entry.seq() != before.seq() + 1 || !before.head().equals(entry.prev())) {
        throw refuse(Rule.CHAIN, "The entry doesn't follow the head");
      }
      if (entry.at().isBefore(before.headAt())) {
        throw refuse(Rule.CHAIN, "The entry's time goes back");
      }
    }

    private List<OrgOperation.Signed> parse() {
      List<OrgOperation.Signed> out = new ArrayList<>(entry.op().size());
      for (String jws : entry.op()) {
        try {
          out.add(OrgOperation.parse(jws));
        } catch (ProtocolException e) {
          throw refuse(Rule.MALFORMED, e.getMessage());
        }
      }
      byte[] payload = out.getFirst().op().bytes();
      Set<String> kids = new HashSet<>();
      for (OrgOperation.Signed s : out) {
        if (!Arrays.equals(payload, s.op().bytes())) {
          throw refuse(Rule.SIGNATURE, "The entry's signatures are over different operations");
        }
        if (!kids.add(s.signer())) {
          throw refuse(Rule.SIGNATURE, "A signer signed the entry twice");
        }
      }
      return out;
    }

    /** Finds each signer's key, verifies its signature, and notes what kind of signer it is. */
    private List<Signer> resolve(List<OrgOperation.Signed> signed) {
      List<Signer> out = new ArrayList<>(signed.size());
      Map<String, OrgState.Signer> roots = before == null ? genesisRoots() : before.roots();
      for (OrgOperation.Signed s : signed) {
        OrgState.Signer root = roots.get(s.signer());
        Device device = OrgOperation.isDeviceId(s.signer()) ? ctx.devices().device(s.signer()) : null;
        if (device != null && !device.id().equals(s.signer())) {
          device = null;
        }
        Signer signer;
        if (root != null) {
          signer = new Signer(root.id(), root.key(), root.recovery() ? Signer.Kind.RECOVERY : Signer.Kind.ROOT_DEVICE,
              root.recovery() ? null : root.account().key(), device);
        } else if (before == null) {
          throw refuse(Rule.SIGNER, "A device in the root set the genesis names signs it");
        } else if (OrgRecovery.isSignerId(s.signer())) {
          throw refuse(Rule.SIGNER, "A recovery key signs only as a root signer");
        } else {
          if (device == null || device.key() == null || !EcKeys.thumbprint(device.key()).equals(s.signer())) {
            throw refuse(Rule.UNVERIFIABLE, "The key of the device that signed is unknown here");
          }
          signer = new Signer(s.signer(), device.key(), Signer.Kind.DEVICE, device.account(), device);
        }
        if (!s.verifies(signer.key())) {
          throw refuse(Rule.SIGNATURE, "A signature of the entry doesn't verify");
        }
        // Entries carry whole seconds, so an entry of the very second of a revocation still counts: whoever appends
        // knows which came first, and refuses a device that is revoked at that moment.
        if (device != null && device.revokedAt() != null
            && at.isAfter(device.revokedAt().truncatedTo(ChronoUnit.SECONDS))) {
          throw refuse(Rule.SIGNER, "The device that signed was revoked");
        }
        out.add(signer);
      }
      return out;
    }

    /** The root set a genesis names, so that its creator's signature can be checked against it. */
    private Map<String, OrgState.Signer> genesisRoots() {
      Map<String, OrgState.Signer> out = new java.util.LinkedHashMap<>();
      if (op.op() == OrgOperation.Op.ORG_CREATE) {
        for (JsonNode r : op.get("roots")) {
          OrgState.Signer s = rootSigner(r);
          out.put(s.id(), s);
        }
      }
      return out;
    }

    /** Whether the signers satisfy the operation's rule (docs/teams.md §6). */
    private void authorize() {
      switch (op.op()) {
        case ORG_CREATE -> {
          Signer s = single();
          if (s.kind() != Signer.Kind.ROOT_DEVICE) {
            throw refuse(Rule.SIGNER, "The creator's device signs the genesis");
          }
        }
        case ROOT_CHANGE, ORG_DELETE -> {
          for (Signer s : signers) {
            if (!s.root()) {
              throw refuse(Rule.SIGNER, "Only root signers sign a root operation");
            }
          }
          if (signers.size() < before.k()) {
            throw refuse(Rule.SIGNER, "A root operation needs " + before.k() + " root signers");
          }
        }
        case ORG_UPDATE, SOURCE_REMOVE, POLICY_SET, MEMBER_INVITE, TEAM_CREATE, TEAM_UPDATE, TEAM_DELETE,
             HOST_DESIGNATE -> admin();
        case SOURCE_ADD -> {
          Signer s = admin();
          OrgState.Signer root = before.roots().get(s.id());
          String provider = op.text("provider");
          if (!provider.equals(root.account().provider())
              || !OrgOperation.sourceValue(op.payload()).equals(root.organization())) {
            throw refuse(Rule.SIGNER, "An admin binds the domain or tenant of their own enroll certificate");
          }
        }
        case MEMBER_ADD -> {
          Signer s = single();
          if (s.kind() == Signer.Kind.ROOT_DEVICE) {
            return;
          }
          boolean external = op.get("external").booleanValue();
          if (s.kind() != Signer.Kind.DEVICE || !op.payload().has("offer")
              || !"internal".equals(before.admissionHosts()) || external
              || before.heldBy(s.id(), at).filter(r -> r.serves(at)).isEmpty()) {
            throw refuse(Rule.SIGNER, "An admin admits members; a host admits internal people through its share");
          }
        }
        case MEMBER_REMOVE -> {
          Signer s = single();
          String account = op.account().key();
          if ("removed".equals(op.text("reason"))) {
            if (s.kind() != Signer.Kind.ROOT_DEVICE) {
              throw refuse(Rule.SIGNER, "An admin removes a member");
            }
          } else if (!owns(s, account, true)) {
            throw refuse(Rule.SIGNER, "A member leaves from a device of their own");
          }
        }
        case TEAM_ADD -> {
          Signer s = single();
          if (s.kind() == Signer.Kind.ROOT_DEVICE) {
            return;
          }
          String team = op.text("team");
          String target = op.account().key();
          if (!"member".equals(op.text("role")) || before.teamRole(team, target) != null
              || !teamAdmin(s, team)) {
            throw refuse(Rule.SIGNER, "An admin manages a team; a team's admin adds members to it");
          }
        }
        case TEAM_REMOVE -> {
          Signer s = single();
          if (s.kind() == Signer.Kind.ROOT_DEVICE) {
            return;
          }
          String team = op.text("team");
          String target = op.account().key();
          // A device whose account this verifier doesn't know can only be the member's own, if the log attests it.
          boolean self = s.account() == null || target.equals(s.account());
          if (!(self ? owns(s, target, true) : teamAdmin(s, team))) {
            throw refuse(Rule.SIGNER, "An admin, the team's admin or the member removes someone from a team");
          }
        }
        case HOST_ACCEPT -> {
          Signer s = single();
          if (!s.id().equals(op.text("device"))) {
            throw refuse(Rule.SIGNER, "The accepting device signs its acceptance");
          }
          OrgState.HostRole role = designation(op.text("designation"));
          if (role == null) {
            throw refuse(Rule.PRECONDITION, "The designation isn't the account's current one");
          }
          if (!owns(s, role.account(), true)) {
            throw refuse(Rule.SIGNER, "A device of the designated member accepts");
          }
        }
        case HOST_END -> {
          Signer s = single();
          if (s.kind() == Signer.Kind.ROOT_DEVICE) {
            return;
          }
          if (!owns(s, op.account().key(), true)) {
            throw refuse(Rule.SIGNER, "An admin or the host ends a host role");
          }
        }
        default -> throw new IllegalStateException("Unknown operation " + op.op());
      }
    }

    private Signer single() {
      if (signers.size() != 1) {
        throw refuse(Rule.SIGNER, "This operation has one signer");
      }
      return signers.getFirst();
    }

    private Signer admin() {
      Signer s = single();
      if (s.kind() != Signer.Kind.ROOT_DEVICE) {
        throw refuse(Rule.SIGNER, "An admin's device signs this operation");
      }
      return s;
    }

    /** Whether a device signer is a verified admin of {@code team}. */
    private boolean teamAdmin(Signer s, String team) {
      if (s.kind() != Signer.Kind.DEVICE || s.account() == null || !"admin".equals(before.teamRole(team, s.account()))) {
        return false;
      }
      return owns(s, s.account(), false);
    }

    /**
     * Whether {@code s} is a device of {@code account} (docs/teams.md §6): a root device of the account; or a device
     * whose binding verified now (its certificate with the provider's keys, or a pin); or one the log attests, by a
     * certificate an admitting signer verified or by holding the account's host role. When none of these holds and the
     * operation is the member's own and a verified checkpoint covers the entry, the checkpoint vouches for it: the only
     * place where the log leans on the service, and one that decides no access.
     *
     * @throws Refused {@link Rule#UNVERIFIABLE} when nothing here can decide
     */
    private boolean owns(Signer s, String account, boolean own) {
      if (s.kind() == Signer.Kind.RECOVERY) {
        return false;
      }
      if (s.kind() == Signer.Kind.ROOT_DEVICE) {
        return account.equals(s.account());
      }
      Device d = s.device();
      if (d.account() != null && !d.account().equals(account)) {
        return false;
      }
      if (d.verified() && d.account() != null) {
        return true;
      }
      OrgState.Member member = before.members().get(account);
      if (member != null && d.certificates().contains(member.certificate())) {
        return true;
      }
      for (OrgState.Signer root : before.rootDevices(account)) {
        if (d.certificates().contains(root.certificate())) {
          return true;
        }
      }
      OrgState.HostRole role = before.hosts().get(account);
      if (role != null && s.id().equals(role.holder())) {
        return true;
      }
      if (own && entry.seq() <= ctx.coveredThrough()) {
        return true;
      }
      throw refuse(Rule.UNVERIFIABLE, "Whose device signed can't be verified here yet");
    }

    private OrgState.HostRole designation(String id) {
      for (OrgState.HostRole r : before.hosts().values()) {
        if (r.designation().equals(id)) {
          return r;
        }
      }
      return null;
    }

    // --- Preconditions and effects ---------------------------------------------------------------------------

    private void effect(OrgState.Builder b) {
      ObjectNode p = op.payload();
      switch (op.op()) {
        case ORG_CREATE -> genesis(b, p);
        case ROOT_CHANGE -> rootChange(b, p);
        case ORG_UPDATE -> {
          if (p.has("name")) {
            b.name = p.get("name").stringValue();
          }
          if (p.has("allowExternal")) {
            if (!before.company()) {
              require(false, "Only a company has external members to allow");
            }
            b.allowExternal = p.get("allowExternal").booleanValue();
          }
          if (p.has("admission")) {
            b.admissionHosts = p.get("admission").get("hosts").stringValue();
          }
        }
        case ORG_DELETE -> {
          b.deleted = true;
          b.members.clear();
          b.teams.clear();
          b.hosts.clear();
          b.invitations.clear();
        }
        case SOURCE_ADD -> {
          require(before.company(), "A group has no sources");
          OrgState.Source source = new OrgState.Source(op.text("provider"), OrgOperation.sourceValue(p));
          require(!b.sources.contains(source), "The source is bound already");
          require(b.sources.size() < OrgOperation.MAX_SOURCES, "A company binds at most "
              + OrgOperation.MAX_SOURCES + " sources");
          b.sources.add(source);
        }
        case SOURCE_REMOVE -> {
          require(before.company(), "A group has no sources");
          OrgState.Source source = new OrgState.Source(op.text("provider"), OrgOperation.sourceValue(p));
          require(b.sources.contains(source), "The source isn't bound");
          require(b.sources.size() > 1, "A company keeps one source");
          b.sources.remove(source);
        }
        case POLICY_SET -> {
          int version = p.get("version").intValue();
          ObjectNode policy = (ObjectNode) p.get("policy");
          if (p.has("team")) {
            OrgState.Team team = b.teams.get(p.get("team").stringValue());
            require(team != null, "The team doesn't exist");
            require(version == team.policyVersion() + 1, "The policy's version isn't the next one");
            b.teams.put(team.id(), new OrgState.Team(team.id(), team.name(), policy, version, team.members()));
          } else {
            require(version == before.policyVersion() + 1, "The policy's version isn't the next one");
            b.policy = policy.deepCopy();
            b.policyVersion = version;
          }
        }
        case MEMBER_INVITE -> invite(b, p);
        case MEMBER_ADD -> addMember(b, p);
        case MEMBER_REMOVE -> {
          String account = op.account().key();
          require(before.member(account), "Not a member");
          require(!before.admin(account), "An admin leaves the root set before leaving the organization");
          b.members.remove(account);
          b.hosts.remove(account);
          for (OrgState.Team t : List.copyOf(b.teams.values())) {
            if (t.members().containsKey(account)) {
              b.teams.put(t.id(), withoutMember(t, account));
            }
          }
        }
        case TEAM_CREATE -> {
          String id = p.get("team").stringValue();
          require(!before.teamIdUsed(id), "The team's id was used before");
          b.teams.put(id, new OrgState.Team(id, p.get("name").stringValue(), TeamsJson.object(), 1, Map.of()));
          b.teamIds.add(id);
        }
        case TEAM_UPDATE -> {
          OrgState.Team t = team(b, p);
          b.teams.put(t.id(), new OrgState.Team(t.id(), p.get("name").stringValue(), t.policy(), t.policyVersion(),
              t.members()));
        }
        case TEAM_DELETE -> {
          OrgState.Team t = team(b, p);
          b.teams.remove(t.id());
          b.hosts.values().removeIf(r -> t.id().equals(r.team()));
        }
        case TEAM_ADD -> {
          OrgState.Team t = team(b, p);
          String account = op.account().key();
          String role = p.get("role").stringValue();
          require(before.member(account), "Team members are members of the organization");
          require(!role.equals(t.members().get(account)), "The member already has this role in the team");
          Map<String, String> members = new java.util.LinkedHashMap<>(t.members());
          members.put(account, role);
          b.teams.put(t.id(), new OrgState.Team(t.id(), t.name(), t.policy(), t.policyVersion(), members));
        }
        case TEAM_REMOVE -> {
          OrgState.Team t = team(b, p);
          String account = op.account().key();
          require(t.members().containsKey(account), "Not in the team");
          b.teams.put(t.id(), withoutMember(t, account));
          OrgState.HostRole role = b.hosts.get(account);
          if (role != null && t.id().equals(role.team())) {
            b.hosts.remove(account);
          }
        }
        case HOST_DESIGNATE -> {
          String account = op.account().key();
          require(before.member(account), "Hosts are members");
          String team = p.has("team") ? p.get("team").stringValue() : null;
          if (team != null) {
            require(before.teams().containsKey(team), "The team doesn't exist");
            require(before.teamRole(team, account) != null, "A team's host is in the team");
          }
          Instant until = Instant.ofEpochSecond(p.get("until").longValue());
          require(until.isAfter(at), "The designation ended before it was appended");
          List<String> roles = new ArrayList<>();
          p.get("roles").forEach(r -> roles.add(r.stringValue()));
          b.hosts.remove(account);
          b.hosts.put(account, new OrgState.HostRole(op.id(), account, team,
              p.has("device") ? p.get("device").stringValue() : null, roles, until, signers.getFirst().id(), at,
              null, null));
        }
        case HOST_ACCEPT -> {
          OrgState.HostRole role = designation(p.get("designation").stringValue());
          String device = p.get("device").stringValue();
          require(!role.accepted(), "The designation was accepted already");
          require(role.until().isAfter(at), "The designation ended");
          require(role.device() == null || role.device().equals(device), "The designation names another device");
          b.hosts.put(role.account(), role.accept(device, at));
        }
        case HOST_END -> {
          String account = op.account().key();
          require(b.hosts.containsKey(account), "The member has no host role");
          b.hosts.remove(account);
        }
        default -> throw new IllegalStateException("Unknown operation " + op.op());
      }
    }

    private void genesis(OrgState.Builder b, ObjectNode p) {
      Map<String, OrgState.Signer> roots = genesisRoots();
      OrgState.Signer creator = roots.get(signers.getFirst().id());
      int devices = 0;
      int recovery = 0;
      for (OrgState.Signer s : roots.values()) {
        if (s.recovery()) {
          recovery++;
        } else {
          devices++;
          require(s.account().equals(creator.account()), "A new organization's root devices are its creator's");
        }
      }
      require(devices >= 1 && recovery <= 1, "A root set has a device and at most one recovery key");
      long k = p.get("k").longValue();
      require(k == 1, "A new organization needs one signature to change its admins");
      List<OrgState.Source> sources = new ArrayList<>();
      p.get("sources").forEach(s -> sources.add(new OrgState.Source(s.get("provider").stringValue(),
          OrgOperation.sourceValue(s))));
      String kind = p.get("kind").stringValue();
      if ("company".equals(kind)) {
        require(creator.organization() != null && sources.size() == 1
                && sources.getFirst().equals(new OrgState.Source(creator.account().provider(), creator.organization())),
            "A company is bound to its creator's domain or tenant");
      } else {
        require(sources.isEmpty(), "A group has no sources");
      }
      b.id = OrgIds.orgId(op.bytes());
      b.kind = kind;
      b.name = p.get("name").stringValue();
      b.allowExternal = false;
      b.admissionHosts = "internal";
      b.roots.putAll(roots);
      b.k = (int) k;
      b.sources.addAll(sources);
      b.policy = ((ObjectNode) p.get("policy")).deepCopy();
      b.policyVersion = 1;
      b.members.put(creator.account().key(), new OrgState.Member(creator.account(), creator.address(), false,
          creator.certificate(), "create", op.id(), at));
      b.genesis = entry.hash();
      b.createdAt = at;
    }

    private void rootChange(OrgState.Builder b, ObjectNode p) {
      Set<String> remove = new HashSet<>();
      p.get("remove").forEach(id -> remove.add(id.stringValue()));
      List<OrgState.Signer> add = new ArrayList<>();
      p.get("add").forEach(r -> add.add(rootSigner(r)));
      long k = p.get("k").longValue();
      require(!add.isEmpty() || !remove.isEmpty() || k != before.k(), "The change changes nothing");
      for (String id : remove) {
        require(b.roots.containsKey(id), "A removed signer isn't in the root set");
      }
      for (OrgState.Signer s : add) {
        require(!b.roots.containsKey(s.id()), "An added signer is in the root set already");
        if (!s.recovery()) {
          require(before.member(s.account().key()), "An added device's account is a member");
        }
      }
      b.roots.keySet().removeAll(remove);
      add.forEach(s -> b.roots.put(s.id(), s));
      long devices = b.roots.values().stream().filter(s -> !s.recovery()).count();
      long recovery = b.roots.size() - devices;
      require(devices >= 1, "At least one admin device remains");
      require(recovery <= 1, "A root set has at most one recovery key");
      require(b.roots.size() <= OrgOperation.MAX_SIGNERS, "A root set has at most " + OrgOperation.MAX_SIGNERS
          + " signers");
      require(k >= 1 && k <= b.roots.size(), "The threshold is between one and the number of signers");
      b.k = (int) k;
    }

    private void invite(OrgState.Builder b, ObjectNode p) {
      String address = p.get("address").stringValue();
      boolean external = p.get("external").booleanValue();
      String team = p.has("team") ? p.get("team").stringValue() : null;
      if (team != null) {
        require(before.teams().containsKey(team), "The team doesn't exist");
      }
      require(!external || !before.company() || before.allowExternal(), "The company admits no external members");
      require(before.members().values().stream().noneMatch(m -> m.address().equals(address)),
          "A member has this address");
      Instant until = Instant.ofEpochSecond(p.get("until").longValue());
      require(until.isAfter(at), "The invitation ended before it was appended");
      b.invitations.values().removeIf(i -> i.address().equals(address));
      b.invitations.put(op.id(), new OrgState.Invitation(op.id(), address, external, team, until,
          signers.getFirst().id(), at));
    }

    private void addMember(OrgState.Builder b, ObjectNode p) {
      OrgOperation.Account account = op.account();
      String address = p.get("address").stringValue();
      boolean external = p.get("external").booleanValue();
      require(!before.member(account.key()), "Already a member");
      require(!external || !before.company() || before.allowExternal(), "The company admits no external members");
      String how;
      if (p.has("invite")) {
        how = "invite";
        OrgState.Invitation invitation = before.invitations().get(p.get("invite").stringValue());
        require(invitation != null && invitation.until().isAfter(at), "The invitation isn't open");
        require(invitation.address().equals(address), "The invitation names another address");
        b.invitations.remove(invitation.id());
        OrgState.Team team = invitation.team() == null ? null : b.teams.get(invitation.team());
        if (team != null) {
          Map<String, String> members = new java.util.LinkedHashMap<>(team.members());
          members.put(account.key(), "member");
          b.teams.put(team.id(), new OrgState.Team(team.id(), team.name(), team.policy(), team.policyVersion(),
              members));
        }
      } else if (p.has("request")) {
        how = "request";
        require(before.company(), "People ask to join a company");
      } else {
        how = "offer";
      }
      b.members.put(account.key(), new OrgState.Member(account, address, external,
          p.get("certificate").stringValue(), how, op.id(), at));
    }

    private OrgState.Team team(OrgState.Builder b, ObjectNode p) {
      OrgState.Team t = b.teams.get(p.get("team").stringValue());
      require(t != null, "The team doesn't exist");
      return t;
    }

    private static OrgState.Team withoutMember(OrgState.Team t, String account) {
      Map<String, String> members = new java.util.LinkedHashMap<>(t.members());
      members.remove(account);
      return new OrgState.Team(t.id(), t.name(), t.policy(), t.policyVersion(), members);
    }

    private void require(boolean condition, String message) {
      if (!condition) {
        throw refuse(Rule.PRECONDITION, message);
      }
    }

    private Refused refuse(Rule rule, String message) {
      return new Refused(new Refusal(entry.seq(), rule, message));
    }
  }

  /** A root set entry as the state keeps it. */
  static OrgState.Signer rootSigner(JsonNode r) {
    ECPublicKey key = EcKeys.fromJwk(r.get("jwk"));
    String id = r.get("id").stringValue();
    if (OrgRecovery.isSignerId(id)) {
      return new OrgState.Signer(id, key, null, null, null, null);
    }
    return new OrgState.Signer(id, key, OrgOperation.account(r.get("account")), r.get("address").stringValue(),
        r.has("organization") ? r.get("organization").stringValue() : null, r.get("certificate").stringValue());
  }
}
