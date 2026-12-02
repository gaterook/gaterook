package com.gaterook.bridge;

import java.io.IOException;
import java.io.InputStream;
import java.io.PrintStream;
import java.net.ConnectException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Base64;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Semaphore;
import java.util.concurrent.TimeUnit;
import java.util.regex.Pattern;

/**
 * {@code gw-bridge stdio --endpoint dev --grant gr_… [--client cursor]}: the same bridge as {@code gw-bridge.mjs}, for
 * clients that start a stdio server themselves (Cursor and Antigravity "through the bridge", Claude Desktop's fallback
 * entry). Each stdin line is POSTed to the endpoint URL the broker names with a 15-minute token, and after a legacy
 * {@code initialize} with what the client declared in it ({@code X-Gateway-Bridge-Client}); one line comes back on
 * stdout per answer, written under a lock. A 401 gets one new token and one retry. Errors are answered as JSON-RPC
 * errors with the request's id and the process keeps running, so the client doesn't mark the server as failed.
 *
 * <p>What the bridge holds is bounded, whatever the client or the endpoint sends: the shim's JVM has a heap of 64 MiB
 * ({@code BridgeShimInstaller}). A line of stdin is at most {@link #MAX_LINE}, the most the core takes: a longer one
 * is answered with an error when the part that was read says its id, else dropped and said on stderr. At most
 * {@link #MAX_IN_FLIGHT} messages are in flight, {@link #IN_FLIGHT_BYTES} of them, and stdin isn't read meanwhile. An
 * answer is at most a quarter of the heap ({@link #answerLimit}), a larger one is answered with an error instead of
 * being cut, and only one answer beyond {@link #SMALL_ANSWER} is held at a time ({@link Large}).
 */
final class StdioBridge implements AutoCloseable {

  static final String NOT_RUNNING = "GateRook is not running. Open GateRook, then try again.";
  private static final Duration BROKER_WAIT = Duration.ofSeconds(60);
  private static final Duration REQUEST_WAIT = Duration.ofSeconds(120);
  private static final Pattern ASCII = Pattern.compile("[\\x20-\\x7e]*");
  private static final String INSTANCE_HEADER = "X-Gateway-Bridge-Instance";
  private static final String CLIENT_HEADER = "X-Gateway-Bridge-Client";
  private static final int MAX_CLIENT_HEADER = 4096;
  /** The methods of the 2026-07-28 Tasks extension, whose Mcp-Name is the task's id. */
  private static final java.util.Set<String> TASK_METHODS = java.util.Set.of("tasks/get", "tasks/update",
      "tasks/cancel");
  /** The most of one answer, and of all the events of an answer's stream, the bridge reads ({@link #answerLimit}). */
  static final int MAX_ANSWER = 64 * 1024 * 1024;
  /**
   * The most of one message of the client: the most the core takes as a request ({@code McpHttpController.MAX_BODY}),
   * so a longer one would be refused there anyway.
   */
  static final int MAX_LINE = 1 << 20;
  /** The messages in flight at once: while there are as many, stdin isn't read. */
  static final int MAX_IN_FLIGHT = 64;
  /** The bytes of the messages in flight at once: two of the longest, or {@link #MAX_IN_FLIGHT} short ones. */
  static final int IN_FLIGHT_BYTES = 2 * MAX_LINE;
  /** An answer, or one event of it, up to this size is read as it comes; a larger one is read alone ({@link Large}). */
  static final int SMALL_ANSWER = 16 * 1024;
  private static final int MAX_NOTIFICATION = 1 << 20;

  private record Token(String value, URI url, Instant expires, String instance) {}

  /**
   * A message of the client as far as the bridge reads it: the line to send, its id, its method and, of a 2026-07-28
   * request, the revision and the name its headers repeat. The parsed message isn't kept while the request runs.
   */
  record Message(byte[] line, Object id, String method, String modern, String name) {}

