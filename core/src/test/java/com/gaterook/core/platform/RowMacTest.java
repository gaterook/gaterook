package com.gaterook.core.platform;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Map;
import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;
import tools.jackson.databind.node.ObjectNode;

/** Canonical JSON and row MACs: what the integrity of rows rests on. */
class RowMacTest {

  private static final JsonMapper JSON = JsonMapper.builder().build();

  /** HMAC with one key per purpose, like the master keyset's HKDF keys; {@code locked} acts as locked mode. */
  static final class TestKeys implements HmacKeys {

    volatile boolean locked;
    private final String seed;

    TestKeys(String seed) {
      this.seed = seed;
    }

    @Override
    public byte[] mac(Purpose purpose, byte[] data) {
      if (locked) {
        throw new IllegalStateException("locked");
      }
      try {
        Mac mac = Mac.getInstance("HmacSHA256");
        mac.init(new SecretKeySpec((seed + purpose.info()).getBytes(StandardCharsets.UTF_8), "HmacSHA256"));
        return mac.doFinal(data);
      } catch (java.security.GeneralSecurityException e) {
        throw new IllegalStateException(e);
      }
    }
  }

  @Test
  void canonicalTextIgnoresKeyOrderAndNumberTyping() {
    JsonNode a = JSON.readTree("{\"b\":[1,2.0,{\"y\":true,\"x\":null}],\"a\":\"é\\\"\",\"c\":1.50}");
    JsonNode b = JSON.readTree("{\"c\":1.5,\"a\":\"é\\\"\",\"b\":[1.0,2,{\"x\":null,\"y\":true}]}");
    assertThat(CanonicalJson.text(a)).isEqualTo("{\"a\":\"é\\\"\",\"b\":[1,2,{\"x\":null,\"y\":true}],\"c\":1.5}")
        .isEqualTo(CanonicalJson.text(b));
    assertThat(CanonicalJson.sha256Hex(a)).hasSize(64).isEqualTo(CanonicalJson.sha256Hex(b));
    assertThat(CanonicalJson.text(JSON.readTree("1e3"))).isEqualTo("1000");
    assertThat(CanonicalJson.text(JSON.readTree("[1,2]"))).isNotEqualTo(CanonicalJson.text(JSON.readTree("[2,1]")));
  }

  @Test
  void aRowMacCoversTableIdVersionAndFields() {
    TestKeys keys = new TestKeys("k1");
    RowMac rows = new RowMac(keys, JSON);
    ObjectNode fields = rows.fields();
    fields.put("name", "dev-db");
    fields.set("config", rows.tree(Map.of("connection", Map.of("host", "db.dev", "port", 5432))));
    byte[] mac = rows.sign("connection", "cn_1", 3, fields);

    assertThat(rows.verify("connection", "cn_1", 3, fields, mac)).isTrue();
    // The same content read back from a JSON column: the port comes back as another number type.
    ObjectNode reread = rows.fields();
    reread.set("config", JSON.readTree("{\"connection\":{\"port\":5432.0,\"host\":\"db.dev\"}}"));
    reread.put("name", "dev-db");
    assertThat(rows.verify("connection", "cn_1", 3, reread, mac)).isTrue();

    assertThat(rows.verify("connection", "cn_1", 4, fields, mac)).as("version").isFalse();
    assertThat(rows.verify("connection", "cn_2", 3, fields, mac)).as("id").isFalse();
    assertThat(rows.verify("endpoint", "cn_1", 3, fields, mac)).as("table").isFalse();
    ObjectNode edited = fields.deepCopy();
    ((ObjectNode) edited.get("config").get("connection")).put("host", "evil.example");
    assertThat(rows.verify("connection", "cn_1", 3, edited, mac)).as("content").isFalse();
    assertThat(rows.verify("connection", "cn_1", 3, fields, null)).as("no mac").isFalse();
    assertThat(new RowMac(new TestKeys("k2"), JSON).verify("connection", "cn_1", 3, fields, mac))
        .as("another master key").isFalse();

    keys.locked = true;
    assertThat(rows.verify("connection", "cn_1", 3, fields, mac)).as("locked fails closed").isFalse();
    assertThatThrownBy(() -> rows.sign("connection", "cn_1", 3, fields)).isInstanceOf(IllegalStateException.class);
  }

  @Test
  void treeReadsAColumnValueAsItReloads() {
    RowMac rows = new RowMac(new TestKeys("k"), JSON);
    assertThat(rows.tree(null).isNull()).isTrue();
    assertThat(rows.tree(List.of("a", 1)).toString()).isEqualTo("[\"a\",1]");
    assertThat(rows.tree(Map.of("n", 2L)).path("n").isIntegralNumber()).isTrue();
  }
}
