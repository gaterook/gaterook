package com.gaterook.teams.protocol;

import java.nio.ByteBuffer;
import java.nio.charset.CharacterCodingException;
import java.nio.charset.CodingErrorAction;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.Set;
import java.util.regex.Pattern;
import tools.jackson.core.JacksonException;
import tools.jackson.core.StreamReadConstraints;
import tools.jackson.core.StreamReadFeature;
import tools.jackson.core.json.JsonFactory;
import tools.jackson.core.util.JsonRecyclerPools;
import tools.jackson.databind.DeserializationFeature;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;
import tools.jackson.databind.node.JsonNodeFactory;
import tools.jackson.databind.node.ObjectNode;

/**
 * The JSON of the teams protocol: tree model only, no recycled buffers, bounded depth and sizes, and duplicate member
 * names refused, so a signed object can't mean one thing to the signer and another to a verifier.
 */
public final class TeamsJson {

  /** Deepest nesting accepted anywhere in the protocol. */
  public static final int MAX_DEPTH = 32;

  private static final Pattern ID = Pattern.compile("[A-Za-z0-9_-]{8,64}");

  public static final JsonFactory FACTORY = JsonFactory.builder()
      .recyclerPool(JsonRecyclerPools.nonRecyclingPool())
      .enable(StreamReadFeature.STRICT_DUPLICATE_DETECTION)
      .streamReadConstraints(StreamReadConstraints.builder()
          .maxNestingDepth(MAX_DEPTH)
          .maxNumberLength(20)
          .maxStringLength(12 * 1024 * 1024)
          .build())
      .build();

  public static final JsonMapper MAPPER = JsonMapper.builder(FACTORY)
      .enable(DeserializationFeature.FAIL_ON_TRAILING_TOKENS)
      .build();

  public static final JsonNodeFactory NODES = JsonNodeFactory.instance;

  private TeamsJson() {}

  public static ObjectNode object() {
    return NODES.objectNode();
  }

  /** Parses a JSON object of at most {@code maxBytes}; anything else is a {@link ProtocolException}. */
  public static ObjectNode parseObject(byte[] bytes, int maxBytes, String what) {
    if (bytes == null || bytes.length == 0) {
      throw new ProtocolException("malformed", what + " is empty");
    }
    if (bytes.length > maxBytes) {
      throw new ProtocolException("too-large", what + " is larger than " + maxBytes + " bytes");
    }
    // One spelling only: strict UTF-8 (no other encoding, no overlong forms, no lone surrogates) without a byte
    // order mark, so every reader of the same bytes sees the same text.
    String text;
    try {
      text = StandardCharsets.UTF_8.newDecoder().onMalformedInput(CodingErrorAction.REPORT)
          .onUnmappableCharacter(CodingErrorAction.REPORT).decode(ByteBuffer.wrap(bytes)).toString();
    } catch (CharacterCodingException e) {
      throw new ProtocolException("malformed", what + " is not UTF-8");
    }
    if (text.isEmpty() || text.charAt(0) == '\uFEFF') {
      throw new ProtocolException("malformed", what + " is not plain UTF-8 JSON");
    }
    JsonNode node;
    try {
      node = MAPPER.readTree(text);
    } catch (JacksonException e) {
      throw new ProtocolException("malformed", what + " is not valid JSON");
    }
    if (node == null || !node.isObject()) {
      throw new ProtocolException("malformed", what + " is not a JSON object");
    }
    return (ObjectNode) node;
  }

  /**
   * {@link #parseObject} for objects this library writes itself (handshake messages, statement and proof headers):
   * the bytes must be the object's canonical form, so a signed object has exactly one spelling.
   */
  public static ObjectNode parseCanonical(byte[] bytes, int maxBytes, String what) {
    ObjectNode node = parseObject(bytes, maxBytes, what);
    if (!Arrays.equals(bytes, Jcs.bytes(node))) {
      throw new ProtocolException("malformed", what + " is not in canonical form");
    }
    return node;
  }

  /** Refuses members other than {@code allowed}, so nothing a signer didn't mean can ride along. */
  public static void onlyMembers(JsonNode object, Set<String> allowed, String what) {
    if (object == null || !object.isObject()) {
      throw new ProtocolException("malformed", what + " is not a JSON object");
    }
    for (var member : object.properties()) {
      if (!allowed.contains(member.getKey())) {
        throw new ProtocolException("malformed", what + " has an unexpected member");
      }
    }
  }

  /** A required string member of 1 to {@code maxLength} characters. */
  public static String text(JsonNode object, String name, int maxLength, String what) {
    JsonNode value = object == null ? null : object.get(name);
    if (value == null || !value.isString()) {
      throw new ProtocolException("malformed", what + " lacks the string member " + name);
    }
    String s = value.stringValue();
    if (s.isEmpty() || s.length() > maxLength) {
      throw new ProtocolException("malformed", what + "'s " + name + " has a length outside its bounds");
    }
    return s;
  }

  /** An optional string member: {@code null} when absent; otherwise as {@link #text}. */
  public static String optionalText(JsonNode object, String name, int maxLength, String what) {
    JsonNode value = object == null ? null : object.get(name);
    if (value == null || value.isNull()) {
      return null;
    }
    return text(object, name, maxLength, what);
  }

  /** A required integer member within the safe range of canonical JSON. */
  public static long integer(JsonNode object, String name, String what) {
    JsonNode value = object == null ? null : object.get(name);
    if (value == null || !value.isIntegralNumber() || !value.canConvertToLong()) {
      throw new ProtocolException("malformed", what + " lacks the integer member " + name);
    }
    long v = value.longValue();
    if (v > Jcs.MAX_SAFE_INTEGER || v < -Jcs.MAX_SAFE_INTEGER) {
      throw new ProtocolException("malformed", what + "'s " + name + " is outside the safe integer range");
    }
    return v;
  }

  /** A required identifier: 8 to 64 characters of the base64url alphabet. */
  public static String id(JsonNode object, String name, String what) {
    String s = text(object, name, 64, what);
    if (!ID.matcher(s).matches()) {
      throw new ProtocolException("malformed", what + "'s " + name + " is not an identifier");
    }
    return s;
  }

  /** Whether {@code s} is an identifier as {@link #id} requires. */
  public static boolean isId(String s) {
    return s != null && ID.matcher(s).matches();
  }
}
