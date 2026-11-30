package com.gaterook.core.teams.internal;

import com.gaterook.core.platform.RowMac;
import com.gaterook.core.teams.internal.persistence.TeamPinEntity;
import com.gaterook.core.teams.internal.persistence.TeamPinRepository;
import com.gaterook.teams.protocol.DeviceCertificates;
import com.gaterook.teams.protocol.EcKeys;
import com.gaterook.teams.protocol.ProtocolException;
import com.gaterook.teams.protocol.TeamsJson;
import com.gaterook.teams.protocol.VerifiedIdentity;
import java.security.interfaces.ECPublicKey;
import java.time.Clock;
import java.time.Instant;
import java.time.temporal.ChronoUnit;
import java.util.Optional;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Component;
import tools.jackson.databind.node.ObjectNode;

/**
 * The devices of other people this home verified itself (docs/teams.md §4). A
 * device certificate is checked against the identity providers' own keys, never the Team Service's word, and its key
 * is pinned with the account it serves. Later statements of that device verify against the pin alone. A device id
 * that shows up with another account is refused; a revoked device stays a tombstone and is never pinned again.
 */
@Component
@org.springframework.context.annotation.DependsOn("emailKeyPins")
public class TeamPins {

  private static final Logger log = LoggerFactory.getLogger(TeamPins.class);
  static final String TABLE = "team_pin";

  /**
   * A verified device.
   *
   * @param newDevice       this home has no pin of it yet: the UI marks a first grant to it <b>New device</b>
   * @param certificateHash the SHA-256 of the certificate that was verified
   */
  public record Pinned(String deviceId, ECPublicKey key, VerifiedIdentity identity, boolean newDevice,
      String certificateHash) {}

  private final TeamPinRepository repository;
  private final RowMac rowMac;
  private final TeamsConfig config;
  private final KeySets keySets;
  private final TeamWrites writes;
  private final Clock clock;

  public TeamPins(TeamPinRepository repository, RowMac rowMac, TeamsConfig config, KeySets keySets,
      TeamWrites writes, Clock clock) {
    this.writes = writes;
    this.repository = repository;
    this.rowMac = rowMac;
    this.config = config;
    this.keySets = keySets;
    this.clock = clock;
  }

  /**
   * Verifies {@code certificate} as {@code expected} requires and pins its device.
   *
   * @throws ProtocolException when the certificate doesn't verify, names a revoked device, or a device pinned for
   *                           another account
   */
  public Pinned verify(DeviceCertificates.Certificate certificate, DeviceCertificates.Expectation expected) {
    return verify(certificate, expected, true);
  }

  /**
   * {@link #verify} without pinning: for showing a request before the person decides. Nothing is stored for a
   * device nobody approved, so a list of requests can't fill this home's table.
   */
  public Pinned check(DeviceCertificates.Certificate certificate, DeviceCertificates.Expectation expected) {
    return verify(certificate, expected, false);
  }

  /**
   * Whether the enrollment certificate binds this exact signed root entry to the provider's account: its device,
   * certificate, account, address and Workspace domain or Entra tenant.
   */
  public boolean vouchesForRoot(tools.jackson.databind.JsonNode certificate, com.gaterook.teams.protocol.OrgState.Signer root) {
    if (certificate == null) return false;
    try {
      Pinned p = check(DeviceCertificates.Certificate.fromJson(certificate),
          DeviceCertificates.Expectation.of(com.gaterook.teams.protocol.Cic.Purpose.ENROLL));
      return p.deviceId().equals(root.id()) && p.certificateHash().equals(root.certificate())
          && p.identity().accountKey().equals(root.account().key()) && p.identity().vouchesFor(root.address())
          && java.util.Objects.equals(root.organization(), p.identity().ownOrganization());
    } catch (RuntimeException e) {
      return false;
    }
  }

  private Pinned verify(DeviceCertificates.Certificate certificate, DeviceCertificates.Expectation expected,
      boolean store) {
    // The identity provider's keys may have to be fetched: that happens before the monitor, so a provider that
    // answers slowly holds up this certificate only.
    DeviceCertificates.Verified v = DeviceCertificates.verify(certificate, config.providers(), keySets, expected,
        clock);
    synchronized (this) {
      return pin(v, store);
    }
  }

