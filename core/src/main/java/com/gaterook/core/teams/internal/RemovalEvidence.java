package com.gaterook.core.teams.internal;

import com.gaterook.teams.protocol.Cic;
import com.gaterook.teams.protocol.DeviceCertificates;
import com.gaterook.teams.protocol.Jws;
import com.gaterook.teams.protocol.ProtocolException;
import com.gaterook.teams.protocol.Statements;
import java.security.interfaces.ECPublicKey;
import java.time.Clock;
import java.time.Duration;
import java.util.Optional;
import java.util.Set;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Component;
import tools.jackson.databind.JsonNode;

/**
 * Whether a device-revocation statement shows that a computer was removed from its person's account (docs/teams.md
 * §3, §11). It does when the computer signed it itself, with the key this home holds for it, or when another computer
 * of the same account signed it: one this home pinned for that account, or one whose certificate, which came with the
 * statement, verifies with the identity provider's own keys and names that account. The Team Service's word that a
 * computer was removed is never enough: a host ends grants, and an admin's computer signs {@code device.remove}, only
 * on a statement that passes here.
 */
@Component
public class RemovalEvidence {

  private static final Logger log = LoggerFactory.getLogger(RemovalEvidence.class);

  /** The members a device revocation carries besides the common ones. */
  public static final Set<String> MEMBERS = Set.of("device", "reason");

  /**
   * How old a reconfirmation may be and still show whose computer signed: what counts is the binding of the key to
   * the account, which an old certificate proves as well as a new one while the provider's keys verify it.
   */
  private static final Duration BINDING = Duration.ofDays(400);

  private final TeamPins pins;
  private final TeamAccounts accounts;
  private final Clock clock;

  public RemovalEvidence(TeamPins pins, TeamAccounts accounts, Clock clock) {
    this.pins = pins;
    this.accounts = accounts;
    this.clock = clock;
  }

  /**
   * The verified revocation of {@code device}, a computer of the account {@code accountKey} whose key is
   * {@code deviceKey}, or empty when {@code jws} doesn't show that.
   *
   * @param certificates the signer's {@code {"enroll", "reconfirm"}} when the signer isn't the device itself, as the
   *                     Team Service passes them on; may be missing or null
   */
  public Optional<Statements.Statement> removal(String jws, String device, String accountKey, ECPublicKey deviceKey,
      JsonNode certificates) {
    if (jws == null || jws.isEmpty() || device == null || accountKey == null) {
      return Optional.empty();
    }
    try {
      String signer = Jws.parse(jws, Statements.MAX_CHARS).kid();
      ECPublicKey key = signer.equals(device) ? deviceKey : signerKey(signer, accountKey, certificates);
      if (key == null) {
        return Optional.empty();
      }
      Statements.Statement s = Statements.verify(jws, Statements.Type.DEVICE_REVOCATION,
          d -> d.equals(signer) ? key : null, MEMBERS, clock.instant());
      return device.equals(s.payload().path("device").asString("")) ? Optional.of(s) : Optional.empty();
    } catch (ProtocolException | IllegalArgumentException e) {
      log.info("A removal of computer {} doesn't verify: {}", device, e.getMessage());
      return Optional.empty();
    }
  }

  /** The key of another computer of the account: this home's own, a pinned one of that account, or a verified one. */
  private ECPublicKey signerKey(String signer, String accountKey, JsonNode certificates) {
    try {
      if (signer.equals(accounts.key().id()) && accounts.current().map(TeamAccounts.Account::accountKey)
          .filter(accountKey::equals).isPresent()) {
        return accounts.key().publicKey();
      }
    } catch (RuntimeException e) {
      // No device key here: only the others count.
    }
    Optional<ECPublicKey> pinned = pins.key(signer).filter(k -> pins.account(signer).filter(accountKey::equals)
        .isPresent());
    if (pinned.isPresent()) {
      return pinned.get();
    }
    if (certificates == null || !certificates.isObject()) {
      return null;
    }
    ECPublicKey verified = verified(certificates.get("enroll"), DeviceCertificates.Expectation.of(Cic.Purpose.ENROLL),
        signer, accountKey);
    return verified != null ? verified : verified(certificates.get("reconfirm"),
        DeviceCertificates.Expectation.reconfirmed(BINDING), signer, accountKey);
  }

  private ECPublicKey verified(JsonNode certificate, DeviceCertificates.Expectation expected, String signer,
      String accountKey) {
    if (certificate == null || !certificate.isObject()) {
      return null;
    }
    try {
      // Checked, not pinned: nothing is stored for a computer this home only heard of.
      TeamPins.Pinned p = pins.check(DeviceCertificates.Certificate.fromJson(certificate), expected);
      return p.deviceId().equals(signer) && p.identity().accountKey().equals(accountKey) ? p.key() : null;
    } catch (RuntimeException e) {
      log.debug("A certificate of computer {} doesn't verify: {}", signer, e.getMessage());
      return null;
    }
  }
}
