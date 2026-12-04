package com.gaterook.core.teams;

import java.util.List;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.function.Function;
import mockwebserver3.Dispatcher;
import mockwebserver3.MockResponse;
import mockwebserver3.RecordedRequest;

/**
 * A Team Service that doesn't follow the protocol, for the review tests: it answers the routes a test names with
 * what the test makes, and leaves every other route to the fake service of {@link TeamWorld}.
 */
final class ReviewServiceTap {

  private final List<Function<RecordedRequest, MockResponse>> taps = new CopyOnWriteArrayList<>();

  ReviewServiceTap(TeamWorld world) {
    Dispatcher inner = world.service.getDispatcher();
    world.service.setDispatcher(new Dispatcher() {
      @Override
      public MockResponse dispatch(RecordedRequest r) throws InterruptedException {
        for (Function<RecordedRequest, MockResponse> tap : taps) {
          MockResponse answer = tap.apply(r);
          if (answer != null) {
            return answer;
          }
        }
        return inner.dispatch(r);
      }
    });
  }

  /** From now on {@code tap} answers the requests it returns an answer for; {@code null} leaves one to the fake. */
  void on(Function<RecordedRequest, MockResponse> tap) {
    taps.add(tap);
  }

  /** The service follows the protocol again. */
  void clear() {
    taps.clear();
  }

  /** Whether {@code r} is {@code method} on exactly {@code target}. */
  static boolean is(RecordedRequest r, String method, String target) {
    return method.equals(r.getMethod()) && target.equals(r.getTarget());
  }
}
