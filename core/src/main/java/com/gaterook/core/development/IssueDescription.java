package com.gaterook.core.development;

import com.gaterook.core.platform.Masker;
import com.gaterook.core.platform.ProblemException;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.function.Function;
import java.util.stream.Collectors;
import tools.jackson.databind.JsonNode;

/** Validates the description editor's small document schema and writes the selected tracker's text format. */
final class IssueDescription {

  /**
   * The written text. {@code flattened}: a masked value ran across blocks, so the whole text was written as masked plain
   * text, without its formatting or kept markup.
   */
  record Rendered(String text, int masked, List<CreateRequest.ImageAt> imagePositions, boolean flattened) {
    Rendered(String text, int masked, List<CreateRequest.ImageAt> imagePositions) {
      this(text, masked, imagePositions, false);
    }
  }
  private record Block(JsonNode node, String text, String prefix, String indent, boolean inList,
      String separator, String suffix) {}

  private final boolean jira;
  private final int images;
  private final Set<Integer> seenImages = new HashSet<>();
  private final List<Block> blocks = new ArrayList<>();
  private final List<CreateRequest.ImageAt> positions = new ArrayList<>();
  private final StringBuilder out = new StringBuilder();
  private int nodes;
  private int length;

  private IssueDescription(boolean jira, int images) {
    this.jira = jira;
    this.images = images;
  }

  static Rendered render(String fallback, JsonNode doc, int images, boolean jira,
      Function<String, Masker.MaskedText> mask) {
    if (doc == null || doc.isNull()) {
      Masker.MaskedText text = mask.apply(fallback);
      return new Rendered(text.text(), text.outcome().fields(), List.of());
    }
    IssueDescription writer = new IssueDescription(jira, images);
    check(doc.path("type").asString("").equals("doc"));
    for (JsonNode block : children(doc, true)) {
      writer.block(block, "", "", "", false);
    }
    check(writer.seenImages.size() == images);
    return writer.write(mask);
  }

  private void block(JsonNode block, String listPath, String prefix, String indent, boolean inList) {
    count(block);
    String kind = block.path("type").asString("");
    switch (kind) {
      case "bullet_list", "ordered_list" -> list(block, kind.equals("ordered_list"), listPath, indent);
      case "blockquote" -> quote(block, prefix, indent, inList);
      case "heading" -> {
        JsonNode level = block.path("attrs").path("level");
        check(level.isIntegralNumber() && level.canConvertToInt() && level.asInt() >= 1 && level.asInt() <= 6);
        String marker = jira ? "h" + level.asInt() + ". " : "#".repeat(level.asInt()) + " ";
        textBlock(block, prefix + marker, indent, inList, null, "");
      }
      case "code_block", "paragraph" -> textBlock(block, prefix, indent, inList, null, "");
      case "raw_block" -> {
        // Jira markup the editor kept as it was (a table, a panel, a block nobody changed): written back as is.
        check(jira && prefix.isEmpty() && indent.isEmpty() && !inList);
        String wiki = raw(block, true);
        length += 1 + wiki.length();
        check(length <= 65_001);
        blocks.add(new Block(block, wiki, prefix, indent, inList, null, ""));
      }
      default -> throw invalid();
    }
  }

  /** The kept markup of a {@code raw} or {@code raw_block} node: one line, or lines for a block. */
  private static String raw(JsonNode node, boolean lines) {
    JsonNode wiki = node.path("attrs").path("wiki");
    check(wiki.isString() && !wiki.asString().isEmpty() && wiki.asString().length() <= 32_000);
    check(wiki.asString().chars().noneMatch(c -> c < 0x20 && c != '\t' && !(lines && c == '\n')));
    return wiki.asString();
  }

  private void list(JsonNode block, boolean ordered, String listPath, String indent) {
    // The path encodes mixed nesting in Jira. Markdown indents a nested list to the parent's text.
    String path = listPath + (ordered ? "#" : "*");
    check(path.length() <= 16);
    JsonNode order = block.path("attrs").path("order");
    check(order.isMissingNode() || ordered && order.isIntegralNumber() && order.asLong() == 1);
    for (JsonNode item : children(block, true)) {
      count(item);
      check(item.path("type").asString("").equals("list_item"));
      JsonNode content = children(item, true);
      check(content.get(0).path("type").asString("").equals("paragraph"));
      String marker = jira ? path + " " : (ordered ? "1. " : "- ");
      String nextIndent = jira ? "" : indent + " ".repeat(marker.length());
      for (int i = 0; i < content.size(); i++) {
        block(content.get(i), path, i == 0 ? indent + marker : nextIndent, nextIndent, true);
      }
    }
  }

  private void quote(JsonNode block, String prefix, String indent, boolean inList) {
    JsonNode content = children(block, true);
    for (int i = 0; i < content.size(); i++) {
      JsonNode paragraph = content.get(i);
      count(paragraph);
      check(paragraph.path("type").asString("").equals("paragraph"));
      String opening = jira ? (i == 0 ? "{quote}\n" : "") : "> ";
      String closing = jira && i == content.size() - 1 ? "\n{quote}" : "";
      String separator = i == 0 ? null : jira ? "\n\n" : "\n" + indent + ">\n";
      textBlock(paragraph, (i == 0 ? prefix : indent) + opening, jira ? indent : indent + "> ", inList,
          separator, closing);
    }
  }

