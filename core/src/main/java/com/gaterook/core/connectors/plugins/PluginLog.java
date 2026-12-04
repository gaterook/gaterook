package com.gaterook.core.connectors.plugins;

import com.gaterook.core.platform.MaskPolicy;
import com.gaterook.core.platform.Masker;
import com.gaterook.core.platform.Taint;
import java.io.IOException;
import java.io.Writer;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.nio.file.StandardOpenOption;
import java.nio.file.attribute.PosixFilePermissions;
import java.time.Clock;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Deque;
import java.util.List;

/**
 * The log of one plugin and its host (report 16 §5): lines of the plugin's {@code log} notifications and the host's
 * stderr, each masked in the core with the secret rules and the taint of this process's calls, written to
 * {@code ~/.gaterook/logs/plugins/<id>.log} (0600, rotated at 5 MB, three kept). The last lines are kept in memory
 * for the UI when a host fails to start or crashes. A plugin that logs its own secret leaves none on disk.
 */
final class PluginLog implements AutoCloseable {

  static final long MAX_BYTES = 5L * 1024 * 1024;
  static final int KEEP = 3;
  static final int TAIL = 20;
  /** What of one line is read and masked; the rest of a longer one is dropped (a line is kept to 4,000). */
  static final int MAX_READ = 16 * 1024;
  /** What of one line is kept. */
  static final int MAX_LINE = 4_000;
  /** Ends what was read of a line that went on: the masker's cut mark, so it masks a value's start left before it. */
  private static final String CUT = Masker.CUT_MARK + "cut›";
  /**
   * What of the end of such a read is never kept: the start of a value the cut fell into lies there, and a password,
   * key or token is shorter than this. A full read still keeps {@link #MAX_LINE} characters in any script: its
   * 16,384 bytes are 5,461 characters or more. A read shorter than four times this loses its last quarter instead.
   */
  static final int EDGE = 1_024;
  /** What the peer keeps of a stdout line that isn't a frame ({@code JsonRpcPeer}): its cut, before the core masks. */
  static final int STRAY_CHARS = 200;

  private final Path file;
  private final Clock clock;
  private final Masker masker = Masker.standard();
  /** The values this process's calls handed out; masked out of every line, cleared when the host stops. */
  private final Taint taint = new Taint();
  private final Deque<String> tail = new ArrayDeque<>();
  private Writer out;
  private long size;

  PluginLog(Path file, Clock clock) {
    this.file = file;
    this.clock = clock;
  }

  /** Records a value a call handed out, so an echo of it is masked in this host's log too. */
  synchronized void taint(CharSequence value) {
    taint.add(value);
  }

  /** One line from the plugin's {@code log}, masked and kept. */
  synchronized void line(String logger, String level, String message) {
    append("", "[" + level + "] " + (logger == null ? "" : logger + " ") + (message == null ? "" : message), false);
  }

  /** One line of the host's stderr, masked and kept. */
  synchronized void stderr(String raw) {
    append("[stderr] ", raw, false);
  }

  /**
   * One line of the host's stderr as {@link #lines} hands it on, masked and kept.
   *
   * @param cut whether the line went on after {@code raw}, which is then only its start
   */
  synchronized void stderr(String raw, boolean cut) {
    append("[stderr] ", raw, cut);
  }

  /**
   * A line of the host's stdout that isn't a frame, as the peer hands it on: cut to {@value #STRAY_CHARS} characters
   * there, before anything masked it, so a line of that length is taken as one that went on.
   */
  synchronized void stray(String line) {
    append("[stderr] ", "stdout(non-JSON): " + line, line.length() >= STRAY_CHARS);
  }

  /** A note of the gateway itself in the log ("Started …", "Stopped after 15 min idle"). */
  synchronized void note(String text) {
    append("[gaterook] ", text, false);
  }

  /** The last lines, masked, for the UI. */
  synchronized List<String> tail() {
    return new ArrayList<>(tail);
  }

