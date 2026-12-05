package com.gaterook.core.development;

import static org.assertj.core.api.Assertions.assertThat;

import com.gaterook.core.development.internal.session.AgentSession;
import com.gaterook.core.development.internal.tracker.RunOptions;
import java.nio.file.Path;
import java.time.Instant;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;

/** The first message of a run as a connection's template makes it from an issue. */
class FirstMessageTest {

  private static final Issue ISSUE = new Issue("tk_1", "PAY-311", "Refunds round down", "To Do", null, null,
      "https://acme.example/browse/PAY-311", null, "Refunds of 0.005 round to 0.00.\nThey should round up.");

  private static RunSettings settings(boolean criteria, boolean comments, boolean linked) {
    return new RunSettings("tk_1", "jira", List.of(
        new RunSettings.Part(RunOptions.ACCEPTANCE_CRITERIA, "Acceptance criteria", "acceptance criteria", criteria),
        new RunSettings.Part(RunOptions.COMMENTS, "Comments, the 5 newest", "comments", comments),
        new RunSettings.Part(RunOptions.LINKED, "Titles of linked issues", "linked issues", linked)), "", "",
        List.of(), new RunSettings.Offers(true, true, false), null, true, null, false, false, List.of());
  }

  private static final IssueContext CONTEXT = new IssueContext("Refunds round half up.", List.of(
      new IssueContext.Comment("Ada", Instant.parse("2026-11-30T09:00:00Z"), "Seen on the EU shop.\nOnly there."),
      new IssueContext.Comment("", null, "Me too.")), List.of(), List.of(
      new IssueContext.Linked("PAY-300", "blocks", "Release 4.2", false)));

  private static final String TEMPLATE = "You are working on Jira issue {key}: {summary}.\n{description}\n"
      + "{acceptance criteria}\n{comments}\n{linked issues}\nWork in {repository} on {branch}.";

  @Test
  void aNewAgentGetsTheExistingWorktreesAndTheNewMessageWithItsChosenAttachments() {
    var repositories = List.of(
        new RunRepository("one", "/repos/shop", "/workspace/1-shop", "pay-311", "main", "abc"),
        new RunRepository("two", "/repos/tax", "/workspace/2-tax", "pay-311", "stable", "def"));
    var file = new AgentSession.Attachment(AgentSession.Attachment.Kind.FILE, Path.of("expected.txt"),
        "expected.txt", "text/plain");
    var message = new AgentSession.Prompt("Finish the rounding tests.", List.of(file), "user-message");

    var first = FirstMessage.afterSwitch("PAY-311", repositories, Path.of("/private/tmp/gaterook-501/dr_1"), null,
        message);

    assertThat(first.text()).contains("PAY-311", "1-shop (pay-311 from main)", "2-tax (pay-311 from stable)",
        "Leave commits and merges to GateRook", "merge_branch", "update_from_branch", "preserve the work already done", "```gaterook-review",
        "Your scratchpad for this task is /private/tmp/gaterook-501/dr_1,", "nothing in it is committed",
        "![What it shows](/private/tmp/gaterook-501/dr_1/picture.png)")
        .doesNotContain(FirstMessage.PICTURES)
        .endsWith("\n\nFinish the rounding tests.");
    assertThat(first.attachments()).containsExactly(file);
    assertThat(first.itemId()).isEqualTo("user-message");
  }

  @Test
  void aContinuedConversationReceivesTheReviewFormatAndKeepsProviderCommandsIntact() {
    var message = new AgentSession.Prompt("Check the refunds in the demo.", List.of(), "user-2");
    var turn = FirstMessage.continuation(message, null);
    assertThat(turn.text()).contains("Leave commits and merges to GateRook", FirstMessage.PICTURES, "the checks you",
        "```gaterook-review",
        "\"test\"", "\"demo\"", "\"handoff\"", "execute the selected action within the run's permissions",
        "Push only when the person explicitly requests a push or a pull request",
        "unless the person explicitly requests it in the task chat").endsWith(message.text());
    assertThat(turn.itemId()).isEqualTo(message.itemId());
    var command = new AgentSession.Prompt("  /logout", List.of(), "user-3");
    assertThat(FirstMessage.continuation(command, null)).isSameAs(command);
    assertThat(FirstMessage.continuation(message, Path.of("/private/tmp/gaterook-501/dr_2")).text())
        .contains("Your scratchpad for this task is /private/tmp/gaterook-501/dr_2,").doesNotContain(FirstMessage.PICTURES);
  }

