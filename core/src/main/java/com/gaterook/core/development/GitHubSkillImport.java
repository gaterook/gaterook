package com.gaterook.core.development;

import com.gaterook.connector.api.ConnectorException;
import com.gaterook.connector.api.ExecContext;
import com.gaterook.connectors.support.egress.AddressPolicy;
import com.gaterook.connectors.support.egress.EgressClients;
import com.gaterook.connectors.support.egress.EgressSpec;
import com.gaterook.core.platform.ProblemException;
import java.net.URI;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashSet;
import java.util.HexFormat;
import java.util.List;
import java.util.Map;
import java.util.concurrent.Semaphore;
import java.util.regex.Pattern;
import java.util.stream.Collectors;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.stereotype.Service;
import tools.jackson.core.JacksonException;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;

/** Reads regular SKILL.md files from one immutable public GitHub revision without a checkout or credentials. */
@Service
public final class GitHubSkillImport {
  private static final String API = "https://api.github.com/repos/";
  private static final String RAW = "https://raw.githubusercontent.com/";
  private static final String MEDIA = "application/vnd.github+json";
  private static final Pattern SHA = Pattern.compile("[0-9a-f]{40}");
  private static final Duration REQUEST_TIMEOUT = Duration.ofSeconds(8);
  private static final Duration IMPORT_TIMEOUT = Duration.ofSeconds(45);
  private static final int TREE_BYTES = 3 * 1024 * 1024;

  @FunctionalInterface
  interface Get {
    ExecContext.EgressResponse send(URI uri, String accept, int maxBytes, Duration timeout) throws ConnectorException;
  }
  private record Source(String repository, List<String> branchAndFolder) {}
  private record Revision(String sha, List<String> folder) {}
  private record Blob(String path, String sha, int size) {}
  private final Get get;
  private final JsonMapper json;
  private final Semaphore slots = new Semaphore(2);

  @Autowired
  public GitHubSkillImport(EgressClients egress, JsonMapper json) {
    EgressSpec spec = new EgressSpec("github-skill-import", AddressPolicy.builder().neverLoopback().build(),
        Duration.ofSeconds(4), REQUEST_TIMEOUT, EgressSpec.Tls.PLATFORM);
    this.get = (uri, accept, maxBytes, timeout) -> egress.send(spec, new ExecContext.EgressRequest("GET", uri,
        Map.of("Accept", List.of(accept)), null, timeout), maxBytes);
    this.json = json;
  }

  GitHubSkillImport(Get get, JsonMapper json) {
    this.get = get;
    this.json = json;
  }

  public List<TaskSkills.File> read(String url) {
    Source source = source(url);
    if (!slots.tryAcquire()) {
      throw ProblemException.conflict("Skill import busy", "Wait for the current downloads to finish.");
    }
    try {
      long expires = System.nanoTime() + IMPORT_TIMEOUT.toNanos();
      Revision revision = revision(source, expires);
      String tree = revision.sha();
      for (String folder : revision.folder()) {
        var entries = tree(source, tree, false, expires);
        String next = null;
        for (JsonNode entry : entries) {
          if (folder.equals(entry.path("path").asString("")) && "tree".equals(entry.path("type").asString(""))
              && "040000".equals(entry.path("mode").asString(""))) {
            next = sha(entry);
            break;
          }
        }
        if (next == null) throw invalid("The selected folder does not exist at this Git revision.");
        tree = next;
      }
      var blobs = documents(tree(source, tree, true, expires));
      String base = RAW + source.repository() + "/" + revision.sha() + "/";
      if (!revision.folder().isEmpty()) base += encodedPath(revision.folder()) + "/";
      List<TaskSkills.File> files = new ArrayList<>(blobs.size());
      for (Blob blob : blobs) {
        byte[] body = request(base + encodedPath(Arrays.asList(blob.path().split("/"))), "text/plain", blob.size(),
            expires, false);
        if (body.length != blob.size() || !gitBlob(body).equals(blob.sha())) {
          throw invalid("The downloaded Markdown does not match its Git revision. Retry the import.");
        }
        files.add(new TaskSkills.File(blob.path(), new String(body, StandardCharsets.UTF_8)));
      }
      return List.copyOf(files);
    } finally {
      slots.release();
    }
  }

  private Revision revision(Source source, long expires) {
    List<String> parts = source.branchAndFolder();
    // GitHub's tree links have no delimiter between a ref containing slashes and the folder. Prefer the longest ref.
    for (int i = parts.size(); i >= (parts.isEmpty() ? 0 : 1); i--) {
      String ref = parts.isEmpty() ? "HEAD" : encodedPath(parts.subList(0, i));
      byte[] body = request(API + source.repository() + "/commits/" + ref, "application/vnd.github.sha", 64,
          expires, true);
      if (body == null) continue;
      String commit = new String(body, StandardCharsets.US_ASCII).strip();
      if (!SHA.matcher(commit).matches()) throw invalid("GitHub did not return a commit ID.");
      return new Revision(commit, parts.subList(i, parts.size()));
    }
    throw invalid("GitHub could not find the public repository or the branch in the link.");
  }

  private JsonNode tree(Source source, String sha, boolean recursive, long expires) {
    byte[] body = request(API + source.repository() + "/git/trees/" + sha + (recursive ? "?recursive=1" : ""),
        MEDIA, TREE_BYTES, expires, false);
    try {
      JsonNode result = json.readTree(body);
      if (result != null && result.path("truncated").isBoolean() && !result.path("truncated").asBoolean()
          && result.path("tree").isArray()) return result.path("tree");
    } catch (JacksonException ignored) {
      // Upstream diagnostics may contain document contents.
    }
    throw invalid("GitHub did not return a complete directory listing. Choose a smaller folder.");
  }

