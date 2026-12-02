package com.gaterook.core.teams.internal;

import com.gaterook.core.teams.internal.persistence.TeamGrantEntity;
import com.gaterook.core.teams.internal.persistence.TeamShareEntity;
import com.gaterook.teams.protocol.Jws;
import com.gaterook.teams.protocol.ProtocolException;
import com.gaterook.teams.protocol.Statements;
import com.gaterook.teams.protocol.TeamsJson;
import java.security.SecureRandom;
import java.security.interfaces.ECPublicKey;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.temporal.ChronoUnit;
import java.util.List;
import java.util.Set;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.locks.ReentrantLock;
import java.util.function.Consumer;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.DisposableBean;
import org.springframework.stereotype.Component;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * The leases of copies (docs/teams.md §9). The source's origin device signs a lease for each copy grant it holds,
 * {@code {grant, seq, until}}, and renews it while less than half of it is left; the Team Service passes it on. The
 * recipient takes a lease only as the source's pinned device signed it, for this very grant, with a sequence that
 * rises, no longer than the approval's terms allow and not past the grant's own end. A copy runs only while its lease
 * holds by {@link TrustedTime}: a recipient who stays offline, or a Team Service that withholds a revocation, loses it
 * when the lease ends.
 */
@Component
public class CopyLeases implements DisposableBean, com.gaterook.core.connectors.TeamCopies.Access {

  private static final Logger log = LoggerFactory.getLogger(CopyLeases.class);
  /** What a lease says; one with anything else is refused. */
  private static final Set<String> LEASE_MEMBERS = Set.of("grant", "seq", "until");
  /** A lease when the policy can't be read, and the longest one outside production. */
  public static final int DEFAULT_DAYS = 7;
  public static final int MAX_DAYS = 30;
  public static final int MAX_PROD_DAYS = 3;
  /** How often the source looks for leases to renew, and the recipient for leases it didn't hear of. */
  private static final Duration RENEW_EVERY = Duration.ofMinutes(15);
  static final Duration FETCH_EVERY = Duration.ofHours(6);

  private final TeamAccounts accounts;
  private final ShareStore store;
  private final TeamPins pins;
  private final TrustedTime time;
  private final Reconfirmations reconfirmations;
  private final Hosts hosts;
  private final AssignedAuthorities authorities;
  private final HostArchives archives;
  private final CopyStore copies;
  private final org.springframework.beans.factory.ObjectProvider<CopyPackages> packages;
  private final OrgLogs logs;
  private final TeamsConfig config;
  private final Clock clock;
  private final SecureRandom random = new SecureRandom();
  private final ReentrantLock issuing = new ReentrantLock();
  private final List<Consumer<TeamGrantEntity>> onLease = new CopyOnWriteArrayList<>();
  private final ScheduledExecutorService timer = Executors.newSingleThreadScheduledExecutor(Thread.ofVirtual()
      .name("copy-leases").factory());
  private volatile Instant fetchedAt = Instant.EPOCH;

  public CopyLeases(TeamAccounts accounts, ShareStore store, TeamPins pins, TrustedTime time,
      Reconfirmations reconfirmations, Hosts hosts, TeamsConfig config, Clock clock, OrgLogs logs, AssignedAuthorities authorities, HostArchives archives, CopyStore copies,
      org.springframework.beans.factory.ObjectProvider<CopyPackages> packages) {
    this.packages = packages;
    this.archives = archives;
    this.copies = copies;
    this.authorities = authorities;
    this.logs = logs;
    this.hosts = hosts;
    this.config = config;
    this.reconfirmations = reconfirmations;
    this.accounts = accounts;
    this.store = store;
    this.pins = pins;
    this.time = time;
    this.clock = clock;
    timer.scheduleWithFixedDelay(this::round, 20, every(config, RENEW_EVERY).toSeconds(), TimeUnit.SECONDS);
  }

