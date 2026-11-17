package com.gaterook.teams.protocol;

import java.math.BigInteger;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.KeyPair;
import java.security.KeyPairGenerator;
import java.security.Signature;
import java.security.interfaces.RSAPublicKey;
import java.util.Map;
import tools.jackson.databind.node.ArrayNode;
import tools.jackson.databind.node.ObjectNode;

/** An identity provider for tests: an RSA key, its key set, and ID tokens signed with it. */
final class FakeIdp {

  final String kid;
  final URI keySetUri;
  private final KeyPair keys;

  FakeIdp(String kid, URI keySetUri) {
    this.kid = kid;
    this.keySetUri = keySetUri;
    try {
      KeyPairGenerator g = KeyPairGenerator.getInstance("RSA");
      g.initialize(2048);
      this.keys = g.generateKeyPair();
    } catch (GeneralSecurityException e) {
      throw new IllegalStateException(e);
    }
  }

  RSAPublicKey publicKey() {
    return (RSAPublicKey) keys.getPublic();
  }

  byte[] keySet() {
    ObjectNode doc = TeamsJson.object();
    ArrayNode list = doc.putArray("keys");
    ObjectNode k = list.addObject();
    k.put("kty", "RSA");
    k.put("use", "sig");
    k.put("kid", kid);
    k.put("n", B64.encode(unsigned(publicKey().getModulus())));
    k.put("e", B64.encode(unsigned(publicKey().getPublicExponent())));
    return Jcs.bytes(doc);
  }

  /** A source that knows this provider's key under its key set URI. */
  IdTokens.KeySource source() {
    Map<String, RSAPublicKey> parsed = IdTokens.parseKeySet(keySet());
    return (uri, id) -> uri.equals(keySetUri) ? parsed.get(id) : null;
  }

  String token(ObjectNode claims) {
    return token(claims, kid);
  }

  String token(ObjectNode claims, String headerKid) {
    ObjectNode header = TeamsJson.object();
    header.put("alg", "RS256");
    header.put("kid", headerKid);
    header.put("typ", "JWT");
    String input = B64.encode(Jcs.bytes(header)) + "." + B64.encode(Jcs.bytes(claims));
    try {
      Signature s = Signature.getInstance("SHA256withRSA");
      s.initSign(keys.getPrivate());
      s.update(input.getBytes(StandardCharsets.US_ASCII));
      return input + "." + B64.encode(s.sign());
    } catch (GeneralSecurityException e) {
      throw new IllegalStateException(e);
    }
  }

  private static byte[] unsigned(BigInteger v) {
    byte[] b = v.toByteArray();
    return b[0] == 0 ? java.util.Arrays.copyOfRange(b, 1, b.length) : b;
  }
}