  /** One event's data: {@code bytes[from, to)}. */
  interface Event {
    void data(byte[] bytes, int from, int to) throws IOException;
  }

  /** An answer, or one event of it, is larger than the bridge holds: the request gets an error, not a cut answer. */
  static final class TooLarge extends IOException {
    private static final long serialVersionUID = 1L;

    TooLarge(int max) {
      super("The answer is larger than " + size(max) + ".");
    }
  }

  private final String endpoint;
  private final String grant;
  private final String client;
  private final BrokerClient broker;
  private final BridgeLog log;
  private final PrintStream out;
  private final HttpClient http;
  private final int maxAnswer;
  /** One large answer at a time ({@link Large}). */
  private final Semaphore large = new Semaphore(1, true);
  private volatile Token token;
  private volatile String negotiated;
  private volatile String declared;
  private volatile boolean listChanged;
  private volatile boolean closed;
  private final Object streamLock = new Object();
  private Thread listener;
  private InputStream notificationStream;

  StdioBridge(String endpoint, String grant, String client, BrokerClient broker, PrintStream out) {
    this(endpoint, grant, client, broker, out, answerLimit(Runtime.getRuntime().maxMemory()));
  }

  /** @param maxAnswer the most of one answer the bridge holds ({@link #answerLimit}) */
  StdioBridge(String endpoint, String grant, String client, BrokerClient broker, PrintStream out, int maxAnswer) {
    this.endpoint = endpoint;
    this.grant = grant;
    this.client = client;
    this.broker = broker;
    this.log = new BridgeLog(broker.home());
    this.out = out;
    this.maxAnswer = maxAnswer;
    this.http = HttpClient.newBuilder().version(HttpClient.Version.HTTP_1_1).proxy(HttpClient.Builder.NO_PROXY)
        .followRedirects(HttpClient.Redirect.NEVER).connectTimeout(Duration.ofSeconds(5)).build();
  }

  /**
   * The most of one answer the bridge holds with a heap of {@code maxMemory} bytes: a quarter of it, and
   * {@link #MAX_ANSWER} at most. With the 64 MiB of the shim's JVM that is 15 MiB. The rest of such a heap has room
   * for the buffer an answer outgrew while it was read (half its size), the messages in flight
   * ({@link #IN_FLIGHT_BYTES}), the one being read (parsed, some twenty times its {@link #MAX_LINE} at worst) and the
   * small answers ({@link #MAX_IN_FLIGHT} of {@link #SMALL_ANSWER}).
   */
  static int answerLimit(long maxMemory) {
    return (int) Math.min(MAX_ANSWER, maxMemory / 4);
  }

  static int run(Map<String, String> args, Map<String, String> env, InputStream in, PrintStream out,
      PrintStream err) {
    String endpoint = args.get("endpoint");
    String grant = args.get("grant");
    String client = args.getOrDefault("client", env.getOrDefault("GW_CLIENT", "cursor"));
    if (!Main.validEndpoint(endpoint) || !Main.validGrant(grant) || !Main.validClient(client)) {
      err.println("usage: gw-bridge stdio --endpoint <slug> --grant <gr_…> [--client cursor|antigravity|claude-desktop]");
      return 3;
    }
    StdioBridge bridge = new StdioBridge(endpoint, grant, client, BrokerClient.fromEnvironment(env), out);
    // The bytes of the messages in flight; a short one counts for its share of MAX_IN_FLIGHT.
    Semaphore inFlight = new Semaphore(IN_FLIGHT_BYTES);
    try (bridge; ExecutorService pool = Executors.newVirtualThreadPerTaskExecutor()) {
      Lines lines = new Lines(in, MAX_LINE);
      while (lines.next()) {
        if (lines.cut()) {
          bridge.tooLong(lines.copy(), err);
          continue;
        }
        // Read on this thread: only one message is ever held parsed, which takes many times its length.
        Message message = bridge.read(lines.bytes(), lines.length());
        if (message == null) {
          continue;
        }
        int cost = Math.max(message.line().length, IN_FLIGHT_BYTES / MAX_IN_FLIGHT);
        // A client that doesn't wait for its answers waits here: its pipe fills instead of the bridge's memory.
        inFlight.acquire(cost);
        pool.submit(() -> {
          try {
            bridge.send(message);
          } finally {
            inFlight.release(cost);
          }
        });
      }
      bridge.close();
      pool.shutdown();
      pool.awaitTermination(REQUEST_WAIT.toSeconds(), TimeUnit.SECONDS);
    } catch (IOException e) {
      err.println("stdin: " + e.getMessage());
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
    }
    return 0;
  }

