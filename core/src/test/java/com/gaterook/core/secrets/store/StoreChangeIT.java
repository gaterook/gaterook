package com.gaterook.core.secrets.store;

import static org.assertj.core.api.Assertions.assertThat;

import com.gaterook.connector.api.ConnectionConfig;
import com.gaterook.core.admin.AdminMvc;
import com.gaterook.core.connections.ConnectionConfigs;
import com.gaterook.core.platform.LocalListener;
import com.gaterook.core.platform.Taint;
import com.gaterook.core.secrets.ScopedSecretResolver;
import com.gaterook.core.secrets.SecretService;
import com.gaterook.testfixtures.TestCore;
import java.util.stream.StreamSupport;
import org.junit.jupiter.api.Test;
import org.springframework.http.HttpMethod;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;
import tools.jackson.databind.node.ObjectNode;

/**
 * What a store issued and what was read from it don't outlive a change of its sign-in or its address (ARCHITECTURE.md
 * §10 S1): the values cached from it are dropped, and its leases end at the Vault that issued them, as the identity
 * that took them, before the change takes effect. Each test connects a Vault of its own to a real core.
 */
class StoreChangeIT {

  private static final JsonMapper JSON = JsonMapper.builder().build();
  private static final String FIELD = "/credentials/password";
  private static final String KV = "kv/data/stage/db";
  private static final String ROLE = "database/creds/prod-replica-readonly";

  @Test
  void aReplacedSignInDropsWhatWasReadAndEndsTheLeasesTakenWithTheOldOne() throws Exception {
    try (FakeVault vault = new FakeVault(); TestCore core = TestCore.start("store-sign-in")) {
      AdminMvc api = api(core);
      connect(api, vault);
      connection(api, "ref-db", "reference", "vault://kv/stage/db#password");
      connection(api, "lease-db", "vault-dynamic", "vault://" + ROLE);
      assertThat(password(core, "ref-db")).isEqualTo(FakeVault.DB_PASSWORD);
      assertThat(password(core, "ref-db")).isEqualTo(FakeVault.DB_PASSWORD);
      assertThat(vault.to(KV)).as("the second read came from the cache").hasSize(1);
      String first = lease(core, "lease-db");
      assertThat(lease(core, "lease-db")).as("one lease shared by the calls").isEqualTo(first);
      String signIn = StreamSupport.stream(api.ok("/api/secrets").spliterator(), false)
          .filter(r -> r.path("name").asString().equals("vault/approle-secret-id")).findFirst().orElseThrow()
          .path("id").asString();

      // Replace in Secrets, current at once.
      JsonNode replaced = api.expect(200, HttpMethod.PUT, "/api/secrets/" + signIn + "/value",
          JSON.createObjectNode().put("value", FakeVault.SECRET_ID).put("testBefore", false));
      assertThat(replaced.path("version").asInt()).isEqualTo(2);
      assertThat(vault.revokedLeases).containsExactly(ROLE + "/lease1");
      assertThat(token(vault, "sys/leases/revoke/" + ROLE + "/lease1", 0)).as("revoked as the identity that took it")
          .isEqualTo(token(vault, ROLE, 0));
      assertThat(password(core, "ref-db")).isEqualTo(FakeVault.DB_PASSWORD);
      assertThat(vault.to(KV)).as("read again under the new sign-in").hasSize(2);
      String second = lease(core, "lease-db");
      assertThat(second).isNotEqualTo(first);
      assertThat(token(vault, ROLE, 1)).as("a new lease from the new sign-in").isNotEqualTo(token(vault, ROLE, 0));

      // Replace with a test first: the same once the test passed, and not before.
      JsonNode tested = api.expect(200, HttpMethod.PUT, "/api/secrets/" + signIn + "/value",
          JSON.createObjectNode().put("value", FakeVault.SECRET_ID).put("testBefore", true));
      assertThat(tested.path("tested").asBoolean()).as(tested.toString()).isTrue();
      assertThat(vault.revokedLeases).containsExactlyInAnyOrder(ROLE + "/lease1", ROLE + "/lease2");
      assertThat(token(vault, "sys/leases/revoke/" + ROLE + "/lease2", 0)).isEqualTo(token(vault, ROLE, 1));
      assertThat(password(core, "ref-db")).isEqualTo(FakeVault.DB_PASSWORD);
      assertThat(vault.to(KV)).hasSize(3);
    }
  }

