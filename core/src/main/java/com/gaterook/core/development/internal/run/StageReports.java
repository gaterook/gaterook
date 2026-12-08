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
 * plan review, the test plan, the work, each of its three checks, and on Close the test plan's cases on the test
 * environment and the retrospective. Each tool takes a fixed set of fields with a schema of their own; GateRook keeps
 * only those fields, their texts stripped and masked, and shows them as the agent's own words, unverified.
 */
public final class StageReports {

  public static final String BRIEF = "report_brief";
  public static final String PLAN = "report_plan";
  public static final String PLAN_REVIEW = "report_plan_review";
  public static final String TEST_PLAN = "report_test_plan";
  public static final String WORK = "report_work";
  public static final String CHECK = "report_check";
  public static final String ENVIRONMENT = "report_environment";
  public static final String RETRO = "report_retro";

  /**
   * The report tools of the session that works on the task, of a session that reviews its plan, of a session that
   * writes its test plan, and of a session that checks the work.
   */
  public static final List<String> MAIN_TOOLS = List.of(BRIEF, PLAN, WORK, ENVIRONMENT, RETRO);
  public static final List<String> REVIEW_TOOLS = List.of(PLAN_REVIEW);
  public static final List<String> TEST_PLAN_TOOLS = List.of(TEST_PLAN);
  public static final List<String> CHECK_TOOLS = List.of(CHECK);

  /** The stages a finding may name as its cause, in the order a run goes through them. */
  public static final List<Stage> CAUSES = List.of(Stage.BRIEF, Stage.PLAN, Stage.TEST_PLAN, Stage.IMPLEMENTATION);

