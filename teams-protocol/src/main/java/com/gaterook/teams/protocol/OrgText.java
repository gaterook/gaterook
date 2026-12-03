package com.gaterook.teams.protocol;

/**
 * The text an operation carries (docs/teams.md §11, "Text"). What an operation says must mean the same on every
 * computer at any time, so nothing here asks the runtime what a character is: a letter that one version of Java
 * doesn't know yet and the next one does would make one reader refuse an entry that another took. Addresses and
 * account keys are ASCII, and names are checked against tables that are fixed here by number and never change with
 * the runtime.
 */
public final class OrgText {

  /** The longest name, in UTF-16 units. */
  public static final int MAX_NAME = 100;

  /** The deepest policy an operation carries, counting every object and array. */
  public static final int MAX_POLICY_DEPTH = 8;

  /**
   * Code points no name holds, as inclusive ranges in ascending order: controls, the line and paragraph separators,
   * surrogates, noncharacters, and what shows nothing or only steers how other characters are drawn (joiners,
   * direction marks, fillers, variation selectors, tag characters). The last two code points of every plane are
   * noncharacters too ({@link #refused}). This table is frozen: a change to it would change which logs are valid.
   */
  private static final int[] REFUSED = {
      0x0000, 0x001F, // C0 controls
      0x007F, 0x009F, // delete and the C1 controls
      0x00AD, 0x00AD, // soft hyphen
      0x034F, 0x034F, // combining grapheme joiner
      0x061C, 0x061C, // Arabic letter mark
      0x115F, 0x1160, // Hangul fillers
      0x17B4, 0x17B5, // Khmer inherent vowels
      0x180B, 0x180F, // Mongolian variation selectors and vowel separator
      0x200B, 0x200F, // zero width space, joiners, direction marks
      0x2028, 0x202E, // line and paragraph separators, direction embeddings and overrides
      0x2060, 0x206F, // word joiner, invisible operators, direction isolates
      0x2800, 0x2800, // braille blank
      0x3164, 0x3164, // Hangul filler
      0xD800, 0xDFFF, // surrogates
      0xFDD0, 0xFDEF, // noncharacters
      0xFE00, 0xFE0F, // variation selectors
      0xFEFF, 0xFEFF, // zero width no-break space
      0xFFA0, 0xFFA0, // halfwidth Hangul filler
      0xFFF0, 0xFFFB, // reserved invisible code points, interlinear annotation marks
      0x1BCA0, 0x1BCA3, // shorthand format controls
      0x1D173, 0x1D17A, // musical format controls
      0xE0000, 0xE0FFF, // tag characters, variation selectors
  };

  /** Spaces, as inclusive ranges: a name may hold them, and neither begins nor ends with one. Frozen as above. */
  private static final int[] SPACES = {
      0x0020, 0x0020,
      0x00A0, 0x00A0,
      0x1680, 0x1680,
      0x2000, 0x200A,
      0x202F, 0x202F,
      0x205F, 0x205F,
      0x3000, 0x3000,
  };

  private OrgText() {}

  /**
   * Whether {@code value} is a name people chose (an organization's, a team's): 1 to {@value #MAX_NAME} UTF-16 units
   * of Unicode scalar values outside the refused table, with no space at either end.
   */
  public static boolean isName(String value) {
    if (value == null || value.isEmpty() || value.length() > MAX_NAME) {
      return false;
    }
    int first = value.codePointAt(0);
    int last = value.codePointBefore(value.length());
    if (in(SPACES, first) || in(SPACES, last)) {
      return false;
    }
    for (int i = 0; i < value.length(); ) {
      int cp = value.codePointAt(i);
      if (refused(cp)) {
        return false;
      }
      i += cp >= 0x10000 ? 2 : 1;
    }
    return true;
  }

  /** Whether {@code value} is 1 to {@code max} visible ASCII characters (U+0021 to U+007E). */
  public static boolean isVisibleAscii(String value, int max) {
    if (value == null || value.isEmpty() || value.length() > max) {
      return false;
    }
    for (int i = 0; i < value.length(); i++) {
      char c = value.charAt(i);
      if (c < 0x21 || c > 0x7E) {
        return false;
      }
    }
    return true;
  }

  /** {@code value} with the ASCII letters A to Z in lower case, and every other character as it is. */
  public static String lowerAscii(String value) {
    StringBuilder out = null;
    for (int i = 0; i < value.length(); i++) {
      char c = value.charAt(i);
      if (c >= 'A' && c <= 'Z') {
        if (out == null) {
          out = new StringBuilder(value);
        }
        out.setCharAt(i, (char) (c + 32));
      }
    }
    return out == null ? value : out.toString();
  }

  /** {@code value} with the ASCII letters a to z in upper case, and every other character as it is. */
  public static String upperAscii(String value) {
    StringBuilder out = null;
    for (int i = 0; i < value.length(); i++) {
      char c = value.charAt(i);
      if (c >= 'a' && c <= 'z') {
        if (out == null) {
          out = new StringBuilder(value);
        }
        out.setCharAt(i, (char) (c - 32));
      }
    }
    return out == null ? value : out.toString();
  }

  /** Whether {@code cp} is a space of the frozen table. */
  static boolean space(int cp) {
    return in(SPACES, cp);
  }

  /** Whether no name holds the code point {@code cp}. */
  static boolean refused(int cp) {
    return in(REFUSED, cp) || (cp & 0xFFFE) == 0xFFFE;
  }

  private static boolean in(int[] ranges, int cp) {
    for (int i = 0; i < ranges.length; i += 2) {
      if (cp < ranges[i]) {
        return false;
      }
      if (cp <= ranges[i + 1]) {
        return true;
      }
    }
    return false;
  }
}
