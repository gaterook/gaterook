package com.gaterook.core.development;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.junit.jupiter.api.Assumptions.assumeTrue;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

import com.gaterook.core.development.internal.git.GitRunner;
import com.gaterook.core.platform.HmacKeys;
import com.gaterook.core.platform.Masker;
import com.gaterook.core.platform.ProblemException;
import com.gaterook.core.platform.RowMac;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Clock;
import java.util.Base64;
import java.util.List;
import java.util.Map;
import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import tools.jackson.databind.json.JsonMapper;

class VerificationEvidenceTest {
  private static final String RUN = "fixture-run";
  private static final String FILE = "test/behavior.test.cjs";
  private static final String MARKER = "expected greeting";
  @TempDir Path temp;
  Path repo;
  GitRunner git;
  JdbcTemplate db;
  VerificationRunner runner;
  VerificationEvidence evidence;
  RunService.VerificationTarget target;
  private String tree;

  @BeforeEach void setup() throws Exception {
    git = GitRunner.forThisComputer().orElseThrow();
    repo = Files.createDirectory(temp.resolve("fixture"));
    assertThat(git.run(repo, "init").ok()).isTrue();
    Files.createDirectories(repo.resolve("test"));
    Files.writeString(repo.resolve("feature.cjs"), "module.exports = 'before';\n");
    target = mock(RunService.VerificationTarget.class);
    when(target.criteria()).thenReturn(List.of("task"));
    when(target.criterionLabels()).thenReturn(Map.of("task", "Greeting"));
    when(target.mode()).thenReturn("ask");
    when(target.state()).thenReturn("idle");
    when(target.workProfile()).thenReturn("tdd");
    when(target.round()).thenReturn(1);
    snapshot();
    when(target.tddAnchor()).thenReturn(new RunService.TddAnchor("accepted-plan", tree, Map.of("fixture", tree)));
    var runs = mock(RunService.class);
    when(runs.verificationTarget(RUN)).thenReturn(target);
    @SuppressWarnings("unchecked") ObjectProvider<RunService> provider = mock(ObjectProvider.class);
    when(provider.getObject()).thenReturn(runs);
    var source = new DriverManagerDataSource("jdbc:sqlite:" + temp.resolve("test.db"));
    db = new JdbcTemplate(source);
    db.execute("CREATE TABLE development_verification(run_id TEXT PRIMARY KEY,revision INTEGER,attempts TEXT,mac BLOB)");
    HmacKeys key = mock(HmacKeys.class);
    org.mockito.Mockito.doAnswer(inv -> hmac(inv.getArgument(1, byte[].class))).when(key)
        .mac(org.mockito.ArgumentMatchers.any(),org.mockito.ArgumentMatchers.any());
    org.mockito.Mockito.doAnswer(inv -> java.security.MessageDigest.isEqual(hmac(inv.getArgument(1, byte[].class)),
        inv.getArgument(2, byte[].class))).when(key).verify(org.mockito.ArgumentMatchers.any(),
            org.mockito.ArgumentMatchers.any(),org.mockito.ArgumentMatchers.any());
    var json = JsonMapper.builder().build();
    var ledger = new VerificationLedger(source, new RowMac(key,json), json, new DataSourceTransactionManager(source));
    runner = new VerificationRunner(temp, git, GitRunner.forProgram("docker").orElse(null));
    evidence = new VerificationEvidence(provider, ledger, runner, Masker.standard(), Clock.systemUTC());
  }

  private static byte[] hmac(byte[] data) throws Exception {
    Mac mac = Mac.getInstance("HmacSHA256");
    mac.init(new SecretKeySpec(new byte[32], "HmacSHA256"));
    return mac.doFinal(data);
  }

  private void snapshot() throws Exception {
    assertThat(git.run(repo,"add","-A").ok()).isTrue();
    tree = git.run(repo,"write-tree").line();
    when(target.tree()).thenReturn(tree);
    when(target.repositories()).thenReturn(List.of(new RunService.VerificationRepository("fixture", repo, tree)));
  }