  /**
   * How long the leases of {@code grant} last: the whole days its approval's terms name, or less in a development
   * build that set {@code gateway.teams.test.lease} (never longer than the terms allow).
   */
  public Duration term(TeamGrantEntity grant) {
    Duration days = Duration.ofDays(Math.max(1, days(grant)));
    return config.testLease().filter(t -> t.compareTo(days) < 0).orElse(days);
  }

  /** {@code usual}, or an eighth of a development build's short lease (five seconds at least) when that is shorter. */
  static Duration every(TeamsConfig config, Duration usual) {
    return config.testLease().map(t -> t.dividedBy(8)).map(d -> d.compareTo(Duration.ofSeconds(5)) < 0
        ? Duration.ofSeconds(5) : d).filter(d -> d.compareTo(usual) < 0).orElse(usual);
  }

  /**
   * The signed times this home holds, as a floor of trusted time: no clock set back goes behind them. Read when the
   * master key is there (a row's MAC needs it), at the first round.
   */
  private volatile boolean floored;

  private void floor() {
    if (!floored) {
      store.grants("recipient").stream().filter(g -> "live".equals(g.state()) && g.leaseIat() != null)
          .map(TeamGrantEntity::leaseIat).max(Instant::compareTo).ifPresent(time::observe);
      floored = true;
    }
  }

  /** Who hears that a received copy's lease changed (it may run again). */
  public void onLease(Consumer<TeamGrantEntity> listener) {
    onLease.add(listener);
  }

  // ── The source ─────────────────────────────────────────────────────────────────────────────────────────────

  /**
   * The lease a new copy grant of {@code share} gets, in days: the policy's default for the share's environment,
   * no longer than its maximum and than {@link #MAX_DAYS} ({@link #MAX_PROD_DAYS} in production).
   */
  public int days(TeamShareEntity share) {
    int longest = "prod".equals(share.env()) ? MAX_PROD_DAYS : MAX_DAYS;
    var policy = logs.policy(share);
    JsonNode usual = policy.get("lease.days." + share.env() + ".default");
    JsonNode max = policy.get("lease.days." + share.env() + ".max");
    if (usual == null || max == null) throw new IllegalStateException("The signed lease policy is unavailable");
    return Math.min(longest, Math.min(usual.asInt(), max.asInt()));
  }

  /** The team an approval names, or {@code null} for the whole organization (or one that can't be read). */
  public static String team(TeamGrantEntity grant) {
    try {
      return TeamsJson.parseObject(Jws.parse(grant.approvalJws(), Statements.MAX_CHARS).payload(),
          Statements.MAX_CHARS, "The approval").path("team").asString(null);
    } catch (RuntimeException e) {
      return null;
    }
  }

  /** The lease days an approval's terms name; 0 when there are none. */
  public static int days(TeamGrantEntity grant) {
    try {
      ObjectNode p = TeamsJson.parseObject(Jws.parse(grant.approvalJws(), Statements.MAX_CHARS).payload(),
          Statements.MAX_CHARS, "The approval");
      JsonNode lease = p.path("terms").path("lease");
      return lease.isInt() ? lease.asInt() : 0;
    } catch (RuntimeException e) {
      return 0;
    }
  }

