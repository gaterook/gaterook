package com.gaterook.core.development;

import com.gaterook.core.development.internal.git.GitRunner;
import com.gaterook.core.development.internal.git.GitRunner.GitException;
import com.gaterook.core.platform.GatewayPaths;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.PosixFilePermissions;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.HashMap;
import java.util.HexFormat;
import org.apache.commons.compress.archivers.tar.TarArchiveInputStream;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.regex.Pattern;
import org.springframework.stereotype.Component;

/** A local daemon runs one disposable immutable Git archive. The guest can bind its loopback but has no external route. */
@Component
final class VerificationRunner {
  private static final Pattern LINK = Pattern.compile("!?\\[[^]\\n]*]\\((?:<([^>]+)>|([^\\s()]+))(?:\\s+\"[^\"]*\")?\\)");
  private static final long SOURCE_BYTES = 512L * 1024 * 1024;
  private final Path temp;
  private final GitRunner git;
  private final GitRunner docker;

  @org.springframework.beans.factory.annotation.Autowired
  VerificationRunner(GatewayPaths paths) {
    this(paths.tmp(), GitRunner.forThisComputer().orElse(null), GitRunner.forProgram("docker").orElse(null));
  }

  VerificationRunner(Path temp, GitRunner git, GitRunner docker) {
    this.temp = temp;
    this.git = git == null ? null : git.withMaxOutput(8 * 1024 * 1024);
    this.docker = docker;
  }

  /** The image must already exist locally. It may include an offline dependency cache but no private credentials. */
  String environment(String recipe, Path repo, String tree) {
    if (Set.of("markdown-links", "manual-content", "agent-content").contains(recipe)) return "local-git";
    if (docker == null || !Files.exists(Path.of("/var/run/docker.sock"))) return "unavailable:local-docker";
    boolean maven = recipe.startsWith("maven-");
    String tag = System.getenv(maven ? "GATEROOK_VERIFICATION_MAVEN_IMAGE" : "GATEROOK_VERIFICATION_NODE_IMAGE");
    List<String> candidates;
    if (tag != null && !tag.isBlank()) {
      candidates = List.of(tag);
    } else if (maven) {
      candidates = List.of("gaterook-verification-maven:25", "maven:3.9-eclipse-temurin-25");
    } else {
      String pin = blob(repo, tree, ".nvmrc").strip().replaceFirst("^v", "");
      if (!pin.matches("[0-9]+(?:\\.[0-9]+){0,2}")) pin = "22";
      candidates = List.of("gaterook-verification-node:" + pin, "node:" + pin + "-alpine");
    }
    for (String imageName : candidates) {
      if (!imageName.matches("[a-zA-Z0-9][a-zA-Z0-9.:/@_-]{0,220}")) return "unavailable:runner-image";
      try {
        var inspected = docker(temp, null, Duration.ofSeconds(8), List.of("image", "inspect", "--format", "{{.Id}}", imageName));
        if (inspected.ok() && inspected.line().matches("sha256:[0-9a-f]{64}")) return "docker-linux/" + inspected.line();
      } catch (GitException ignored) { }
    }
    return "unavailable:" + candidates.getFirst();
  }

  String fileIdentity(Path repo, String tree, String path) {
    if (git == null || !tree.matches("[0-9a-f]{40,64}") || !VerificationRecipe.file(path)) return "";
    try {
      var value = git.run(repo, "--no-replace-objects", "ls-tree", "-z", tree, "--", ":(literal)" + path);
      var blob = Pattern.compile("^100(?:644|755) blob ([0-9a-f]{40,64})\\t").matcher(value.out());
      return value.ok() && !value.cut() && blob.find() ? blob.group(1) : "";
    } catch (GitException ex) {
      return "";
    }
  }

  private String blob(Path repo, String tree, String path) {
    String id = fileIdentity(repo, tree, path);
    if (id.isEmpty()) return "";
    try {
      var result = git.run(repo, "--no-replace-objects", "cat-file", "blob", id);
      return result.ok() && !result.cut() ? result.out() : "";
    } catch (GitException ignored) {
      return "";
    }
  }

