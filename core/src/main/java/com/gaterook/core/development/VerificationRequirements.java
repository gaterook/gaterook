package com.gaterook.core.development;

import com.gaterook.core.development.internal.git.Changes;
import com.gaterook.core.development.internal.git.GitRunner;
import com.gaterook.core.platform.ProblemException;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Set;

/** Local obligations derived from changed paths and the repository's pre-change layout. */
public final class VerificationRequirements {
  private VerificationRequirements() {}

  public record Obligation(String repository, String criterion, String recipe, String selector, String reason) {}

  static List<Obligation> scope(String id, Path repository, Changes.Review reviewed, String criterion, GitRunner git) {
    var paths = new LinkedHashSet<String>();
    var existing = new LinkedHashSet<String>();
    for (Changes.File change : reviewed.files()) {
      paths.add(change.path());
      if (change.from() != null) paths.add(change.from());
      if (!change.status().equals("deleted")) existing.add(change.path());
    }
    var manifests = new LinkedHashSet<>(List.of("pom.xml", "core/pom.xml", "ui/angular.json", "desktop/package.json"));
    for (String path : paths) {
      for (int slash = path.indexOf('/'); slash >= 0; slash = path.indexOf('/', slash + 1)) {
        manifests.add(path.substring(0, slash) + "/pom.xml");
      }
    }
    Set<String> layout = Set.of();
    if (!paths.isEmpty()) {
      List<String> args = new ArrayList<>(List.of("--literal-pathspecs", "ls-tree", "-r", "-z", "--name-only", reviewed.baseSha(), "--"));
      args.addAll(manifests);
      try {
        var listing = git.run(repository, args.toArray(String[]::new));
        if (!listing.ok() || listing.cut()) throw new GitRunner.GitException("Cannot read the repository layout.");
        layout = new LinkedHashSet<>(Arrays.asList(listing.out().split("\u0000")));
      } catch (GitRunner.GitException ex) {
        throw ProblemException.conflict("Verification requirements", "The pre-change repository layout could not be read. Refresh the worktree.");
      }
    }
    return resolve(id, criterion, paths, existing, layout);
  }

  static List<Obligation> resolve(String id, String criterion, Set<String> paths, Set<String> existing, Set<String> layout) {
    var result = new LinkedHashSet<Obligation>();
    var documents = new LinkedHashSet<Obligation>();
    boolean gateRook = layout.containsAll(Set.of("core/pom.xml", "ui/angular.json", "desktop/package.json"));
    boolean otherCode = false;
    for (String path : paths) {
      String top = path.split("/", 2)[0];
      if (path.toLowerCase(java.util.Locale.ROOT).endsWith(".md")) {
        if (existing.contains(path)) documents.add(new Obligation(id, criterion, "markdown-links", path,
            "Check the changed document. A Quick fix can also record a content inspection of this file."));
      } else if (path.endsWith(".txt") || path.endsWith(".rst")) {
        if (existing.contains(path)) documents.add(new Obligation(id, criterion, "manual-content", path,
            "Inspect the changed text against the acceptance criterion."));
      } else if (gateRook && (top.equals("ui") || top.equals("desktop"))) {
        result.add(new Obligation(id, criterion, "npm-test", top, "Run the changed workspace's test suite."));
        if (top.equals("ui")) result.add(new Obligation(id, criterion, "npm-build", top, "Build the changed Angular workspace."));
      } else if (path.endsWith(".java") || path.endsWith("pom.xml") || path.contains("/src/main/") || path.contains("/src/test/")) {
        String module = layout.stream().filter(p -> p.endsWith("/pom.xml"))
            .map(p -> p.substring(0, p.length() - "/pom.xml".length())).filter(p -> path.startsWith(p + "/"))
            .max(java.util.Comparator.comparingInt(String::length)).orElse("");
        result.add(new Obligation(id, criterion, "maven-test", module.isEmpty() ? "" : module + ":",
            "Verify the affected Maven module with its suite or a targeted test."));
      } else {
        otherCode = true;
      }
    }
    if (!otherCode && result.isEmpty()) result.addAll(documents);
    if (otherCode || result.isEmpty() && !paths.isEmpty()) {
      String test = existing.stream().filter(p -> p.matches(".*[.](?:test|spec)[.][cm]?js")).sorted().findFirst().orElse("");
      result.add(new Obligation(id, criterion, "node-test", test,
          "Select an affected automated test. A scoped npm or Maven test can also cover this change."));
    }
    return List.copyOf(result);
  }

  static boolean matches(Obligation required, VerificationEvidence.Check check, String profile) {
    String recipe = check.recipe(), selector = check.selector();
    if (required.recipe().equals("markdown-links")) {
      return required.selector().equals(selector) && (recipe.equals("markdown-links") ||
          !profile.equals("tdd") && Set.of("manual-content", "agent-content").contains(recipe));
    }
    if (required.recipe().equals("manual-content") && recipe.equals("agent-content")) {
      return !profile.equals("tdd") && required.selector().equals(selector);
    }
    if (required.recipe().equals("maven-test")) {
      return (recipe.equals("maven-test") || recipe.equals("maven-verify")) &&
          (required.selector().isEmpty() || selector.startsWith(required.selector()));
    }
    if (required.recipe().equals("node-test")) {
      return recipe.equals("npm-test") || recipe.startsWith("maven-") ||
          recipe.equals("node-test") && (required.selector().isEmpty() || required.selector().equals(selector));
    }
    return required.recipe().equals(recipe) && required.selector().equals(selector);
  }
}
