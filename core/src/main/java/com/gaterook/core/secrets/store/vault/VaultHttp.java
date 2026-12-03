package com.gaterook.core.secrets.store.vault;

import com.gaterook.connectors.support.Pem;
import com.gaterook.connectors.support.TrustStores;
import com.gaterook.connectors.support.egress.HostResolver;
import com.gaterook.core.secrets.store.SecretJson;
import com.gaterook.core.secrets.store.StoreAddress;
import com.gaterook.core.secrets.store.StoreBody;
import com.gaterook.core.secrets.store.StoreCall;
import com.gaterook.core.secrets.store.StoreException;
import java.io.IOException;
import java.net.ConnectException;
import java.net.Proxy;
import java.net.ProxySelector;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpConnectTimeoutException;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.net.http.HttpTimeoutException;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.Set;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import javax.net.ssl.SSLException;
import tools.jackson.databind.JsonNode;

/**
 * The HTTP side of a Vault/OpenBao store (report 12 §6, §7.5): {@code java.net.http}, no redirects (a 307 from a
 * standby would carry the token to another host), no proxy unless the store says so, the store's own CA, the headers
 * {@code X-Vault-Request} and {@code X-Vault-Namespace}. Before each request, what the store's name resolves to is
 * judged ({@link StoreAddress#checkResolved}), and a name without an answer is refused unless the store's proxy
 * carries the request. Bodies are byte arrays the caller zeroes, read up to {@link #MAX_BODY}; error texts come from
 * Vault's {@code errors} list, which names paths, never values.
 */
final class VaultHttp implements AutoCloseable {

  /**
   * The most of an answer read: four times what Vault's integrated storage keeps in one entry by default (1 MiB;
   * Consul keeps 512 KiB), and far more than the lists, logins and certificates GateRook asks for.
   */
  static final int MAX_BODY = 4 << 20;

  /** One answer; {@link #close()} zeroes the body. */
  record Response(int status, byte[] body) implements AutoCloseable {
    JsonNode tree(String... path) {
      return SecretJson.tree(body, List.of(path));
    }

    /** Vault's {@code errors}, joined: "permission denied", "no handler for route …". */
    String errors() {
      JsonNode errors = tree("errors");
      List<String> out = new ArrayList<>();
      errors.forEach(e -> out.add(e.asString()));
      return String.join("; ", out);
    }

    boolean ok() {
      return status >= 200 && status < 300;
    }

    @Override
    public void close() {
      Arrays.fill(body, (byte) 0);
    }
  }

  private final VaultSettings settings;
  private final Set<Integer> corePorts;
  private final HostResolver resolver;
  /** The system's proxies when the store uses them; {@code null} when the client always connects by itself. */
  private final ProxySelector proxies;
  private final HttpClient client;

  /**
   * @param corePorts the core's listeners: never reached, also when the store's name resolves to this computer
   * @param resolver  resolves the store's name for that check; tests substitute it
   */
  VaultHttp(VaultSettings settings, Set<Integer> corePorts, HostResolver resolver) {
    this(settings, corePorts, resolver, ProxySelector.getDefault());
  }

  /** @param systemProxies the system's proxies, asked only when the store's settings say so; tests substitute them */
  VaultHttp(VaultSettings settings, Set<Integer> corePorts, HostResolver resolver, ProxySelector systemProxies) {
    this.settings = settings;
    this.corePorts = Set.copyOf(corePorts);
    this.resolver = resolver;
    this.proxies = settings.useSystemProxy() ? systemProxies : null;
    HttpClient.Builder b = HttpClient.newBuilder()
        .followRedirects(HttpClient.Redirect.NEVER)
        .version(HttpClient.Version.HTTP_1_1)
        .connectTimeout(Duration.ofSeconds(5))
        .proxy(proxies != null ? proxies : HttpClient.Builder.NO_PROXY);
    if (settings.caCert() != null) {
      try {
        b.sslContext(TrustStores.sslContext(TrustStores.of(Pem.certificates(settings.caCert()), false)));
      } catch (RuntimeException e) {
        throw StoreException.invalid("The CA certificate of the store can't be read: paste it as PEM.");
      }
    }
    this.client = b.build();
  }

