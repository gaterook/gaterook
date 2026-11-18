package com.gaterook.core.teams.internal;

import com.gaterook.teams.protocol.Cic;
import com.gaterook.teams.protocol.DeviceCertificates;
import com.gaterook.teams.protocol.Jws;
import com.gaterook.teams.protocol.ProtocolException;
import com.gaterook.teams.protocol.Statements;
import com.gaterook.teams.protocol.TeamsJson;
import java.security.interfaces.ECPublicKey;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Component;
import tools.jackson.databind.JsonNode;

/**
 * Who hosts for a team or an organization (docs/teams.md §6): a member whose computer accepted an admin's designation
 * with the {@code serve} role. A copy is sealed, delivered and leased only for a device that hosts the share's scope,
 * as this home verifies it from the designation's signed bytes: the admin's device certificate against its identity
 * provider and the designation against that device, then the acceptance against the very device the copy is for.
 * That the signer is an admin is the Team Service's word; who was designated, for what and until when, and which
 * computer accepted, are not.
 */
@Component
public class Hosts {

  private static final Logger log = LoggerFactory.getLogger(Hosts.class);
  /** How old an admin's device certificate may be for a designation it signed, as on the member's side. */
  private static final Duration ADMIN_CERTIFICATE_AGE = Duration.ofDays(365);
  /** How long a verdict that someone hosts holds before the Team Service's list is read again. */
  private static final Duration VERDICT = Duration.ofMinutes(10);
  /** How long one that they don't holds: a member who accepts the role a moment later is a host soon after. */
  private static final Duration NOT_YET = Duration.ofSeconds(30);
  private static final Set<String> DESIGNATION_MEMBERS = Set.of("account", "roles", "until", "device");
  private static final Set<String> ACCEPTANCE_MEMBERS = Set.of("account", "designation", "device");

  /** Whether a device hosts a scope; {@code UNKNOWN} while the Team Service can't be read. */
  public enum Verdict { HOST, NOT_HOST, UNKNOWN }

  private record Known(Verdict verdict, Instant until) {}

  /** The Team Service's list of an organization's proxies, as read at {@code at}. */
  private record Listed(JsonNode list, Instant until) {}

  /** How long one read of an organization's proxies answers for all its requesters. */
  private static final Duration LIST = Duration.ofSeconds(10);

  private final TeamAccounts accounts;
  private final TeamPins pins;
  private final Clock clock;
  private final Map<String, Known> known = new ConcurrentHashMap<>();
  private final Map<String, Listed> lists = new ConcurrentHashMap<>();
  /** Rises when what was said is forgotten: a read that began before isn't kept. */
  private final java.util.concurrent.atomic.AtomicLong generation = new java.util.concurrent.atomic.AtomicLong();

  public Hosts(TeamAccounts accounts, TeamPins pins, TeamEvents events, Clock clock) {
    this.accounts = accounts;
    this.pins = pins;
    this.clock = clock;
    // A designation was made, accepted, withdrawn or replaced, or a member left: what was said is read again.
    for (String type : java.util.List.of("proxy.designated", "proxy.changed", "member.changed")) {
      events.on(type, data -> forget());
    }
  }

  /**
   * Whether the person of {@code accountKey} (the identity provider's key) hosts {@code team} of {@code org} (the
   * whole organization when {@code team} is {@code null}) from device {@code device}, whose key is {@code deviceKey}.
   * A designation for the whole organization covers each of its teams; one for a team covers that team only. With
   * {@code fresh} the Team Service is read now; otherwise a verdict of the last ten minutes stands.
   */
  public Verdict verdict(String org, String team, String accountKey, String device, ECPublicKey deviceKey,
      boolean fresh) {
    if (org == null || accountKey == null || device == null || deviceKey == null) {
      return Verdict.NOT_HOST;
    }
    String key = org + "/" + (team == null ? "" : team) + "/" + accountKey + "/" + device;
    Instant now = clock.instant();
    Known k = known.get(key);
    if (!fresh && k != null && now.isBefore(k.until())) {
      return k.verdict();
    }
    long began = generation.get();
    Verdict v = read(org, team, accountKey, device, deviceKey, now, fresh);
    if (generation.get() != began) {
      return v;
    }
    if (v != Verdict.UNKNOWN) {
      known.put(key, new Known(v, now.plus(v == Verdict.HOST ? VERDICT : NOT_YET)));
    } else if (k != null && now.isBefore(k.until())) {
      // The service can't be read right now: what it said a moment ago stands until it is due again.
      return k.verdict();
    }
    return v;
  }