  private static final Map<String, Stage> STAGES = Map.of(BRIEF, Stage.BRIEF, PLAN, Stage.PLAN, PLAN_REVIEW,
      Stage.PLAN_REVIEW, TEST_PLAN, Stage.TEST_PLAN, WORK, Stage.IMPLEMENTATION, CHECK, Stage.CHECKS, ENVIRONMENT,
      Stage.CLOSE, RETRO, Stage.CLOSE);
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
      case WORK -> "Report the work once it is done, then end your turn: what changed, every deviation from the plan, "
          + "the commands you ran to check it with their results, the rollback, the documents and what is still open. "
          + "Separate sessions check the work next; GateRook's answer tells you what comes next.";
      case CHECK -> "Report your check of the work: passed, or findings, each with the stage that caused it (brief, "
          + "plan, test-plan or implementation) and what shows it; and the evidence your verdict rests on.";
      case ENVIRONMENT -> "Only when GateRook asks you to check the merged work on the test environment: report each "
          + "of the test plan's cases for it, passed or failed, with what shows it. Then end your turn.";
      case RETRO -> "Only when GateRook asks for the retrospective: report at most one rule for the project that this "
          + "task taught, in one sentence an agent can follow, with why; or no rule, with why not. Then end your turn.";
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
        text(c, "expected", 500, "Required for TDD: observable success or expected failing assertion.");
        text(c, "procedure", 500, "Required for TDD: the reviewed command with selector or manual steps.");
        text(c, "repository", 160, "The repository this case covers.");
        c.putObject("method").put("type", "string").putArray("enum").add("tdd").add("check");
        text(c, "recipe", 32, "Optional exact verification recipe, such as node-test or maven-test.");
        c.putObject("selector").put("type", "string").put("maxLength", 250).put("description", "Exact selector for the recipe.");
        text(c, "testFile", 250, "Optional test file relative to the repository for a TDD recipe.");
        text(c, "expectedFailure", 160, "Optional exact marker identifying the expected failing assertion.");
        list(c, "capabilities", 0, 12, 100, "Prerequisites for this check.");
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
      case WORK -> {
        text(p, "summary", 2000, "What changed and why, for the person who reviews the work.");
        list(p, "deviations", 0, 20, 600, "Every deviation from the plan, each with its reason; none when the work "
            + "followed it.");
        ObjectNode checks = p.putObject("checks").put("type", "array").put("maxItems", 20).put("description",
            "The commands you ran to check the work (tests, linters, type checks, build), each with its result.");
        ObjectNode item = checks.putObject("items").put("type", "object").put("additionalProperties", false);
        ObjectNode c = item.putObject("properties");
        text(c, "command", 300, "The command, as you ran it.");
        c.putObject("result").put("type", "string").putArray("enum").add("passed").add("failed");
        text(c, "detail", 300, "What it showed, such as the number of tests.");
        item.putArray("required").add("command").add("result");
        text(p, "rollback", 800, "How to undo the change.");
        list(p, "documents", 0, 10, 300, "The documents updated or still to update; none when no document changes.");
        list(p, "open", 0, 10, 600, "What is still open: risks, follow-ups, questions for the person.");
        required.add("summary");
      }
      case CHECK -> {
        p.putObject("verdict").put("type", "string").put("description", "passed, or findings when something must "
            + "change before the hand-off.").putArray("enum").add("passed").add("findings");
        ObjectNode findings = p.putObject("findings").put("type", "array").put("maxItems", 20).put("description",
            "What must change, each finding on its own.");
        ObjectNode item = findings.putObject("items").put("type", "object").put("additionalProperties", false);
        ObjectNode f = item.putObject("properties");
        text(f, "finding", 600, "What is wrong, in one or two sentences.");
        ArrayNode causes = f.putObject("cause").put("type", "string").put("description", "The stage that caused it: "
            + "brief (a criterion is wrong or missing), plan (the approach is wrong), test-plan (a case is wrong or "
            + "missing) or implementation (the code is).").putArray("enum");
        CAUSES.forEach(s -> causes.add(s.id()));
        text(f, "evidence", 600, "What shows it: a failing test, a file and line, a command and its output.");
        text(f, "criterion", 160, "The agreed criterion or repository rule this finding concerns.");
        text(f, "invariant", 160, "A specific behavior that must hold, worded consistently across rounds.");
        text(f, "location", 240, "A repository-relative file and symbol or test selector, stable across line edits.");
        text(f, "resolution", 400, "How to verify that this finding has been resolved.");
        f.putObject("severity").put("type", "string").put("description",
            "Blocking for a defect or violated requirement. Advisory for an optional improvement.")
            .putArray("enum").add("blocking").add("advisory");
        item.putArray("required").add("finding").add("cause");
        list(p, "evidence", 1, 20, 600, "What your verdict rests on: the commands you ran with their results, the files "
            + "and cases you read.");
        required.add("verdict").add("evidence");
      }
      case ENVIRONMENT -> {
        ObjectNode cases = p.putObject("cases").put("type", "array").put("minItems", 1).put("maxItems", 40)
            .put("description", "Each case of the test plan that runs on the test environment, in its order.");
        ObjectNode item = cases.putObject("items").put("type", "object").put("additionalProperties", false);
        ObjectNode c = item.putObject("properties");
        text(c, "case", 300, "The case, as the test plan says it.");
        c.putObject("result").put("type", "string").putArray("enum").add("passed").add("failed");
        text(c, "evidence", 600, "What shows it: the request and its answer, the page and what it showed, the log "
            + "lines.");
        item.putArray("required").add("case").add("result").add("evidence");
        required.add("cases");
      }
      case RETRO -> {
        text(p, "rule", 400, "At most one rule for every later task on this project, in one sentence an agent can "
            + "follow; leave it out when the task taught nothing general.");
        text(p, "why", 600, "What in this task showed the rule is needed, or why there is none.");
        required.add("why");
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
          copyText(c, one, "expected", mask, false);
          copyText(c, one, "procedure", mask, false);
          copyText(c, one, "repository", mask, false);
          copyText(c, one, "method", mask, false);
          copyText(c, one, "recipe", mask, false);
          if (c.path("selector").isString() && c.path("selector").asString().isEmpty()) one.put("selector", "");
          else copyText(c, one, "selector", mask, false);
          copyText(c, one, "testFile", mask, false);
          copyText(c, one, "expectedFailure", mask, false);
          copyList(c, one, "capabilities", mask, false);
          ArrayNode criteria = one.putArray("criteria");
          c.path("criteria").forEach(n -> criteria.add(n.asInt()));
          one.put("where", c.path("where").asString()).put("kind", c.path("kind").asString());
          cases.add(one);
        }
        if (cases.isEmpty()) {
          throw new IllegalArgumentException("Give at least one case in cases.");
        }
      }
      case WORK -> {
        copyText(args, out, "summary", mask, true);
        copyList(args, out, "deviations", mask, false);
        ArrayNode checks = out.putArray("checks");
        for (JsonNode c : args.path("checks")) {
          ObjectNode one = F.objectNode();
          copyText(c, one, "command", mask, true);
          one.put("result", c.path("result").asString());
          copyText(c, one, "detail", mask, false);
          checks.add(one);
        }
        copyText(args, out, "rollback", mask, false);
        copyList(args, out, "documents", mask, false);
        copyList(args, out, "open", mask, false);
      }
      case CHECK -> {
        String verdict = args.path("verdict").asString();
        out.put("verdict", verdict);
        ArrayNode findings = out.putArray("findings");
        for (JsonNode f : args.path("findings")) {
          ObjectNode one = F.objectNode();
          copyText(f, one, "finding", mask, true);
          one.put("cause", f.path("cause").asString());
          copyText(f, one, "evidence", mask, false);
          for (String field : List.of("criterion", "invariant", "location", "resolution", "severity")) {
            copyText(f, one, field, mask, false);
          }
          findings.add(one);
        }
        copyList(args, out, "evidence", mask, true);
        if ("findings".equals(verdict) == findings.isEmpty()) {
          throw new IllegalArgumentException("findings".equals(verdict) ? "Name each finding in findings."
              : "A check with findings has the verdict findings.");
        }
      }
      case ENVIRONMENT -> {
        ArrayNode cases = out.putArray("cases");
        for (JsonNode c : args.path("cases")) {
          ObjectNode one = F.objectNode();
          copyText(c, one, "case", mask, true);
          one.put("result", c.path("result").asString());
          copyText(c, one, "evidence", mask, true);
          cases.add(one);
        }
        if (cases.isEmpty()) {
          throw new IllegalArgumentException("Give each case of the test plan for the test environment in cases.");
        }
      }
      case RETRO -> {
        copyText(args, out, "rule", mask, false);
        copyText(args, out, "why", mask, true);
      }
      default -> throw new IllegalArgumentException("Not a report tool");
    }
    return out;
  }

  /** How many of the cases on the test environment failed. */
  public static int failedCases(JsonNode report) {
    int failed = 0;
    for (JsonNode c : report.path("cases")) {
      failed += "failed".equals(c.path("result").asString("")) ? 1 : 0;
    }
    return failed;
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
      case IMPLEMENTATION -> {
        int total = report.path("checks").size();
        int failed = 0;
        for (JsonNode c : report.path("checks")) {
          failed += "failed".equals(c.path("result").asString()) ? 1 : 0;
        }
        int deviations = report.path("deviations").size();
        yield failed > 0 ? failed + " of " + total + " own checks failed"
            : deviations > 0 ? count(deviations, "deviation from the plan", "deviations from the plan")
            : total > 0 ? count(total, "own check passed", "own checks passed") : null;
      }
      case CHECKS -> passed(report) ? "Passed" : count(report.path("findings").size(), "finding", "findings");
      case FINDINGS -> {
        int n = report.path("findings").size();
        if (report.path("skipped").asBoolean(false)) {
          yield n == 0 ? "Skipped by you" : count(n, "finding left open", "findings left open");
        }
        Stage back = Stage.of(report.path("back").asString("")).orElse(null);
        yield back == null ? "Stopped after " + count(report.path("round").asInt(), "round", "rounds") + " · "
            + count(n, "finding left", "findings left")
            : count(n, "finding", "findings") + " went back to " + back.label();
      }
      // The hand-off is the person's: GateRook acts on it, the agent's pull request leaves it on Hand off, and the
      // agent's merge on this computer finishes it.
      // What it did, not what is left: Close says it waits for the pull request, and offers its compare page.
      case HAND_OFF -> "local".equals(report.path("via").asString(""))
          ? "agent".equals(report.path("by").asString("")) ? "Merged by the agent on this computer"
              : "Merged by you on this computer"
          : report.path("pullRequestUrl").isString()
              ? ("agent".equals(report.path("via").asString("")) ? "By the agent · " : "By you · ")
                  + pullRequest(report.path("pullRequestUrl").asString())
          : report.path("marked").asBoolean(false) ? "Marked merged by you"
          : "agent".equals(report.path("via").asString("")) ? "The agent was asked to open the pull request"
          : "Pushed by you · no pull request yet";
      case CLOSE -> close(report);
    };
  }

  /**
   * One line for a part of Close, by what its report holds: the close itself, the merge followed on the pull requests,
   * the cases on the test environment, the retrospective, or why one of them didn't finish.
   */
  private static String close(JsonNode report) {
    if (report.has("outcome")) {
      return switch (report.path("outcome").asString("")) {
        case "added" -> report.path("already").asBoolean(false) ? "Closed · the project already had the rule"
            : "Closed · 1 rule added to the project";
        case "skipped" -> "Closed · the rule was skipped";
        case "anyway" -> "Closed by you after a failure";
        default -> "Closed";
      };
    }
    if (report.has("pulls")) {
      if (report.path("failure").isString()) {
        return report.path("failure").asString();
      }
      String via = report.path("via").asString("");
      if ("marked".equals(via)) {
        return "Marked merged by you";
      }
      if ("local".equals(via)) {
        return "Merged on this computer";
      }
      JsonNode pulls = report.path("pulls");
      boolean merged = !pulls.isEmpty();
      String ciOn = null;
      boolean opened = !pulls.isEmpty();
      for (JsonNode pull : pulls) {
        merged &= "merged".equals(pull.path("state").asString(""));
        if (ciOn == null && "pending".equals(pull.path("mainCi").asString(""))) {
          // The branch it went into, whose CI Close waits for after the merge.
          ciOn = pull.path("base").asString("the branch it went into");
        }
        opened &= pull.path("number").asInt(0) > 0;
      }
      String name = pulls.size() == 1 ? pullRequest(pulls.get(0).path("url").asString("")) : count(pulls.size(),
          "pull request", "pull requests");
      return merged ? Character.toUpperCase(name.charAt(0)) + name.substring(1) + " merged" + (ciOn != null
          ? " · waits for CI on " + ciOn : "") : opened ? "Waits for the merge" : "Waits for the pull request to be opened";
    }
    if (report.has("cases")) {
      int total = report.path("cases").size();
      int failed = failedCases(report);
      if (total == 1) {
        return "1 case " + (failed == 0 ? "passed" : "failed") + " on the test environment";
      }
      return failed == 0 ? total + " of " + total + " cases passed on the test environment"
          : failed + " of " + total + " cases failed on the test environment";
    }
    if (report.has("why")) {
      return report.path("rule").isString() ? "1 rule suggested" : "No rule suggested";
    }
    return report.path("problem").isString() ? report.path("problem").asString() : null;
  }

  /** "pull request #42" for a pull request's address, else "pull request opened". */
  private static String pullRequest(String url) {
    int at = url.lastIndexOf("/pull/");
    String tail = at < 0 ? "" : url.substring(at + "/pull/".length());
    int digits = 0;
    while (digits < tail.length() && digits < 10 && Character.isDigit(tail.charAt(digits))) {
      digits++;
    }
    return digits > 0 && digits < 10 ? "pull request #" + tail.substring(0, digits) : "pull request opened";
  }

  /** Who found a finding, by its {@code from}: one of the three checks, or GateRook itself. */
  public static String foundBy(String from) {
    return switch (from) {
      case "tests" -> "Tests";
      case "code-review" -> "Code review";
      case "security" -> "Security review";
      default -> "GateRook";
    };
  }

  /**
   * A round's findings as plain text for the session that fixes them: each with who found it, the stage that caused it
   * and what shows it.
   */
  public static String findings(JsonNode findings) {
    StringBuilder out = new StringBuilder();
    int n = 0;
    for (JsonNode f : findings) {
      String cause = Stage.of(f.path("cause").asString("")).map(Stage::label).orElse("unknown");
      out.append(++n).append(". ").append(f.path("finding").asString()).append(" (found by ")
          .append(foundBy(f.path("from").asString(""))).append(", caused by: ").append(cause).append(")\n");
      if (f.path("evidence").isString()) {
        out.append("   What shows it: ").append(f.path("evidence").asString()).append('\n');
      }
    }
    return out.toString().strip();
  }

  /** Whether a check passed: its verdict, with no finding. */
  public static boolean passed(JsonNode check) {
    return check != null && "passed".equals(check.path("verdict").asString());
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
          line(out, "Expected", c.path("expected"));
          line(out, "Procedure", c.path("procedure"));
          line(out, "Repository", c.path("repository"));
          line(out, "Verification case ID", c.path("id"));
          line(out, "Method", c.path("method"));
          line(out, "Recipe", c.path("recipe"));
          line(out, "Selector", c.path("selector"));
          line(out, "Test file", c.path("testFile"));
          line(out, "RED assertion marker", c.path("expectedFailure"));
          items(out, "Capabilities", c.path("capabilities"), false);
        }
      }
      case IMPLEMENTATION -> {
        line(out, "What changed", report.path("summary"));
        items(out, "Deviations from the plan", report.path("deviations"), false);
        if (!report.path("checks").isEmpty()) {
          out.append("Its own checks:\n");
          for (JsonNode c : report.path("checks")) {
            out.append("- ").append(c.path("command").asString()).append(": ").append(c.path("result").asString())
                .append(c.path("detail").isString() ? ", " + c.path("detail").asString() : "").append('\n');
          }
        }
        line(out, "Rollback", report.path("rollback"));
        items(out, "Documents", report.path("documents"), false);
        items(out, "Still open", report.path("open"), false);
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

  public static String count(int n, String one, String many) {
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

  /**
   * A text without its outer white space; blank is none. Line breaks stay; other control characters are refused, and so
   * are invisible ones (bidirectional marks and overrides, zero-width characters, tags; see {@link InvisibleText}),
   * with which a text, or a rule the person adds from it, would read otherwise than it is.
   */
  private static String clean(String text, String field) {
    String stripped = text.replace("\r\n", "\n").strip();
    if (stripped.codePoints().anyMatch(c -> c != '\n' && c != '\t' && Character.isISOControl(c) || c == 0x2028
        || c == 0x2029) || InvisibleText.has(stripped)) {
      throw new IllegalArgumentException("Write " + field + " as plain text, without control characters or invisible "
          + "ones such as bidirectional marks and zero-width spaces.");
    }
    return stripped.isEmpty() ? null : stripped;
  }
}
