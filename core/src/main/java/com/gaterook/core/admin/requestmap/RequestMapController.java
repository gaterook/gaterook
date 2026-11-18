package com.gaterook.core.admin.requestmap;

import com.gaterook.core.admin.ApiRequestException;
import com.gaterook.core.audit.AuditQueries;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.OffsetDateTime;
import java.time.format.DateTimeParseException;
import java.util.List;
import java.util.Optional;
import org.springframework.aot.hint.annotation.RegisterReflectionForBinding;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

/**
 * Request map: {@code GET /api/request-map?from&to}, the tool calls of a period by route, from who asked through the
 * endpoint to the connection they reached. The numbers are the audit's ({@link AuditQueries#routes}); this class only
 * maps the request. A range it refuses is a 422 at its field, as on Activity and Insights.
 */
@RestController
@RegisterReflectionForBinding({RequestMapController.RequestMap.class, AuditQueries.Route.class})
class RequestMapController {

  /** Without a period: the last hour. */
  static final Duration DEFAULT_PERIOD = Duration.ofHours(1);

  /** The longest period: a month keeps one read of the audit bounded. */
  static final Duration MAX_PERIOD = Duration.ofDays(31);

  /** The period the answer covers, {@code [from, to)}, and its routes, busiest first. */
  record RequestMap(Instant from, Instant to, List<AuditQueries.Route> routes) {}

  private final AuditQueries audit;
  private final Clock clock;

  RequestMapController(AuditQueries audit, Clock clock) {
    this.audit = audit;
    this.clock = clock;
  }

  /** Without {@code to}: up to now by the core's clock. Without {@code from}: the hour before {@code to}. */
  @GetMapping("/api/request-map")
  RequestMap get(@RequestParam(name = "from", required = false) String from,
      @RequestParam(name = "to", required = false) String to) {
    Instant end = Optional.ofNullable(instant(to, "/to")).orElseGet(clock::instant);
    Instant start = Optional.ofNullable(instant(from, "/from")).orElseGet(() -> end.minus(DEFAULT_PERIOD));
    if (!start.isBefore(end)) {
      throw ApiRequestException.unprocessable("Invalid range", "The range must end after it starts.", "/to");
    }
    if (Duration.between(start, end).compareTo(MAX_PERIOD) > 0) {
      throw ApiRequestException.unprocessable("Range too long", "The request map covers at most 31 days at a time.",
          "/from");
    }
    return new RequestMap(start, end, audit.routes(start, end));
  }

  private static Instant instant(String value, String field) {
    if (value == null || value.isBlank()) {
      return null;
    }
    try {
      return Instant.parse(value);
    } catch (DateTimeParseException e) {
      try {
        return OffsetDateTime.parse(value).toInstant();
      } catch (DateTimeParseException e2) {
        throw ApiRequestException.unprocessable("Invalid time", "Give the time as ISO 8601, like "
            + "2026-10-22T14:30:00+02:00.", field);
      }
    }
  }
}
