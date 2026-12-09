package com.gaterook.core.development;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.gaterook.core.development.internal.tracker.IssueTracker.FieldValue;
import com.gaterook.core.platform.ProblemException;
import java.util.List;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;

/** A field value from the renderer is read against the field as the tracker describes it, never taken as it came. */
class IssueFieldValuesTest {

  private static final JsonMapper JSON = JsonMapper.builder().build();

  private static IssueFields.Field field(String kind, boolean required, String text, List<IssueFields.Option> values,
      List<IssueFields.Option> options, Integer max) {
    return new IssueFields.Field("f", "Field", kind, required, text, values, options, max);
  }

  private static JsonNode json(String text) {
    return JSON.readTree(text);
  }

  private static final IssueFields.Option HIGH = new IssueFields.Option("2", "High");
  private static final IssueFields.Option LOW = new IssueFields.Option("4", "Low");

  @Test
  void oneLineTextIsCleanedAndItsLengthAndRequiredValueAreChecked() {
    IssueFields.Field summary = field("text", true, "Old", List.of(), List.of(), 10);

    assertThat(IssueFieldValues.wanted(summary, json("\" New\\ntitle \"")).text()).isEqualTo("New title");
    assertThatThrownBy(() -> IssueFieldValues.wanted(summary, json("\"   \""))).isInstanceOf(ProblemException.class)
        .hasMessageContaining("needs a value");
    assertThatThrownBy(() -> IssueFieldValues.wanted(summary, json("null"))).isInstanceOf(ProblemException.class);
    assertThatThrownBy(() -> IssueFieldValues.wanted(summary, json("\"12345678901\""))).isInstanceOf(
        ProblemException.class).hasMessageContaining("at most 10");
    assertThatThrownBy(() -> IssueFieldValues.wanted(summary, json("[\"x\"]"))).isInstanceOf(ProblemException.class);
  }

  @Test
  void markupKeepsItsLinesAndAnEmptyOneClearsAnOptionalField() {
    IssueFields.Field description = field("markup", false, "a\r\nb", List.of(), List.of(), 32_000);

    assertThat(IssueFieldValues.wanted(description, json("\"h2. Title\\r\\n\\n* one\"")).text())
        .isEqualTo("h2. Title\n\n* one");
    assertThat(IssueFieldValues.wanted(description, json("\"  \\n \"")).text()).isNull();
    assertThat(IssueFieldValues.wanted(description, json("null")).text()).isNull();
    assertThatThrownBy(() -> IssueFieldValues.wanted(description, json("\"bell\\u0007\"")))
        .isInstanceOf(ProblemException.class);
    assertThat(IssueFieldValues.same(description, IssueFieldValues.current(description),
        IssueFieldValues.seen(description, json("\"a\\nb\"")))).as("line ends don't count").isTrue();
  }

  @Test
  void numbersDatesAndInstantsAreWrittenOneWay() {
    IssueFields.Field points = field("number", false, "3", List.of(), List.of(), null);
    IssueFields.Field due = field("date", false, null, List.of(), List.of(), null);
    IssueFields.Field at = field("datetime", false, "2026-12-10T09:00:00Z", List.of(), List.of(), null);

    assertThat(IssueFieldValues.wanted(points, json("\"5.50\"")).text()).isEqualTo("5.5");
    assertThat(IssueFieldValues.same(points, IssueFieldValues.current(points), IssueFieldValues.seen(points,
        json("\"3.0\"")))).isTrue();
    assertThatThrownBy(() -> IssueFieldValues.wanted(points, json("\"five\""))).isInstanceOf(ProblemException.class);
    assertThatThrownBy(() -> IssueFieldValues.wanted(points, json("\"1e20\""))).isInstanceOf(ProblemException.class);
    assertThat(IssueFieldValues.wanted(due, json("\"2026-12-31\"")).text()).isEqualTo("2026-12-31");
    assertThatThrownBy(() -> IssueFieldValues.wanted(due, json("\"31.12.2026\""))).isInstanceOf(ProblemException.class);
    assertThat(IssueFieldValues.wanted(at, json("\"2026-12-10T11:00:00+02:00\"")).text())
        .isEqualTo("2026-12-10T09:00:00Z");
    assertThat(IssueFieldValues.same(at, IssueFieldValues.current(at), IssueFieldValues.seen(at,
        json("\"2026-12-10T10:00:00+01:00\"")))).isTrue();
  }