  boolean onlyTestChanged(Path repo, String base, String tree, String test) {
    try {
      var result = git.run(repo, "--no-replace-objects", "diff", "--no-ext-diff", "--no-textconv", "--no-renames",
          "--name-only", "-z", base, tree);
      return result.ok() && !result.cut() && (result.out().isEmpty() || result.out().equals(test + "\0"));
    } catch (GitException ignored) {
      return false;
    }
  }

  private VerificationReports.Result links(Path repo, String tree, String file) {
    String body = blob(repo, tree, file);
    if (body.isBlank()) return VerificationReports.Result.outcome("inconclusive", "The selected Markdown file is missing, empty or too large.");
    var links = LINK.matcher(body);
    int count = 0, broken = 0;
    while (links.find()) {
      String url = links.group(1) != null ? links.group(1) : links.group(2);
      if (url.matches("^[A-Za-z][A-Za-z0-9+.-]*:.*") || url.startsWith("#") || url.startsWith("//")) continue;
      String path = url.split("[?#]", 2)[0].replace("%20", " ");
      if (path.isEmpty()) continue;
      if (++count > 512) return VerificationReports.Result.outcome("inconclusive", "The file exceeds the local link limit.");
      Path parent = Path.of(file).getParent();
      String target = (parent == null ? Path.of(path) : parent.resolve(path)).normalize().toString();
      if (!VerificationRecipe.file(target)) { broken++; continue; }
      try {
        if (!git.run(repo, "--no-replace-objects", "cat-file", "-e", tree + ":" + target).ok()) broken++;
      } catch (GitException ex) {
        return VerificationReports.Result.outcome("environment-blocked", "Git could not inspect the approved tree.");
      }
    }
    if (count == 0) return VerificationReports.Result.outcome("inconclusive", "No repository-relative inline links were discovered.");
    return new VerificationReports.Result(broken == 0 ? "passed" : "product-failure",
        broken == 0 ? "All discovered repository-relative links resolve in the approved tree."
            : broken + " repository-relative link(s) do not resolve.", broken == 0 ? 0 : 1, count, count - broken, broken, 0, false, "");
  }

  static String prerequisite(String env) {
    return env.equals("unavailable:local-docker") ? "Start the local Docker daemon and enable its local Unix socket."
        : "Install the reviewed offline runner image " + env.substring("unavailable:".length()) + " on the local daemon.";
  }

