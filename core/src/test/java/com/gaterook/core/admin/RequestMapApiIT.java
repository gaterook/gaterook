package com.gaterook.core.admin;

import static org.assertj.core.api.Assertions.assertThat;

import com.gaterook.connector.api.Classification;
import com.gaterook.connector.api.Env;
import com.gaterook.core.audit.AuditBackfill;
import com.gaterook.core.audit.AuditWriter;
import com.gaterook.core.platform.Caller;
import com.gaterook.core.platform.CanonicalJson;
import com.gaterook.core.platform.Ids;
import com.gaterook.core.platform.Ingress;
import com.gaterook.core.platform.LocalListener;
import com.gaterook.testfixtures.TestCore;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneOffset;
import java.time.temporal.ChronoUnit;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.JsonNodeFactory;
import tools.jackson.databind.node.ObjectNode;

/**
 * The contract of {@code GET /api/request-map} through MockMvc, over calls written with their real rows at fixed
 * times: one row per route (caller kind, client, person, endpoint, connection) with what each number counts, the
 * order, the period's bounds, the last hour by default, and the ranges it refuses. No row names a token or a grant of
 * this computer; only teammates are named.
 */
class RequestMapApiIT {

  private static final Instant NOW = Instant.now().truncatedTo(ChronoUnit.MILLIS);
  /** The hour whose routes are asserted: {@code [T0, T1)}, long before the default period. */
  private static final Instant T0 = NOW.minus(Duration.ofHours(6));
  private static final Instant T1 = T0.plus(Duration.ofHours(1));
  /** A call of the default period. */
  private static final Instant RECENT = NOW.minus(Duration.ofMinutes(10));

  // Two AI apps of this computer; codex has two tokens, whose names must not show or split its route.
  private static final Caller CLAUDE = new Caller(Caller.Kind.BRIDGE, "cg_claude", "claude-laptop", "claude-desktop",
      Ingress.LOCAL, "127.0.0.1");
  private static final Caller CODEX = new Caller(Caller.Kind.LOCAL_TOKEN, "tok_codex", "codex-laptop", "codex",
      Ingress.LOCAL, "127.0.0.1");
  private static final Caller CODEX_CI = new Caller(Caller.Kind.LOCAL_TOKEN, "tok_ci", "codex-ci", "codex",
      Ingress.LOCAL, "127.0.0.1");
  private static final Caller CLAUDE_AI = new Caller(Caller.Kind.OAUTH, "og_claude", "claude.ai", "claude-ai",
      Ingress.TUNNEL, "160.79.104.10");
  // Two tokens whose clients the audit can't name: one gave a name GateRook doesn't know, one gave none.
  private static final Caller UNKNOWN_APP = new Caller(Caller.Kind.LOCAL_TOKEN, "tok_tool", "internal-tool", "other",
      Ingress.LOCAL, "127.0.0.1");
  private static final Caller SCRIPT = new Caller(Caller.Kind.LOCAL_TOKEN, "tok_script", "nightly-script", null,
      Ingress.LOCAL, "127.0.0.1");
  // Two teammates, as remote access names them: the grant is the principal, the label is the person.
  private static final Caller ADA = new Caller(Caller.Kind.TEAM_PEER, "tg_ada", "Ada Lovelace", "teammate",
      Ingress.TEAM_PEER, "peer");
  private static final Caller GRACE = new Caller(Caller.Kind.TEAM_PEER, "tg_grace", "grace@example.test", "teammate",
      Ingress.TEAM_PEER, "peer");

  private static TestCore core;
  private static AdminMvc api;

