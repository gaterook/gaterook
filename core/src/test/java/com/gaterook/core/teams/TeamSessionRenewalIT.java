package com.gaterook.core.teams;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.gaterook.core.teams.internal.TeamAccounts;
import com.gaterook.core.teams.internal.TeamServiceClient;
import java.time.Clock;
import java.time.Duration;
import java.util.ArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.jupiter.api.Test;
import org.springframework.test.util.ReflectionTestUtils;

class TeamSessionRenewalIT {
  @Test
  void concurrentRequestsShareVerificationAndCachedProofsRetrySilentlyWithoutExtendingAccess() throws Exception {
    try (var world = new TeamWorld(); var core = world.start("renew-cached"); var calls = Executors.newVirtualThreadPerTaskExecutor()) {
      world.signIn(core, "alice");
      var accounts = core.bean(TeamAccounts.class);
      var attempts = new AtomicInteger();
      var businessCalls = new AtomicInteger();
      var tap = new ReviewServiceTap(world);
      tap.on(r -> {
        if (ReviewServiceTap.is(r, "GET", "/v1/me")) businessCalls.incrementAndGet();
        if (!ReviewServiceTap.is(r, "POST", "/v1/auth/revalidations")) return null;
        attempts.incrementAndGet();
        return FakeOrgLogs.problem(401, "stale", "The ID token is not fresh");
      });
      world.revalidationRequired.set(true);
      var start = new CountDownLatch(1);
      var requests = new ArrayList<Future<String>>();
      for (int i = 0; i < 8; i++) {
        requests.add(calls.submit(() -> {
          start.await(5, TimeUnit.SECONDS);
          try {
            accounts.call("GET", "/v1/me", null);
            return "unexpected success";
          } catch (TeamServiceClient.Failure denied) {
            return denied.code();
          }
        }));
      }
      start.countDown();
      for (var request : requests) assertThat(request.get(10, TimeUnit.SECONDS)).isEqualTo("revalidation-pending");
      int firstWave = businessCalls.get();
      assertThat(firstWave).isBetween(1, 8);
      for (int i = 0; i < 8; i++) {
        assertThatThrownBy(() -> accounts.call("GET", "/v1/me", null)).isInstanceOf(TeamServiceClient.Failure.class);
      }
      assertThat(businessCalls.get()).isEqualTo(firstWave);
      assertThat(attempts.get()).isOne();
      assertThat(accounts.current().orElseThrow().state()).isEqualTo("signed-in");
      assertThat(accounts.mayServe()).isFalse();

      tap.clear();
      ReflectionTestUtils.setField(accounts, "clock", Clock.offset(Clock.systemUTC(), Duration.ofMinutes(2)));
      accounts.call("GET", "/v1/me", null);
      assertThat(world.revalidations.get()).isOne();
      assertThat(accounts.mayServe()).isTrue();
    }
  }

