package com.gaterook.core.development.internal.run;

import java.util.List;
import java.util.Map;
import java.util.function.UnaryOperator;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ArrayNode;
import tools.jackson.databind.node.JsonNodeFactory;
import tools.jackson.databind.node.ObjectNode;

/**
 * What an agent reports at the end of a stage, through the tools of the run's own MCP server: the brief, the plan, a
 * plan review and the test plan. Each tool takes a fixed set of fields with a schema of their own; GateRook keeps only those fields,
 * their texts stripped and masked, and shows them as the agent's own words, unverified.
 */
public final class StageReports {

  public static final String BRIEF = "report_brief";
  public static final String PLAN = "report_plan";
  public static final String PLAN_REVIEW = "report_plan_review";
  public static final String TEST_PLAN = "report_test_plan";

  /**
   * The report tools of the session that works on the task, of a session that reviews its plan, and of a session that
   * writes its test plan.
   */
  public static final List<String> MAIN_TOOLS = List.of(BRIEF, PLAN);
  public static final List<String> REVIEW_TOOLS = List.of(PLAN_REVIEW);
  public static final List<String> TEST_PLAN_TOOLS = List.of(TEST_PLAN);

  private static final Map<String, Stage> STAGES = Map.of(BRIEF, Stage.BRIEF, PLAN, Stage.PLAN, PLAN_REVIEW,
      Stage.PLAN_REVIEW, TEST_PLAN, Stage.TEST_PLAN);
  private static final JsonNodeFactory F = JsonNodeFactory.instance;

  private StageReports() {}

  /** The stage a report tool reports. */
  public static Stage stage(String tool) {
    Stage stage = STAGES.get(tool);
    if (stage == null) {
      throw new IllegalArgumentException("Not a report tool");
    }
    return stage;
  }

  /** What the tool says to the agent. */
  public static String description(String tool) {
    return switch (tool) {
      case BRIEF -> "Report this run's brief when you have it, before the plan: the goal, the acceptance criteria, "
          + "what is out of scope, the risk class with its reason, and questions for the person that can wait. GateRook "
          + "shows it on the task page, as your own words, and tells you what comes next.";
      case PLAN -> "Report your plan once the brief is reported, before you change any file: the steps, how it works "
          + "now, the alternatives you left out, the threats and the rollback. GateRook has it reviewed, and the "
          + "person may need to approve it; its answer tells you what comes next.";
      case PLAN_REVIEW -> "Report your review of the plan: no-blockers, or blockers with each one named, and notes "
          + "that would improve the plan without blocking it.";
      case TEST_PLAN -> "Report the test plan: its cases, each with the acceptance criteria it checks, where it runs "
          + "(local, or on the test environment once the work is merged) and its kind (main, edge or negative).";
      default -> throw new IllegalArgumentException("Not a report tool");
    };
  }

  /** The tool's input schema. */
  public static ObjectNode schema(String tool) {
    ObjectNode schema = F.objectNode().put("type", "object").put("additionalProperties", false);
    ObjectNode p = schema.putObject("properties");
    ArrayNode required = schema.putArray("required");
    switch (tool) {
      case BRIEF -> {
        text(p, "goal", 1000, "What the task is for, in one or two sentences.");
        list(p, "criteria", 1, 20, 500, "The acceptance criteria, each one checkable.");
        list(p, "outOfScope", 0, 20, 500, "What this task leaves out.");
        p.putObject("risk").put("type", "string").put("description", "low: easy to undo, little reach; medium: "
            + "changes behaviour people or other systems depend on; high: data, money, security or production.")
            .putArray("enum").add("low").add("medium").add("high");
        text(p, "riskReason", 600, "Why this risk class, in one sentence.");
        list(p, "questions", 0, 10, 600, "Questions for the person that can wait. Ask one that can't with your "
            + "question tool instead.");
        required.add("goal").add("criteria").add("risk").add("riskReason");
      }
      case PLAN -> {
        list(p, "steps", 1, 20, 300, "The steps, in order, each one a change you can check.");
        text(p, "now", 1500, "How it works now, as you read it in the code.");
        text(p, "alternatives", 1500, "The alternatives you left out, and why.");
        text(p, "threats", 1500, "What could go wrong, and what guards against it.");
        text(p, "rollback", 800, "How to undo the change.");
        required.add("steps").add("now").add("threats").add("rollback");
      }
      case PLAN_REVIEW -> {
        p.putObject("verdict").put("type", "string").put("description", "no-blockers, or blockers when the plan "
            + "can't go ahead as it is.").putArray("enum").add("no-blockers").add("blockers");
        list(p, "blockers", 0, 10, 600, "What must change before the work starts, each one on its own.");
        list(p, "notes", 0, 10, 600, "What would improve the plan without blocking it.");
        required.add("verdict");
      }
      case TEST_PLAN -> {
        ObjectNode cases = p.putObject("cases").put("type", "array").put("minItems", 1).put("maxItems", 40)
            .put("description", "The cases, each one checkable: the main ones first, then edge and negative ones.");
        ObjectNode item = cases.putObject("items").put("type", "object").put("additionalProperties", false);
        ObjectNode c = item.putObject("properties");
        text(c, "case", 300, "What the case checks, in one sentence.");
        c.putObject("criteria").put("type", "array").put("maxItems", 20).put("description", "The numbers of the "
            + "acceptance criteria it checks, from 1.").putObject("items").put("type", "integer").put("minimum", 1)
            .put("maximum", 20);
        c.putObject("where").put("type", "string").put("description", "local: on this computer, with the project's "
            + "own tests; test-environment: on the project's test environment once the work is merged.")
            .putArray("enum").add("local").add("test-environment");
        c.putObject("kind").put("type", "string").put("description", "main: what a criterion asks; edge: a "
            + "boundary; negative: a failure or a wrong input.").putArray("enum").add("main").add("edge")
            .add("negative");
        item.putArray("required").add("case").add("where").add("kind");
        required.add("cases");
      }
      default -> throw new IllegalArgumentException("Not a report tool");
    }
    return schema;
  }

