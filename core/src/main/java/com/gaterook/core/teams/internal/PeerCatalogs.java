package com.gaterook.core.teams.internal;

import com.gaterook.core.platform.CanonicalJson;
import com.gaterook.core.teams.internal.persistence.TeamCatalogEntity;
import com.gaterook.core.teams.internal.persistence.TeamGrantEntity;
import com.gaterook.teams.protocol.B64;
import com.gaterook.teams.protocol.Hashes;
import com.gaterook.teams.protocol.ProtocolException;
import com.gaterook.teams.protocol.Statements;
import com.gaterook.teams.protocol.TeamsJson;
import java.security.interfaces.ECPublicKey;
import java.time.Clock;
import java.time.Instant;
import java.time.temporal.ChronoUnit;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import org.springframework.stereotype.Component;
import tools.jackson.core.JacksonException;
import tools.jackson.core.StreamReadConstraints;
import tools.jackson.core.StreamReadFeature;
import tools.jackson.core.json.JsonFactory;
import tools.jackson.databind.DeserializationFeature;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;
import tools.jackson.databind.node.ObjectNode;

/**
 * The remote catalogs of the grants this home received (docs/teams.md §7): what the host's GateRook lists for a
 * teammate, taken only as the host's device signed it. A catalog is whole or absent: its bytes hash to what the host
 * device's catalog statement names, the statement names the grant's share, and a catalog of a lower version than the
 * one this home holds, or than the one the approval named, is refused. The Team Service never sees one: it comes over
 * the peer session.
 */
@Component
public class PeerCatalogs {

  private final Map<String, Object> locks = new java.util.concurrent.ConcurrentHashMap<>();

  /** Largest catalog body: far more tools than an endpoint publishes. */
  static final int MAX_BODY = 2 * 1024 * 1024;
  /** Tools one catalog brings; more are refused whole, like a list cut short on the host. */
  static final int MAX_TOOLS = 2_000;
  static final int MAX_TOOL_BYTES = 256 * 1024;
  private static final Set<String> STATEMENT_MEMBERS = Set.of("share", "version", "hash");

  /**
   * Reads catalog bodies: ordinary JSON, with schemas nested deeper than a statement, but no member twice and nothing
   * after the document.
   */
  private static final JsonMapper BODIES = JsonMapper.builder(JsonFactory.builder()
      .enable(StreamReadFeature.STRICT_DUPLICATE_DETECTION)
      .streamReadConstraints(StreamReadConstraints.builder().maxNestingDepth(128).maxNumberLength(40)
          .maxStringLength(MAX_BODY).build()).build())
      .enable(DeserializationFeature.FAIL_ON_TRAILING_TOKENS).build();

  /**
   * One tool of a catalog.
   *
   * @param name              the host's name for it
   * @param definition        the tool as the host listed it
   * @param definitionHash    SHA-256 of that listing: any change the host makes shows
   * @param read              the host's catalog marks it read-only, and nobody else has to approve it
   * @param recipientApproves the host runs its calls without asking its person: this computer asks its own
   */
  public record Tool(String name, ObjectNode definition, String definitionHash, String reviewHash, boolean read,
      boolean recipientApproves) {}

  public record Service(String name, String type, int tools) {}

  /**
   * A catalog as this home holds it.
   *
   * @param approvals who approves a call that needs approval: {@code host} or {@code recipient}
   */
  public record Catalog(long version, String hash, String title, String approvals, List<Tool> tools,
      Instant fetchedAt, List<Service> services) {

    public Optional<Tool> tool(String name) {
      return tools.stream().filter(t -> t.name().equals(name)).findFirst();
    }
  }

  private record Parsed(String hash, Catalog catalog) {}

  private final ReceivedStore store;
  private final TeamPins pins;
  private final ReceivedGrants grants;
  private final Clock clock;
  private final Map<String, Parsed> parsed = new ConcurrentHashMap<>();

  public PeerCatalogs(ReceivedStore store, TeamPins pins, ReceivedGrants grants, Clock clock) {
    this.store = store;
    this.pins = pins;
    this.grants = grants;
    this.clock = clock;
  }

  /**
   * Takes the host's answer to {@code catalog.get} for {@code grant}:
   * {@code {"t":"catalog","version":n,"hash":…,"body":<base64url>,"statement":<catalog statement>}}.
   *
   * @return whether this home now holds another catalog than before
   * @throws ProtocolException when the catalog doesn't verify; the one this home holds stays
   */
  public boolean take(TeamGrantEntity grant, JsonNode message) {
    // Two calls that fetched at once store one after the other: the row's version settles between them.
    synchronized (locks.computeIfAbsent(grant.id(), k -> new Object())) {
      return takeNow(grant, message);
    }
  }