  @Test
  void fillsEachPlaceholderAndThePartsAgentsGet() {
    String message = FirstMessage.compose(TEMPLATE, FirstMessage.values(ISSUE, CONTEXT, settings(true, true, true),
        "acme/shop", "pay-311-refunds-round-down", 20_000));

    assertThat(message).isEqualTo("""
        You are working on Jira issue PAY-311: Refunds round down.
        Refunds of 0.005 round to 0.00.
        They should round up.
        Acceptance criteria:
        Refunds round half up.
        Comments, the 2 newest:
        - Ada, 2026-11-30: Seen on the EU shop.
          Only there.
        - Someone: Me too.
        Linked issues:
        - blocks PAY-300: Release 4.2
        Work in acme/shop on pay-311-refunds-round-down.""");
  }

  @Test
  void aLineThatIsOnlyAPlaceholderWithNothingToFillIsLeftOut() {
    String message = FirstMessage.compose(TEMPLATE, FirstMessage.values(ISSUE, IssueContext.NONE,
        settings(false, true, false), "acme/shop", "pay-311", 20_000));

    assertThat(message).isEqualTo("""
        You are working on Jira issue PAY-311: Refunds round down.
        Refunds of 0.005 round to 0.00.
        They should round up.
        Work in acme/shop on pay-311.""");
  }

  @Test
  void aPartTurnedOffStaysOutEvenWhenTheTrackerGaveIt() {
    String message = FirstMessage.compose("{key}\n{comments}\n{acceptance criteria}", FirstMessage.values(ISSUE,
        CONTEXT, settings(false, false, false), "", "", 20_000));

    assertThat(message).isEqualTo("PAY-311");
  }

  @Test
  void bracesThatNameNoPlaceholderStayAndTheIssuesOwnTextIsNeverReadForPlaceholders() {
    Issue sneaky = new Issue("tk_1", "PAY-312", "Use {branch} here", null, null, null, null, null,
        "Literal {key} and {description} in the description, $1 and \\ too.");

    String message = FirstMessage.compose("{key}: {summary} {unknown} {Key} {}\n{description}\n{url}",
        FirstMessage.values(sneaky, IssueContext.NONE, settings(false, false, false), "r", "b", 20_000));

    assertThat(message).isEqualTo("PAY-312: Use {branch} here {unknown} {Key} {}\n"
        + "Literal {key} and {description} in the description, $1 and \\ too.");
  }

  @Test
  void aLongDescriptionIsCut() {
    Issue long_ = new Issue("tk_1", "PAY-313", "Long", null, null, null, null, null, "x".repeat(50));

    Map<String, String> values = FirstMessage.values(long_, IssueContext.NONE, settings(false, false, false), "r",
        "b", 10);

    assertThat(values.get("description")).isEqualTo("x".repeat(10) + "…");
  }

  @Test
  void labelsAndLinkedPullRequestsAsGitHubGivesThem() {
    RunSettings github = new RunSettings("tk_2", "github", List.of(
        new RunSettings.Part(RunOptions.LABELS, "Labels", "labels", true),
        new RunSettings.Part(RunOptions.LINKED, "Titles of linked issues and pull requests", "linked issues", true)),
        "", "", List.of(), new RunSettings.Offers(false, false, true), null, true, null, false, true, List.of());
    IssueContext context = new IssueContext(null, List.of(), List.of("bug", "ui"), List.of(
        new IssueContext.Linked("#418", "mentioned in", "Show local times", true)));

    String message = FirstMessage.compose("{labels}\n{linked issues}", FirstMessage.values(ISSUE, context, github,
        "acme/web", "web-412", 20_000));

    assertThat(message).isEqualTo("Labels: bug, ui\nLinked issues:\n- mentioned in #418 (pull request): Show local "
        + "times");
  }
}
