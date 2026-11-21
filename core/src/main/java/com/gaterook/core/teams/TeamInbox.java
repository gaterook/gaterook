package com.gaterook.core.teams;

import com.gaterook.core.platform.DesktopActionNotice;
import com.gaterook.core.platform.ProblemException;
import com.gaterook.core.teams.internal.TeamSessionChanged;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicReference;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.context.ApplicationEventPublisher;
import org.springframework.context.event.EventListener;
import org.springframework.stereotype.Service;

/**
 * What waits for the signed-in person's decision (docs/teams.md §6): teammates asking for a share, teammates asking
 * to use an "ask me each time" share now, shares offered to the person, invitations to organizations, people asking
 * to join an organization the person administers, admins asking this computer to be a host, and changes of an
 * organization's admins that another admin proposed and this computer can sign. One answer for the Teams page and
 * for the sidebar's counter, kept for a few seconds so that a page and a counter asking together read the Team
 * Service once.
 */
@Service
public class TeamInbox {

  /**
   * Someone waiting for an admin of an organization the person administers, as the certificate of the computer they
   * asked from says: a request to join ({@code via} {@code request}), or an invitation accepted by somebody whose
   * address only an emailed code vouches for ({@code via} {@code invitation}, {@code provider} {@code email}), whom an
   * admin admits by hand. {@code problem}: why they can't be admitted, which then can only be declined.
   */
  public record Join(String id, String org, String orgName, String name, String email, Instant at, String problem,
      String provider, String via) {}

  /** An admin's request that this computer host (or relay) for an organization or one of its teams. */
  public record ProxyAsk(String org, String orgName, List<String> roles, String admin, Instant until, String team,
      String teamName) {}

  /**
   * A change of an organization's admins that waits for this computer's signature (docs/teams.md §11): who proposed
   * it, by the address the organization's history holds for them, and what it does, in words made from the operation
   * its signatures carry, as the prompt that signs it says it.
   */
  public record Proposed(String id, String org, String orgName, String by, String words, Instant expiresAt, String op, Boolean creatorSigned) {}

  /**
   * Everything that waits.
   *
   * @param requests requests to shares; one with a {@code problem} can only be declined
   * @param offers   shares offered to the person that this computer hasn't asked for; one with a {@code problem}
   *                 can only be declined
   * @param count    how many of them the person can decide on
   * @param complete {@code false} when a part couldn't be read (the Team Service didn't answer): more may wait
   */
  public record Inbox(List<Shares.Request> requests, List<Shares.WindowRequest> windows,
      List<ReceivedShares.Offer> offers, List<Organizations.Invitation> invitations, List<Join> joins,
      List<ProxyAsk> proxies, List<Proposed> proposals, List<ShareRoleRequests.Request> roleRequests, int count, boolean complete) {}

  private static final Logger log = LoggerFactory.getLogger(TeamInbox.class);
  private static final Duration KEPT = Duration.ofSeconds(15);
  private static final Inbox EMPTY = new Inbox(List.of(), List.of(), List.of(), List.of(), List.of(), List.of(),
      List.of(), List.of(), 0, true);

  private record Kept(String device, Instant at, Inbox inbox) {}

  /** A reading under way: when it started, and its answer once it has one. */
  private record Reading(long generation, String device, Instant startedAt, CompletableFuture<Inbox> answer) {}

  /** How long a request waits for a reading another request started before it answers with what it has. */
  private static final Duration SHARED_WAIT = Duration.ofSeconds(20);

  private final Teams teams;
  private final Shares shares;
  private final Organizations orgs;
  private final Proxies proxies;
  private final ReceivedShares received;
  private final ShareRoleRequests roleRequests;
  private final Clock clock;
  private final ApplicationEventPublisher events;
  private final Set<String> announced = new HashSet<>();
  private volatile long sessionGeneration;
  private volatile Kept kept;
  private final AtomicReference<Reading> reading = new AtomicReference<>();

  public TeamInbox(Teams teams, Shares shares, Organizations orgs, Proxies proxies, ReceivedShares received, ShareRoleRequests roleRequests,
      Clock clock, ApplicationEventPublisher events) {
    this.events = events;
    this.teams = teams;
    this.shares = shares;
    this.orgs = orgs;
    this.proxies = proxies;
    this.received = received;
    this.roleRequests = roleRequests;
    this.clock = clock;
  }