  private boolean takeNow(TeamGrantEntity grant, JsonNode message) {
    if (message == null || !"catalog".equals(message.path("t").asString(""))) {
      throw new ProtocolException("malformed", "The host sent no catalog");
    }
    byte[] body = B64.decode(message.path("body").asString(""), MAX_BODY, "The catalog");
    String hash = B64.encode(Hashes.sha256(body));
    if (!hash.equals(message.path("hash").asString(""))) {
      throw new ProtocolException("bad-hash", "The catalog isn't the one its hash names");
    }
    ECPublicKey hostKey = pins.key(grant.counterpartDevice()).orElseThrow(() -> new ProtocolException(
        "unknown-device", "The device that shared is no longer trusted here"));
    Instant now = clock.instant();
    Statements.Statement statement = Statements.verify(message.path("statement").asString(""),
        Statements.Type.CATALOG, d -> d.equals(grant.counterpartDevice()) ? hostKey : null, STATEMENT_MEMBERS, now);
    ObjectNode s = statement.payload();
    long version = TeamsJson.integer(s, "version", "The catalog statement");
    if (!grant.shareId().equals(s.path("share").asString("")) || !grant.orgId().equals(statement.org())
        || !hash.equals(s.path("hash").asString("")) || version != message.path("version").asLong(-1)) {
      throw new ProtocolException("wrong-context", "The catalog statement is for another share or catalog");
    }
    if (version == grant.shareVersion() && grant.catalogHash() != null && !hash.equals(grant.catalogHash())) {
      throw new ProtocolException("stale", "The catalog differs from the approved revision");
    }
    if (version < grant.shareVersion()) {
      throw new ProtocolException("stale", "The catalog is older than the one the approval named");
    }
    Optional<TeamCatalogEntity> held = store.catalog(grant.id());
    if (held.isPresent() && (version < held.get().shareVersion() ||
        version == held.get().shareVersion() && !hash.equals(held.get().hash()))) {
      throw new ProtocolException("stale", "The catalog is older than the one this computer holds");
    }
    if (held.isPresent() && statement.issuedAt().isBefore(held.get().statementIat().minus(Statements.CLOCK_SKEW))) {
      // An older statement never replaces a newer one, whatever version it names.
      throw new ProtocolException("stale", "The catalog was signed before the one this computer holds");
    }
    // Read before it is stored: a body this home can't use never replaces one it can.
    Catalog catalog = parse(grant, body, hash, version, now);
    if (held.isPresent() && held.get().hash().equals(hash)) {
      TeamCatalogEntity row = held.get();
      row.seen(now.truncatedTo(ChronoUnit.SECONDS));
      store.save(row);
      return false;
    }
    TeamCatalogEntity row = held.orElseGet(() -> new TeamCatalogEntity(grant.id()));
    row.replace(version, hash, body, statement.jws(), statement.issuedAt(), now.truncatedTo(ChronoUnit.SECONDS));
    store.save(row);
    parsed.put(grant.id(), new Parsed(hash, catalog));
    return true;
  }

  /** The catalog this home holds for {@code grant}, when it has one that verifies. */
  public Optional<Catalog> of(TeamGrantEntity grant) {
    Optional<TeamCatalogEntity> row = store.catalog(grant.id());
    if (row.isEmpty()) {
      parsed.remove(grant.id());
      return Optional.empty();
    }
    Parsed known = parsed.get(grant.id());
    if (known != null && known.hash().equals(row.get().hash())) {
      return Optional.of(known.catalog());
    }
    try {
      Catalog c = parse(grant, row.get().body(), row.get().hash(), row.get().shareVersion(), row.get().fetchedAt());
      parsed.put(grant.id(), new Parsed(row.get().hash(), c));
      return Optional.of(c);
    } catch (ProtocolException e) {
      return Optional.empty();
    }
  }

  /** When this home last fetched the catalog of {@code grantId}, if ever. */
  public Optional<Instant> fetchedAt(String grantId) {
    return store.catalog(grantId).map(TeamCatalogEntity::fetchedAt);
  }

  /** Forgets the catalog of a grant that ended. */
  public void forget(String grantId) {
    parsed.remove(grantId);
    locks.remove(grantId);
    store.deleteCatalog(grantId);
  }

