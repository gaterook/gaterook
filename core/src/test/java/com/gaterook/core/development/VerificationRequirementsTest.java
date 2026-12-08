package com.gaterook.core.development;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

import java.util.List;
import java.util.Set;
import org.junit.jupiter.api.Test;

class VerificationRequirementsTest {
  @Test void anIsolatedNodeChangeInTheMonorepoDoesNotRequireTheAngularBuild() {
    var paths = Set.of("workflow-qa/feature.mjs", "workflow-qa/feature.test.mjs");
    var required = VerificationRequirements.resolve("repo", "task", paths, paths,
        Set.of("core/pom.xml", "ui/angular.json", "desktop/package.json"));
    assertThat(required).singleElement().satisfies(o -> {
      assertThat(o.recipe()).isEqualTo("node-test");
      assertThat(o.selector()).isEqualTo("workflow-qa/feature.test.mjs");
    });
  }

  @Test void aBuildAndATestCoverTheChangedWorkspaceOnceAcrossAllCriteria() {
    var paths = Set.of("ui/src/main.ts");
    var required = VerificationRequirements.resolve("edited", "search", paths, paths,
        Set.of("core/pom.xml", "ui/angular.json", "desktop/package.json"));
    var target = new RunService.VerificationTarget("combined", "standard", 1, "ask", "idle",
        List.of(new RunService.VerificationRepository("edited", null, "current"),
            new RunService.VerificationRepository("untouched", null, "other")), List.of("search", "sort"), java.util.Map.of(), required, null, List.of());
    var one = pass("search", "npm-test", "ui");
    var two = pass("sort", "npm-test", "ui");
    assertThat(VerificationEvidence.satisfied(target, List.of(one, two))).isFalse();
    var build = pass("search", "npm-build", "ui");
    when(build.outcome()).thenReturn("build-passed");
    assertThat(VerificationEvidence.satisfied(target, List.of(one, two, build))).isTrue();
    var wrong = pass("sort", "markdown-links", "README.md");
    assertThat(VerificationEvidence.satisfied(target, List.of(one, wrong, build))).isFalse();
    when(two.repositoryTree()).thenReturn("old");
    assertThat(VerificationEvidence.satisfied(target, List.of(one, two, build))).isFalse();
  }

  private VerificationEvidence.Check pass(String criterion, String recipe, String selector) {
    var c = mock(VerificationEvidence.Check.class);
    when(c.criterion()).thenReturn(criterion);
    when(c.repository()).thenReturn("edited");
    when(c.repositoryTree()).thenReturn("current");
    when(c.workProfile()).thenReturn("standard");
    when(c.policyVersion()).thenReturn("1");
    when(c.recipeVersion()).thenReturn(VerificationRecipe.VERSION);
    when(c.phase()).thenReturn("check");
    when(c.recipe()).thenReturn(recipe);
    when(c.selector()).thenReturn(selector);
    when(c.outcome()).thenReturn("passed");
    return c;
  }
}