  /**
   * Signs and posts a new lease of {@code grant}, a copy grant this home holds as the source: as long as its terms
   * say, never past the grant's end.
   *
   * @return whether the Team Service took it
   */
  public boolean issue(TeamShareEntity share, TeamGrantEntity grant) {
    if (!"copy".equals(grant.mode()) || !"source".equals(grant.role()) || !accounts.mayServe()) {
      return false;
    }
    boolean scoped = ShareAssignments.payload(share.offerJws()).has("hostAuthority");
    if (!logs.sharingAllowed(share, grant.external())
        || !scoped && !hosts.adminHere(grant.orgId())) {
      // Only an admin gives a copy: one who no longer is one leases none, and the copy stops with its last lease.
      log.info("No lease of grant {}: this account isn't an admin of its organization by the history held here",
          grant.id());
      return false;
    }
    issuing.lock();
    try {
      TeamGrantEntity g = store.grant(grant.id()).filter(store::usable).orElse(null);
      int days = g == null ? 0 : days(g);
      if (g == null || days < 1) {
        return false;
      }
      if (ShareAssignments.grant(g) != null) {
        var packager = packages.getObject();
        if (share.catalogHash() == null || !share.catalogHash().equals(packager.contentHash(share))) return false;
        if (g.leaseSeq() != null) {
          var offer = ShareAssignments.payload(share.offerJws());
          var donor = offer.path("hostAuthority").path("donorGrant").asString(null);
          long current = donor == null ? packager.ownerVersion(share)
              : copies.copy(donor).filter(c -> !c.suspended() && java.util.Objects.equals(c.appliedVersion(), c.shareVersion()))
                  .map(c -> c.shareVersion()).orElse(0L);
          if (current < 1 || g.deliveredVersion() == null || g.deliveredVersion() < current) return false;
        }
      }
      long seq = g.leaseSeq() == null ? 1 : g.leaseSeq() + 1;
      for (int attempt = 0; attempt < 2; attempt++) {
        Instant now = clock.instant().truncatedTo(ChronoUnit.SECONDS);
        Duration agreed = term(g);
        Duration allowed = Duration.ofDays(days(share));
        Instant until = now.plus(agreed.compareTo(allowed) <= 0 ? agreed : allowed);
        if (scoped) {
          var source = authorities.sending(share, g);
          if (source.isEmpty()) return false;
          if (until.isAfter(source.get().expiresAt())) until = source.get().expiresAt();
        }
        if (until.isAfter(g.expiresAt())) {
          until = g.expiresAt();
        }
        if (!until.isAfter(now)) {
          return false;
        }
        Statements.Statement lease = Statements.sign(accounts.key(), Statements.Type.LEASE, g.orgId(),
            share.teamId(), TeamsJson.object().put("grant", g.id()).put("seq", seq)
                .put("until", until.getEpochSecond()), now, random);
        try {
          accounts.call("POST", "/v1/grants/" + g.id() + "/leases", TeamsJson.object().put("lease", lease.jws()));
          g.lease(until, seq, now);
          store.save(g);
          return true;
        } catch (TeamServiceClient.Failure f) {
          if (!"stale-sequence".equals(f.code()) || attempt > 0) {
            log.info("A lease of grant {} wasn't taken by the Team Service: {}", g.id(), f.getMessage());
            return false;
          }
          // The service holds a later lease than this row says (one posted before a write here failed): go on
          // from the latest one this device signed.
          seq = Math.max(seq, latestSequence(g)) + 1;
        }
      }
      return false;
    } catch (RuntimeException e) {
      log.info("A lease of grant {} wasn't issued: {}", grant.id(), e.toString());
      return false;
    } finally {
      issuing.unlock();
    }
  }

  /** The sequence of the latest lease of {@code g} the Team Service holds, as this device signed it; 0 otherwise. */
  private long latestSequence(TeamGrantEntity g) {
    JsonNode answer = accounts.call("GET", "/v1/grants/" + g.id() + "/lease", null);
    String jws = answer == null ? "" : answer.path("lease").asString("");
    if (jws.isEmpty()) {
      return 0;
    }
    ECPublicKey own = accounts.key().publicKey();
    String id = accounts.key().id();
    Statements.Statement lease = Statements.verify(jws, Statements.Type.LEASE, d -> d.equals(id) ? own : null);
    return g.id().equals(lease.payload().path("grant").asString("")) ? lease.payload().path("seq").asLong(0) : 0;
  }