  private VerificationEvidence.Check prepare(String phase) {
    return evidence.prepare(RUN, new VerificationEvidence.Request(tree,"fixture","task","node-test",FILE,phase,MARKER,FILE));
  }

  private VerificationEvidence.Check finish(String phase) {
    return evidence.execute(RUN, prepare(phase).id(), tree);
  }

  @Test void aRevokedAgentGrantCannotFinishOrBeReusedAsProof() {
    var baseline = prepare("baseline");
    var calls = new java.util.concurrent.atomic.AtomicInteger();
    var done = evidence.execute(RUN, baseline.id(), tree, false, () -> calls.incrementAndGet() == 1, c -> {});
    assertThat(done.outcome()).isEqualTo("superseded");
    assertThat(evidence.redReady(RUN, "task", target.tddAnchor())).isFalse();
  }

  @Test void repeatingAnAgentBaselineKeepsTheSameSliceForThisSnapshot() {
    var request = new VerificationEvidence.Request(tree, "fixture", "task", "node-test", FILE, "baseline", MARKER, FILE);
    var baseline = evidence.prepareCheck(RUN, request, true);
    var done = evidence.execute(RUN, baseline.id(), tree, false, () -> true, c -> {});
    assertThat(done.outcome()).isEqualTo("baseline-captured");
    assertThat(evidence.prepareCheck(RUN, request, true).id()).isEqualTo(baseline.id());
  }

  @Test void aDockerFixtureExecutesRedThenTheSameGreenAgainstTheActualListener() throws Exception {
    assumeTrue(runner.environment("node-test", repo, tree).startsWith("docker-linux/"), "Local test image unavailable");
    assertThat(finish("baseline").outcome()).isEqualTo("baseline-captured");
    Files.writeString(repo.resolve(FILE), """
        const t = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs');
        const net = require('node:net');
        t('isolated greeting', async () => {
          assert.equal(fs.existsSync('/var/run/docker.sock'), false);
          const listener = net.createServer(s => s.end('ok'));
          await new Promise((resolve, reject) => { listener.on('error', reject); listener.listen(0,'127.0.0.1',resolve); });
          try {
            const client = net.connect(listener.address().port,'127.0.0.1');
            let actual = ''; for await (const chunk of client) actual += chunk;
            assert.equal(actual, 'ok');
          } finally { listener.close(); }
          assert.equal(require('../feature.cjs'), 'after', 'expected greeting');
        });
        """);
    snapshot();
    var red = finish("red");
    assertThat(red.outcome()).as(red.diagnostic()).isEqualTo("expected-red");
    assertThat(red.reconstructed()).isFalse();
    assertThat(red.failed()).isOne();
    Files.writeString(repo.resolve("feature.cjs"), "module.exports = 'after';\n");
    snapshot();
    var green = finish("green");
    assertThat(green.outcome()).as(green.diagnostic()).isEqualTo("passed");
    assertThat(green.passed()).isOne();
    assertThat(green.assertionCase()).isEqualTo(red.assertionCase());
    Files.writeString(repo.resolve(FILE), "require('node:test')('different test',()=>{});");
    snapshot();
    assertThatThrownBy(() -> prepare("refactor")).isInstanceOf(ProblemException.class);
  }

  @Test void explicitConfirmationCannotExecuteAfterRevocationPermissionOrSnapshotChange() throws Exception {
    var check = prepare("baseline");
    assertThat(prepare("baseline").id()).isEqualTo(check.id());
    assertThat(evidence.revoke(RUN, check.id()).outcome()).isEqualTo("revoked");
    assertThat(evidence.execute(RUN, check.id(), tree).outcome()).isEqualTo("revoked");
    when(target.mode()).thenReturn("plan");
    assertThatThrownBy(() -> prepare("baseline")).isInstanceOf(ProblemException.class);
    when(target.mode()).thenReturn("ask");
    var approved = prepare("baseline");
    assertThat(approved.id()).isNotEqualTo(check.id());
    when(target.mode()).thenReturn("edit");
    assertThatThrownBy(() -> evidence.execute(RUN, approved.id(), tree)).isInstanceOf(ProblemException.class);
    when(target.mode()).thenReturn("ask");
    Files.writeString(repo.resolve("feature.cjs"), "module.exports = 'changed';");
    snapshot();
    assertThatThrownBy(() -> evidence.execute(RUN, approved.id(), tree)).isInstanceOf(ProblemException.class);
    assertThatThrownBy(() -> evidence.execute(RUN, "another-runs-id", tree)).isInstanceOf(ProblemException.class);
    db.update("UPDATE development_verification SET attempts='[]'");
    assertThatThrownBy(() -> evidence.view(RUN)).isInstanceOf(ProblemException.class);
  }