  private Pinned pin(DeviceCertificates.Verified v, boolean store) {
    Instant now = clock.instant().truncatedTo(ChronoUnit.SECONDS);
    Instant iat = v.identity().issuedAt().truncatedTo(ChronoUnit.SECONDS);
    Optional<TeamPinEntity> existing = repository.findById(v.deviceId());
    if (existing.isPresent()) {
      TeamPinEntity pin = existing.get();
      if (!verified(pin)) {
        throw new ProtocolException("changed", "The pin of this device was changed outside GateRook");
      }
      if (TeamPinEntity.REVOKED.equals(pin.state())) {
        throw new ProtocolException("revoked", "This device was removed and can't be trusted again");
      }
      if (!pin.accountKey().equals(v.identity().accountKey())) {
        throw new ProtocolException("wrong-account", "This device belongs to another account");
      }
      if (store) updateEvidence(pin, v);
      return new Pinned(v.deviceId(), v.deviceKey(), v.identity(), false, v.hash());
    }
    if (store) {
      TeamPinEntity pin = new TeamPinEntity(v.deviceId(), v.identity().accountKey(),
          TeamsJson.MAPPER.writeValueAsString(EcKeys.jwk(v.deviceKey())), v.hash(), iat, now);
      recordAddresses(pin, v.identity());
      save(pin);
    }
    return new Pinned(v.deviceId(), v.deviceKey(), v.identity(), true, v.hash());
  }

  /**
   * A later confirmation of device {@code device}, which this home pinned already: when {@code certificate} verifies
   * as {@code expected}, is that device's, names the account the pin was made for and {@code acceptable} takes its
   * identity, the pin's time moves on to its token's. Nothing is pinned here, and no time goes back.
   *
   * @return whether the pin moved
   * @throws ProtocolException when the certificate doesn't verify or isn't that device's
   */
  public boolean moveOn(DeviceCertificates.Certificate certificate, DeviceCertificates.Expectation expected,
      String device, java.util.function.Predicate<VerifiedIdentity> acceptable) {
    DeviceCertificates.Verified v = DeviceCertificates.verify(certificate, config.providers(), keySets, expected,
        clock);
    if (!v.deviceId().equals(device)) {
      throw new ProtocolException("wrong-device", "The confirmation is another device's");
    }
    synchronized (this) {
      Optional<TeamPinEntity> existing = repository.findById(device).filter(x -> TeamPinEntity.PINNED.equals(
          x.state())).filter(this::verified);
      if (existing.isEmpty() || !existing.get().accountKey().equals(v.identity().accountKey())
          || !acceptable.test(v.identity())) {
        return false;
      }
      return updateEvidence(existing.get(), v);
    }
  }

  private boolean updateEvidence(TeamPinEntity pin, DeviceCertificates.Verified v) {
    boolean newer = v.identity().issuedAt().isAfter(pin.tokenIat());
    boolean changed = recordAddresses(pin, v.identity());
    if (newer) pin.reconfirmed(v.hash(), v.identity().issuedAt().truncatedTo(ChronoUnit.SECONDS));
    if (newer || changed) save(pin);
    return newer || changed;
  }

  private boolean recordAddresses(TeamPinEntity pin, VerifiedIdentity identity) {
    ObjectNode evidence = pin.addressEvidence() == null ? TeamsJson.object()
        : (ObjectNode) TeamsJson.MAPPER.readTree(pin.addressEvidence());
    long oldest = clock.instant().minus(30, ChronoUnit.DAYS).getEpochSecond();
    evidence.removeIf(value -> value.asLong() < oldest);
    for (String address : new String[] {identity.email(), identity.username()}) {
      if (address == null || !identity.vouchesFor(address)) continue;
      String key = com.gaterook.teams.protocol.Addresses.normalize(address);
      long issued = identity.issuedAt().getEpochSecond();
      if (issued >= oldest && issued > evidence.path(key).asLong(0)) evidence.put(key, issued);
    }
    String json = TeamsJson.MAPPER.writeValueAsString(evidence);
    if (json.equals(pin.addressEvidence())) return false;
    pin.addressEvidence(json);
    return true;
  }

