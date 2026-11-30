package com.gaterook.core.connections;

import com.gaterook.connector.api.ConnectorManifest;
import com.gaterook.connector.api.Env;
import com.gaterook.core.connections.internal.PersonOnlyFields;
import com.gaterook.core.connections.internal.SchemaPointers;
import com.gaterook.core.connections.internal.SecretFields;
import com.gaterook.core.connectors.ConnectorRegistry;
import com.gaterook.core.platform.ProblemException;
import com.gaterook.core.platform.Masker;
import com.gaterook.core.platform.MaskPolicy;
import com.gaterook.core.platform.Taint;
import com.gaterook.core.secrets.SecretInfo;
import com.gaterook.core.secrets.SecretOwner;
import com.gaterook.core.secrets.SecretService;
import java.util.ArrayList;
import java.util.Collection;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import org.springframework.stereotype.Service;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ArrayNode;
import tools.jackson.databind.node.JsonNodeFactory;
import tools.jackson.databind.node.ObjectNode;

/**
 * Portable connection settings for exports and sealed deliveries to assigned hosts.
 *
 * <p>Trust settings never travel: what a connector marks {@code x-person-only} (a trusted host key, certificate,
 * cluster or credential command, an account pin, the opt-in to run a local command) records a decision the person made
 * on one computer. An export leaves them out and says so; an import drops them from an entry that carries them (an
 * older GateRook exported them, and a file is untrusted input), whatever they hold, before its settings are checked,
 * and the connection becomes a disabled draft with one Setup required item per kind of decision. A credential of a
 * trust setting is neither shared nor asked for. None of the source's decisions is used, and no automatic check (the
 * import's preflight test, a health check) and no tool call reaches the connection until the person completes its
 * setup and enables it; they make their own decisions on this computer with Test connection and Trust, or in the
 * connection form. The entry's own warnings never decide any of this.
 */
@Service
public class ConnectionShares {
  private final ConnectionConfigs configs;
  private final ConnectionService connections;
  private final ConnectorRegistry registry;
  private final SecretService secrets;
  private final Masker masker;
  private final CopyPortability portability;

  /** Without copies' rules: exports and imports only (tests). */
  public ConnectionShares(ConnectionConfigs configs, ConnectionService connections, ConnectorRegistry registry,
      SecretService secrets, Masker masker) {
    this(configs, connections, registry, secrets, masker, null);
  }

  @org.springframework.beans.factory.annotation.Autowired
  public ConnectionShares(ConnectionConfigs configs, ConnectionService connections, ConnectorRegistry registry,
      SecretService secrets, Masker masker, CopyPortability portability) {
    this.configs = configs;
    this.connections = connections;
    this.registry = registry;
    this.secrets = secrets;
    this.masker = masker;
    this.portability = portability;
  }

  /**
   * How a teammate's copy reads a connection (docs/teams.md §8): only what the person confirmed when sharing goes
   * sealed with it ({@link CopyPortability}), and a connection that would take anything else is refused.
   * {@code confirmed} answers for a connection's id and one of its sends.
   */
  public record CopyRules(java.util.function.BiPredicate<String, CopyPortability.Send> confirmed) {}

  /**
   * The trust decisions a copy takes from its source, which pin what a connection talks to: SSH host keys, TLS
   * certificates and pins, the AWS account. The source's signed package names the address and the credentials too, so
   * a pin narrows nothing the source couldn't change; a decision to run a command, a file or a folder never goes.
   */
  static boolean travels(String template) {
    return template.endsWith("/hostKeys/pinned") || template.endsWith("/hostKeys/knownHosts")
        || template.equals("/tls/caCertificates") || template.equals("/tls/pins") || template.equals("/accountId");
  }

  public boolean supported(String type) {
    // A shared connection of a type that a connector module adds: the module installs before the answer.
    registry.awaitInstalled(type);
    return registry.type(type).filter(t -> t.usable() && t.kind() != ConnectorManifest.Kind.MCP_SERVER).isPresent();
  }