  @Test void quickContentCanBeVerifiedWithoutInventingTestCases() throws Exception {
    when(target.workProfile()).thenReturn("quick");
    Files.writeString(repo.resolve("guide.md"), "[Works](feature.cjs)\n[Broken](absent.md)\n");
    snapshot();
    var request = new VerificationEvidence.Request(tree, "fixture", "task", "markdown-links", "guide.md", "check", "", "");
    var result = evidence.execute(RUN, evidence.prepare(RUN,request).id(), tree);
    assertThat(result.outcome()).isEqualTo("product-failure");
    assertThat(result.passed()).isOne();
    assertThat(result.failed()).isOne();
  }

  @Test void localNpmSuitedTestAndBuildHaveDifferentEvidence() throws Exception {
    assumeTrue(runner.environment("node-test", repo, tree).startsWith("docker-linux/"), "Local test image unavailable");
    when(target.workProfile()).thenReturn("standard");
    Files.writeString(repo.resolve("package.json"), """
        {"name":"fixture","scripts":{"test":"node --test","build":"node feature.cjs"}}
        """);
    Files.writeString(repo.resolve(FILE), "require('node:test')('existing case',()=>{});");
    snapshot();
    var request = new VerificationEvidence.Request(tree, "fixture", "task", "npm-test", "", "check", "", "");
    var tested = evidence.execute(RUN, evidence.prepare(RUN,request).id(), tree);
    assertThat(tested.outcome()).as(tested.diagnostic()).isEqualTo("passed");
    assertThat(tested.passed()).isOne();
    request = new VerificationEvidence.Request(tree, "fixture", "task", "npm-build", "", "check", "", "");
    var built = evidence.execute(RUN, evidence.prepare(RUN,request).id(), tree);
    assertThat(built.outcome()).as(built.diagnostic()).isEqualTo("build-passed");
    assertThat(built.passed()).isZero();
  }

  private void writeMavenProject() throws Exception {
    Files.writeString(repo.resolve("pom.xml"), """
        <project xmlns="http://maven.apache.org/POM/4.0.0"><modelVersion>4.0.0</modelVersion>
        <groupId>fixture</groupId><artifactId>verification</artifactId><version>1</version>
        <properties><maven.compiler.release>25</maven.compiler.release><junit.version>5.12.2</junit.version>
        <surefire.version>3.5.3</surefire.version></properties>
        <profiles><profile><id>project-cache</id><activation><file>
        <exists>/opt/gaterook-m2/repository/org/junit/jupiter/junit-jupiter/6.0.3/junit-jupiter-6.0.3.pom</exists>
        </file></activation><properties><junit.version>6.0.3</junit.version><surefire.version>3.5.6</surefire.version></properties>
        <build><plugins>
        <plugin><artifactId>maven-resources-plugin</artifactId><version>3.5.0</version></plugin>
        <plugin><artifactId>maven-compiler-plugin</artifactId><version>3.15.0</version></plugin>
        <plugin><artifactId>maven-jar-plugin</artifactId><version>3.5.1</version></plugin>
        </plugins></build></profile></profiles>
        <dependencies><dependency><groupId>org.junit.jupiter</groupId><artifactId>junit-jupiter</artifactId>
        <version>${junit.version}</version><scope>test</scope></dependency></dependencies><build><plugins>
        <plugin><groupId>org.apache.maven.plugins</groupId><artifactId>maven-surefire-plugin</artifactId><version>${surefire.version}</version></plugin>
        <plugin><groupId>org.apache.maven.plugins</groupId><artifactId>maven-failsafe-plugin</artifactId><version>${surefire.version}</version>
        <executions><execution><goals><goal>integration-test</goal><goal>verify</goal></goals></execution></executions></plugin>
        </plugins></build></project>
        """);
  }