  VerificationReports.Result execute(VerificationEvidence.Check check, Path repo, java.util.function.BooleanSupplier authorized) {
    if (check.environment().startsWith("unavailable:")) {
      return VerificationReports.Result.outcome("environment-blocked", prerequisite(check.environment()));
    }
    if (check.recipe().equals("markdown-links")) return links(repo, check.repositoryTree(), check.selector());
    if (check.recipe().equals("agent-content")) {
      return blob(repo, check.repositoryTree(), check.selector()).isBlank()
          ? VerificationReports.Result.outcome("inconclusive", "The changed document is empty or could not be read.")
          : VerificationReports.Result.outcome("agent-reviewed", "The implementer reviewed this document on the recorded revision.");
    }
    if (check.recipe().equals("manual-content")) {
      return fileIdentity(repo, check.repositoryTree(), check.selector()).isEmpty()
          ? VerificationReports.Result.outcome("inconclusive", "The reviewed file is missing from this tree.")
          : VerificationReports.Result.outcome("manual-passed", "The desktop operator confirmed the content inspection.");
    }
    String base = check.phase().equals("red") ? check.baselineRepositoryTree() : check.repositoryTree();
    Path folder = null;
    try {
      folder = Files.createTempDirectory(temp, "verification-");
      Path archive = folder.resolve("source.tar");
      if (!archive(repo, base, "", archive)) return VerificationReports.Result.outcome("inconclusive", "Git could not export the approved tree exactly within the size limit. Check source size, export attributes and submodule entries.");
      List<String> args = new ArrayList<>(List.of("create", "--name", container(check.id()), "--rm", "--pull=never",
          "--network=none", "--read-only", "--user=65534:65534", "--cap-drop=ALL", "--security-opt=no-new-privileges",
          "--pids-limit=512", "--cpus=2", "--memory=8g", "--log-driver=none",
          "--tmpfs", "/work:rw,exec,nosuid,nodev,mode=1777,size=6144m", "--tmpfs", "/tmp:rw,nosuid,nodev,mode=1777,size=256m",
          "--workdir=/work", "--env=HOME=/work/home", "--env=CI=true", "--env=ELECTRON_SKIP_BINARY_DOWNLOAD=1",
          "--env=NG_BUILD_MAX_WORKERS=2", "--env=VITEST_MAX_WORKERS=2", "--env=MAVEN_OPTS=-Xmx2g", "--env=TMPDIR=/tmp", "--entrypoint=/bin/sh",
          "--mount", mount(archive, "/source.tar")));
      if (check.phase().equals("red") && !base.equals(check.repositoryTree())) {
        Path test = folder.resolve("test.tar");
        if (!archive(repo, check.repositoryTree(), check.testFile(), test)) return VerificationReports.Result.outcome("inconclusive", "The approved test could not be added to the baseline archive.");
        args.addAll(List.of("--mount", mount(test, "/test.tar")));
      }
      boolean wholeSuite = check.recipe().startsWith("npm-") || check.recipe().startsWith("maven-")
          && (check.selector().isEmpty() || check.selector().endsWith(":"));
      int seconds = wholeSuite ? 1800 : 600;
      // The outer deadline includes offline installation and report collection, even after a core crash.
      args.addAll(List.of(check.environment().substring("docker-linux/".length()), "-ec",
          "exec timeout -s KILL \"$1\" /bin/sh -ec \"$2\" verify \"$3\" \"$4\" \"$5\"", "verify",
          Integer.toString(seconds + 180), SCRIPT, check.recipe(), check.selector(), Integer.toString(seconds)));
      var created = docker(folder, folder, Duration.ofSeconds(30), args);
      if (!created.ok()) return VerificationReports.Result.outcome("environment-blocked",
          "The local daemon could not create the isolated container. Check its image and resource limits.");
      // The container now exists and revoke can remove it, including between this last check and start.
      if (!authorized.getAsBoolean()) return VerificationReports.Result.outcome("superseded",
          "Authorization or source changed before dispatch. Prepare a new check.");
      var reports = new VerificationReports(check.recipe(), check.selector(), check.expectedFailure(), check.assertionCase());
      var command = dockerArgs(folder, List.of("start", "--attach", container(check.id())));
      var result = docker.execLines(folder, Duration.ofSeconds(seconds + 210L), Map.of("DOCKER_CLI_HINTS", "false"),
          16 * 1024 * 1024, 512L * 1024 * 1024, reports::accept, command);
      if (result.cut()) reports.incomplete();
      if (!result.ok()) return VerificationReports.Result.outcome("environment-blocked", "The isolated runner could not start or finish. Check the daemon, image and memory limits.");
      return reports.result();
    } catch (IOException | GitException | IllegalArgumentException refused) {
      return VerificationReports.Result.outcome("environment-blocked", "The isolated check could not complete. Verify Git, the local image and runner resources, then retry.");
    } finally {
      cancel(check.id());
      if (folder != null) {
        try {
          Files.deleteIfExists(folder.resolve("source.tar"));
          Files.deleteIfExists(folder.resolve("test.tar"));
          Files.deleteIfExists(folder);
        } catch (IOException ignored) { }
      }
    }
  }

  private boolean archive(Path repo, String tree, String path, Path file) throws IOException, GitException {
    if (!tree.matches("[0-9a-f]{40,64}") || git == null) return false;
    var listing = git.run(repo, "--no-replace-objects", "ls-tree", "-rl", "-z", tree, "--", path.isEmpty() ? "." : ":(literal)" + path);
    if (!listing.ok() || listing.cut()) return false;
    long size = 0;
    Map<String, SourceBlob> objects = new HashMap<>();
    for (String entry : listing.out().split("\0")) {
      if (entry.isEmpty()) continue;
      int tab = entry.indexOf('\t');
      if (tab < 0) return false;
      String[] fields = entry.substring(0, tab).trim().split("\\s+");
      if (fields.length != 4 || !fields[1].equals("blob")) return false;
      String name = entry.substring(tab + 1);
      long bytes = Long.parseLong(fields[3]);
      if (!List.of("100644", "100755", "120000").contains(fields[0]) || !fields[2].matches("[0-9a-f]{40}|[0-9a-f]{64}") || bytes < 0) return false;
      objects.put(name, new SourceBlob(fields[0], fields[2], bytes));
      size += bytes;
      if (size > SOURCE_BYTES) return false;
    }
    var args = new ArrayList<>(List.of("--no-replace-objects", "archive", "--format=tar", "--output=" + file, tree));
    if (!path.isEmpty()) args.addAll(List.of("--", ":(literal)" + path));
    if (!git.run(repo, args.toArray(String[]::new)).ok() || !exactArchive(file, objects)) return false;
    // Only this regular archive is shared with the non-root guest. Its enclosing directory remains owner-only.
    Files.setPosixFilePermissions(file, PosixFilePermissions.fromString("r--r--r--"));
    return true;
  }

