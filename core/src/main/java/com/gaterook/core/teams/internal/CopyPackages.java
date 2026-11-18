package com.gaterook.core.teams.internal;

import com.gaterook.connector.api.ToolDefinition.Mode;
import com.gaterook.core.endpoints.EndpointShareService;
import com.gaterook.core.endpoints.EndpointSnapshot;
import com.gaterook.core.endpoints.EndpointSnapshotService;
import com.gaterook.core.teams.internal.persistence.TeamGrantEntity;
import com.gaterook.core.teams.internal.persistence.TeamShareEntity;
import com.gaterook.teams.protocol.B64;
import com.gaterook.teams.protocol.Hashes;
import com.gaterook.teams.protocol.ProtocolException;
import com.gaterook.teams.protocol.Statements;
import com.gaterook.teams.protocol.TeamsJson;
import java.nio.ByteBuffer;
import java.nio.charset.CharacterCodingException;
import java.nio.charset.CodingErrorAction;
import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;
import java.security.interfaces.ECPublicKey;
import java.time.Clock;
import java.time.temporal.ChronoUnit;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.stereotype.Component;
import tools.jackson.core.JacksonException;
import tools.jackson.core.StreamReadConstraints;
import tools.jackson.core.StreamReadFeature;
import tools.jackson.core.json.JsonFactory;
import tools.jackson.core.util.JsonRecyclerPools;
import tools.jackson.databind.DeserializationFeature;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;
import tools.jackson.databind.node.ObjectNode;

/**
 * The package of a copy (docs/teams.md §8): the endpoint-share payload of the shared endpoint, cut down to the
 * connections and tools the share offers in the modes a teammate's call gets, with their secrets; wrapped with the
 * share and the grant it is for, and named by a statement the source's device signs ({@code share}, {@code grant},
 * {@code version}, {@code hash}, {@code size}). It travels only over a peer session, and the recipient's core takes it
 * only as that statement names it.
 */
@Component
public class CopyPackages {

  public static final String FORMAT = "gaterook-team-package";
  /** The largest package: the endpoint-share payload's 6 MiB and what wraps it. */
  public static final int MAX_BYTES = EndpointShareService.MAX_BYTES + 64 * 1024;
  /**
   * Tokens a package may hold: an endpoint's settings, a hundred connections with their tools and templates fit many
   * times over, and a package made of empty objects can't fill the memory before its checks refuse it.
   */
  static final long MAX_TOKENS = 400_000;
  /** What a package statement says; one with anything else is refused. */
  static final Set<String> STATEMENT_MEMBERS = Set.of("share", "grant", "version", "hash", "size");
  private static final Set<String> WRAPPER_MEMBERS = Set.of("format", "version", "share", "grant", "content");

  /**
   * Reads a package: strict UTF-8, duplicate members refused, nothing after the object, bounded depth and sizes. The
   * endpoint-share payload's own checks follow ({@link EndpointShareService#preview}).
   */
  private static final JsonMapper READER = JsonMapper.builder(JsonFactory.builder()
      .recyclerPool(JsonRecyclerPools.nonRecyclingPool())
      .enable(StreamReadFeature.STRICT_DUPLICATE_DETECTION)
      .streamReadConstraints(StreamReadConstraints.builder().maxNestingDepth(64).maxNumberLength(64)
          .maxStringLength(MAX_BYTES).maxTokenCount(MAX_TOKENS).build())
      .build()).enable(DeserializationFeature.FAIL_ON_TRAILING_TOKENS).build();

  /** A package the source built: its bytes, their hash, and the statement that names them. */
  public record Built(long version, byte[] bytes, String hash, Statements.Statement statement) {}

  /** A package that verified: what the statement names, and the endpoint-share payload it holds. */
  public record Verified(long version, String hash, long size, Statements.Statement statement, JsonNode content) {}

  private final ObjectProvider<EndpointShareService> shareService;
  private final ObjectProvider<com.gaterook.core.connections.ConnectionShares> connectionShares;
  private final EndpointSnapshotService snapshots;
  private final TeamAccounts accounts;
  private final com.gaterook.core.platform.HmacKeys keys;
  private final Clock clock;
  private final SecureRandom random = new SecureRandom();

