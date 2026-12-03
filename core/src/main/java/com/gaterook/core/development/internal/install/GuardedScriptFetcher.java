package com.gaterook.core.development.internal.install;

import com.gaterook.connector.api.ConnectorException;
import com.gaterook.connector.api.ExecContext;
import com.gaterook.connectors.support.egress.AddressPolicy;
import com.gaterook.connectors.support.egress.EgressClients;
import com.gaterook.connectors.support.egress.EgressSpec;
import java.io.IOException;
import java.net.URI;
import java.net.URISyntaxException;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.Map;

/**
 * Fetches an installer script: {@code https://} only, every redirect followed by hand (at most {@value #MAX_REDIRECTS})
 * and each address checked against the method's host allowlist before it is requested, a size cap, and a transport that
 * reaches public addresses only. The default transport is the egress guard: no loopback, no private ranges, none of the
 * core's own ports, the platform's CAs.
 */
public final class GuardedScriptFetcher implements ScriptFetcher {

  static final int MAX_REDIRECTS = 3;
  /** The largest script accepted: the installers are a few tens of KiB. */
  static final int MAX_BYTES = 1024 * 1024;

  /** One answer of a transport: the status, the {@code Location} of a redirect, the body (cut at the cap). */
  public record Response(int status, String location, byte[] body, boolean truncated) {}

  /** One GET; nothing is followed. */
  @FunctionalInterface
  public interface Transport {
    Response get(URI uri, int maxBytes) throws IOException;
  }

  private final Transport transport;

  public GuardedScriptFetcher(Transport transport) {
    this.transport = transport;
  }

  /** The transport of the core: the egress guard, public addresses only, never this computer. */
  public static Transport egress(EgressClients egress) {
    return (uri, maxBytes) -> {
      EgressSpec spec = new EgressSpec("development-install", AddressPolicy.builder()
          .corePorts(egress.settings().corePorts().get()).neverLoopback().build(), Duration.ofSeconds(5),
          Duration.ofSeconds(30), EgressSpec.Tls.PLATFORM);
      try {
        ExecContext.EgressResponse r = egress.send(spec, new ExecContext.EgressRequest("GET", uri,
            Map.of("Accept", List.of("text/plain, */*")), null, Duration.ofSeconds(30)), maxBytes);
        List<String> location = r.headers() == null ? null : r.headers().get("location");
        return new Response(r.status(), location == null || location.isEmpty() ? null : location.getFirst(), r.body(),
            r.truncated());
      } catch (ConnectorException e) {
        throw new IOException(e.getMessage(), e);
      }
    };
  }

  @Override
  public Fetched fetch(InstallCatalog.Method method) throws FetchException {
    if (!method.script()) {
      throw new FetchException("This method has no script to download.");
    }
    List<String> urls = new ArrayList<>();
    URI current = checked(method.url(), method);
    for (int redirects = 0;; redirects++) {
      urls.add(current.toString());
      Response r;
      try {
        r = transport.get(current, MAX_BYTES);
      } catch (IOException e) {
        throw new FetchException("The installer can't be downloaded from " + current.getHost() + ": "
            + e.getMessage(), e);
      }
      if (r.status() >= 300 && r.status() < 400) {
        if (redirects == MAX_REDIRECTS) {
          throw new FetchException("The installer address redirects more than " + MAX_REDIRECTS + " times.");
        }
        if (r.location() == null || r.location().isBlank()) {
          throw new FetchException(current.getHost() + " redirected without saying where.");
        }
        current = checked(resolve(current, r.location()), method);
        continue;
      }
      if (r.status() != 200) {
        throw new FetchException(current.getHost() + " answered HTTP " + r.status() + " for the installer.");
      }
      if (r.truncated() || r.body().length > MAX_BYTES) {
        throw new FetchException("The installer is larger than " + MAX_BYTES / 1024 + " KiB: refused.");
      }
      if (r.body().length == 0) {
        throw new FetchException("The installer is empty.");
      }
      return new Fetched(r.body(), List.copyOf(urls));
    }
  }

  private static String resolve(URI base, String location) throws FetchException {
    try {
      return base.resolve(new URI(location.strip())).toString();
    } catch (URISyntaxException | IllegalArgumentException e) {
      throw new FetchException(base.getHost() + " redirected to an invalid address.");
    }
  }

  /** The address if it is https, has no user info and a host of the allowlist; otherwise the download stops here. */
  static URI checked(String url, InstallCatalog.Method method) throws FetchException {
    URI uri;
    try {
      uri = new URI(url);
    } catch (URISyntaxException e) {
      throw new FetchException("The installer address is invalid.");
    }
    String host = uri.getHost() == null ? "" : uri.getHost().toLowerCase(Locale.ROOT);
    if (!"https".equalsIgnoreCase(uri.getScheme())) {
      throw new FetchException("Installers are downloaded over https only: refused " + describe(uri) + ".");
    }
    if (uri.getUserInfo() != null || (uri.getPort() != -1 && uri.getPort() != 443)) {
      throw new FetchException("The installer address has a user name or an unusual port: refused.");
    }
    if (!method.hosts().contains(host)) {
      throw new FetchException("The installer redirects to " + (host.isEmpty() ? "an address without a host" : host)
          + ", which isn't one of the vendor's hosts: refused.");
    }
    return uri;
  }

  private static String describe(URI uri) {
    return (uri.getScheme() == null ? "an address without a scheme" : uri.getScheme() + "://" + uri.getHost());
  }
}
