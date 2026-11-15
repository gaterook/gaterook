package com.gaterook.connectors.kubernetes;

import com.gaterook.connector.api.ConnectorException;
import com.gaterook.connector.api.ExecContext;
import com.gaterook.connectors.support.egress.AddressPolicy;
import com.gaterook.connectors.support.egress.Cidr;
import com.gaterook.connectors.support.egress.GuardedEgress;
import com.gaterook.connectors.support.egress.HostDeniedException;
import com.gaterook.connectors.support.egress.HostResolver;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.URI;
import java.net.UnknownHostException;
import java.util.List;
import java.util.Optional;
import java.util.Set;
import java.util.stream.Stream;

/**
 * Where the API server a person configured, and the HTTPS proxy in front of it, may be reached: a fixed
 * human-configured service client with its own allowlist (ARCHITECTURE.md §9), like the log backends. Clusters live
 * on private networks and on this computer (kind, minikube), so every private range stays allowed whatever the
 * environment's HTTP policy says; link-local, cloud metadata and reserved addresses and the core's own listeners on
 * loopback never are, also when a name resolves there. The core's ports and its resolver are those of the call's
 * egress guard.
 */
final class K8sAddresses {

  /** Every private range of {@link AddressPolicy}. */
  private static final List<Cidr> PRIVATE = Stream.of("127.0.0.0/8", "::1/128", "10.0.0.0/8", "172.16.0.0/12",
      "192.168.0.0/16", "100.64.0.0/10", "198.18.0.0/15", "fc00::/7", "fec0::/10", "64:ff9b:1::/48")
      .map(Cidr::parse).toList();

  private final AddressPolicy policy;
  private final HostResolver resolver;

  private K8sAddresses(AddressPolicy policy, HostResolver resolver) {
    this.policy = policy;
    this.resolver = resolver;
  }

  /** The rules of a call; without the core's egress guard (a test), no port of the core is known. */
  static K8sAddresses of(ExecContext ctx) {
    Optional<GuardedEgress> guard = GuardedEgress.of(ctx);
    Set<Integer> corePorts = guard.map(g -> g.policy().corePorts()).orElse(Set.of());
    return new K8sAddresses(AddressPolicy.builder().allowPrivate(PRIVATE).corePorts(corePorts).build(),
        guard.map(GuardedEgress::resolver).orElse(HostResolver.SYSTEM));
  }

  /**
   * Judges every address of the API server's host at its port, right before a request is sent there. The JDK's HTTP
   * client resolves the name again and offers no hook for the egress guard, so this judges the name's answer rather
   * than each connection; the JVM's address cache normally gives both the same answer.
   *
   * <p>A name without an answer is refused when the client connects by itself: it would ask again, and nobody would
   * judge what it was told then. Behind a proxy the name is the proxy's to resolve: what it resolves to here is judged
   * all the same, and a name this computer can't resolve goes to the proxy as it is.
   *
   * @param viaProxy whether the connection's HTTPS proxy carries the request
   * @throws ConnectorException {@code DENIED} with the reason; {@code RESOURCE_UNAVAILABLE} when the name doesn't
   *     resolve and no proxy resolves it instead
   */
  void check(URI server, boolean viaProxy) throws ConnectorException {
    try {
      judged(server.getHost(), server.getPort() >= 0 ? server.getPort() : 443);
    } catch (HostDeniedException e) {
      throw ConnectorException.denied(e.getMessage());
    } catch (UnknownHostException e) {
      if (!viaProxy) {
        throw ConnectorException.unavailable("The API server " + server.getHost() + " can't be resolved. Check the "
            + "server address of the connection and the VPN.", e);
      }
    }
  }

  /**
   * The address of the HTTPS proxy for the client to connect to: the first one its name resolves to, once every one of
   * them was judged at the proxy's port. The client gets this address instead of the name, so the address that was
   * judged is the one it uses for as long as it lives.
   *
   * @throws ConnectorException {@code DENIED} with the reason; {@code RESOURCE_UNAVAILABLE} when the name doesn't
   *     resolve
   */
  InetSocketAddress proxy(URI proxy) throws ConnectorException {
    int port = proxy.getPort() >= 0 ? proxy.getPort() : 80;
    try {
      return new InetSocketAddress(judged(proxy.getHost(), port).getFirst(), port);
    } catch (HostDeniedException e) {
      throw ConnectorException.denied("The HTTPS proxy can't be used: " + e.getMessage());
    } catch (UnknownHostException e) {
      throw ConnectorException.unavailable("The HTTPS proxy " + proxy.getHost() + " can't be resolved. Check the "
          + "proxy of the connection and the VPN.", null);
    }
  }

  /** Every address of {@code host}, each allowed at {@code port}; one refused refuses all. */
  private List<InetAddress> judged(String host, int port) throws UnknownHostException {
    Optional<AddressPolicy.Verdict> syntax = AddressPolicy.checkHostSyntax(host);
    if (syntax.isPresent()) {
      throw new HostDeniedException(host, syntax.get());
    }
    Optional<InetAddress> literal = AddressPolicy.canonicalIp(host);
    List<InetAddress> all = literal.isPresent() ? List.of(literal.get()) : resolver.resolve(host);
    if (all == null || all.isEmpty()) {
      throw new UnknownHostException(host + " doesn't resolve");
    }
    for (InetAddress address : all) {
      AddressPolicy.Verdict verdict = policy.check(host, address, port);
      if (!verdict.allowed()) {
        throw new HostDeniedException(host, verdict);
      }
    }
    return List.copyOf(all);
  }
}
