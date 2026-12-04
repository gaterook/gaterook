package com.gaterook.core.secrets;

import static java.nio.charset.StandardCharsets.UTF_8;
import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

import com.gaterook.connector.api.SecretUnavailableException;
import com.gaterook.core.platform.MaskPolicy;
import com.gaterook.core.platform.Masker;
import com.gaterook.core.platform.Taint;
import com.gaterook.core.secrets.internal.persistence.SecretKind;
import com.gaterook.core.secrets.store.StoreResolution;
import java.time.Instant;
import java.util.Base64;
import java.util.HexFormat;
import java.util.Map;
import java.util.Random;
import java.util.Set;
import org.junit.jupiter.api.Test;

/**
 * What the resolver puts into the call's taint, for values the database can't easily hold here (binary ones), and what
 * becomes of values that arrive after the call ended.
 */
class ScopedSecretResolverTest {

  @Test
  void aBinarySecretTaintsItsEncodings() throws Exception {
    byte[] keytab = new byte[42];
    new Random(11).nextBytes(keytab);
    keytab[0] = (byte) 0xC3;
    keytab[1] = (byte) 0x28; // an invalid UTF-8 sequence: the value has no text view
    SecretService service = mock(SecretService.class);
    SecretOwner owner = SecretOwner.connection("kerberos-api");
    when(service.resolve(eq(owner), eq("/credentials/keytab"), any(), any(), any())).thenAnswer(invocation ->
        new SecretService.Resolved(SecretKind.LOCAL, "kerberos-api/keytab", "v1", keytab.clone(), null));
    Taint taint = new Taint();

    try (ScopedSecretResolver resolver = new ScopedSecretResolver(service, owner, Set.of("/credentials/keytab"),
        taint, ScopedSecretResolver.Scope.NONE)) {
      assertThat(resolver.secret("/credentials/keytab").chars()).isEmpty();
    }

    String echo = "keytab " + Base64.getEncoder().encodeToString(keytab) + " / "
        + HexFormat.of().formatHex(keytab);
    assertThat(Masker.standard().text(echo, taint, MaskPolicy.SECRETS_ONLY).text())
        .isEqualTo("keytab " + Masker.MASK + " / " + Masker.MASK);
  }

  @Test
  void aDraftLoginVaultIssuesAfterTheTestGaveUpIsRevokedAtOnce() throws Exception {
    SecretService service = mock(SecretService.class);
    SecretService.DraftReference draft = new SecretService.DraftReference("vault://database/creds/readonly", true,
        "vault");
    StoreResolution.DraftLease lease = new StoreResolution.DraftLease("vault", "database/creds/readonly/late",
        "v-token-readonly", "late-password".toCharArray(), Instant.now().plusSeconds(3600));
    ScopedSecretResolver resolver = new ScopedSecretResolver(service, SecretOwner.connection("draft"),
        Set.of("/credentials/password"), new Taint(),
        new ScopedSecretResolver.Scope(Map.of(), Map.of("/credentials/password", draft), null, null));
    // Vault answers within its own limit, but only after the test's timeout closed the resolver.
    when(service.draftLogin(eq("/credentials/password"), eq(draft), any())).thenAnswer(invocation -> {
      resolver.close();
      return lease;
    });

    assertThatThrownBy(() -> resolver.login("/credentials/password"))
        .isInstanceOf(SecretUnavailableException.class).hasMessageContaining("The call ended");
    verify(service).revokeDraft(lease);
  }

  @Test
  void aValueReadAsTheCallEndsIsZeroedAndNotHandedOut() throws Exception {
    byte[] plaintext = "token-read-too-late".getBytes(UTF_8);
    SecretService service = mock(SecretService.class);
    SecretOwner owner = SecretOwner.connection("api");
    ScopedSecretResolver resolver = new ScopedSecretResolver(service, owner, Set.of("/credentials/token"), new Taint(),
        ScopedSecretResolver.Scope.NONE);
    when(service.resolve(eq(owner), eq("/credentials/token"), any(), any(), any())).thenAnswer(invocation -> {
      resolver.close();
      return new SecretService.Resolved(SecretKind.REFERENCE, "api/token", "v1", plaintext, null);
    });

    assertThatThrownBy(() -> resolver.secret("/credentials/token")).isInstanceOf(SecretUnavailableException.class);
    assertThat(plaintext).containsOnly((byte) 0);
  }
}
