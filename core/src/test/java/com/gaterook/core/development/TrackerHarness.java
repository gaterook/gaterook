package com.gaterook.core.development;

import com.gaterook.connectors.support.egress.EgressClients;
import com.gaterook.connectors.support.egress.HostResolver;
import com.gaterook.core.development.internal.tracker.Credential;
import com.gaterook.core.development.internal.tracker.Link;
import com.gaterook.core.development.internal.tracker.TrackerCursors;
import com.gaterook.core.development.internal.tracker.TrackerHttp;
import com.gaterook.core.platform.Bootstrap;
import com.gaterook.core.platform.SealedHandles;
import com.gaterook.core.platform.TestGateway;
import java.time.Clock;
import java.util.Map;
import java.util.Set;
import tools.jackson.databind.json.JsonMapper;

/** The pieces a provider is built from, over a real guarded client that may reach loopback (a development core's setting). */
public final class TrackerHarness implements AutoCloseable {

  public static final JsonMapper JSON = JsonMapper.builder().build();

  public final EgressClients egress;
  public final TrackerHttp http;
  public final TrackerCursors cursors;

  public TrackerHarness() {
    this(Set.of());
  }

  /** @param corePorts the ports the guard treats as GateRook's own */
  public TrackerHarness(Set<Integer> corePorts) {
    this.egress = new EgressClients(new EgressClients.Settings("GateRook/test", corePorts, HostResolver.SYSTEM));
    Bootstrap dev = new Bootstrap(TestGateway.launchSecret(), "instance-nonce-0001", null, "off", 7465, 7466, true);
    this.http = new TrackerHttp(egress, JSON, dev, true);
    this.cursors = new TrackerCursors(new SealedHandles((purpose, data) -> new byte[32], JSON, Clock.systemUTC()));
  }

  public static Link link(String connectionId, String baseUrl, String deployment, String login, char[] token) {
    return new Link(connectionId, "test", baseUrl, deployment, login, Map.of(), false, Credential.of(token));
  }

  @Override
  public void close() {
    egress.close();
  }
}
