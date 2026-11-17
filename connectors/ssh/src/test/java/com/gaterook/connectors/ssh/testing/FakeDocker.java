package com.gaterook.connectors.ssh.testing;

import com.sun.net.httpserver.HttpServer;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CopyOnWriteArrayList;
import org.apache.sshd.server.Environment;
import org.apache.sshd.server.ExitCallback;
import org.apache.sshd.server.channel.ChannelSession;
import org.apache.sshd.server.command.Command;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;
import tools.jackson.databind.node.ArrayNode;
import tools.jackson.databind.node.JsonNodeFactory;
import tools.jackson.databind.node.ObjectNode;

/**
 * A Docker Engine API for the tests of Docker mode (docs/ssh-tunnels.md, "A server in Docker on the SSH server"): what
 * {@code docker system dial-stdio} answers on {@link TunnelSshd}'s exec channels, and what a Docker API address on the
 * SSH server's loopback answers ({@link #apiPort}). It knows networks and running containers the test adds, answers the
 * few requests GateRook sends and records every request and command, so a test can show nothing else was asked.
 *
 * <p>Its containers carry a command line with a secret ({@link #SECRET}) and other labels, as real ones do: a test can
 * show that none of it leaves GateRook's parse.
 */
public final class FakeDocker implements AutoCloseable {

  /** In every container's command line, as {@code redis-server --requirepass …} would be. */
  public static final String SECRET = "fake-docker-secret-0001";
  public static final String CLI = "docker system dial-stdio";
  public static final String SUDO = "sudo -n docker system dial-stdio";

  private static final JsonMapper JSON = JsonMapper.builder().build();
  private static final JsonNodeFactory F = JsonNodeFactory.instance;

  private final Map<String, ObjectNode> networks = new LinkedHashMap<>();
  private final Map<String, ObjectNode> containers = new LinkedHashMap<>();
  private final List<String> requests = new CopyOnWriteArrayList<>();
  private final List<String> commands = new CopyOnWriteArrayList<>();
  private volatile String deny;
  private volatile int denyExit = 1;
  private volatile boolean chunked;
  private volatile String version = "29.5.2";
  private HttpServer api;

  /** A local bridge network, unless {@link #network(String, String, String, String)} says otherwise. */
  public synchronized FakeDocker network(String name, String subnet) {
    return network(name, "bridge", "local", subnet);
  }

  public synchronized FakeDocker network(String name, String driver, String scope, String subnet) {
    ObjectNode n = F.objectNode();
    n.put("Name", name).put("Id", id(name)).put("Driver", driver).put("Scope", scope).put("Internal", false);
    n.putObject("IPAM").put("Driver", "default").putArray("Config").addObject().put("Subnet", subnet);
    n.putObject("Labels").put("com.docker.compose.network", name);
    networks.put(name, n);
    return this;
  }

  /**
   * A running container of a Compose project in {@code network} at {@code ip}, exposing {@code ports}; its name is
   * {@code <project>-<service>-1}.
   */
  public FakeDocker compose(String project, String service, String image, String network, String ip, int... ports) {
    return container(project + "-" + service + "-1", project, service, image, network, ip, ports);
  }

  public synchronized FakeDocker container(String name, String project, String service, String image, String network,
      String ip, int... ports) {
    ObjectNode c = F.objectNode();
    c.put("Id", id(name)).putArray("Names").add("/" + name);
    c.put("Image", image + "@sha256:" + "0".repeat(64)).put("ImageID", "sha256:" + "1".repeat(64));
    c.put("Command", "docker-entrypoint.sh --requirepass " + SECRET);
    c.put("State", "running").put("Status", "Up 3 days (healthy)");
    ObjectNode labels = c.putObject("Labels");
    if (project != null) {
      labels.put("com.docker.compose.project", project).put("com.docker.compose.service", service)
          .put("com.docker.compose.oneoff", "False");
    }
    labels.put("traefik.http.middlewares.auth.basicauth.users", "admin:" + SECRET);
    ArrayNode p = c.putArray("Ports");
    for (int port : ports) {
      p.addObject().put("PrivatePort", port).put("Type", "tcp");
    }
    c.putObject("HostConfig").put("NetworkMode", network);
    ObjectNode endpoint = c.putObject("NetworkSettings").putObject("Networks").putObject(network);
    endpoint.putNull("Aliases").putNull("DNSNames").put("IPAddress", ip).put("IPPrefixLen", 16)
        .put("GlobalIPv6Address", "").put("NetworkID", id(network));
    c.putArray("Mounts").addObject().put("Source", "/srv/" + SECRET);
    containers.put(name, c);
    return this;
  }

