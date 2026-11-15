package com.gaterook.core.connections;

import com.gaterook.connector.api.ConnectionConfig;
import com.gaterook.connector.api.ConnectorManifest;
import com.gaterook.connector.api.SecretUnavailableException;
import com.gaterook.core.connections.internal.SecretFields;
import com.gaterook.core.platform.Masker;
import com.gaterook.core.platform.SchemaValidator;
import com.gaterook.core.secrets.ScopedSecretResolver;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.JsonNodeFactory;
import tools.jackson.databind.node.ObjectNode;
import tools.jackson.databind.node.StringNode;

/**
 * Text fields read from a store ({@code vault://kv/prod/db#username} in the user or database field): one resolver for
 * every text field of every connector. The stored config keeps a placeholder there, like a secret field's reference;
 * the config a connector gets for one call has the value, read through that call's resolver, so a connector reads the
 * field as it reads a typed one. Values of text fields are not secret by their schema and aren't tainted; the fields
 * that say where credentials go ({@code host}, {@code url}), name a file of this computer, or hold what only the
 * person sets are never read from a store ({@link SecretFields#textTemplates}).
 *
 * <p>A value read from a store is held to what a typed one is held to when it is saved ({@link #check}): the length
 * and pattern of its field, and nothing that looks like a credential. The store's value is whatever someone wrote
 * there, and the save only saw a stand-in for it.
 */
public final class ConnectionTexts {

  /** The keywords of a text field that say what its value may be. */
  private static final List<String> TEXT_KEYWORDS = List.of("minLength", "maxLength", "pattern");

  /** How long checking one value against its field may take: a pattern is a connector's, the value a store's. */
  private static final Duration CHECK_BUDGET = Duration.ofMillis(250);

  /** Its own compiled schemas: a few small ones, only for connections that read a text field from a store. */
  private static final SchemaValidator SCHEMAS = new SchemaValidator();

  private static final Masker MASKER = new Masker();

  private ConnectionTexts() {}

  /** The text fields of {@code cfg} read from a store, by pointer. */
  public static List<String> fromStore(ConnectionConfig cfg, ConnectorManifest manifest) {
    JsonNode schema = manifest == null ? null : manifest.configSchema();
    if (schema == null || cfg.secretFields().isEmpty()) {
      return List.of();
    }
    List<String> secrets = SecretFields.templates(schema);
    List<String> texts = SecretFields.textTemplates(schema);
    return cfg.secretFields().stream().filter(f -> !SecretFields.matches(secrets, f) && SecretFields.matches(texts, f))
        .sorted().toList();
  }

  /**
   * The config of one call with each text field read from its store: {@code cfg} itself when none is.
   *
   * @param secrets the call's resolver: the values are read for this call (cached by the store's TTL)
   * @throws SecretUnavailableException when a store can't answer: the call fails as it would for a secret
   */
  public static ConnectionConfig fill(ConnectionConfig cfg, ConnectorManifest manifest, ScopedSecretResolver secrets)
      throws SecretUnavailableException {
    List<String> fields = secrets == null ? List.of() : fromStore(cfg, manifest).stream().filter(secrets::isSet)
        .toList();
    if (fields.isEmpty()) {
      return cfg;
    }
    ObjectNode config = cfg.config() instanceof ObjectNode o ? o.deepCopy() : JsonNodeFactory.instance.objectNode();
    for (String field : fields) {
      String value = secrets.text(field);
      check(manifest.configSchema(), field, value);
      SecretFields.set(config, field, StringNode.valueOf(value));
    }
    return new ConnectionConfig(cfg.id(), cfg.name(), cfg.type(), cfg.env(), cfg.version(), config,
        cfg.secretFields(), cfg.metadata());
  }

  /**
   * Refuses a value a store holds for a text field when a typed one wouldn't be saved there: it doesn't fit the
   * field's length or pattern in any branch of the schema that has the field, or it looks like a credential (a text
   * field's value isn't masked, so a reference that names a password or a whole secret would hand it to the agent).
   * A certificate and the fields the schema marks as public identifiers or as allowed to carry a key are no
   * credentials, as when they are typed. The message names the field, never the value.
   *
   * @throws SecretUnavailableException the call fails as it does for a secret that can't be read
   */
  static void check(JsonNode schema, String field, String value) throws SecretUnavailableException {
    List<JsonNode> definitions = SecretFields.textDefinitions(schema, field);
    StringNode text = StringNode.valueOf(value);
    boolean fits = definitions.isEmpty();
    for (JsonNode definition : definitions) {
      ObjectNode asked = JsonNodeFactory.instance.objectNode().put("type", "string");
      for (String keyword : TEXT_KEYWORDS) {
        if (definition.has(keyword)) {
          asked.set(keyword, definition.get(keyword));
        }
      }
      if (SCHEMAS.validateBounded(asked, text, CHECK_BUDGET).isEmpty()) {
        fits = true;
        break;
      }
    }
    if (!fits) {
      throw new SecretUnavailableException("The value the store holds for " + field + " isn't one this field "
          + "takes (its length or its form). Check what the field's reference names.", null);
    }
    List<String> exempt = new ArrayList<>(SecretFields.notSecretTemplates(schema));
    exempt.addAll(SecretFields.keyAllowedTemplates(schema));
    if (!SecretFields.matches(exempt, field) && !value.startsWith("-----BEGIN CERTIFICATE-----")
        && MASKER.looksLikeSecret(value, false).isPresent()) {
      throw new SecretUnavailableException("The value the store holds for " + field + " looks like a credential, "
          + "and a text field's value isn't masked. Point the field's reference at the value it needs (a key of the "
          + "secret, such as #username).", null);
    }
  }
}
