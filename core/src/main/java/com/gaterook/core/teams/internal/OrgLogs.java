package com.gaterook.core.teams.internal;

import com.gaterook.core.platform.ProblemException;
import com.gaterook.core.platform.RowMac;
import com.gaterook.core.teams.internal.persistence.TeamOrgEntity;
import com.gaterook.core.teams.internal.persistence.TeamOrgEntryEntity;
import com.gaterook.core.teams.internal.persistence.TeamOrgEntryRepository;
import com.gaterook.core.teams.internal.persistence.TeamOrgRepository;
import com.gaterook.teams.protocol.Gsp;
import com.gaterook.teams.protocol.Jcs;
import com.gaterook.teams.protocol.OrgCheckpoint;
import com.gaterook.teams.protocol.OrgEntry;
import com.gaterook.teams.protocol.OrgIds;
import com.gaterook.teams.protocol.OrgLog;
import com.gaterook.teams.protocol.OrgOperation;
import com.gaterook.teams.protocol.OrgSigner;
import com.gaterook.teams.protocol.OrgState;
import com.gaterook.teams.protocol.ProtocolException;
import com.gaterook.teams.protocol.TeamsJson;
import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.temporal.ChronoUnit;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.locks.ReentrantLock;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.context.ApplicationEventPublisher;
import org.springframework.stereotype.Service;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ArrayNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * The organizations this home follows, each as the log this home verified by itself (docs/teams.md §6, §11). The
 * Team Service keeps an organization's log and signs a checkpoint of every head it shows; this home replays the
 * entries with the protocol library, which takes nothing but the log, and keeps the entries, the state they give,
 * the genesis it pinned at first contact and the newest checkpoint, each row under a row MAC and all of one head in
 * one transaction. Who belongs to an organization, who administers it and who hosts in it is read from here, never
 * from what the service answers.
 *
 * <p>An organization stops being trusted when its log forked (the service showed two histories of one position), an
 * entry broke a rule, or an entry was shown long after its operation expired. What shows it is kept as proof, and
 * the state stays the one before.
 */
@Service
public class OrgLogs {

  private static final Logger log = LoggerFactory.getLogger(OrgLogs.class);

  /** A verified log moved, or stopped being trusted. Published after the transaction that stored it. */
  public record Changed(String org, OrgState before, OrgState after, List<OrgLog.Applied> applied, String problem) {

    public Changed {
      applied = List.copyOf(applied);
    }
  }

  /**
   * An organization as this home holds it.
   *
   * @param state        the state at the last entry this home verified
   * @param checkpointAt the time the newest checkpoint of that head states, or {@code null}
   * @param problem      {@code fork}, {@code invalid} or {@code late} when the log is no longer trusted, else
   *                     {@code null}
   */
  public record Followed(String org, OrgState state, Instant pinnedAt, Instant checkpointAt, String problem,
      Instant problemAt) {

    public boolean trusted() {
      return problem == null;
    }
  }

  /** How this home's history of an organization stands beside the one a peer showed in a handshake. */
  public enum Met {
    /** Nothing to compare: the peer showed no head, or this home holds no history of the organization it trusts. */
    NOTHING(false),
    /** One history, as far as the older of the two reaches. */
    SAME(false),
    /** The peer showed a newer head without the Team Service's checkpoint of it, which proves nothing. */
    BEHIND(false),
    /**
     * The peer showed a newer head under the Team Service's checkpoint, and this home can't read up to it: nothing
     * of the organization passes until it can, since what it holds may lack a removal.
     */
    STALE(true),
    /** Another entry at one position, which the peer didn't prove with a checkpoint of the Team Service. */
    DIFFERENT(true),
    /** Another entry at one position under the Team Service's own signature: the log forked. */
    FORK(true);

    private final boolean apart;

    Met(boolean apart) {
      this.apart = apart;
    }

    /** Whether the two sides hold different histories: nothing of the organization passes between them. */
    public boolean apart() {
      return apart;
    }
  }

  static final String TABLE = "team_org";
  static final String ENTRY_TABLE = "team_org_entry";
  /** How long after a sync this home counts as online and synced, for the late-entry alarm. */
  private static final Duration SYNCED = Duration.ofMinutes(20);
  private static final int MAX_PAGES = 400;
  /** How far after this computer's clock a checkpoint may be dated and still keep a log fresh. */
  static final Duration SKEW = Duration.ofMinutes(5);
  /** How many pages of root entries a first contact reads: fifty entries a page, far past any organization. */
  private static final int MAX_ROOT_PAGES = 40;

  private final TeamAccounts accounts;
  private final CheckpointPins pins;
  private final TeamPins identities;
  private final TeamOrgRepository orgs;
  private final TeamOrgEntryRepository entries;
  private final RowMac rowMac;
  private final TeamWrites writes;
  private final ApplicationEventPublisher publisher;
  private final Clock clock;
  private final SecureRandom random = new SecureRandom();
  private final Map<String, ReentrantLock> locks = new ConcurrentHashMap<>();
  private final Map<String, OrgState> states = new ConcurrentHashMap<>();
  private final Map<String, Instant> syncedAt = new ConcurrentHashMap<>();

  public OrgLogs(TeamAccounts accounts, CheckpointPins pins, TeamPins identities, TeamOrgRepository orgs, TeamOrgEntryRepository entries,
      RowMac rowMac, TeamWrites writes, ApplicationEventPublisher publisher, Clock clock) {
    this.accounts = accounts;
    this.pins = pins;
    this.identities = identities;
    this.orgs = orgs;
    this.entries = entries;
    this.rowMac = rowMac;
    this.writes = writes;
    this.publisher = publisher;
    this.clock = clock;
  }

  // ── Reading what this home holds ─────────────────────────────────────────────────────────────────────────────

  /** The organizations this home follows whose rows verify. */
  public List<Followed> followed() {
    List<Followed> out = new ArrayList<>();
    for (TeamOrgEntity row : orgs.findAll()) {
      load(row).ifPresent(state -> out.add(view(row, state)));
    }
    return out;
  }

  /** The organization as this home holds it; empty when it follows no such organization, or its rows don't verify. */
  public Optional<Followed> followed(String org) {
    return orgs.findById(org).flatMap(row -> load(row).map(state -> view(row, state)));
  }

