package com.gaterook.core.secrets.store;

import java.io.IOException;
import java.net.http.HttpResponse;

/**
 * How much of a store's answer is read into memory. A store answers with a secret, a short list or an error: an
 * answer far beyond that comes from a broken server or from something that isn't the store, and it must fail the
 * request instead of growing the core's heap until the call's deadline.
 */
public final class StoreBody {

  private StoreBody() {}

  /**
   * Reads a response body into a byte array of at most {@code maxBytes}. A longer body fails the exchange with an
   * {@link IOException} that {@link #tooLarge} recognizes, and the rest of it is never read.
   */
  public static HttpResponse.BodyHandler<byte[]> upTo(int maxBytes) {
    return HttpResponse.BodyHandlers.limiting(HttpResponse.BodyHandlers.ofByteArray(), maxBytes);
  }

  /** Whether an exchange read with {@link #upTo} failed because its body was over the limit. */
  public static boolean tooLarge(Throwable failure) {
    // The JDK's limiting subscriber has no exception type of its own: its message is the only sign.
    for (Throwable t = failure; t != null; t = t.getCause() == t ? null : t.getCause()) {
      if (t instanceof IOException && String.valueOf(t.getMessage()).startsWith("body exceeds capacity")) {
        return true;
      }
    }
    return false;
  }
}
