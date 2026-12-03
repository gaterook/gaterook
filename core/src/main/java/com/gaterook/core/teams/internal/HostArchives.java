package com.gaterook.core.teams.internal;

import com.gaterook.core.teams.internal.persistence.TeamShareEntity;
import com.gaterook.core.teams.internal.persistence.TeamGrantEntity;
import com.gaterook.core.teams.internal.persistence.TeamCopyEntity;
import com.gaterook.teams.protocol.B64;
import com.gaterook.teams.protocol.Hashes;
import com.gaterook.teams.protocol.ProtocolException;
import com.gaterook.teams.protocol.Statements;
import com.gaterook.teams.protocol.TeamsJson;
import java.security.SecureRandom;
import java.security.interfaces.ECPublicKey;
import java.time.Instant;
import java.util.Arrays;
import java.util.Objects;
import java.util.Set;
import javax.sql.DataSource;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ObjectNode;

/** The owner authenticates one immutable credential package per logical share/version for authorized hosts. */
@Component
public class HostArchives {
  private static final Set<String> MEMBERS = Set.of("share", "env", "version", "hash", "expiresAt");
  private final JdbcTemplate jdbc;
  private final TeamSeal seal;
  private final TeamAccounts accounts;
  private final TeamWrites writes;
  private final TrustedTime time;
  private final SecureRandom random = new SecureRandom();

  public HostArchives(DataSource database, TeamSeal seal, TeamAccounts accounts, TeamWrites writes, TrustedTime time) {
    this.jdbc = new JdbcTemplate(database);
    this.seal = seal;
    this.accounts = accounts;
    this.writes = writes;
    this.time = time;
  }

  record Context(String org, String team, String root, String owner, ECPublicKey key, String env, Instant until) {
    String scope() { return org + "/" + root + "/" + owner; }
  }

  /** The newest archive known for the same owner/root also bounds use of sibling copy grants. */
  public boolean current(TeamGrantEntity g, TeamCopyEntity row) {
    return row.appliedVersion() != null && current(g, row.appliedVersion());
  }

  boolean materializable(TeamGrantEntity g, TeamCopyEntity row) {
    return current(g, row.shareVersion());
  }

  private boolean current(TeamGrantEntity g, long version) {
    try {
      var terms = ShareAssignments.payload(g.approvalJws()).path("terms");
      var plan = ShareAssignments.of(terms);
      if (plan == null || "prod".equals(g.env())) return true;
      String owner = terms.has("hostAuthority") ? com.gaterook.teams.protocol.Jws.parse(
          terms.path("hostAuthority").path("anchor").asString(""), Statements.MAX_CHARS).kid() : g.counterpartDevice();
      // The locally sealed high-water record passed signature, root, environment and expiry validation on receipt.
      Proof proof = read(g.orgId() + "/" + plan.root() + "/" + owner);
      if (proof == null) return !terms.has("hostAuthority");
      var manifest = ShareAssignments.payload(proof.statement());
      return version == manifest.path("version").asLong(-1) && g.env().equals(manifest.path("env").asString(""))
          && time.now().getEpochSecond() < manifest.path("expiresAt").asLong(0);
    } catch (RuntimeException invalid) { return false; }
  }

  /** Both fields travel inside the device-to-device encrypted session. */
  public record Proof(String statement, String nonce) {
    ObjectNode json() { return TeamsJson.object().put("statement", statement).put("nonce", nonce); }
    static Proof parse(JsonNode node) {
      if (node == null || !node.isObject()) throw invalid();
      TeamsJson.onlyMembers(node, Set.of("statement", "nonce"), "The host archive");
      String nonce = TeamsJson.text(node, "nonce", 43, "The host archive");
      if (B64.decode(nonce, 32, "The archive nonce").length != 32) throw invalid();
      return new Proof(TeamsJson.text(node, "statement", Statements.MAX_CHARS, "The host archive"), nonce);
    }
  }

  record Issued(Proof proof, long version) {}

