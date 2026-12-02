package com.gaterook.core.connections.internal;

import java.io.IOException;
import java.io.InputStream;
import java.math.BigInteger;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.InvalidPathException;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Base64;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.regex.Pattern;
import org.snakeyaml.engine.v2.api.Load;
import org.snakeyaml.engine.v2.api.LoadSettings;
import org.snakeyaml.engine.v2.api.lowlevel.Parse;
import org.snakeyaml.engine.v2.events.AliasEvent;
import org.snakeyaml.engine.v2.events.Event;
import org.snakeyaml.engine.v2.events.NodeEvent;
import org.snakeyaml.engine.v2.exceptions.YamlEngineException;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;
import tools.jackson.databind.node.JsonNodeFactory;
import tools.jackson.databind.node.ObjectNode;

/**
 * One context of a kubeconfig, as a teammate's copy takes it (docs/teams.md §8): read by the rules the Kubernetes
 * connector reads it with ({@code connectors/kubernetes} {@code Kubeconfig}), and written out as a kubeconfig of that
 * context alone with every certificate, key and token inline, which the connector takes pasted. A user that signs in
 * with a program of this computer ({@code exec}) or an auth provider can't go: that is said, and nothing is read.
 *
 * <p>The files a kubeconfig file names are read only where the connector reads them: regular files in the
 * kubeconfig's own folder or, for certificates and keys, under the person's home folder, judged by the path as
 * written and by its real path; a token file only in the kubeconfig's folder, holding one bearer token, and never when
 * the kubeconfig lies in the home folder itself. YAML is read without aliases, duplicate keys, custom tags or
 * environment substitution. No message quotes the file's text.
 */
public final class KubeconfigCopies {

  static final int MAX_BYTES = 1 << 20;
  static final int MAX_TOKEN_BYTES = 16 << 10;
  private static final Pattern BEARER_TOKEN = Pattern.compile("[A-Za-z0-9._~+/:-]+=*");
  private static final JsonMapper JSON = JsonMapper.builder().build();
  private static final JsonNodeFactory NODES = JsonNodeFactory.instance;

  /** A context that can't go with a copy, or that can't be read here, in the sharer's words. */
  static final class Refused extends Exception {
    private static final long serialVersionUID = 1L;

    Refused(String message) {
      super(message, null, false, false);
    }
  }

  /**
   * One context.
   *
   * @param exec         the program the context's user runs for its credentials ({@code gke-gcloud-auth-plugin}), or
   *                     {@code null}
   * @param authProvider the auth provider the user signs in through, or {@code null}
   * @param files        the names of the files that went into {@link #flat}, as the kubeconfig names them
   * @param flat         the kubeconfig of this context alone, all inline (JSON, which is YAML); {@code null} for a
   *                     context that runs a program or uses an auth provider
   */
  record Context(String name, String server, String exec, String authProvider, List<String> files, String flat) {
    @Override
    public String toString() {
      return "Context[name=" + name + ", settings=<redacted>]";
    }
  }

  private final Map<String, JsonNode> clusters;
  private final Map<String, JsonNode> users;
  private final Map<String, JsonNode> contexts;
  private final String current;
  private final Path dir;
  private final Path home;

  private KubeconfigCopies(JsonNode root, Path dir, Path home) throws Refused {
    this.clusters = named(root, "clusters", "cluster");
    this.users = named(root, "users", "user");
    this.contexts = named(root, "contexts", "context");
    this.current = root.path("current-context").asString(null);
    this.dir = dir;
    this.home = home;
  }

  /** The kubeconfig file {@code path} names, {@code ~/} standing for {@code home}. */
  static Context file(String path, Path home, String context) throws Refused {
    Path file = expand(path, home);
    String text;
    try {
      if (!Files.isRegularFile(file)) {
        throw new Refused("its kubeconfig " + path + " isn't a file on this computer");
      }
      try (InputStream in = Files.newInputStream(file)) {
        byte[] bytes = in.readNBytes(MAX_BYTES + 1);
        if (bytes.length > MAX_BYTES) {
          throw new Refused("its kubeconfig " + path + " is larger than 1 MB");
        }
        text = new String(bytes, StandardCharsets.UTF_8);
      }
    } catch (IOException e) {
      throw new Refused("its kubeconfig " + path + " can't be read here");
    }
    return new KubeconfigCopies(parse(text, "its kubeconfig " + path), file.toAbsolutePath().normalize().getParent(),
        home).resolve(context);
  }

