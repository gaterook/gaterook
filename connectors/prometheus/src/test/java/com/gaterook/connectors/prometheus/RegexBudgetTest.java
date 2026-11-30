package com.gaterook.connectors.prometheus;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.google.re2j.Pattern;
import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.util.List;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import tools.jackson.databind.json.JsonMapper;
import tools.jackson.databind.node.JsonNodeFactory;
import tools.jackson.databind.node.ObjectNode;

/**
 * The size an agent's regular expression compiles to, estimated before RE2/J expands its counted repetitions: never
 * below what RE2/J really compiles, matchers that name alerts far inside the budget, and counts inside counts refused
 * before they cost the core its memory, wherever an agent writes a regular expression.
 */
class RegexBudgetTest {

  /** What RE2/J compiled {@code expression} to, read from its program (package-private in RE2/J). */
  private static int compiled(String expression) throws ReflectiveOperationException {
    Pattern pattern = Pattern.compile(expression);
    Method re2 = Pattern.class.getDeclaredMethod("re2");
    re2.setAccessible(true);
    Object compiled = re2.invoke(pattern);
    Field prog = compiled.getClass().getDeclaredField("prog");
    prog.setAccessible(true);
    Object program = prog.get(compiled);
    Method numInst = program.getClass().getDeclaredMethod("numInst");
    numInst.setAccessible(true);
    return (int) numInst.invoke(program);
  }

  @ParameterizedTest
  @ValueSource(strings = {
      "HighLatency|HighErrorRate",
      "Kube.*",
      "api-[0-9]{1,3}",
      "(?i)watchdog",
      "db-[0-9]+:9100",
      "(?:[0-9]{1,3}\\.){3}[0-9]{1,3}:\\d{2,5}",
      "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}",
      "eu-(west|central)-[12]",
      "(a{10}){10}",
      "\\Qa.b*c\\E{3}",
      "[[:alpha:]_]{1,20}",
      "\\p{Greek}+\\x{263a}{2}\\pL",
      "(?P<team>team-[a-z]+)|(?<zone>[a-c])"})
  void theEstimateIsNeverBelowWhatRe2CompilesAndMatchersFit(String value) throws ReflectiveOperationException {
    String anchored = "^(?:" + value + ")$";
    assertThat(RegexBudget.instructions(anchored)).as(value).isGreaterThanOrEqualTo(compiled(anchored));
    assertThat(RegexBudget.fits(anchored)).as(value).isTrue();
  }

  @ParameterizedTest
  @ValueSource(strings = {"(a{1000}){1000}", "((a{1000}){1000}){1000}", "(((a{100}){100}){100}){100}",
      "(?:(?:(?:(?:a{10}){10}){10}){10}){10}", "(\\pL{1000}){1000}", "(x{1000}y{1000}){1000}",
      // An empty group still costs an instruction per copy in RE2/J.
      "(?:(?:(?:){1000}){1000}){1000}", "(?:(?:(?i){1000}){1000}){1000}", "(?:(?:\\Q\\E{1000}){1000}){1000}"})
  void countsInsideCountsAreRefusedBeforeRe2SeesThem(String value) throws Exception {
    assertThat(RegexBudget.fits("^(?:" + value + ")$")).as(value).isFalse();
    JsonMapper json = JsonMapper.builder().build();
    ObjectNode matcher = JsonNodeFactory.instance.objectNode().put("name", "alertname").put("value", value)
        .put("isRegex", true);
    ObjectNode silence = JsonNodeFactory.instance.objectNode();
    silence.putArray("matchers").add(matcher);
    assertThatThrownBy(() -> Matchers.silence(silence)).as(value).isInstanceOfSatisfying(Plan.Refusal.class,
        r -> assertThat(r.getMessage()).contains("too large a regular expression"));
    ObjectNode filter = JsonNodeFactory.instance.objectNode();
    filter.putArray("filter").add("alertname=~" + Matchers.quote(value));
    assertThatThrownBy(() -> Matchers.filters(filter, "filter")).as(value).isInstanceOf(Plan.Refusal.class);
    for (String tool : List.of(AlertmanagerTools.ALERTS, AlertmanagerTools.GROUPS)) {
      assertThatThrownBy(() -> AlertmanagerRead.of(tool, json.readTree("{\"receiver\": " + json.writeValueAsString(
          value) + "}"))).as(tool + " " + value).isInstanceOf(Plan.Refusal.class);
    }
  }
}
