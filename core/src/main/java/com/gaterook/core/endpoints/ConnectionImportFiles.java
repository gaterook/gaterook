package com.gaterook.core.endpoints;

import com.gaterook.core.connections.SecretInput;
import com.gaterook.core.platform.GatewayPaths;
import com.gaterook.core.platform.Ids;
import com.gaterook.core.platform.ProblemException;
import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.channels.SeekableByteChannel;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.OpenOption;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;
import java.nio.file.attribute.PosixFilePermissions;
import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.Set;
import org.springframework.stereotype.Component;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;
import tools.jackson.databind.node.ArrayNode;
import tools.jackson.databind.node.JsonNodeFactory;
import tools.jackson.databind.node.ObjectNode;

/** Private file handoff. Neither MCP responses nor admin review views contain imported secret values. */
@Component
public class ConnectionImportFiles {

  private static final int SECRET_BYTES = 64 * 1024;
  private final Path home;
  private final Path directory;
  private final JsonMapper json;
  private boolean cleanupFailed;

  public ConnectionImportFiles(GatewayPaths paths, JsonMapper json) {
    this.home = paths.home();
    this.directory = paths.home().resolve("connection-imports");
    this.json = json;
    removeOrphans();
  }

  /** Session capabilities do not survive a core restart, so their unconsumed files must not survive either. */
  private void removeOrphans() {
    if (!Files.isDirectory(directory, LinkOption.NOFOLLOW_LINKS)) return;
    try {
      requireDirectory();
      try (var entries = Files.list(directory)) {
        for (Path file : entries.filter(p -> p.getFileName().toString().matches("ci_[a-z0-9]{12}\\.json")).toList()) {
          if (Files.isRegularFile(file, LinkOption.NOFOLLOW_LINKS) || Files.isSymbolicLink(file)) Files.deleteIfExists(file);
        }
      }
    } catch (IOException | ProblemException e) {
      cleanupFailed = true;
    }
  }

  /** Creates an empty, owner-only file at a server-chosen path. The AI writes exactly this file. */
  public String create(String id) {
    if (cleanupFailed) throw invalid("The previous import files could not be removed. Check the private import directory's permissions and restart GateRook.");
    Path path = path(id);
    try {
      if (!Files.exists(directory, LinkOption.NOFOLLOW_LINKS)) {
        try {
          Files.createDirectory(directory, PosixFilePermissions.asFileAttribute(PosixFilePermissions.fromString("rwx------")));
        } catch (UnsupportedOperationException e) {
          Files.createDirectory(directory);
        }
      }
      requireDirectory();
      try {
        Files.createFile(path, PosixFilePermissions.asFileAttribute(PosixFilePermissions.fromString("rw-------")));
      } catch (UnsupportedOperationException e) {
        Files.createFile(path);
      }
      return path.toString();
    } catch (IOException e) {
      throw invalid("GateRook could not prepare the private import file. Start a new import.");
    }
  }