  /** Something changed that the kept answer doesn't know of: the next reading asks the Team Service again. */
  public void invalidate() {
    kept = null;
  }

  /** Organizations whose join requests and designations one reading looks at: more than anyone administers. */
  private static final int MAX_ORGS = 20;

  /**
   * What waits now; {@code fresh} reads the Team Service again whatever was kept. One reading at a time, and no
   * lock is held while the Team Service is asked: a page and a counter that ask together share one reading, and a
   * request that wants a fresh answer takes one that started after it asked.
   */
  public Inbox inbox(boolean fresh) {
    long generation = sessionGeneration;
    Teams.Status status = teams.status();
    String state = status.account() == null ? "" : status.account().state();
    if ((!state.equals("signed-in") && !state.equals("revalidation-failed")) || status.device() == null) {
      kept = null;
      return EMPTY;
    }
    String device = status.device().id();
    Instant asked = clock.instant();
    for (int turn = 0; turn < 3; turn++) {
      Kept k = kept;
      if (k != null && k.device().equals(device) && (fresh ? !k.at().isBefore(asked)
          : clock.instant().isBefore(k.at().plus(KEPT)))) {
        return k.inbox();
      }
      Reading mine = new Reading(generation, device, clock.instant(), new CompletableFuture<>());
      Reading running = reading.compareAndExchange(null, mine);
      if (running == null) {
        try {
          Inbox inbox = read();
          synchronized (this) {
            if (sessionGeneration != generation) inbox = EMPTY;
            else {
              kept = new Kept(device, mine.startedAt(), inbox);
              announce(inbox);
            }
          }
          mine.answer().complete(inbox);
          return inbox;
        } catch (RuntimeException e) {
          mine.answer().completeExceptionally(e);
          throw e;
        } finally {
          reading.compareAndSet(mine, null);
        }
      }
      try {
        Inbox theirs = running.answer().get(SHARED_WAIT.toMillis(), TimeUnit.MILLISECONDS);
        if (running.generation() == generation && sessionGeneration == generation && device.equals(running.device())
            && (!fresh || !running.startedAt().isBefore(asked))) {
          return theirs;
        }
      } catch (InterruptedException e) {
        Thread.currentThread().interrupt();
        break;
      } catch (ExecutionException | TimeoutException e) {
        break;
      }
    }
    // The reading this request waited for took too long or failed: what was read last, marked as possibly incomplete.
    Kept k = kept;
    Inbox last = k != null && k.device().equals(device) ? k.inbox() : EMPTY;
    return new Inbox(last.requests(), last.windows(), last.offers(), last.invitations(), last.joins(),
        last.proxies(), last.proposals(), last.roleRequests(), last.count(), false);
  }

  @EventListener
  synchronized void sessionChanged(TeamSessionChanged change) {
    kept = null;
    if (!announced.isEmpty()) dismissNotice();
    announced.clear();
    sessionGeneration++;
  }

  private void announce(Inbox inbox) {
    Set<String> pending = new HashSet<>();
    inbox.requests().stream().filter(r -> r.problem() == null).forEach(r -> pending.add("request/" + r.id()));
    inbox.offers().stream().filter(o -> o.problem() == null).forEach(o -> pending.add("offer/" + o.invitation()));
    inbox.windows().forEach(w -> pending.add("window/" + w.grant() + "/" + w.at()));
    inbox.joins().stream().filter(j -> j.problem() == null).forEach(j -> pending.add("join/" + j.id()));
    inbox.invitations().forEach(i -> pending.add("invite/" + i.id()));
    inbox.proxies().forEach(p -> pending.add("proxy/" + p.org() + "/" + p.team() + "/" + p.until()));
    inbox.proposals().forEach(p -> pending.add("proposal/" + p.id()));
    inbox.roleRequests().forEach(r -> pending.add("share-role/" + r.id()));
    boolean newItems = !announced.containsAll(pending);
    if (pending.isEmpty() && inbox.complete() && !announced.isEmpty()) dismissNotice();
    if (inbox.complete()) announced.clear();
    announced.addAll(pending);
    if (newItems) {
      events.publishEvent(new DesktopActionNotice("teams-inbox", "Teams needs your review",
          "Open Waiting for you to review pending invitations and requests.", "/teams"));
    }
  }

