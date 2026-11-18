package com.gaterook.teams.protocol;

import java.time.Instant;
import java.time.format.DateTimeFormatter;
import java.time.format.DateTimeParseException;
import java.time.temporal.ChronoUnit;
import java.util.List;
import java.util.Set;
import java.util.regex.Pattern;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ArrayNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * One position of an organization's log (docs/teams.md §6): the JCS object {@code {"seq", "prev", "at", "op"}} with
 * the sequence number (0 for the genesis), the base64url SHA-256 of the previous entry's JCS form (absent for the
 * genesis), the time the Team Service appended it as an RFC 3339 instant in UTC to the second
 * ({@code 2026-11-18T14:02:00Z}), and the operation's JWS, one for each signer. The entry's hash is the base64url
 * SHA-256 of its JCS form.
 *
 * @param seq  the position, from 0
 * @param prev the previous entry's hash; {@code null} for the genesis
 * @param at   when the Team Service appended it, to the second
 * @param op   the operation's JWS
 */
public record OrgEntry(long seq, String prev, Instant at, List<String> op) {

  /** The most JWS an entry carries: one for each signer of a root set. */
  public static final int MAX_SIGNATURES = OrgOperation.MAX_SIGNERS;

  /** The largest entry, in canonical JSON. */
  public static final int MAX_BYTES = MAX_SIGNATURES * (OrgOperation.MAX_CHARS + 8) + 512;

  /** The last second a time of four-digit years names: 9999-12-31T23:59:59Z. */
  private static final long LAST_SECOND = 253_402_300_799L;

  private static final Set<String> MEMBERS = Set.of("seq", "prev", "at", "op");
  private static final Set<String> GENESIS_MEMBERS = Set.of("seq", "at", "op");
  private static final Pattern TIME = Pattern.compile("\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}Z");

  public OrgEntry {
    if (seq < 0 || seq > Jcs.MAX_SAFE_INTEGER) {
      throw new IllegalArgumentException("An entry's position is outside its bounds");
    }
    if ((seq == 0) != (prev == null)) {
      throw new IllegalArgumentException("Only the genesis has no previous entry");
    }
    if (at == null || at.getNano() != 0) {
      throw new IllegalArgumentException("An entry's time is a whole second");
    }
    if (at.getEpochSecond() < 0 || at.getEpochSecond() > LAST_SECOND) {
      // What an entry is made with can be written and read back: a time has one spelling, of four-digit years.
      throw new IllegalArgumentException("An entry's time is between 1970 and 9999");
    }
    if (op == null || op.isEmpty() || op.size() > MAX_SIGNATURES) {
      throw new IllegalArgumentException("An entry carries one to " + MAX_SIGNATURES + " signatures");
    }
    op = List.copyOf(op);
  }

  /** The entry the Team Service appends after {@code previous} (or as the genesis, when it is {@code null}). */
  public static OrgEntry next(OrgEntry previous, Instant at, List<String> op) {
    Instant second = at.truncatedTo(ChronoUnit.SECONDS);
    return previous == null ? new OrgEntry(0, null, second, op)
        : new OrgEntry(previous.seq() + 1, previous.hash(), second, op);
  }

  public ObjectNode toJson() {
    ObjectNode o = TeamsJson.object();
    o.put("seq", seq);
    if (prev != null) {
      o.put("prev", prev);
    }
    o.put("at", formatTime(at));
    ArrayNode list = o.putArray("op");
    op.forEach(list::add);
    return o;
  }

  /** The entry's canonical JSON. */
  public byte[] bytes() {
    return Jcs.bytes(toJson());
  }

  /** The entry's hash: the base64url SHA-256 of its canonical JSON. */
  public String hash() {
    return B64.encode(Hashes.sha256(bytes()));
  }

  /** Reads an entry strictly: its members, their forms, and a time written in its one spelling. */
  public static OrgEntry fromJson(JsonNode node) {
    if (node == null || !node.isObject()) {
      throw new ProtocolException("malformed", "An entry is not an object");
    }
    long seq = TeamsJson.integer(node, "seq", "The entry");
    if (seq < 0) {
      throw new ProtocolException("malformed", "The entry's position is negative");
    }
    TeamsJson.onlyMembers(node, seq == 0 ? GENESIS_MEMBERS : MEMBERS, "The entry");
    String prev = null;
    if (seq > 0) {
      prev = TeamsJson.text(node, "prev", 43, "The entry");
      B64.decodeExact(prev, 32, "The entry's previous hash");
    }
    Instant at = parseTime(TeamsJson.text(node, "at", 20, "The entry"));
    JsonNode list = node.get("op");
    if (list == null || !list.isArray() || list.isEmpty() || list.size() > MAX_SIGNATURES) {
      throw new ProtocolException("malformed", "The entry's operation is not a list of signatures");
    }
    String[] op = new String[list.size()];
    int i = 0;
    for (JsonNode jws : list) {
      if (!jws.isString() || jws.stringValue().isEmpty() || jws.stringValue().length() > OrgOperation.MAX_CHARS) {
        throw new ProtocolException("malformed", "The entry's operation holds something other than a JWS");
      }
      op[i++] = jws.stringValue();
    }
    return new OrgEntry(seq, prev, at, List.of(op));
  }

  /** An instant as entries and checkpoints write it: RFC 3339 in UTC, to the second. */
  public static String formatTime(Instant at) {
    return DateTimeFormatter.ISO_INSTANT.format(at.truncatedTo(ChronoUnit.SECONDS));
  }

  /** Reads an instant written by {@link #formatTime}, and nothing else. */
  public static Instant parseTime(String text) {
    if (text == null || !TIME.matcher(text).matches()) {
      throw new ProtocolException("malformed", "A time is not an RFC 3339 instant in UTC to the second");
    }
    Instant at;
    try {
      at = Instant.parse(text);
    } catch (DateTimeParseException e) {
      throw new ProtocolException("malformed", "A time is not a valid instant");
    }
    if (!formatTime(at).equals(text)) {
      throw new ProtocolException("malformed", "A time is not in its canonical form");
    }
    return at;
  }
}
