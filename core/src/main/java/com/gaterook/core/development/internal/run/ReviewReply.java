package com.gaterook.core.development.internal.run;

import com.gaterook.core.development.internal.git.Worktrees;
import java.util.Collections;
import java.util.HashSet;
import java.util.LinkedHashSet;
import java.util.Set;
import java.util.function.UnaryOperator;
import tools.jackson.core.JacksonException;
import tools.jackson.databind.DeserializationFeature;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;
import tools.jackson.databind.node.ArrayNode;
import tools.jackson.databind.node.ObjectNode;

/** The agent's suggested review actions travel with the final message they describe. */
public final class ReviewReply {

  private static final String FENCE = "```gaterook-review";
  private static final Set<String> KINDS = Set.of("test", "demo", "handoff");
  private static final JsonMapper JSON = JsonMapper.builder()
      .enable(DeserializationFeature.FAIL_ON_TRAILING_TOKENS, DeserializationFeature.FAIL_ON_READING_DUP_TREE_KEY)
      .build();

  public static final String INSTRUCTIONS = """
      When you finish work, write one final reply in the person's language. Summarize the outcome, the checks you
      actually ran and their results, and any remaining gaps. In that same reply, append three next steps for Review.
      Inspect the changed files, repository documentation, scripts and CI to determine how this change is tested.
      For "test", suggest the most relevant specific test or check. For "demo", suggest a hands-on or integration
      check with its expected result. When the repository documents a published preview, the demo action can
      propose preparing a pull request into its preview branch. Give the exact short branch name in "target".
      Use a label describing that hand-off step and explain how to verify its preview. If CI previews the
      published task branch directly, suggest checking that preview after publication and put the reviewed
      branch push in "handoff". For local demos or different preview branches across repositories, omit "target".
      For "handoff", suggest reviewing a push or pull request in GateRook. If naming a target, use the actual
      configured base or the repository's known default branch and include the exact short branch name in the
      handoff action's optional "target" field. Omit the target and use a general hand-off label if the branch
      is unknown or differs across the changed repositories. The person selects the target during hand-off.
      Leave remote publication to GateRook's hand-off unless the person explicitly requests it in the task chat.
      Report the result in the conversation. Use the suggestions for remaining work. Give each a short button label
      (up to 80 characters) and a single-paragraph instruction (up to 900 characters) grounded in this task.
      Finish with this fenced JSON array, replacing
      the placeholders and keeping the field names and kinds exactly as shown:
      ```gaterook-review
      [{"kind":"test","label":"...","prompt":"..."},{"kind":"demo","label":"...","prompt":"..."},{"kind":"handoff","label":"...","prompt":"...","target":"..."}]
      ```""";

  private ReviewReply() {}

  static boolean standalone(CharSequence text) {
    return text.length() >= FENCE.length() && FENCE.contentEquals(text.subSequence(0, FENCE.length()));
  }

  /** Only a trailing, explicitly marked block in agent text supplies suggestions. Other prose stays in the message. */
  static String extract(String text, boolean done, ObjectNode payload, UnaryOperator<String> mask) {
    int start = text.lastIndexOf("\n" + FENCE) + 1;
    if (start == 0 && !text.startsWith(FENCE)) return text;
    int headerEnd = start + FENCE.length();
    if (headerEnd < text.length() && !text.startsWith("\n", headerEnd) && !text.startsWith("\r\n", headerEnd)) {
      return text;
    }
    int end = text.indexOf("\n```", headerEnd);
    if (end >= 0 && !text.substring(end).strip().equals("```")) return text;

    // Keep the streaming or malformed envelope out of both the transcript and the suggested PR/issue text.
    if (done && end >= 0 && end - headerEnd <= 16_384) {
      try {
        ArrayNode actions = actions(JSON.readTree(text.substring(headerEnd, end)), mask);
        if (actions != null) payload.set("reviewActions", actions);
      } catch (JacksonException malformed) {
        // The prose summary is still available to Review.
      }
    }
    return text.substring(0, start).stripTrailing();
  }

  record Stored(String summary, Set<String> targets) {}

  static Stored read(String payload, boolean requireActions) {
    try {
      JsonNode reply = JSON.readTree(payload);
      if (reply == null || !reply.path("text").isString()) return null;
      String summary = reply.path("text").asString().strip();
      if (summary.isEmpty()) return null;
      var actions = actions(reply.path("reviewActions"), UnaryOperator.identity());
      if (actions == null) return requireActions ? null : new Stored(summary, Set.of());
      Set<String> targets = new LinkedHashSet<>();
      for (JsonNode action : actions) {
        if (action.has("target")) targets.add(action.get("target").asString());
      }
      return new Stored(summary, Collections.unmodifiableSet(targets));
    } catch (JacksonException malformed) {
      return null;
    }
  }

  private static ArrayNode actions(JsonNode array, UnaryOperator<String> mask) {
    if (array == null || !array.isArray() || array.size() != KINDS.size()) return null;
    Set<String> seen = new HashSet<>();
    ArrayNode actions = JSON.createArrayNode();
    for (JsonNode item : array) {
      String kind = item.path("kind").asString("");
      String label = field(item, "label", 80);
      String prompt = field(item, "prompt", 900);
      if (!KINDS.contains(kind) || !seen.add(kind) || label == null || prompt == null) return null;
      ObjectNode action = actions.addObject().put("kind", kind).put("label", mask.apply(label))
          .put("prompt", mask.apply(prompt));
      if ((kind.equals("handoff") || kind.equals("demo")) && item.has("target")) {
        String target = item.path("target").isString() ? item.get("target").asString() : null;
        if (!Worktrees.validRunBranch(target) || !target.equals(mask.apply(target))) return null;
        action.put("target", target);
      }
    }
    return actions;
  }

  private static String field(JsonNode item, String name, int limit) {
    JsonNode field = item.path(name);
    if (!field.isString()) return null;
    String text = field.asString().strip();
    return text.isEmpty() || text.length() > limit
        || text.chars().anyMatch(c -> Character.isISOControl(c) || c == 0x2028 || c == 0x2029) ? null : text;
  }
}