  /**
   * One request; {@code token} goes into {@code X-Vault-Token} (the header API wants a {@code String}, which lives as
   * long as the request).
   *
   * @param body JSON or {@code null}; the caller zeroes it
   * @throws StoreException {@code UNAVAILABLE} when Vault can't be reached, its name doesn't resolve, it answers from
   *                        a standby node or with more than {@link #MAX_BODY}, {@code INVALID} when the store's name
   *                        resolves to an address the core never reaches
   */
  Response send(String method, String path, byte[] body, char[] token, StoreCall call) {
    URI uri = URI.create(settings.address() + "/v1/" + path);
    StoreAddress.checkResolved(settings.address(), corePorts, resolver, viaProxy(uri));
    HttpRequest.Builder r = HttpRequest.newBuilder(uri).timeout(call.requestTimeout())
        .header("X-Vault-Request", "true")
        .header("Accept", "application/json");
    if (settings.namespace() != null) {
      r.header("X-Vault-Namespace", settings.namespace());
    }
    if (token != null) {
      r.header("X-Vault-Token", new String(token));
    }
    if (body != null) {
      r.header("Content-Type", "application/json");
      r.method(method, HttpRequest.BodyPublishers.ofByteArray(body));
    } else {
      r.method(method, HttpRequest.BodyPublishers.noBody());
    }
    HttpResponse<byte[]> response;
    try {
      var pending = client.sendAsync(r.build(), StoreBody.upTo(MAX_BODY));
      try {
        // HttpRequest's timer ends when headers arrive; bound receipt of the complete body as well.
        response = pending.get(call.requestTimeout().toNanos(), TimeUnit.NANOSECONDS);
      } catch (TimeoutException e) {
        pending.cancel(true);
        throw new HttpTimeoutException("The complete Vault response did not arrive in time.");
      } catch (InterruptedException | RuntimeException e) {
        pending.cancel(true);
        throw e;
      } catch (ExecutionException e) {
        Throwable cause = e.getCause();
        if (cause instanceof IOException io) throw io;
        if (cause instanceof RuntimeException runtime) throw runtime;
        if (cause instanceof Error error) throw error;
        throw new IOException("The Vault request failed.", cause);
      }
    } catch (HttpConnectTimeoutException | ConnectException e) {
      throw StoreException.unavailable("Can't reach Vault at " + settings.address() + ". Check the address and the "
          + "VPN, then test again.", e);
    } catch (HttpTimeoutException e) {
      throw StoreException.unavailable("Vault at " + settings.address() + " didn't answer in time.", e);
    } catch (SSLException e) {
      throw StoreException.unavailable("The TLS handshake with Vault at " + settings.address() + " failed: "
          + e.getMessage() + ". Add the CA certificate of Vault to the store.", e);
    } catch (IOException e) {
      if (StoreBody.tooLarge(e)) {
        throw StoreException.unavailable("Vault at " + settings.address() + " answered with more than "
            + MAX_BODY / (1 << 20) + " MB.", e);
      }
      throw StoreException.unavailable("Vault at " + settings.address() + " can't be reached: " + e.getMessage(), e);
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
      throw StoreException.unavailable("The call was cancelled while Vault answered.", e);
    }
    int status = response.statusCode();
    if (status >= 300 && status < 400) {
      // Following it would hand the token to the host the redirect names (report 12 §6).
      throw StoreException.unavailable("Vault answered from a standby node. Use the active address or the load "
          + "balancer.", null);
    }
    return new Response(status, response.body() == null ? new byte[0] : response.body());
  }

  /**
   * Whether the client hands {@code uri} to a proxy, by the client's own rule: the first proxy the system names, when
   * it is an HTTP proxy. The proxy then resolves the store's name; otherwise the client asks this computer's resolver.
   */
  private boolean viaProxy(URI uri) {
    if (proxies == null) {
      return false;
    }
    List<Proxy> chosen = proxies.select(uri);
    return chosen != null && !chosen.isEmpty() && chosen.getFirst().type() == Proxy.Type.HTTP;
  }

  @Override
  public void close() {
    client.close();
  }
}
