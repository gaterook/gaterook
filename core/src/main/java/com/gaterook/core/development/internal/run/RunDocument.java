package com.gaterook.core.development.internal.run;

import com.gaterook.core.platform.NativeOs;
import com.gaterook.core.platform.ProblemException;
import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.charset.CharacterCodingException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.CompletionException;
import java.util.concurrent.TimeUnit;
import java.util.regex.Pattern;

/** Reads a bounded UTF-8 document from the run's verified workspace, including untracked and ignored files. */
public final class RunDocument {

  static final int MAX_BYTES = 256 * 1024;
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

  public static String read(Path root, List<Path> repositories, String relative) {
    if (relative == null || relative.length() > 4096 || !relative.toLowerCase(Locale.ROOT).endsWith(".md")
        || relative.codePoints().anyMatch(c -> Character.isISOControl(c) || Character.getType(c) == Character.FORMAT
            || Character.getType(c) == Character.SURROGATE || "\\:?#%*\"<>|".indexOf(c) >= 0)) {
      throw invalidPath();
    }
    for (String part : relative.split("/", -1)) {
      if (part.isEmpty() || part.startsWith(".") || part.startsWith(" ") || part.endsWith(".") || part.endsWith(" ")
          || DEVICE.matcher(part).matches()) {
        throw invalidPath();
      }
    }
    Path file = root.resolve(relative);
    if (repositories.stream().noneMatch(file::startsWith)) throw invalidPath();
    try {
      byte[] bytes = readFile(file);
      if (bytes.length > MAX_BYTES) {
        throw ProblemException.unprocessable("Document too large", "Open a Markdown file of 256 KiB or less.", "/path");
      }
      String text = StandardCharsets.UTF_8.newDecoder().decode(ByteBuffer.wrap(bytes)).toString();
      if (text.indexOf('\0') >= 0) throw invalidText();
      return text;
    } catch (CharacterCodingException e) {
      throw invalidText();
    } catch (IOException e) {
      throw ProblemException.notFound("Document unavailable",
          "Check that the Markdown file still exists in this run's worktree and uses no hard or symbolic links.");
    }
  }

  private static ProblemException invalidPath() {
    return ProblemException.unprocessable("Invalid document path",
        "Choose a relative path to a Markdown file in this run's worktree.", "/path");
  }

  private static ProblemException invalidText() {
    return ProblemException.unprocessable("Unreadable document", "Choose a UTF-8 Markdown text file.", "/path");
  }

  private static byte[] readFile(Path file) throws IOException {
    if (NativeOs.isWindows()) return NativeOs.readWindowsDocument(file, MAX_BYTES);
    ProcessBuilder reader = new ProcessBuilder("/usr/bin/perl", "-T", "-e", POSIX_READ, "--", file.toString(),
        Integer.toString(MAX_BYTES + 1)).directory(file.getRoot().toFile()).redirectError(ProcessBuilder.Redirect.DISCARD);
    reader.environment().clear();
    Process child;
    try {
      child = reader.start();
    } catch (IOException e) {
      throw ProblemException.conflict("Document reader unavailable", "Check that system Perl is installed at /usr/bin/perl.");
    }
    var finished = child.onExit().orTimeout(5, TimeUnit.SECONDS);
    finished.exceptionally(failure -> { child.destroyForcibly(); return null; });
    try (var output = child.getInputStream()) {
      child.getOutputStream().close();
      byte[] bytes = output.readNBytes(MAX_BYTES + 1);
      if (finished.join().exitValue() != 0) throw new IOException("Document unavailable");
      return bytes;
    } catch (CompletionException e) {
      throw ProblemException.conflict("Document read timed out", "Try opening the Markdown file again.");
    } finally {
      if (child.isAlive()) child.destroyForcibly();
    }
  }
}
