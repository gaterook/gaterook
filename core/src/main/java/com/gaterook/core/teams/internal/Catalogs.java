package com.gaterook.core.teams.internal;

import com.gaterook.core.platform.CanonicalJson;
import com.gaterook.core.endpoints.EndpointSnapshot;
import com.gaterook.core.endpoints.ToolCatalog;
import com.gaterook.core.mcp.McpGateway;
import com.gaterook.core.platform.Caller;
import com.gaterook.core.platform.CoreBuild;
import com.gaterook.core.platform.Ingress;
import com.gaterook.core.teams.internal.persistence.TeamShareEntity;
import com.gaterook.teams.protocol.B64;
import com.gaterook.teams.protocol.Hashes;
import com.gaterook.teams.protocol.TeamsJson;
import java.util.Optional;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Component;
import tools.jackson.databind.node.ObjectNode;

/**
 * The remote catalog of a remote-access share (docs/teams.md §7): what a teammate's GateRook lists, exactly as the
 * shared endpoint's restricted {@code tools/list} answers a teammate, with the share's title, environment and version,
 * and who approves a call that needs approval.
 * Its hash is the SHA-256 of the bytes the host sends, so no canonical form of arbitrary JSON schemas is needed; an
 * approval names the hash, and every later version comes in a catalog statement signed by the host's device.
 */
@Component
public class Catalogs {

  /** A catalog: its bytes and their hash. */
  public record Catalog(byte[] body, String hash, long version) {}

  private static final Logger log = LoggerFactory.getLogger(Catalogs.class);
  /** Pages of {@code tools/list} a catalog takes: far more tools than an endpoint publishes. */
  private static final int MAX_PAGES = 100;

  private final RestrictedEndpoints endpoints;
  private final McpGateway gateway;
  private final ToolCatalog toolCatalog;

  public Catalogs(RestrictedEndpoints endpoints, McpGateway gateway, ToolCatalog toolCatalog) {
    this.endpoints = endpoints;
    this.gateway = gateway;
    this.toolCatalog = toolCatalog;
  }

  /** The catalog of {@code share} as its endpoint is now, or empty when the endpoint is unavailable. */
  public Optional<Catalog> current(TeamShareEntity share, long version) {
    return endpoints.forCatalog(share).flatMap(endpoint -> current(share, version, endpoint));
  }

  Optional<Catalog> current(TeamShareEntity share, long version, EndpointSnapshot restricted) {
    Caller caller = new Caller(Caller.Kind.TEAM_PEER, share.id(), "catalog", "teammate", Ingress.TEAM_PEER, "peer");
    tools.jackson.databind.node.ArrayNode tools = TeamsJson.MAPPER.createArrayNode();
    String cursor = null;
    for (int page = 0; ; page++) {
      if (page == MAX_PAGES) {
        // A catalog is whole or absent: a list cut short would be signed as if it were everything.
        log.warn("Share {} lists more tools than a catalog holds; it isn't served", share.id());
        return Optional.empty();
      }
      ObjectNode list = TeamsJson.object().put("jsonrpc", "2.0").put("id", page + 1).put("method", "tools/list");
      ObjectNode params = list.putObject("params");
      if (cursor != null) {
        params.put("cursor", cursor);
      }
      ObjectNode meta = params.putObject("_meta");
      meta.put("io.modelcontextprotocol/protocolVersion", "2026-07-28");
      meta.putObject("io.modelcontextprotocol/clientCapabilities");
      meta.putObject("io.modelcontextprotocol/clientInfo").put("name", "gaterook-peer")
          .put("version", CoreBuild.VERSION);
      McpGateway.Response r = gateway.handlePeer(restricted, caller, list, PeerIngress.headers(list),
          McpGateway.Stream.NONE);
      if (r.status() != 200 || r.body() == null || !r.body().path("result").path("tools").isArray()) {
        return Optional.empty();
      }
      for (var tool : r.body().get("result").get("tools")) {
        if (tools.size() >= PeerCatalogs.MAX_TOOLS || CanonicalJson.bytes(tool).length > PeerCatalogs.MAX_TOOL_BYTES) {
          return Optional.empty();
        }
        tools.add(tool);
      }
      cursor = r.body().get("result").path("nextCursor").asString(null);
      if (cursor == null) {
        break;
      }
    }
    ObjectNode body = TeamsJson.object().put("v", 1).put("share", share.id()).put("version", version)
        .put("title", share.title()).put("env", share.env());
    // Who approves a call that needs approval, and, when that is the recipient, the tools whose calls run here as
    // they arrive: the recipient's GateRook asks its own person before it sends one.
    boolean recipient = RestrictedEndpoints.recipientApproves(share, restricted);
    body.put("approvals", recipient ? "recipient" : "host");
    if (recipient) {
      tools.jackson.databind.node.ArrayNode held = body.putArray("recipientApproves");
      RestrictedEndpoints.recipientApproved(share, restricted).forEach(held::add);
    }
    // Only names, connector types and counts from the restricted snapshot cross the peer channel.
    var services = body.putArray("services");
    var counts = restricted.pairs().stream().collect(java.util.stream.Collectors.groupingBy(
        EndpointSnapshot.Pair::connectionName, java.util.stream.Collectors.counting()));
    restricted.connections().stream().sorted(java.util.Comparator.comparing(w -> w.config().name()))
        .forEach(w -> services.addObject().put("name", w.config().name()).put("type", w.config().type())
            .put("tools", counts.getOrDefault(w.config().name(), 0L)));
    body.set("tools", tools);
    ObjectNode review = body.putObject("toolReview");
    var published = toolCatalog.forEndpoint(restricted);
    for (var tool : tools) {
      String name = tool.path("name").asString();
      var hints = PeerToolReview.hints(published.tool(name).orElseThrow());
      if (!hints.isEmpty()) review.set(name, hints);
    }
    byte[] bytes = TeamsJson.MAPPER.writeValueAsBytes(body);
    if (bytes.length > PeerCatalogs.MAX_BODY) {
      // A catalog that fit before review hints were added can still use full-listing review.
      body.remove("toolReview");
      bytes = TeamsJson.MAPPER.writeValueAsBytes(body);
      if (bytes.length > PeerCatalogs.MAX_BODY) return Optional.empty();
    }
    return Optional.of(new Catalog(bytes, B64.encode(Hashes.sha256(bytes)), version));
  }
}