  public CopyPackages(ObjectProvider<EndpointShareService> shareService,
      ObjectProvider<com.gaterook.core.connections.ConnectionShares> connectionShares,
      EndpointSnapshotService snapshots, TeamAccounts accounts, com.gaterook.core.platform.HmacKeys keys,
      Clock clock) {
    this.keys = keys;
    this.shareService = shareService;
    this.connectionShares = connectionShares;
    this.snapshots = snapshots;
    this.accounts = accounts;
    this.clock = clock;
  }

  // ── The source ─────────────────────────────────────────────────────────────────────────────────────────────

  /**
   * The package of {@code share} for {@code grant} at the share's current version: only the connections that bring an
   * offered tool, each tool in the mode a teammate's call gets (Off for the rest), their secrets, and templates without
   * credential-like text.
   *
   * @throws IllegalStateException when the share's endpoint is gone or moved to another environment
   */
  public Built build(TeamShareEntity share, TeamGrantEntity grant) {
    ObjectNode content = content(share);
    ObjectNode wrapper = TeamsJson.object().put("format", FORMAT).put("version", 1);
    wrapper.set("share", TeamsJson.object().put("id", share.id()).put("version", share.shareVersion())
        .put("env", share.env()).put("title", share.title()));
    wrapper.put("grant", grant.id());
    wrapper.set("content", content);
    byte[] bytes = TeamsJson.MAPPER.writeValueAsBytes(wrapper);
    if (bytes.length > MAX_BYTES) {
      throw new IllegalStateException("The package is larger than " + MAX_BYTES + " bytes");
    }
    String hash = B64.encode(Hashes.sha256(bytes));
    ObjectNode body = TeamsJson.object().put("share", share.id()).put("grant", grant.id())
        .put("version", share.shareVersion()).put("hash", hash).put("size", bytes.length);
    Statements.Statement statement = Statements.sign(accounts.key(), Statements.Type.PACKAGE, share.orgId(),
        share.teamId(), body, clock.instant().truncatedTo(ChronoUnit.SECONDS), random);
    return new Built(share.shareVersion(), bytes, hash, statement);
  }

  /**
   * The SHA-256 of what a package of {@code share} holds now, whoever it is for and whenever it is made: a new version
   * of the share when it changes ({@link CopyVersions}).
   */
  public String contentHash(TeamShareEntity share) {
    ObjectNode content = content(share);
    content.remove("createdAt");
    // Keyed: the content holds the connections' secrets, and a plain hash of it in the database would let someone
    // with the file test guesses of them.
    byte[] bytes = TeamsJson.MAPPER.writeValueAsString(ReceivedCopies.sorted(content))
        .getBytes(java.nio.charset.StandardCharsets.UTF_8);
    byte[] label = "gaterook.copy-content.v1".getBytes(java.nio.charset.StandardCharsets.US_ASCII);
    byte[] input = new byte[label.length + bytes.length];
    System.arraycopy(label, 0, input, 0, label.length);
    System.arraycopy(bytes, 0, input, label.length, bytes.length);
    return B64.encode(keys.mac(com.gaterook.core.platform.HmacKeys.Purpose.TEAM_SEAL, input));
  }

  private ObjectNode content(TeamShareEntity share) {
    EndpointSnapshot endpoint = share.endpointId() == null ? null : snapshots.get(share.endpointId()).orElse(null);
    EndpointSnapshot restricted = endpoint == null ? null
        : RestrictedEndpoints.restrict(endpoint, share).orElse(null);
    if (restricted == null || restricted.connections().isEmpty()) {
      throw new IllegalStateException("The shared endpoint is gone, moved to another environment, or offers nothing");
    }
    Map<String, Mode> modes = new HashMap<>();
    for (EndpointSnapshot.Pair p : restricted.pairs()) {
      modes.put(p.config().name() + "\n" + p.toolKey(), p.mode());
    }
    // Only what an import can make on another computer: an external MCP server, whose setup is that computer's
    // own, isn't copied (its tools stay with remote access).
    List<String> names = restricted.connections().stream().filter(w -> connectionShares.getObject()
        .supported(w.config().type())).map(w -> w.config().name()).toList();
    if (names.isEmpty()) {
      throw new IllegalStateException("None of the shared connections can be copied");
    }
    ObjectNode content = shareService.getObject().export(endpoint.slug(), names, true, false);
    for (JsonNode entry : content.path("connections")) {
      String connection = entry.path("name").asString("");
      for (JsonNode tool : entry.path("tools")) {
        Mode mode = modes.getOrDefault(connection + "\n" + tool.path("toolKey").asString(""), Mode.OFF);
        ((ObjectNode) tool).put("mode", mode.name());
      }
    }
    return content;
  }