  /** Reads only the predetermined file, removes values from the review manifest, then deletes the plaintext file. */
  public Prepared read(String id) {
    Map<String, Map<String, StagedSecret>> staged = new LinkedHashMap<>();
    Map<String, Map<String, StagedSecret>> stores = new LinkedHashMap<>();
    byte[] bytes = null;
    try {
      requireDirectory();
      bytes = readBytes(path(id), ConnectionImportService.MAX_BYTES);
      JsonNode parsed = json.readTree(bytes);
      if (!(parsed instanceof ObjectNode manifest) || !manifest.path("connections").isArray()
          || manifest.path("connections").size() > ConnectionImportService.MAX_CONNECTIONS) {
        throw invalid("The import file must contain a manifest with at most 50 connections.");
      }
      for (JsonNode node : manifest.path("connections")) {
        if (!(node instanceof ObjectNode candidate) || !candidate.path("id").isString()) {
          throw invalid("Every imported connection needs an id.");
        }
        String candidateId = candidate.path("id").asString();
        if (staged.containsKey(candidateId) || candidate.has("secretSources")) {
          throw invalid("Use unique connection ids and put credentials only in secrets.");
        }
        Map<String, StagedSecret> fields = new LinkedHashMap<>();
        staged.put(candidateId, fields);
        JsonNode secrets = candidate.remove("secrets");
        ArrayNode summaries = JsonNodeFactory.instance.arrayNode();
        if (secrets != null) {
          if (!secrets.isObject() || secrets.size() > 32) throw invalid("Use a map of at most 32 secret fields per connection.");
          for (Map.Entry<String, JsonNode> entry : secrets.properties()) {
            String field = entry.getKey();
            if (!field.startsWith("/") || field.length() > 256 || controls(field)) {
              throw invalid("Secret field names must be JSON pointers from the connector schema.");
            }
            StagedSecret secret = parse(entry.getValue());
            fields.put(field, secret);
            summaries.add(secret.summary(field));
          }
        }
        if (!summaries.isEmpty()) candidate.set("secretSources", summaries);
      }
      if (manifest.has("stores")) {
        if (!manifest.path("stores").isArray() || manifest.path("stores").size() > ConnectionImportService.MAX_STORES) {
          throw invalid("Provide at most 16 discovered secret stores.");
        }
        for (JsonNode node : manifest.path("stores")) {
          if (!(node instanceof ObjectNode candidate) || !candidate.path("id").isString()
              || stores.containsKey(candidate.path("id").asString()) || candidate.has("secretSources")) {
            throw invalid("Use unique store ids and put bootstrap credentials only in secrets.");
          }
          Map<String, StagedSecret> fields = new LinkedHashMap<>();
          stores.put(candidate.path("id").asString(), fields);
          JsonNode secrets = candidate.remove("secrets");
          ArrayNode summaries = JsonNodeFactory.instance.arrayNode();
          if (secrets != null) {
            if (!secrets.isObject() || secrets.size() > 2) throw invalid("Use only the Vault token or AppRole secret id.");
            for (Map.Entry<String, JsonNode> entry : secrets.properties()) {
              if (!Set.of("/auth/token", "/auth/secretId").contains(entry.getKey())) {
                throw invalid("Use only the Vault token or AppRole secret id.");
              }
              StagedSecret secret = parse(entry.getValue());
              fields.put(entry.getKey(), secret);
              if (!Set.of("local", "file").contains(secret.source())) {
                throw invalid("Store bootstrap credentials must be a local value or a file, never another store reference.");
              }
              summaries.add(secret.summary(entry.getKey()));
            }
          }
          if (!summaries.isEmpty()) candidate.set("secretSources", summaries);
        }
      }
      Files.delete(path(id));
      return new Prepared(manifest, staged, stores);
    } catch (ProblemException e) {
      clear(staged);
      clear(stores);
      throw e;
    } catch (RuntimeException | IOException e) {
      clear(staged);
      clear(stores);
      // Parser exceptions can include source snippets, paths and values. Never propagate them.
      throw invalid("The import file could not be read. Use valid UTF-8 JSON within the import size limit.");
    } finally {
      if (bytes != null) Arrays.fill(bytes, (byte) 0);
    }
  }

  public void delete(String id) {
    try {
      requireDirectory();
      Files.deleteIfExists(path(id));
    } catch (IOException | ProblemException ignored) {
      // Do not follow a replaced directory or expose file errors through session cleanup.
    }
  }

  public record Prepared(ObjectNode manifest, Map<String, Map<String, StagedSecret>> secrets,
      Map<String, Map<String, StagedSecret>> storeSecrets) implements AutoCloseable {
    public Prepared(ObjectNode manifest, Map<String, Map<String, StagedSecret>> secrets) {
      this(manifest, secrets, Map.of());
    }
    public Map<String, SecretInput> resolve(String candidateId) {
      Map<String, SecretInput> resolved = new LinkedHashMap<>();
      try {
        for (Map.Entry<String, StagedSecret> field : secrets.getOrDefault(candidateId, Map.of()).entrySet()) {
          resolved.put(field.getKey(), field.getValue().resolve());
        }
        return resolved;
      } catch (RuntimeException e) {
        resolved.values().forEach(SecretInput::clear);
        throw e;
      }
    }

    @Override public void close() { clear(secrets); clear(storeSecrets); }
    @Override public String toString() { return "Prepared[credentials redacted]"; }
  }

  public static final class StagedSecret {
    private final String source;
    private final char[] value;
    private final String reference;
    private final String store;
    private final Path file;
    private final String pointer;
    private final JsonMapper json;
    /** GateRook's home, whose files are never a credential source; {@code null} for a source that names no file. */
    private final Path home;