  @Test
  void aChoiceMustBeOneOfTheFieldsOptionsAndOnlyOneForASingleField() {
    IssueFields.Field priority = field("select", true, null, List.of(HIGH), List.of(HIGH, LOW), null);
    IssueFields.Field components = field("multi", false, null, List.of(), List.of(HIGH, LOW), null);

    assertThat(IssueFieldValues.wanted(priority, json("[\"4\"]")).ids()).containsExactly("4");
    assertThatThrownBy(() -> IssueFieldValues.wanted(priority, json("[\"9\"]"))).isInstanceOf(ProblemException.class)
        .hasMessageContaining("from the list");
    assertThatThrownBy(() -> IssueFieldValues.wanted(priority, json("[\"2\",\"4\"]")))
        .isInstanceOf(ProblemException.class).hasMessageContaining("one value");
    assertThatThrownBy(() -> IssueFieldValues.wanted(priority, json("[]"))).isInstanceOf(ProblemException.class)
        .hasMessageContaining("needs a value");
    assertThat(IssueFieldValues.wanted(components, json("[\"4\",\"2\",\"4\"]")).ids()).containsExactly("4", "2");
    assertThat(IssueFieldValues.wanted(components, json("null")).ids()).isEmpty();
    assertThatThrownBy(() -> IssueFieldValues.wanted(components, json("[{\"id\":\"2\"}]")))
        .isInstanceOf(ProblemException.class);
    assertThat(IssueFieldValues.same(components, new FieldValue(null, List.of("2", "4")),
        new FieldValue(null, List.of("4", "2")))).as("the order of choices doesn't count").isTrue();
  }

  @Test
  void aValueTheFieldHasMayStayThoughTheTrackerNoLongerOffersIt() {
    IssueFields.Option archived = new IssueFields.Option("7", "1.0 (archived)");
    IssueFields.Field versions = field("multi", false, null, List.of(archived), List.of(HIGH, LOW), null);

    assertThat(IssueFieldValues.wanted(versions, json("[\"7\",\"2\"]")).ids()).containsExactly("7", "2");
    assertThatThrownBy(() -> IssueFieldValues.wanted(versions, json("[\"8\"]"))).isInstanceOf(ProblemException.class);
  }

  @Test
  void labelsArePlainWordsAndPeopleLookLikeAccountIds() {
    IssueFields.Field labels = field("labels", false, null, List.of(), List.of(), null);
    IssueFields.Field assignee = field("user", false, null, List.of(), List.of(), null);

    assertThat(IssueFieldValues.wanted(labels, json("[\"backend\",\"ui-2\"]")).ids()).containsExactly("backend",
        "ui-2");
    assertThatThrownBy(() -> IssueFieldValues.wanted(labels, json("[\"two words\"]")))
        .isInstanceOf(ProblemException.class);
    assertThat(IssueFieldValues.wanted(assignee, json("[\"5b10a2:4c1e-9f\"]")).ids()).containsExactly(
        "5b10a2:4c1e-9f");
    assertThat(IssueFieldValues.wanted(assignee, json("[]")).ids()).as("unassigned").isEmpty();
    assertThatThrownBy(() -> IssueFieldValues.wanted(assignee, json("[\"../admin\"]")))
        .isInstanceOf(ProblemException.class);
  }

  @Test
  void aReadOnlyFieldTakesNoValue() {
    IssueFields.Field team = field("readonly", false, "Payments", List.of(), List.of(), null);

    assertThatThrownBy(() -> IssueFieldValues.wanted(team, json("\"Platform\""))).isInstanceOf(ProblemException.class);
  }
}