  /**
   * The report as stored: the tool's fields, in order, texts stripped and masked. The arguments match the tool's
   * schema already; what a schema can't say is refused here with a message for the agent.
   */
  public static ObjectNode clean(String tool, JsonNode args, UnaryOperator<String> mask) {
    ObjectNode out = F.objectNode();
    switch (tool) {
      case BRIEF -> {
        copyText(args, out, "goal", mask, true);
        copyList(args, out, "criteria", mask, true);
        copyList(args, out, "outOfScope", mask, false);
        out.put("risk", args.path("risk").asString());
        copyText(args, out, "riskReason", mask, true);
        copyList(args, out, "questions", mask, false);
      }
      case PLAN -> {
        copyList(args, out, "steps", mask, true);
        copyText(args, out, "now", mask, true);
        copyText(args, out, "alternatives", mask, false);
        copyText(args, out, "threats", mask, true);
        copyText(args, out, "rollback", mask, true);
      }
      case PLAN_REVIEW -> {
        String verdict = args.path("verdict").asString();
        out.put("verdict", verdict);
        copyList(args, out, "blockers", mask, false);
        copyList(args, out, "notes", mask, false);
        boolean named = !out.path("blockers").isEmpty();
        if ("blockers".equals(verdict) != named) {
          throw new IllegalArgumentException("blockers".equals(verdict) ? "Name each blocker in blockers."
              : "A plan with blockers has the verdict blockers; put what doesn't block in notes.");
        }
      }
      case TEST_PLAN -> {
        ArrayNode cases = out.putArray("cases");
        for (JsonNode c : args.path("cases")) {
          ObjectNode one = F.objectNode();
          copyText(c, one, "case", mask, true);
          ArrayNode criteria = one.putArray("criteria");
          c.path("criteria").forEach(n -> criteria.add(n.asInt()));
          one.put("where", c.path("where").asString()).put("kind", c.path("kind").asString());
          cases.add(one);
        }
        if (cases.isEmpty()) {
          throw new IllegalArgumentException("Give at least one case in cases.");
        }
      }
      default -> throw new IllegalArgumentException("Not a report tool");
    }
    return out;
  }

  /** One line of what a stage left, as the Stages card and the conversation say it. */
  public static String summary(Stage stage, JsonNode report) {
    if (report == null) {
      return null;
    }
    return switch (stage) {
      case BRIEF -> count(report.path("criteria").size(), "criterion", "criteria") + " · "
          + report.path("risk").asString() + " risk" + (report.path("questions").isEmpty() ? ""
          : " · " + count(report.path("questions").size(), "question that can wait", "questions that can wait"));
      case PLAN -> count(report.path("steps").size(), "step", "steps");
      case PLAN_REVIEW -> "blockers".equals(report.path("verdict").asString())
          ? count(report.path("blockers").size(), "blocker", "blockers")
          : "No blockers" + (report.path("notes").isEmpty() ? ""
              : ", " + count(report.path("notes").size(), "note", "notes"));
      case TEST_PLAN -> {
        int env = 0;
        for (JsonNode c : report.path("cases")) {
          env += "test-environment".equals(c.path("where").asString()) ? 1 : 0;
        }
        yield count(report.path("cases").size(), "case", "cases") + (env == 0 ? "" : " · " + env
            + " on the test environment");
      }
      default -> null;
    };
  }