  /**
   * The verified state of an organization this home trusts: nothing here asks the Team Service. Empty when this home
   * doesn't follow the organization, or its log forked, broke a rule or was edited outside GateRook.
   */
  public Optional<OrgState> trusted(String org) {
    return followed(org).filter(Followed::trusted).map(Followed::state);
  }

  /** Whether verified policy permits this mode and recipient in this environment right now. */
  public boolean sharingAllowed(String org, String team, String mode, String env, boolean external) {
    return OrgPolicies.permits(policy(org, team), mode, env, external);
  }

  public Map<String, JsonNode> policy(String org, String team) {
    return trusted(org).map(state -> OrgPolicies.enforced(state, team)).orElseGet(Map::of);
  }

  public boolean distributionAllowed(String org, com.gaterook.teams.protocol.Distribution plan, String mode, String env,
      boolean external) {
    return trusted(org).map(s -> "copy".equals(mode) ? OrgPolicies.hostCopiesAllowed(s, plan.audience(), env, external)
        : OrgPolicies.permits(OrgPolicies.enforced(s, plan.audience().team(), plan), mode, env, external)).orElse(false);
  }

  public Map<String, JsonNode> policy(com.gaterook.core.teams.internal.persistence.TeamShareEntity share) {
    return trusted(share.orgId()).map(s -> OrgPolicies.enforced(s, share.teamId(), ShareAssignments.offer(share)))
        .orElseGet(Map::of);
  }

  public Map<String, JsonNode> policy(com.gaterook.core.teams.internal.persistence.TeamGrantEntity grant) {
    return trusted(grant.orgId()).map(s -> OrgPolicies.enforced(s, CopyLeases.team(grant), ShareAssignments.grant(grant)))
        .orElseGet(Map::of);
  }

  public boolean sharingAllowed(com.gaterook.core.teams.internal.persistence.TeamShareEntity share, boolean external) {
    var plan = ShareAssignments.offer(share);
    if (plan != null && "copy".equals(share.mode())) return distributionAllowed(share.orgId(), plan, "copy", share.env(), external);
    return OrgPolicies.permits(policy(share), share.mode(), share.env(), external);
  }

  /**
   * Whether this home trusts the organization's log and verified it up to a checkpoint the Team Service signed
   * within {@code within}: what a host asks before it serves (docs/teams.md §7).
   */
  public boolean fresh(String org, Duration within) {
    Followed f = followed(org).orElse(null);
    return f != null && f.trusted() && f.checkpointAt() != null
        && !f.checkpointAt().isBefore(clock.instant().minus(within));
  }

  /** Whether this home pinned the organization's genesis; it may not have read the log yet. */
  public boolean pinned(String org) {
    return orgs.findById(org).filter(this::verified).isPresent();
  }

  /**
   * What this home shows a peer in a handshake (docs/teams.md §10): the head it verified, with the Team Service's
   * checkpoint of it. Empty while it holds no history of the organization that it trusts.
   */
  public Optional<Gsp.Head> shown(String org) {
    return orgs.findById(org).filter(this::verified).filter(r -> r.problem() == null && r.seq() >= 0)
        .map(r -> new Gsp.Head(org, r.seq(), r.head(), r.checkpoint()));
  }

  /** {@code params} of a session of a share of {@code org}, with the head this home shows. */
  public Gsp.Params showing(Gsp.Params params, String org) {
    return shown(org).map(params::withHead).orElse(params);
  }

  /** The hash of the entry at {@code seq} as this home verified it, or empty. */
  public Optional<String> hashAt(String org, long seq) {
    return entries.findById(TeamOrgEntryEntity.id(org, seq)).filter(this::verified).map(TeamOrgEntryEntity::hash);
  }

  /** The entries this home verified, in order. */
  public List<OrgEntry> entries(String org) {
    List<OrgEntry> out = new ArrayList<>();
    for (TeamOrgEntryEntity e : entries.findByOrgIdOrderBySeq(org)) {
      if (!verified(e)) {
        return List.of();
      }
      out.add(entry(e));
    }
    return out;
  }

  /** The newest checkpoint this home verified, as it was signed; empty when it holds none. */
  public Optional<String> checkpoint(String org) {
    return orgs.findById(org).filter(this::verified).map(TeamOrgEntity::checkpoint);
  }

  /** What shows that the organization's log is no longer trusted, as it was kept; empty when nothing is wrong. */
  public Optional<String> proof(String org) {
    return orgs.findById(org).filter(this::verified).filter(r -> r.problem() != null).map(TeamOrgEntity::proof);
  }

  // ── First contact ────────────────────────────────────────────────────────────────────────────────────────────

  /**
   * The root entries of an organization as the Team Service shows them to its members and to the people it invited,
   * replayed here: who administers it. Nothing is stored and nothing is trusted yet: the person compares the company
   * code, and then {@link #follow} pins the genesis.
   *
   * @return the state the genesis gives and the certificates the root entries name, by their hash
   */
  public FirstContact firstContact(String org) {
    List<OrgEntry> root = new ArrayList<>();
    Map<String, JsonNode> certificates = new java.util.LinkedHashMap<>();
    long after = -1;
    for (int pageNo = 0;; pageNo++) {
      if (pageNo == MAX_ROOT_PAGES) {
        throw new ProtocolException("malformed", "The organization's root entries don't end");
      }
      long asked = after;
      JsonNode page = accounts.call("GET", "/v1/orgs/" + org + "/log/root" + (pageNo == 0 ? "" : "?after=" + after),
          null);
      for (OrgEntry e : parse(page)) {
        if (e.seq() <= after) {
          throw new ProtocolException("malformed", "The organization's root entries aren't in their order");
        }
        after = e.seq();
        root.add(e);
      }
      checkpoint(page, org);
      if (page.path("certificates").isObject()) {
        page.get("certificates").properties().forEach(c -> certificates.putIfAbsent(c.getKey(), c.getValue()));
      }
      // The service names the position the next page starts after, or nothing on the last page.
      JsonNode next = page.get("next");
      if (next == null || next.isNull()) {
        break;
      }
      if (!next.isIntegralNumber() || next.asLong() < after || next.asLong() == asked) {
        throw new ProtocolException("malformed", "The organization's root entries don't go on where they stopped");
      }
      after = next.asLong();
    }
    if (root.isEmpty() || root.getFirst().seq() != 0) {
      throw new ProtocolException("malformed", "The organization's root entries don't start with its genesis");
    }
    OrgLog.Step genesis = OrgLog.apply(null, root.getFirst());
    if (!genesis.state().id().equals(org)) {
      throw new ProtocolException("wrong-org", "The genesis is another organization's");
    }
    return new FirstContact(genesis.state(), root, certificates);
  }

