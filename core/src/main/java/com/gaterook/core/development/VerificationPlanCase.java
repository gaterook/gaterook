package com.gaterook.core.development;

import com.gaterook.core.platform.ProblemException;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ObjectNode;

/** One independently verifiable local case of a reviewed TDD plan. It can cover multiple brief criteria. */
public record VerificationPlanCase(String id, String repository, String method, String recipe, String selector,
    String expected, String procedure, String testFile, String expectedFailure, String label, List<String> criteria) {

  /** Validate the optional recipe without interpreting an agent's free-text procedure as a command. */
  static void bind(ObjectNode c, List<String> repositories) {
    String repo = c.path("repository").asString(repositories.size() == 1 ? repositories.getFirst() : null);
    if (repo == null || !repositories.contains(repo)) {
      throw ProblemException.unprocessable("Test repository", "Choose a repository ID from the task.", "/cases");
    }
    c.put("repository", repo);
    boolean local = "local".equals(c.path("where").asString());
    String method = c.path("method").asString(local ? "tdd" : "check");
    c.put("method", method);
    String recipe = c.path("recipe").asString(null), selector = c.path("selector").asString(null);
    String test = c.path("testFile").asString(""), marker = c.path("expectedFailure").asString("");
    if ((recipe == null) != (selector == null) || !local && ("tdd".equals(method) || recipe != null)
        || recipe == null && (!test.isEmpty() || !marker.isEmpty())) {
      throw ProblemException.unprocessable("Test recipe", "Supply recipe and selector together for a local case.", "/cases");
    }
    if (recipe != null) {
      VerificationRecipe.validate(recipe, selector, "check", "", "", "tdd");
      if ("tdd".equals(method)) {
        // Validate the selector now even if the operator will supply the file or assertion later.
        String candidate = test.isEmpty() ? selector : test;
        if (test.isEmpty() && recipe.startsWith("maven-") && selector.contains("#")) {
          String type = selector.substring(selector.indexOf(':') + 1, selector.indexOf('#'));
          candidate = "src/test/java/" + type.substring(type.lastIndexOf('.') + 1) + ".java";
        }
        VerificationRecipe.validate(recipe, selector, "baseline", marker.isEmpty() ? "planned assertion" : marker,
            candidate, "tdd");
      } else if (!test.isEmpty() || !marker.isEmpty()) {
        throw ProblemException.unprocessable("Final check", "A final check uses its recipe and selector only.", "/cases");
      }
    }
    // A shared test and assertion is one obligation, even if the planner listed it under multiple criteria.
    String command = recipe == null ? c.path("procedure").asString().strip().replaceAll("\\s+", " ") : recipe;
    String expected = marker.isEmpty() ? c.path("expected").asString().strip().replaceAll("\\s+", " ") : marker;
    String key = RunService.digest(List.of(repo, method, c.path("where").asString(), command,
        selector == null ? "" : selector, test, expected));
    c.put("id", "check-" + key.substring(0, 16));
  }

  static List<VerificationPlanCase> local(JsonNode plan, List<String> criteria) {
    if (plan == null || !plan.path("bindCases").asBoolean(false)) return List.of();
    Map<String,VerificationPlanCase> found = new LinkedHashMap<>();
    for (JsonNode c : plan.path("cases")) {
      if (!"local".equals(c.path("where").asString())) continue;
      String id = c.path("id").asString();
      var matched = new LinkedHashSet<String>();
      VerificationPlanCase previous = found.get(id);
      if (previous != null) matched.addAll(previous.criteria());
      for (JsonNode n : c.path("criterionIds")) matched.add(n.asString());
      if (matched.isEmpty()) {
        for (JsonNode n : c.path("criteria")) {
          if (n.asInt() > 0 && n.asInt() <= criteria.size()) matched.add(criteria.get(n.asInt() - 1));
        }
      }
      found.put(id, new VerificationPlanCase(id, c.path("repository").asString(), c.path("method").asString(),
          c.path("recipe").asString(null), c.path("selector").asString(null), c.path("expected").asString(),
          c.path("procedure").asString(), c.path("testFile").asString(null), c.path("expectedFailure").asString(null),
          previous == null ? c.path("case").asString() : previous.label(), List.copyOf(matched)));
    }
    return List.copyOf(found.values());
  }

  boolean matches(String repository, String recipe, String selector, String testFile, String marker) {
    return this.repository.equals(repository) && (this.recipe == null ||
        this.recipe.equals(recipe) && this.selector.equals(selector))
        && (this.testFile == null || this.testFile.equals(testFile))
        && (this.expectedFailure == null || this.expectedFailure.equals(marker));
  }
}
