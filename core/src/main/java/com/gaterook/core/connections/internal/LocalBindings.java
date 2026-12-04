package com.gaterook.core.connections.internal;

import com.gaterook.core.secrets.SecretInfo;
import java.io.IOException;
import java.io.InputStream;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.InvalidPathException;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Base64;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * What ties a connection to this computer when a teammate's copy moves it to another one (docs/teams.md §8), read from
 * the installed connector's schema and the connection's own stored settings, never from what a page or a package says.
 *
 * <p>Each such setting either goes with the copy, read here and sealed inside its package ({@link Send}: an SSH key
 * file, a kubeconfig file with the files it names, the long-term keys of an AWS profile, the value of a Vault KV
 * reference), or keeps the connection out of the share ({@link Assessment#skip}): a program it runs, a sign-in of this
 * computer, a database file on it, a credential only this computer can get. Addresses travel as they are, a loopback
 * one too: the recipient's review says how far each connection reaches. Only what the connection's settings
 * name is read, by the rules its connector reads it with; what is read is a credential and goes nowhere but into the
 * package, where it becomes a stored secret of the recipient's GateRook instead of a file. The words say what and
 * where from, never a value.
 */
public final class LocalBindings {

  /** The key files the SSH connector reads: at most this many bytes ({@code connectors/ssh} {@code PrivateKeys}). */
  static final int MAX_KEY_BYTES = 20_000;
  /** File names a connector reads that no other rule here knows: a copy never takes them. */
  private static final Set<String> LOCAL_NAMES = Set.of("credentialFile", "credentialsFile", "tokenFile", "caFile",
      "certFile", "keyFile");

  private LocalBindings() {}

  /** What the classification reads besides the connection's settings; implemented by the core. */
  public interface Context {
    /** The person's home folder, which {@code ~/} stands for; {@code null}: none. */
    Path home();

    /** The long-term keys of AWS profile {@code name}, or why a copy can take none. */
    AwsKeys awsKeys(String name);

    /** The text of the connection's stored secret at {@code pointer} (a pasted kubeconfig), if it has one. */
    Optional<String> secretText(String pointer);
  }

  /**
   * What an AWS profile gives a copy.
   *
   * @param kind {@code keys}, or why there are none (as {@code CloudCredentials.ProfileKeys} names it)
   */
  public record AwsKeys(String kind, String accessKeyId, String secretAccessKey) {
    @Override
    public String toString() {
      return "AwsKeys[kind=" + kind + ", keys=<redacted>]";
    }
  }

  /**
   * A setting a copy sends sealed.
   *
   * @param kind    {@code ssh-key-file}, {@code kubeconfig-file}, {@code aws-profile} or {@code vault-secret}
   * @param pointer where it sits in the connection's settings
   * @param from    what it reads, as the settings name it (a path, a profile, a store)
   * @param words   what goes, in the sharer's words, without a value
   */
  public record Send(String kind, String pointer, String from, String words) {}

  /**
   * One connection as a copy takes it.
   *
   * @param skip why it stays out of the share, in the sharer's words; {@code null} when it can go
   */
  public record Assessment(List<Send> sends, String skip) {
    public boolean shareable() {
      return skip == null;
    }
  }

  /** A setting that can't go after all, found while the package was made. */
  public static final class NotPortable extends Exception {
    private static final long serialVersionUID = 1L;

    public NotPortable(String reason) {
      super(reason, null, false, false);
    }
  }

  /**
   * What ties {@code config} (a connection's stored settings, secrets as placeholders) to this computer.
   *
   * @param secrets the connection's stored secrets by the pointer they fill
   */
  public static Assessment assess(JsonNode config, JsonNode schema, Map<String, SecretInfo> secrets, Context ctx) {
    List<Send> sends = new ArrayList<>();
    List<String> skips = new ArrayList<>();
    try {
      sshKeys(config, schema, ctx, sends, skips, false, null, null);
      commandSignIns(config, schema, skips);
      kubeconfig(config, schema, ctx, sends, skips, false, null, null);
      awsProfiles(config, schema, ctx, sends, skips, false, null, null);
      localFiles(config, schema, skips);
      stores(secrets, schema, sends, skips);
    } catch (NotPortable e) {
      skips.add(e.getMessage());
    } catch (IllegalArgumentException e) {
      // A schema that unfolds into more than its walks look at: nothing of it can be shown to be safe to take.
      skips.add("its connector's settings are too complex to check what a copy would take");
    }
    // One setting is found once, however many branches of the schema name it.
    java.util.Map<String, Send> unique = new java.util.LinkedHashMap<>();
    sends.forEach(s -> unique.putIfAbsent(s.kind() + "\n" + s.pointer(), s));
    return new Assessment(List.copyOf(unique.values()), skips.isEmpty() ? null : skips.getFirst());
  }

  /**
   * Makes {@code send} portable in {@code config}, the copy's own settings, and puts what it read into {@code values}
   * (pointer → secret text). The setting is read again here, by the same rules: one that changed meanwhile so that it
   * can't go, or goes elsewhere, is refused.
   */
  public static void apply(Send send, ObjectNode config, JsonNode schema, ObjectNode values, Context ctx)
      throws NotPortable {
    List<Send> found = new ArrayList<>();
    List<String> skips = new ArrayList<>();
    switch (send.kind()) {
      case "ssh-key-file" -> sshKeys(config, schema, ctx, found, skips, true, send, values);
      case "kubeconfig-file" -> kubeconfig(config, schema, ctx, found, skips, true, send, values);
      case "aws-profile" -> awsProfiles(config, schema, ctx, found, skips, true, send, values);
      default -> throw new NotPortable("its settings changed since you shared it");
    }
    if (!skips.isEmpty()) {
      throw new NotPortable(skips.getFirst());
    }
    if (found.stream().noneMatch(f -> f.pointer().equals(send.pointer()) && f.from().equals(send.from()))) {
      throw new NotPortable("its settings changed since you shared it");
    }
  }

  // ── SSH key files ──────────────────────────────────────────────────────────────────────────────────────────────

  private static void sshKeys(JsonNode config, JsonNode schema, Context ctx, List<Send> sends, List<String> skips,
      boolean apply, Send only, ObjectNode values) throws NotPortable {
    List<String> secretTemplates = SecretFields.templates(schema);
    for (SchemaPointers.Located located : SchemaPointers.collect(schema,
        s -> "ssh-private-key".equals(s.path("x-file-picker").asString("")))) {
      String parentTemplate = parent(located.template());
      for (Map.Entry<String, JsonNode> value : SchemaPointers.values(config, located.template()).entrySet()) {
        String parent = parent(value.getKey());
        JsonNode credentials = config.at(parent);
        if (!"privateKeyFile".equals(credentials.path("method").asString("")) || !value.getValue().isString()) {
          continue;
        }
        String from = value.getValue().asString();
        if (only != null && !(only.pointer().equals(value.getKey()) && only.from().equals(from))) {
          continue;
        }
        if (!secretTemplates.contains(parentTemplate + "/privateKey")) {
          skips.add(keyOwner(parent) + " is read from " + from + ", and this connector keeps no key in GateRook");
          continue;
        }
        String key = readKey(from, ctx.home(), keyOwner(parent));
        sends.add(new Send("ssh-key-file", value.getKey(), from, keyOwner(parent) + " from " + from));
        if (apply && credentials instanceof ObjectNode node) {
          node.put("method", "privateKey");
          node.remove("privateKeyPath");
          values.put(parent + "/privateKey", key);
        }
      }
    }
  }

  /** Whose key it is, by where the credentials sit: the connection's, its tunnel's or its jump host's. */
  private static String keyOwner(String credentials) {
    if (credentials.equals("/sshTunnel/credentials")) {
      return "the SSH key of its tunnel";
    }
    if (credentials.equals("/jump/credentials")) {
      return "the SSH key of its jump host";
    }
    return "the SSH key";
  }

  /**
   * The key file {@code value} names, by the SSH connector's rules: an absolute path or {@code ~/…}, a regular file
   * of at most 20,000 bytes; for a copy also a private key in OpenSSH or PEM armour, and not one whose private half
   * is on a hardware security key.
   */
  static String readKey(String value, Path home, String what) throws NotPortable {
    if (value.isBlank() || value.length() > 4096
        || value.codePoints().anyMatch(c -> Character.isISOControl(c) || Character.getType(c) == Character.FORMAT)) {
      throw new NotPortable(what + "'s path isn't valid");
    }
    Path path;
    try {
      path = value.startsWith("~/") && home != null ? Path.of(home.toString() + value.substring(1)) : Path.of(value);
    } catch (InvalidPathException e) {
      throw new NotPortable(what + "'s path isn't valid");
    }
    if (!path.isAbsolute() || !Files.isRegularFile(path)) {
      throw new NotPortable(what + " " + value + " isn't a file on this computer");
    }
    byte[] data;
    try (InputStream in = Files.newInputStream(path)) {
      data = in.readNBytes(MAX_KEY_BYTES + 1);
    } catch (IOException e) {
      throw new NotPortable(what + " " + value + " can't be read here");
    }
    try {
      if (data.length > MAX_KEY_BYTES) {
        throw new NotPortable(what + " " + value + " is larger than 20,000 bytes");
      }
      String text = new String(data, StandardCharsets.UTF_8);
      if (!text.contains("-----BEGIN ") || !text.contains("PRIVATE KEY-----")) {
        throw new NotPortable(what + " " + value + " isn't an OpenSSH or PEM private key");
      }
      if (securityKey(text)) {
        throw new NotPortable(what + " " + value + " belongs to a hardware security key, which stays with this "
            + "computer");
      }
      return text;
    } finally {
      java.util.Arrays.fill(data, (byte) 0);
    }
  }

  /**
   * Whether an OpenSSH private key is of a FIDO security key ({@code sk-ssh-ed25519@openssh.com},
   * {@code sk-ecdsa-sha2-nistp256@openssh.com}): its file is only a handle. Read from the public key, which the
   * format keeps in the clear even when the key is encrypted; anything else unreadable counts as no.
   */
  static boolean securityKey(String text) {
    int begin = text.indexOf("-----BEGIN OPENSSH PRIVATE KEY-----");
    int end = text.indexOf("-----END OPENSSH PRIVATE KEY-----");
    if (begin < 0 || end < begin) {
      return false;
    }
    try {
      byte[] blob = Base64.getMimeDecoder().decode(text.substring(begin + 35, end).strip());
      ByteBuffer b = ByteBuffer.wrap(blob);
      byte[] magic = "openssh-key-v1\0".getBytes(StandardCharsets.US_ASCII);
      for (byte m : magic) {
        if (b.get() != m) {
          return false;
        }
      }
      skipString(b);
      skipString(b);
      skipString(b);
      if (b.getInt() < 1) {
        return false;
      }
      int length = b.getInt();
      if (length < 4 || length > b.remaining()) {
        return false;
      }
      int type = b.getInt();
      if (type < 1 || type > 128 || type > b.remaining()) {
        return false;
      }
      byte[] name = new byte[type];
      b.get(name);
      return new String(name, StandardCharsets.US_ASCII).startsWith("sk-");
    } catch (RuntimeException e) {
      return false;
    }
  }

  private static void skipString(ByteBuffer b) {
    int n = b.getInt();
    if (n < 0 || n > b.remaining()) {
      throw new IllegalArgumentException("length");
    }
    b.position(b.position() + n);
  }

  // ── Sign-ins and programs of this computer ─────────────────────────────────────────────────────────────────

  /**
   * Credentials a connection gets from this computer as it runs: the Vault SSH CA with this computer's Vault token,
   * Google's application default credentials, the Azure CLI's sign-in, a device sign-in in the browser. The recipient
   * of a copy asks the same of each connection it receives: there, it would sign in as the recipient's computer.
   */
  public static void commandSignIns(JsonNode config, JsonNode schema, List<String> skips) {
    for (SchemaPointers.Located located : SchemaPointers.collect(schema, s -> s.path("enum").isArray())) {
      List<String> values = new ArrayList<>();
      located.schema().path("enum").forEach(v -> values.add(v.asString("")));
      for (JsonNode value : SchemaPointers.values(config, located.template()).values()) {
        String v = value.asString("");
        if (v.equals("vaultSshCa") && values.contains("vaultSshCa")) {
          skips.add("it signs in with SSH certificates that Vault issues to this computer");
        } else if (v.equals("adc") && values.contains("serviceAccountKey")) {
          skips.add("it uses the Google sign-in of this computer (gcloud auth application-default login)");
        } else if (v.equals("cli") && values.contains("deviceCode")) {
          skips.add("it uses the Azure CLI sign-in of this computer (az login)");
        } else if (v.equals("deviceCode") && values.contains("cli")) {
          skips.add("it uses your sign-in in the browser, which stays on this computer");
        }
      }
    }
  }

  // ── Kubeconfig ─────────────────────────────────────────────────────────────────────────────────────────────────

  private static void kubeconfig(JsonNode config, JsonNode schema, Context ctx, List<Send> sends, List<String> skips,
      boolean apply, Send only, ObjectNode values) throws NotPortable {
    boolean filed = SchemaPointers.collect(schema, s -> s.path("x-local-path").asBoolean(false)).stream()
        .anyMatch(l -> l.template().equals("/kubeconfigPath"));
    boolean pasted = SecretFields.templates(schema).contains("/kubeconfig");
    String auth = config.path("auth").asString("");
    String context = config.path("context").asString(null);
    if (filed && auth.equals("kubeconfig-file")) {
      String from = config.path("kubeconfigPath").asString("~/.kube/config");
      if (only != null && !only.from().equals(from)) {
        return;
      }
      KubeconfigCopies.Context c;
      try {
        c = KubeconfigCopies.file(from, ctx.home(), context);
      } catch (KubeconfigCopies.Refused e) {
        skips.add(e.getMessage());
        return;
      }
      if (refused(c, skips)) {
        return;
      }
      if (!pasted) {
        skips.add("its kubeconfig " + from + " is a file, and this connector keeps no kubeconfig in GateRook");
        return;
      }
      String files = c.files().isEmpty() ? "" : " with " + String.join(", ", c.files().stream()
          .map(f -> f.substring(f.replace('\\', '/').lastIndexOf('/') + 1)).toList());
      sends.add(new Send("kubeconfig-file", "/kubeconfigPath", from, "the kubeconfig " + from + " (context "
          + c.name() + ")" + files));
      if (apply && config instanceof ObjectNode node) {
        node.put("auth", "kubeconfig");
        node.put("context", c.name());
        node.remove("kubeconfigPath");
        node.remove("pinnedCluster");
        values.put("/kubeconfig", c.flat());
      }
    } else if (pasted && auth.equals("kubeconfig") && !apply) {
      Optional<String> text = ctx.secretText("/kubeconfig");
      if (text.isEmpty()) {
        return;
      }
      try {
        refused(KubeconfigCopies.pasted(text.get(), context), skips);
      } catch (KubeconfigCopies.Refused e) {
        skips.add(e.getMessage());
      }
    }
  }

  /** Whether the context runs a program or an auth provider of this computer. */
  private static boolean refused(KubeconfigCopies.Context c, List<String> skips) {
    if (c.exec() != null) {
      skips.add("its kubeconfig signs in with " + c.exec() + ", a program on this computer");
      return true;
    }
    if (c.authProvider() != null) {
      skips.add("its kubeconfig signs in through the " + c.authProvider() + " auth provider of this computer");
      return true;
    }
    return false;
  }

  // ── AWS profiles ───────────────────────────────────────────────────────────────────────────────────────────────

  private static void awsProfiles(JsonNode config, JsonNode schema, Context ctx, List<Send> sends,
      List<String> skips, boolean apply, Send only, ObjectNode values) {
    List<String> secretTemplates = SecretFields.templates(schema);
    for (SchemaPointers.Located located : SchemaPointers.collect(schema, LocalBindings::awsSource)) {
      String parentTemplate = parent(located.template());
      for (Map.Entry<String, JsonNode> value : SchemaPointers.values(config, located.template()).entrySet()) {
        if (!"profile".equals(value.getValue().asString(""))) {
          continue;
        }
        String parent = parent(value.getKey());
        JsonNode credentials = config.at(parent);
        String name = credentials.path("profile").asString("");
        String pointer = parent + "/profile";
        if (only != null && !(only.pointer().equals(pointer) && only.from().equals(name))) {
          continue;
        }
        AwsKeys keys = ctx.awsKeys(name);
        String why = switch (keys.kind()) {
          case "keys" -> null;
          case "process" -> "its AWS profile " + name + " gets its keys from a program on this computer "
              + "(credential_process)";
          case "temporary" -> "its AWS profile " + name + " holds temporary keys that a tool on this computer renews";
          case "sso" -> "its AWS profile " + name + " signs in with AWS SSO on this computer";
          case "chain" -> "its AWS profile " + name + " takes its keys from another profile or role of this computer";
          case "source" -> "its AWS profile " + name + " takes its keys from where this computer runs "
              + "(credential_source)";
          case "web-identity" -> "its AWS profile " + name + " reads a web identity token file of this computer";
          case "no-keys" -> "its AWS profile " + name + " holds no keys";
          default -> "its AWS profile " + name + " isn't on this computer";
        };
        if (why == null && !secretTemplates.contains(parentTemplate + "/secretAccessKey")) {
          why = "its AWS profile " + name + " is a file, and this connector keeps no access key in GateRook";
        }
        if (why != null) {
          skips.add(why);
          continue;
        }
        sends.add(new Send("aws-profile", pointer, name, "the access key of its AWS profile " + name));
        if (apply && credentials instanceof ObjectNode node) {
          node.put("source", "accessKey");
          node.put("accessKeyId", keys.accessKeyId());
          node.remove("profile");
          values.put(parent + "/secretAccessKey", keys.secretAccessKey());
        }
      }
    }
  }

  /** The {@code source} of AWS credentials: an access key or a profile. */
  private static boolean awsSource(JsonNode schema) {
    List<String> values = new ArrayList<>();
    schema.path("enum").forEach(v -> values.add(v.asString("")));
    return values.contains("accessKey") && values.contains("profile");
  }

  // ── Files and servers of this computer ─────────────────────────────────────────────────────────────────────────

  /** Files a connection works on rather than reads a credential from: a database file, a folder. */
  private static void localFiles(JsonNode config, JsonNode schema, List<String> skips) {
    for (SchemaPointers.Located located : SchemaPointers.collect(schema, s -> s.has("x-file-picker")
        || s.path("x-local-path").asBoolean(false))) {
      String picker = located.schema().path("x-file-picker").asString("");
      if (picker.equals("ssh-private-key") || located.template().equals("/kubeconfigPath")) {
        continue;
      }
      for (JsonNode value : SchemaPointers.values(config, located.template()).values()) {
        if (value.isString() && !value.asString().isBlank()) {
          skips.add(picker.endsWith("-database") ? "its database file " + value.asString() + " is on this computer"
              : "it reads " + value.asString() + ", a file on this computer");
        }
      }
    }
    collectNamed(config, skips, 0);
  }

  private static void collectNamed(JsonNode node, List<String> skips, int depth) {
    if (depth > 16) {
      return;
    }
    if (node instanceof ObjectNode o) {
      for (var e : o.properties()) {
        if (LOCAL_NAMES.contains(e.getKey()) && e.getValue().isString() && !e.getValue().asString().isBlank()) {
          skips.add("it reads " + e.getValue().asString() + ", a file on this computer");
        } else {
          collectNamed(e.getValue(), skips, depth + 1);
        }
      }
    } else if (node != null && node.isArray()) {
      node.forEach(v -> collectNamed(v, skips, depth + 1));
    }
  }

  // ── Credentials from stores ────────────────────────────────────────────────────────────────────────────────────

  /**
   * The connection's stored secrets: a local one goes as it is; a static Vault or OpenBao KV reference is read here
   * and sealed; any other reference, a short-lived credential and a secret without a value can't go.
   */
  private static void stores(Map<String, SecretInfo> secrets, JsonNode schema, List<Send> sends, List<String> skips) {
    for (Map.Entry<String, SecretInfo> e : secrets.entrySet()) {
      String field = e.getKey();
      SecretInfo info = e.getValue();
      if (PersonOnlyFields.covering(schema, field).isPresent()) {
        continue;
      }
      String name = SecretFields.displayName(field);
      if ("local".equals(info.source())) {
        if (!"stored".equals(info.state())) {
          skips.add("its " + name + " has no value on this computer");
        }
      } else if ("vault".equals(info.source()) && !info.dynamicReference() && "reference".equals(info.state())) {
        String store = info.store() == null ? "Vault" : info.store();
        sends.add(new Send("vault-secret", field, store, "its " + name + " from the Vault store " + store));
      } else if (info.dynamicReference()) {
        skips.add("its " + name + " is a short-lived Vault credential issued to this computer");
      } else {
        skips.add("its " + name + " comes from " + (info.store() == null ? "a store" : info.store())
            + ", which a copy can't read for its host");
      }
    }
  }

  private static String parent(String pointer) {
    int slash = pointer.lastIndexOf('/');
    return slash <= 0 ? "" : pointer.substring(0, slash);
  }
}