  /** Whether a plan review found blockers. */
  public static boolean blocked(JsonNode review) {
    return review != null && "blockers".equals(review.path("verdict").asString());
  }

  /** A report as plain text for another session to read, such as the brief and the plan a review reads. */
  public static String text(Stage stage, JsonNode report) {
    StringBuilder out = new StringBuilder();
    switch (stage) {
      case BRIEF -> {
        line(out, "Goal", report.path("goal"));
        items(out, "Acceptance criteria", report.path("criteria"), true);
        items(out, "Out of scope", report.path("outOfScope"), false);
        out.append("Risk: ").append(report.path("risk").asString()).append(". ")
            .append(report.path("riskReason").asString()).append('\n');
        items(out, "Questions that can wait", report.path("questions"), false);
      }
      case PLAN -> {
        items(out, "Steps", report.path("steps"), true);
        line(out, "How it works now", report.path("now"));
        line(out, "Alternatives left out", report.path("alternatives"));
        line(out, "Threats", report.path("threats"));
        line(out, "Rollback", report.path("rollback"));
      }
      case PLAN_REVIEW -> {
        items(out, "Blockers", report.path("blockers"), true);
        items(out, "Notes", report.path("notes"), false);
      }
      case TEST_PLAN -> {
        out.append("Cases:\n");
        int n = 0;
        for (JsonNode c : report.path("cases")) {
          List<String> criteria = new java.util.ArrayList<>();
          c.path("criteria").forEach(x -> criteria.add(x.asString()));
          out.append(++n).append(". ").append(c.path("case").asString()).append(" (").append(c.path("kind")
              .asString()).append(", ").append(c.path("where").asString()).append(criteria.isEmpty() ? ""
              : ", criteria " + String.join(", ", criteria)).append(")\n");
        }
      }
      default -> { }
    }
    return out.toString().strip();
  }

  private static void line(StringBuilder out, String label, JsonNode value) {
    if (value.isString()) {
      out.append(label).append(": ").append(value.asString()).append('\n');
    }
  }

  private static void items(StringBuilder out, String label, JsonNode list, boolean numbered) {
    if (list.isEmpty()) {
      return;
    }
    out.append(label).append(":\n");
    int n = 0;
    for (JsonNode item : list) {
      out.append(numbered ? ++n + ". " : "- ").append(item.asString()).append('\n');
    }
  }

  static String count(int n, String one, String many) {
    return n + " " + (n == 1 ? one : many);
  }

  private static void text(ObjectNode properties, String name, int max, String description) {
    properties.putObject(name).put("type", "string").put("minLength", 1).put("maxLength", max)
        .put("description", description);
  }

  private static void list(ObjectNode properties, String name, int min, int max, int itemMax, String description) {
    ObjectNode list = properties.putObject(name).put("type", "array").put("maxItems", max)
        .put("description", description);
    if (min > 0) {
      list.put("minItems", min);
    }
    list.putObject("items").put("type", "string").put("minLength", 1).put("maxLength", itemMax);
  }

  private static void copyText(JsonNode args, ObjectNode out, String name, UnaryOperator<String> mask,
      boolean required) {
    JsonNode value = args.get(name);
    String text = value != null && value.isString() ? clean(value.asString(), name) : null;
    if (text != null) {
      out.put(name, mask.apply(text));
    } else if (required) {
      throw new IllegalArgumentException("Write " + name + ": it can't be blank.");
    }
  }

  private static void copyList(JsonNode args, ObjectNode out, String name, UnaryOperator<String> mask,
      boolean required) {
    JsonNode value = args.get(name);
    ArrayNode list = F.arrayNode();
    if (value != null && value.isArray()) {
      for (JsonNode item : value) {
        String text = item.isString() ? clean(item.asString(), name) : null;
        if (text != null) {
          list.add(mask.apply(text));
        }
      }
    }
    if (required && list.isEmpty()) {
      throw new IllegalArgumentException("Give at least one item in " + name + ": none can be blank.");
    }
    if (value != null) {
      out.set(name, list);
    }
  }

  /** A text without its outer white space; blank is none. Line breaks stay; other control characters are refused. */
  private static String clean(String text, String field) {
    String stripped = text.replace("\r\n", "\n").strip();
    if (stripped.chars().anyMatch(c -> c != '\n' && c != '\t' && Character.isISOControl(c) || c == 0x2028
        || c == 0x2029)) {
      throw new IllegalArgumentException("Write " + field + " as plain text, without control characters.");
    }
    return stripped.isEmpty() ? null : stripped;
  }
}