  /** A pasted kubeconfig (a stored secret): it names no file. */
  static Context pasted(String text, String context) throws Refused {
    return new KubeconfigCopies(parse(text, "its pasted kubeconfig"), null, null).resolve(context);
  }

  /**
   * The cluster entry that context {@code context} (or the current context) of a pasted kubeconfig names, as written:
   * where the connector goes ({@code server}, {@code proxy-url}) and how it checks the server
   * ({@code certificate-authority-data}, {@code tls-server-name}, {@code insecure-skip-tls-verify}); {@code null} when
   * the text names none the connector could use.
   */
  public static JsonNode cluster(String text, String context) {
    try {
      KubeconfigCopies k = new KubeconfigCopies(parse(text, "its pasted kubeconfig"), null, null);
      String name = context != null && !context.isBlank() ? context : k.current;
      JsonNode ctx = name == null ? null : k.contexts.get(name);
      JsonNode cluster = ctx == null ? null : k.clusters.get(ctx.path("cluster").asString(""));
      return cluster != null && cluster.isObject() ? cluster : null;
    } catch (Refused e) {
      return null;
    }
  }

  static Path expand(String path, Path home) throws Refused {
    String p = path == null || path.isBlank() ? "~/.kube/config" : path.strip();
    try {
      if ((p.equals("~") || p.startsWith("~/")) && home != null) {
        return Path.of(home.toString() + p.substring(1));
      }
      Path out = Path.of(p);
      if (!out.isAbsolute()) {
        throw new Refused("its kubeconfig path " + path + " isn't absolute");
      }
      return out;
    } catch (InvalidPathException e) {
      throw new Refused("its kubeconfig path isn't valid");
    }
  }

  private Context resolve(String name) throws Refused {
    String ctxName = name != null && !name.isBlank() ? name : current;
    JsonNode ctx = ctxName == null ? null : contexts.get(ctxName);
    if (ctx == null) {
      throw new Refused("its kubeconfig has no context " + (ctxName == null ? "to use" : ctxName));
    }
    String clusterName = ctx.path("cluster").asString("");
    JsonNode cluster = clusters.get(clusterName);
    String userName = ctx.path("user").asString("");
    JsonNode user = userName.isEmpty() ? NODES.objectNode() : users.get(userName);
    if (cluster == null || user == null) {
      throw new Refused("context " + ctxName + " of its kubeconfig names a cluster or user it doesn't define");
    }
    String server = cluster.path("server").asString("").strip();
    if (user.path("exec").isObject()) {
      String command = user.path("exec").path("command").asString("").strip().replace('\\', '/');
      return new Context(ctxName, server, command.isEmpty() ? "a credential program"
          : command.substring(command.lastIndexOf('/') + 1), null, List.of(), null);
    }
    if (user.has("auth-provider")) {
      return new Context(ctxName, server, null, user.path("auth-provider").path("name").asString("an auth provider"),
          List.of(), null);
    }
    if (user.has("username") || user.has("password")) {
      throw new Refused("context " + ctxName + " signs in with a user name and password, which Kubernetes no longer "
          + "accepts");
    }
    if (user.has("as") || user.has("as-groups") || user.has("as-uid") || user.has("as-user-extra")) {
      throw new Refused("context " + ctxName + " impersonates another user");
    }
    if (!server.startsWith("https://")) {
      throw new Refused("context " + ctxName + " names no https:// API server");
    }
    List<String> files = new ArrayList<>();
    String ca = data(cluster, "certificate-authority-data", "certificate-authority", "the CA", files);
    String token = user.path("token").asString(null);
    if ((token == null || token.isBlank()) && user.path("tokenFile").isString()) {
      token = file(user.path("tokenFile").asString(), "the token file", true);
      files.add(user.path("tokenFile").asString());
    }
    String cert = data(user, "client-certificate-data", "client-certificate", "the client certificate", files);
    String key = data(user, "client-key-data", "client-key", "the client key", files);
    if ((cert == null) != (key == null)) {
      throw new Refused("context " + ctxName + " has a client certificate without its key, or a key without its "
          + "certificate");
    }
    ObjectNode out = NODES.objectNode().put("apiVersion", "v1").put("kind", "Config").put("current-context", ctxName);
    ObjectNode c = out.putArray("clusters").addObject().put("name", clusterName).putObject("cluster")
        .put("server", server);
    if (ca != null) {
      c.put("certificate-authority-data", b64(ca));
    }
    for (String field : List.of("tls-server-name", "proxy-url")) {
      if (cluster.path(field).isString()) {
        c.put(field, cluster.path(field).asString());
      }
    }
    if (cluster.path("insecure-skip-tls-verify").asBoolean(false)) {
      c.put("insecure-skip-tls-verify", true);
    }
    String userKey = userName.isEmpty() ? "user" : userName;
    ObjectNode u = out.putArray("users").addObject().put("name", userKey).putObject("user");
    if (token != null && !token.isBlank()) {
      u.put("token", token.strip());
    }
    if (cert != null) {
      u.put("client-certificate-data", b64(cert)).put("client-key-data", b64(key));
    }
    ObjectNode x = out.putArray("contexts").addObject().put("name", ctxName).putObject("context")
        .put("cluster", clusterName).put("user", userKey);
    if (ctx.path("namespace").isString() && !ctx.path("namespace").asString().isBlank()) {
      x.put("namespace", ctx.path("namespace").asString().strip());
    }
    return new Context(ctxName, server, null, null, List.copyOf(files), JSON.writeValueAsString(out));
  }