  /**
   * The entry's config for the review, masked and without the values that may hold a key; for an entry that can be
   * imported, also without the trust settings an import drops.
   */
  public JsonNode previewConfig(JsonNode entry) {
    ObjectNode out = portable(entry, false).map(Portable::config)
        .orElseGet(() -> (ObjectNode) entry.path("config").deepCopy());
    registry.manifest(entry.path("type").asString()).ifPresent(manifest -> {
      for (String field : SecretFields.keyAllowedTemplates(manifest.configSchema()))
        SchemaPointers.values(out, field).keySet().forEach(p -> remove(out, p));
    });
    return masker.tree(out, null, MaskPolicy.SECRETS_ONLY).tree();
  }

  /**
   * The secrets an import can take over, none of a trust setting; for an entry that cannot be imported, those its file
   * holds.
   */
  public int secretCount(JsonNode entry) {
    Optional<Portable> portable = portable(entry, false);
    JsonNode config = portable.<JsonNode>map(Portable::config).orElse(entry.path("config"));
    int count = portable.map(p -> p.secrets().size()).orElse(entry.path("secrets").size());
    var manifest = registry.manifest(entry.path("type").asString());
    if (manifest.isPresent()) for (String field : SecretFields.keyAllowedTemplates(manifest.get().configSchema()))
      count += SchemaPointers.values(config, field).size();
    return count;
  }

  /**
   * The credentials the source left out that an import asks for, none of a trust setting; for an entry that cannot be
   * imported, those its file lists.
   */
  public List<String> omittedSecretFields(JsonNode entry) {
    return portable(entry, false).map(Portable::omitted).orElseGet(() -> {
      List<String> out = new ArrayList<>();
      entry.path("omittedSecretFields").forEach(field -> out.add(field.asString()));
      return out;
    });
  }

  /**
   * What the review says about an entry that carries trust settings: they are not imported, the connection is created
   * off with Setup required, and the person confirms each kind named here on this computer with Test connection, then
   * Trust, or sets it in the connection form. Empty for an entry without any, and for one that cannot be imported.
   */
  public Optional<String> trustNote(JsonNode entry) {
    return trustNote(entry, false);
  }

  /** {@link #trustNote(JsonNode)} of an entry of a teammate's copy, which keeps the pins that {@link #travels}. */
  public Optional<String> trustNote(JsonNode entry, boolean copy) {
    List<String> kinds = portable(entry, copy).map(Portable::trust).orElse(List.of());
    return kinds.isEmpty() ? Optional.empty() : Optional.of("Trust settings in this file are not imported: "
        + names(kinds) + ". The connection is imported off, with Setup required; confirm them on this computer with "
        + "Test connection, then Trust, or set them in the connection form.");
  }

  public ObjectNode export(String id, boolean includeSecrets) {
    return export(id, includeSecrets, false, null);
  }

  /** Only the sealed copy of a share may resolve credentials for the assigned host. */
  public ObjectNode forAssignedHost(String id) {
    return export(id, true, true, null);
  }

  /**
   * The connection as a teammate's copy takes it: its secrets and what {@code rules} confirmed, read here and sealed
   * in place of the files and profiles it names (an SSH key, a kubeconfig, an AWS profile's keys, Vault KV values),
   * and the pins that {@link #travels}.
   *
   * @throws ProblemException when the connection can't go as the person confirmed it
   */
  public ObjectNode forCopy(String id, CopyRules rules) {
    return export(id, true, true, java.util.Objects.requireNonNull(rules));
  }