  /**
   * The genesis signer's key is part of the company code pinned at first contact. For any later creator device,
   * require an enrollment certificate independently binding the signing key to the same provider account.
   */
  public void verifyCreatorSignature(OrgState state, OrgOperation.Op op, List<String> signers) {
    if (!state.company() || op != OrgOperation.Op.COMPANY_DELETE && op != OrgOperation.Op.ORG_DELETE) return;
    var candidates = signers.stream().filter(state::creatorDevice).toList();
    if (candidates.isEmpty()) return; // A partial proposal can still be waiting for its creator.
    var genesis = entries.findById(TeamOrgEntryEntity.id(state.id(), 0)).filter(this::verified)
        .map(OrgLogs::entry).filter(e -> e.hash().equals(state.genesis()));
    if (genesis.isPresent() && candidates.contains(OrgOperation.parse(genesis.get().op().getFirst()).signer())) return;
    FirstContact proof = firstContact(state.id());
    if (proof.genesis().genesis().equals(state.genesis())) {
      if (candidates.contains(OrgOperation.parse(proof.root().getFirst().op().getFirst()).signer())) return;
      for (String device : candidates) {
        var signer = state.roots().get(device);
        if (identities.vouchesForRoot(proof.certificates().get(signer.certificate()), signer)) return;
      }
    }
    throw ProblemException.conflict("Creator identity unverified", "Verify the company creator's signing computer before deleting the company.");
  }

  /** What a first contact read: the genesis state, the root entries and the certificates they name. */
  public record FirstContact(OrgState genesis, List<OrgEntry> root, Map<String, JsonNode> certificates) {}

  /**
   * Pins {@code genesis}, the hash of entry 0 the person looked at, without reading the log: somebody who was only
   * invited can't read it yet. A pin this home holds already stays; another genesis for the same organization is
   * refused.
   */
  public void pin(String org, String genesis) {
    // What is pinned is the first entry the Team Service shows now, which the person was shown: another one would
    // stay pinned and refuse the organization's real history later.
    String shown;
    try {
      shown = firstContact(org).root().getFirst().hash();
    } catch (ProtocolException e) {
      throw ProblemException.conflict("Can't verify", "What the Team Service shows of this organization doesn't "
          + "verify: " + e.getMessage());
    }
    if (!shown.equals(genesis)) {
      throw ProblemException.conflict("Company code changed", "The Team Service now shows this organization with "
          + "another company code than the one you checked. Look at it again. Nothing was changed.");
    }
    ReentrantLock lock = lock(org);
    lock.lock();
    try {
      TeamOrgEntity row = orgs.findById(org).orElse(null);
      if (row != null && verified(row)) {
        if (!row.genesis().equals(genesis)) {
          throw ProblemException.conflict("Another company", "This computer already follows this organization "
              + "with another company code. Nothing was changed.");
        }
        return;
      }
      TeamOrgEntity pinned = row != null ? row
          : new TeamOrgEntity(org, genesis, clock.instant().truncatedTo(ChronoUnit.SECONDS));
      writes.run(() -> {
        TeamOrgEntity saved = orgs.saveAndFlush(pinned);
        saved.mac(rowMac.sign(TABLE, saved.orgId(), saved.version(), fields(saved)));
        orgs.saveAndFlush(saved);
      });
    } finally {
      lock.unlock();
    }
  }

  /**
   * Pins {@code genesis}, the hash of entry 0 the person looked at, and reads the organization's log from its
   * start. A log that starts with another genesis is refused: it is another organization under the same name.
   */
  public Followed follow(String org, String genesis) {
    ReentrantLock lock = lock(org);
    lock.lock();
    try {
      TeamOrgEntity row = orgs.findById(org).orElse(null);
      if (row != null && !row.genesis().equals(genesis)) {
        throw ProblemException.conflict("Another company", "This computer already follows this organization with "
            + "another company code. Nothing was changed.");
      }
      if (row == null) {
        row = new TeamOrgEntity(org, genesis, clock.instant().truncatedTo(ChronoUnit.SECONDS));
      }
      return read(row);
    } finally {
      lock.unlock();
    }
  }

  /** The signed offer and its approval identify the organization by the hash of its genesis payload. */
  void followApproved(String org) {
    ReentrantLock lock = lock(org);
    lock.lock();
    try {
      TeamOrgEntity row = orgs.findById(org).orElse(null);
      if (row == null) {
        // firstContact verifies the genesis signature and derives the org id from its payload.
        follow(org, firstContact(org).genesis().genesis());
      } else if (verified(row) && row.seq() < 0 && row.problem() == null) {
        read(row);
      }
    } finally {
      lock.unlock();
    }
  }

  // ── Syncing ──────────────────────────────────────────────────────────────────────────────────────────────────

  /**
   * Reads the entries after the last one this home verified, replays them and stores what applied. A log that
   * forked or broke a rule is marked, with the proof, and answered as it is.
   *
   * @throws ProblemException            404 when this home doesn't follow the organization
   * @throws TeamServiceClient.Failure   when the Team Service can't be asked
   */
  public Followed sync(String org) {
    ReentrantLock lock = lock(org);
    lock.lock();
    try {
      TeamOrgEntity row = orgs.findById(org).filter(this::verified).orElseThrow(() ->
          ProblemException.notFound("Not followed", "This computer doesn't follow that organization yet."));
      return read(row);
    } finally {
      lock.unlock();
    }
  }

  /**
   * Reads the log again unless that was done within {@code within}: before this home acts on what the history
   * doesn't say (somebody isn't a member), it asks once more. What can't be read leaves what is known.
   */
  public void refresh(String org, Duration within) {
    Instant last = syncedAt.get(org);
    if (last != null && last.isAfter(clock.instant().minus(within)) || !accounts.active()) {
      return;
    }
    try {
      sync(org);
    } catch (RuntimeException e) {
      log.debug("The log of {} wasn't read: {}", org, e.toString());
    }
  }