  /** One message from the client, read and sent on the caller's thread. */
  void handle(String line) {
    byte[] bytes = line.getBytes(StandardCharsets.UTF_8);
    Message message = read(bytes, bytes.length);
    if (message != null) {
      send(message);
    }
  }

  /**
   * A line longer than {@link #MAX_LINE}, of which {@code start} was read: answered when that part says the message's
   * id, else only said on {@code err} (a notification, or a request whose id comes later: there is nobody to answer).
   */
  void tooLong(byte[] start, PrintStream err) {
    Object id = Json.leadingId(new String(start, StandardCharsets.UTF_8));
    if (id == null) {
      err.println("gw-bridge: dropped a message longer than " + size(MAX_LINE) + ": the part that was read doesn't "
          + "say its id");
      return;
    }
    reply(id, -32600, "The message is larger than " + size(MAX_LINE) + ", the most GateRook takes.");
  }

  /**
   * Reads one line of the client, the first {@code length} bytes of {@code line}: its id, its method and what its
   * headers will say. {@code null} when there is nothing to send: a blank line, or one that isn't JSON, which is
   * answered here.
   */
  Message read(byte[] line, int length) {
    String text = new String(line, 0, length, StandardCharsets.UTF_8);
    if (text.isBlank()) {
      return null;
    }
    Object msg;
    try {
      msg = Json.parse(text);
    } catch (RuntimeException e) {
      write("{\"jsonrpc\":\"2.0\",\"id\":null,\"error\":{\"code\":-32700,\"message\":\"Parse error\"}}");
      return null;
    }
    Object id = msg instanceof Map<?, ?> m && m.containsKey("id") ? m.get("id") : Absent.ID;
    String method = Json.string(msg, "method");
    Object params = Json.get(msg, "params");
    String modern = Json.string(Json.get(params, "_meta"), "io.modelcontextprotocol/protocolVersion");
    if ("initialize".equals(method) && modern == null) {
      declared = clientHeader(params);
    }
    String name = modern == null || method == null ? null
        : "resources/read".equals(method) ? Json.string(params, "uri")
        : "tools/call".equals(method) || "prompts/get".equals(method) ? Json.string(params, "name")
        : TASK_METHODS.contains(method) ? Json.string(params, "taskId") : null;
    // The text as UTF-8 again: what the client sent, with anything that wasn't UTF-8 replaced, as it always was.
    return new Message(text.getBytes(StandardCharsets.UTF_8), id, method, modern, name);
  }