  /** The copy grants this home serves whose lease has less than half of its length left, renewed. */
  void renewDue() {
    if (!accounts.active()) {
      return;
    }
    Instant now = clock.instant();
    for (TeamGrantEntity g : store.grants("source")) {
      if (!"copy".equals(g.mode()) || !store.usable(g)) {
        continue;
      }
      int days = days(g);
      if (days < 1) {
        continue;
      }
      Duration half = term(g).dividedBy(2);
      if (g.leaseUntil() == null || Duration.between(now, g.leaseUntil()).compareTo(half) < 0) {
        // A recipient who hasn't confirmed who they are in a while gets no new lease until they do (§4), and one who
        // no longer hosts the share's team gets none at all (§6): the copy stops when its last lease runs out.
        if (!reconfirmations.current(g, true) || hosts.ofGrant(g, true) != Hosts.Verdict.HOST) {
          continue;
        }
        // The last lease runs to the grant's end: nothing longer can be issued.
        if (g.leaseUntil() != null && !g.leaseUntil().isBefore(g.expiresAt())) {
          continue;
        }
        store.share(g.shareId()).ifPresent(s -> issue(s, g));
      }
    }
  }

  // ── The recipient ──────────────────────────────────────────────────────────────────────────────────────────

  /**
   * Takes lease {@code jws} for {@code grant}, a copy grant this home received, when the source's pinned device
   * signed it for this grant with a higher sequence, and it lasts no longer than the approval's terms allow.
   *
   * @return whether it was taken (an older or the same lease is no error, and isn't taken)
   * @throws ProtocolException when it doesn't verify
   */
  public boolean accept(TeamGrantEntity grant, String jws) {
    TeamGrantEntity g = store.grant(grant.id()).filter(x -> "recipient".equals(x.role()) && "copy".equals(x.mode()))
        .orElseThrow(() -> new ProtocolException("wrong-context", "No copy of this grant is held here"));
    ECPublicKey host = pins.key(g.counterpartDevice()).orElseThrow(() -> new ProtocolException("unknown-device",
        "The device that shared is no longer trusted here"));
    // Checked against the reference no signed time has moved: a source can't push the time forward lease by lease.
    Statements.Statement lease = Statements.verify(jws, Statements.Type.LEASE,
        d -> d.equals(g.counterpartDevice()) ? host : null, LEASE_MEMBERS, time.reference());
    ObjectNode p = lease.payload();
    if (!g.id().equals(p.path("grant").asString("")) || !g.orgId().equals(lease.org())
        || !java.util.Objects.equals(lease.team(), team(g))) {
      throw new ProtocolException("wrong-context", "The lease is for another grant");
    }
    boolean scoped = ShareAssignments.payload(g.approvalJws()).path("terms").has("hostAuthority");
    if (scoped ? authorities.receiving(g).isEmpty() : !hosts.admin(g.orgId(), g.counterpartAccount())) {
      // A lease from somebody who isn't an admin by this home's history renews nothing: only an admin gives a copy.
      return false;
    }
    long seq = TeamsJson.integer(p, "seq", "The lease");
    Instant until = Instant.ofEpochSecond(TeamsJson.integer(p, "until", "The lease"));
    int days = days(g);
    if (seq < 1 || days < 1 || until.isAfter(g.expiresAt())
        || until.isAfter(lease.issuedAt().plus(Duration.ofDays(days)).plus(Statements.CLOCK_SKEW))) {
      throw new ProtocolException("malformed", "The lease lasts longer than the share allows");
    }
    if (g.leaseSeq() != null && seq <= g.leaseSeq()
        || g.leaseIat() != null && lease.issuedAt().isBefore(g.leaseIat())) {
      return false;
    }
    g.lease(until, seq, lease.issuedAt());
    TeamGrantEntity saved = store.save(g);
    time.observe(lease.issuedAt());
    onLease.forEach(l -> l.accept(saved));
    return true;
  }

  /** Asks the Team Service for the latest lease of {@code grant}, a copy grant this home received, and takes it. */
  public void fetch(TeamGrantEntity grant) {
    if (!accounts.active()) {
      return;
    }
    try {
      JsonNode answer = accounts.call("GET", "/v1/grants/" + grant.id() + "/lease", null);
      String jws = answer == null ? "" : answer.path("lease").asString("");
      if (!jws.isEmpty()) {
        accept(grant, jws);
      }
    } catch (ProtocolException e) {
      log.warn("A lease of grant {} doesn't verify: {}", grant.id(), e.getMessage());
    } catch (RuntimeException e) {
      log.debug("The lease of grant {} wasn't read: {}", grant.id(), e.toString());
    }
  }

