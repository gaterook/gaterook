package com.gaterook.core.development;

import com.gaterook.core.platform.ProblemException;
import java.nio.file.Path;
import java.util.Set;
import java.util.regex.Pattern;

final class VerificationRecipe {
  static final String VERSION = "1";
  static final Set<String> PHASES = Set.of("check", "baseline", "red", "green", "refactor");
  static final Set<String> RECIPES = Set.of("node-test", "npm-test", "npm-build", "maven-test", "maven-verify", "markdown-links",
      "manual-content", "agent-content");
  private static final Pattern MAVEN = Pattern.compile("(?:(?:[a-zA-Z0-9_][a-zA-Z0-9_/-]{0,100}):)?"
      + "(?:[a-zA-Z_$][a-zA-Z0-9_$.]*(?:#[a-zA-Z_$][a-zA-Z0-9_$]*)?)?");

  static void validate(String recipe, String selector, String phase, String expected, String testFile, String profile) {
    if (!RECIPES.contains(recipe) || !PHASES.contains(phase) || selector.length() > 250) throw invalid("recipe");
    switch (recipe) {
      case "maven-test", "maven-verify" -> {
        if (!MAVEN.matcher(selector).matches() || selector.contains("//")) throw invalid("selector");
      }
      case "npm-test", "npm-build" -> {
        if (!selector.isEmpty() && !selector.matches("(?:@[a-zA-Z0-9._-]+/)?[a-zA-Z0-9][a-zA-Z0-9._-]*")) {
          throw invalid("selector");
        }
      }
      default -> {
        if (!file(selector)) throw invalid("selector");
        if (recipe.equals("markdown-links") && !selector.endsWith(".md")) throw invalid("selector");
        if (Set.of("manual-content", "agent-content").contains(recipe) && !Set.of("quick", "standard").contains(profile)) throw invalid("recipe");
      }
    }
    if (phase.equals("check")) {
      if (!testFile.isEmpty() || !expected.isEmpty()) throw invalid("phase");
    } else {
      if (!profile.equals("tdd") || !(recipe.equals("node-test") || recipe.startsWith("maven-"))) throw invalid("phase");
      if (!file(testFile) || expected.isBlank() || expected.length() > 160 || expected.chars().anyMatch(c -> c < 32)) {
        throw invalid("expectedFailure");
      }
      if (recipe.equals("node-test")) {
        if (!selector.equals(testFile) || !testFile.matches("(?i).*(?:[.]test[.]|[.]spec[.]|(?:^|/)test/[^/]+[.])[cm]?js")) {
          throw invalid("testFile");
        }
      } else if (!("/" + testFile).contains("/src/test/java/") || !testFile.endsWith(".java")
          || selector.isEmpty() || !selector.contains("#")
          || !testFile.endsWith("/" + selectedClass(selector) + ".java")) {
        throw invalid("testFile");
      }
    }
  }

  private static String selectedClass(String selector) {
    String cls = selector.substring(selector.indexOf(':') + 1, selector.indexOf('#'));
    return cls.substring(cls.lastIndexOf('.') + 1);
  }

  static boolean file(String path) {
    return !path.isBlank() && path.length() <= 250 && !path.startsWith("-") && !path.contains("\\")
        && !path.startsWith("/") && !path.contains("//") && !path.contains(":")
        && !path.chars().anyMatch(c -> c < 32 || c == 127) && !Path.of(path).normalize().toString().equals(".")
        && !path.startsWith("..") && Path.of(path).normalize().toString().equals(path);
  }

  static String command(String recipe, String selector) {
    return switch (recipe) {
      case "node-test" -> "node --test --test-reporter=junit --test-reporter-destination=/work/result.xml -- " + quoted(selector);
      case "npm-build" -> "npm --offline run build" + (selector.isEmpty() ? "" : " --workspace " + selector);
      case "npm-test" -> "npm --offline test" + (selector.isEmpty() ? "" : " --workspace " + selector);
      case "maven-test", "maven-verify" -> {
        String[] parts = selector.split(":", -1);
        String name = parts[parts.length - 1];
        yield "mvn -o -B -ntp -Dmaven.repo.local=/work/home/.m2/repository"
            + (parts.length == 2 ? " -pl " + parts[0] + " -am" : "")
            + (name.isEmpty() ? "" : recipe.equals("maven-test")
                ? " -Dtest=" + name + " -Dsurefire.failIfNoSpecifiedTests=false"
                : " '-Dsurefire.excludes=**/*' -Dit.test=" + name + " -Dfailsafe.failIfNoSpecifiedTests=false")
            + " " + (recipe.equals("maven-test") ? "test" : "verify");
      }
      case "markdown-links" -> "Check repository-relative Markdown links in " + selector;
      case "agent-content" -> "Record the agent’s review of the changed document " + selector;
      case "manual-content" -> "Confirm your inspection of " + selector;
      default -> throw invalid("recipe");
    };
  }

  private static String quoted(String argument) {
    return argument.matches("[a-zA-Z0-9_./-]+") ? argument : "'" + argument.replace("'", "'\\''") + "'";
  }

  private static ProblemException invalid(String field) {
    return ProblemException.unprocessable("Verification recipe", "Choose a supported recipe, selector and phase.",
        "/" + field);
  }
}