  /** {@link #verdict} for the recipient of a copy grant this home is the source of, from its pin. */
  public Verdict ofGrant(com.gaterook.core.teams.internal.persistence.TeamGrantEntity grant, boolean fresh) {
    return pins.key(grant.counterpartDevice()).map(k -> verdict(grant.orgId(), CopyLeases.team(grant),
        grant.counterpartAccount(), grant.counterpartDevice(), k, fresh)).orElse(Verdict.NOT_HOST);
  }

  private Verdict read(String org, String team, String accountKey, String device, ECPublicKey deviceKey,
      Instant now, boolean fresh) {
    if (!accounts.active() || !TeamsJson.isId(org)) {
      return Verdict.UNKNOWN;
    }
    JsonNode list;
    Listed listed = lists.get(org);
    if (!fresh && listed != null && now.isBefore(listed.until())) {
      list = listed.list();
    } else {
      try {
        list = accounts.call("GET", "/v1/orgs/" + org + "/proxies", null);
      } catch (RuntimeException e) {
        log.debug("The hosts of {} weren't read: {}", org, e.toString());
        return Verdict.UNKNOWN;
      }
      lists.put(org, new Listed(list, now.plus(LIST)));
    }
    if (list == null || !list.isArray()) {
      return Verdict.UNKNOWN;
    }
    for (JsonNode p : list) {
      if (!"active".equals(p.path("state").asString("")) || !p.path("designation").isString()
          || !p.path("acceptance").isString()) {
        continue;
      }
      try {
        if (hosts(p.get("designation").asString(), p.get("acceptance").asString(), org, team, accountKey, device,
            deviceKey, now)) {
          return Verdict.HOST;
        }
      } catch (ProtocolException e) {
        log.info("A host designation in {} doesn't verify: {}", org, e.getMessage());
      } catch (RuntimeException e) {
        log.debug("A host designation in {} wasn't read: {}", org, e.toString());
      }
    }
    return Verdict.NOT_HOST;
  }

  private boolean hosts(String designationJws, String acceptanceJws, String org, String team, String accountKey,
      String device, ECPublicKey deviceKey, Instant now) {
    // Read without trust first, so that only the designation of this person costs a certificate to verify.
    JsonNode claimed = TeamsJson.parseObject(Jws.parse(designationJws, Statements.MAX_CHARS).payload(),
        Statements.MAX_CHARS, "The designation");
    if (!accountKey.equals(claimed.path("account").asString(""))) {
      return false;
    }
    String signer = Jws.parse(designationJws, Statements.MAX_CHARS).kid();
    if (!TeamsJson.isId(signer)) {
      throw new ProtocolException("malformed", "The designation names no device");
    }
    JsonNode certificates = accounts.call("GET", "/v1/devices/" + signer + "/certificates", null);
    if (certificates == null || !certificates.path("enroll").isObject()) {
      throw new ProtocolException("malformed", "The admin's device has no certificate");
    }
    TeamPins.Pinned admin = pins.check(DeviceCertificates.Certificate.fromJson(certificates.get("enroll")),
        new DeviceCertificates.Expectation(Cic.Purpose.ENROLL, null, ADMIN_CERTIFICATE_AGE));
    if (!admin.deviceId().equals(signer)) {
      throw new ProtocolException("wrong-signer", "The certificate is another device's");
    }
    // Someone else designates a host: a designation its own person signed makes nobody a host here.
    if (accountKey.equals(admin.identity().accountKey())) {
      return false;
    }
    Statements.Statement d = Statements.verify(designationJws, Statements.Type.PROXY_DESIGNATION,
        k -> k.equals(admin.deviceId()) ? admin.key() : null, DESIGNATION_MEMBERS, now);
    if (!org.equals(d.org()) || !accountKey.equals(d.payload().path("account").asString(""))) {
      return false;
    }
    boolean serves = false;
    for (JsonNode r : d.payload().path("roles")) {
      serves |= "serve".equals(r.asString(""));
    }
    long until = d.payload().path("until").asLong(0);
    JsonNode named = d.payload().get("device");
    if (!serves || !now.isBefore(Instant.ofEpochSecond(until))
        || named != null && !(named.isString() && named.stringValue().equals(device))) {
      return false;
    }
    // A designation for the whole organization covers its teams; one for a team, that team only.
    if (d.team() != null && !d.team().equals(team)) {
      return false;
    }
    Statements.Statement a = Statements.verify(acceptanceJws, Statements.Type.PROXY_ACCEPTANCE,
        k -> k.equals(device) ? deviceKey : null, ACCEPTANCE_MEMBERS, now);
    return org.equals(a.org()) && accountKey.equals(a.payload().path("account").asString(""))
        && d.id().equals(a.payload().path("designation").asString(""))
        && device.equals(a.payload().path("device").asString(""));
  }

  /** What was said about a device is read again next time: its role changed, or a grant of it ended. */
  public void forget() {
    generation.incrementAndGet();
    known.clear();
    lists.clear();
  }
}