  /** Syncs every organization this home follows, leaving the ones it can't reach as they are. */
  public void syncAll() {
    if (!accounts.active()) {
      return;
    }
    for (TeamOrgEntity row : orgs.findAll()) {
      try {
        sync(row.orgId());
      } catch (RuntimeException e) {
        log.debug("The log of {} wasn't read: {}", row.orgId(), e.toString());
      }
    }
  }

  private Followed read(TeamOrgEntity row) {
    String org = row.orgId();
    OrgState before = row.seq() < 0 ? null : load(row).orElseThrow(() ->
        ProblemException.conflict("Can't verify", "What this computer kept of the organization was changed outside "
            + "GateRook."));
    if (row.problem() != null) {
      return view(row, before);
    }
    boolean wasSynced = syncedAt.getOrDefault(org, Instant.EPOCH).isAfter(clock.instant().minus(SYNCED));
    OrgState state = before;
    List<OrgLog.Applied> applied = new ArrayList<>();
    List<OrgEntry> fresh = new ArrayList<>();
    OrgCheckpoint.Checkpoint checkpoint = null;
    // The newest checkpoint this reading was shown, of any position, starting with the one this home holds of its
    // head: one signed later that names an earlier position, or another entry at one position, proves the service
    // went back or forked.
    OrgCheckpoint.Checkpoint newest = held(row);
    String problem = null;
    ObjectNode proof = null;
    for (int pageNo = 0; pageNo < MAX_PAGES && problem == null; pageNo++) {
      long after = state == null ? -1 : state.seq();
      JsonNode page = accounts.call("GET", "/v1/orgs/" + org + "/log?after=" + after, null);
      List<OrgEntry> list = parse(page);
      OrgCheckpoint.Checkpoint c = checkpoint(page, org);
      if (newest != null && (OrgCheckpoint.withheld(newest, c) || OrgCheckpoint.fork(newest, c))) {
        problem = "fork";
        proof = forkProof(row, c, list);
        proof.put("earlier", newest.jws());
        if (OrgCheckpoint.withheld(newest, c)) {
          proof.put("kind", "withheld");
        }
        break;
      }
      if (newest == null || c.at().isAfter(newest.at())) {
        newest = c;
      }
      // Entries this home holds already, which a page may repeat at its start, are left out when they are the very
      // entries it holds.
      int held = 0;
      while (state != null && held < list.size() && list.get(held).seq() <= state.seq()
          && list.get(held).hash().equals(hashAt(org, list.get(held).seq()).orElse(null))) {
        held++;
      }
      list = list.subList(held, list.size());
      if (list.isEmpty()) {
        if (state == null) {
          throw new ProtocolException("malformed", "The organization has no log");
        }
        // A checkpoint is of the log's head when it was signed. With nothing after what this home holds, it states
        // this home's head, or the service tells another story than the one it told before.
        if (c.seq() == state.seq() && !c.hash().equals(state.head())) {
          problem = "fork";
          proof = forkProof(row, c, List.of());
        } else if (c.seq() < state.seq() && hashAt(org, c.seq()).filter(h -> !h.equals(c.hash())).isPresent()) {
          problem = "fork";
          proof = forkProof(row, c, List.of());
        } else if (c.covers(state) && dated(c)) {
          checkpoint = c;
        }
        // A checkpoint of a later position with no entry on the way to it: the service says there is more and
        // shows none. Nothing is proven by that; this reading reached no head, and the log's freshness says the rest.
        break;
      }
      OrgEntry first = list.getFirst();
      if (state != null && (first.seq() != state.seq() + 1 || !state.head().equals(first.prev()))) {
        // The service's entries don't continue the history it showed this home before. That is a fork only when its
        // own checkpoint says so: the page's entries lead, entry by entry, to the head it signed, and the first of
        // them stands at a position this home holds, or names another entry there as its predecessor.
        if (first.seq() <= state.seq() + 1 && chainsTo(list, c, org)) {
          problem = "fork";
          proof = forkProof(row, c, list);
        } else {
          log.warn("The Team Service showed entries of {} from position {} that don't continue the history this "
              + "computer holds through {}, without its checkpoint of them; nothing was taken", org, first.seq(),
              state.seq());
        }
        break;
      }
      if (state == null && !first.hash().equals(row.genesis())) {
        throw ProblemException.conflict("Another company", "The Team Service shows another start of this "
            + "organization than the company code you checked. Nothing was stored.");
      }
      OrgLog.Result result = OrgLog.extend(state, list);
      state = result.state();
      if (state != null && state.deleted() && !result.applied().isEmpty()) {
        OrgLog.Applied last = result.applied().getLast();
        verifyCreatorSignature(state, last.op().op(), last.signers());
      }
      applied.addAll(result.applied());
      fresh.addAll(list.subList(0, result.applied().size()));
      if (!result.valid()) {
        problem = "invalid";
        proof = TeamsJson.object();
        proof.put("seq", result.refusal().seq());
        proof.put("rule", result.refusal().rule().wire());
        proof.put("message", result.refusal().message());
        proof.set("entry", list.get(result.applied().size()).toJson());
        break;
      }
      OrgEntry last = list.getLast();
      // The page's checkpoint is the head's: of the entry this page reaches, or of a later one when there is more
      // to read. One of an earlier position, or of another entry at this one, isn't a checkpoint of these entries.
      if (c.seq() < last.seq() || c.seq() == last.seq() && !c.hash().equals(last.hash())) {
        problem = "invalid";
        proof = TeamsJson.object();
        proof.put("seq", last.seq());
        proof.put("rule", "checkpoint");
        proof.put("message", "The checkpoint isn't of the head the page's entries lead to");
        proof.put("checkpoint", c.jws());
        proof.set("entry", last.toJson());
        break;
      }
      if (c.seq() == last.seq()) {
        // A checkpoint dated after this computer's clock keeps nothing fresh: the entries are taken, the time isn't.
        checkpoint = dated(c) ? c : null;
        break;
      }
    }
    Instant now = clock.instant();
    if (problem == null && wasSynced) {
      // This home was online and synced: an entry it sees only now, long after its operation expired, was appended
      // outside the operation's validity under an earlier time.
      for (OrgLog.Applied a : applied) {
        if (OrgLog.late(a, now)) {
          problem = "late";
          proof = TeamsJson.object();
          proof.put("seq", a.entry().seq());
          proof.put("seenAt", OrgEntry.formatTime(now.truncatedTo(ChronoUnit.SECONDS)));
          proof.set("entry", a.entry().toJson());
          break;
        }
      }
    }
    if (state == null) {
      throw new ProtocolException("malformed", "The organization's log has no entry that applies");
    }
    store(row, state, fresh, checkpoint, problem, proof, now);
    if (problem == null) {
      syncedAt.put(org, now);
    }
    Followed out = view(orgs.findById(org).orElse(row), state);
    if (!applied.isEmpty() || problem != null) {
      publisher.publishEvent(new Changed(org, before, state, applied, problem));
    }
    return out;
  }