  private void dismissNotice() {
    events.publishEvent(new DesktopActionNotice("teams-inbox", null, null, "/teams"));
  }

  private Inbox read() {
    boolean complete = true;
    List<Shares.Request> requests = new ArrayList<>();
    List<Shares.WindowRequest> windows = List.of();
    List<Organizations.Invitation> invitations = List.of();
    List<ReceivedShares.Offer> offers = List.of();
    List<Join> joins = new ArrayList<>();
    List<ProxyAsk> asks = new ArrayList<>();
    List<Proposed> proposed = new ArrayList<>();
    List<ShareRoleRequests.Request> promotions = new ArrayList<>();
    Set<String> managedHere = new HashSet<>();
    Instant now = clock.instant();
    try {
      windows = shares.windowRequests();
      for (Shares.Share s : shares.list()) {
        if (!"active".equals(s.state()) || !now.isBefore(s.expiresAt())) {
          continue;
        }
        if (s.id().equals(s.root()) && s.revision() > 0) managedHere.add(s.org());
        try {
          shares.requests(s.id()).stream().filter(r -> "pending".equals(r.state())).forEach(requests::add);
        } catch (ProblemException e) {
          complete = false;
        }
      }
    } catch (RuntimeException e) {
      complete = false;
      log.debug("Requests to shares couldn't be read: {}", e.toString());
    }
    try {
      offers = received.offers();
    } catch (RuntimeException e) {
      complete = false;
    }
    try {
      invitations = orgs.invitations();
    } catch (RuntimeException e) {
      complete = false;
    }
    try {
      int looked = 0;
      for (Organizations.Org o : orgs.list()) {
        if (o.role() == null) {
          continue;
        }
        if (++looked > MAX_ORGS) {
          complete = false;
          break;
        }
        if (managedHere.contains(o.id()) && "admin".equals(o.role()) && o.key() != null && o.key().problem() == null
            && (o.key().namedHere() || o.key().signsHere())) {
          try {
            promotions.addAll(roleRequests.forOwner(o.id()));
          } catch (RuntimeException e) {
            complete = false;
          }
        }
        if (o.role().equals("admin")) {
          try {
            orgs.joinRequests(o.id()).forEach(j -> joins.add(new Join(j.id(), o.id(), o.name(), j.person().name(),
                j.person().email(), j.createdAt(), j.problem(), j.person().provider(), j.via())));
          } catch (ProblemException e) {
            complete = false;
          }
        }
        // A company deletion can require the creator even when only one admin signature is normally needed.
        if (o.key() != null && o.key().problem() == null && o.key().signsHere() && (o.key().threshold() > 1 || o.key().creatorSignsHere())) {
          try {
            for (Organizations.Proposal p : orgs.proposals(o.id())) {
              if (p.actionable(o.key())) {
                proposed.add(new Proposed(p.id(), o.id(), o.name(), Organizations.proposer(o, p),
                    Organizations.words(o, p), p.expiresAt(), p.op(), p.creatorSigned()));
              }
            }
          } catch (ProblemException e) {
            complete = false;
          }
        }
        try {
          Proxies.Designation d = proxies.designation(o.id());
          // A request whose sender no identity provider vouches an address for can't be accepted: nothing to decide.
          if (d.admin() != null) {
            String teamName = d.team() == null ? null : o.teams().stream().filter(t -> d.team().equals(t.id()))
                .map(Organizations.Team::name).findFirst().orElse(null);
            asks.add(new ProxyAsk(o.id(), o.name(), d.roles(), d.admin(), d.until(), d.team(), teamName));
          }
        } catch (ProblemException e) {
          // Nobody asked this computer to be a proxy there, or the request doesn't verify: nothing to decide.
        }
      }
    } catch (RuntimeException e) {
      complete = false;
    }
    int count = (int) requests.stream().filter(r -> r.problem() == null).count() + windows.size()
        + (int) offers.stream().filter(o -> o.problem() == null).count() + invitations.size()
        + (int) joins.stream().filter(j -> j.problem() == null).count() + asks.size() + proposed.size() + promotions.size();
    return new Inbox(List.copyOf(requests), List.copyOf(windows), List.copyOf(offers), List.copyOf(invitations),
        List.copyOf(joins), List.copyOf(asks), List.copyOf(proposed), List.copyOf(promotions), count, complete);
  }
}