  private String data(JsonNode node, String dataField, String pathField, String what, List<String> files)
      throws Refused {
    String b64 = node.path(dataField).asString(null);
    if (b64 != null && !b64.isBlank()) {
      try {
        return new String(Base64.getMimeDecoder().decode(b64.strip()), StandardCharsets.UTF_8);
      } catch (IllegalArgumentException e) {
        throw new Refused(what + " in its kubeconfig isn't valid base64");
      }
    }
    String path = node.path(pathField).asString(null);
    if (path == null || path.isBlank()) {
      return null;
    }
    String text = file(path, what, false);
    files.add(path);
    return text;
  }

  /** A file the kubeconfig names, by the connector's rules (the class comment). */
  private String file(String path, String what, boolean token) throws Refused {
    if (dir == null) {
      throw new Refused("its pasted kubeconfig names a file for " + what + ", which only this computer has");
    }
    Path p;
    try {
      p = dir.resolve(path).normalize();
    } catch (InvalidPathException e) {
      throw new Refused("its kubeconfig names a file for " + what + " whose path isn't valid");
    }
    if (token && holdsHome(dir)) {
      throw new Refused("its kubeconfig names a token file from the home folder itself");
    }
    List<Path> real = new ArrayList<>();
    List<Path> written = new ArrayList<>();
    for (Path folder : token || home == null ? List.of(dir) : List.of(dir, home)) {
      try {
        Path there = folder.toRealPath();
        if (folder.getParent() != null && there.getParent() != null) {
          written.add(folder);
          real.add(there);
        }
      } catch (IOException e) {
        // A folder that isn't there holds nothing to read.
      }
    }
    if (!inside(p, written) && !inside(p, real)) {
      throw new Refused("its kubeconfig names " + path + " for " + what + ", outside the folders the connector reads");
    }
    int max = token ? MAX_TOKEN_BYTES : MAX_BYTES;
    byte[] bytes;
    try {
      Path f = p.toRealPath();
      if (!inside(f, real) || !Files.isRegularFile(f, LinkOption.NOFOLLOW_LINKS)) {
        throw new Refused("its kubeconfig names " + path + " for " + what + ", which isn't a file the connector reads");
      }
      try (InputStream in = Files.newInputStream(f, LinkOption.NOFOLLOW_LINKS)) {
        bytes = in.readNBytes(max + 1);
      }
    } catch (IOException e) {
      throw new Refused("its kubeconfig names " + path + " for " + what + ", which can't be read here");
    }
    if (bytes.length > max) {
      throw new Refused(what + " " + path + " of its kubeconfig is too large");
    }
    String text = new String(bytes, StandardCharsets.UTF_8);
    if (token && !text.strip().isEmpty() && !BEARER_TOKEN.matcher(text.strip()).matches()) {
      throw new Refused("the token file " + path + " of its kubeconfig doesn't hold one bearer token");
    }
    return token ? text.strip() : text;
  }