  @Test
  @org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable(named = "GATEROOK_VERIFICATION_MAVEN_IMAGE",
      matches = ".+")
  void newJavaApiGoesFromAnObservedMissingContractToWorkingBehaviorWithTheSameJUnitTest() throws Exception {
    writeMavenProject();
    snapshot();
    when(target.tddAnchor()).thenReturn(new RunService.TddAnchor("java-api-plan", tree, Map.of("fixture", tree)));
    String file = "src/test/java/fixture/SeatLabelsTest.java";
    String selector = "fixture.SeatLabelsTest#formatsSeatNumbers";
    String marker = "Missing public SeatLabels.format(int)";
    java.util.function.Function<String, VerificationEvidence.Check> verify = phase -> {
      var request = new VerificationEvidence.Request(tree, "fixture", "task", "maven-test", selector, phase, marker, file);
      return evidence.execute(RUN, evidence.prepare(RUN, request).id(), tree);
    };
    var baseline = verify.apply("baseline");
    assertThat(baseline.outcome()).isEqualTo("baseline-captured");
    Path test = repo.resolve(file);
    Files.createDirectories(test.getParent());
    Files.writeString(test, """
        package fixture;
        import static org.junit.jupiter.api.Assertions.*;
        import java.lang.reflect.Method;
        import org.junit.jupiter.api.Test;
        class SeatLabelsTest {
          @Test void formatsSeatNumbers() throws Exception {
            Method format;
            try {
              format = Class.forName("fixture.SeatLabels").getMethod("format", int.class);
            } catch (ClassNotFoundException | NoSuchMethodException missing) {
              throw new AssertionError("Missing public SeatLabels.format(int)", missing);
            }
            assertEquals(String.class, format.getReturnType());
            assertEquals("Seat 7", format.invoke(null, 7));
            assertEquals("Seat 21", format.invoke(null, 21));
          }
        }
        """);
    snapshot();
    var red = verify.apply("red");
    assertThat(red.outcome()).as(red.diagnostic()).isEqualTo("expected-red");
    assertThat(red.failed()).isOne();
    assertThat(red.reconstructed()).isFalse();

    Path implementation = repo.resolve("src/main/java/fixture/SeatLabels.java");
    Files.createDirectories(implementation.getParent());
    String source = """
        package fixture;
        public final class SeatLabels {
          public static String format(int number) { return "Seat" + number; }
        }
        """;
    Files.writeString(implementation, source);
    snapshot();
    var wrongBehavior = verify.apply("green");
    assertThat(wrongBehavior.outcome()).as(wrongBehavior.diagnostic()).isEqualTo("product-failure");
    assertThat(evidence.satisfied(RUN, target)).isFalse();
    Files.writeString(implementation, source.replace("\"Seat\"", "\"Seat \""));
    snapshot();
    var green = verify.apply("green");
    assertThat(green.outcome()).as(green.diagnostic()).isEqualTo("passed");
    assertThat(green.passed()).isOne();
    assertThat(green.assertionCase()).isNotBlank().isEqualTo(red.assertionCase());
    assertThat(green.testBlob()).isEqualTo(red.testBlob());
    assertThat(evidence.satisfied(RUN, target)).isTrue();
  }