  @BeforeAll
  static void start() {
    core = TestCore.start("request-map", "--gateway.backup.catch-up-delay=1h");
    api = new AdminMvc(core.context(), core.bean(LocalListener.class).port());

    List<AuditBackfill.PastCall> past = new ArrayList<>();
    // Before the hour: a route seen only then, and a denial one millisecond early on a route of the hour.
    past.add(ran(call(CLAUDE, "dev", "sql_query", "archive"), T0.minus(Duration.ofMinutes(10)),
        AuditWriter.Verdict.ALLOWED));
    past.add(ended(call(CODEX, "dev", "redis_set", "cache"), T0.minusMillis(1), AuditWriter.Verdict.DENIED));
    // A call that crosses the start of the hour: received before it, failed inside it.
    past.add(new AuditBackfill.PastCall(call(CLAUDE, "dev", "sql_query", "warehouse"), List.of(
        AuditBackfill.PastRow.received(T0.minusSeconds(30), received(AuditWriter.Verdict.ALLOWED, null)),
        AuditBackfill.PastRow.completed(T0.plusSeconds(30), completed(AuditWriter.Verdict.ERROR, null)))));

    // Claude on dev-db: two reads (the first at the very start of the hour) and a change that waited and was approved.
    past.add(ran(call(CLAUDE, "dev", "sql_query", "dev-db"), T0, AuditWriter.Verdict.ALLOWED));
    past.add(ran(call(CLAUDE, "dev", "sql_query", "dev-db"), minute(5), AuditWriter.Verdict.ALLOWED));
    past.add(held(call(CLAUDE, "dev", "sql_execute", "dev-db"), minute(10), minute(12),
        AuditWriter.Verdict.APPROVED, AuditWriter.Verdict.APPROVED));
    // Codex on another connection: a read that failed, a denied change, and a read with its second token.
    past.add(ran(call(CODEX, "dev", "redis_get", "cache"), minute(20), AuditWriter.Verdict.ERROR));
    past.add(ended(call(CODEX, "dev", "redis_set", "cache"), minute(21), AuditWriter.Verdict.DENIED));
    past.add(ran(call(CODEX_CI, "dev", "redis_get", "cache"), minute(22), AuditWriter.Verdict.ALLOWED));
    // One of the gateway's own tools: no connection.
    past.add(ran(call(CLAUDE, "dev", "list_connections", null), minute(30), AuditWriter.Verdict.ALLOWED));
    // Clients without a known family, with and without a name of their own: one route, "other".
    past.add(ran(call(UNKNOWN_APP, "dev", "sql_query", "dev-db"), minute(33), AuditWriter.Verdict.ALLOWED));
    past.add(ran(call(SCRIPT, "dev", "sql_query", "dev-db"), minute(34), AuditWriter.Verdict.ALLOWED));
    // Teammates on the same endpoint and connection: Ada read and had a change rejected, Grace read twice.
    past.add(ran(call(ADA, "dev", "sql_query", "dev-db"), minute(40), AuditWriter.Verdict.ALLOWED));
    past.add(held(call(ADA, "dev", "sql_execute", "dev-db"), minute(41), minute(43), AuditWriter.Verdict.REJECTED,
        null));
    past.add(ran(call(GRACE, "dev", "sql_query", "dev-db"), minute(45), AuditWriter.Verdict.ALLOWED));
    past.add(ran(call(GRACE, "dev", "sql_query", "dev-db"), minute(46), AuditWriter.Verdict.ALLOWED));
    // Codex on prod, every other way a call ends: expired while waiting, failed before a decision, approved and then
    // refused by the gateway, still waiting, and a denial in the last millisecond of the hour.
    past.add(held(call(CODEX, "incident-prod", "sql_execute", "prod-db"), minute(50), minute(55),
        AuditWriter.Verdict.EXPIRED, null));
    past.add(ended(call(CODEX, "incident-prod", "sql_execute", "prod-db"), minute(51), AuditWriter.Verdict.ERROR));
    past.add(held(call(CODEX, "incident-prod", "sql_execute", "prod-db"), minute(52), minute(53),
        AuditWriter.Verdict.APPROVED, AuditWriter.Verdict.REJECTED));
    past.add(held(call(CODEX, "incident-prod", "sql_execute", "prod-db"), minute(56), null, null, null));
    past.add(ended(call(CODEX, "incident-prod", "sql_execute", "prod-db"), T1.minusMillis(1),
        AuditWriter.Verdict.DENIED));

    // The end of the hour is not part of it.
    past.add(ended(call(CODEX, "dev", "redis_set", "cache"), T1, AuditWriter.Verdict.DENIED));
    // Ten minutes ago: the default period's only call.
    past.add(ran(call(CLAUDE_AI, "dev", "sql_query", "dev-db"), RECENT, AuditWriter.Verdict.ALLOWED));
    core.bean(AuditBackfill.class).write(past);
  }

