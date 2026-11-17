package com.gaterook.teams.protocol;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import java.nio.charset.StandardCharsets;
import java.util.HexFormat;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.node.ObjectNode;

class EncodingTest {

  @Test
  void canonicalJsonSortsMembersByUtf16CodeUnits() {
    // RFC 8785 §3.2.3: the property sorting example.
    ObjectNode o = TeamsJson.object();
    o.put("\u20ac", "Euro Sign");
    o.put("\r", "Carriage Return");
    o.put("\ufb33", "Hebrew Letter Dalet With Dagesh");
    o.put("1", "One");
    o.put("\ud83d\ude00", "Emoji: Grinning Face");
    o.put("\u0080", "Control");
    o.put("\u00f6", "Latin Small Letter O With Diaeresis");
    assertThat(Jcs.text(o)).isEqualTo("{\"\\r\":\"Carriage Return\",\"1\":\"One\",\"\u0080\":\"Control\","
        + "\"\u00f6\":\"Latin Small Letter O With Diaeresis\",\"\u20ac\":\"Euro Sign\","
        + "\"\ud83d\ude00\":\"Emoji: Grinning Face\",\"\ufb33\":\"Hebrew Letter Dalet With Dagesh\"}");
  }

  @Test
  void canonicalJsonUsesShortEscapesAndLowercaseHex() {
    ObjectNode o = TeamsJson.object();
    o.put("s", "q\"b\\n\nt\tf\fb\bc\u0001\u001fu\u2028/");
    o.put("n", -42);
    o.put("t", true);
    o.putNull("z");
    o.putArray("a").add(1).add("x");
    assertThat(Jcs.text(o)).isEqualTo(
        "{\"a\":[1,\"x\"],\"n\":-42,\"s\":\"q\\\"b\\\\n\\nt\\tf\\fb\\bc\\u0001\\u001fu\u2028/\",\"t\":true,\"z\":null}");
  }

  @Test
  void canonicalJsonRefusesWhatItCannotWriteUniquely() {
    ObjectNode fraction = TeamsJson.object();
    fraction.put("x", 1.5);
    assertThatThrownBy(() -> Jcs.bytes(fraction)).isInstanceOf(ProtocolException.class);
    ObjectNode big = TeamsJson.object();
    big.put("x", Jcs.MAX_SAFE_INTEGER + 1);
    assertThatThrownBy(() -> Jcs.bytes(big)).isInstanceOf(ProtocolException.class);
    ObjectNode surrogate = TeamsJson.object();
    surrogate.put("x", "a\ud83d");
    assertThatThrownBy(() -> Jcs.bytes(surrogate)).isInstanceOf(ProtocolException.class);
  }

  @Test
  void parsingRefusesDuplicateMembersTrailingDataAndDeepNesting() {
    assertThatThrownBy(() -> TeamsJson.parseObject("{\"a\":1,\"a\":2}".getBytes(StandardCharsets.UTF_8), 100, "x"))
        .isInstanceOf(ProtocolException.class);
    assertThatThrownBy(() -> TeamsJson.parseObject("{\"a\":1} {}".getBytes(StandardCharsets.UTF_8), 100, "x"))
        .isInstanceOf(ProtocolException.class);
    String deep = "{\"a\":".repeat(40) + "1" + "}".repeat(40);
    assertThatThrownBy(() -> TeamsJson.parseObject(deep.getBytes(StandardCharsets.UTF_8), 1000, "x"))
        .isInstanceOf(ProtocolException.class);
    assertThatThrownBy(() -> TeamsJson.parseObject("[1]".getBytes(StandardCharsets.UTF_8), 100, "x"))
        .isInstanceOf(ProtocolException.class);
  }

  @Test
  void base64urlAcceptsOnlyTheCanonicalSpelling() {
    assertThat(B64.decode("AQID", 3, "x")).containsExactly(1, 2, 3);
    assertThatThrownBy(() -> B64.decode("AQI=", 3, "x")).isInstanceOf(ProtocolException.class);
    // "AQJ" decodes to the same bytes as "AQI" with non-zero trailing bits: not canonical.
    assertThatThrownBy(() -> B64.decode("AQJ", 3, "x")).isInstanceOf(ProtocolException.class);
    assertThatThrownBy(() -> B64.decode("AQ+D", 3, "x")).isInstanceOf(ProtocolException.class);
    assertThatThrownBy(() -> B64.decodeExact("AQID", 4, "x")).isInstanceOf(ProtocolException.class);
  }

  @Test
  void hkdfMatchesRfc5869TestCase1() {
    HexFormat hex = HexFormat.of();
    byte[] ikm = hex.parseHex("0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b");
    byte[] salt = hex.parseHex("000102030405060708090a0b0c");
    byte[] info = hex.parseHex("f0f1f2f3f4f5f6f7f8f9");
    byte[] prk = Hkdf.extract(salt, ikm);
    assertThat(hex.formatHex(prk)).isEqualTo("077709362c2e32df0ddc3f0dc47bba6390b6c73bb50f9c3122ec844ad7c2b3e5");
    assertThat(hex.formatHex(Hkdf.expand(prk, info, 42))).isEqualTo(
        "3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865");
  }

  @Test
  void addressesAreNormalizedForComparison() {
    assertThat(Addresses.normalize("  Bob.Smith+ops@ACME.Example ")).isEqualTo("bob.smith+ops@acme.example");
    assertThat(Addresses.normalize("ana@bücher.example")).isEqualTo("ana@xn--bcher-kva.example");
    assertThat(Addresses.same("Bob@acme.example", "bob@ACME.example")).isTrue();
    assertThat(Addresses.same("bob.smith@acme.example", "bobsmith@acme.example")).isFalse();
    for (String bad : new String[] {"", "bob", "@acme.example", "bob@", "a@b@c.example", "bob @acme.example",
        "bob@acme", "bob@acme.example\u200b"}) {
      assertThatThrownBy(() -> Addresses.normalize(bad)).as(bad).isInstanceOf(ProtocolException.class);
    }
  }
}