  private boolean holdsHome(Path folder) {
    if (home == null) {
      return false;
    }
    if (home.startsWith(folder)) {
      return true;
    }
    try {
      return home.toRealPath().startsWith(folder.toRealPath());
    } catch (IOException e) {
      return false;
    }
  }

  private static boolean inside(Path file, List<Path> folders) {
    for (Path folder : folders) {
      if (file.startsWith(folder)) {
        return true;
      }
    }
    return false;
  }

  private static String b64(String text) {
    return Base64.getEncoder().encodeToString(text.getBytes(StandardCharsets.UTF_8));
  }

  private static Map<String, JsonNode> named(JsonNode root, String list, String item) throws Refused {
    Map<String, JsonNode> out = new LinkedHashMap<>();
    for (JsonNode n : root.path(list)) {
      String name = n.path("name").asString(null);
      if (name == null) {
        throw new Refused("an entry of " + list + " in its kubeconfig has no name");
      }
      out.put(name, n.path(item));
    }
    return out;
  }

  // ── YAML, as the connector reads it ──────────────────────────────────────────────────────────────────────

  private static LoadSettings settings() {
    return LoadSettings.builder().setAllowDuplicateKeys(false).setMaxAliasesForCollections(0)
        .setAllowRecursiveKeys(false).setAllowNonScalarKeys(false).setCodePointLimit(MAX_BYTES)
        .setEnvConfig(Optional.empty()).build();
  }

  private static JsonNode parse(String text, String what) throws Refused {
    try {
      for (Event e : new Parse(settings()).parseString(text)) {
        if (e instanceof AliasEvent || e instanceof NodeEvent n && n.getAnchor().isPresent()) {
          throw new Refused(what + " uses YAML aliases, which the connector doesn't expand");
        }
      }
      List<JsonNode> docs = new ArrayList<>();
      for (Object doc : new Load(settings()).loadAllFromString(text)) {
        if (doc != null) {
          docs.add(tree(doc, 0));
        }
      }
      if (docs.size() != 1 || !docs.getFirst().isObject()) {
        throw new Refused(what + " isn't one YAML document of kind Config");
      }
      return docs.getFirst();
    } catch (YamlEngineException | IllegalArgumentException | ClassCastException e) {
      // Never the engine's message: it quotes the text, which holds credentials.
      throw new Refused(what + " isn't valid YAML");
    }
  }

  @SuppressWarnings("unchecked")
  private static JsonNode tree(Object value, int depth) {
    if (depth > 100) {
      throw new IllegalArgumentException("too deep");
    }
    if (value == null) {
      return NODES.nullNode();
    }
    if (value instanceof Map<?, ?> map) {
      ObjectNode o = NODES.objectNode();
      for (Map.Entry<Object, Object> e : ((Map<Object, Object>) map).entrySet()) {
        if (!(e.getKey() instanceof String) && !(e.getKey() instanceof Number) && !(e.getKey() instanceof Boolean)) {
          throw new IllegalArgumentException("key");
        }
        o.set(String.valueOf(e.getKey()), tree(e.getValue(), depth + 1));
      }
      return o;
    }
    if (value instanceof List<?> list) {
      var a = NODES.arrayNode();
      for (Object item : list) {
        a.add(tree(item, depth + 1));
      }
      return a;
    }
    return switch (value) {
      case String s -> NODES.stringNode(s);
      case Boolean b -> NODES.booleanNode(b);
      case Integer i -> NODES.numberNode(i);
      case Long l -> NODES.numberNode(l);
      case BigInteger b -> NODES.numberNode(b);
      case Double d when !d.isNaN() && !d.isInfinite() -> NODES.numberNode(d);
      case byte[] bytes -> NODES.stringNode(Base64.getEncoder().encodeToString(bytes));
      default -> throw new IllegalArgumentException("type");
    };
  }
}