  @AfterAll
  static void stop() {
    if (core != null) {
      core.close();
    }
  }

  @Test
  void aPeriodAnswersOneRowPerRouteWithItsCountsBusiestFirst() {
    JsonNode map = api.ok("/api/request-map?" + range(T0, T1));
    assertThat(map.properties()).extracting(Map.Entry::getKey).containsExactlyInAnyOrder("from", "to", "routes");
    assertThat(Instant.parse(map.path("from").asString())).isEqualTo(T0);
    assertThat(Instant.parse(map.path("to").asString())).isEqualTo(T1);

    // caller client person endpoint connection calls/held/refused/failed lastAt
    assertThat(lines(map)).containsExactly(
        line("app codex null incident-prod prod-db", "5/3/3/1", T1.minusMillis(1)),
        line("app claude-desktop null dev dev-db", "3/1/0/0", minute(12).plusMillis(100)),
        line("app codex null dev cache", "3/0/1/1", minute(22).plusMillis(100)),
        line("app other null dev dev-db", "2/0/0/0", minute(34).plusMillis(100)),
        line("teammate teammate Ada Lovelace dev dev-db", "2/1/1/0", minute(43)),
        line("teammate teammate grace@example.test dev dev-db", "2/0/0/0", minute(46).plusMillis(100)),
        line("app claude-desktop null dev null", "1/0/0/0", minute(30).plusMillis(100)),
        // Received before the hour, so no call of it; its error is the hour's.
        line("app claude-desktop null dev warehouse", "0/0/0/1", T0.plusSeconds(30)));

    JsonNode own = map.path("routes").get(6);
    assertThat(own.properties()).extracting(Map.Entry::getKey).containsExactlyInAnyOrder("caller", "client", "person",
        "endpoint", "connection", "calls", "held", "refused", "failed", "lastAt");
    assertThat(own.path("person").isNull()).as("an app has no person").isTrue();
    assertThat(own.path("connection").isNull()).as("the gateway's own tool reaches no connection").isTrue();
    assertThat(map.toString()).as("the names of this computer's tokens and grants stay out")
        .doesNotContain("claude-laptop", "codex-laptop", "codex-ci", "internal-tool", "nightly-script");
  }

  @Test
  void aCallCountsOnlyInAPeriodThatHoldsItsRows() {
    // One millisecond wider on each side: the denials just outside the hour join codex's route.
    assertThat(lines(api.ok("/api/request-map?" + range(T0.minusMillis(1), T1.plusMillis(1)))))
        .contains(line("app codex null dev cache", "5/0/3/1", T1))
        .noneMatch(route -> route.contains("archive"));
    // From before the hour: the earlier route appears, and the call that crossed the start is whole.
    assertThat(lines(api.ok("/api/request-map?" + range(T0.minus(Duration.ofMinutes(15)), T1))))
        .contains(line("app claude-desktop null dev archive", "1/0/0/0", T0.minus(Duration.ofMinutes(10))
            .plusMillis(100)), line("app claude-desktop null dev warehouse", "1/0/0/1", T0.plusSeconds(30)));
    assertThat(api.ok("/api/request-map?" + range(T0.minus(Duration.ofDays(2)), T0.minus(Duration.ofDays(1))))
        .path("routes").isEmpty()).as("a day without calls").isTrue();
  }