  /** Sends one message to the endpoint and writes what it answers. */
  void send(Message message) {
    Object id = message.id();
    String method = message.method();
    try {
      Token held = token;
      Token t = token(false);
      HttpResponse<InputStream> r;
      try {
        r = post(t, message);
      } catch (ConnectException e) {
        // Nobody got the request. A token kept from before may name the port of a core that has since moved
        // (Settings › Local API, a restart): the broker knows the current URL, and sending again is safe.
        if (t != held) {
          token = null;
          throw e;
        }
        t = replace(held);
        r = post(t, message);
      }
      if (r.statusCode() == 401) {
        r.body().close();
        t = replace(t);
        r = post(t, message);
      }
      String answeredBy = r.headers().firstValue(INSTANCE_HEADER).orElse(null);
      if (t.instance() != null && !t.instance().equals(answeredBy) && !fromCurrentRun(t, answeredBy)) {
        r.body().close();
        token = null;
        reply(id, NOT_RUNNING);
        return;
      }
      if (r.statusCode() == 202) {
        r.body().close();
        if ("notifications/initialized".equals(method)) {
          listen();
        }
        return;
      }
      String type = r.headers().firstValue("Content-Type").orElse("");
      if (type.startsWith("text/event-stream")) {
        // Event by event as they come (a call's progress, then its answer): the run that answered is checked above.
        try (InputStream body = r.body(); Large room = new Large()) {
          events(body, maxAnswer, room, (bytes, from, to) -> write(stripped(bytes, from, to)));
        }
        return;
      }
      try (InputStream body = r.body(); Large room = new Large()) {
        if (type.startsWith("application/json")) {
          // As bytes, in a buffer of the length the answer declares: it is never held twice, nor as text.
          ByteBuffer whole = whole(body, r.headers().firstValueAsLong("Content-Length").orElse(-1), maxAnswer, room);
          ByteBuffer answer = stripped(whole.array(), 0, whole.limit());
          if (answer.hasRemaining()) {
            if ("initialize".equals(method) && answer.remaining() <= MAX_LINE) {
              Object result = Json.get(Json.parse(new String(answer.array(), answer.position(), answer.remaining(),
                  StandardCharsets.UTF_8)), "result");
              String v = Json.string(result, "protocolVersion");
              if (v != null) {
                negotiated = v;
              }
              listChanged = Boolean.TRUE.equals(Json.get(Json.get(Json.get(result, "capabilities"), "tools"),
                  "listChanged"));
            }
            write(answer);
            return;
          }
        }
      }
      reply(id, "GateRook answered HTTP " + r.statusCode() + ".");
    } catch (TooLarge e) {
      // None of what is too large was written: the client gets an error it can read, not JSON that ends in the middle.
      log.write("stdio", client + " on " + endpoint + ": " + e.getMessage());
      reply(id, e.getMessage());
    } catch (Refused e) {
      log.write("stdio", client + " on " + endpoint + " (" + grant + "): " + e.code + ": " + e.getMessage());
      reply(id, "grant_revoked".equals(e.code) ? "Access to " + endpoint + " was revoked in GateRook. Connect "
          + "again from GateRook." : e.getMessage());
    } catch (BrokerClient.Unavailable e) {
      log.write("stdio", client + " on " + endpoint + ": " + e.getMessage());
      reply(id, NOT_RUNNING);
    } catch (ConnectException e) {
      token = null;
      reply(id, NOT_RUNNING);
    } catch (IOException | RuntimeException e) {
      log.write("stdio", client + " on " + endpoint + ": " + e.getMessage());
      reply(id, "GateRook didn't answer: " + e.getMessage());
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
    }
  }

  /** One GET stream per stdio client; POST responses keep their existing independent request lifecycle. */
  private void listen() {
    synchronized (streamLock) {
      if (!closed && listChanged && negotiated != null && listener == null) {
        listener = Thread.ofVirtual().name("mcp-notifications").start(this::receiveNotifications);
      }
    }
  }