  public Optional<Instant> confirmedAt(String device, String account, String address) {
    if (address == null) return Optional.empty();
    String normalized = com.gaterook.teams.protocol.Addresses.normalize(address);
    return repository.findById(device).filter(p -> TeamPinEntity.PINNED.equals(p.state())
        && account.equals(p.accountKey())).filter(this::verified).map(TeamPinEntity::addressEvidence)
        .map(TeamsJson.MAPPER::readTree).map(e -> e.get(normalized)).map(e -> Instant.ofEpochSecond(e.asLong()));
  }

  /** A recorded pin must pass its own checks. Only unknown devices can use an organization attestation. */
  public boolean recorded(String deviceId) {
    return repository.existsById(deviceId);
  }

  /** The pinned key of {@code deviceId}, when it is pinned, not revoked and its row verifies. */
  public Optional<ECPublicKey> key(String deviceId) {
    if (deviceId == null || !TeamsJson.isId(deviceId)) {
      return Optional.empty();
    }
    return repository.findById(deviceId).filter(p -> TeamPinEntity.PINNED.equals(p.state())).filter(this::verified)
        .map(p -> EcKeys.fromJwk(TeamsJson.MAPPER.readTree(p.publicJwk())));
  }

  /**
   * When the person of pinned device {@code deviceId} last confirmed who they are, as this home verified it: the
   * latest certificate of the device that verified against the identity provider's keys.
   */
  public Optional<Instant> confirmedAt(String deviceId) {
    if (deviceId == null || !TeamsJson.isId(deviceId)) {
      return Optional.empty();
    }
    return repository.findById(deviceId).filter(p -> TeamPinEntity.PINNED.equals(p.state())).filter(this::verified)
        .map(p -> p.reconfirmedAt() != null && p.reconfirmedAt().isAfter(p.tokenIat()) ? p.reconfirmedAt()
            : p.tokenIat());
  }

  /** The account a pinned device serves. */
  public Optional<String> account(String deviceId) {
    return repository.findById(deviceId).filter(this::verified).map(TeamPinEntity::accountKey);
  }

  /** Turns {@code deviceId} into a tombstone: nothing it signs is trusted again. */
  public synchronized void revoke(String deviceId, String accountKey, String publicJwk) {
    TeamPinEntity pin = repository.findById(deviceId).orElse(null);
    if (pin == null) {
      Instant now = clock.instant().truncatedTo(ChronoUnit.SECONDS);
      pin = new TeamPinEntity(deviceId, accountKey, publicJwk, "-", now, now);
    }
    pin.revoke();
    save(pin);
    log.info("Team device {} is revoked on this home", deviceId);
  }

  /**
   * Turns a device this home pinned into a tombstone; a device it never pinned needs none, since nothing here trusts
   * it. Returns whether there was a pin.
   */
  public synchronized boolean revokePinned(String deviceId) {
    Optional<TeamPinEntity> pin = repository.findById(deviceId).filter(this::verified);
    if (pin.isEmpty() || TeamPinEntity.REVOKED.equals(pin.get().state())) {
      return false;
    }
    pin.get().revoke();
    save(pin.get());
    log.info("Team device {} is revoked on this home", deviceId);
    return true;
  }

  private boolean verified(TeamPinEntity p) {
    boolean ok = rowMac.verify(TABLE, p.deviceId(), p.version(), fields(p), p.mac());
    if (!ok) {
      log.warn("The pin of team device {} was changed outside GateRook; it is not used", p.deviceId());
    }
    return ok;
  }

  private void save(TeamPinEntity pin) {
    writes.run(() -> {
      TeamPinEntity saved = repository.saveAndFlush(pin);
      saved.mac(rowMac.sign(TABLE, saved.deviceId(), saved.version(), fields(saved)));
      repository.saveAndFlush(saved);
    });
  }

  private ObjectNode fields(TeamPinEntity p) {
    ObjectNode f = rowMac.fields();
    f.put("accountKey", p.accountKey());
    f.put("publicJwk", p.publicJwk());
    f.put("state", p.state());
    f.put("certificateHash", p.certificateHash());
    if (p.addressEvidence() != null) f.put("addressEvidence", p.addressEvidence());
    f.put("tokenIat", p.tokenIat().getEpochSecond());
    f.put("firstVerifiedAt", p.firstVerifiedAt().getEpochSecond());
    f.put("reconfirmedAt", p.reconfirmedAt() == null ? null : p.reconfirmedAt().getEpochSecond());
    return f;
  }
}