  @Test
  void withoutAPeriodItIsTheLastHourUpToNow() {
    Instant before = Instant.now();
    JsonNode map = api.ok("/api/request-map");
    Instant from = Instant.parse(map.path("from").asString());
    Instant to = Instant.parse(map.path("to").asString());
    assertThat(to).as("up to now").isBetween(before, Instant.now());
    assertThat(Duration.between(from, to)).as("the last hour").isEqualTo(Duration.ofHours(1));
    assertThat(lines(map)).containsExactly(line("app claude-ai null dev dev-db", "1/0/0/0", RECENT.plusMillis(100)));

    // Only an end, given with an offset: the hour before it.
    JsonNode hour = api.ok("/api/request-map?to=" + enc(T1.atOffset(ZoneOffset.ofHours(2)).toString()));
    assertThat(Instant.parse(hour.path("from").asString())).isEqualTo(T0);
    assertThat(Instant.parse(hour.path("to").asString())).isEqualTo(T1);
    assertThat(hour.path("routes").size()).isEqualTo(8);
    // Only a start: up to now.
    assertThat(lines(api.ok("/api/request-map?from=" + enc(RECENT.minusSeconds(1).toString())))).hasSize(1);
  }

  @Test
  void aPeriodThatEndsBeforeItStartsOrIsLongerThan31DaysIsA422AtItsField() {
    AdminMvc.Answer empty = api.get("/api/request-map?" + range(T1, T1));
    assertThat(empty.status()).isEqualTo(422);
    assertThat(empty.json().path("field").asString()).isEqualTo("/to");
    AdminMvc.Answer backwards = api.get("/api/request-map?" + range(T1, T0));
    assertThat(backwards.status()).isEqualTo(422);
    assertThat(backwards.json().path("field").asString()).isEqualTo("/to");

    Instant monthAgo = T1.minus(Duration.ofDays(31));
    assertThat(api.get("/api/request-map?" + range(monthAgo, T1)).status()).as("31 days").isEqualTo(200);
    AdminMvc.Answer tooLong = api.get("/api/request-map?" + range(monthAgo.minusMillis(1), T1));
    assertThat(tooLong.status()).isEqualTo(422);
    assertThat(tooLong.json().path("field").asString()).isEqualTo("/from");
    assertThat(api.get("/api/request-map?from=" + enc(NOW.minus(Duration.ofDays(40)).toString())).status())
        .as("40 days up to now").isEqualTo(422);

    AdminMvc.Answer unreadable = api.get("/api/request-map?from=yesterday");
    assertThat(unreadable.status()).isEqualTo(422);
    assertThat(unreadable.json().path("field").asString()).isEqualTo("/from");
  }

  // ── The calls ───────────────────────────────────────────────────────────────────────────────────────────────

  private static Instant minute(int minutes) {
    return T0.plus(Duration.ofMinutes(minutes));
  }

  private static AuditWriter.Call call(Caller caller, String endpoint, String tool, String connection) {
    ObjectNode args = JsonNodeFactory.instance.objectNode();
    return new AuditWriter.Call(Ids.next("tc_"), endpoint, tool, tool, connection,
        endpoint.endsWith("prod") ? Env.PROD : Env.DEV, caller, caller.clientHint(), null, "2025-11-25",
        "4bf92f3577b34da6a3ce929d0e0e4736", "00f067aa0ba902b7", false, args, CanonicalJson.sha256Hex(args),
        (long) CanonicalJson.bytes(args).length, null);
  }

  /** A call that ran at once: received, and 100 ms later completed as {@code outcome} (allowed or error). */
  private static AuditBackfill.PastCall ran(AuditWriter.Call call, Instant at, AuditWriter.Verdict outcome) {
    return new AuditBackfill.PastCall(call, List.of(
        AuditBackfill.PastRow.received(at, received(AuditWriter.Verdict.ALLOWED, null)),
        AuditBackfill.PastRow.completed(at.plusMillis(100), completed(outcome, null))));
  }

  /** A call whose received row is its only one: denied by a rule, or failed before there was a decision. */
  private static AuditBackfill.PastCall ended(AuditWriter.Call call, Instant at, AuditWriter.Verdict verdict) {
    return new AuditBackfill.PastCall(call, List.of(AuditBackfill.PastRow.received(at, received(verdict, null))));
  }