    private StagedSecret(String source, char[] value, String reference, String store, Path file, String pointer,
        JsonMapper json, Path home) {
      this.source = source;
      this.value = value;
      this.reference = reference;
      this.store = store;
      this.file = file;
      this.pointer = pointer;
      this.json = json;
      this.home = home;
    }

    /** Inert provenance used to validate a staged field without reading its value. */
    public String source() { return source; }

    /** Called only after the person confirms the selected connection and its displayed sources in the admin UI. */
    public SecretInput resolve() {
      if (value != null) return SecretInput.local(value.clone());
      if (file == null) return "vault-dynamic".equals(source)
          ? SecretInput.dynamic(reference, store) : SecretInput.reference(reference, store);
      byte[] bytes = null;
      try {
        // Checked again here: a folder on the way may have become a link since the person saw the path.
        bytes = readBytes(reviewedFile(file, home), SECRET_BYTES);
        if (pointer != null) {
          JsonNode selected = json.readTree(bytes).at(pointer);
          if (!selected.isString()) throw invalid("The selected JSON file key must contain a string secret.");
          return SecretInput.local(selected.asString().toCharArray());
        }
        var decoded = StandardCharsets.UTF_8.newDecoder().decode(ByteBuffer.wrap(bytes));
        char[] chars = new char[decoded.remaining()];
        decoded.get(chars);
        if (decoded.hasArray()) Arrays.fill(decoded.array(), '\0');
        return SecretInput.local(chars);
      } catch (ProblemException e) {
        throw e;
      } catch (RuntimeException | IOException e) {
        throw invalid("A selected credential file is missing, unsafe, too large or not valid UTF-8/JSON. Review its source.");
      } finally {
        if (bytes != null) Arrays.fill(bytes, (byte) 0);
      }
    }

    public ObjectNode summary(String field) {
      ObjectNode summary = JsonNodeFactory.instance.objectNode().put("field", field).put("source", source);
      if (reference != null) summary.put("reference", reference);
      if (store != null) summary.put("store", store);
      if (file != null) summary.put("path", file.toString());
      if (pointer != null) summary.put("jsonPointer", pointer);
      return summary;
    }

    public void clear() { if (value != null) Arrays.fill(value, '\0'); }
    @Override public String toString() { return "StagedSecret[source=" + source + ", value=redacted]"; }
  }

  private StagedSecret parse(JsonNode input) {
    if (input == null || !input.isObject()) throw invalid("Every secret must identify its source.");
    String source = text(input, "source", 32, true);
    Set<String> allowed = switch (source) {
      case "local" -> Set.of("source", "value");
      case "file" -> Set.of("source", "path", "jsonPointer");
      case "reference", "vault-dynamic" -> Set.of("source", "ref", "store");
      default -> throw invalid("Secret source must be local, file, reference or vault-dynamic.");
    };
    for (String key : input.propertyNames()) if (!allowed.contains(key)) throw invalid("Unknown property in a secret source.");
    if (source.equals("local")) {
      JsonNode value = input.path("value");
      if (!value.isString() || value.asString().length() > SECRET_BYTES) throw invalid("A literal secret must be a string of at most 64 KiB.");
      return new StagedSecret(source, value.asString().toCharArray(), null, null, null, null, json, null);
    }
    if (source.equals("file")) {
      Path file;
      try { file = Path.of(text(input, "path", 2048, true)); }
      catch (RuntimeException e) { throw invalid("A credential file needs an absolute filesystem path."); }
      if (!file.isAbsolute()) throw invalid("A credential file needs an absolute filesystem path.");
      String pointer = text(input, "jsonPointer", 512, false);
      if (pointer != null && (!pointer.startsWith("/") || pointer.matches(".*~(?:[^01]|$).*"))) {
        throw invalid("jsonPointer must be an RFC 6901 pointer to a string in a JSON file.");
      }
      // The review shows where the file really is: a folder on the way may be a link to anywhere.
      Path named = file.normalize();
      Path shown = named;
      try {
        shown = named.toRealPath();
      } catch (IOException e) {
        // Not there now: the review shows the path as named, and reading it requires that to be the real path.
      }
      if (inside(named, home) || inside(shown, home)) throw ownFile();
      return new StagedSecret(source, null, null, null, shown, pointer, json, home);
    }
    String reference = text(input, "ref", 1024, true);
    // These are inert references. The secrets module performs canonical parsing and store binding on confirmation.
    if (!reference.matches("(?:vault|gcp-sm|aws-sm|azure-kv)://[^\\s%\\p{Cntrl}]+")) {
      throw invalid("Use a Vault, GCP Secret Manager, AWS Secrets Manager or Azure Key Vault reference.");
    }
    if (source.equals("vault-dynamic") && !reference.matches("vault://[^?#]+/creds/[^/?#]+")) {
      throw invalid("Dynamic credentials require a Vault credentials role reference.");
    }
    return new StagedSecret(source, null, reference, text(input, "store", 128, false), null, null, json, null);
  }

