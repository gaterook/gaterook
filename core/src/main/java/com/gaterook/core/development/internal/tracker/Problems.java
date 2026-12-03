package com.gaterook.core.development.internal.tracker;

import com.gaterook.core.platform.ProblemException;

/** A tracker's refusal as the answer the person gets: 404 for what isn't there, 422 for what to fix, 409 for what to retry. */
public final class Problems {

  private Problems() {}

  public static ProblemException of(TrackerException e) {
    return of(e, null);
  }

  /** @param credentialField the JSON pointer of the field a refused sign-in belongs to */
  public static ProblemException of(TrackerException e, String credentialField) {
    return switch (e.kind()) {
      case NOT_FOUND -> ProblemException.notFound("Not found in the tracker", e.getMessage());
      case REJECTED -> ProblemException.unprocessable("Sign-in refused", e.getMessage(), credentialField);
      case INVALID -> ProblemException.unprocessable("The tracker refused this", e.getMessage(), null);
      case BLOCKED -> ProblemException.unprocessable("Address refused", e.getMessage(), "/baseUrl");
      case UNAVAILABLE -> ProblemException.conflict("The tracker can't be reached", e.getMessage());
      case LIMITED -> ProblemException.conflict("The tracker's rate limit", e.getMessage());
      case MOVED -> ProblemException.conflict("The tracker has moved", e.getMessage());
      case UNCERTAIN -> ProblemException.conflict("Outcome unknown", e.getMessage());
    };
  }
}
