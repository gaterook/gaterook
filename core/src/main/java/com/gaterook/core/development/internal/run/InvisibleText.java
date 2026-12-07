package com.gaterook.core.development.internal.run;

/**
 * Invisible characters, with which a text reads otherwise than it is: bidirectional marks and overrides, zero-width
 * spaces, tags and the other format characters. The zero-width joiner and non-joiner aren't counted where a script or
 * an emoji needs them, between two characters that are neither ASCII, white space nor invisible themselves, as in
 * Persian words and in emoji such as a woman technologist (woman, joiner, laptop); anywhere else they could hide what a
 * text says. Tags stay invisible even in the flags they spell, since they can carry text a reader never sees.
 */
public final class InvisibleText {

  private static final int ZWNJ = 0x200C;
  private static final int ZWJ = 0x200D;

  private InvisibleText() {}

  /** Whether {@code text} holds an invisible character. */
  public static boolean has(String text) {
    int[] cs = text.codePoints().toArray();
    for (int i = 0; i < cs.length; i++) {
      if (invisible(cs, i)) {
        return true;
      }
    }
    return false;
  }

  /** {@code text} without its invisible characters. */
  public static String strip(String text) {
    int[] cs = text.codePoints().toArray();
    StringBuilder out = new StringBuilder(text.length());
    for (int i = 0; i < cs.length; i++) {
      if (!invisible(cs, i)) {
        out.appendCodePoint(cs[i]);
      }
    }
    return out.toString();
  }

  private static boolean invisible(int[] cs, int i) {
    int c = cs[i];
    if (Character.getType(c) != Character.FORMAT) {
      return false;
    }
    boolean joiner = c == ZWNJ || c == ZWJ;
    return !joiner || i == 0 || i == cs.length - 1 || !joinable(cs[i - 1]) || !joinable(cs[i + 1]);
  }

  /** A character a joiner may stand next to. */
  private static boolean joinable(int c) {
    return c > 0x7F && !Character.isWhitespace(c) && !Character.isSpaceChar(c) && !Character.isISOControl(c)
        && Character.getType(c) != Character.FORMAT;
  }
}