  /** The container moves to {@code ip}, as a recreated one does. */
  public synchronized FakeDocker move(String name, String ip) {
    ObjectNode c = containers.get(name);
    for (JsonNode endpoint : c.path("NetworkSettings").path("Networks")) {
      ((ObjectNode) endpoint).put("IPAddress", ip);
    }
    return this;
  }

  /** Docker's status text of the container, such as {@code Up 2 minutes (unhealthy)}. */
  public synchronized FakeDocker status(String name, String status) {
    containers.get(name).put("Status", status);
    return this;
  }

  /** The container becomes a one-off ({@code docker compose run}). */
  public synchronized FakeDocker oneOff(String name) {
    ((ObjectNode) containers.get(name).path("Labels")).put("com.docker.compose.oneoff", "True");
    return this;
  }

  public synchronized FakeDocker remove(String name) {
    containers.remove(name);
    return this;
  }

  /** Every exec ends at once with {@code stderr} and exit status {@code exit}, as a refusal of the CLI does. */
  public FakeDocker deny(String stderr, int exit) {
    this.deny = stderr;
    this.denyExit = exit;
    return this;
  }

  /** Answers with chunked bodies, as Docker does for some of them. */
  public FakeDocker chunked(boolean on) {
    this.chunked = on;
    return this;
  }

  /** {@code GET /networks/shop_db}, {@code GET /containers/json?filters=…}: every request, decoded. */
  public List<String> requests() {
    return List.copyOf(requests);
  }

  /** Every command an exec channel asked to run. */
  public List<String> commands() {
    return List.copyOf(commands);
  }

  public void clear() {
    requests.clear();
    commands.clear();
  }

  /** A Docker API on loopback that answers as the exec does: what a read-only proxy would serve. */
  public synchronized int apiPort() throws IOException {
    if (api == null) {
      api = HttpServer.create(new InetSocketAddress(InetAddress.getLoopbackAddress(), 0), 0);
      api.createContext("/", exchange -> {
        String path = exchange.getRequestURI().getRawPath()
            + (exchange.getRequestURI().getRawQuery() == null ? "" : "?" + exchange.getRequestURI().getRawQuery());
        Answer a = answer(exchange.getRequestMethod(), path);
        exchange.getResponseHeaders().add("Content-Type", "application/json");
        exchange.sendResponseHeaders(a.status, a.body.length == 0 ? -1 : a.body.length);
        try (OutputStream out = exchange.getResponseBody()) {
          out.write(a.body);
        }
      });
      api.start();
    }
    return api.getAddress().getPort();
  }

  @Override
  public synchronized void close() {
    if (api != null) {
      api.stop(0);
    }
  }

  // ── Answers ───────────────────────────────────────────────────────────────────────────────────────────────────

  private record Answer(int status, byte[] body) {}

  private synchronized Answer answer(String method, String rawPath) {
    String path = URLDecoder.decode(rawPath, StandardCharsets.UTF_8);
    requests.add(method + " " + path);
    if (!"GET".equals(method)) {
      return error(405, "method not allowed");
    }
    if (path.equals("/version")) {
      return ok(F.objectNode().put("Version", version).put("ApiVersion", "1.52").put("Os", "linux"));
    }
    if (path.startsWith("/networks/")) {
      String name = path.substring("/networks/".length());
      ObjectNode n = network(name);
      return n == null ? error(404, "network " + name + " not found") : ok(n);
    }
    if (path.startsWith("/networks?")) {
      ArrayNode list = F.arrayNode();
      networks.values().stream().filter(n -> "bridge".equals(n.path("Driver").asString())).forEach(list::add);
      return ok(list);
    }
    if (path.startsWith("/containers/json")) {
      String network = null;
      int at = path.indexOf("filters=");
      if (at >= 0) {
        JsonNode filters = JSON.readTree(path.substring(at + "filters=".length()));
        if (filters.path("network").isArray() && !filters.path("network").isEmpty()) {
          network = filters.path("network").get(0).asString();
        }
      }
      ObjectNode n = network == null ? null : network(network);
      ArrayNode list = F.arrayNode();
      for (ObjectNode c : containers.values()) {
        if (network == null || (n != null && c.path("NetworkSettings").path("Networks").has(n.path("Name")
            .asString()))) {
          list.add(c);
        }
      }
      return ok(list);
    }
    return error(404, "page not found");
  }

  private ObjectNode network(String nameOrId) {
    for (ObjectNode n : networks.values()) {
      if (n.path("Name").asString().equals(nameOrId) || n.path("Id").asString().startsWith(nameOrId)) {
        return n;
      }
    }
    return null;
  }

