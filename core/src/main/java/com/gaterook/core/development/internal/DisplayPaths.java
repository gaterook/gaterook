package com.gaterook.core.development.internal;

import java.nio.file.Path;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * A path as the pages show it: under the home folder it starts from {@code ~} ({@code %USERPROFILE%} on Windows), as
 * the kit writes config paths. Shown only: what the core uses is the absolute path next to it.
 */
public final class DisplayPaths {

  private DisplayPaths() {}

  /** {@code ~/.claude} for {@code /Users/ada/.claude}; any other path as it is; {@code null} for {@code null}. */
  public static String display(Path path, Path home) {
    if (path == null) {
      return null;
    }
    Path abs = path.toAbsolutePath().normalize();
    Path base = home.toAbsolutePath().normalize();
    if (!abs.startsWith(base)) {
      return abs.toString();
    }
    boolean windows = "\\".equals(abs.getFileSystem().getSeparator());
    String rest = base.relativize(abs).toString();
    String root = windows ? "%USERPROFILE%" : "~";
    return rest.isEmpty() ? root : root + (windows ? "\\" : "/") + rest;
  }

  /**
   * {@code text} with each path under the home folder written as {@link #display} writes it: for an error or a warning
   * that names a file. A path that only ends like the home folder ({@code /srv/home/ada/x}) stays whole.
   */
  public static String inText(String text, Path home) {
    Path base = home.toAbsolutePath().normalize();
    if (text == null || base.getParent() == null) {
      return text;
    }
    String separator = base.getFileSystem().getSeparator();
    // shortcut: a Windows home written with forward slashes (as git may write it) stays whole; fold it in if seen
    return Pattern.compile("(?<![\\w.~/\\\\-])" + Pattern.quote(base + separator)).matcher(text)
        .replaceAll(Matcher.quoteReplacement(("\\".equals(separator) ? "%USERPROFILE%" : "~") + separator));
  }
}
