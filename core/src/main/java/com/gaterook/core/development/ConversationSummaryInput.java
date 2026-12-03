package com.gaterook.core.development;

import java.util.List;
import java.util.function.Consumer;
import java.util.function.UnaryOperator;
import java.util.regex.Pattern;
import tools.jackson.core.JacksonException;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;

/** Streams dialogue from the authorized generation of a run into bounded, role-labelled model inputs. */
final class ConversationSummaryInput {

  static final int TOKEN_THRESHOLD = 300_000;
  static final int CHUNK_CHARS = 24_000;
  static final List<String> KINDS = List.of("user", "text", "plan", "question");
  private static final JsonMapper JSON = JsonMapper.builder().build();
  private static final int MAX_PAYLOAD = 1_048_576;
  private static final Pattern SPACES = Pattern.compile("[\\p{Z}\\p{Cc}\\p{Cf}]+");
  private static final Pattern CONTROLS = Pattern.compile("[\\p{Cc}\\p{Cf}\\p{Zl}\\p{Zp}&&[^\\n\\t]]+");
  private static final Pattern FILE_GRANT = Pattern.compile("\\bft_[A-Za-z0-9_-]{32}(?![A-Za-z0-9_-])");
  private static final Pattern HOME_PATH = Pattern.compile("(?:/(?:Users|home)/|[A-Za-z]:\\\\Users\\\\)[^\\s`<>\"]+");
  private static final Pattern CONTINUE = Pattern.compile("Continue working on [^\\r\\n]{1,220} from the current worktree\\.");
  private static final String SKILLS = "Use the selected task skills for the applicable parts of this issue.";

  private final UnaryOperator<String> mask;
  private final Consumer<String> onChunk;
  private final StringBuilder chunk = new StringBuilder();
  private long tokens;

  ConversationSummaryInput(UnaryOperator<String> mask, Consumer<String> onChunk) {
    this.mask = mask;
    this.onChunk = onChunk;
  }

  /** The caller bounds the history by run and generation before supplying the items in position order. */
  void accept(String kind, String payload) {
    JsonNode item = parse(kind, payload);
    if (item == null) return;
    switch (kind) {
      case "user" -> line("User", request(item));
      case "text" -> line("Agent", item.path("text").asString(""));
      case "plan" -> {
        for (JsonNode step : item.path("steps")) {
          String status = step.path("status").asString("");
          if (status.equals("in_progress") || status.equals("pending") || status.equals("completed")) {
            line("Agent plan (" + status + ")", step.path("text").asString(""));
          }
        }
      }
      case "question" -> {
        String state = item.path("state").asString("");
        if (state.equals("answered")) {
          line("Agent question", item.path("text").asString(""));
          line("User answer", item.path("answer").asString(""));
        } else if (state.equals("waiting") || state.equals("ended")) {
          line("Agent question without a recorded answer", item.path("text").asString(""));
        }
      }
      default -> throw new AssertionError(kind);
    }
  }

  private void line(String role, String raw) {
    if (raw.isBlank()) return;
    // The same recipient can summarize the code and terminal snippets it already received as dialogue.
    String text = mask.apply(raw).replace("\r\n", "\n").replace('\r', '\n');
    text = maskReferences(CONTROLS.matcher(text).replaceAll(" ")).strip();
    if (text.isEmpty()) return;
    String prefix = "> " + role + ": ";
    tokens += estimateTokens(text);
    // A newline in a quotation cannot start a new speaker label. Retain the indentation of pasted code.
    text = text.replace("\n", "\n  ");
    // Keep ordinary messages together. Split oversized messages with a role label in each chunk.
    if (!chunk.isEmpty() && chunk.length() + prefix.length() + text.length() + 1 > CHUNK_CHARS) finish();
    int start = 0;
    while (start < text.length()) {
      int end = Math.min(text.length(), start + CHUNK_CHARS - chunk.length() - prefix.length() - 1);
      if (end < text.length() && Character.isHighSurrogate(text.charAt(end - 1))) end--;
      chunk.append(prefix).append(text, start, end).append('\n');
      start = end;
      if (start < text.length()) finish();
    }
  }

  void finish() {
    if (chunk.isEmpty()) return;
    onChunk.accept(chunk.toString());
    chunk.setLength(0);
  }

  long estimatedTokens() {
    return tokens;
  }

  /** Approximation for providers without counts. Punctuation, multibyte scripts and emoji cost more per character. */
  static long estimateTokens(String text) {
    long quarters = 0;
    for (int i = 0; i < text.length();) {
      int cp = text.codePointAt(i);
      i += Character.charCount(cp);
      if (cp < 128) quarters += Character.isLetterOrDigit(cp) || Character.isWhitespace(cp) ? 1 : 2;
      else if (cp < 2048) quarters += 2;
      else quarters += Character.isSupplementaryCodePoint(cp) ? 8 : 4;
    }
    return (quarters + 3) / 4;
  }

  static JsonNode parse(String kind, String payload) {
    if (kind == null || !KINDS.contains(kind) || payload == null || payload.length() > MAX_PAYLOAD) return null;
    JsonNode item;
    try {
      item = JSON.readTree(payload);
    } catch (JacksonException e) {
      return null;
    }
    if (item == null || !item.isObject()) return null;
    return item;
  }

  static String request(JsonNode item) {
    String request = item.path("requestText").asString(item.path("text").asString(""));
    // Older runs stored the full skill manuals and request in one field with no boundary between them.
    if (request.startsWith(SKILLS) || CONTINUE.matcher(request.strip()).matches()) return "";
    return request;
  }

  /** For the handover preview and generated summary, omit fenced code and shell prompts from the quoted prose. */
  static String prose(String raw, UnaryOperator<String> mask) {
    if (raw.isBlank()) return "";
    StringBuilder prose = new StringBuilder();
    String fence = null;
    var lines = mask.apply(raw).lines().iterator();
    while (lines.hasNext()) {
      String line = lines.next();
      String part = line.strip();
      if (fence != null) {
        if (part.startsWith(fence)) fence = null;
      } else if (part.startsWith("```") || part.startsWith("~~~")) {
        fence = part.substring(0, 3);
      } else if (!part.isEmpty() && !part.startsWith("$ ")) {
        if (!prose.isEmpty()) prose.append(' ');
        prose.append(part);
      }
    }
    return maskReferences(SPACES.matcher(prose).replaceAll(" ").strip());
  }

  private static String maskReferences(String text) {
    return HOME_PATH.matcher(FILE_GRANT.matcher(text).replaceAll("[file grant]")).replaceAll("[local path]");
  }
}