  @Override
  public boolean usable(String grantId) {
    return usable(grantId, true);
  }

  @Override
  public boolean usable(String grantId, boolean sourcePolicyRecorded) {
    if (grantId == null) return false;
    Instant now = now();
    return store.grant(grantId).filter(g -> "recipient".equals(g.role()) && "copy".equals(g.mode())
        && "live".equals(g.state()) && now.isBefore(g.expiresAt())
        && g.leaseUntil() != null && now.isBefore(g.leaseUntil())).filter(g -> {
          var copy = copies.copy(g.id()).orElse(null);
          if (ShareAssignments.grant(g) != null && (!sourcePolicyRecorded || copy == null || !archives.current(g, copy))) return false;
          String team = team(g);
          var state = logs.trusted(g.orgId()).orElse(null);
          if (state == null || state.removed(g.counterpartDevice())
              || !OrgPolicies.permits(logs.policy(g), "copy", g.env(), g.external())) return false;
          if (ShareAssignments.payload(g.approvalJws()).path("terms").has("hostAuthority")) return authorities.receiving(g).isPresent();
          if (!state.admin(g.counterpartAccount())) return false;
          String device;
          try {
            device = accounts.key().id();
          } catch (IllegalStateException unavailable) {
            return false;
          }
          var distribution = ShareAssignments.grant(g);
          if (distribution != null) {
            var me = accounts.current().orElse(null);
            var member = me == null ? null : state.members().get(me.accountKey());
            var recipient = ShareAssignments.payload(g.approvalJws()).path("recipient");
            return member != null && state.attested(device, now).filter(a -> me.accountKey().equals(a.account())).isPresent()
                && device.equals(recipient.path("device").asString(""))
                && me.accountKey().equals(recipient.path("account").asString(""))
                && distribution.assigned(member.address(), "host") && AssignedAuthorities.hostAddress(state, distribution, member.address())
                && distribution.roster(state, g.counterpartEmail(), now).containsKey(member.address());
          }
          return state.heldBy(device, now)
              .filter(role -> role.serves(now) && (role.team() == null || role.team().equals(team))).isPresent();
        }).isPresent();
  }

  /** Whether {@code grant}'s lease holds now, by trusted time. */
  public boolean holds(TeamGrantEntity grant) {
    return grant.leaseUntil() != null && now().isBefore(grant.leaseUntil());
  }

  /** Now, as a lease is measured. */
  public Instant now() {
    try {
      floor();
    } catch (RuntimeException e) {
      // The master key isn't there yet: the system clock and the count since start hold meanwhile.
    }
    return time.now();
  }

  private void round() {
    try {
      floor();
      renewDue();
      if (accounts.active() && clock.instant().isAfter(fetchedAt.plus(FETCH_EVERY))) {
        fetchedAt = clock.instant();
        store.grants("recipient").stream().filter(g -> "copy".equals(g.mode()) && "live".equals(g.state()))
            .forEach(this::fetch);
      }
    } catch (RuntimeException e) {
      log.debug("Leases weren't looked after: {}", e.toString());
    }
  }

  /** A sign-in: leases are renewed and fetched now, not at the next round. */
  @org.springframework.context.event.EventListener
  public void onTeamSessionChanged(TeamSessionChanged e) {
    if (e.kind() == TeamSessionChanged.Kind.SIGNED_IN) {
      soon();
    }
  }

  /** Looks after leases soon: a sign-in, or a master key that came back after a locked start. */
  public void soon() {
    fetchedAt = Instant.EPOCH;
    timer.schedule(this::round, 2, TimeUnit.SECONDS);
  }

  @Override
  public void destroy() {
    timer.shutdownNow();
  }
}