  /**
   * Whether {@code c}, which the service signed as the head now, and the checkpoint this home holds of its own head
   * prove that the service went back: the one signed later names the earlier position.
   */
  private boolean withheld(TeamOrgEntity row, OrgCheckpoint.Checkpoint c) {
    OrgCheckpoint.Checkpoint ours = held(row);
    return ours != null && OrgCheckpoint.withheld(ours, c);
  }

  /** The checkpoint this home holds of its head, verified again; {@code null} when it holds none that verifies. */
  private OrgCheckpoint.Checkpoint held(TeamOrgEntity row) {
    if (row.checkpoint() == null) {
      return null;
    }
    try {
      String kid = com.gaterook.teams.protocol.Jws.parse(row.checkpoint(), OrgCheckpoint.MAX_CHARS).kid();
      return OrgCheckpoint.verify(row.checkpoint(), pins.keysFor(kid));
    } catch (RuntimeException e) {
      return null;
    }
  }

  /**
   * Whether a checkpoint's time is at most a few minutes after this computer's clock: only such a one keeps a log
   * fresh. One dated later is still the service's statement of a head, and still counts as proof against it.
   */
  private boolean dated(OrgCheckpoint.Checkpoint c) {
    return !c.at().isAfter(clock.instant().plus(SKEW));
  }

  /** Whether {@code list} is one chain of entries, each following the one before, up to the head {@code c} states. */
  private static boolean chainsTo(List<OrgEntry> list, OrgCheckpoint.Checkpoint c, String org) {
    for (int i = 1; i < list.size(); i++) {
      OrgEntry e = list.get(i);
      OrgEntry before = list.get(i - 1);
      if (e.seq() != before.seq() + 1 || !before.hash().equals(e.prev())) {
        return false;
      }
    }
    return c.states(org, list.getLast());
  }

  /** The two histories: this home's newest checkpoint, the service's other one, and the entries that came with it. */
  private static ObjectNode forkProof(TeamOrgEntity row, OrgCheckpoint.Checkpoint theirs, List<OrgEntry> with) {
    ObjectNode proof = TeamsJson.object();
    proof.put("ours", row.checkpoint());
    proof.put("oursSeq", row.seq());
    proof.put("oursHash", row.head());
    proof.put("theirs", theirs.jws());
    ArrayNode list = proof.putArray("entries");
    with.forEach(e -> list.add(e.toJson()));
    return proof;
  }

  /**
   * A peer showed its head of an organization in a handshake (docs/teams.md §10, §11). When the peer is ahead, this
   * home reads the log again before anything else. Where both hold an entry at the peer's position, the two hashes
   * must be one: another hash that the peer proves with a checkpoint of the Team Service is a fork, kept with both
   * checkpoints, and stops the organization here; one it doesn't prove only keeps the two sides apart, so that no
   * member's computer can stop an organization by what it says. A checkpoint of this home's own head that is newer
   * than the one it holds is kept: the service stated that head at that time, whoever carried the statement.
   */
  public Met meet(String org, Gsp.Head theirs) {
    if (theirs == null || !theirs.org().equals(org)) {
      return Met.NOTHING;
    }
    Followed mine = followed(org).orElse(null);
    if (mine == null || !mine.trusted()) {
      return Met.NOTHING;
    }
    OrgCheckpoint.Checkpoint stated = stated(theirs);
    if (stated != null && orgs.findById(org).filter(this::verified).filter(r -> withheld(r, stated)).isPresent()) {
      // The service signed one of the two heads later and for the earlier position: it withheld entries from one
      // of the two computers. Both checkpoints are kept; which history is whole isn't this computer's to say.
      return apart(org, stated, theirs, "withheld") ? Met.FORK : Met.NOTHING;
    }
    if (mine.state().seq() < theirs.seq()) {
      try {
        mine = sync(org);
      } catch (RuntimeException e) {
        log.debug("The log of {} wasn't read after a peer showed a newer head: {}", org, e.toString());
      }
      if (!mine.trusted()) {
        return mine.problem() != null ? Met.FORK : Met.NOTHING;
      }
      // What this reading was given is compared with the peer's checkpoint again: a checkpoint of this home's own,
      // earlier head signed after the peer's proves that the service held entries back.
      if (stated != null && orgs.findById(org).filter(this::verified).filter(r -> withheld(r, stated)).isPresent()) {
        return apart(org, stated, theirs, "withheld") ? Met.FORK : Met.NOTHING;
      }
    }
    if (mine.state().seq() < theirs.seq()) {
      if (stated == null) {
        return Met.BEHIND;
      }
      // A head the service signed is beyond what it shows this computer: until this computer reads up to it, what
      // it holds may lack a removal, and nothing that needs the organization is served or used.
      log.warn("A peer holds entry {} of {} under the Team Service's checkpoint {}; the service shows this computer "
          + "nothing after entry {} (its checkpoint {})", theirs.seq(), org, stated.jws(), mine.state().seq(),
          orgs.findById(org).map(TeamOrgEntity::checkpoint).orElse(null));
      return Met.STALE;
    }
    boolean level = mine.state().seq() == theirs.seq();
    String here = level ? mine.state().head() : hashAt(org, theirs.seq()).orElse(null);
    if (here == null) {
      // An entry this home kept no longer verifies: its own copy says nothing about the peer's.
      return Met.NOTHING;
    }
    if (here.equals(theirs.hash())) {
      if (level && stated != null) {
        keep(org, stated);
      }
      return Met.SAME;
    }
    if (stated == null) {
      log.warn("A peer showed another entry {} of {} than this computer verified, without a checkpoint that "
          + "proves it", theirs.seq(), org);
      return Met.DIFFERENT;
    }
    apart(org, stated, theirs, null);
    return Met.FORK;
  }