  private void textBlock(JsonNode block, String prefix, String indent, boolean inList, String separator, String suffix) {
    boolean code = block.path("type").asString("").equals("code_block");
    StringBuilder plain = new StringBuilder();
    for (JsonNode inline : children(block, false)) {
      count(inline);
      check(!inline.has("content"));
      switch (inline.path("type").asString("")) {
        case "text" -> {
          JsonNode text = inline.path("text");
          check(text.isString() && text.asString().length() <= 65_000 - length - plain.length());
          check(text.asString().chars().noneMatch(c -> c < 0x20 && c != '\t' && !(c == '\n' && code)));
          plain.append(text.asString());
          JsonNode marks = inline.path("marks");
          if (!marks.isMissingNode()) {
            check(marks.isArray() && marks.size() <= 3 && (!code || marks.isEmpty()));
            Set<String> seen = new HashSet<>();
            for (JsonNode mark : marks) {
              String name = mark.path("type").asString("");
              check(Set.of("strong", "em", "code").contains(name) && seen.add(name));
            }
          }
        }
        case "hard_break" -> {
          check(!code);
          plain.append('\n');
        }
        case "screenshot" -> {
          JsonNode index = inline.path("attrs").path("index");
          check(jira && !code && index.isIntegralNumber() && index.canConvertToInt()
              && index.asInt() >= 0 && index.asInt() < images && seenImages.add(index.asInt()));
        }
        case "raw" -> {
          // Jira markup the editor can't hold (a picture already attached, a link): kept, and masked like text.
          check(jira && !code);
          plain.append(raw(inline, false));
        }
        default -> throw invalid();
      }
    }
    length += 1 + plain.length();
    check(length <= 65_001);
    blocks.add(new Block(block, plain.toString(), prefix, indent, inList, separator, suffix));
  }

  /** Mask the whole visible description before a mark or escape can split a credential. */
  private Rendered write(Function<String, Masker.MaskedText> mask) {
    String plain = blocks.stream().map(Block::text).collect(Collectors.joining("\n"));
    Masker.MaskedText safe = mask.apply(plain);
    List<String> clean = blocks.stream().map(Block::text).toList();
    if (safe.outcome().masked()) {
      clean = clean.stream().map(s -> mask.apply(s).text()).toList();
      if (!String.join("\n", clean).equals(safe.text())) {
        // A match crosses blocks (for example, a private key). Only the whole-document result is safe.
        return new Rendered(escape(safe.text()), safe.outcome().fields(), List.of(), true);
      }
    }
    for (int i = 0; i < blocks.size(); i++) {
      Block b = blocks.get(i);
      if (i > 0) {
        String between = b.inList() && blocks.get(i - 1).inList() ? "\n" : "\n\n";
        out.append(b.separator() == null ? between : b.separator());
      }
      out.append(b.prefix());
      if ("raw_block".equals(b.node().path("type").asString())) {
        out.append(clean.get(i));
      } else if ("code_block".equals(b.node().path("type").asString())) {
        codeBlock(clean.get(i), b.indent());
      } else if (!clean.get(i).equals(b.text())) {
        // Offsets inside a replaced token no longer exist. Other blocks keep their marks and images.
        writeMasked(b, clean.get(i), mask);
      } else {
        writeParagraph(b);
      }
      out.append(b.suffix());
    }
    return new Rendered(out.toString(), safe.outcome().fields(), List.copyOf(positions));
  }

  /**
   * A block the masker changed, as plain masked text. Its kept markup and its pictures keep their places when masking
   * each piece between them alone gives the same text, so no masked value runs across them; else the block loses them.
   */
  private void writeMasked(Block block, String masked, Function<String, Masker.MaskedText> mask) {
    record Piece(String kind, String text, int index) {}
    List<Piece> pieces = new ArrayList<>();
    StringBuilder run = new StringBuilder();
    for (JsonNode inline : children(block.node(), false)) {
      switch (inline.path("type").asString()) {
        case "text" -> run.append(inline.path("text").asString());
        case "hard_break" -> run.append('\n');
        default -> {
          pieces.add(new Piece("text", run.toString(), -1));
          run.setLength(0);
          pieces.add("raw".equals(inline.path("type").asString())
              ? new Piece("raw", inline.at("/attrs/wiki").asString(), -1)
              : new Piece("picture", "", inline.at("/attrs/index").asInt()));
        }
      }
    }
    pieces.add(new Piece("text", run.toString(), -1));
    List<String> clean = pieces.stream().map(p -> p.text().isEmpty() ? "" : mask.apply(p.text()).text()).toList();
    if (!String.join("", clean).equals(masked)) {
      out.append(escape(masked).replace("\n", "\n" + block.indent()));
      return;
    }
    for (int i = 0; i < pieces.size(); i++) {
      switch (pieces.get(i).kind()) {
        case "raw" -> out.append(clean.get(i));
        case "picture" -> positions.add(new CreateRequest.ImageAt(out.length(), pieces.get(i).index()));
        default -> out.append(escape(clean.get(i)).replace("\n", "\n" + block.indent()));
      }
    }
  }