  @Test void aLateBaselineUsesThePreWriteTreeAndAChangedPlanInvalidatesTheApproval() throws Exception {
    String original = tree;
    Files.writeString(repo.resolve("feature.cjs"), "module.exports = 'already implemented';");
    snapshot();
    var captured = finish("baseline");
    assertThat(captured.baselineTree()).isEqualTo(original).isNotEqualTo(captured.tree());
    assertThat(captured.baselineRepositoryTree()).isEqualTo(original);
    assertThat(captured.reconstructed()).isTrue();
    var pending = prepare("baseline");
    when(target.tddAnchor()).thenReturn(new RunService.TddAnchor("revised-plan", tree, Map.of("fixture",tree)));
    assertThatThrownBy(() -> evidence.execute(RUN, pending.id(), tree)).isInstanceOf(ProblemException.class);
    assertThatThrownBy(() -> prepare("red")).isInstanceOf(ProblemException.class);
    assertThat(evidence.satisfied(RUN, target)).isFalse();
  }

  @Test void reconstructedRedUsesTheFrozenProductionBaselineAndAnUnchangedTest() throws Exception {
    assumeTrue(runner.environment("node-test", repo, tree).startsWith("docker-linux/"), "Local test image unavailable");
    var base = finish("baseline");
    Files.writeString(repo.resolve(FILE), """
        require('node:test')('greeting',()=>require('node:assert/strict').equal(require('../feature.cjs'),'after','expected greeting'));
        """);
    Files.writeString(repo.resolve("feature.cjs"), "module.exports='after';");
    snapshot();
    var red = finish("red");
    assertThat(red.outcome()).as(red.diagnostic()).isEqualTo("expected-red");
    assertThat(red.reconstructed()).isTrue();
    assertThat(red.baselineTree()).isEqualTo(base.tree());
    assertThat(evidence.redReady(RUN,"task",target.tddAnchor())).isTrue();
    assertThat(evidence.redReady(RUN,"task",new RunService.TddAnchor("other-plan", tree, Map.of("fixture",tree)))).isFalse();
    assertThat(finish("green").outcome()).isEqualTo("passed");
    prepare("baseline");
    assertThat(evidence.redReady(RUN,"task",target.tddAnchor())).isFalse();
    assertThatThrownBy(() -> prepare("green")).isInstanceOf(ProblemException.class);
  }

  @Test
  @org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable(named = "GATEROOK_VERIFICATION_MAVEN_IMAGE",
      matches = ".+")
  void anOfflineMavenRunnerExecutesTheRealFailsafeListenerAndRejectsStaleBuildReports() throws Exception {
    when(target.workProfile()).thenReturn("standard");
    writeMavenProject();
    Path test = repo.resolve("src/test/java/fixture/ListenerIT.java");
    Files.createDirectories(test.getParent());
    Files.writeString(test, """
        package fixture;
        import org.junit.jupiter.api.Test;
        import java.net.*;
        class ListenerIT {
          @Test void listens() throws Exception {
            try (var server = new ServerSocket(0, 2, InetAddress.getLoopbackAddress());
                 var client = new Socket(server.getInetAddress(),server.getLocalPort());
                 var peer = server.accept()) {
              org.junit.jupiter.api.Assertions.assertTrue(peer.isConnected());
            }
          }
        }
        """);
    Files.writeString(test.resolveSibling("UnrelatedTest.java"), """
        package fixture;
        class UnrelatedTest {
          @org.junit.jupiter.api.Test void wouldFailIfTheWholeUnitSuiteRan() {
            org.junit.jupiter.api.Assertions.fail("Unrelated unit suite must not run for a selected Failsafe case");
          }
        }
        """);
    Path stale = repo.resolve("target/failsafe-reports/TEST-Stale.xml");
    Files.createDirectories(stale.getParent());
    Files.writeString(stale, "<testsuite><testcase classname='Stale' name='fake'/></testsuite>");
    snapshot();
    var request = new VerificationEvidence.Request(tree, "fixture", "task", "maven-verify", "fixture.ListenerIT#listens", "check", "", "");
    var report = evidence.execute(RUN,evidence.prepare(RUN,request).id(),tree);
    assertThat(report.outcome()).as(report.diagnostic()).isEqualTo("passed");
    assertThat(report.discovered()).isOne();
    request = new VerificationEvidence.Request(tree, "fixture", "task", "maven-verify", "Stale", "check", "", "");
    var missing = evidence.execute(RUN,evidence.prepare(RUN,request).id(),tree);
    assertThat(missing.outcome()).as(missing.diagnostic()).isEqualTo("inconclusive");
    assertThat(missing.passed()).isZero();
  }