  /**
   * Keeps the proof that the Team Service showed this home and a peer two histories, and stops trusting the log.
   * False when this home's copy can't be read, or was marked before.
   */
  private boolean apart(String org, OrgCheckpoint.Checkpoint stated, Gsp.Head theirs, String kind) {
    ReentrantLock lock = lock(org);
    lock.lock();
    try {
      TeamOrgEntity row = orgs.findById(org).filter(this::verified).orElse(null);
      OrgState state = row == null ? null : load(row).orElse(null);
      if (state == null || row.problem() != null) {
        return false;
      }
      ObjectNode proof = TeamsJson.object();
      proof.put("ours", row.checkpoint());
      proof.put("oursSeq", row.seq());
      proof.put("oursHash", row.head());
      proof.put("theirs", stated.jws());
      proof.put("seq", theirs.seq());
      proof.put("here", theirs.seq() <= row.seq() ? hashAt(org, theirs.seq()).orElse(null) : null);
      proof.put("there", theirs.hash());
      if (kind != null) {
        proof.put("kind", kind);
      }
      store(row, state, List.of(), null, "fork", proof, clock.instant());
      publisher.publishEvent(new Changed(org, state, state, List.of(), "fork"));
      return true;
    } finally {
      lock.unlock();
    }
  }

  /**
   * The Team Service's checkpoint of the head a peer showed, when it sent one that verifies, states that head and is
   * dated no later than a few minutes after this computer's clock.
   */
  private OrgCheckpoint.Checkpoint stated(Gsp.Head theirs) {
    if (theirs.checkpoint() == null) {
      return null;
    }
    try {
      String kid = com.gaterook.teams.protocol.Jws.parse(theirs.checkpoint(), OrgCheckpoint.MAX_CHARS).kid();
      OrgCheckpoint.Checkpoint c = OrgCheckpoint.verify(theirs.checkpoint(), pins.keysFor(kid));
      return c.org().equals(theirs.org()) && c.seq() == theirs.seq() && c.hash().equals(theirs.hash()) && dated(c)
          ? c : null;
    } catch (RuntimeException e) {
      return null;
    }
  }

  /** Keeps a verified checkpoint of this home's own head when it is newer than the one held. */
  private void keep(String org, OrgCheckpoint.Checkpoint c) {
    ReentrantLock lock = lock(org);
    lock.lock();
    try {
      TeamOrgEntity row = orgs.findById(org).filter(this::verified).orElse(null);
      OrgState state = row == null ? null : load(row).orElse(null);
      if (state == null || row.problem() != null || !c.covers(state) || !dated(c)
          || row.checkpointAt() != null && !c.at().isAfter(row.checkpointAt())) {
        return;
      }
      store(row, state, List.of(), c, null, null, clock.instant());
    } finally {
      lock.unlock();
    }
  }

  // ── Signing and appending ────────────────────────────────────────────────────────────────────────────────────

  /**
   * Creates an organization: this device signs the genesis, the Team Service takes it as entry 0, and this home pins
   * and stores what it made itself.
   *
   * @param fields the fields of {@code org.create}
   */
  public Followed create(ObjectNode fields) {
    Instant now = clock.instant().truncatedTo(ChronoUnit.SECONDS);
    ObjectNode payload = OrgOperation.payload(OrgOperation.Op.ORG_CREATE, null, -1, now, fields, random);
    String genesis = OrgOperation.sign(OrgSigner.of(accounts.key()), payload);
    String org = OrgIds.orgId(Jcs.bytes(payload));
    JsonNode answer = accounts.call("POST", "/v1/orgs", TeamsJson.object().put("genesis", genesis));
    OrgEntry entry = OrgEntry.fromJson(answer.path("entry"));
    if (entry.seq() != 0 || !entry.op().equals(List.of(genesis))) {
      throw new ProtocolException("malformed", "The Team Service answered another genesis");
    }
    ReentrantLock lock = lock(org);
    lock.lock();
    try {
      TeamOrgEntity row = orgs.findById(org).orElseGet(() -> new TeamOrgEntity(org, entry.hash(), now));
      return read(row);
    } finally {
      lock.unlock();
    }
  }

  /** One JWS of {@code op} by this device, against the head this home verified. */
  public String sign(String org, OrgOperation.Op op, ObjectNode fields) {
    return sign(org, op, fields, OrgSigner.of(accounts.key()));
  }

  /** As {@link #sign(String, OrgOperation.Op, ObjectNode)}, by another signer: the organization's recovery key. */
  public String sign(String org, OrgOperation.Op op, ObjectNode fields, OrgSigner signer) {
    OrgState state = usable(org);
    ObjectNode payload = OrgOperation.payload(op, org, state.seq(), clock.instant().truncatedTo(ChronoUnit.SECONDS),
        fields, random);
    return OrgOperation.sign(signer, payload);
  }

  /** Applies a confirmed membership decision only while its signed organization head still matches. */
  public <T> T atHead(String org, String head, java.util.function.Supplier<T> action) {
    ReentrantLock lock = lock(org);
    lock.lock();
    try {
      if (!usable(org).head().equals(head)) {
        throw ProblemException.conflict("Changed meanwhile", "Organization membership or policy changed. Review it again.");
      }
      return action.get();
    } finally {
      lock.unlock();
    }
  }

  /**
   * Signs {@code op} with this device at the head this home verified and appends it. The operation is replayed here
   * first, so one the rules refuse is never sent; then the log is read again, and the entry that carries the
   * operation is answered as this home verified it.
   *
   * @throws ProblemException          409 when the rules refuse it here, with the rule's message
   * @throws TeamServiceClient.Failure when the Team Service refuses it
   */
  public OrgLog.Applied append(String org, OrgOperation.Op op, ObjectNode fields) {
    return append(org, List.of(sign(org, op, fields)));
  }

