package com.gaterook.core.teams.internal;

import com.gaterook.core.platform.ProblemException;
import com.gaterook.core.teams.internal.persistence.TeamShareEntity;
import com.gaterook.teams.protocol.OrgOperation;
import com.gaterook.teams.protocol.OrgState;
import com.gaterook.teams.protocol.Statements;
import com.gaterook.teams.protocol.TeamsJson;
import java.security.SecureRandom;
import java.security.interfaces.ECPublicKey;
import java.time.Clock;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Component;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * Removing a computer from the person's GateRook Teams account (docs/teams.md §3, §9, §11): this one, with "Sign out
 * and remove this computer" ({@link #beforeTheKeyGoes}), or another one of theirs from here ({@link #removeOther}).
 *
 * <p>This computer, while it still has its device key: every share offered from here ends, with a signed revocation
 * for the Team Service, and the service is told that this computer is no device of the account any more. Once the key
 * is deleted nothing here can sign either, and a share left behind would keep inviting people nobody can approve.
 * Each step may fail without stopping the removal: the key goes in any case, and with it every share and grant of
 * this home stops working.
 *
 * <p>Another computer: this one signs the revocation, and the service ends that computer's sessions, its shares and
 * what it received, and tells its counterparts and the admins of the organizations whose history attests it. A
 * computer that signs as an admin of an organization is never removed from here: the history would keep it as an
 * admin's until a {@code root.change} takes it out, so that change comes first ({@link #adminOf}). Where the history
 * attests the removed computer for this person and also attests this one, this computer takes it out of the history
 * itself ({@code device.remove}); elsewhere an admin's computer does.
 */
@Component
public class DeviceRemoval {

  private static final Logger log = LoggerFactory.getLogger(DeviceRemoval.class);

  /** What a device revocation names as its organization when the account is a member of none. */
  static final String NO_ORGANIZATION = "no-organization";

  /**
   * An organization whose verified history keeps a computer of the person's as an admin computer: in GateRook's
   * words, what to do before that computer can be removed.
   *
   * @param fromHere whether this computer can sign the change that takes it out of the admins
   * @param need     how many admins' signatures that change takes, in words, when {@code fromHere}; else
   *                 {@code null}
   */
  public record AdminOf(String org, String name, String words, boolean fromHere, String need) {}

  /** What removing another computer did. */
  public record Removed(String device, String name, List<String> takenOut, List<String> waiting) {}

  private final ShareStore store;
  private final GrantEnds ends;
  private final Revocations revocations;
  private final TeamAccounts accounts;
  private final ReceivedGrants received;
  private final OrgLogs logs;
  private final Clock clock;
  private final SecureRandom random = new SecureRandom();

  public DeviceRemoval(ShareStore store, GrantEnds ends, Revocations revocations, TeamAccounts accounts,
      ReceivedGrants received, OrgLogs logs, Clock clock) {
    this.store = store;
    this.ends = ends;
    this.revocations = revocations;
    this.accounts = accounts;
    this.received = received;
    this.logs = logs;
    this.clock = clock;
  }

  public void beforeTheKeyGoes() {
    boolean signedIn = accounts.active();
    // What this computer received was for the device that goes: a copy is wiped with its credentials (the source's
    // device hears of it by a receipt), a teammate's share leaves the endpoints.
    try {
      for (var g : store.grants("recipient")) {
        if ("live".equals(g.state())) {
          received.end(g, "this-device-removed");
        }
      }
    } catch (RuntimeException e) {
      log.warn("What this computer received wasn't ended before it was removed: {}", e.toString());
    }
    try {
      for (TeamShareEntity share : store.shares()) {
        if ("revoked".equals(share.state())) {
          continue;
        }
        try {
          ends.end(share, "The computer that shared this was removed from GateRook Teams");
          if (signedIn) {
            revocations.tell(share, null, "device-removed");
          }
        } catch (RuntimeException e) {
          log.warn("Share {} wasn't ended before this computer was removed: {}", share.id(), e.toString());
        }
      }
    } catch (RuntimeException e) {
      log.warn("Shares weren't ended before this computer was removed: {}", e.toString());
    }
    if (!signedIn) {
      return;
    }
    try {
      String device = accounts.key().id();
      // The admins' computers take it out of the histories that name it, on this very statement.
      revoke(device, statementOrg(accounts.call("GET", "/v1/me", null)));
    } catch (RuntimeException e) {
      log.info("The Team Service wasn't told that this computer was removed: {}", e.getMessage());
    }
  }