  private record SourceBlob(String mode, String oid, long bytes) {}

  private static boolean exactArchive(Path file, Map<String, SourceBlob> remaining) throws IOException {
    byte[] buffer = new byte[32 * 1024];
    try (var stream = new TarArchiveInputStream(new java.io.BufferedInputStream(Files.newInputStream(file)))) {
      for (var entry = stream.getNextEntry(); entry != null; entry = stream.getNextEntry()) {
        if (entry.isDirectory()) continue;
        var original = remaining.remove(entry.getName());
        if (original == null || entry.isSymbolicLink() != original.mode().equals("120000")) return false;
        var hash = MessageDigest.getInstance(original.oid().length() == 40 ? "SHA-1" : "SHA-256");
        hash.update(("blob " + original.bytes() + "\0").getBytes(StandardCharsets.US_ASCII));
        if (entry.isSymbolicLink()) {
          byte[] link = entry.getLinkName().getBytes(StandardCharsets.UTF_8);
          if (link.length != original.bytes()) return false;
          hash.update(link);
        } else {
          if (!entry.isFile() || entry.getSize() != original.bytes()
              || ((entry.getMode() & 0100) != 0) != original.mode().equals("100755")) return false;
          int n;
          while ((n = stream.read(buffer)) != -1) hash.update(buffer, 0, n);
        }
        if (!original.oid().equals(HexFormat.of().formatHex(hash.digest()))) return false;
      }
      return remaining.isEmpty();
    } catch (NoSuchAlgorithmException unavailable) {
      throw new IllegalStateException(unavailable);
    }
  }

  private static String mount(Path file, String target) {
    if (file.toString().contains(",") || file.toString().contains("\"")) throw new IllegalArgumentException();
    return "type=bind,source=" + file + ",target=" + target + ",readonly";
  }

  private static String container(String id) { return "gaterook-verify-" + id; }

  void cancel(String checkId) {
    if (docker == null) return;
    try {
      docker(temp, null, Duration.ofSeconds(5), List.of("rm", "-f", container(checkId)));
    } catch (GitException ignored) { }
  }

  private GitRunner.Result docker(Path cwd, Path config, Duration timeout, List<String> args) throws GitException {
    return docker.exec(cwd, timeout, Map.of("DOCKER_CLI_HINTS", "false"), dockerArgs(config, args));
  }

  private static String[] dockerArgs(Path config, List<String> args) {
    var command = new ArrayList<>(List.of("--host", "unix:///var/run/docker.sock", "--config",
        config == null ? "/dev/null" : config.toString()));
    command.addAll(args);
    return command.toArray(String[]::new);
  }