  /**
   * The file a credential is read from when it is exactly the file the review showed. A path that leads through a
   * symbolic link, in any of its folders, names another file than the one the person read there (a folder of the
   * analyzed repository may be a link to anywhere), so the review shows the real path and the read requires the path
   * to still be it. And nothing in GateRook's own home is a credential source: its keyset and database are what the
   * credentials are protected with.
   *
   * @throws IOException when the file isn't there
   */
  private static Path reviewedFile(Path file, Path home) throws IOException {
    Path real = file.toRealPath();
    if (!real.equals(file)) {
      throw invalid("A credential file's path leads through a symbolic link that the review didn't show. Start a "
          + "new import that names the file by its real path.");
    }
    if (inside(real, home)) throw ownFile();
    return real;
  }

  /** Whether a path lies in GateRook's home, as the home is named or as its links resolve. */
  private static boolean inside(Path file, Path home) {
    if (home == null) return false;
    Path named = home.toAbsolutePath().normalize();
    if (file.startsWith(named)) return true;
    try {
      return file.startsWith(home.toRealPath());
    } catch (IOException e) {
      return false;
    }
  }

  private static ProblemException ownFile() {
    return invalid("GateRook's own files are never a credential source.");
  }

  private Path path(String id) {
    if (!Ids.matches("ci_", id)) throw invalid("Invalid import session.");
    return directory.resolve(id + ".json");
  }

  private void requireDirectory() throws IOException {
    if (!Files.isDirectory(directory, LinkOption.NOFOLLOW_LINKS) || Files.isSymbolicLink(directory)) {
      throw invalid("The private import directory is unavailable.");
    }
    if (Files.getFileStore(directory).supportsFileAttributeView("posix")) {
      Files.setPosixFilePermissions(directory, PosixFilePermissions.fromString("rwx------"));
    }
  }

  private static byte[] readBytes(Path path, int limit) throws IOException {
    if (!Files.isRegularFile(path, LinkOption.NOFOLLOW_LINKS) || Files.isSymbolicLink(path)) {
      throw invalid("Choose a regular file, not a symbolic link or directory.");
    }
    Set<OpenOption> options = Set.of(StandardOpenOption.READ, LinkOption.NOFOLLOW_LINKS);
    try (SeekableByteChannel channel = Files.newByteChannel(path, options)) {
      if (channel.size() > limit) throw invalid("The import or credential file exceeds its size limit.");
      ByteBuffer bytes = ByteBuffer.allocate(limit + 1);
      try {
        while (bytes.hasRemaining() && channel.read(bytes) != -1) { }
        if (bytes.position() > limit) throw invalid("The import or credential file exceeds its size limit.");
        return Arrays.copyOf(bytes.array(), bytes.position());
      } finally {
        Arrays.fill(bytes.array(), (byte) 0);
      }
    }
  }

  private static String text(JsonNode node, String field, int limit, boolean required) {
    JsonNode value = node.get(field);
    if (value == null && !required) return null;
    if (value == null || !value.isString() || value.asString().isBlank() || value.asString().length() > limit
        || controls(value.asString())) throw invalid("A secret source contains a missing or invalid field.");
    return value.asString();
  }

  private static boolean controls(String value) { return value.chars().anyMatch(c -> c < 32 || c == 127); }
  private static void clear(Map<String, Map<String, StagedSecret>> secrets) {
    secrets.values().forEach(fields -> fields.values().forEach(StagedSecret::clear));
  }
  private static ProblemException invalid(String message) {
    return ProblemException.unprocessable("Check the import file", message, "/manifest");
  }
}