  @Test
  void signingOutAfterRestartRevokesTheOldServiceSessionWhenAnotherAccountSignsIn() throws Exception {
    try (var world = new TeamWorld(); var core = world.start("sign-out-restart"); var work = Executors.newVirtualThreadPerTaskExecutor()) {
      world.signIn(core, "alice");
      var previous = core.bean(TeamAccounts.class).current().orElseThrow();
      var home = core.home();
      core.close();
      try (var reopened = world.reopen(home)) {
        var accounts = reopened.bean(TeamAccounts.class);
        var reached = new CountDownLatch(1);
        var release = new CountDownLatch(1);
        var deleted = new AtomicInteger();
        var tap = new ReviewServiceTap(world);
        tap.on(r -> {
          if (ReviewServiceTap.is(r, "DELETE", "/v1/auth/sessions/current")) {
            var proof = com.gaterook.teams.protocol.Dpop.verify(r.getHeaders().get("DPoP"), "DELETE",
                java.net.URI.create(r.getUrl().toString()), r.getHeaders().get("Authorization").substring(5), null, java.time.Instant.now());
            if (previous.deviceId().equals(proof.jkt())) deleted.incrementAndGet();
          }
          if (!ReviewServiceTap.is(r, "POST", "/v1/auth/tokens")) return null;
          reached.countDown();
          try {
            if (!release.await(15, TimeUnit.SECONDS)) throw new IllegalStateException("The old refresh was not released");
          } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new IllegalStateException(e);
          }
          return null;
        });
        ReflectionTestUtils.setField(accounts, "accessToken", null);
        var old = work.submit(() -> accounts.signOut(true));
        try {
          assertThat(reached.await(10, TimeUnit.SECONDS)).isTrue();
          assertThat(accounts.current()).isEmpty();
          world.signIn(reopened, "bob");
        } finally {
          release.countDown();
        }
        old.get(10, TimeUnit.SECONDS);
        assertThat(deleted.get()).isOne();
        assertThat(accounts.current().orElseThrow().accountKey()).isEqualTo("test:bob");
        assertThat(accounts.mayServe()).isTrue();
      }
    }
  }

  @Test
  void aRefusedRefreshEndsDeviceAccessAcrossRestartButATemporaryFailureCanRetry() throws Exception {
    try (var world = new TeamWorld(); var core = world.start("renew-refused")) {
      world.signIn(core, "alice");
      var accounts = core.bean(TeamAccounts.class);
      ReflectionTestUtils.setField(accounts, "accessToken", null);
      var tap = new ReviewServiceTap(world);
      tap.on(r -> ReviewServiceTap.is(r, "POST", "/v1/auth/tokens")
          ? FakeOrgLogs.problem(503, "unavailable", "Retry later") : null);
      assertThatThrownBy(() -> accounts.call("GET", "/v1/me", null)).isInstanceOf(TeamServiceClient.Failure.class);
      assertThat(accounts.active()).isTrue();
      tap.clear();
      tap.on(r -> ReviewServiceTap.is(r, "POST", "/v1/auth/tokens")
          ? FakeOrgLogs.problem(401, "session-revoked", "The session has ended") : null);
      assertThatThrownBy(() -> accounts.call("GET", "/v1/me", null)).isInstanceOf(TeamServiceClient.Failure.class);
      assertThat(accounts.active()).isFalse();
      var home = core.home();
      core.close();
      try (var restarted = world.reopen(home)) {
        var persisted = restarted.bean(TeamAccounts.class);
        assertThat(persisted.current().orElseThrow().state()).isEqualTo("session-ended");
        assertThat(persisted.mayServe()).isFalse();
      }
    }
  }

  @Test
  void aVerifiedIdentityChangeEndsDeviceAccessAcrossRestart() throws Exception {
    try (var world = new TeamWorld(); var core = world.start("renew-changed")) {
      world.signIn(core, "alice");
      var accounts = core.bean(TeamAccounts.class);
      var tap = new ReviewServiceTap(world);
      tap.on(r -> ReviewServiceTap.is(r, "POST", "/v1/auth/revalidations")
          ? FakeOrgLogs.problem(403, "wrong-account", "Identity changed") : null);
      world.revalidationRequired.set(true);
      assertThatThrownBy(() -> accounts.call("GET", "/v1/me", null)).isInstanceOf(TeamServiceClient.Failure.class);
      assertThat(accounts.active()).isFalse();
      assertThat(accounts.mayServe()).isFalse();
      var home = core.home();
      core.close();
      try (var restarted = world.reopen(home)) {
        var persisted = restarted.bean(TeamAccounts.class);
        assertThat(persisted.current().orElseThrow().state()).isEqualTo("session-ended");
        assertThat(persisted.mayServe()).isFalse();
      }
    }
  }

  @Test
  void aProviderWithdrawalEndsAccessEvenWhenTheCachedServiceDeadlineIsLater() throws Exception {
    try (var world = new TeamWorld(); var core = world.start("renew-withdrawn")) {
      world.signIn(core, "alice");
      var accounts = core.bean(TeamAccounts.class);
      var original = world.idp.getDispatcher();
      world.idp.setDispatcher(new mockwebserver3.Dispatcher() {
        @Override public mockwebserver3.MockResponse dispatch(mockwebserver3.RecordedRequest r) throws InterruptedException {
          if ("/token".equals(r.getTarget())) {
            return TeamWorld.json(400, com.gaterook.teams.protocol.TeamsJson.object().put("error", "invalid_grant"));
          }
          return original.dispatch(r);
        }
      });
      world.revalidationRequired.set(true);
      assertThatThrownBy(() -> accounts.call("GET", "/v1/me", null)).isInstanceOf(TeamServiceClient.Failure.class);
      assertThat(accounts.current().orElseThrow().state()).isEqualTo("session-ended");
      assertThat(accounts.active()).isFalse();
      assertThat(accounts.mayServe()).isFalse();
    }
  }

  @Test
  void aLateRevalidationCannotEndOrExtendAReplacementSignIn() throws Exception {
    try (var world = new TeamWorld(); var core = world.start("renew-switch"); var work = Executors.newVirtualThreadPerTaskExecutor()) {
      world.signIn(core, "alice");
      var accounts = core.bean(TeamAccounts.class);
      var waiting = new CountDownLatch(1);
      var answer = new CountDownLatch(1);
      var tap = new ReviewServiceTap(world);
      tap.on(r -> {
        if (!ReviewServiceTap.is(r, "POST", "/v1/auth/revalidations")) return null;
        waiting.countDown();
        try {
          if (!answer.await(15, TimeUnit.SECONDS)) throw new IllegalStateException("The test provider was not released");
        } catch (InterruptedException e) {
          Thread.currentThread().interrupt();
          throw new IllegalStateException(e);
        }
        return FakeOrgLogs.problem(403, "wrong-account", "Identity changed");
      });
      world.revalidationRequired.set(true);
      var old = work.submit(() -> accounts.call("GET", "/v1/me", null));
      try {
        assertThat(waiting.await(10, TimeUnit.SECONDS)).isTrue();
        accounts.signOut(true);
        world.revalidationRequired.set(false);
        world.signIn(core, "bob");
      } finally {
        answer.countDown();
      }
      assertThatThrownBy(() -> old.get(10, TimeUnit.SECONDS)).hasCauseInstanceOf(TeamServiceClient.Failure.class);
      assertThat(accounts.current().orElseThrow().accountKey()).isEqualTo("test:bob");
      assertThat(accounts.active()).isTrue();
      assertThat(accounts.mayServe()).isTrue();
    }
  }

}
