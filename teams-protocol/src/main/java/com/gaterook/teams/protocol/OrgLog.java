package com.gaterook.teams.protocol;

import java.security.interfaces.ECPublicKey;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * Replaying an organization's log (docs/teams.md §6): a pure, deterministic function from the entries alone to the
 * organization's state, or to a refusal that names the entry and the rule it broke. The Team Service and every
 * GateRook run the same code, the service before it appends and every GateRook when it syncs, and they get the same
 * answer for the same entries at any time: nothing outside the log is consulted, no certificate, no identity
 * provider's key, no checkpoint, no revocation and no clock.
 *
 * <p>An entry applies only when all of these hold, against the state before it: its position and previous hash
 * follow the head, and its time doesn't go back; every JWS has the form of an operation, all over one payload, by
 * distinct signers whose keys the log names ({@link OrgState#attested}), which verify them and who together satisfy
 * the operation's rule; the operation names this organization and its id was never applied; it was appended while it
 * was valid ({@code iat} less five minutes to {@code exp}); its {@code base} isn't ahead of the head; nothing it
 * gives was taken after it was signed; and the operation's preconditions hold. An entry that breaks a rule makes the
 * log invalid from that position: the state stays the one before it.
 *
 * <p>The Team Service orders entries, so every order of valid operations must be safe. Preconditions are checked
 * when an entry is applied, an operation applies once, and nothing signed before a removal undoes it: an operation
 * that gives an account something (membership, a place in a team, a host designation, an attested computer, a
 * device in the root set) applies only when its {@code base} is at or after the last entry that took something from
 * that account, and a root operation only when its {@code base} is at or after the last change of the root set. A
 * computer that {@code device.remove} took out is attested for nobody again in the organization.
 *
 * <p>{@link #late} is a separate check with the verifier's own clock. It raises an alarm and decides nothing about
 * what the entries mean.
 */
public final class OrgLog {

  /**
   * The version of these rules: 2 since an admin may bind any domain as a company's trusted domain and since somebody
   * whose vouched address is at one is the company's own, which version 1 refuses, and since binding a source makes
   * its earlier external members the company's own. A GateRook tells the Team Service the version it replays by
   * (the request header {@value #VERSION_HEADER}), so that the service takes an entry that only a newer version
   * replays ({@link #requiredVersion}) once every member's computer reads it.
   */
  public static final int VERSION = 2;

  /** The request header in which a GateRook tells the Team Service the {@linkplain #VERSION version} it replays by. */
  public static final String VERSION_HEADER = "GateRook-Org-Log";

  /** How far before its {@code iat} an operation may be appended (clock difference). */
  public static final Duration CLOCK_SKEW = Duration.ofMinutes(5);

  /** How long after its operation's {@code exp} a synced, online GateRook may see an entry for the first time. */
  public static final Duration LATE = Duration.ofMinutes(10);

  /** The settings a narrowing of which an earlier widening doesn't undo (see {@link OrgState#settingNarrowedAt}). */
  public static final String EXTERNAL = "allowExternal";
  public static final String ADMISSION = "admissionHosts";

  /** Why an entry doesn't apply. */
  public enum Rule {
    /** Its position, previous hash or time doesn't follow the head. */
    CHAIN("broken-chain"),
    /** It, or one of its operation's JWS, doesn't have the form of an entry or an operation. */
    MALFORMED("malformed"),
    /** A JWS doesn't verify, the JWS are over different payloads, or a signer signed twice. */
    SIGNATURE("bad-signature"),
    /** The signers don't satisfy the operation's rule, or the log doesn't name the key of one of them. */
    SIGNER("signer-not-allowed"),
    /** The operation names another organization. */
    ORG("wrong-org"),
    /** An operation with its id was applied before. */
    REPLAYED("replayed"),
    /** It was appended outside the operation's validity. */
    EXPIRED("expired"),
    /** Its base is ahead of the head. */
    STALE("stale"),
    /**
     * It was signed before an entry that took what it gives, or, for a root operation, before the root set last
     * changed: whoever still wants it signs it again against the newer history.
     */
    OVERTAKEN("overtaken"),
    /** A precondition of the operation doesn't hold. */
    PRECONDITION("precondition-failed");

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
   * A signer of an entry that applied: its id, and the account the log names for its key ({@code null} for the
   * recovery key, which is nobody's).
   */
  public record SignedBy(String id, String account) {}

  /** An entry that applied: its operation and the signers that made it. */
  public record Applied(OrgEntry entry, OrgOperation.Parsed op, List<SignedBy> by) {

    public Applied {
      by = List.copyOf(by);
    }

    /** The ids of the signers. */
    public List<String> signers() {
      return by.stream().map(SignedBy::id).toList();
    }
  }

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
  public static Result replay(List<OrgEntry> entries) {
    return extend(null, entries);
  }

  /**
   * Reopens a tombstone that a trusted local store had already accepted under the former deletion rule.
   * The supplied head must come from that store, never from a peer or the log being replayed.
   * The hash commits to all entries and the exact terminal signatures. Only the legacy terminal
   * company deletion may use its historical threshold without the creator's signature.
   */
  public static Result replayPreviouslyDeleted(List<OrgEntry> entries, String trustedDeletedHead) {
    if (entries.isEmpty() || !entries.getLast().hash().equals(trustedDeletedHead)) {
      return new Result(null, List.of(), new Refusal(0, Rule.CHAIN, "The history does not match the saved deletion."));
    }
    var terminal = entries.getLast();
    var prior = replay(entries.subList(0, entries.size() - 1));
    if (!prior.valid()) return prior;
    try {
      var step = applyPreviouslyDeleted(prior.state(), terminal, trustedDeletedHead);
      var all = new ArrayList<>(prior.applied());
      all.add(step.applied());
      return new Result(step.state(), all, null);
    } catch (Refused r) {
      return new Result(prior.state(), prior.applied(), r.refusal());
    }
  }

  /** Verifies the terminal entry of a previously trusted tombstone after its verified, possibly paged history. */
  public static Step applyPreviouslyDeleted(OrgState prior, OrgEntry terminal, String trustedDeletedHead) {
    if (!terminal.hash().equals(trustedDeletedHead)) {
      throw new Refused(new Refusal(terminal.seq(), Rule.CHAIN, "The history does not match the saved deletion."));
    }
    var applier = new Applier(prior, terminal, null);
    var applied = applier.apply(Verification.SAVED_DELETION);
    return new Step(applier.b.build(), applied);
  }

  /** Checks every signature, membership, time and base of an incomplete company deletion without applying it. */
  public static void checkDeleteProposal(OrgState state, OrgEntry candidate) {
    new Applier(state, candidate, null).apply(Verification.DELETE_PROPOSAL);
  }

  private enum Verification { ENTRY, DELETE_PROPOSAL, SAVED_DELETION }

  /**
   * Applies {@code entries} after {@code state} ({@code null}: from the genesis), stopping at the first refusal. The
   * entries are applied to one mutable state and copied once at the end, so that what an entry costs doesn't grow
   * with what the organization holds; the result is what applying them one by one gives.
   */
  public static Result extend(OrgState state, List<OrgEntry> entries) {
    List<Applied> applied = new ArrayList<>(entries.size());
    OrgState.Builder b = state == null ? null : state.toBuilder();
    for (int i = 0; i < entries.size(); i++) {
      try {
        Applier applier = new Applier(b == null ? null : b.view(), entries.get(i), b);
        applied.add(applier.apply(Verification.ENTRY));
        b = applier.b;
      } catch (Refused r) {
        if (i == 0) {
          return new Result(state, applied, r.refusal());
        }
        // The refused entry may have changed part of the state before it failed: the state through the entries that
        // applied is made again from where this run started, which gives the same entries the same outcome.
        Result through = extend(state, entries.subList(0, i));
        return new Result(through.state(), applied, r.refusal());
      }
    }
    return new Result(b == null ? state : b.build(), applied, null);
  }

  /**
   * Applies one entry to {@code before} ({@code null} for the genesis).
   *
   * @throws Refused when it doesn't apply
   */
  public static Step apply(OrgState before, OrgEntry entry) {
    Applier applier = new Applier(before, entry, null);
    Applied applied = applier.apply(Verification.ENTRY);
    return new Step(applier.b.build(), applied);
  }

  /**
   * The late-entry alarm: whether a GateRook that is online and synced, and sees this entry for the first time at
   * {@code seenAt} by its own clock, was shown it later than ten minutes after its operation expired. The service
   * then appended an operation outside its validity under an earlier time, which is handled like a fork. The alarm
   * changes nothing about what the entries mean: no verifier's clock decides that.
   */
  public static boolean late(Applied applied, Instant seenAt) {
    return seenAt.isAfter(applied.op().expiresAt().plus(LATE));
  }

  // --- One entry -----------------------------------------------------------------------------------------------

  /** A signer of the entry being applied, with the key and the account the log names for it. */
  private record Signer(String id, ECPublicKey key, Kind kind, String account) {

    enum Kind { ROOT_DEVICE, RECOVERY, DEVICE }

    boolean root() {
      return kind == Kind.ROOT_DEVICE || kind == Kind.RECOVERY;
    }
  }

  private static final class Applier {

    private final OrgState before;
    private final OrgEntry entry;
    private final Instant at;
    private OrgOperation.Parsed op;
    private List<Signer> signers;
    /**
     * What the entry changes: a copy of {@code before}, or the builder {@code before} is a view of. Every check reads
     * {@code before} before the entry changes what it reads.
     */
    private OrgState.Builder b;

    Applier(OrgState before, OrgEntry entry, OrgState.Builder into) {
      this.before = before;
      this.entry = entry;
      this.at = entry.at();
      this.b = into;
    }

    Applied apply(Verification verification) {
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
      authorize(verification);
      if (before != null && before.applied(op.id())) {
        throw refuse(Rule.REPLAYED, "This operation was applied before");
      }
      long t = at.getEpochSecond();
      if (t < op.iat() - CLOCK_SKEW.toSeconds() || t > op.exp()) {
        throw refuse(Rule.EXPIRED, "The operation was appended outside its validity");
      }
      if (before != null && op.base() > entry.seq() - 1) {
        throw refuse(Rule.STALE, "The operation's base is ahead of the head");
      }
      order();
      if (b == null) {
        b = before == null ? new OrgState.Builder() : before.toBuilder();
      }
      effect(b);
      // An operation whose end has passed can never be appended again, so its id needn't be kept: time doesn't go
      // back. What is left is what a second appending could still carry.
      b.applied.put(op.id(), op.exp());
      b.applied.values().removeIf(exp -> exp < t);
      b.invitations.values().removeIf(i -> !i.until().isAfter(at));
      // A designation past its end attests nothing and holds no role: it goes like an invitation that ended.
      b.hosts.values().removeIf(r -> !r.stands(at));
      b.seq = entry.seq();
      b.head = entry.hash();
      b.headAt = at;
      return new Applied(entry, op, signers.stream().map(x -> new SignedBy(x.id(), x.account())).toList());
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

    /**
     * Finds each signer's key in the log and verifies its signature: a root signer, or a device the log attests for
     * an account. A key the log doesn't name signs nothing.
     */
    private List<Signer> resolve(List<OrgOperation.Signed> signed) {
      List<Signer> out = new ArrayList<>(signed.size());
      Map<String, OrgState.Signer> roots = before == null ? genesisRoots() : before.roots();
      Set<String> keys = new HashSet<>();
      for (OrgOperation.Signed s : signed) {
        OrgState.Signer root = roots.get(s.signer());
        Signer signer;
        if (root != null) {
          signer = new Signer(root.id(), root.key(), root.recovery() ? Signer.Kind.RECOVERY : Signer.Kind.ROOT_DEVICE,
              root.recovery() ? null : root.account().key());
        } else if (before == null) {
          throw refuse(Rule.SIGNER, "A device in the root set the genesis names signs it");
        } else {
          OrgState.Attested device = before.attested(s.signer(), at).orElse(null);
          if (device == null) {
            throw refuse(Rule.SIGNER, "The log doesn't name the key that signed");
          }
          signer = new Signer(device.device(), device.key(), Signer.Kind.DEVICE, device.account());
        }
        if (!s.verifies(signer.key())) {
          throw refuse(Rule.SIGNATURE, "A signature of the entry doesn't verify");
        }
        // One key is one signer, whatever id it signs under.
        if (!keys.add(EcKeys.thumbprint(signer.key()))) {
          throw refuse(Rule.SIGNATURE, "A signer signed the entry twice");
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
    private void authorize(Verification verification) {
      if (verification == Verification.DELETE_PROPOSAL && op.op() != OrgOperation.Op.COMPANY_DELETE
          || verification == Verification.SAVED_DELETION && op.op() != OrgOperation.Op.ORG_DELETE
              && op.op() != OrgOperation.Op.COMPANY_DELETE) {
        throw refuse(Rule.PRECONDITION, "This operation is not the expected deletion.");
      }
      switch (op.op()) {
        case ORG_CREATE -> {
          Signer s = single();
          if (s.kind() != Signer.Kind.ROOT_DEVICE) {
            throw refuse(Rule.SIGNER, "The creator's device signs the genesis");
          }
        }
        case ROOT_CHANGE, ORG_DELETE, COMPANY_DELETE -> {
          for (Signer s : signers) {
            if (!s.root()) {
              throw refuse(Rule.SIGNER, "Only root signers sign a root operation");
            }
          }
          if (op.op() == OrgOperation.Op.COMPANY_DELETE && !before.company()) {
            throw refuse(Rule.PRECONDITION, "Only a company can accept a company deletion.");
          }
          if (verification == Verification.DELETE_PROPOSAL) break;
          if (signers.size() < before.k()) {
            throw refuse(Rule.SIGNER, "A root operation needs " + before.k() + " root signers");
          }
          boolean legacyTombstone = verification == Verification.SAVED_DELETION && op.op() == OrgOperation.Op.ORG_DELETE;
          if (!legacyTombstone && !before.hasRootQuorum(op.op(), signers.stream().map(Signer::id).toList())) {
            throw refuse(Rule.SIGNER, "Deleting this company needs the creator's current signing device.");
          }
        }
        case ORG_UPDATE, SOURCE_REMOVE, POLICY_SET, MEMBER_INVITE, MEMBER_INVITE_TEAMS, MEMBER_UNINVITE, MEMBER_DEVICE, TEAM_CREATE,
             TEAM_UPDATE, TEAM_DELETE, HOST_DESIGNATE, SHARE_HOST -> admin();
        case SOURCE_ADD -> {
          Signer s = admin();
          OrgState.Signer root = before.roots().get(s.id());
          String provider = op.text("provider");
          String value = OrgOperation.sourceValue(op.payload());
          if (!provider.equals(root.account().provider()) || !value.equals(root.organization())) {
            // A domain an admin trusts (docs/teams.md §6): it brings nobody in, since people join only by accepting
            // an invitation; it only says who of them counts as the company's own. A tenant is bound only by an
            // admin of it.
            if (!"domain".equals(OrgOperation.sourceMember(provider))) {
              throw refuse(Rule.SIGNER, "An admin binds the Entra tenant of their own enroll certificate");
            }
            if (!DomainNames.isName(value)) {
              throw refuse(Rule.PRECONDITION, "A trusted domain is a name, not an address");
            }
          }
        }
        case MEMBER_ADD -> {
          Signer s = single();
          if (s.kind() == Signer.Kind.ROOT_DEVICE) {
            return;
          }
          // A host admits through a share only in a company, and only somebody of the company's own sources: whether
          // the person is one is checked for every admission, whoever signs it (see addMember).
          boolean external = op.get("external").booleanValue();
          if (s.kind() != Signer.Kind.DEVICE || !op.payload().has("offer") || !before.company()
              || !"internal".equals(before.admissionHosts()) || external
              || before.heldBy(s.id(), at).filter(r -> r.serves(at)).isEmpty()) {
            throw refuse(Rule.SIGNER, "An admin admits members; a company's host admits its colleagues through a "
                + "share");
          }
        }
        case MEMBER_REMOVE -> {
          Signer s = single();
          String account = op.account().key();
          if ("removed".equals(op.text("reason"))) {
            if (s.kind() != Signer.Kind.ROOT_DEVICE) {
              throw refuse(Rule.SIGNER, "An admin removes a member");
            }
          } else if (!own(s, account)) {
            throw refuse(Rule.SIGNER, "A member leaves from a computer the log names as theirs");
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
          if (!own(s, op.account().key()) && !teamAdmin(s, op.text("team"))) {
            throw refuse(Rule.SIGNER, "An admin, the team's admin or the member removes someone from a team");
          }
        }
        case HOST_ACCEPT -> {
          Signer s = single();
          OrgState.HostRole role = designation(op.text("designation"));
          if (role == null) {
            throw refuse(Rule.PRECONDITION, "The designation isn't the account's current one");
          }
          if (!s.id().equals(role.device())) {
            throw refuse(Rule.SIGNER, "The computer the designation names accepts it");
          }
        }
        case HOST_END -> {
          Signer s = single();
          if (s.kind() == Signer.Kind.ROOT_DEVICE) {
            return;
          }
          if (!own(s, op.account().key())) {
            throw refuse(Rule.SIGNER, "An admin or the host ends a host role");
          }
        }
        case DEVICE_REMOVE -> {
          Signer s = single();
          if (s.kind() == Signer.Kind.ROOT_DEVICE) {
            return;
          }
          if (!own(s, op.account().key())) {
            throw refuse(Rule.SIGNER, "An admin or the member takes a removed computer out");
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

    /** Whether the signer is a device the log attests for {@code account}: the member's own. */
    private static boolean own(Signer s, String account) {
      return s.kind() != Signer.Kind.RECOVERY && account.equals(s.account());
    }

    /** Whether the signer is a device the log attests for an admin of {@code team}. */
    private boolean teamAdmin(Signer s, String team) {
      return s.kind() != Signer.Kind.RECOVERY && s.account() != null
          && "admin".equals(before.teamRole(team, s.account()));
    }

    /**
     * A device id is attested for one account at a time, so that a signature is always one account's: naming, for
     * {@code account}, a device the log attests for another one doesn't apply.
     */
    private void free(String device, String account) {
      // A computer that was removed from its account and taken out here signs for nobody again.
      require(!before.removed(device), "This computer was removed from its account");
      String holder = before.attested(device, at).map(OrgState.Attested::account).orElse(account);
      require(holder.equals(account), "The log names this computer as another account's");
      // One key is one signer: the recovery key is no computer's key.
      require(before.recovery().filter(r -> EcKeys.thumbprint(r.key()).equals(device)).isEmpty(),
          "The recovery key is no computer's key");
    }

    /**
     * Nothing signed before a removal or a narrowing undoes it. What an operation gives an account (membership, a
     * place or the admin role in a team, a host designation, an attested computer, a device in the root set) it gives
     * only when it was signed at or after the last entry that took something from that account; a root operation
     * applies only when it was signed at or after the last change of the root set; and an invitation of an address,
     * the binding of a source, and turning external members or the hosts' admissions on apply only when they were
     * signed at or after the last entry that closed that address, unbound that source or turned that setting off.
     */
    private void order() {
      if (before == null) {
        return;
      }
      if (op.op().root() && op.base() < before.rootChangedAt()) {
        throw refuse(Rule.OVERTAKEN, "The root set changed after this operation was signed");
      }
      switch (op.op()) {
        case MEMBER_INVITE -> {
          if (op.base() < before.addressClosedAt(op.text("address"))) {
            throw refuse(Rule.OVERTAKEN, "A member with this address was removed, or its invitation withdrawn, after "
                + "the invitation was signed");
          }
        }
        case SOURCE_ADD -> {
          if (op.base() < before.sourceUnboundAt(new OrgState.Source(op.text("provider"),
              OrgOperation.sourceValue(op.payload())))) {
            throw refuse(Rule.OVERTAKEN, "The source was unbound after this operation was signed");
          }
        }
        case ORG_UPDATE -> {
          ObjectNode p = op.payload();
          if (p.has("allowExternal") && p.get("allowExternal").booleanValue()
              && op.base() < before.settingNarrowedAt(EXTERNAL)) {
            throw refuse(Rule.OVERTAKEN, "External members were turned off after this operation was signed");
          }
          if (p.has("admission") && "internal".equals(p.get("admission").get("hosts").stringValue())
              && op.base() < before.settingNarrowedAt(ADMISSION)) {
            throw refuse(Rule.OVERTAKEN, "Hosts stopped admitting colleagues after this operation was signed");
          }
        }
        default -> {
        }
      }
      List<String> given = switch (op.op()) {
        case MEMBER_ADD, MEMBER_DEVICE, TEAM_ADD, HOST_DESIGNATE, SHARE_HOST -> List.of(op.account().key());
        case ROOT_CHANGE -> {
          List<String> accounts = new ArrayList<>();
          for (JsonNode added : op.get("add")) {
            if (added.has("account")) {
              accounts.add(OrgOperation.account(added.get("account")).key());
            }
          }
          yield accounts;
        }
        default -> List.<String>of();
      };
      for (String account : given) {
        if (op.base() < before.takenAt(account)) {
          throw refuse(Rule.OVERTAKEN, "Something was taken from this account after the operation was signed");
        }
      }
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
            boolean allow = p.get("allowExternal").booleanValue();
            if (before.allowExternal() && !allow) {
              b.narrowed.put(OrgState.SETTING + EXTERNAL, entry.seq());
            }
            b.allowExternal = allow;
          }
          if (p.has("admission")) {
            String hosts = p.get("admission").get("hosts").stringValue();
            if ("internal".equals(before.admissionHosts()) && !"internal".equals(hosts)) {
              b.narrowed.put(OrgState.SETTING + ADMISSION, entry.seq());
            }
            b.admissionHosts = hosts;
          }
        }
        case ORG_DELETE, COMPANY_DELETE -> {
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
          OrgState.Signer by = before.roots().get(signers.getFirst().id());
          boolean own = by.account().provider().equals(source.provider()) && source.value().equals(by.organization());
          b.sources.add(source);
          b.bindings.put(source, new OrgState.Binding(own ? "account" : "trusted", by.account().key(), by.address(),
              at));
          // Its people are the company's own from now on, also those admitted earlier as external: whoever's
          // certificate names it, or whose vouched address is at it. Unbinding it later leaves them as they are, as it
          // leaves everybody admitted while it was bound.
          String domain = source.domain() ? source.value() : null;
          b.members.replaceAll((key, m) -> m.external() && (m.organization() != null
              && m.account().provider().equals(source.provider()) && m.organization().equals(source.value())
              || domain != null && domain.equals(DomainNames.ofAddress(m.address()))) ? m.internal() : m);
        }
        case SOURCE_REMOVE -> {
          require(before.company(), "A group has no sources");
          OrgState.Source source = new OrgState.Source(op.text("provider"), OrgOperation.sourceValue(p));
          require(b.sources.contains(source), "The source isn't bound");
          require(b.sources.size() > 1, "A company keeps one source");
          b.sources.remove(source);
          b.bindings.remove(source);
          b.narrowed.put(OrgState.SOURCE + source.provider() + ":" + source.value(), entry.seq());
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
            if (before.adminsApproveHosts() && !"admins".equals(policy.path("hosting").path("approval").asString(""))) {
              b.shareHosts.replaceAll((root, group) -> {
                var retained = new java.util.LinkedHashMap<>(group.members());
                retained.values().removeIf(change -> "host".equals(change.role()));
                return new OrgState.ShareHosts(group.owner(), group.anchor(), group.baseRevision(), group.revision(), retained);
              });
            }
            b.policy = policy.deepCopy();
            b.policyVersion = version;
          }
        }
        case MEMBER_INVITE -> invite(b, p);
        case MEMBER_INVITE_TEAMS -> {
          require(op.base() == before.seq(), "Review the current organization before changing an invitation");
          var invitation = before.invitations().get(op.text("invite"));
          require(invitation != null && invitation.until().isAfter(at), "The invitation isn't open");
          var teams = OrgOperation.invitationTeams(p);
          require(before.teams().keySet().containsAll(teams), "An invited team doesn't exist");
          if (!teams.containsAll(invitation.teams())) {
            // A reissued invitation signed before this narrowing cannot restore the teams that just lost access.
            b.narrowed.put(OrgState.ADDRESS + invitation.address(), entry.seq());
          }
          b.invitations.put(invitation.id(), invitation.withTeams(teams));
        }
        case MEMBER_UNINVITE -> {
          OrgState.Invitation invitation = before.invitations().get(p.get("invite").stringValue());
          require(invitation != null && invitation.until().isAfter(at), "The invitation isn't open");
          b.invitations.remove(invitation.id());
          // Another invitation of the address signed before the withdrawal doesn't open it again.
          b.narrowed.put(OrgState.ADDRESS + invitation.address(), entry.seq());
        }
        case MEMBER_ADD -> addMember(b, p);
        case MEMBER_REMOVE -> {
          String account = op.account().key();
          require(before.member(account), "Not a member");
          require(!before.admin(account), "An admin leaves the root set before leaving the organization");
          String address = before.members().get(account).address();
          b.members.remove(account);
          b.hosts.remove(account);
          endShareDevice(b, account, null, op.id());
          for (OrgState.Team t : List.copyOf(b.teams.values())) {
            if (t.members().containsKey(account)) {
              b.teams.put(t.id(), withoutMember(t, account));
            }
          }
          // Nothing they hold brings them back by itself: an invitation of their address is over with them, and one
          // signed before the removal opens none again.
          b.invitations.values().removeIf(i -> i.address().equals(address));
          b.taken.put(account, entry.seq());
          b.narrowed.put(OrgState.ADDRESS + address, entry.seq());
        }
        case MEMBER_DEVICE -> {
          String account = op.account().key();
          OrgState.Member member = before.members().get(account);
          require(before.member(account), "Not a member");
          ECPublicKey key = OrgOperation.deviceKey(p.get("device"));
          String device = p.get("device").get("id").stringValue();
          require(!device.equals(member.device()), "This is the member's computer already");
          free(device, account);
          b.members.put(account, member.on(device, key, p.get("certificate").stringValue()));
          endShareDevice(b, account, member.device(), op.id());
          // The computer before is the account's no longer: an operation signed before this one doesn't bring it
          // back.
          b.taken.put(account, entry.seq());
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
          b.invitations.replaceAll((id, invitation) -> invitation.teams().contains(t.id())
              ? invitation.withTeams(invitation.teams().stream().filter(team -> !team.equals(t.id())).toList())
              : invitation);
          t.members().keySet().forEach(account -> b.taken.put(account, entry.seq()));
          for (OrgState.HostRole r : List.copyOf(b.hosts.values())) {
            if (t.id().equals(r.team())) {
              b.hosts.remove(r.account());
              b.taken.put(r.account(), entry.seq());
            }
          }
        }
        case TEAM_ADD -> {
          OrgState.Team t = team(b, p);
          String account = op.account().key();
          String role = p.get("role").stringValue();
          require(before.member(account), "Team members are members of the organization");
          require(!role.equals(t.members().get(account)), "The member already has this role in the team");
          if ("admin".equals(t.members().get(account))) {
            // The team's administration is taken from them: a promotion signed before this doesn't give it back.
            b.taken.put(account, entry.seq());
          }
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
          b.taken.put(account, entry.seq());
        }
        case SHARE_HOST -> {
          require(before.adminsApproveHosts(), "This organization's policy reserves hosting decisions for the source");
          require(op.base() == before.seq(), "Review the current organization history before assigning a share host");
          String account = op.account().key();
          String root = op.text("share");
          String owner = op.text("owner");
          String anchor = op.text("anchor");
          long base = p.get("baseRevision").asLong();
          long revision = p.get("revision").asLong();
          var member = before.members().get(account);
          require(member != null && member.address().equals(op.text("address")), "The target is not an active member with this address");
          require(before.attested(op.text("device"), at).filter(d -> account.equals(d.account())).isPresent(),
              "The organization does not attest this device for the target");
          require(before.attested(owner, at).filter(d -> before.admin(d.account())).isPresent(),
              "The organization does not attest the share owner");
          var previous = before.shareHosts(root).orElse(null);
          require(previous == null || owner.equals(previous.owner()) && base >= previous.baseRevision(),
              "The assignment belongs to another owner or an earlier root revision");
          boolean renewed = previous == null || base > previous.baseRevision();
          require(renewed ? revision == 1 : anchor.equals(previous.anchor()) && revision == previous.revision() + 1,
              "The assignment does not extend the current signed root and roles");
          var people = new java.util.LinkedHashMap<String, OrgState.ShareHost>();
          if (!renewed) people.putAll(previous.members());
          people.put(account, new OrgState.ShareHost(op.id(), account, member.address(), op.text("device"), op.text("role")));
          b.shareHosts.put(root, new OrgState.ShareHosts(owner, anchor, base, revision, people));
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
          ECPublicKey key = OrgOperation.deviceKey(p.get("device"));
          String device = p.get("device").get("id").stringValue();
          free(device, account);
          List<String> roles = new ArrayList<>();
          p.get("roles").forEach(r -> roles.add(r.stringValue()));
          if (b.hosts.remove(account) != null) {
            // The designation before ended with this one: what was signed before doesn't bring it back.
            b.taken.put(account, entry.seq());
          }
          b.hosts.put(account, new OrgState.HostRole(op.id(), account, team, device, key,
              p.get("certificate").stringValue(), roles, until, signers.getFirst().id(), at, null));
        }
        case HOST_ACCEPT -> {
          OrgState.HostRole role = designation(p.get("designation").stringValue());
          require(!role.accepted(), "The designation was accepted already");
          require(role.until().isAfter(at), "The designation ended");
          require(role.device().equals(p.get("device").stringValue()), "The designation names another computer");
          b.hosts.put(role.account(), role.accept(at));
        }
        case HOST_END -> {
          String account = op.account().key();
          require(b.hosts.containsKey(account), "The member has no host role");
          b.hosts.remove(account);
          b.taken.put(account, entry.seq());
        }
        case DEVICE_REMOVE -> {
          String account = op.account().key();
          String device = p.get("device").stringValue();
          require(before.member(account), "Not a member");
          // An admin's computer leaves the root set by a root.change, which keeps another admin computer.
          require(!before.roots().containsKey(device), "An admin's computer leaves the root set first");
          require(before.devices(account, at).containsKey(device), "The log names no such computer of the member");
          b.removed.add(device);
          endShareDevice(b, account, device, op.id());
          OrgState.HostRole role = b.hosts.get(account);
          if (role != null && role.device().equals(device)) {
            // The role was that computer's: it ends with it.
            b.hosts.remove(account);
          }
          // What was signed before for the computer (its host designation, its taking the member's place) doesn't
          // bring it back.
          b.taken.put(account, entry.seq());
        }
        default -> throw new IllegalStateException("Unknown operation " + op.op());
      }
    }

    private static void endShareDevice(OrgState.Builder b, String account, String device, String operation) {
      b.shareHosts.replaceAll((root, group) -> {
        var previous = group.members().get(account);
        if (previous == null || !"host".equals(previous.role()) || device != null && !device.equals(previous.device())) return group;
        var kept = new java.util.LinkedHashMap<>(group.members());
        kept.put(account, new OrgState.ShareHost(operation, account, previous.address(), previous.device(), "client"));
        return new OrgState.ShareHosts(group.owner(), group.anchor(), group.baseRevision(), group.revision(), kept);
      });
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
      b.creator = creator.account().key();
      b.name = p.get("name").stringValue();
      b.allowExternal = false;
      b.admissionHosts = "internal";
      b.roots.putAll(roots);
      b.k = (int) k;
      b.sources.addAll(sources);
      for (OrgState.Source source : sources) {
        b.bindings.put(source, new OrgState.Binding("create", creator.account().key(), creator.address(), at));
      }
      b.policy = ((ObjectNode) p.get("policy")).deepCopy();
      b.policyVersion = 1;
      b.members.put(creator.account().key(), new OrgState.Member(creator.account(), creator.address(), false,
          creator.organization(), creator.id(), creator.key(), creator.certificate(), "create", op.id(), at));
      b.rootChangedAt = 0;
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
      // The root set after the change is made on a copy of it (a few dozen signers at most), so that every check
      // below reads the state as it was before the entry.
      Map<String, OrgState.Signer> roots = new java.util.LinkedHashMap<>(b.roots);
      for (String id : remove) {
        OrgState.Signer gone = roots.get(id);
        require(gone != null, "A removed signer isn't in the root set");
        if (!gone.recovery()) {
          b.taken.put(gone.account().key(), entry.seq());
        }
      }
      roots.keySet().removeAll(remove);
      for (OrgState.Signer s : add) {
        require(!roots.containsKey(s.id()), "An added signer is in the root set already");
        // One key is one signer: a root set never holds a key twice, under a device's id and the recovery key's.
        String thumbprint = EcKeys.thumbprint(s.key());
        require(roots.values().stream().noneMatch(r -> EcKeys.thumbprint(r.key()).equals(thumbprint)),
            "A key is in the root set once");
        if (s.recovery()) {
          require(before.attested(thumbprint, at).isEmpty(), "The recovery key is no computer's key");
        } else {
          require(before.member(s.account().key()), "An added device's account is a member");
          require(!before.removed(s.id()), "This computer was removed from its account");
          String holder = before.attested(s.id(), at).map(OrgState.Attested::account).orElse(s.account().key());
          require(holder.equals(s.account().key()), "The log names this computer as another account's");
        }
        roots.put(s.id(), s);
      }
      long devices = roots.values().stream().filter(s -> !s.recovery()).count();
      long recovery = roots.size() - devices;
      require(devices >= 1, "At least one admin device remains");
      require(recovery <= 1, "A root set has at most one recovery key");
      require(roots.size() <= OrgOperation.MAX_SIGNERS, "A root set has at most " + OrgOperation.MAX_SIGNERS
          + " signers");
      require(k >= 1 && k <= roots.size(), "The threshold is between one and the number of signers");
      b.roots.clear();
      b.roots.putAll(roots);
      b.rootChangedAt = entry.seq();
      b.k = (int) k;
    }

    private void invite(OrgState.Builder b, ObjectNode p) {
      String address = p.get("address").stringValue();
      boolean external = p.get("external").booleanValue();
      List<String> teams = p.has("teams") || p.has("team") ? OrgOperation.invitationTeams(p) : List.of();
      require(before.teams().keySet().containsAll(teams), "An invited team doesn't exist");
      require(!external || before.company(), "Only a company tells its own people from external ones");
      require(!external || before.allowExternal(), "The company admits no external members");
      require(before.members().values().stream().noneMatch(m -> m.address().equals(address)),
          "A member has this address");
      Instant until = Instant.ofEpochSecond(p.get("until").longValue());
      require(until.isAfter(at), "The invitation ended before it was appended");
      b.invitations.values().removeIf(i -> i.address().equals(address));
      b.invitations.put(op.id(), new OrgState.Invitation(op.id(), address, external, teams, until,
          signers.getFirst().id(), at));
    }

    private void addMember(OrgState.Builder b, ObjectNode p) {
      OrgOperation.Account account = op.account();
      String address = p.get("address").stringValue();
      boolean external = p.get("external").booleanValue();
      // What the history keeps: the signed word, except that somebody of a trusted domain is the company's own.
      boolean kept = external;
      String organization = p.has("organization") ? p.get("organization").stringValue() : null;
      require(!before.member(account.key()), "Already a member");
      if (before.company()) {
        // Whether somebody is the company's own is what their certificate says, as the signer read it, against the
        // sources the log binds: not the signer's word, whoever signs. Their Workspace domain or tenant decides, and
        // so does the domain of the address their identity provider vouches for: a Microsoft account whose tenant
        // verified an address at a trusted domain is the company's own (docs/teams.md §6). An admission of somebody
        // of a trusted domain by their address alone may still say external, as version 1 required: they are the
        // company's own all the same.
        boolean byOrganization = before.byOrganization(account.provider(), organization);
        // An account of an emailed code is external whatever the company's domains (OrgState#own).
        boolean byAddress = !EmailIdentity.PROVIDER.equals(account.provider()) && before.byAddress(address);
        if (byOrganization) {
          require(!external, "A member is external exactly when their certificate isn't of the company's own "
              + "domains or tenants");
        } else if (!byAddress) {
          require(external, "A member is external exactly when their certificate isn't of the company's own "
              + "domains or tenants");
        }
        require(!external || before.allowExternal(), "The company admits no external members");
        kept = external && !byAddress;
      } else {
        require(!external, "Only a company tells its own people from external ones");
      }
      ECPublicKey key = OrgOperation.deviceKey(p.get("device"));
      String device = p.get("device").get("id").stringValue();
      free(device, account.key());
      String how;
      if (p.has("invite")) {
        how = "invite";
        OrgState.Invitation invitation = before.invitations().get(p.get("invite").stringValue());
        require(invitation != null && invitation.until().isAfter(at), "The invitation isn't open");
        require(invitation.address().equals(address), "The invitation names another address");
        require(!external || invitation.external(), "The invitation is for somebody of the company's own domains");
        for (String id : invitation.teams()) {
          OrgState.Team team = b.teams.get(id);
          if (team == null) continue;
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
      // However they came in, an invitation of their address has nothing left to do: none stays open to bring
      // them back after a removal.
      b.invitations.values().removeIf(i -> i.address().equals(address));
      b.members.put(account.key(), new OrgState.Member(account, address, kept, organization, device, key,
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

  /**
   * The lowest version of these rules that replays {@code op} against {@code before}, signed first by {@code signer}:
   * {@link #VERSION} for what version 1 refuses (an admin's binding of a domain that isn't their own, and the
   * admission as the company's own of somebody whose vouched address alone is at a trusted domain), 1 for everything
   * else. The Team Service takes an entry of the newer version only once every member's computer reads it.
   */
  public static int requiredVersion(OrgState before, OrgOperation.Parsed op, String signer) {
    if (before == null) {
      return 1;
    }
    return switch (op.op()) {
      case SOURCE_ADD -> {
        OrgState.Signer root = before.roots().get(signer);
        boolean own = root != null && !root.recovery() && op.text("provider").equals(root.account().provider())
            && OrgOperation.sourceValue(op.payload()).equals(root.organization());
        yield own ? 1 : VERSION;
      }
      case MEMBER_ADD -> {
        ObjectNode p = op.payload();
        if (!before.company() || p.get("external").booleanValue()) {
          yield 1;
        }
        String organization = p.has("organization") ? p.get("organization").stringValue() : null;
        yield before.byOrganization(op.account().provider(), organization) ? 1 : VERSION;
      }
      default -> 1;
    };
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
