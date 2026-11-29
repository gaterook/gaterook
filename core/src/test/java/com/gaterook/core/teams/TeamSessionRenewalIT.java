package com.gaterook.core.teams;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.gaterook.core.teams.internal.TeamAccounts;
import com.gaterook.core.teams.internal.TeamServiceClient;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.temporal.ChronoUnit;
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
      accounts.destroy();
      var retryTimer = org.mockito.Mockito.mock(java.util.concurrent.ScheduledExecutorService.class);
      ReflectionTestUtils.setField(accounts, "timer", retryTimer);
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
      assertThat(core.bean(Teams.class).status().account().verificationPending()).isTrue();
      var retry = org.mockito.ArgumentCaptor.forClass(Runnable.class);
      org.mockito.Mockito.verify(retryTimer).schedule(retry.capture(), org.mockito.ArgumentMatchers.eq(60_000L),
          org.mockito.ArgumentMatchers.eq(TimeUnit.MILLISECONDS));

      tap.clear();
      ReflectionTestUtils.setField(accounts, "clock", Clock.offset(Clock.systemUTC(), Duration.ofMinutes(2)));
      retry.getValue().run();
      assertThat(world.revalidations.get()).isOne();
      assertThat(businessCalls.get()).isEqualTo(firstWave);
      assertThat(core.bean(Teams.class).status().account().verificationPending()).isFalse();
      assertThat(accounts.mayServe()).isTrue();
    }
  }

  @Test
  void aSecondRefusedFreshProofAsksForABrowserSignInInsteadOfRetryingForever() throws Exception {
    try (var world = new TeamWorld(); var core = world.start("renew-refused-proofs")) {
      world.signIn(core, "alice");
      var accounts = core.bean(TeamAccounts.class);
      accounts.destroy();
      var retryTimer = org.mockito.Mockito.mock(java.util.concurrent.ScheduledExecutorService.class);
      ReflectionTestUtils.setField(accounts, "timer", retryTimer);
      var attempts = new AtomicInteger();
      var tap = new ReviewServiceTap(world);
      // As the Team Service answered every Microsoft account until 2026-11-29, whose tokens Entra dates five minutes
      // back: each fresh token is refused as not fresh.
      tap.on(r -> {
        if (!ReviewServiceTap.is(r, "POST", "/v1/auth/revalidations")) return null;
        attempts.incrementAndGet();
        return FakeOrgLogs.problem(400, "stale", "The ID token is not fresh");
      });
      world.revalidationRequired.set(true);

      // The first refusal may be a provider's cached token: the session waits for one more try.
      assertThatThrownBy(() -> accounts.call("GET", "/v1/me", null)).isInstanceOfSatisfying(
          TeamServiceClient.Failure.class, f -> assertThat(f.code()).isEqualTo("revalidation-pending"));
      assertThat(core.bean(Teams.class).status().account().verificationPending()).isTrue();
      var retry = org.mockito.ArgumentCaptor.forClass(Runnable.class);
      org.mockito.Mockito.verify(retryTimer).schedule(retry.capture(), org.mockito.ArgumentMatchers.eq(60_000L),
          org.mockito.ArgumentMatchers.eq(TimeUnit.MILLISECONDS));

      // A second refusal won't pass by waiting: the person is asked to sign in again, and nothing retries silently.
      ReflectionTestUtils.setField(accounts, "clock", Clock.offset(Clock.systemUTC(), Duration.ofMinutes(2)));
      retry.getValue().run();
      assertThat(attempts.get()).isEqualTo(2);
      var account = core.bean(Teams.class).status().account();
      assertThat(account.state()).isEqualTo("revalidation-failed");
      assertThat(account.verificationPending()).isFalse();
      assertThat(accounts.mayServe()).isFalse();
      org.mockito.Mockito.verify(retryTimer, org.mockito.Mockito.times(1)).schedule(
          org.mockito.ArgumentMatchers.any(Runnable.class), org.mockito.ArgumentMatchers.anyLong(),
          org.mockito.ArgumentMatchers.any(TimeUnit.class));
      assertThatThrownBy(() -> accounts.call("GET", "/v1/me", null)).isInstanceOfSatisfying(
          TeamServiceClient.Failure.class, f -> assertThat(f.code()).isEqualTo("revalidation-required"));
      assertThat(attempts.get()).isEqualTo(2);

      // Signing in again in the browser starts a new session, and the next refusal counts from one again.
      ReflectionTestUtils.setField(accounts, "clock", Clock.systemUTC());
      world.revalidationRequired.set(false);
      assertThat(world.signIn(core, "alice").state()).isEqualTo("signed-in");
      assertThat(accounts.current().orElseThrow().state()).isEqualTo("signed-in");
      assertThat(accounts.call("GET", "/v1/me", null)).isNotNull();
      assertThat(accounts.mayServe()).isTrue();
      world.revalidationRequired.set(true);
      assertThatThrownBy(() -> accounts.call("GET", "/v1/me", null)).isInstanceOfSatisfying(
          TeamServiceClient.Failure.class, f -> assertThat(f.code()).isEqualTo("revalidation-pending"));
      assertThat(accounts.current().orElseThrow().state()).isEqualTo("signed-in");
      assertThat(attempts.get()).isEqualTo(3);
    }
  }

  @Test
  void legacyNoContentReadsTheVerifiedDeadlineFromADeviceBoundRotation() throws Exception {
    try (var world = new TeamWorld(); var core = world.start("renew-legacy")) {
      world.signIn(core, "alice");
      var accounts = core.bean(TeamAccounts.class);
      var checked = new AtomicInteger();
      var rotations = new AtomicInteger();
      var deadline = Instant.now().plusSeconds(240).truncatedTo(ChronoUnit.SECONDS);
      var delegate = world.service.getDispatcher();
      world.service.setDispatcher(new mockwebserver3.Dispatcher() {
        @Override public mockwebserver3.MockResponse dispatch(mockwebserver3.RecordedRequest r) throws InterruptedException {
          if (ReviewServiceTap.is(r, "POST", "/v1/auth/revalidations")) {
            int status = delegate.dispatch(r).getCode();
            if (status != 200) throw new AssertionError("Revalidation failed: " + status);
            checked.incrementAndGet();
            return new mockwebserver3.MockResponse.Builder().code(204).build();
          }
          if (ReviewServiceTap.is(r, "POST", "/v1/auth/tokens")) {
            rotations.incrementAndGet();
            var proof = com.gaterook.teams.protocol.Dpop.verify(r.getHeaders().get("DPoP"), "POST",
                java.net.URI.create(r.getUrl().toString()), null, null, Instant.now());
            assertThat(proof.jkt()).isEqualTo(accounts.key().id());
            var now = Instant.now();
            return TeamWorld.json(200, com.gaterook.teams.protocol.TeamsJson.object()
                .put("accessToken", "gts_renewed").put("accessExpiresAt", now.plusSeconds(600).toString())
                .put("refreshToken", "gtr_renewed").put("refreshExpiresAt", now.plus(Duration.ofDays(30)).toString())
                .put("revalidateBy", deadline.toString()));
          }
          return delegate.dispatch(r);
        }
      });
      world.revalidationRequired.set(true);
      accounts.call("GET", "/v1/me", null);
      assertThat(checked.get()).isOne();
      assertThat(rotations.get()).isOne();
      assertThat(accounts.current().orElseThrow().revalidateBy()).isEqualTo(deadline);
      assertThat(accounts.mayServe()).isTrue();
      assertThat(core.bean(Teams.class).status().account().verificationPending()).isFalse();
    }
  }

  @Test
  void anExpiredAccessTokenCanBeRotatedOnceWhileSubmittingFreshIdentityProof() throws Exception {
    try (var world = new TeamWorld(); var core = world.start("renew-access")) {
      world.signIn(core, "alice");
      var attempts = new AtomicInteger();
      var rotations = new AtomicInteger();
      var tap = new ReviewServiceTap(world);
      tap.on(r -> {
        if (ReviewServiceTap.is(r, "POST", "/v1/auth/tokens")) rotations.incrementAndGet();
        if (ReviewServiceTap.is(r, "POST", "/v1/auth/revalidations") && attempts.incrementAndGet() == 1) {
          return FakeOrgLogs.problem(401, "invalid-token", "The access token expired");
        }
        return null;
      });
      world.revalidationRequired.set(true);
      var accounts = core.bean(TeamAccounts.class);
      accounts.call("GET", "/v1/me", null);
      assertThat(attempts.get()).isEqualTo(2);
      assertThat(rotations.get()).isOne();
      assertThat(accounts.mayServe()).isTrue();
    }
  }

  @Test
  void anUnreadableRevalidationDeadlineKeepsTheAccountRestricted() throws Exception {
    try (var world = new TeamWorld(); var core = world.start("renew-missing-deadline")) {
      world.signIn(core, "alice");
      var tap = new ReviewServiceTap(world);
      tap.on(r -> ReviewServiceTap.is(r, "POST", "/v1/auth/revalidations")
          ? TeamWorld.json(200, com.gaterook.teams.protocol.TeamsJson.object().put("revalidateBy", "unreadable")) : null);
      world.revalidationRequired.set(true);
      var accounts = core.bean(TeamAccounts.class);
      assertThatThrownBy(() -> accounts.call("GET", "/v1/me", null))
          .isInstanceOfSatisfying(TeamServiceClient.Failure.class, f -> assertThat(f.code()).isEqualTo("revalidation-pending"));
      assertThat(accounts.mayServe()).isFalse();
      assertThat(core.bean(Teams.class).status().account().verificationPending()).isTrue();
      var deadline = accounts.current().orElseThrow().revalidateBy();
      var home = core.home();
      core.close();
      try (var reopened = world.reopen(home)) {
        // A service in its grace period can accept reads. Token rotation alone cannot restore local serving.
        world.revalidationRequired.set(false);
        var restarted = reopened.bean(TeamAccounts.class);
        restarted.call("GET", "/v1/me", null);
        assertThat(restarted.current().orElseThrow().revalidateBy()).isEqualTo(deadline);
        assertThat(restarted.mayServe()).isFalse();
      }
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
            if (reached.getCount() > 0) return FakeOrgLogs.problem(401, "invalid-token", "Expired access");
            if (previous.deviceId().equals(proof.jkt())) deleted.incrementAndGet();
          }
          // Startup may rotate before sign-out. Hold only the captured session's post-sign-out rotation.
          if (!ReviewServiceTap.is(r, "POST", "/v1/auth/tokens") || accounts.current().isPresent()) return null;
          reached.countDown();
          try {
            if (!release.await(15, TimeUnit.SECONDS)) throw new IllegalStateException("The old refresh was not released");
          } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new IllegalStateException(e);
          }
          return null;
        });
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
  void aRefreshWithoutIdentityProofKeepsItsRotationAndAsksForInteractiveSignIn() throws Exception {
    try (var world = new TeamWorld(); var core = world.start("renew-without-id-token")) {
      world.signIn(core, "alice");
      var home = core.home();
      var requests = new AtomicInteger();
      var usedRotation = new java.util.concurrent.atomic.AtomicBoolean();
      var original = world.idp.getDispatcher();
      world.idp.setDispatcher(new mockwebserver3.Dispatcher() {
        @Override public mockwebserver3.MockResponse dispatch(mockwebserver3.RecordedRequest r) throws InterruptedException {
          if ("/token".equals(r.getTarget())) {
            if (requests.incrementAndGet() > 1) {
              usedRotation.set(r.getBody().utf8().contains("refresh_token=rotated-fixture"));
            }
            return TeamWorld.json(200, com.gaterook.teams.protocol.TeamsJson.object()
                .put("access_token", "access-fixture").put("token_type", "Bearer").put("refresh_token", "rotated-fixture"));
          }
          return original.dispatch(r);
        }
      });
      world.revalidationRequired.set(true);
      var accounts = core.bean(TeamAccounts.class);
      assertThatThrownBy(() -> accounts.call("GET", "/v1/me", null)).isInstanceOfSatisfying(
          TeamServiceClient.Failure.class, failure -> assertThat(failure.code()).isEqualTo("revalidation-required"));
      assertThat(accounts.mayServe()).isFalse();
      var status = core.bean(Teams.class).status().account();
      assertThat(status.state()).isEqualTo("revalidation-failed");
      assertThat(status.verificationPending()).isFalse();
      assertThat(world.revalidations.get()).isZero();
      core.close();
      try (var reopened = world.reopen(home)) {
        assertThatThrownBy(() -> reopened.bean(TeamAccounts.class).call("GET", "/v1/me", null))
            .isInstanceOf(TeamServiceClient.Failure.class);
        assertThat(requests.get()).isEqualTo(2);
        assertThat(usedRotation.get()).isTrue();
        assertThat(reopened.bean(TeamAccounts.class).mayServe()).isFalse();
        assertThat(world.revalidations.get()).isZero();
      }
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
