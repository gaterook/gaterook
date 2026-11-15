package com.gaterook.core.connectors.plugins;

import static org.assertj.core.api.Assertions.assertThat;

import java.io.ByteArrayInputStream;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Clock;
import java.util.ArrayList;
import java.util.List;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

/**
 * The log of a plugin and its host (report 16 §5, review 2026-10-27): what a plugin writes can be anything, of any
 * size. The core read the host's stderr with {@code readLine()}, so a plugin printing one endless line grew a buffer
 * until the core ran out of memory; only a bounded start of a line is read now, masked whole and then kept in part,
 * so that no secret is cut before the masker has seen all of it.
 */
class PluginLogTest {

  @TempDir
  Path tmp;

  private record Piece(int length, boolean cut) {}

  @Test
  void ofAnEndlessLineOnlyTheStartIsHandedOn() throws Exception {
    long total = 10L * 1024 * 1024;
    InputStream endless = new InputStream() {
      long left = total;

      @Override
      public int read() {
        return left-- > 0 ? 'x' : -1;
      }
    };
    List<Piece> pieces = new ArrayList<>();
    PluginLog.lines(endless, PluginLog.MAX_READ, (line, cut) -> pieces.add(new Piece(line.length(), cut)));
    assertThat(pieces).containsExactly(new Piece(PluginLog.MAX_READ, true));
  }

  @Test
  void theRestOfALongLineIsReadPastAndTheNextLineIsWhole() throws Exception {
    String text = "a".repeat(100) + "\n" + "b".repeat(64) + "\n" + "c".repeat(65) + "tail\nnext";
    List<String> lines = new ArrayList<>();
    List<Boolean> cuts = new ArrayList<>();
    PluginLog.lines(new ByteArrayInputStream(text.getBytes(StandardCharsets.UTF_8)), 64, (line, cut) -> {
      lines.add(line);
      cuts.add(cut);
    });
    assertThat(lines).containsExactly("a".repeat(64), "b".repeat(64), "c".repeat(64), "next");
    assertThat(cuts).as("a line of exactly the limit is whole").containsExactly(true, false, true, false);
  }

  @Test
  void linesAreSplitAtLineBreaks() throws Exception {
    List<String> lines = new ArrayList<>();
    PluginLog.lines(new ByteArrayInputStream("one\r\ntwo\nthree".getBytes(StandardCharsets.UTF_8)), 64,
        (line, cut) -> lines.add(line));
    assertThat(lines).containsExactly("one", "two", "three");
  }

  @Test
  void aHugeLineIsMaskedAndKeptOnlyInPart() throws Exception {
    Path file = tmp.resolve("plugin.log");
    try (PluginLog log = new PluginLog(file, Clock.systemUTC())) {
      log.taint("cnry-plugin-log-secret");
      log.stderr("token cnry-plugin-log-secret " + "x".repeat(2_000_000) + " cnry-plugin-log-secret");
      String written = Files.readString(file);
      assertThat(written).doesNotContain("cnry-plugin-log-secret").contains("token ‹masked›");
      assertThat(written.length()).isLessThan(PluginLog.MAX_LINE + 200);
    }
  }

  /**
   * A handed-out value that lies across the end of what is read of a line: neither its start nor its end may reach
   * the log. In pieces without overlap, the second piece began with the value's end, which no masker pass saw whole.
   */
  @Test
  void aValueAcrossTheEndOfWhatIsReadNeverReachesTheLog() throws Exception {
    String secret = "cnryA-edge-secret-0042-Zq";
    for (int before : new int[] {1, 6, 12, secret.length() - 1}) {
      Path file = tmp.resolve("across-" + before + ".log");
      try (PluginLog log = new PluginLog(file, Clock.systemUTC())) {
        log.taint(secret);
        String line = "x".repeat(PluginLog.MAX_READ - before) + secret + " after " + "y".repeat(40_000) + "\nnext\n";
        PluginLog.lines(new ByteArrayInputStream(line.getBytes(StandardCharsets.UTF_8)), PluginLog.MAX_READ,
            log::stderr);
        String written = Files.readString(file);
        assertThat(written).as("%d characters before the end", before).contains("[stderr] next");
        for (int at = 0; at + 5 <= secret.length(); at++) {
          assertThat(written).as("%d characters before the end", before).doesNotContain(secret.substring(at, at + 5));
        }
      }
    }
  }