  private ObjectNode export(String id, boolean includeSecrets, boolean assignedHost, CopyRules copy) {
    var stored = configs.byId(id).orElseThrow(() -> invalid("The selected connection no longer exists."));
    if (!stored.verified()) throw invalid("Review connections changed outside GateRook before sharing them.");
    var config = stored.config();
    ObjectNode out = JsonNodeFactory.instance.objectNode().put("id", config.name()).put("name", config.name())
        .put("type", config.type()).put("env", config.env().id());
    ObjectNode values = out.putObject("secrets");
    ArrayNode omitted = out.putArray("omittedSecretFields");
    List<String> warnings = new ArrayList<>();
    ObjectNode clean = (ObjectNode) config.config().deepCopy();
    if (!supported(config.type())) {
      clean.removeAll();
      warnings.add("This connector requires its dedicated setup flow on this computer and cannot be imported.");
    } else {
      JsonNode schema = registry.manifest(config.type()).orElseThrow().configSchema();
      // Decisions made on this computer stay here; the destination makes its own with Test connection. A copy takes
      // the pins that travel with it.
      Set<String> trust = leaveOutTrust(clean, schema, copy != null);
      if (copy != null) {
        // What the person confirmed goes sealed in place of the file, profile or store it names, read now.
        CopyPortability.Assessment assessed = portability.assess(id);
        if (!assessed.shareable()) {
          throw notPortable(config.name() + " can't go with the copy: " + assessed.skip() + ".");
        }
        for (CopyPortability.Send send : assessed.sends()) {
          if (!copy.confirmed().test(id, send)) {
            throw notPortable(config.name() + " would send " + send.words() + ", which wasn't confirmed when it was "
                + "shared.");
          }
          if (send.kind().equals("vault-secret")) {
            continue;
          }
          try {
            com.gaterook.core.connections.internal.LocalBindings.apply(
                new com.gaterook.core.connections.internal.LocalBindings.Send(send.kind(), send.pointer(), send.from(),
                    send.words()), clean, schema, values, portability.context(stored));
          } catch (com.gaterook.core.connections.internal.LocalBindings.NotPortable e) {
            throw notPortable(config.name() + " can't go with the copy: " + e.getMessage() + ".");
          }
        }
      }
      for (String field : SecretFields.templates(schema)) {
        SchemaPointers.values(clean, field).keySet().forEach(p -> { remove(clean, p); omitted.add(p); });
      }
      for (String field : SecretFields.keyAllowedTemplates(schema)) {
        if (!includeSecrets) SchemaPointers.values(clean, field).keySet().forEach(p -> { remove(clean, p); omitted.add(p); });
      }
      Taint taint = new Taint();
      try (var resolver = secrets.resolver(SecretOwner.connection(id), stored.secretIds().keySet(), taint)) {
        for (Map.Entry<String, String> field : stored.secretIds().entrySet()) {
          remove(clean, field.getKey());
          // What a copy read from a file in its place is what the connection uses.
          if (copy != null && values.has(field.getKey())) continue;
          // A credential of a trust setting stays with that setting: neither shared nor asked for.
          Optional<String> ofTrust = trustOf(field.getKey(), schema);
          if (ofTrust.isPresent()) { trust.add(ofTrust.get()); continue; }
          if (!includeSecrets) {
            omitted.add(field.getKey());
            continue;
          }
          SecretInfo info = secrets.get(field.getValue());
          boolean bound = SecretOwner.connection(id).equals(info.owner()) && field.getKey().equals(info.field());
          if (assignedHost && bound && "vault".equals(info.source()) && !info.dynamicReference()) {
            if (!"reference".equals(info.state())) {
              throw invalid("A credential from an external store is unavailable for delivery to this host.");
            }
            try {
              if (SecretFields.matches(SecretFields.textTemplates(schema), field.getKey())
                  && !SecretFields.matches(SecretFields.templates(schema), field.getKey())) {
                String text = resolver.text(field.getKey());
                ConnectionTexts.check(schema, field.getKey(), text);
                if (!SecretFields.set(clean, field.getKey(), JsonNodeFactory.instance.stringNode(text))) {
                  throw invalid("A text field from an external store cannot be packaged for this host.");
                }
              } else {
                try (var credential = resolver.secret(field.getKey())) {
                  if (credential.chars().length == 0 && credential.bytes().length != 0) {
                    throw invalid("This binary credential cannot be packaged for the host.");
                  }
                  values.put(field.getKey(), credential.unsafeString());
                }
              }
            } catch (com.gaterook.connector.api.SecretUnavailableException e) {
              throw invalid("A selected connection credential could not be read from its external store.");
            }
          } else if ("local".equals(info.source()) && "stored".equals(info.state()) && bound) {
            try (var secret = resolver.secret(field.getKey())) { values.put(field.getKey(), secret.unsafeString()); }
            catch (com.gaterook.connector.api.SecretUnavailableException e) {
              throw invalid("A selected local secret is unavailable. Restore it or export without secrets.");
            }
          } else if (copy != null) {
            throw notPortable(config.name() + " can't go with the copy: its " + SecretFields.displayName(field.getKey())
                + " stays on this computer.");
          } else omitted.add(field.getKey());
        }
      } finally { taint.clear(); }
      List<String> local = localFields(clean, schema);
      local.forEach(p -> remove(clean, p));
      // A copy names nothing of this computer: what it reads went sealed above, and a connection that needs anything
      // else of this computer was left out of the share. What remains is a setting the connection doesn't use now.
      if (!local.isEmpty() && copy == null) warnings.add("Local file paths and credential profiles were omitted; select them on the destination computer.");
      if (!trust.isEmpty() && copy == null) warnings.add("Trust settings were omitted (" + names(trust)
          + "); confirm them on the destination computer with Test connection.");
    }
    out.set("config", clean);
    List<String> omittedFields = new ArrayList<>();
    omitted.forEach(field -> { if (!values.has(field.asString()) && !omittedFields.contains(field.asString())) omittedFields.add(field.asString()); });
    omitted.removeAll();
    omittedFields.forEach(omitted::add);
    ArrayNode notes = out.putArray("warnings");
    warnings.forEach(notes::add);
    return out;
  }