  /**
   * Removes {@code device}, another computer of the signed-in account.
   *
   * @throws ProblemException          409 for this computer, a computer removed already, or one that signs as an admin
   *                                   ({@link #adminOf}); 404 for no computer of the account
   * @throws TeamServiceClient.Failure when the Team Service refuses
   */
  public Removed removeOther(String device) {
    TeamAccounts.Account me = accounts.current().filter(a -> "signed-in".equals(a.state())).orElseThrow(() ->
        ProblemException.conflict("Signed out", "Sign in to team features first."));
    String here = accounts.key().id();
    if (device.equals(here)) {
      throw ProblemException.conflict("This computer", "Remove this computer with Sign out and remove this computer, "
          + "in the account's menu.");
    }
    JsonNode answer = accounts.call("GET", "/v1/me", null);
    JsonNode listed = null;
    for (JsonNode d : answer == null ? TeamsJson.MAPPER.createArrayNode() : answer.path("devices")) {
      if (device.equals(d.path("id").asString(""))) {
        listed = d;
      }
    }
    if (listed == null) {
      throw ProblemException.notFound("No such computer", "That computer isn't signed in to your account.");
    }
    String name = name(listed);
    if (!"active".equals(listed.path("state").asString(""))) {
      throw ProblemException.conflict("Removed already", name + " was removed already.");
    }
    List<AdminOf> admin = adminOf(device, name);
    if (!admin.isEmpty()) {
      throw ProblemException.conflict(name + " signs as an admin", String.join(" ",
          admin.stream().map(AdminOf::words).toList()));
    }
    revoke(device, statementOrg(answer));
    log.info("Computer {} was removed from this account", device);
    // Where the history attests it for this person and attests this computer too, this computer takes it out now.
    List<String> takenOut = new ArrayList<>();
    List<String> waiting = new ArrayList<>();
    for (OrgLogs.Followed f : logs.followed()) {
      if (!f.trusted()) {
        continue;
      }
      OrgState s = f.state();
      Map<String, ECPublicKey> mine = s.devices(me.accountKey(), clock.instant());
      if (!mine.containsKey(device) || s.roots().containsKey(device)) {
        continue;
      }
      OrgState.Member member = s.members().get(me.accountKey());
      if (!mine.containsKey(here) || member == null) {
        waiting.add(s.name());
        continue;
      }
      ObjectNode fields = TeamsJson.object().put("device", device);
      fields.set("account", member.account().toJson());
      try {
        logs.append(f.org(), OrgOperation.Op.DEVICE_REMOVE, fields);
        takenOut.add(s.name());
      } catch (RuntimeException e) {
        // An admin's computer may have taken it out a moment ago, on the same revocation.
        boolean gone = false;
        try {
          gone = logs.sync(f.org()).state().removed(device);
        } catch (RuntimeException again) {
          log.debug("The history of {} wasn't read again: {}", f.org(), again.toString());
        }
        if (gone) {
          takenOut.add(s.name());
        } else {
          log.info("Computer {} wasn't taken out of {} from here: {}", device, f.org(), e.getMessage());
          waiting.add(s.name());
        }
      }
    }
    return new Removed(device, name, takenOut, waiting);
  }

  /**
   * The organizations whose verified history keeps {@code device} as an admin computer of the signed-in person, each
   * with what to do before it can be removed: that comes first, from this computer when it signs as an admin there
   * too.
   */
  public List<AdminOf> adminOf(String device, String name) {
    return adminOf(device, name, logs.followed());
  }

  /** As {@link #adminOf(String, String)}, from organizations read once for several computers. */
  public List<AdminOf> adminOf(String device, String name, List<OrgLogs.Followed> followed) {
    String here = hereOrNull();
    List<AdminOf> out = new ArrayList<>();
    for (OrgLogs.Followed f : followed) {
      if (f.trusted() && !f.state().deleted() && f.state().roots().containsKey(device)) {
        out.add(adminOf(f.org(), f.state(), device, name, here));
      }
    }
    return out;
  }