  // Static guest program; every user choice is an argv value. No repo paths or scripts execute on the host.
  private static final String SCRIPT = """
      mkdir -p /work/src /work/home
      cd /work/src
      tar -xf /source.tar
      if [ -f /test.tar ]; then tar -xf /test.tar; fi
      block() { printf 'ENVIRONMENT %s\\n' "$1"; echo 'EXIT 2'; exit 0; }
      recipe=$1
      selector=$2
      deadline=$3
      if [ "$recipe" = node-test ] || [ "$recipe" = npm-test ] || [ "$recipe" = npm-build ]; then
        command -v node >/dev/null || block node
        node -e 'const s=require("node:net").createServer();s.on("error",()=>process.exit(1));s.listen(0,"127.0.0.1",()=>s.close())' || block loopback
        if [ -f .nvmrc ]; then node -e 'const p=require("fs").readFileSync(".nvmrc","utf8").trim().replace(/^v/,"");if(!process.versions.node.startsWith(p+".") && p!==process.versions.node)process.exit(1)' || block node; fi
        if [ "$recipe" = node-test ]; then
          set -- node --test --test-reporter=junit --test-reporter-destination=/work/result.xml -- "$selector"
        else
          command -v npm >/dev/null || block npm
          if [ -f package.json ]; then
            pinned=$(node -p 'String(JSON.parse(require("fs").readFileSync("package.json")).packageManager || "")' 2>/dev/null) || block npm
            case "$pinned" in npm@*) required=${pinned#npm@}; required=${required%%+*}; [ "$(npm --version)" = "$required" ] || block npm;; esac
          fi
          if [ -f package-lock.json ]; then
            if [ -d /opt/gaterook-npm-cache ]; then cp -R /opt/gaterook-npm-cache /work/home/.npm || block workspace; fi
            npm ci --offline > /work/install.log 2>&1 || block npm-cache
          fi
          if [ "$recipe" = npm-build ]; then
            set -- npm --offline run build
            if [ -n "$selector" ]; then set -- "$@" --workspace "$selector"; fi
          else
            set -- npm pkg get scripts.test
            if [ -n "$selector" ]; then set -- "$@" --workspace "$selector"; fi
            script=$("$@" 2>/dev/null) || block npm
            set -- npm --offline test
            if [ -n "$selector" ]; then set -- "$@" --workspace "$selector"; fi
            case "$script" in
              *"ng test"*) set -- "$@" -- --reporters=junit --output-file=/work/result.xml;;
              *"vitest"*) set -- "$@" -- --reporter=junit --outputFile=/work/result.xml;;
              *) export NODE_OPTIONS="--test-reporter=junit --test-reporter-destination=/work/result.xml";;
            esac
          fi
        fi
      else
        command -v mvn >/dev/null && java -version >/dev/null 2>&1 || block maven
        mvn -version | grep -E 'Apache Maven (3\\.(9|[1-9][0-9])|[4-9]\\.)' >/dev/null || block maven
        if [ -d /opt/gaterook-m2 ]; then cp -R /opt/gaterook-m2 /work/home/.m2 || block workspace; fi
        find . -type d \\( -name surefire-reports -o -name failsafe-reports \\) -prune -exec rm -rf '{}' +
        set -- mvn -o -B -ntp -Dmaven.repo.local=/work/home/.m2/repository
        case "$selector" in *:*) module=${selector%%:*}; selector=${selector#*:}; set -- "$@" -pl "$module" -am;; esac
        if [ "$recipe" = maven-test ]; then
          if [ -n "$selector" ]; then set -- "$@" "-Dtest=$selector" -Dsurefire.failIfNoSpecifiedTests=false; fi
          set -- "$@" test
        else
          if [ -n "$selector" ]; then set -- "$@" '-Dsurefire.excludes=**/*' "-Dit.test=$selector" -Dfailsafe.failIfNoSpecifiedTests=false; fi
          set -- "$@" verify
        fi
      fi
      code=0
      timeout "$deadline" "$@" </dev/null >/work/command.log 2>&1 || code=$?
      echo "EXIT $code"
      if [ "$code" = 124 ]; then echo 'ENVIRONMENT timeout'
      elif [ "$code" != 0 ] && grep -Ei 'cannot access .*offline|offline mode|could not resolve' /work/command.log >/dev/null; then echo 'ENVIRONMENT maven-cache'
      elif [ "$code" != 0 ] && grep -Ei 'ERR_MODULE_NOT_FOUND|Cannot find module' /work/command.log >/dev/null; then echo 'ENVIRONMENT npm-cache'
      elif [ "$code" != 0 ] && grep -Ei 'operation not permitted|permission denied' /work/command.log >/dev/null; then echo 'ENVIRONMENT process'; fi
      emit() {
        [ -f "$2" ] && [ ! -L "$2" ] || return 0
        printf 'REPORT %s ' "$1"
        base64 < "$2" | tr -d '\\n'
        printf '\\n'
      }
      if [ "$recipe" = npm-build ]; then exit 0; fi
      if [ "$recipe" = node-test ] || [ "$recipe" = npm-test ]; then emit node /work/result.xml
      else
        find . -type f -name 'TEST-*.xml' \\( -path '*/target/surefire-reports/*' -o -path '*/target/failsafe-reports/*' \\) | while IFS= read -r f; do
          case "$f" in */failsafe-reports/*) emit failsafe "$f";; *) emit surefire "$f";; esac
        done
      fi
      """;
}