  /**
   * Validates untrusted file contents without connecting, running a command or reading local files. Trust settings
   * are left out first, whatever they hold: the checks see what an import creates, and they never make a file invalid.
   */
  public void validate(JsonNode entry, boolean includeSecrets) {
    if (!entry.path("config").isObject() || !entry.path("secrets").isObject()) throw invalid("Invalid connection settings.");
    String name = entry.path("name").asString("");
    if (name.length() > 64 || !ConnectionService.NAME.matcher(name).matches()) throw invalid("Invalid connection name.");
    Env env;
    try { env = Env.of(entry.path("env").asString("")); }
    catch (IllegalArgumentException e) { throw invalid("Invalid connection environment."); }
    String type = entry.path("type").asString("");
    if (!supported(type)) return;
    JsonNode schema = registry.manifest(type).orElseThrow().configSchema();
    Portable portable = portable(entry, false).orElseThrow();
    if (SecretFields.mentionsPlaceholder(portable.config()))
      throw invalid("Stored secret identifiers cannot be imported.");
    if (!localFields(portable.config(), schema).isEmpty())
      throw invalid("Choose local files and credential profiles on this computer after importing.");
    Map<String, SecretInput> values = inputs(portable.secrets(), includeSecrets);
    try { connections.missingImportSettings(uniqueName(name), type, env, portable.config(), values); }
    catch (ProblemException e) { throw invalid("Shared connection settings do not match the installed connector. Review the source settings."); }
    finally { values.values().forEach(SecretInput::clear); }
  }

  /** Exact, caller-reviewed inputs retained only until the enclosing import finishes or fails. */
  public record Prepared(String name, String type, Env env, JsonNode config, Map<String, SecretInput> secrets,
      List<String> missing) implements AutoCloseable {
    public boolean needsSetup() { return !missing.isEmpty(); }
    @Override public void close() { secrets.values().forEach(SecretInput::clear); }
    @Override public String toString() { return "Prepared[name=" + name + ", settings=<redacted>]"; }
  }

  public Prepared prepareImport(JsonNode entry, boolean includeSecrets, Set<String> reservedNames) {
    return prepareImport(entry, includeSecrets, reservedNames, false);
  }

