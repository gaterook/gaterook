package com.gaterook.core.teams.internal;

import com.gaterook.core.platform.RowMac;
import com.gaterook.core.teams.internal.persistence.TeamDeviceEntity;
import com.gaterook.core.teams.internal.persistence.TeamDeviceRepository;
import com.gaterook.teams.protocol.DeviceKey;
import java.security.SecureRandom;
import java.time.Clock;
import java.time.Instant;
import java.util.Base64;
import java.util.Optional;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Component;
import tools.jackson.databind.node.ObjectNode;

/**
 * The device key of this home (docs/teams.md §4): one P-256 key, made on first use, its private half sealed by
 * {@link TeamSeal} and its row under a row MAC. It serves one account: when another account signs in, the sign-in
 * uses a new key and the old one is dropped once that sign-in succeeds. A row that doesn't verify, or a key that no
 * longer opens (another master key), counts as no key: the home becomes a new device.
 */
@Component
public class TeamDevices {

  private static final Logger log = LoggerFactory.getLogger(TeamDevices.class);
  static final String TABLE = "team_device";

  /** The stored key and the account it serves, if any. */
  public record Stored(DeviceKey key, String accountKey, String accountLabel) {}

  private final TeamDeviceRepository repository;
  private final TeamSeal seal;
  private final RowMac rowMac;
  private final Clock clock;
  private final SecureRandom random = new SecureRandom();
  private Stored cached;

  private final TeamWrites writes;

  public TeamDevices(TeamDeviceRepository repository, TeamSeal seal, RowMac rowMac, TeamWrites writes,
      Clock clock) {
    this.writes = writes;
    this.repository = repository;
    this.seal = seal;
    this.rowMac = rowMac;
    this.clock = clock;
  }

  /** The stored key, if there is a usable one. */
  public synchronized Optional<Stored> stored() {
    if (cached != null) {
      return Optional.of(cached);
    }
    Optional<TeamDeviceEntity> row = repository.findById(TeamDeviceEntity.ID);
    if (row.isEmpty()) {
      return Optional.empty();
    }
    TeamDeviceEntity r = row.get();
    if (!rowMac.verify(TABLE, String.valueOf(r.id()), r.version(), fields(r), r.mac())) {
      log.warn("The team device key of this home was changed outside GateRook; it is not used");
      return Optional.empty();
    }
    try {
      DeviceKey key = DeviceKey.restore(seal.open(place(r.deviceId()), r.privateKey()), r.publicKey());
      if (!key.id().equals(r.deviceId())) {
        log.warn("The team device key of this home doesn't match its id; it is not used");
        return Optional.empty();
      }
      cached = new Stored(key, r.accountKey(), r.accountLabel());
      return Optional.of(cached);
    } catch (TeamSeal.Unreadable | IllegalArgumentException e) {
      log.warn("The team device key of this home can't be opened ({}); it is not used", e.getMessage());
      return Optional.empty();
    }
  }

  /**
   * The key a sign-in binds: the stored one when it serves no account yet or serves {@code accountKey} (the person
   * signs in again as the same account), otherwise a new one, stored only by {@link #bind}.
   */
  public synchronized DeviceKey forSignIn(boolean sameAccount) {
    Optional<Stored> s = stored();
    if (s.isPresent() && (s.get().accountKey() == null || sameAccount)) {
      return s.get().key();
    }
    return DeviceKey.generate(random);
  }

  /** Stores {@code key} as this home's key, serving {@code accountKey}; a different stored key is replaced. */
  public synchronized void bind(DeviceKey key, String accountKey, String accountLabel) {
    Instant now = clock.instant().truncatedTo(java.time.temporal.ChronoUnit.SECONDS);
    byte[] sealed = seal.seal(place(key.id()), key.privateEncoded());
    writes.run(() -> {
      TeamDeviceEntity row = repository.findById(TeamDeviceEntity.ID).orElse(null);
      // A row changed outside GateRook is never signed again as it is: the key and the account replace it whole.
      if (row == null) {
        row = new TeamDeviceEntity(key.id(), key.publicEncoded(), sealed, now);
      } else if (!row.deviceId().equals(key.id()) || !rowMac.verify(TABLE, String.valueOf(row.id()), row.version(),
          fields(row), row.mac())) {
        row.replace(key.id(), key.publicEncoded(), sealed, now);
      }
      row.account(accountKey, accountLabel);
      row = repository.saveAndFlush(row);
      row.mac(rowMac.sign(TABLE, String.valueOf(row.id()), row.version(), fields(row)));
      repository.saveAndFlush(row);
    });
    cached = new Stored(key, accountKey, accountLabel);
  }

  /** Remove this device: the key is deleted, a later sign-in makes a new one. */
  public synchronized void forget() {
    repository.deleteById(TeamDeviceEntity.ID);
    repository.flush();
    cached = null;
  }

  /** Forgets the cached key, after a change of the master key. */
  public synchronized void reset() {
    cached = null;
  }

  private ObjectNode fields(TeamDeviceEntity r) {
    Base64.Encoder b64 = Base64.getUrlEncoder().withoutPadding();
    ObjectNode f = rowMac.fields();
    f.put("deviceId", r.deviceId());
    f.put("publicKey", b64.encodeToString(r.publicKey()));
    f.put("privateKey", b64.encodeToString(r.privateKey()));
    f.put("accountKey", r.accountKey());
    f.put("accountLabel", r.accountLabel());
    f.put("createdAt", r.createdAt().getEpochSecond());
    return f;
  }

  static String place(String deviceId) {
    return TABLE + "/" + TeamDeviceEntity.ID + "/private_key/" + deviceId;
  }
}