  private void receiveNotifications() {
    long reconnectDelay = 1000;
    while (!closed && listChanged) {
      try {
        Token t = token(false);
        for (int attempt = 0; attempt < 2 && !closed; attempt++) {
          HttpRequest request = HttpRequest.newBuilder(t.url()).timeout(REQUEST_WAIT)
              .header("Accept", "text/event-stream").header("Authorization", "Bearer " + t.value())
              .header("MCP-Protocol-Version", negotiated).GET().build();
          HttpResponse<InputStream> response;
          try {
            response = http.send(request, HttpResponse.BodyHandlers.ofInputStream());
          } catch (ConnectException e) {
            if (token == t) {
              token = null;
            }
            throw e;
          }
          try (InputStream body = response.body()) {
            if (response.statusCode() == 401 && attempt == 0) {
              t = replace(t);
              continue;
            }
            if (response.statusCode() == 405) {
              listChanged = false;
            }
            if (response.statusCode() != 200 || !response.headers().firstValue("Content-Type").orElse("")
                .startsWith("text/event-stream")) {
              break;
            }
            String answeredBy = response.headers().firstValue(INSTANCE_HEADER).orElse(null);
            if (t.instance() != null && !t.instance().equals(answeredBy) && !fromCurrentRun(t, answeredBy)) {
              token = null;
              break;
            }
            synchronized (streamLock) {
              if (closed) {
                return;
              }
              notificationStream = body;
            }
            reconnectDelay = 1000;
            readNotifications(body);
            break;
          } finally {
            synchronized (streamLock) {
              notificationStream = null;
            }
          }
        }
      } catch (InterruptedException e) {
        Thread.currentThread().interrupt();
        return;
      } catch (IOException | BrokerClient.Unavailable | Refused | RuntimeException e) {
        // Reconnect without inventing a JSON-RPC response or interrupting calls in flight.
      }
      try {
        Thread.sleep(reconnectDelay);
        reconnectDelay = Math.min(reconnectDelay * 2, 30_000);
      } catch (InterruptedException e) {
        Thread.currentThread().interrupt();
        return;
      }
    }
  }

  private void readNotifications(InputStream body) throws IOException {
    // No line is read beyond the limit, whatever the stream sends.
    Lines lines = new Lines(body, MAX_NOTIFICATION);
    StringBuilder data = new StringBuilder();
    while (!closed && lines.next()) {
      if (lines.cut() || data.length() + lines.length() > MAX_NOTIFICATION) {
        throw new IOException("The notification is larger than 1 MiB.");
      }
      String line = new String(lines.bytes(), 0, lines.length(), StandardCharsets.UTF_8);
      if (line.isEmpty()) {
        if (!data.isEmpty() && !closed) {
          try {
            Object message = Json.parse(data.toString());
            if (message instanceof Map<?, ?> m && "2.0".equals(m.get("jsonrpc"))
                && m.get("method") instanceof String && !m.containsKey("id")) {
              write(Json.write(message));
            }
          } catch (IllegalArgumentException e) {
            // Invalid events are never written to the client's JSON-RPC stream.
          }
        }
        data.setLength(0);
      } else if (line.startsWith("data:")) {
        if (!data.isEmpty()) {
          data.append('\n');
        }
        data.append(line.substring(line.startsWith("data: ") ? 6 : 5));
      }
    }
  }

  @Override
  public void close() {
    synchronized (streamLock) {
      closed = true;
      if (listener != null) {
        listener.interrupt();
      }
      if (notificationStream != null) {
        try {
          notificationStream.close();
        } catch (IOException ignored) {
          // Closing stdin terminates the subscription even if the peer already disconnected.
        }
      }
    }
  }

  /**
   * Another run of the core has another id, and it may still accept a token issued before its restart. The broker
   * vouches for the run it gets tokens from now: an answer from that run goes through (it already ran there, so it
   * isn't sent again); an answer from any other program on the port goes nowhere, and that program gets no further
   * request with a token.
   */
  private boolean fromCurrentRun(Token refused, String answeredBy) {
    if (answeredBy == null) {
      return false;
    }
    try {
      Token current = replace(refused);
      return answeredBy.equals(current.instance());
    } catch (BrokerClient.Unavailable | Refused e) {
      return false;
    }
  }

  /** The broker refused: {@code code} is the protocol's error. */
  static final class Refused extends Exception {
    private static final long serialVersionUID = 1L;
    final String code;

