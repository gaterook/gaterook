package com.gaterook.core.teams.internal;

import com.gaterook.core.platform.IntegrityAlerts;
import com.gaterook.core.platform.MasterKeyLock;
import com.gaterook.core.platform.SettingStore;
import com.gaterook.teams.protocol.TeamsJson;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.Optional;
import java.util.Set;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Component;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ArrayNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * The roles admins gave invitations from this computer (docs/teams.md §6): a host role, or the admin role, that this
 * computer signs once the invited person joins, as the invitation's confirmed prompt said. A role isn't part of the
 * signed invitation, so this computer alone gives it, from its own record. The record is the setting
 * {@value #KEY}, whose row carries a MAC: a row changed outside GateRook gives nobody anything, raises the integrity
 * alert, and is replaced at the next invitation that names a role.
 */
@Component
public class InviteRoleStore {

  /** The setting that keeps the roles. */
  public static final String KEY = "teams.invite-roles";

  /** The roles an invitation may name; without one, the person joins as a client. */
  public static final Set<String> ROLES = Set.of("host", "admin");

  private static final Logger log = LoggerFactory.getLogger(InviteRoleStore.class);

  /**
   * One role: the organization, the invitation (its operation id), the invited address, {@code host} or
   * {@code admin}, the team a host role is for ({@code null}: the whole organization), until when the invitation
   * holds, and how often giving the role failed.
   */
  public record Pending(String org, String invite, String address, String role, String team, Instant until,
      int attempts) {}

  private final SettingStore settings;
  private final IntegrityAlerts alerts;
  private final MasterKeyLock lock;

  public InviteRoleStore(SettingStore settings, IntegrityAlerts alerts, MasterKeyLock lock) {
    this.settings = settings;
    this.alerts = alerts;
    this.lock = lock;
  }

  /**
   * The roles that wait for their people. None when the row doesn't verify: then nothing is given from it, and the
   * integrity alert says so unless the core is locked, when nothing can be checked.
   */
  public synchronized List<Pending> all() {
    Optional<SettingStore.Setting> stored = settings.find(KEY);
    if (stored.isEmpty()) {
      return List.of();
    }
    if (!stored.get().verified()) {
      if (!lock.locked()) {
        alerts.report(SettingStore.ALERT_KIND, KEY, "The roles of invitations", "nobody invited from this computer "
            + "is made a host or an admin by it; make them one under Members once they joined");
      }
      return List.of();
    }
    List<Pending> out = new ArrayList<>();
    for (JsonNode p : stored.get().value().path("pending")) {
      try {
        out.add(new Pending(p.path("org").asString(""), p.path("invite").asString(""), p.path("address").asString(""),
            p.path("role").asString(""), p.path("team").isString() ? p.path("team").asString() : null,
            Instant.parse(p.path("until").asString()), p.path("attempts").asInt(0)));
      } catch (RuntimeException e) {
        log.debug("A role of an invitation that isn't readable was left out: {}", e.toString());
      }
    }
    return out.stream().filter(p -> !p.org().isEmpty() && !p.invite().isEmpty() && ROLES.contains(p.role())).toList();
  }

  /** The roles waiting in one organization. */
  public List<Pending> of(String org) {
    return all().stream().filter(p -> p.org().equals(org)).toList();
  }

  /** Adds roles, each replacing one of the same invitation; what was stored and doesn't verify is dropped. */
  public synchronized void add(List<Pending> added) {
    if (added.isEmpty()) {
      return;
    }
    List<Pending> next = new ArrayList<>(all());
    next.removeIf(p -> added.stream().anyMatch(a -> a.org().equals(p.org()) && a.invite().equals(p.invite())));
    next.addAll(added);
    write(next);
  }

  /**
   * Settles what one look at an organization found: the roles of {@code done} (given, or that can no longer be
   * given) go, those of {@code failed} wait with one more attempt, or go once they failed {@code tries} times.
   * Roles added meanwhile stay.
   */
  public synchronized void settle(String org, Set<String> done, Set<String> failed, int tries) {
    if (done.isEmpty() && failed.isEmpty()) {
      return;
    }
    List<Pending> next = new ArrayList<>();
    for (Pending p : all()) {
      boolean here = p.org().equals(org);
      if (here && done.contains(p.invite())) {
        continue;
      }
      if (here && failed.contains(p.invite())) {
        if (p.attempts() + 1 >= tries) {
          log.info("The {} role of an invitation to {} is given up after {} tries", p.role(), org, tries);
          continue;
        }
        next.add(new Pending(p.org(), p.invite(), p.address(), p.role(), p.team(), p.until(), p.attempts() + 1));
        continue;
      }
      next.add(p);
    }
    write(next);
  }

  private void write(List<Pending> pending) {
    ObjectNode value = TeamsJson.object();
    ArrayNode list = value.putArray("pending");
    for (Pending p : pending) {
      ObjectNode o = list.addObject().put("org", p.org()).put("invite", p.invite()).put("address", p.address())
          .put("role", p.role()).put("until", p.until().toString()).put("attempts", p.attempts());
      if (p.team() != null) {
        o.put("team", p.team());
      }
    }
    settings.put(KEY, value, null);
    alerts.resolve(SettingStore.ALERT_KIND, KEY);
  }
}