  private static List<Blob> documents(JsonNode entries) {
    List<Blob> blobs = new ArrayList<>();
    var seen = new HashSet<String>();
    int total = 0;
    for (JsonNode entry : entries) {
      String path = entry.path("path").asString("");
      if (!(path.equals("SKILL.md") || path.endsWith("/SKILL.md")) || !"blob".equals(entry.path("type").asString(""))
          || !"100644".equals(entry.path("mode").asString(""))) continue;
      if (path.length() > 512 || Arrays.stream(path.split("/", -1)).anyMatch(p -> !safe(p)) || !seen.add(path)) {
        throw invalid("The skill tree contains an invalid or repeated document path.");
      }
      int size = entry.path("size").isInt() ? entry.path("size").asInt() : -1;
      if (size < 1 || size > SkillDocuments.MAX_FILE_BYTES || blobs.size() >= SkillDocuments.MAX_FILES
          || total + size > SkillDocuments.MAX_SET_BYTES) {
        throw invalid("Choose a smaller folder with up to 64 documents, at most 16 KiB each and 512 KiB in total.");
      }
      total += size;
      blobs.add(new Blob(path, sha(entry), size));
    }
    if (blobs.isEmpty()) throw invalid("The selected folder contains no regular SKILL.md documents.");
    return blobs;
  }

  private byte[] request(String address, String accept, int limit, long expires, boolean tryRef) {
    Duration remaining = Duration.ofNanos(expires - System.nanoTime());
    if (!remaining.isPositive()) throw invalid("GitHub took too long. Retry or choose a smaller folder.");
    ExecContext.EgressResponse response;
    try {
      Duration timeout = remaining.compareTo(REQUEST_TIMEOUT) < 0 ? remaining : REQUEST_TIMEOUT;
      response = get.send(URI.create(address), accept, limit, timeout);
    } catch (ConnectorException e) {
      throw invalid("GitHub could not be reached. Check the connection and retry.");
    }
    if (tryRef && (response.status() == 404 || response.status() == 422)) return null;
    if (response.status() == 403 || response.status() == 429) {
      throw invalid("GitHub refused the public request. Check repository visibility or retry after its rate limit resets.");
    }
    if (response.status() != 200) throw invalid("GitHub did not return the requested public repository content.");
    if (response.truncated() || response.body() == null || response.body().length > limit) {
      throw invalid("The GitHub response exceeds the import limit. Choose a smaller folder.");
    }
    return response.body();
  }

  private static Source source(String value) {
    if (value == null || value.length() > 2048) throw badUrl();
    URI uri;
    try {
      uri = URI.create(value.strip());
    } catch (IllegalArgumentException e) {
      throw badUrl();
    }
    if (!"https".equalsIgnoreCase(uri.getScheme()) || !"github.com".equalsIgnoreCase(uri.getRawAuthority())
        || uri.getRawQuery() != null || uri.getRawFragment() != null) throw badUrl();
    String path = uri.getPath();
    if (path == null || !path.startsWith("/")) throw badUrl();
    if (path.endsWith("/")) path = path.substring(0, path.length() - 1);
    if (path.isEmpty()) throw badUrl();
    List<String> parts = Arrays.asList(path.substring(1).split("/", -1));
    if (parts.size() < 2 || parts.size() > 20 || !parts.stream().allMatch(GitHubSkillImport::safe)
        || !parts.getFirst().matches("[A-Za-z0-9][A-Za-z0-9-]{0,38}")) throw badUrl();
    String name = parts.get(1).replaceFirst("\\.git$", "");
    if (!safe(name) || !name.matches("[A-Za-z0-9_.-]{1,100}")) throw badUrl();
    if (parts.size() > 2 && (parts.size() < 4 || !parts.get(2).equals("tree"))) throw badUrl();
    return new Source(parts.getFirst() + "/" + name, parts.size() == 2 ? List.of() : parts.subList(3, parts.size()));
  }

  private static boolean safe(String part) {
    return !part.isBlank() && !part.equals(".") && !part.equals("..") && part.length() <= 255
        && part.codePoints().noneMatch(c -> c == '\\' || c == ':' || c == '%' || c == 0xfffd
            || Character.isISOControl(c) || Character.getType(c) == Character.FORMAT);
  }

  private static String sha(JsonNode entry) {
    String sha = entry.path("sha").asString("");
    if (!SHA.matcher(sha).matches()) throw invalid("GitHub returned an invalid Git object ID.");
    return sha;
  }

  private static String gitBlob(byte[] bytes) {
    try {
      MessageDigest hash = MessageDigest.getInstance("SHA-1");
      hash.update(("blob " + bytes.length + "\0").getBytes(StandardCharsets.US_ASCII));
      return HexFormat.of().formatHex(hash.digest(bytes));
    } catch (NoSuchAlgorithmException e) {
      throw new IllegalStateException(e);
    }
  }

  private static String encodedPath(List<String> parts) {
    return parts.stream().map(GitHubSkillImport::encode).collect(Collectors.joining("/"));
  }

  private static String encode(String part) {
    return URLEncoder.encode(part, StandardCharsets.UTF_8).replace("+", "%20");
  }

  private static ProblemException badUrl() {
    return invalid("Use an HTTPS link to a public github.com repository or one of its tree folders.");
  }

  private static ProblemException invalid(String detail) {
    return ProblemException.unprocessable("GitHub skill set", detail, "/url");
  }
}