    Refused(String code, String message) {
      super(message);
      this.code = code;
    }
  }

  private enum Absent { ID }

  /**
   * A token other than {@code stale}, the one just refused: messages that met the same 401 at the same moment take
   * the token the first of them got instead of one each (a grant keeps one live token for each program that uses it,
   * up to a small bound).
   */
  private synchronized Token replace(Token stale) throws BrokerClient.Unavailable, Refused {
    Token t = token;
    if (t != null && t != stale && Duration.between(Instant.now(), t.expires()).toSeconds() > 60) {
      return t;
    }
    return token(true);
  }

  private synchronized Token token(boolean force) throws BrokerClient.Unavailable, Refused {
    Token t = token;
    if (!force && t != null && Duration.between(Instant.now(), t.expires()).toSeconds() > 60) {
      return t;
    }
    token = null;
    Object answer = broker.token(client, endpoint, grant, BROKER_WAIT);
    if (!Boolean.TRUE.equals(Json.get(answer, "ok"))) {
      throw new Refused(String.valueOf(Json.string(answer, "error")), Optional.ofNullable(Json.string(answer,
          "message")).orElse(NOT_RUNNING));
    }
    URI url;
    try {
      url = URI.create(String.valueOf(Json.string(answer, "url")));
    } catch (IllegalArgumentException e) {
      throw new Refused("bad_url", "The broker named an endpoint URL the bridge doesn't accept.");
    }
    // Only the local core, only this endpoint: nothing can make the bridge send its token elsewhere.
    if (!"http".equals(url.getScheme()) || !"127.0.0.1".equals(url.getHost()) || url.getPort() <= 0
        || !("/mcp/" + endpoint).equals(url.getRawPath()) || url.getRawQuery() != null || url.getRawUserInfo() != null) {
      throw new Refused("bad_url", "The broker named an endpoint URL the bridge doesn't accept.");
    }
    Instant expires;
    try {
      expires = Instant.parse(String.valueOf(Json.string(answer, "expiresAt")));
    } catch (RuntimeException e) {
      expires = Instant.now().plusSeconds(60);
    }
    token = new Token(Json.string(answer, "token"), url, expires, Json.string(answer, "instance"));
    return token;
  }

  private HttpResponse<InputStream> post(Token t, Message message) throws IOException, InterruptedException {
    String method = message.method();
    HttpRequest.Builder b = HttpRequest.newBuilder(t.url()).timeout(REQUEST_WAIT)
        .header("Content-Type", "application/json").header("Accept", "application/json, text/event-stream")
        .header("Authorization", "Bearer " + t.value())
        .POST(HttpRequest.BodyPublishers.ofByteArray(message.line()));
    if (message.modern() != null) {
      b.header("MCP-Protocol-Version", message.modern());
      if (method != null) {
        b.header("Mcp-Method", method);
      }
      if (message.name() != null) {
        b.header("Mcp-Name", headerName(message.name()));
      }
    } else if (!"initialize".equals(method)) {
      if (negotiated != null) {
        b.header("MCP-Protocol-Version", negotiated);
      }
      String declaration = declared;
      if (declaration != null) {
        b.header(CLIENT_HEADER, declaration);
      }
    }
    return http.send(b.build(), HttpResponse.BodyHandlers.ofInputStream());
  }