  /**
   * A call that waited for a person from {@code at}: decided at {@code decided} as {@code resolution} (approved,
   * rejected or expired), and for an approved one completed 100 ms later as {@code outcome} (approved, or rejected
   * when the gateway refused to run it after all). Without {@code decided} it still waits.
   */
  private static AuditBackfill.PastCall held(AuditWriter.Call call, Instant at, Instant decided,
      AuditWriter.Verdict resolution, AuditWriter.Verdict outcome) {
    String approvalId = Ids.next("ap_");
    List<AuditBackfill.PastRow> rows = new ArrayList<>();
    rows.add(AuditBackfill.PastRow.received(at, received(AuditWriter.Verdict.PENDING, approvalId)));
    if (decided != null) {
      rows.add(AuditBackfill.PastRow.resolved(decided, new AuditWriter.Resolution(resolution, approvalId,
          "dev.sql.write-approval", resolution == AuditWriter.Verdict.EXPIRED ? "timeout" : "desktop", null,
          "0".repeat(64), Duration.between(at, decided).toMillis(), null)));
    }
    if (outcome != null) {
      rows.add(AuditBackfill.PastRow.completed(decided.plusMillis(100), completed(outcome, approvalId)));
    }
    return new AuditBackfill.PastCall(call, rows);
  }

  private static AuditWriter.Received received(AuditWriter.Verdict verdict, String approvalId) {
    Classification.Kind kind = switch (verdict) {
      case ALLOWED -> Classification.Kind.READ;
      case DENIED -> Classification.Kind.DENY;
      default -> Classification.Kind.MUTATION;
    };
    boolean error = verdict == AuditWriter.Verdict.ERROR;
    return new AuditWriter.Received(verdict, kind, verdict == AuditWriter.Verdict.ALLOWED ? null : "dev.sql.rule",
        approvalId, approvalId == null ? null : AuditWriter.Delivery.HANDLE, error ? "UNAVAILABLE" : null,
        error ? "The connection is unavailable." : null);
  }

  private static AuditWriter.Completion completed(AuditWriter.Verdict verdict, String approvalId) {
    boolean ok = verdict == AuditWriter.Verdict.ALLOWED || verdict == AuditWriter.Verdict.APPROVED;
    String error = ok ? null : verdict == AuditWriter.Verdict.ERROR ? "TIMEOUT" : "REJECTED";
    return new AuditWriter.Completion(verdict, null, approvalId, null, approvalId == null ? null : "desktop",
        ok ? 100L : null, ok ? 4L : null, ok ? 96L : null, null, ok ? 2L : null, ok ? "0".repeat(64) : null,
        ok ? "ok" : null, ok ? 0 : null, ok ? Boolean.FALSE : null, error, ok ? null : "Not executed.", null, null,
        null);
  }

  // ── The answers ─────────────────────────────────────────────────────────────────────────────────────────────

  /** Every route of an answer in its order, as {@link #line} writes one. */
  private static List<String> lines(JsonNode map) {
    List<String> out = new ArrayList<>();
    for (JsonNode r : map.path("routes")) {
      out.add(line(String.join(" ", word(r, "caller"), word(r, "client"), word(r, "person"), word(r, "endpoint"),
          word(r, "connection")), r.path("calls").asLong() + "/" + r.path("held").asLong() + "/"
          + r.path("refused").asLong() + "/" + r.path("failed").asLong(), Instant.parse(r.path("lastAt").asString())));
    }
    return out;
  }

  private static String line(String route, String counts, Instant lastAt) {
    return route + " " + counts + " " + lastAt;
  }

  private static String word(JsonNode route, String field) {
    return route.path(field).isNull() ? "null" : route.path(field).asString();
  }

  private static String range(Instant from, Instant to) {
    return "from=" + enc(from.toString()) + "&to=" + enc(to.toString());
  }

  private static String enc(String text) {
    return URLEncoder.encode(text, StandardCharsets.UTF_8).replace("+", "%20");
  }
}
