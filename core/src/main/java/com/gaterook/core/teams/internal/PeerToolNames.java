package com.gaterook.core.teams.internal;

import com.gaterook.teams.protocol.Hashes;
import java.nio.charset.StandardCharsets;
import java.util.HexFormat;
import java.util.Locale;
import java.util.Optional;
import java.util.Set;
import java.util.function.Function;
import java.util.regex.Pattern;

/**
 * The names agents see for the tools of a teammate's share (docs/teams.md §7): the connection's prefix and the host's
 * name for the tool, in the gateway's tool alphabet ({@code ^[a-z][a-z0-9_]{0,63}$}), so remote tools never collide
 * with this computer's own. A name over 64 characters, or one two host tools would share after the mapping, ends with
 * four hex characters of the host name's hash. Names the core reserves (its own tools, the built-in tools and their
 * families) are refused rather than renamed: a share can't publish {@code sql_execute} under any spelling.
 */
final class PeerToolNames {

  static final int MAX = 64;
  /** A prefix: a lower-case letter, up to 14 more letters or digits, and an underscore. */
  static final Pattern PREFIX = Pattern.compile("^[a-z][a-z0-9]{0,14}_$");
  private static final Pattern EXPOSED = Pattern.compile("^[a-z][a-z0-9_]{0,63}$");

  private PeerToolNames() {}

  /** The exposed name, or why there is none. */
  record Name(String exposed, String problem) {}

  /**
   * @param taken    exposed names already given to earlier tools of the same share
   * @param reserved the core's verdict on a name
   */
  static Name map(String prefix, String original, Set<String> taken, Function<String, Optional<String>> reserved) {
    if (original == null || original.isEmpty()) {
      return new Name(null, "it has no name");
    }
    if (original.length() > 128) {
      return new Name(null, "its name is longer than 128 characters");
    }
    StringBuilder b = new StringBuilder(prefix);
    String lower = original.toLowerCase(Locale.ROOT);
    for (int i = 0; i < lower.length(); i++) {
      char c = lower.charAt(i);
      b.append((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '_' ? c : '_');
    }
    String name = b.toString();
    if (name.length() > MAX) {
      name = suffixed(name, original);
    }
    if (taken.contains(name)) {
      name = suffixed(name, original);
      if (taken.contains(name)) {
        return new Name(null, "another tool of this share already has the name " + name);
      }
    }
    if (!EXPOSED.matcher(name).matches()) {
      return new Name(null, "its name can't be written as a tool name");
    }
    Optional<String> problem = reserved.apply(name);
    if (problem.isPresent()) {
      return new Name(null, problem.get());
    }
    return new Name(name, null);
  }

  /**
   * The prefix a share gets when its person names none: from its title ({@code Stage analytics} → {@code stage_}),
   * else the whole title ({@code stageanalytics_}), else that with a digit; {@code shared_} when the title has no
   * letter. Further collisions use numbered shared prefixes.
   */
  static String free(String title, java.util.function.Predicate<String> taken) {
    String letters = title == null ? "" : title.toLowerCase(Locale.ROOT).replaceAll("[^a-z0-9 ]", "").strip();
    String[] words = letters.isEmpty() ? new String[0] : letters.split(" +");
    String first = words.length == 0 ? "shared" : words[0];
    String whole = letters.replace(" ", "");
    java.util.List<String> candidates = new java.util.ArrayList<>();
    for (String base : new String[] {first, whole, "shared"}) {
      String b = base.replaceFirst("^[0-9]+", "");
      if (b.isEmpty()) {
        continue;
      }
      candidates.add((b.length() > 15 ? b.substring(0, 15) : b) + "_");
      for (int i = 2; i <= 9; i++) {
        candidates.add((b.length() > 14 ? b.substring(0, 14) : b) + i + "_");
      }
    }
    for (String c : candidates) {
      if (PREFIX.matcher(c).matches() && !taken.test(c)) {
        return c;
      }
    }
    int suffix = 10;
    while (taken.test("shared" + suffix + "_")) suffix++;
    return "shared" + suffix + "_";
  }

  /** {@code name} cut to fit {@code _<4 hex>} of the host name's hash. */
  private static String suffixed(String name, String original) {
    String hex = HexFormat.of().formatHex(Hashes.sha256(original.getBytes(StandardCharsets.UTF_8))).substring(0, 4);
    String head = name.length() > MAX - 5 ? name.substring(0, MAX - 5) : name;
    return head + "_" + hex;
  }
}