  /** Appends an operation that carries every signature it needs. */
  public OrgLog.Applied append(String org, List<String> jws) {
    ReentrantLock lock = lock(org);
    lock.lock();
    try {
      OrgState state = usable(org);
      OrgOperation.Parsed parsed = OrgOperation.parse(jws.getFirst()).op();
      Instant now = clock.instant().truncatedTo(ChronoUnit.SECONDS);
      Instant at = now.isBefore(state.headAt()) ? state.headAt() : now;
      try {
        var next = OrgLog.apply(state, new OrgEntry(state.seq() + 1, state.head(), at, jws));
        verifyCreatorSignature(state, next.applied().op().op(), next.applied().signers());
      } catch (OrgLog.Refused refused) {
        // The service may be ahead of this home: read once, and say what the rules say against the newest state.
        OrgState newer = sync(org).state();
        if (newer.seq() == state.seq()) {
          throw refusal(refused.refusal());
        }
        throw ProblemException.conflict("Changed meanwhile", "The organization changed while this was being "
            + "prepared. Look at it again.");
      }
      ObjectNode body = TeamsJson.object();
      ArrayNode list = body.putArray("op");
      jws.forEach(list::add);
      JsonNode answer = accounts.call("POST", "/v1/orgs/" + org + "/log", body);
      TeamOrgEntity row = orgs.findById(org).filter(this::verified).orElseThrow();
      OrgLog.Applied direct = taken(row, state, answer, parsed.id());
      if (direct != null) {
        return direct;
      }
      long from = row.seq();
      Followed after = read(row);
      for (TeamOrgEntryEntity e : entries.findByOrgIdAndSeqGreaterThanOrderBySeq(org, from)) {
        OrgEntry entry = entry(e);
        if (OrgOperation.parse(entry.op().getFirst()).op().id().equals(parsed.id())) {
          return new OrgLog.Applied(entry, parsed, List.of());
        }
      }
      if (after.problem() != null) {
        throw ProblemException.conflict("History can't be trusted", "The organization's history stopped verifying "
            + "on this computer. Nothing more is changed from here until that is resolved.");
      }
      throw ProblemException.conflict("Not confirmed", "This computer doesn't see the change in the "
          + "organization's history, whatever the Team Service answered. Look at the organization again before you "
          + "make it once more.");
    } finally {
      lock.unlock();
    }
  }

  /**
   * The entry the Team Service answered an append with, when it directly follows the head this home verified: it is
   * replayed, its checkpoint verified, and both are stored. This is also the only way to learn of an operation after
   * which this account can't read the log any more (leaving, or deleting the organization).
   *
   * @param opId the id of the operation this home posted: an answer that carries another one is no answer to it
   * @return what applied, or {@code null} when other entries came in between and the log has to be read
   */
  private OrgLog.Applied taken(TeamOrgEntity row, OrgState state, JsonNode answer, String opId) {
    if (answer == null || !answer.path("entry").isObject()) {
      return null;
    }
    OrgEntry entry = OrgEntry.fromJson(answer.get("entry"));
    if (entry.seq() != state.seq() + 1 || !state.head().equals(entry.prev()) || entry.op().isEmpty()) {
      return null;
    }
    try {
      if (!OrgOperation.parse(entry.op().getFirst()).op().id().equals(opId)) {
        return null;
      }
    } catch (RuntimeException e) {
      return null;
    }
    OrgLog.Step step;
    try {
      step = OrgLog.apply(state, entry);
    } catch (OrgLog.Refused refused) {
      return null;
    }
    verifyCreatorSignature(state, step.applied().op().op(), step.applied().signers());
    // The answer's checkpoint is the head's. When it is this entry's, this home holds the head; when somebody
    // appended after it meanwhile, the log is read again.
    OrgCheckpoint.Checkpoint c = checkpoint(answer, row.orgId());
    if (!c.states(row.orgId(), entry) || !dated(c)) {
      return null;
    }
    OrgCheckpoint.Checkpoint ours = held(row);
    if (ours != null && (OrgCheckpoint.withheld(ours, c) || OrgCheckpoint.fork(ours, c))) {
      return null;
    }
    Instant now = clock.instant();
    // The late-entry alarm holds for an entry first seen in an answer as for one a reading brings.
    if (syncedAt.getOrDefault(row.orgId(), Instant.EPOCH).isAfter(now.minus(SYNCED)) && OrgLog.late(step.applied(), now)) {
      return null;
    }
    store(row, step.state(), List.of(entry), c, null, null, now);
    syncedAt.put(row.orgId(), now);
    publisher.publishEvent(new Changed(row.orgId(), state, step.state(), List.of(step.applied()), null));
    return step.applied();
  }

  /** What a refusal of the rules says to the person. */
  public static ProblemException refusal(OrgLog.Refusal r) {
    return switch (r.rule()) {
      case SIGNER -> ProblemException.conflict("Not from this computer", r.message() + ".");
      case EXPIRED -> ProblemException.conflict("Too late", "The change wasn't sent in time. Try again.");
      case OVERTAKEN -> ProblemException.conflict("Changed meanwhile", "Something was removed in the organization "
          + "after this was signed, so it no longer counts. Look at it again, and make the change again if you "
          + "still want it.");
      default -> ProblemException.conflict("Can't be done", r.message() + ".");
    };
  }

  private OrgState usable(String org) {
    Followed f = followed(org).orElseThrow(() -> ProblemException.notFound("Not followed",
        "This computer doesn't follow that organization yet."));
    if (!f.trusted()) {
      throw ProblemException.conflict("History can't be trusted", "The organization's history doesn't verify on "
          + "this computer. Nothing is changed from here until that is resolved.");
    }
    return f.state();
  }

  // ── Forgetting ───────────────────────────────────────────────────────────────────────────────────────────────

  /** Stops following an organization: everything this home kept of it goes. */
  public void forget(String org) {
    ReentrantLock lock = lock(org);
    lock.lock();
    try {
      writes.run(() -> {
        entries.deleteByOrgId(org);
        orgs.deleteById(org);
      });
      states.remove(org);
      syncedAt.remove(org);
    } finally {
      lock.unlock();
    }
  }

  // ── Storage ──────────────────────────────────────────────────────────────────────────────────────────────────