  /**
   * The same when masking leaves less of the line than is kept, so that the end of what was read is inside the kept
   * part: the few characters of a value before that end are too few for the masker's cut mark, and are dropped.
   */
  @Test
  void theEndOfWhatWasReadIsNeverKeptWhenTheLineWentOn() throws Exception {
    String blob = "cnryB-" + "Blob0".repeat(2_800);
    String secret = "cnryC-edge-secret-0042-Zq";
    Path file = tmp.resolve("edge.log");
    try (PluginLog log = new PluginLog(file, Clock.systemUTC())) {
      log.taint(blob);
      log.taint(secret);
      String start = "start " + blob + " ";
      String line = start + "x".repeat(PluginLog.MAX_READ - start.length() - 6) + secret + " after\n";
      PluginLog.lines(new ByteArrayInputStream(line.getBytes(StandardCharsets.UTF_8)), PluginLog.MAX_READ,
          log::stderr);
      String written = Files.readString(file);
      assertThat(written).contains("[stderr] ").doesNotContain("cnryC").doesNotContain("edge-secret")
          .doesNotContain("Blob0");
    }
  }

  /**
   * A stdout line that isn't a frame reaches the log as the peer cut it, to 200 characters and before any masking:
   * the start of a value that the cut fell into is not kept, and a shorter line is masked and kept whole.
   */
  @Test
  void aStrayStdoutLineCutByThePeerKeepsNoStartOfAValue() throws Exception {
    String secret = "cnryS-stray-secret-0042";
    Path file = tmp.resolve("stray.log");
    try (PluginLog log = new PluginLog(file, Clock.systemUTC())) {
      log.taint(secret);
      String banner = "native banner ";
      for (int before : new int[] {4, 6, 12}) {
        log.stray(banner + "x".repeat(PluginLog.STRAY_CHARS - banner.length() - before) + secret.substring(0, before));
      }
      log.stray("short line with " + secret);
      String written = Files.readString(file);
      assertThat(written).contains("[stderr] stdout(non-JSON): native banner xxx",
          "[stderr] stdout(non-JSON): short line with ‹masked›\n").doesNotContain("cnry");
    }
  }

  /**
   * What is kept of a long line doesn't depend on its script. The end of a cut read is never kept, but that end is
   * short enough to leave a whole kept line of characters that take three bytes each.
   */
  @Test
  void aLongLineKeepsAsMuchInAnyScript() throws Exception {
    Path file = tmp.resolve("script.log");
    try (PluginLog log = new PluginLog(file, Clock.systemUTC())) {
      String line = "語".repeat(20_000) + "\n";
      PluginLog.lines(new ByteArrayInputStream(line.getBytes(StandardCharsets.UTF_8)), PluginLog.MAX_READ,
          log::stderr);
      assertThat(Files.readString(file))
          .contains("[stderr] " + "語".repeat(PluginLog.MAX_LINE - "[stderr] ".length()) + "…\n");
    }
  }

  /**
   * The taint goes before the pattern rules: a rule that masks the middle of a handed-out value (here its
   * {@code password=…} part) would otherwise leave the two ends of that value readable.
   */
  @Test
  void aHandedOutValueIsMaskedWholeWhereARuleWouldMaskOnlyItsMiddle() throws Exception {
    String secret = "cnryL-7Q2x password=cnryM-7Q2x cnryR-7Q2x";
    Path file = tmp.resolve("order.log");
    try (PluginLog log = new PluginLog(file, Clock.systemUTC())) {
      log.taint(secret);
      log.stderr("echo " + secret + " done");
      log.line("plugin.Db", "info", "connected with " + secret);
      String written = Files.readString(file);
      assertThat(written).contains("[stderr] echo ‹masked› done", "[info] plugin.Db connected with ‹masked›")
          .doesNotContain("cnryL-7Q2x").doesNotContain("cnryM-7Q2x").doesNotContain("cnryR-7Q2x");
    }
  }
}