  /**
   * The data of each server-sent event of {@code in} as it completes, at most {@link #MAX_ANSWER} bytes in all and
   * {@code max} of one event ({@link TooLarge} otherwise): a line without end can't make the bridge hold more.
   * {@code room} is asked before the event that is being read grows, and told 0 once nothing of an event is held.
   */
  static void events(InputStream in, int max, Lines.Room room, Event event) throws IOException {
    Lines lines = new Lines(new java.io.FilterInputStream(in) {
      private long read;

      @Override
      public int read() throws IOException {
        int c = super.read();
        if (c >= 0 && ++read > MAX_ANSWER) {
          throw new TooLarge(MAX_ANSWER);
        }
        return c;
      }

      @Override
      public int read(byte[] b, int off, int len) throws IOException {
        int n = super.read(b, off, len);
        if (n > 0 && (read += n) > MAX_ANSWER) {
          throw new TooLarge(MAX_ANSWER);
        }
        return n;
      }
    }, max, room);
    // The data of the event so far, data[from, to): its line's own buffer, so a large event is held once.
    byte[] data = null;
    int from = 0;
    int to = 0;
    while (lines.next()) {
      if (lines.cut()) {
        throw new TooLarge(max);
      }
      byte[] line = lines.bytes();
      int n = lines.length();
      if (n == 0) {
        if (data != null) {
          event.data(data, from, to);
          data = null;
        }
      } else if (n >= 5 && line[0] == 'd' && line[1] == 'a' && line[2] == 't' && line[3] == 'a' && line[4] == ':') {
        int start = n > 5 && line[5] == ' ' ? 6 : 5;
        if (data == null) {
          data = lines.take();
          from = start;
          to = n;
        } else {
          // Further data lines of one event follow the first, a line feed between them.
          long needed = (long) to + 1 + n - start;
          if (needed - from > max) {
            throw new TooLarge(max);
          }
          if (needed > data.length) {
            int capacity = (int) Math.max(needed, Math.min(data.length * 2L, (long) max + from));
            room.needs(capacity);
            data = Arrays.copyOf(data, capacity);
          }
          data[to++] = '\n';
          System.arraycopy(line, start, data, to, n - start);
          to += n - start;
        }
      }
      if (data == null) {
        // A comment, an event's name, or an event that was passed on: nothing is held.
        room.needs(0);
      }
    }
    if (data != null) {
      event.data(data, from, to);
    }
  }

  /**
   * All of an answer's body, at most {@code max} bytes ({@link TooLarge} otherwise): in a buffer of the length it
   * declares, which {@code room} is asked for, or in one that grows as it is read where it declares none.
   */
  static ByteBuffer whole(InputStream body, long declared, int max, Lines.Room room) throws IOException {
    if (declared > max) {
      throw new TooLarge(max);
    }
    if (declared >= 0) {
      room.needs((int) declared);
      byte[] buffer = new byte[(int) declared];
      return ByteBuffer.wrap(buffer, 0, body.readNBytes(buffer, 0, buffer.length));
    }
    // One byte more than the limit, to tell an answer of exactly that size from a larger one.
    byte[] buffer = new byte[(int) Math.min(8192, max + 1L)];
    int n = 0;
    for (int read; (read = body.read(buffer, n, buffer.length - n)) >= 0; ) {
      n += read;
      if (n > max) {
        throw new TooLarge(max);
      }
      if (n == buffer.length) {
        int capacity = (int) Math.min(max + 1L, buffer.length * 2L);
        room.needs(capacity);
        buffer = Arrays.copyOf(buffer, capacity);
      }
    }
    return ByteBuffer.wrap(buffer, 0, n);
  }

  /** {@code bytes[from, to)} without the white space and control characters at its ends, as {@code strip} has it. */
  static ByteBuffer stripped(byte[] bytes, int from, int to) {
    while (from < to && bytes[from] >= 0 && bytes[from] <= ' ') {
      from++;
    }
    while (to > from && bytes[to - 1] >= 0 && bytes[to - 1] <= ' ') {
      to--;
    }
    return ByteBuffer.wrap(bytes, from, to - from);
  }

  /** {@code 15 MiB}, {@code 16 KiB}: a limit as a message says it. */
  static String size(int bytes) {
    return bytes >= 1 << 20 ? (bytes >> 20) + " MiB" : (bytes >> 10) + " KiB";
  }