  @Test void aGitArchiveThatSilentlyDropsAnApprovedFileCannotEarnAPass() throws Exception {
    assumeTrue(runner.environment("node-test", repo, tree).startsWith("docker-linux/"), "Local test image unavailable");
    when(target.workProfile()).thenReturn("standard");
    Files.writeString(repo.resolve(".gitattributes"), "feature.cjs export-ignore\n");
    Files.writeString(repo.resolve(FILE), "require('node:test')('unrelated passing assertion',()=>{});");
    snapshot();
    var selected = new VerificationEvidence.Request(tree, "fixture", "task", "node-test", FILE, "check", "", "");
    var check = evidence.execute(RUN, evidence.prepare(RUN,selected).id(), tree);
    assertThat(check.outcome()).isEqualTo("inconclusive");
    assertThat(check.discovered()).isZero();
  }

  @Test void streamingReportTransportBoundsEachLineWithoutTruncatingAValidMultiSuiteRun() throws Exception {
    var program = new GitRunner(Path.of(System.getProperty("java.home"), "bin",
        System.getProperty("os.name").startsWith("Windows") ? "java.exe" : "java"), Map::of);
    Path emitter = temp.resolve("Emit.java");
    Files.writeString(emitter, """
        class Emit {
          public static void main(String[] args) {
            String line = "x".repeat(2048);
            for (int i = 0; i < 9000; i++) System.out.println(line);
          }
        }
        """);
    var seen = new java.util.concurrent.atomic.AtomicInteger();
    var complete = program.execLines(temp, java.time.Duration.ofSeconds(30), Map.of(), 4096, 20 * 1024 * 1024,
        line -> seen.incrementAndGet(), emitter.toString());
    assertThat(complete.ok()).isTrue();
    assertThat(complete.cut()).isFalse();
    assertThat(seen.get()).isEqualTo(9000);
    var limited = program.execLines(temp, java.time.Duration.ofSeconds(30), Map.of(), 512, 1024,
        line -> { throw new AssertionError("An oversized incomplete line reached the parser"); }, emitter.toString());
    assertThat(limited.cut()).isTrue();
  }

  @Test void aBuildBannerAnEmptySelectorSkippedCasesAndAFlakyRerunCannotSatisfyTests() {
    var blank = VerificationReports.parse(List.of("EXIT 0"), "maven-test", "", "", "");
    assertThat(blank.outcome()).isEqualTo("inconclusive");
    String failedXml = "<testsuite><testcase classname='Fixture' name='works'><failure type='java.lang.AssertionError'"
        + " message='sensitive fixture value'>sensitive fixture value</failure></testcase></testsuite>";
    var assertion = VerificationReports.parse(List.of("EXIT 1", "REPORT surefire "
        + Base64.getEncoder().encodeToString(failedXml.getBytes(StandardCharsets.UTF_8))), "maven-test", "Fixture", "", "");
    assertThat(assertion.outcome()).isEqualTo("product-failure");
    assertThat(assertion.diagnostic()).contains("Fixture / works").doesNotContain("sensitive fixture value");
    String xml = "<testsuite><testcase classname='Fixture' name='works'><flakyFailure/></testcase></testsuite>";
    var report = "REPORT surefire " + Base64.getEncoder().encodeToString(xml.getBytes(StandardCharsets.UTF_8));
    assertThat(VerificationReports.parse(List.of("EXIT 0", report), "maven-test", "Other", "", "").outcome()).isEqualTo("inconclusive");
    assertThat(VerificationReports.parse(List.of("EXIT 0", report), "maven-test", "Fixture", "", "").outcome()).isEqualTo("inconclusive");
    assertThat(VerificationReports.parse(List.of("EXIT 0", report), "maven-verify", "", "", "").outcome()).isEqualTo("inconclusive");
    assertThat(VerificationReports.parse(List.of("EXIT 0"), "npm-build", "", "", "").outcome()).isEqualTo("build-passed");
  }
}