  private void store(TeamOrgEntity row, OrgState state, List<OrgEntry> fresh, OrgCheckpoint.Checkpoint checkpoint,
      String problem, ObjectNode proof, Instant now) {
    Instant seen = now.truncatedTo(ChronoUnit.SECONDS);
    writes.run(() -> {
      for (OrgEntry e : fresh) {
        TeamOrgEntryEntity saved = entries.saveAndFlush(new TeamOrgEntryEntity(row.orgId(), e.seq(), e.hash(),
            Jcs.text(e.toJson()), seen));
        saved.mac(rowMac.sign(ENTRY_TABLE, saved.id(), saved.version(), fields(saved)));
        entries.saveAndFlush(saved);
      }
      boolean moved = row.seq() != state.seq() || !state.head().equals(row.head());
      row.head(state.seq(), state.head(), Jcs.text(state.toJson()));
      // The newest statement of a head is the one kept: an earlier one of the same head changes nothing.
      if (checkpoint != null && (moved || row.checkpointAt() == null
          || checkpoint.at().isAfter(row.checkpointAt()))) {
        row.checkpoint(checkpoint.jws(), checkpoint.at());
      }
      if (problem != null) {
        row.problem(problem, proof == null ? null : Jcs.text(proof), seen);
      }
      TeamOrgEntity saved = orgs.saveAndFlush(row);
      saved.mac(rowMac.sign(TABLE, saved.orgId(), saved.version(), fields(saved)));
      orgs.saveAndFlush(saved);
    });
    states.put(row.orgId(), state);
  }

  /**
   * The state at the row's head: the one kept in memory, or a replay of the stored entries, which must reach the
   * head the row names. Empty when a row was changed outside GateRook.
   */
  private Optional<OrgState> load(TeamOrgEntity row) {
    if (!verified(row) || row.seq() < 0) {
      return Optional.empty();
    }
    OrgState cached = states.get(row.orgId());
    if (cached != null && cached.seq() == row.seq() && cached.head().equals(row.head())) {
      return Optional.of(cached);
    }
    List<OrgEntry> stored = entries(row.orgId());
    if (stored.isEmpty() || !stored.getFirst().hash().equals(row.genesis())) {
      return Optional.empty();
    }
    // A verified local checkpoint may already end in a legacy company deletion. New entries always use strict replay.
    boolean previouslyDeleted = TeamsJson.MAPPER.readTree(row.state()).path("deleted").asBoolean(false);
    OrgLog.Result replay = previouslyDeleted ? OrgLog.replayPreviouslyDeleted(stored, row.head()) : OrgLog.replay(stored);
    OrgState state = replay.state();
    if (!replay.valid() || state == null || state.seq() != row.seq() || !state.head().equals(row.head())) {
      return Optional.empty();
    }
    states.put(row.orgId(), state);
    return Optional.of(state);
  }

  private Followed view(TeamOrgEntity row, OrgState state) {
    return new Followed(row.orgId(), state, row.pinnedAt(), row.checkpointAt(), row.problem(), row.problemAt());
  }

  private boolean verified(TeamOrgEntity r) {
    return rowMac.verify(TABLE, r.orgId(), r.version(), fields(r), r.mac());
  }

  private boolean verified(TeamOrgEntryEntity e) {
    return rowMac.verify(ENTRY_TABLE, e.id(), e.version(), fields(e), e.mac());
  }

  private ObjectNode fields(TeamOrgEntity r) {
    ObjectNode f = rowMac.fields();
    f.put("genesis", r.genesis());
    f.put("pinnedAt", r.pinnedAt().getEpochSecond());
    f.put("seq", r.seq());
    f.put("head", r.head());
    f.put("state", digest(r.state()));
    f.put("checkpoint", r.checkpoint());
    f.put("checkpointAt", r.checkpointAt() == null ? null : r.checkpointAt().getEpochSecond());
    f.put("problem", r.problem());
    f.put("proof", r.proof() == null ? null : digest(r.proof()));
    f.put("problemAt", r.problemAt() == null ? null : r.problemAt().getEpochSecond());
    return f;
  }

  private ObjectNode fields(TeamOrgEntryEntity e) {
    ObjectNode f = rowMac.fields();
    f.put("orgId", e.orgId());
    f.put("seq", e.seq());
    f.put("hash", e.hash());
    f.put("entry", digest(e.entry()));
    f.put("seenAt", e.seenAt().getEpochSecond());
    return f;
  }

  private static String digest(String text) {
    return com.gaterook.teams.protocol.B64.encode(com.gaterook.teams.protocol.Hashes.sha256(
        text.getBytes(StandardCharsets.UTF_8)));
  }

  private static OrgEntry entry(TeamOrgEntryEntity e) {
    return OrgEntry.fromJson(TeamsJson.parseObject(e.entry().getBytes(StandardCharsets.UTF_8), 2 * 1024 * 1024,
        "A stored entry"));
  }

  // ── What the service sends ───────────────────────────────────────────────────────────────────────────────────

  private static List<OrgEntry> parse(JsonNode page) {
    List<OrgEntry> out = new ArrayList<>();
    if (page == null || !page.path("entries").isArray()) {
      throw new ProtocolException("malformed", "The Team Service sent no entries");
    }
    for (JsonNode e : page.get("entries")) {
      out.add(OrgEntry.fromJson(e));
    }
    return out;
  }

  /** The checkpoint that came with a page, verified with a key this build pins. */
  private OrgCheckpoint.Checkpoint checkpoint(JsonNode page, String org) {
    String jws = page.path("checkpoint").asString("");
    String kid;
    try {
      kid = com.gaterook.teams.protocol.Jws.parse(jws, OrgCheckpoint.MAX_CHARS).kid();
    } catch (RuntimeException e) {
      throw new ProtocolException("malformed", "The Team Service sent no checkpoint");
    }
    OrgCheckpoint.Checkpoint c = OrgCheckpoint.verify(jws, pins.keysFor(kid));
    if (!org.equals(c.org())) {
      throw new ProtocolException("wrong-org", "The checkpoint is another organization's");
    }
    return c;
  }

  private ReentrantLock lock(String org) {
    return locks.computeIfAbsent(org, o -> new ReentrantLock());
  }
}
