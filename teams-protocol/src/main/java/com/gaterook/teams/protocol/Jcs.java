package com.gaterook.teams.protocol;

import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import tools.jackson.databind.JsonNode;

/**
 * JSON canonicalization after RFC 8785 for the values the protocol signs and hashes. Object members are sorted by
 * their names' UTF-16 code units, no whitespace is written, strings use the shortest escapes, and every other
 * character is written as it is in UTF-8.
 *
 * <p>Numbers are restricted to integers of at most 2^53 - 1 in magnitude, which RFC 8785 writes as plain decimal; a
 * fraction or a larger number is refused rather than formatted, so no two implementations can disagree about one.
 * Strings with unpaired surrogates are refused as well, since they have no UTF-8 form.
 */
public final class Jcs {

  /** The largest integer that canonical JSON writes exactly (2^53 - 1). */
  public static final long MAX_SAFE_INTEGER = 9_007_199_254_740_991L;

  private static final char[] HEX = "0123456789abcdef".toCharArray();

  private Jcs() {}

  public static byte[] bytes(JsonNode node) {
    StringBuilder out = new StringBuilder(256);
    write(out, node, 0);
    return out.toString().getBytes(StandardCharsets.UTF_8);
  }

  public static String text(JsonNode node) {
    return new String(bytes(node), StandardCharsets.UTF_8);
  }

  private static void write(StringBuilder out, JsonNode node, int depth) {
    if (depth > TeamsJson.MAX_DEPTH) {
      throw new ProtocolException("too-large", "The value is nested too deeply");
    }
    if (node == null || node.isNull() || node.isMissingNode()) {
      out.append("null");
    } else if (node.isBoolean()) {
      out.append(node.booleanValue() ? "true" : "false");
    } else if (node.isIntegralNumber()) {
      if (!node.canConvertToLong() || node.longValue() > MAX_SAFE_INTEGER || node.longValue() < -MAX_SAFE_INTEGER) {
        throw new ProtocolException("unsupported", "An integer is outside the safe range of canonical JSON");
      }
      out.append(node.longValue());
    } else if (node.isNumber()) {
      throw new ProtocolException("unsupported", "Canonical JSON here takes integers only");
    } else if (node.isString()) {
      string(out, node.stringValue());
    } else if (node.isArray()) {
      out.append('[');
      boolean first = true;
      for (JsonNode item : node) {
        if (!first) {
          out.append(',');
        }
        first = false;
        write(out, item, depth + 1);
      }
      out.append(']');
    } else if (node.isObject()) {
      List<String> names = new ArrayList<>(node.size());
      for (var member : node.properties()) {
        names.add(member.getKey());
      }
      // String.compareTo orders by UTF-16 code units, which is the order RFC 8785 §3.2.3 asks for.
      Collections.sort(names);
      out.append('{');
      boolean first = true;
      for (String name : names) {
        if (!first) {
          out.append(',');
        }
        first = false;
        string(out, name);
        out.append(':');
        write(out, node.get(name), depth + 1);
      }
      out.append('}');
    } else {
      throw new ProtocolException("unsupported", "The value has a type canonical JSON doesn't write");
    }
  }

  static void string(StringBuilder out, String s) {
    out.append('"');
    for (int i = 0; i < s.length(); i++) {
      char c = s.charAt(i);
      if (Character.isHighSurrogate(c)) {
        if (i + 1 >= s.length() || !Character.isLowSurrogate(s.charAt(i + 1))) {
          throw new ProtocolException("malformed", "A string holds an unpaired surrogate");
        }
        out.append(c).append(s.charAt(++i));
        continue;
      }
      if (Character.isLowSurrogate(c)) {
        throw new ProtocolException("malformed", "A string holds an unpaired surrogate");
      }
      switch (c) {
        case '"' -> out.append("\\\"");
        case '\\' -> out.append("\\\\");
        case '\b' -> out.append("\\b");
        case '\f' -> out.append("\\f");
        case '\n' -> out.append("\\n");
        case '\r' -> out.append("\\r");
        case '\t' -> out.append("\\t");
        default -> {
          if (c < 0x20) {
            out.append("\\u00").append(HEX[c >> 4]).append(HEX[c & 0xF]);
          } else {
            out.append(c);
          }
        }
      }
    }
    out.append('"');
  }
}
