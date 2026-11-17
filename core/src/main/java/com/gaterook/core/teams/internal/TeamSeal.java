package com.gaterook.core.teams.internal;

import com.gaterook.core.platform.HmacKeys;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.SecureRandom;
import java.util.Arrays;
import javax.crypto.AEADBadTagException;
import javax.crypto.Cipher;
import javax.crypto.spec.GCMParameterSpec;
import javax.crypto.spec.SecretKeySpec;
import org.springframework.stereotype.Component;

/**
 * Seals the team credentials of this home (the device key's private half, the identity provider's and the Team
 * Service's refresh tokens) with AES-256-GCM under the master key's {@code team-seal} key. Each value is bound to its
 * table, row and column, so a sealed value moved to another place doesn't open. A value that doesn't open was changed
 * outside GateRook, or sealed under another master key: callers treat it as absent and sign in again.
 */
@Component
public class TeamSeal {

  /** A sealed value couldn't be opened. */
  public static final class Unreadable extends RuntimeException {
    private static final long serialVersionUID = 1L;

    Unreadable(String message) {
      super(message);
    }
  }

  private static final byte VERSION = 1;
  private static final byte[] KEY_LABEL = "gaterook.team-seal.v1".getBytes(StandardCharsets.US_ASCII);
  private static final int NONCE_BYTES = 12;

  private final HmacKeys keys;
  private final SecureRandom random = new SecureRandom();

  public TeamSeal(HmacKeys keys) {
    this.keys = keys;
  }

  public byte[] seal(String place, byte[] plaintext) {
    byte[] key = keys.mac(HmacKeys.Purpose.TEAM_SEAL, KEY_LABEL);
    byte[] nonce = new byte[NONCE_BYTES];
    random.nextBytes(nonce);
    try {
      Cipher c = Cipher.getInstance("AES/GCM/NoPadding");
      c.init(Cipher.ENCRYPT_MODE, new SecretKeySpec(key, "AES"), new GCMParameterSpec(128, nonce));
      c.updateAAD(aad(place));
      byte[] ct = c.doFinal(plaintext);
      return ByteBuffer.allocate(1 + NONCE_BYTES + ct.length).put(VERSION).put(nonce).put(ct).array();
    } catch (GeneralSecurityException e) {
      throw new IllegalStateException("AES-GCM is missing", e);
    } finally {
      Arrays.fill(key, (byte) 0);
    }
  }

  public byte[] open(String place, byte[] sealed) {
    if (sealed == null || sealed.length < 1 + NONCE_BYTES + 16 || sealed[0] != VERSION) {
      throw new Unreadable("The sealed team credential has an unknown format");
    }
    byte[] key = keys.mac(HmacKeys.Purpose.TEAM_SEAL, KEY_LABEL);
    try {
      Cipher c = Cipher.getInstance("AES/GCM/NoPadding");
      c.init(Cipher.DECRYPT_MODE, new SecretKeySpec(key, "AES"),
          new GCMParameterSpec(128, sealed, 1, NONCE_BYTES));
      c.updateAAD(aad(place));
      return c.doFinal(sealed, 1 + NONCE_BYTES, sealed.length - 1 - NONCE_BYTES);
    } catch (AEADBadTagException e) {
      throw new Unreadable("A team credential was changed outside GateRook or sealed under another master key");
    } catch (GeneralSecurityException e) {
      throw new IllegalStateException("AES-GCM is missing", e);
    } finally {
      Arrays.fill(key, (byte) 0);
    }
  }

  private static byte[] aad(String place) {
    return ("team-seal/v1|" + place).getBytes(StandardCharsets.UTF_8);
  }
}