  // ── The recipient ──────────────────────────────────────────────────────────────────────────────────────────

  /**
   * The statement of a package for {@code grant}, a copy grant this home received: signed by the source's pinned
   * device ({@code host}), for this grant and its share, of a size a package may have.
   */
  public static Statements.Statement statement(TeamGrantEntity grant, ECPublicKey host, String jws,
      java.time.Instant now) {
    Statements.Statement s = Statements.verify(jws, Statements.Type.PACKAGE,
        d -> d.equals(grant.counterpartDevice()) ? host : null, STATEMENT_MEMBERS, now);
    ObjectNode p = s.payload();
    if (!grant.id().equals(p.path("grant").asString("")) || !grant.shareId().equals(p.path("share").asString(""))
        || !grant.orgId().equals(s.org())) {
      throw new ProtocolException("wrong-context", "The package is for another grant");
    }
    long size = TeamsJson.integer(p, "size", "The package statement");
    long version = TeamsJson.integer(p, "version", "The package statement");
    String hash = TeamsJson.text(p, "hash", 43, "The package statement");
    if (size < 1 || size > MAX_BYTES || version < 1 || hash.length() != 43) {
      throw new ProtocolException("malformed", "The package statement is malformed");
    }
    return s;
  }

  /**
   * Package {@code bytes} as {@code statement} names it: the same hash and size, the wrapper for this grant and
   * version, and an endpoint-share payload whose own checks pass.
   */
  public Verified verify(TeamGrantEntity grant, Statements.Statement statement, byte[] bytes) {
    ObjectNode p = statement.payload();
    String hash = B64.encode(Hashes.sha256(bytes));
    if (bytes.length != p.path("size").asLong(-1) || !hash.equals(p.path("hash").asString(""))) {
      throw new ProtocolException("bad-hash", "The package isn't what its statement names");
    }
    ObjectNode wrapper = read(bytes);
    TeamsJson.onlyMembers(wrapper, WRAPPER_MEMBERS, "The package");
    JsonNode share = wrapper.path("share");
    TeamsJson.onlyMembers(share, Set.of("id", "version", "env", "title"), "The package's share");
    if (!FORMAT.equals(wrapper.path("format").asString("")) || wrapper.path("version").asInt(0) != 1
        || !grant.id().equals(wrapper.path("grant").asString(""))
        || !grant.shareId().equals(share.path("id").asString(""))
        || share.path("version").asLong(-1) != p.path("version").asLong()
        || !grant.env().equals(share.path("env").asString(""))) {
      throw new ProtocolException("wrong-context", "The package is for another share, grant or version");
    }
    JsonNode content = wrapper.path("content");
    shareService.getObject().preview(content);
    for (JsonNode entry : content.path("connections")) {
      if (!grant.env().equals(entry.path("env").asString(""))) {
        throw new ProtocolException("wrong-context", "A connection of the package is of another environment");
      }
    }
    return new Verified(p.path("version").asLong(), hash, bytes.length, statement, content);
  }

  /** The endpoint-share payload of package bytes this home stored after verifying them. */
  public static JsonNode content(byte[] bytes) {
    return read(bytes).path("content");
  }

  private static ObjectNode read(byte[] bytes) {
    if (bytes.length > MAX_BYTES) {
      throw new ProtocolException("too-large", "The package is too large");
    }
    String text;
    try {
      text = StandardCharsets.UTF_8.newDecoder().onMalformedInput(CodingErrorAction.REPORT)
          .onUnmappableCharacter(CodingErrorAction.REPORT).decode(ByteBuffer.wrap(bytes)).toString();
    } catch (CharacterCodingException e) {
      throw new ProtocolException("malformed", "The package is not UTF-8");
    }
    try {
      JsonNode node = READER.readTree(text);
      if (node instanceof ObjectNode object) {
        return object;
      }
    } catch (JacksonException e) {
      // Below.
    }
    throw new ProtocolException("malformed", "The package is not a JSON object");
  }
}