  private void writeParagraph(Block block) {
    List<String> active = List.of();
    for (JsonNode inline : children(block.node(), false)) {
      String kind = inline.path("type").asString();
      if (!kind.equals("text")) {
        changeMarks(active, List.of());
        active = List.of();
        if (kind.equals("screenshot")) {
          positions.add(new CreateRequest.ImageAt(out.length(), inline.at("/attrs/index").asInt()));
        } else if (kind.equals("raw")) {
          out.append(inline.at("/attrs/wiki").asString());
        } else {
          out.append(jira ? "\\\\\n" : "  \n").append(block.indent());
        }
        continue;
      }
      String text = inline.path("text").asString();
      // Keep whitespace outside opening and closing marks so both renderers recognize their delimiters.
      int start = 0;
      int end = text.length();
      while (start < end && Character.isWhitespace(text.charAt(start))) start++;
      while (end > start && Character.isWhitespace(text.charAt(end - 1))) end--;
      if (start > 0) {
        changeMarks(active, List.of());
        active = List.of();
        out.append(text, 0, start);
      }
      if (end > start) {
        Set<String> marks = new HashSet<>();
        inline.path("marks").forEach(m -> marks.add(m.path("type").asString()));
        List<String> next = new ArrayList<>(2);
        if (marks.contains("strong")) next.add(jira ? "*" : "**");
        if (marks.contains("em")) next.add(jira ? "_" : "*");
        changeMarks(active, next);
        active = next;
        String middle = text.substring(start, end);
        out.append(marks.contains("code") ? inlineCode(middle) : escape(middle));
      }
      if (end < text.length()) {
        changeMarks(active, List.of());
        active = List.of();
        out.append(text, end, text.length());
      }
    }
    changeMarks(active, List.of());
  }

  /** Adjacent runs can share their outer mark (bold, then bold-and-italic, then bold again). */
  private void changeMarks(List<String> before, List<String> after) {
    int shared = 0;
    while (shared < before.size() && shared < after.size() && before.get(shared).equals(after.get(shared))) shared++;
    for (int i = before.size() - 1; i >= shared; i--) out.append(before.get(i));
    for (int i = shared; i < after.size(); i++) out.append(after.get(i));
  }

  private String escape(String text) {
    StringBuilder escaped = new StringBuilder();
    String punctuation = jira ? "*_-+^~{}[]!|?#" : "\\*`_{}[]()#+-.!|>~";
    for (char c : text.toCharArray()) {
      if (c == '&') escaped.append("&amp;");
      else if (c == '<') escaped.append("&lt;");
      else if (jira && c == '\\') escaped.append("&#92;");
      else {
        if (punctuation.indexOf(c) >= 0) escaped.append('\\');
        escaped.append(c);
      }
    }
    return escaped.toString();
  }

  private String inlineCode(String text) {
    if (jira) {
      // Jira treats closing braces as wiki syntax even within its monospace span.
      return "{{" + text.replace("&", "&amp;").replace("{", "&#123;").replace("}", "&#125;") + "}}";
    }
    String fence = "`".repeat(longestBackticks(text) + 1);
    String pad = text.startsWith("`") || text.endsWith("`") ? " " : "";
    return fence + pad + text + pad + fence;
  }

  private void codeBlock(String text, String indent) {
    // A literal Jira closing macro inside code would end the block and interpret the remainder as wiki.
    String fence;
    if (jira) {
      String lower = text.toLowerCase(java.util.Locale.ROOT);
      fence = lower.contains("{code") ? "{noformat}" : "{code}";
      if (lower.contains(fence)) {
        out.append(escape(text));
        return;
      }
    } else {
      fence = "`".repeat(Math.max(3, longestBackticks(text) + 1));
    }
    out.append(fence).append('\n').append(indent).append(text.replace("\n", "\n" + indent))
        .append('\n').append(indent).append(fence);
  }

  private static int longestBackticks(String text) {
    int run = 0;
    int longest = 0;
    for (int i = 0; i < text.length(); i++) {
      run = text.charAt(i) == '`' ? run + 1 : 0;
      longest = Math.max(longest, run);
    }
    return longest;
  }

  private void count(JsonNode node) {
    check(node.isObject() && ++nodes <= 16_384);
  }

  private static JsonNode children(JsonNode node, boolean required) {
    JsonNode children = node.path("content");
    check((children.isArray() && (!required || !children.isEmpty())) || (!required && children.isMissingNode()));
    return children;
  }

  private static void check(boolean condition) {
    if (!condition) throw invalid();
  }

  private static ProblemException invalid() {
    return ProblemException.unprocessable("Invalid description",
        "Use supported text formatting and add screenshots from the editor. If the description is long, shorten it.",
        "/descriptionDoc");
  }
}