  /**
   * Splits {@code in} into lines, UTF-8 decoded, handing each to {@code line}; returns at the end of the stream. Of a
   * line longer than {@code max} bytes only the start is handed on, marked as cut ({@code true}): the rest of it is
   * read past and never held. One endless line so costs one buffer and one masking, and it is cut in one place only;
   * handing it on in pieces would cut a value in it wherever a piece ends, and no piece would show the masker the
   * whole value.
   */
  static void lines(java.io.InputStream in, int max, java.util.function.BiConsumer<String, Boolean> line)
      throws java.io.IOException {
    byte[] buffer = new byte[max];
    int length = 0;
    boolean past = false;
    int b;
    while ((b = in.read()) >= 0) {
      if (b == '\n') {
        if (!past) {
          line.accept(decode(buffer, length), false);
        }
        length = 0;
        past = false;
      } else if (!past) {
        if (length == max) {
          line.accept(decode(buffer, length), true);
          past = true;
        } else {
          buffer[length++] = (byte) b;
        }
      }
    }
    if (!past && length > 0) {
      line.accept(decode(buffer, length), false);
    }
  }

  private static String decode(byte[] bytes, int length) {
    int end = length > 0 && bytes[length - 1] == '\r' ? length - 1 : length;
    return new String(bytes, 0, end, StandardCharsets.UTF_8);
  }

  /**
   * Masks what was read of one line, then keeps its start: no value is cut before the masker has seen it whole. One
   * pass with the taint first: a pattern rule that ran before it and masked the middle of a handed-out value would
   * leave both ends of that value in the log.
   *
   * <p>Only up to {@link #MAX_READ} of a line is masked: a plugin's line can be megabytes, and masking it costs that
   * much. A value may lie across that end, or across the end of what the reader took ({@code cut}: {@link #lines},
   * {@link #stray}), so what was read then ends in the masker's cut mark, which masks the start of a handed-out value
   * before it, and its end is never kept ({@link #EDGE}): the start of any other secret the cut fell into is there.
   */
  private void append(String prefix, String read, boolean cut) {
    boolean wentOn = cut || read.length() > MAX_READ;
    String bounded = read.length() <= MAX_READ ? read : read.substring(0, MAX_READ);
    String text = masker.text(wentOn ? bounded + CUT : bounded, taint, MaskPolicy.SECRETS_ONLY).text();
    if (wentOn) {
      text = text.substring(0, Math.max(0, text.length() - Math.min(EDGE, bounded.length() / 4)));
    }
    String line = (prefix + text).replace('\n', ' ').replace('\r', ' ');
    if (wentOn || line.length() > MAX_LINE) {
      line = line.substring(0, Math.min(line.length(), MAX_LINE)) + "…";
    }
    tail.addLast(line);
    while (tail.size() > TAIL) {
      tail.removeFirst();
    }
    write(clock.instant() + " " + line + "\n");
  }

  private void write(String text) {
    try {
      if (out == null) {
        open();
      }
      byte[] bytes = text.getBytes(StandardCharsets.UTF_8);
      if (size + bytes.length > MAX_BYTES) {
        rotate();
      }
      out.write(text);
      out.flush();
      size += bytes.length;
    } catch (IOException e) {
      closeQuietly();
    }
  }

  private void open() throws IOException {
    Files.createDirectories(file.getParent());
    if (!Files.exists(file)) {
      Files.createFile(file);
      try {
        Files.setPosixFilePermissions(file, PosixFilePermissions.fromString("rw-------"));
      } catch (UnsupportedOperationException e) {
        // Windows: the folder's ACL protects it.
      }
    }
    size = Files.size(file);
    out = Files.newBufferedWriter(file, StandardCharsets.UTF_8, StandardOpenOption.APPEND);
  }

  private void rotate() throws IOException {
    closeQuietly();
    for (int i = KEEP - 1; i >= 1; i--) {
      Path from = i == 1 ? file : file.resolveSibling(file.getFileName() + "." + (i - 1));
      if (Files.exists(from)) {
        Files.move(from, file.resolveSibling(file.getFileName() + "." + i), StandardCopyOption.REPLACE_EXISTING);
      }
    }
    open();
  }

  private void closeQuietly() {
    if (out != null) {
      try {
        out.close();
      } catch (IOException e) {
        // Nothing to do.
      }
      out = null;
    }
  }

  @Override
  public synchronized void close() {
    closeQuietly();
    taint.clear();
  }
}
