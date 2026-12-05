package com.gaterook.core.development.internal.run;

import com.gaterook.core.platform.NativeOs;
import com.gaterook.core.platform.ProblemException;
import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.charset.CharacterCodingException;
import java.nio.charset.StandardCharsets;
import java.nio.file.InvalidPathException;
import java.nio.file.Path;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.CompletionException;
import java.util.concurrent.TimeUnit;
import java.util.regex.Pattern;

/**
 * Reads a bounded UTF-8 document or picture from the run's verified workspace, including untracked and ignored files,
 * or from its scratchpad. A path is relative to the workspace, or absolute in the workspace or the scratchpad, as the
 * agent writes it; either way each of its folders and the file are opened without following a link.
 */
public final class RunDocument {

  static final int MAX_BYTES = 256 * 1024;
  static final int MAX_PICTURE_BYTES = 10 * 1024 * 1024;

  /** What a reader takes: its file name endings, its size limit and the words of its problems. */
  private record Kind(String noun, String file, String choice, List<String> endings, int limit, String size) {}

  private static final Kind DOCUMENT = new Kind("Document", "Markdown file", "a Markdown file", List.of(".md"),
      MAX_BYTES, "256 KiB");
  private static final Kind PICTURE = new Kind("Picture", "picture", "a PNG, JPEG, GIF or WebP picture",
      List.of(".png", ".jpg", ".jpeg", ".gif", ".webp"), MAX_PICTURE_BYTES, "10 MiB");
  private static final Pattern DEVICE = Pattern.compile(
      "(?i)(?:CON|PRN|AUX|NUL|CONIN\\$|CONOUT\\$|(?:COM|LPT)[0-9¹²³])(?: *\\..*)?");

  // POSIX open flags, fchdir and fstat are needed on the same handles, including in macOS Intel native builds.
  // The agent's path is an argument to this fixed program. All lookups are relative to the previous open directory.
  private static final String POSIX_READ = """
      use strict;
      use Fcntl qw(O_RDONLY O_NOFOLLOW O_NONBLOCK O_DIRECTORY O_NOCTTY S_ISREG);
      my ($path, $limit) = @ARGV;
      my @parts = split m{/}, $path;
      exit 1 unless shift(@parts) eq '';
      my $leaf = pop @parts;
      my $flags = O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_NOCTTY;
      for my $part (@parts) {
          sysopen(my $dir, $part, $flags | O_DIRECTORY) or exit 1;
          chdir($dir) or exit 1;
      }
      sysopen(my $file, $leaf, $flags) or exit 1;
      my @info = stat($file);
      exit 1 unless @info && S_ISREG($info[2]) && $info[3] == 1;
      my $text = '';
      while (length($text) < $limit) {
          my $size = sysread($file, $text, $limit - length($text), length($text));
          exit 1 unless defined $size;
          last if $size == 0;
      }
      print STDOUT $text or exit 1;
      close(STDOUT) or exit 1;
      """;

  private RunDocument() {}

  /** @param scratch the run's scratchpad, a real path; {@code null} when it has none */
  public static String read(Path root, List<Path> repositories, Path scratch, String path) {
    byte[] bytes = bytes(root, repositories, scratch, path, DOCUMENT);
    try {
      String text = StandardCharsets.UTF_8.newDecoder().decode(ByteBuffer.wrap(bytes)).toString();
      if (text.indexOf('\0') >= 0) throw invalidText();
      return text;
    } catch (CharacterCodingException e) {
      throw invalidText();
    }
  }

  /** The bytes of a file named as a PNG, JPEG, GIF or WebP picture; the caller checks what they are. */
  public static byte[] picture(Path root, List<Path> repositories, Path scratch, String path) {
    return bytes(root, repositories, scratch, path, PICTURE);
  }

  private static byte[] bytes(Path root, List<Path> repositories, Path scratch, String path, Kind kind) {
    if (path == null || path.length() > 4096) {
      throw invalidPath(kind);
    }
    Path base = root;
    List<Path> within = repositories;
    String relative = path;
    if (path.startsWith("/") || path.matches("[A-Za-z]:/.*")) {
      Path named;
      try {
        named = Path.of(path);
      } catch (InvalidPathException e) {
        throw invalidPath(kind);
      }
      if (scratch != null && named.startsWith(scratch)) {
        base = scratch;
        within = List.of(scratch);
      } else if (!named.isAbsolute() || !named.startsWith(root)) {
        throw invalidPath(kind);
      }
      relative = base.relativize(named).toString().replace('\\', '/');
    }
    if (relative.isEmpty()
        || kind.endings().stream().noneMatch(relative.toLowerCase(Locale.ROOT)::endsWith)
        || relative.codePoints().anyMatch(c -> Character.isISOControl(c) || Character.getType(c) == Character.FORMAT
            || Character.getType(c) == Character.SURROGATE || "\\:?#%*\"<>|".indexOf(c) >= 0)) {
      throw invalidPath(kind);
    }
    for (String part : relative.split("/", -1)) {
      if (part.isEmpty() || part.startsWith(".") || part.startsWith(" ") || part.endsWith(".") || part.endsWith(" ")
          || DEVICE.matcher(part).matches()) {
        throw invalidPath(kind);
      }
    }
    Path file = base.resolve(relative);
    if (within.stream().noneMatch(file::startsWith)) throw invalidPath(kind);
    try {
      byte[] bytes = readFile(file, kind);
      if (bytes.length > kind.limit()) {
        throw ProblemException.unprocessable(kind.noun() + " too large",
            "Open a " + kind.file() + " of " + kind.size() + " or less.", "/path");
      }
      return bytes;
    } catch (IOException e) {
      throw ProblemException.notFound(kind.noun() + " unavailable", "Check that the " + kind.file()
          + " still exists in this run's worktree or scratchpad and uses no hard or symbolic links.");
    }
  }

  private static ProblemException invalidPath(Kind kind) {
    return ProblemException.unprocessable("Invalid " + kind.noun().toLowerCase(Locale.ROOT) + " path",
        "Choose a path to " + kind.choice() + " in this run's worktree or scratchpad.", "/path");
  }

  private static ProblemException invalidText() {
    return ProblemException.unprocessable("Unreadable document", "Choose a UTF-8 Markdown text file.", "/path");
  }

  private static byte[] readFile(Path file, Kind kind) throws IOException {
    if (NativeOs.isWindows()) return NativeOs.readWindowsDocument(file, kind.limit());
    ProcessBuilder reader = new ProcessBuilder("/usr/bin/perl", "-T", "-e", POSIX_READ, "--", file.toString(),
        Integer.toString(kind.limit() + 1)).directory(file.getRoot().toFile()).redirectError(ProcessBuilder.Redirect.DISCARD);
    reader.environment().clear();
    Process child;
    try {
      child = reader.start();
    } catch (IOException e) {
      throw ProblemException.conflict(kind.noun() + " reader unavailable",
          "Check that system Perl is installed at /usr/bin/perl.");
    }
    var finished = child.onExit().orTimeout(5, TimeUnit.SECONDS);
    finished.exceptionally(failure -> { child.destroyForcibly(); return null; });
    try (var output = child.getInputStream()) {
      child.getOutputStream().close();
      byte[] bytes = output.readNBytes(kind.limit() + 1);
      if (finished.join().exitValue() != 0) throw new IOException(kind.noun() + " unavailable");
      return bytes;
    } catch (CompletionException e) {
      throw ProblemException.conflict(kind.noun() + " read timed out", "Try opening the " + kind.file() + " again.");
    } finally {
      if (child.isAlive()) child.destroyForcibly();
    }
  }
}