  private static Answer ok(JsonNode body) {
    return new Answer(200, JSON.writeValueAsBytes(body));
  }

  private static Answer error(int status, String message) {
    return new Answer(status, JSON.writeValueAsBytes(F.objectNode().put("message", message)));
  }

  /** A 64-digit hexadecimal ID made from the name (its SHA-256), so its short form is stable. */
  public static String id(String name) {
    try {
      return java.util.HexFormat.of().formatHex(java.security.MessageDigest.getInstance("SHA-256")
          .digest(name.getBytes(StandardCharsets.UTF_8)));
    } catch (java.security.NoSuchAlgorithmException e) {
      throw new IllegalStateException(e);
    }
  }

  // ── The exec channel ──────────────────────────────────────────────────────────────────────────────────────────

  /** What {@link TunnelSshd} runs for an exec channel: the two commands of Docker mode, nothing else. */
  Command command(String line) {
    commands.add(line);
    return new DialStdio(line);
  }

  private final class DialStdio implements Command {
    private final String line;
    private InputStream in;
    private OutputStream out;
    private OutputStream err;
    private ExitCallback exit;

    DialStdio(String line) {
      this.line = line;
    }

    @Override
    public void setInputStream(InputStream in) {
      this.in = in;
    }

    @Override
    public void setOutputStream(OutputStream out) {
      this.out = out;
    }

    @Override
    public void setErrorStream(OutputStream err) {
      this.err = err;
    }

    @Override
    public void setExitCallback(ExitCallback callback) {
      this.exit = callback;
    }

    @Override
    public void start(ChannelSession channel, Environment env) {
      Thread.ofVirtual().name("fake-docker").start(this::run);
    }

    private void run() {
      try {
        if (!line.equals(CLI) && !line.equals(SUDO)) {
          err.write(("sh: 1: " + line.split(" ")[0] + ": not found\n").getBytes(StandardCharsets.UTF_8));
          err.flush();
          exit.onExit(127);
          return;
        }
        String refusal = deny;
        if (refusal != null) {
          err.write((refusal + "\n").getBytes(StandardCharsets.UTF_8));
          err.flush();
          exit.onExit(denyExit);
          return;
        }
        String head = head(in);
        String[] first = head.split("\r\n", 2)[0].split(" ");
        Answer a = first.length >= 2 ? answer(first[0], first[1]) : error(400, "bad request");
        ByteArrayOutputStream response = new ByteArrayOutputStream();
        response.write(("HTTP/1.1 " + a.status + " " + (a.status == 200 ? "OK" : "Error") + "\r\n"
            + "Content-Type: application/json\r\nApi-Version: 1.52\r\nServer: Docker/" + version + " (linux)\r\n")
            .getBytes(StandardCharsets.US_ASCII));
        if (chunked) {
          response.write("Transfer-Encoding: chunked\r\n\r\n".getBytes(StandardCharsets.US_ASCII));
          int half = a.body.length / 2;
          for (int[] part : new int[][] {{0, half}, {half, a.body.length}}) {
            int n = part[1] - part[0];
            if (n > 0) {
              response.write((Integer.toHexString(n) + "\r\n").getBytes(StandardCharsets.US_ASCII));
              response.write(a.body, part[0], n);
              response.write("\r\n".getBytes(StandardCharsets.US_ASCII));
            }
          }
          response.write("0\r\n\r\n".getBytes(StandardCharsets.US_ASCII));
        } else {
          response.write(("Content-Length: " + a.body.length + "\r\n\r\n").getBytes(StandardCharsets.US_ASCII));
          response.write(a.body);
        }
        out.write(response.toByteArray());
        out.flush();
        out.close();
        exit.onExit(0);
      } catch (IOException e) {
        exit.onExit(1, e.getMessage());
      }
    }

    @Override
    public void destroy(ChannelSession channel) {
      // The virtual thread ends with its streams.
    }
  }

  /** A request's head, up to the empty line. */
  private static String head(InputStream in) throws IOException {
    ByteArrayOutputStream b = new ByteArrayOutputStream();
    int last = 0;
    while (true) {
      int c = in.read();
      if (c < 0) {
        break;
      }
      b.write(c);
      last = (last << 8 | c) & 0xffffffff;
      if (last == 0x0d0a0d0a) {
        break;
      }
    }
    return b.toString(StandardCharsets.US_ASCII);
  }

  /** The names the containers in it answer to (for messages a test expects). */
  public synchronized List<String> names() {
    return new ArrayList<>(containers.keySet());
  }
}
