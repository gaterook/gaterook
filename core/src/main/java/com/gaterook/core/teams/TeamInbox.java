package com.gaterook.core.teams;

import com.gaterook.core.platform.ProblemException;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Service;

/**
 * What waits for the signed-in person's decision (docs/teams.md §6): teammates asking for a share, teammates asking
 * to use an "ask me each time" share now, invitations to organizations, people asking to join an organization the
 * person administers, and admins asking this computer to be a proxy. One answer for the Teams page and for the
 * sidebar's counter, kept for a few seconds so that a page and a counter asking together read the Team Service once.
 */
@Service
public class TeamInbox {

  /** Someone asking to join an organization the person administers. */
  public record Join(String id, String org, String orgName, String name, String email, Instant at) {}

  /** An admin asking this computer to be a proxy of an organization. */
  public record ProxyAsk(String org, String orgName, List<String> roles, String admin, Instant until) {}

  /**
   * Everything that waits.
   *
   * @param requests requests to shares; one with a {@code problem} can only be declined
   * @param count    how many of them the person can decide on
   * @param complete {@code false} when a part couldn't be read (the Team Service didn't answer): more may wait
   */
  public record Inbox(List<Shares.Request> requests, List<Shares.WindowRequest> windows,
      List<Organizations.Invitation> invitations, List<Join> joins, List<ProxyAsk> proxies, int count,
      boolean complete) {}

  private static final Logger log = LoggerFactory.getLogger(TeamInbox.class);
  private static final Duration KEPT = Duration.ofSeconds(15);
  private static final Inbox EMPTY = new Inbox(List.of(), List.of(), List.of(), List.of(), List.of(), 0, true);

  private record Kept(String device, Instant at, Inbox inbox) {}

  private final Teams teams;
  private final Shares shares;
  private final Organizations orgs;
  private final Proxies proxies;
  private final Clock clock;
  private volatile Kept kept;

  public TeamInbox(Teams teams, Shares shares, Organizations orgs, Proxies proxies, Clock clock) {
    this.teams = teams;
    this.shares = shares;
    this.orgs = orgs;
    this.proxies = proxies;
    this.clock = clock;
  }

  /** What waits now; {@code fresh} reads the Team Service again whatever was kept. */
  public Inbox inbox(boolean fresh) {
    Teams.Status status = teams.status();
    if (status.account() == null || !"signed-in".equals(status.account().state()) || status.device() == null) {
      kept = null;
      return EMPTY;
    }
    String device = status.device().id();
    Kept k = kept;
    Instant now = clock.instant();
    if (!fresh && k != null && k.device().equals(device) && now.isBefore(k.at().plus(KEPT))) {
      return k.inbox();
    }
    Inbox inbox = read();
    kept = new Kept(device, now, inbox);
    return inbox;
  }

  private Inbox read() {
    boolean complete = true;
    List<Shares.Request> requests = new ArrayList<>();
    List<Shares.WindowRequest> windows = List.of();
    List<Organizations.Invitation> invitations = List.of();
    List<Join> joins = new ArrayList<>();
    List<ProxyAsk> asks = new ArrayList<>();
    Instant now = clock.instant();
    try {
      windows = shares.windowRequests();
      for (Shares.Share s : shares.list()) {
        if (!"active".equals(s.state()) || !now.isBefore(s.expiresAt())) {
          continue;
        }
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
      invitations = orgs.invitations();
    } catch (RuntimeException e) {
      complete = false;
    }
    try {
      for (Organizations.Org o : orgs.list()) {
        if (o.role() == null) {
          continue;
        }
        if (o.role().equals("owner") || o.role().equals("admin")) {
          try {
            orgs.joinRequests(o.id()).forEach(j -> joins.add(new Join(j.id(), o.id(), o.name(), j.person().name(),
                j.person().email(), j.createdAt())));
          } catch (ProblemException e) {
            complete = false;
          }
        }
        try {
          Proxies.Designation d = proxies.designation(o.id());
          asks.add(new ProxyAsk(o.id(), o.name(), d.roles(), d.admin(), d.until()));
        } catch (ProblemException e) {
          // Nobody asked this computer to be a proxy there, or the request doesn't verify: nothing to decide.
        }
      }
    } catch (RuntimeException e) {
      complete = false;
    }
    int count = (int) requests.stream().filter(r -> r.problem() == null).count() + windows.size()
        + invitations.size() + joins.size() + asks.size();
    return new Inbox(List.copyOf(requests), List.copyOf(windows), List.copyOf(invitations), List.copyOf(joins),
        List.copyOf(asks), count, complete);
  }
}