  /**
   * {@link #prepareImport(JsonNode, boolean, Set)}; for an entry of a teammate's copy ({@code copy}), whose package
   * its source's device signed and this computer verified, the pins that {@link #travels} are taken as they are.
   */
  public Prepared prepareImport(JsonNode entry, boolean includeSecrets, Set<String> reservedNames, boolean copy) {
    String type = entry.path("type").asString();
    if (!supported(type)) throw invalid("Skip unavailable connectors and use their dedicated setup flow.");
    if (!entry.path("config").isObject() || !entry.path("secrets").isObject())
      throw invalid("Invalid connection settings.");
    // Nothing of a trust setting is taken over, and each kind the entry carried makes the connection a disabled draft:
    // no automatic check (this import's preflight test, a health check) and no tool call reaches it until the person
    // completes its setup and enables it.
    Portable portable = portable(entry, copy).orElseThrow();
    ObjectNode reviewed = (ObjectNode) entry.deepCopy();
    reviewed.set("config", portable.config());
    reviewed.set("secrets", portable.secrets());
    List<String> missing = new ArrayList<>();
    portable.omitted().forEach(field -> missing.add(field + ": Supply the omitted credential."));
    // An omitted optional credential must not silently turn an authenticated connection into anonymous access.
    if (!includeSecrets) {
      portable.secrets().propertyNames().forEach(field -> missing.add(field + ": Include or supply the credential."));
      ObjectNode clean = (ObjectNode) reviewed.path("config");
      for (String field : SecretFields.keyAllowedTemplates(registry.manifest(type).orElseThrow().configSchema()))
        SchemaPointers.values(clean, field).keySet().forEach(p -> {
          remove(clean, p);
          missing.add(p + ": Include or supply the credential.");
        });
    }
    if (entry.path("warnings").valueStream().anyMatch(w -> w.asString().startsWith("Local file paths and credential profiles were omitted")))
      missing.add("Choose the omitted local files and credential profiles on this computer.");
    portable.trust().forEach(kind -> missing.add((kind.isEmpty() ? "Settings" : kind) + ": Not imported. Confirm "
        + "this trust setting on this computer with Test connection, or set it yourself."));
    validate(reviewed, includeSecrets);
    // A package with such a connection is refused when it arrives; one kept before that is refused here.
    if (copy) signsInHere(entry).ifPresent(why -> { throw notPortable(why + "."); });
    Map<String, SecretInput> values = inputs(reviewed.path("secrets"), includeSecrets);
    try {
      String name = uniqueName(entry.path("name").asString(), reservedNames);
      Env env = Env.of(entry.path("env").asString());
      missing.addAll(connections.missingImportSettings(name, type, env, reviewed.path("config"), values));
      reservedNames.add(name);
      return new Prepared(name, type, env, reviewed.path("config"), values, missing.stream().distinct().toList());
    } catch (RuntimeException e) {
      values.values().forEach(SecretInput::clear);
      throw e;
    }
  }

  /**
   * Why a teammate's copy can't make {@code entry} on this computer: it would sign in as this computer (Google's
   * application default credentials, the Azure CLI's or a browser's sign-in, Vault SSH certificates of a store here),
   * not with anything its source sent; a source keeps such a connection out of its copies for the same reason.
   */
  public Optional<String> signsInHere(JsonNode entry) {
    String type = entry.path("type").asString("");
    if (!supported(type)) return Optional.empty();
    List<String> signIns = new ArrayList<>();
    com.gaterook.core.connections.internal.LocalBindings.commandSignIns(entry.path("config"),
        registry.manifest(type).orElseThrow().configSchema(), signIns);
    return signIns.stream().findFirst().map(why -> entry.path("name").asString("") + " can't come with a copy: " + why);
  }

  /** Resource checks happen before the batch transaction; incomplete entries never contact a resource. */
  public void preflightImport(Prepared prepared, String confirm) {
    if (!prepared.needsSetup()) connections.preflightCreate(prepared.name(), prepared.type(), prepared.env(),
        prepared.config(), prepared.secrets(), confirm);
  }

