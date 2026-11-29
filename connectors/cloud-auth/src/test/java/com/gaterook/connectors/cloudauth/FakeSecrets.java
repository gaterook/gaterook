package com.gaterook.connectors.cloudauth;

import com.gaterook.connector.api.SecretResolver;
import com.gaterook.connector.api.SecretUnavailableException;
import java.math.BigInteger;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.KeyFactory;
import java.security.KeyPair;
import java.security.PublicKey;
import java.security.spec.RSAPrivateCrtKeySpec;
import java.security.spec.RSAPublicKeySpec;
import java.time.Instant;
import java.util.HashMap;
import java.util.Map;
import java.util.Optional;

/** A resolver over a map of field → value, version "1". */
final class FakeSecrets implements SecretResolver {

  private final Map<String, String> values = new HashMap<>();

  /** A parseable RSA fixture under 2048 bits. Its inconsistent CRT parameters cannot produce a valid signature. */
  static KeyPair undersizedRsaKey() throws GeneralSecurityException {
    BigInteger p = BigInteger.ONE.shiftLeft(511).add(BigInteger.ONE);
    BigInteger q = BigInteger.ONE.shiftLeft(512).add(BigInteger.ONE);
    BigInteger n = p.multiply(q);
    BigInteger e = BigInteger.valueOf(65537);
    var factory = KeyFactory.getInstance("RSA");
    return new KeyPair(factory.generatePublic(new RSAPublicKeySpec(n, e)), factory.generatePrivate(
        new RSAPrivateCrtKeySpec(n, e, BigInteger.ONE, p, q, BigInteger.ONE, BigInteger.ONE, BigInteger.ONE)));
  }

  FakeSecrets with(String field, String value) {
    values.put(field, value);
    return this;
  }

  @Override
  public Secret secret(String field) throws SecretUnavailableException {
    String value = values.get(field);
    if (value == null) {
      throw new SecretUnavailableException(field + " is not set", null);
    }
    return new Secret() {
      private final byte[] bytes = value.getBytes(StandardCharsets.UTF_8);

      @Override
      public char[] chars() {
        return value.toCharArray();
      }

      @Override
      public byte[] bytes() {
        return bytes;
      }

      @Override
      public String unsafeString() {
        return value;
      }

      @Override
      public String version() {
        return "1";
      }

      @Override
      public Optional<Instant> notAfter() {
        return Optional.empty();
      }

      @Override
      public void close() {
        java.util.Arrays.fill(bytes, (byte) 0);
      }
    };
  }

  @Override
  public Login login(String field) throws SecretUnavailableException {
    throw new SecretUnavailableException("no logins here", null);
  }

  @Override
  public boolean isSet(String field) {
    return values.containsKey(field);
  }

  @Override
  public Meta meta(String field) {
    return new Meta("local", "1", null);
  }

  @Override
  public SshCertificate sshCertificate(String field, PublicKey key, SshCertRequest request)
      throws SecretUnavailableException {
    throw new SecretUnavailableException("no ssh CA", null);
  }
}
