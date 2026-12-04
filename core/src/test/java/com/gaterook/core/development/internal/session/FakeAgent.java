package com.gaterook.core.development.internal.session;

import com.gaterook.plugin.protocol.GppJson;
import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.io.PrintStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;
import java.util.HashMap;
import java.util.Map;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.LinkedBlockingQueue;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * A coding agent's program for tests: newline-delimited JSON-RPC on its standard input and output, following a script
 * the test wrote ({@code args[0]}). Every message it receives is appended to a transcript ({@code args[1]}) as it
 * arrives, so a test reads exactly what the session sent.
 *
 * <p>The script is a JSON array of steps, each with one of these members:
 * <ul>
 *   <li>{@code expect}: waits for the next request or notification with this method, passing over others;</li>
 *   <li>{@code reply} with {@code result} or {@code error}: answers the last request of that method;</li>
 *   <li>{@code send}: writes this message, {@code jsonrpc} added;</li>
 *   <li>{@code awaitResponse}: waits for the answer to the request it sent under this id;</li>
 *   <li>{@code raw}: writes this line as it is; {@code big}: writes one frame of about this many bytes;</li>
 *   <li>{@code stderr}: writes this line to its error output; {@code exit}: ends with this code;</li>
 *   <li>{@code sleep}: waits this many milliseconds.</li>
 * </ul>
 * After the last step it waits for the end of its input and exits 0; an input that ends while a step waits exits 9.
 */
public final class FakeAgent {

  private static final JsonNode EOF = GppJson.object().put("$eof", true);

  private FakeAgent() {}

  public static void main(String[] args) throws Exception {
    JsonNode script = GppJson.MAPPER.readTree(Path.of(args[0]).toFile());
    Path transcript = Path.of(args[1]);
    BlockingQueue<JsonNode> incoming = new LinkedBlockingQueue<>();
    Map<String, JsonNode> answers = new ConcurrentHashMap<>();
    PrintStream out = new PrintStream(new java.io.FileOutputStream(java.io.FileDescriptor.out), false,
        StandardCharsets.UTF_8);
    Thread.ofPlatform().daemon().start(() -> read(transcript, incoming, answers));
    Map<String, JsonNode> lastIds = new HashMap<>();
    for (JsonNode step : script) {
      if (step.has("expect")) {
        String method = step.get("expect").asString();
        while (true) {
          JsonNode m = incoming.take();
          if (m == EOF) {
            System.exit(9);
          }
          if (method.equals(m.path("method").asString(""))) {
            if (m.has("id")) {
              lastIds.put(method, m.get("id"));
            }
            break;
          }
        }
      } else if (step.has("reply")) {
        ObjectNode answer = GppJson.object().put("jsonrpc", "2.0");
        answer.set("id", lastIds.get(step.get("reply").asString()));
        if (step.has("error")) {
          answer.set("error", step.get("error"));
        } else {
          answer.set("result", step.get("result"));
        }
        write(out, answer.toString());
      } else if (step.has("send")) {
        ObjectNode message = GppJson.object().put("jsonrpc", "2.0");
        message.setAll((ObjectNode) step.get("send"));
        write(out, message.toString());
      } else if (step.has("awaitResponse")) {
        String id = step.get("awaitResponse").asString();
        synchronized (answers) {
          while (!answers.containsKey(id)) {
            if (answers.containsKey("$eof")) {
              System.exit(9);
            }
            answers.wait(100);
          }
        }
      } else if (step.has("raw")) {
        write(out, step.get("raw").asString());
      } else if (step.has("big")) {
        write(out, "{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":{\"text\":\""
            + "x".repeat(step.get("big").asInt()) + "\"}}");
      } else if (step.has("stderr")) {
        System.err.println(step.get("stderr").asString());
        System.err.flush();
      } else if (step.has("exit")) {
        out.flush();
        System.err.flush();
        System.exit(step.get("exit").asInt());
      } else if (step.has("sleep")) {
        Thread.sleep(step.get("sleep").asLong());
      }
    }
    while (incoming.take() != EOF) {
      // Passes over what still comes until the session closes the input.
    }
    System.exit(0);
  }

  private static void write(PrintStream out, String line) {
    out.print(line);
    out.print('\n');
    out.flush();
  }

  private static void read(Path transcript, BlockingQueue<JsonNode> incoming, Map<String, JsonNode> answers) {
    try (BufferedReader in = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8))) {
      String line;
      while ((line = in.readLine()) != null) {
        Files.writeString(transcript, line + "\n", StandardCharsets.UTF_8, StandardOpenOption.CREATE,
            StandardOpenOption.APPEND);
        JsonNode m;
        try {
          m = GppJson.MAPPER.readTree(line);
        } catch (RuntimeException e) {
          continue;
        }
        if (m.has("method")) {
          incoming.add(m);
        } else if (m.has("id")) {
          synchronized (answers) {
            answers.put(m.get("id").asString(), m);
            answers.notifyAll();
          }
        }
      }
    } catch (Exception e) {
      // The input ended badly: the same as its end.
    }
    synchronized (answers) {
      answers.put("$eof", EOF);
      answers.notifyAll();
    }
    incoming.add(EOF);
  }
}
