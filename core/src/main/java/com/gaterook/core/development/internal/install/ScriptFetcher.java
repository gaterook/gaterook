package com.gaterook.core.development.internal.install;

import java.util.List;

/**
 * Downloads an installer script. A seam: the real one goes through the egress guard ({@link GuardedScriptFetcher});
 * tests give it bytes and redirect chains.
 */
public interface ScriptFetcher {

  /** What was downloaded and the addresses it was fetched from, the first one the method's own. */
  record Fetched(byte[] bytes, List<String> urls) {}

  /** Why a script can't be fetched; the message is for the person. */
  final class FetchException extends Exception {
    private static final long serialVersionUID = 1L;

    public FetchException(String message) {
      super(message);
    }

    public FetchException(String message, Throwable cause) {
      super(message, cause);
    }
  }

  Fetched fetch(InstallCatalog.Method method) throws FetchException;
}