  /** Only complete entries that passed the batch preflight become enabled connections. */
  public ConnectionService.Summary importPrepared(Prepared prepared, String reason) {
    return prepared.needsSetup()
        ? connections.createImportDraft(prepared.name(), prepared.type(), prepared.env(), prepared.config(),
            prepared.secrets(), prepared.missing(), null, reason)
        : connections.create(prepared.name(), prepared.type(), prepared.env(), prepared.config(), prepared.secrets(),
            reason, ConnectionService.CONFIRM_DANGER);
  }

  public String uniqueName(String source) {
    return uniqueName(source, Set.of());
  }

  private String uniqueName(String source, Set<String> reservedNames) {
    Set<String> names = new HashSet<>(reservedNames);
    configs.all().forEach(c -> names.add(c.name()));
    if (!names.contains(source)) return source;
    for (int i = 2; i < 100_000; i++) {
      String suffix = "-" + i;
      String candidate = source.substring(0, Math.min(source.length(), 64 - suffix.length())).replaceAll("-+$", "") + suffix;
      if (!names.contains(candidate)) return candidate;
    }
    throw invalid("Too many connections with the same name.");
  }

  /**
   * An entry's config and credentials as an import takes them over, the credentials the source left out that it asks
   * for, and the kinds of trust setting the entry carried ({@code *} for array indexes, empty for a marked root, in the
   * order the entry holds them).
   */
  private record Portable(ObjectNode config, ObjectNode secrets, List<String> omitted, List<String> trust) {}

  /**
   * The entry without its trust settings: found by the installed connector's schema, never by what the entry says
   * about itself. Empty for an entry that cannot be imported ({@link #supported}): nothing of it is created, so its
   * schema is not walked.
   */
  private Optional<Portable> portable(JsonNode entry, boolean copy) {
    String type = entry.path("type").asString("");
    if (!supported(type)) return Optional.empty();
    JsonNode schema = registry.manifest(type).orElseThrow().configSchema();
    ObjectNode config = entry.path("config") instanceof ObjectNode given ? given.deepCopy()
        : JsonNodeFactory.instance.objectNode();
    Set<String> trust = leaveOutTrust(config, schema, copy);
    ObjectNode values = entry.path("secrets") instanceof ObjectNode given ? given.deepCopy()
        : JsonNodeFactory.instance.objectNode();
    for (String field : List.copyOf(values.propertyNames())) {
      trustOf(field, schema).ifPresent(kind -> { values.remove(field); trust.add(kind); });
    }
    // A credential the source left out of a trust setting is not asked for: the person decides that setting here.
    List<String> omitted = new ArrayList<>();
    for (JsonNode field : entry.path("omittedSecretFields")) {
      Optional<String> kind = trustOf(field.asString(), schema);
      if (kind.isPresent()) trust.add(kind.get());
      else omitted.add(field.asString());
    }
    return Optional.of(new Portable(config, values, List.copyOf(omitted), List.copyOf(trust)));
  }

  /**
   * Removes the trust settings ({@code x-person-only}) from {@code config}, whatever they hold ({@code null},
   * {@code false} and empty ones too), wherever the schema marks them.
   *
   * @return the kinds removed ({@code *} for array indexes), each once, in the order the config held them
   */
  private static Set<String> leaveOutTrust(ObjectNode config, JsonNode schema, boolean copy) {
    List<PersonOnlyFields.Held> held;
    try { held = PersonOnlyFields.held(config, schema); }
    catch (IllegalArgumentException e) { throw tooComplex(); }
    if (copy) held = held.stream().filter(h -> !travels(h.template())).toList();
    // From the last to the first: removing an array item keeps the indexes of those before it.
    for (int i = held.size() - 1; i >= 0; i--) leaveOut(config, held.get(i));
    Set<String> kinds = new LinkedHashSet<>();
    held.forEach(setting -> kinds.add(setting.template()));
    return kinds;
  }

  /** The kind of trust setting a credential field belongs to, if it belongs to one. */
  private static Optional<String> trustOf(String field, JsonNode schema) {
    try { return PersonOnlyFields.covering(schema, field); }
    catch (IllegalArgumentException e) { throw tooComplex(); }
  }

