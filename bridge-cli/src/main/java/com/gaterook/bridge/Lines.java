package com.gaterook.bridge;

import java.io.IOException;
import java.io.InputStream;
import java.util.Arrays;

/**
 * The lines of a stream as bytes, never more than {@code max} of one: a line that goes on is cut there and the rest of
 * it skipped, so neither the client (stdin) nor a server (an answer's event stream) can make the bridge hold more than
 * it chose to, which {@code BufferedReader.readLine} would. A line ends with {@code \n}, {@code \r\n} or {@code \r},
 * as it does there, and the last one may end with the stream.
 */
final class Lines {

  /** Asked before a line's buffer grows to {@code bytes}: it may wait until there is room for them, or refuse. */
  interface Room {
    void needs(int bytes) throws IOException;
  }

  private static final int START = 256;
  /** A buffer up to this size is kept for the next line; a larger one is left to the collector. */
  private static final int KEPT = 8192;

  private final InputStream in;
  private final int max;
  private final Room room;
  private final byte[] chunk = new byte[8192];
  private int from;
  private int to;
  private boolean afterCr;
  private byte[] line;
  private int length;
  private boolean cut;

  Lines(InputStream in, int max) {
    this(in, max, bytes -> { });
  }

  Lines(InputStream in, int max, Room room) {
    this.in = in;
    this.max = max;
    this.room = room;
  }

  /**
   * Reads the next line; {@code false} at the end of the stream. The line is {@link #bytes} up to {@link #length},
   * without its end, until the next call.
   */
  boolean next() throws IOException {
    if (line == null || line.length > KEPT) {
      line = new byte[START];
    }
    length = 0;
    cut = false;
    boolean any = false;
    while (true) {
      if (from == to) {
        int n = in.read(chunk, 0, chunk.length);
        if (n < 0) {
          return any;
        }
        from = 0;
        to = n;
      }
      if (afterCr && from < to) {
        afterCr = false;
        if (chunk[from] == '\n') {
          from++;
          continue;
        }
      }
      int end = from;
      while (end < to && chunk[end] != '\n' && chunk[end] != '\r') {
        end++;
      }
      int keep = Math.min(end - from, max - length);
      if (length + keep > line.length) {
        int capacity = (int) Math.min(max, Math.max(length + keep, line.length * 2L));
        room.needs(capacity);
        line = Arrays.copyOf(line, capacity);
      }
      System.arraycopy(chunk, from, line, length, keep);
      length += keep;
      cut |= end - from > keep;
      any |= end > from;
      from = end;
      if (from < to) {
        afterCr = chunk[from++] == '\r';
        return true;
      }
    }
  }

  /** The buffer of the line {@link #next} read: the line is its first {@link #length} bytes. */
  byte[] bytes() {
    return line;
  }

  int length() {
    return length;
  }

  /** Whether that line was longer than {@code max}: what is here is its start. */
  boolean cut() {
    return cut;
  }

  /** The line in an array of its own. */
  byte[] copy() {
    return Arrays.copyOf(line, length);
  }

  /** Hands the line's buffer over to the caller, who keeps it beyond the next call; nothing is copied. */
  byte[] take() {
    byte[] taken = line;
    line = null;
    return taken;
  }
}