  /**
   * One large answer at a time. An answer, or one event of an answer's stream, up to {@link #SMALL_ANSWER} is read as
   * it comes; one that grows beyond waits here until no other is held, so that beside the small ones the bridge holds
   * one answer of up to {@link #maxAnswer} at most, whatever the client has in flight.
   */
  private final class Large implements Lines.Room, AutoCloseable {
    private boolean held;

    @Override
    public void needs(int bytes) throws IOException {
      if (bytes == 0) {
        close();
      }
      if (bytes <= SMALL_ANSWER || held) {
        return;
      }
      try {
        if (!large.tryAcquire(REQUEST_WAIT.toSeconds(), TimeUnit.SECONDS)) {
          throw new IOException("another answer was still being read after " + REQUEST_WAIT.toSeconds() + " s");
        }
      } catch (InterruptedException e) {
        Thread.currentThread().interrupt();
        throw new IOException("interrupted");
      }
      held = true;
    }

    @Override
    public void close() {
      if (held) {
        held = false;
        large.release();
      }
    }
  }

  /**
   * What the client declared in its legacy {@code initialize}, as the {@code X-Gateway-Bridge-Client} value repeated
   * on every later request: base64url of {@code {capabilities, clientInfo: {name, title, version}}}. Several clients
   * can share a grant, and a restarted core remembers none of them, so each request says which client it comes from.
   * {@code null} when it doesn't fit in 4096 characters.
   */
  static String clientHeader(Object params) {
    Map<String, Object> declaration = new LinkedHashMap<>();
    Object capabilities = Json.get(params, "capabilities");
    declaration.put("capabilities", capabilities instanceof Map<?, ?> ? capabilities : Map.of());
    Object sent = Json.get(params, "clientInfo");
    if (sent instanceof Map<?, ?>) {
      Map<String, Object> info = new LinkedHashMap<>();
      for (String field : List.of("name", "title", "version")) {
        String value = Json.string(sent, field);
        if (value != null) {
          info.put(field, value);
        }
      }
      declaration.put("clientInfo", info);
    }
    String value = Base64.getUrlEncoder().withoutPadding()
        .encodeToString(Json.write(declaration).getBytes(StandardCharsets.UTF_8));
    return value.length() <= MAX_CLIENT_HEADER ? value : null;
  }

  static String headerName(String value) {
    return ASCII.matcher(value).matches() && value.strip().equals(value) ? value
        : "=?base64?" + Base64.getEncoder().encodeToString(value.getBytes(StandardCharsets.UTF_8)) + "?=";
  }

  static List<String> sseData(String body) {
    List<String> out = new ArrayList<>();
    for (String event : body.split("\\r?\\n\\r?\\n")) {
      List<String> data = new ArrayList<>();
      for (String l : event.split("\\r?\\n")) {
        if (l.startsWith("data:")) {
          data.add(l.substring(5).startsWith(" ") ? l.substring(6) : l.substring(5));
        }
      }
      if (!data.isEmpty()) {
        out.add(String.join("\n", data));
      }
    }
    return out;
  }

  private void reply(Object id, String message) {
    reply(id, -32603, message);
  }

  private void reply(Object id, int code, String message) {
    if (id == Absent.ID) {
      return;
    }
    write("{\"jsonrpc\":\"2.0\",\"id\":" + Json.write(id) + ",\"error\":{\"code\":" + code + ",\"message\":"
        + Json.quote(message) + "}}");
  }

  private void write(String line) {
    write(ByteBuffer.wrap(line.getBytes(StandardCharsets.UTF_8)));
  }

  /**
   * One line of the protocol, as the bytes it is: an answer goes on as the endpoint sent it, and what the bridge says
   * itself is UTF-8 like it, whatever charset the stream would print text in.
   */
  private void write(ByteBuffer line) {
    synchronized (out) {
      out.write(line.array(), line.arrayOffset() + line.position(), line.remaining());
      out.write('\n');
      out.flush();
    }
  }
}