  private static ProblemException tooComplex() {
    return invalid("The connection's settings are too large, or its connector's schema too complex, to check for "
        + "trust settings.");
  }

  /**
   * Removes one trust setting. An item of a list of them ({@code *} in its template) is removed, and the others, trust
   * settings too, move up; an item that a numbered property names is replaced by {@code null}, so that no later item
   * moves into its place and is read as the trust setting.
   */
  private static void leaveOut(ObjectNode root, PersonOnlyFields.Held setting) {
    String pointer = setting.pointer();
    if (pointer.isEmpty()) { root.removeAll(); return; }
    int slash = pointer.lastIndexOf('/');
    JsonNode parent = root.at(pointer.substring(0, slash));
    String key = SecretFields.unescape(pointer.substring(slash + 1));
    if (parent instanceof ObjectNode object) object.remove(key);
    else if (parent instanceof ArrayNode array && key.matches("\\d+")) {
      if (setting.template().endsWith("/*")) array.remove(Integer.parseInt(key));
      else array.set(Integer.parseInt(key), JsonNodeFactory.instance.nullNode());
    }
  }

  /**
   * The kinds for a warning, cut well within the 1,024 characters a share allows per warning; a marked root reads
   * "all settings".
   */
  private static String names(Collection<String> kinds) {
    StringBuilder out = new StringBuilder();
    int shown = 0;
    for (String kind : kinds) {
      String name = kind.isEmpty() ? "all settings" : kind;
      if (out.length() + name.length() > 600) break;
      if (!out.isEmpty()) out.append(", ");
      out.append(name);
      shown++;
    }
    if (shown == 0) return kinds.size() + (kinds.size() == 1 ? " setting" : " settings");
    if (shown < kinds.size()) out.append(" and ").append(kinds.size() - shown).append(" more");
    return out.toString();
  }

  private static Map<String, SecretInput> inputs(JsonNode secrets, boolean included) {
    Map<String, SecretInput> out = new LinkedHashMap<>();
    if (!included) return out;
    for (var field : secrets.properties()) {
      if (!field.getKey().startsWith("/") || field.getKey().length() > 512 || !field.getValue().isString()
          || field.getValue().asString().length() > 1_048_576) throw invalid("Invalid shared secret field.");
      out.put(field.getKey(), SecretInput.local(field.getValue().asString().toCharArray()));
    }
    return out;
  }

  private static List<String> localFields(JsonNode config, JsonNode schema) {
    Set<String> fields = new java.util.LinkedHashSet<>();
    for (var field : SchemaPointers.collect(schema, s -> s.has("x-file-picker"))) fields.addAll(SchemaPointers.values(config, field.template()).keySet());
    collectLocal(config, "", fields);
    return List.copyOf(fields);
  }

  private static void collectLocal(JsonNode node, String path, Set<String> out) {
    if (node.isObject()) for (var field : node.properties()) {
      String p = path + "/" + SecretFields.escape(field.getKey());
      if (Set.of("privateKeyPath", "kubeconfigPath", "profile", "credentialFile", "credentialsFile", "tokenFile", "caFile", "certFile", "keyFile").contains(field.getKey())) out.add(p);
      else collectLocal(field.getValue(), p, out);
    }
    else if (node.isArray()) for (int i = 0; i < node.size(); i++) collectLocal(node.get(i), path + "/" + i, out);
  }

  static void remove(JsonNode root, String path) {
    int slash = path.lastIndexOf('/');
    JsonNode parent = root.at(path.substring(0, slash));
    String key = SecretFields.unescape(path.substring(slash + 1));
    if (parent instanceof ObjectNode object) object.remove(key);
    else if (parent instanceof ArrayNode array && key.matches("\\d+")) array.set(Integer.parseInt(key), JsonNodeFactory.instance.nullNode());
  }

  private static ProblemException invalid(String detail) {
    return ProblemException.unprocessable("Check endpoint share", detail, "/bundle/connections");
  }

  private static ProblemException notPortable(String detail) {
    return ProblemException.conflict("Not in the copy", detail);
  }
}
