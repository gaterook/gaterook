package com.gaterook.core.development;

import static com.tngtech.archunit.lang.syntax.ArchRuleDefinition.noClasses;
import static org.assertj.core.api.Assertions.assertThat;

import com.tngtech.archunit.core.domain.JavaClasses;
import com.tngtech.archunit.core.importer.ClassFileImporter;
import com.tngtech.archunit.core.importer.ImportOption;
import org.junit.jupiter.api.Test;

/** Task runs, sessions, the broker and git work never learn which tracker a connection is: they use the SPI only. */
class DevelopmentBoundaryTest {

  private static final String BASE = "com.gaterook.core.development.internal.";
  private static final JavaClasses CLASSES = new ClassFileImporter()
      .withImportOption(ImportOption.Predefined.DO_NOT_INCLUDE_TESTS).importPackages("com.gaterook.core.development");

  @Test
  void theProvidersAreImported() {
    assertThat(CLASSES.contain(BASE + "tracker.jira.JiraTracker")).isTrue();
    assertThat(CLASSES.contain(BASE + "tracker.github.GitHubTracker")).isTrue();
  }

  @Test
  void runtimeCodeDoesNotDependOnAProvider() {
    noClasses().that().resideInAnyPackage(BASE + "run..", BASE + "session..", BASE + "broker..", BASE + "git..")
        .should().dependOnClassesThat().resideInAnyPackage(BASE + "tracker.jira..", BASE + "tracker.github..")
        .allowEmptyShould(true).check(CLASSES);
  }

  @Test
  void theProvidersDoNotDependOnEachOther() {
    noClasses().that().resideInAPackage(BASE + "tracker.jira..").should().dependOnClassesThat()
        .resideInAPackage(BASE + "tracker.github..").allowEmptyShould(true).check(CLASSES);
    noClasses().that().resideInAPackage(BASE + "tracker.github..").should().dependOnClassesThat()
        .resideInAPackage(BASE + "tracker.jira..").allowEmptyShould(true).check(CLASSES);
  }

  @Test
  void theSpiAndTheFacadeDoNotDependOnAProviderEither() {
    noClasses().that().resideInAPackage("com.gaterook.core.development").should().dependOnClassesThat()
        .resideInAnyPackage(BASE + "tracker.jira..", BASE + "tracker.github..").allowEmptyShould(true).check(CLASSES);
  }
}