  /** The names of the organizations whose verified history attests {@code device} for this person, not as an admin's. */
  public List<String> signsIn(String device, List<OrgLogs.Followed> followed) {
    String me = accounts.current().map(TeamAccounts.Account::accountKey).orElse(null);
    List<String> out = new ArrayList<>();
    if (me == null) {
      return out;
    }
    for (OrgLogs.Followed f : followed) {
      OrgState s = f.state();
      if (f.trusted() && !s.roots().containsKey(device) && s.devices(me, clock.instant()).containsKey(device)) {
        out.add(s.name());
      }
    }
    return out;
  }

  static AdminOf adminOf(String org, OrgState s, String device, String name, String here) {
    String o = s.name();
    String it = name;
    boolean fromHere = here != null && s.roots().containsKey(here);
    String owner = s.roots().get(device).account().key();
    long others = s.roots().values().stream().filter(r -> !r.recovery() && !r.id().equals(device)).count();
    long theirs = s.roots().values().stream().filter(r -> !r.recovery() && !r.id().equals(device)
        && !r.id().equals(here) && r.account().key().equals(owner)).count();
    long otherAdmins = s.roots().values().stream().filter(r -> !r.recovery() && !r.account().key().equals(owner))
        .count();
    String lead = it + " is one of the computers that sign for you as an admin of " + o + ". GateRook doesn't remove "
        + "an admin computer: " + o + " would still let it sign.";
    String words;
    if (fromHere) {
      words = lead + " Take it out of " + o + "'s admins, then remove it here.";
    } else if (others > 0 && theirs > 0) {
      words = lead + " Take it out of " + o + "'s admins on another of your admin computers"
          + (otherAdmins > 0 ? ", or ask another admin of " + o + " to," : ",")
          + " under People › Company key, then remove it here.";
    } else if (others > 0) {
      words = lead + " Ask another admin of " + o + " to take it out of the admins under People › Company key, "
          + "then remove it here.";
    } else if (s.recovery().isPresent()) {
      words = it + " is the only computer that signs as an admin of " + o + ". Recover admin access on this "
          + "computer with " + o + "'s recovery code (People › Recover admin access), take " + it + " out of "
          + o + "'s admins, then remove it here.";
    } else {
      words = it + " is the only computer that signs as an admin of " + o + ", and " + o + " has no recovery code: "
          + "nothing could change " + o + "'s admins without it. Keep it, or delete " + o + " on it first.";
    }
    int k = Math.max(1, Math.min(s.k(), s.roots().size() - 1));
    String need = !fromHere ? null : k == 1 ? o + " needs one admin's signature for that change: this computer's."
        : o + " needs " + k + " admins' signatures for that change: this computer's and " + (k - 1) + " more.";
    return new AdminOf(org, o, words, fromHere, need);
  }

  /** Signs and posts the revocation of {@code device} by this computer. */
  private void revoke(String device, String org) {
    ObjectNode body = TeamsJson.object().put("device", device).put("reason", "device-removed");
    Statements.Statement statement = Statements.sign(accounts.key(), Statements.Type.DEVICE_REVOCATION, org, null,
        body, clock.instant(), random);
    accounts.call("POST", "/v1/me/devices/" + device + "/revocation",
        TeamsJson.object().put("statement", statement.jws()));
  }

  /**
   * The organization a device revocation names: one the account is a member of, or {@link #NO_ORGANIZATION} for an
   * account in none, which has no counterpart in an organization that would have to hear of it.
   */
  static String statementOrg(JsonNode me) {
    for (JsonNode o : me == null ? TeamsJson.MAPPER.createArrayNode() : me.path("orgs")) {
      String id = o.path("id").asString("");
      if (TeamsJson.isId(id) && o.hasNonNull("role")) {
        return id;
      }
    }
    return NO_ORGANIZATION;
  }

  /** How a computer is named to the person: its name, or that it has none. */
  public static String name(JsonNode device) {
    String n = device.path("name").asString("").strip();
    return n.isEmpty() ? "The unnamed computer" : "“" + n + "”";
  }

  /** The organizations this home follows, read once for a list of computers. */
  public List<OrgLogs.Followed> followed() {
    return logs.followed();
  }

  private String hereOrNull() {
    try {
      return accounts.key().id();
    } catch (RuntimeException e) {
      return null;
    }
  }
}