  @Test
  void anEditedAddressEndsTheLeasesAtTheVaultThatIssuedThem() throws Exception {
    try (FakeVault first = new FakeVault(); FakeVault second = new FakeVault();
        TestCore core = TestCore.start("store-address")) {
      AdminMvc api = api(core);
      String store = connect(api, first);
      connection(api, "ref-db", "reference", "vault://kv/stage/db#password");
      connection(api, "lease-db", "vault-dynamic", "vault://" + ROLE);
      assertThat(password(core, "ref-db")).isEqualTo(FakeVault.DB_PASSWORD);
      lease(core, "lease-db");
      assertThat(first.issued.get()).isEqualTo(1);

      ObjectNode edit = JSON.createObjectNode().put("reason", "moved");
      edit.put("version", api.ok("/api/secret-stores/" + store).path("version").asLong());
      edit.set("config", config(second));
      api.expect(200, HttpMethod.PUT, "/api/secret-stores/" + store, edit);

      assertThat(first.revokedLeases).as("at the Vault that issued it").containsExactly(ROLE + "/lease1");
      assertThat(token(first, "sys/leases/revoke/" + ROLE + "/lease1", 0)).isEqualTo(token(first, ROLE, 0));
      assertThat(second.to("sys/leases/")).as("no lease of the first Vault is named to the second").isEmpty();
      int asked = first.requests.size();

      // From here on everything comes from the second Vault, and its own lease ends there.
      assertThat(password(core, "ref-db")).isEqualTo(FakeVault.DB_PASSWORD);
      assertThat(second.to(KV)).hasSize(1);
      lease(core, "lease-db");
      assertThat(second.issued.get()).isEqualTo(1);
      api.expect(200, HttpMethod.DELETE, "/api/connections/lease-db", "{\"confirmName\":\"lease-db\"}");
      TestCore.await(() -> second.revokedLeases.contains(ROLE + "/lease1"), "the second Vault's lease revoked there");
      assertThat(first.requests).as("the first Vault hears nothing more").hasSize(asked);
    }
  }

  /**
   * A store whose address was changed in the database is not used until the person reviews it. Keeping it as it is
   * then makes the new address the store's: nothing read from the old one is served, and the old one's lease is
   * forgotten rather than named to the new address.
   */
  @Test
  void aStoreKeptAsChangedOutsideForgetsWhatTheOldAddressIssued() throws Exception {
    try (FakeVault first = new FakeVault(); FakeVault second = new FakeVault();
        TestCore core = TestCore.start("store-reviewed")) {
      AdminMvc api = api(core);
      String store = connect(api, first);
      connection(api, "ref-db", "reference", "vault://kv/stage/db#password");
      connection(api, "lease-db", "vault-dynamic", "vault://" + ROLE);
      assertThat(password(core, "ref-db")).isEqualTo(FakeVault.DB_PASSWORD);
      lease(core, "lease-db");
      LeaseManager leases = core.bean(LeaseManager.class);
      assertThat(leases.all()).hasSize(1);

      String config = core.jdbc().queryForObject("select config from external_store where id = ?", String.class, store);
      assertThat(core.jdbc().update("update external_store set config = ? where id = ?",
          config.replace(first.address(), second.address()), store)).isEqualTo(1);
      api.expect(200, HttpMethod.POST, "/api/secret-stores/" + store + "/confirm-integrity", "{\"reason\":\"moved\"}");

      assertThat(leases.all()).as("the first Vault's lease is not kept for the second").isEmpty();
      assertThat(second.to("sys/leases/")).isEmpty();
      assertThat(password(core, "ref-db")).isEqualTo(FakeVault.DB_PASSWORD);
      assertThat(second.to(KV)).as("read from the address the store has now").hasSize(1);
    }
  }

  // ── helpers ────────────────────────────────────────────────────────────────────────────────────────────────

  private static AdminMvc api(TestCore core) {
    return new AdminMvc(core.context(), core.bean(LocalListener.class).port());
  }

  private static ObjectNode config(FakeVault vault) {
    ObjectNode config = JSON.createObjectNode().put("address", vault.address()).put("allowPlainHttp", true);
    config.putObject("auth").put("method", "approle").put("roleId", FakeVault.ROLE_ID);
    return config;
  }

  /** Connects {@code vault} as the store {@code vault}; returns its id. */
  private static String connect(AdminMvc api, FakeVault vault) {
    ObjectNode body = JSON.createObjectNode().put("kind", "vault").put("name", "vault").put("reason", "test");
    body.set("config", config(vault));
    body.putObject("secrets").put("/auth/secretId", FakeVault.SECRET_ID);
    return api.expect(201, HttpMethod.POST, "/api/secret-stores", body).path("id").asString();
  }

  private static void connection(AdminMvc api, String name, String source, String ref) {
    api.expect(201, HttpMethod.POST, "/api/connections", """
        {"name":"%s","type":"pgfake","env":"stage","config":{"connection":{"host":"db.test","port":5432},
         "credentials":{"user":"app"}},"secrets":{"/credentials/password":{"source":"%s","ref":"%s"}}}"""
        .formatted(name, source, ref));
  }

  private static ConnectionConfig cfg(TestCore core, String name) {
    return core.bean(ConnectionConfigs.class).byName(name).orElseThrow().config();
  }

  private static String password(TestCore core, String connection) throws Exception {
    try (ScopedSecretResolver r = core.bean(SecretService.class).resolver(cfg(core, connection), new Taint())) {
      return r.secret(FIELD).unsafeString();
    }
  }

  /** The version of the connection's leased login: which lease the call got. */
  private static String lease(TestCore core, String connection) throws Exception {
    try (ScopedSecretResolver r = core.bean(SecretService.class).resolver(cfg(core, connection), new Taint())) {
      return r.login(FIELD).version();
    }
  }

  /** The Vault token of the {@code nth} request under {@code path}: which sign-in of the gateway sent it. */
  private static String token(FakeVault vault, String path, int nth) {
    return vault.to(path).get(nth).getHeaders().get("X-Vault-Token");
  }
}