  /** A physical copy may start later than its siblings. They all use this root's owner-issued version. */
  synchronized Issued issue(TeamShareEntity s, ObjectNode content, boolean previouslyPublished) {
    var device = accounts.key();
    Context c = new Context(s.orgId(), s.teamId(), s.id(), device.id(), device.publicKey(), s.env(), s.expiresAt());
    return writes.write(() -> {
      Proof previous = read(c);
      // An older core may already have sent different, grant-specific v1 bytes for the current version.
      // Upgrading a persisted source must give its first immutable archive a strictly later revision.
      long v = previous == null && previouslyPublished ? Math.incrementExact(s.shareVersion()) : s.shareVersion();
      if (previous != null) {
        var p = statement(c, previous);
        long known = p.payload().path("version").asLong();
        if (p.payload().path("hash").asString("").equals(digest(previous.nonce(), content))
            && p.payload().path("expiresAt").asLong(0) == s.expiresAt().getEpochSecond()) {
          verify(c, previous, known, content);
          return new Issued(previous, known);
        }
        v = Math.max(v, Math.addExact(known, 1));
      }
      byte[] randomBytes = new byte[32];
      random.nextBytes(randomBytes);
      String nonce = B64.encode(randomBytes);
      var fields = TeamsJson.object().put("share", c.root()).put("env", c.env()).put("version", v)
          .put("expiresAt", s.expiresAt().getEpochSecond()).put("hash", digest(nonce, content));
      Proof proof = new Proof(Statements.sign(device, Statements.Type.HOST_ARCHIVE, c.org(), c.team(), fields,
          time.now(), random).jws(), nonce);
      save(c, proof);
      return new Issued(proof, v);
    });
  }

  synchronized long known(TeamShareEntity root) {
    var key = accounts.key();
    var context = new Context(root.orgId(), root.teamId(), root.id(), key.id(), key.publicKey(), root.env(), root.expiresAt());
    var proof = read(context);
    return proof == null ? 0 : statement(context, proof).payload().path("version").asLong();
  }

  /** Returns the latest proof only if the donor holds the exact bytes originally signed by the owner. */
  synchronized Proof forward(Context c, long version, JsonNode content) {
    Proof proof = read(c);
    if (proof == null) throw invalid();
    verify(c, proof, version, content);
    return proof;
  }

  /** Records the high-water mark and stores the received copy in the same transaction. */
  synchronized void accept(Context c, Proof proof, long version, JsonNode content, Runnable store) {
    writes.run(() -> {
      Proof previous = read(c);
      if (proof == null) {
        if (previous != null) throw invalid();
      } else {
        verify(c, proof, version, content);
        if (previous != null) {
          long known = statement(c, previous).payload().path("version").asLong();
          if (known > version || known == version && !previous.equals(proof)) throw invalid();
        }
        if (!proof.equals(previous)) save(c, proof);
      }
      store.run();
    });
  }

  private void verify(Context c, Proof proof, long version, JsonNode content) {
    var p = statement(c, proof).payload();
    Instant now = time.now();
    if (!now.isBefore(c.until()) || p.path("expiresAt").asLong(0) <= now.getEpochSecond()
        || p.path("version").asLong(-1) != version || !digest(proof.nonce(), content).equals(p.path("hash").asString("")))
      throw invalid();
  }

  private Statements.Statement statement(Context c, Proof proof) {
    var s = Statements.verify(proof.statement(), Statements.Type.HOST_ARCHIVE,
        id -> id.equals(c.owner()) ? c.key() : null, MEMBERS, time.reference());
    if (!c.org().equals(s.org()) || !Objects.equals(c.team(), s.team())
        || !c.root().equals(s.payload().path("share").asString("")) || !c.env().equals(s.payload().path("env").asString(""))
        || TeamsJson.integer(s.payload(), "version", "The host archive") < 1
        || TeamsJson.integer(s.payload(), "expiresAt", "The host archive") <= s.issuedAt().getEpochSecond()) throw invalid();
    return s;
  }

  private static String digest(String nonce, JsonNode content) {
    // Endpoint settings can contain decimal numbers. Commit to the exact UTF-8 spelling used by the copy
    // codec, recursively sorting object keys and preserving array order, number values and tool restrictions.
    ObjectNode body = TeamsJson.object().put("nonce", nonce);
    body.set("content", ReceivedCopies.sorted(content));
    byte[] bytes = TeamsJson.MAPPER.writeValueAsBytes(body);
    try { return B64.encode(Hashes.sha256(bytes)); }
    finally { Arrays.fill(bytes, (byte) 0); }
  }

  private Proof read(Context c) {
    return read(c.scope());
  }

  private Proof read(String scope) {
    var rows = jdbc.query("SELECT manifest FROM team_host_archive WHERE scope = ?", (r, n) -> r.getBytes(1), scope);
    return rows.isEmpty() ? null : Proof.parse(TeamsJson.MAPPER.readTree(seal.open(place(scope), rows.getFirst())));
  }

  private void save(Context c, Proof proof) {
    byte[] value = seal.seal(place(c.scope()), TeamsJson.MAPPER.writeValueAsBytes(proof.json()));
    jdbc.update("INSERT INTO team_host_archive(scope, manifest) VALUES (?, ?) ON CONFLICT(scope) DO UPDATE SET manifest=excluded.manifest",
        c.scope(), value);
  }

  private static String place(String scope) { return "team_host_archive/" + scope + "/manifest"; }
  private static ProtocolException invalid() {
    return new ProtocolException("invalid-host-archive", "The authorized owner's current archive is required");
  }
}