  private Catalog parse(TeamGrantEntity grant, byte[] body, String hash, long version, Instant fetchedAt) {
    JsonNode doc;
    try {
      doc = BODIES.readTree(body);
    } catch (JacksonException e) {
      throw new ProtocolException("malformed", "The catalog is not valid JSON");
    }
    if (doc == null || !doc.isObject() || doc.path("v").asInt(0) != 1) {
      throw new ProtocolException("unsupported", "The catalog has an unsupported version");
    }
    if (!grant.shareId().equals(doc.path("share").asString("")) || doc.path("version").asLong(-1) != version
        || !grant.env().equals(doc.path("env").asString(""))) {
      throw new ProtocolException("wrong-context", "The catalog is of another share, version or environment");
    }
    JsonNode list = doc.path("tools");
    if (!list.isArray() || list.size() > MAX_TOOLS) {
      throw new ProtocolException("malformed", "The catalog lists no tools, or more than a share brings");
    }
    // Who approves: what the catalog says now, and never looser than what the approval said for a catalog that
    // doesn't say (a host that leaves approvals to the recipient always says so).
    String approvals = doc.path("approvals").asString(grants.terms(grant).approvals());
    if (!approvals.equals("host") && !approvals.equals("recipient")) {
      throw new ProtocolException("malformed", "The catalog doesn't say who approves");
    }
    boolean recipient = approvals.equals("recipient");
    Set<String> held = null;
    if (doc.path("recipientApproves").isArray()) {
      held = new HashSet<>();
      for (JsonNode n : doc.get("recipientApproves")) {
        held.add(n.asString(""));
      }
    }
    List<Tool> tools = new ArrayList<>();
    JsonNode review = doc.get("toolReview");
    if (review != null && (!review.isObject() || review.size() > list.size())) {
      throw new ProtocolException("malformed", "Invalid catalog tool review data");
    }
    Set<String> names = new HashSet<>();
    for (JsonNode t : list) {
      if (!t.isObject()) {
        throw new ProtocolException("malformed", "A tool of the catalog is not an object");
      }
      String name = t.path("name").asString("");
      if (name.isEmpty() || name.length() > 128 || !names.add(name)) {
        throw new ProtocolException("malformed", "A tool of the catalog has no name, or one another tool has");
      }
      byte[] canonical = CanonicalJson.bytes(t);
      if (canonical.length > MAX_TOOL_BYTES || !t.path("inputSchema").isObject()) {
        throw new ProtocolException("malformed", "The tool " + clip(name) + " of the catalog can't be used");
      }
      JsonNode a = t.path("annotations");
      boolean declaredRead = a.path("readOnlyHint").asBoolean(false) && !a.path("destructiveHint").asBoolean(false);
      // A catalog that leaves approvals to the recipient names the tools concerned; one that doesn't name them
      // leaves every tool that isn't marked read-only.
      boolean recipientApproves = recipient && (held == null ? !declaredRead : held.contains(name));
      tools.add(new Tool(name, (ObjectNode) t, CanonicalJson.sha256Hex(canonical),
          review == null ? null : PeerToolReview.hash((ObjectNode) t, review.get(name)),
          declaredRead && !recipientApproves, recipientApproves));
    }
    return new Catalog(version, hash, clip(doc.path("title").asString(grant.title())), approvals,
        List.copyOf(tools), fetchedAt, services(doc.get("services")));
  }

  /** An older host sent only tools. Keep its aggregate card until it shares the service list. */
  private static List<Service> services(JsonNode list) {
    if (list == null) return null;
    if (!list.isArray() || list.size() > MAX_TOOLS) {
      throw new ProtocolException("malformed", "Invalid catalog service list");
    }
    List<Service> result = new ArrayList<>();
    Set<String> names = new HashSet<>();
    for (JsonNode service : list) {
      String name = service.path("name").asString("");
      String type = service.path("type").asString("");
      JsonNode tools = service.path("tools");
      if (name.length() > 128 || !com.gaterook.core.connections.ConnectionService.NAME.matcher(name).matches()
          || !names.add(name) || !type.matches("[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}")
          || !tools.isIntegralNumber() || !tools.canConvertToInt() || tools.intValue() < 0) {
        throw new ProtocolException("malformed", "Invalid catalog service");
      }
      result.add(new Service(name, type, tools.intValue()));
    }
    return List.copyOf(result);
  }

  private static String clip(String s) {
    String t = s == null ? "" : s.strip();
    return t.length() > 80 ? t.substring(0, 80) : t;
  }
}
