package com.gaterook.core.development.internal.run;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.gaterook.core.platform.ProblemException;
import java.util.Set;
import org.junit.jupiter.api.Test;

class WorkProfilesTest {

  @Test
  void lowRiskDocumentationDoesNotInheritUnrelatedReviewers() {
    assertThat(WorkProfiles.sensitive("Clarify the author field for this scoped regression in the Oracle guide")).isFalse();
    var off = WorkProfiles.off("quick", Set.of());
    var quick = WorkProfiles.policy("quick", off, false);
    assertThat(quick.reviewers()).isEmpty();
    assertThat(quick.stages()).containsExactly("implementation", "checks", "findings", "hand-off");
    assertThat(quick.requiredStages()).containsAll(quick.stages());
  }

  @Test
  void aDifferentScopeTriggersReviewWithoutChangingThePermissionMode() {
    for (String boundary : new String[] {"Remove authorization on this endpoint", "src/AccessScope.java",
        "src/CredentialStore.java", "tenant isolation", "db/migration/V123.sql", "change the public API"}) {
      assertThat(WorkProfiles.sensitive(boundary)).as(boundary).isTrue();
    }
    var off = WorkProfiles.off("standard", Set.of());
    assertThat(WorkProfiles.policy("standard", off, false).reviewers()).containsExactly("code-review");
    assertThat(WorkProfiles.policy("standard", off, true).reviewers()).containsExactly("code-review", "security");
  }

  @Test
  void aProfileRejectsConflictingOverridesWhileLegacyStageSelectionStillWorks() {
    assertThatThrownBy(() -> WorkProfiles.off("tdd", Set.of(Stage.TEST_PLAN))).isInstanceOf(ProblemException.class);
    assertThatThrownBy(() -> WorkProfiles.validate("other")).isInstanceOf(ProblemException.class);
    assertThat(WorkProfiles.off(null, Set.of(Stage.CHECKS))).containsExactlyInAnyOrder(Stage.CHECKS, Stage.FINDINGS);
    assertThat(WorkProfiles.policy(null, Set.of(), true)).isNull();
  }
}
