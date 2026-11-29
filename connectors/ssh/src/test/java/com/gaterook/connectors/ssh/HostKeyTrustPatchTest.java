package com.gaterook.connectors.ssh;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

import com.gaterook.connectors.support.PersonOnly;
import java.math.BigInteger;
import java.security.KeyFactory;
import java.security.KeyPair;
import java.security.PublicKey;
import java.security.spec.RSAPublicKeySpec;
import java.util.ArrayList;
import java.util.List;
import org.apache.sshd.client.session.ClientSession;
import org.apache.sshd.common.config.keys.KeyUtils;
import org.apache.sshd.common.config.keys.OpenSshCertificate;
import org.apache.sshd.common.keyprovider.KeyPairProvider;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.JsonNode;

/**
 * Trusting a host key is the person's decision: what the Trust patch writes into a connection is a setting only the
 * person makes ({@code x-person-only}), so an AI agent's import proposal cannot hold it.
 */
class HostKeyTrustPatchTest {

  private static final SshSettings.Target TARGET = new SshSettings.Target("host.example.test", 22, "reader");

  @Test
  void shortRsaHostKeysCannotBeTrustedOnFirstUseOrThroughSavedTrust() throws Exception {
    MinaSecurity.install();
    PublicKey shortKey = rsaPublic(2047);
    String shortLine = HostKeys.line(shortKey);
    PublicKey strongKey = rsaPublic(2048);
    var empty = new SshSettings.HostKeyConfig("/hostKeys", List.of(), "");
    var pin = new SshSettings.HostKeyConfig("/hostKeys", List.of(shortLine), "");
    var known = new SshSettings.HostKeyConfig("/hostKeys", List.of(), TARGET.host() + " " + shortLine);
    for (var config : List.of(empty, pin, known)) {
      assertThat(verdict(config, shortKey)).isEqualTo(HostKeys.Verdict.SHORT_RSA);
    }
    var certificate = mock(OpenSshCertificate.class);
    when(certificate.getCertPubKey()).thenReturn(strongKey);
    when(certificate.getCaPubKey()).thenReturn(shortKey);
    assertThat(verdict(empty, certificate)).isEqualTo(HostKeys.Verdict.SHORT_RSA);
    when(certificate.getCertPubKey()).thenReturn(shortKey);
    when(certificate.getCaPubKey()).thenReturn(strongKey);
    assertThat(verdict(empty, certificate)).isEqualTo(HostKeys.Verdict.SHORT_RSA);

    var strongPin = new SshSettings.HostKeyConfig("/hostKeys", List.of(HostKeys.line(strongKey)), "");
    assertThat(verdict(strongPin, strongKey)).isEqualTo(HostKeys.Verdict.PINNED);
    var revoked = new SshSettings.HostKeyConfig("/hostKeys", List.of(shortLine), "@revoked " + known.knownHosts());
    assertThat(verdict(revoked, shortKey)).isEqualTo(HostKeys.Verdict.REVOKED);
  }

  /** Only the public modulus is needed to check its size and match a pin. */
  private static PublicKey rsaPublic(int bits) throws Exception {
    BigInteger modulus = BigInteger.ONE.shiftLeft(bits - 1).add(BigInteger.ONE);
    return KeyFactory.getInstance("RSA").generatePublic(new RSAPublicKeySpec(modulus, BigInteger.valueOf(65537)));
  }

  private static HostKeys.Verdict verdict(SshSettings.HostKeyConfig config, PublicKey key) throws Exception {
    var check = HostKeys.check(TARGET, config);
    var session = mock(ClientSession.class);
    when(session.getConnectionContext()).thenReturn(HostKeys.context(check));
    boolean accepted = HostKeys.VERIFIER.verifyServerKey(session, null, key);
    assertThat(accepted).isEqualTo(check.verdict() == HostKeys.Verdict.PINNED);
    return check.verdict();
  }

  @Test
  void theTrustPatchWritesOnlySettingsOnlyThePersonMakes() throws Exception {
    // MINA must learn our security setup before anything else uses it, or the connectors of other tests would refuse.
    MinaSecurity.install();
    KeyPair pair = KeyUtils.generateKeyPair(KeyPairProvider.SSH_ED25519, 256);
    SshConnector ssh = new SshConnector();
    SshLogsConnector logs = new SshLogsConnector();
    try {
      // The host's key and the bastion's key (SSH only), with a key already trusted: the patch keeps it and adds one.
      assertWritesPersonOnly(ssh.manifest().configSchema(), "/hostKeys", pair);
      assertWritesPersonOnly(ssh.manifest().configSchema(), "/jump/hostKeys", pair);
      assertWritesPersonOnly(logs.manifest().configSchema(), "/hostKeys", pair);
    } finally {
      ssh.close();
      logs.close();
    }
  }

  private static void assertWritesPersonOnly(JsonNode schema, String pointer, KeyPair pair) throws Exception {
    HostKeys.Check check = HostKeys.check(TARGET, new SshSettings.HostKeyConfig(pointer,
        List.of(HostKeys.line(pair.getPublic())), ""));
    JsonNode patch = SshProbe.patch(check, pair.getPublic());
    List<String> written = new ArrayList<>();
    leaves(patch, "", written);
    assertThat(written).containsExactly(pointer + "/pinned");
    assertThat(PersonOnly.covers(schema, pointer + "/pinned"))
        .as("Trust writes %s: mark it x-person-only in the schema", pointer + "/pinned").isTrue();
    // The pasted known_hosts lines trust a host just as a pin does.
    assertThat(PersonOnly.covers(schema, pointer + "/knownHosts")).isTrue();
  }

  private static void leaves(JsonNode node, String pointer, List<String> out) {
    if (node.isObject() && !node.isEmpty()) {
      node.properties().forEach(e -> leaves(e.getValue(), pointer + "/" + e.getKey(), out));
    } else {
      out.add(pointer);
    }
  }
}
