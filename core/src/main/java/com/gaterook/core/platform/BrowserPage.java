package com.gaterook.core.platform;

import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.Base64;
import java.util.LinkedHashMap;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;

/**
 * A page GateRook shows in a browser tab of its own: the end of a sign-in on its one-time listener
 * ({@link LoopbackCallback}), an AI app's OAuth sign-in waiting for the desktop app and its refusals, the hand-over of
 * an approval request. It is the interface's status screen on the tab's canvas: the logo, then one card with a tile,
 * the title (the page's {@code h1}), its text, and whatever else the page has to say.
 *
 * <p>These pages are served without the application's assets and under a CSP of {@code default-src 'none'}, so each
 * carries everything inline: {@link #STYLE}, allowed by its SHA-256 ({@link #STYLE_SOURCE}), and the GateRook mark and
 * its icons as inline SVG. No font, image or script loads from anywhere. A page's own script is the caller's, and so
 * is its hash. Light and dark follow {@code prefers-color-scheme}, high contrast {@code prefers-contrast: more}.
 *
 * <p>{@code browser-page/gw-browser-page.css} and {@code browser-page/gw-browser-page-svg.json} next to this class are
 * a compiled, read-only copy of the interface's design system, like {@code assets/gw-kit.css}. They hold only the
 * classes and icons these pages use, so a page uses nothing else ({@code BrowserPageTest}).
 */
public final class BrowserPage {

  /** The tile beside the title: a tone of the interface's status vocabulary and the Lucide icon in it. */
  public record Tile(String tone, String icon) {

    /** It worked. */
    public static final Tile DONE = new Tile("success", "circle-check");
    /** Nothing failed, but this isn't it: wait, or start again. */
    public static final Tile ATTENTION = new Tile("warning", "triangle-alert");
    /** It didn't work. */
    public static final Tile FAILED = new Tile("danger", "circle-alert");

    public Tile {
      Objects.requireNonNull(tone, "tone");
      Objects.requireNonNull(icon, "icon");
    }
  }

  private static final String ROOT = "/com/gaterook/core/platform/browser-page/";

  /** The stylesheet, exactly as every page sends it inside its {@code <style>}. */
  public static final String STYLE = load("gw-browser-page.css");

  /** {@link #STYLE} as a CSP source: {@code 'sha256-…'} of the text between {@code <style>} and {@code </style>}. */
  public static final String STYLE_SOURCE = "'sha256-" + sha256(STYLE) + "'";

  private static final String MARK;
  private static final Map<String, String> ICONS;

  static {
    if (STYLE.toLowerCase(Locale.ROOT).contains("</style")) {
      throw new IllegalStateException("The browser-page stylesheet contains </style");
    }
    JsonNode svg = JsonMapper.builder().build().readTree(load("gw-browser-page-svg.json"));
    MARK = svgPart(svg.path("mark").asString(""));
    Map<String, String> icons = new LinkedHashMap<>();
    for (Map.Entry<String, JsonNode> e : svg.path("icons").properties()) {
      icons.put(e.getKey(), svgPart(e.getValue().asString("")));
    }
    ICONS = Map.copyOf(icons);
  }

  private final String title;
  private final StringBuilder attributes = new StringBuilder();
  private final StringBuilder body = new StringBuilder();
  private Tile tile;
  private String heading;
  private String text;
  private String footer;
  private String script;

  private BrowserPage(String title) {
    this.title = Objects.requireNonNull(title, "title");
  }

  /** A page whose document title is {@code title · GateRook}. */
  public static BrowserPage titled(String title) {
    return new BrowserPage(title);
  }

  /** The tile beside the heading. */
  public BrowserPage tile(Tile tile) {
    this.tile = Objects.requireNonNull(tile, "tile");
    return this;
  }

  /** The card's title, the page's {@code h1}. */
  public BrowserPage heading(String heading) {
    this.heading = Objects.requireNonNull(heading, "heading");
    return this;
  }

  /** The reading text under the heading. */
  public BrowserPage text(String text) {
    this.text = esc(text);
    return this;
  }

  /** The reading text under the heading, as HTML whose every variable part the caller escaped. */
  public BrowserPage textHtml(String html) {
    this.text = Objects.requireNonNull(html, "html");
    return this;
  }

  /** A paragraph of reading text in the card, after what came before. */
  public BrowserPage paragraph(String text) {
    body.append("<p class=\"gw-text-body-read\">").append(esc(text)).append("</p>\n");
    return this;
  }

  /** Markup in the card, after what came before; the caller escaped every variable part. */
  public BrowserPage html(String html) {
    body.append(Objects.requireNonNull(html, "html")).append('\n');
    return this;
  }

  /** The card's footer: its one action, as markup whose every variable part the caller escaped. */
  public BrowserPage footer(String html) {
    this.footer = Objects.requireNonNull(html, "html");
    return this;
  }

  /** A {@code data-*} attribute of the page's {@code <main>}: a value its script reads. */
  public BrowserPage attribute(String name, String value) {
    if (!name.matches("data-[a-z][a-z0-9-]*")) {
      throw new IllegalArgumentException("Only a data-* attribute: " + name);
    }
    attributes.append(' ').append(name).append("=\"").append(esc(value)).append('"');
    return this;
  }

  /** The page's one inline script. The page's CSP must allow it by its own hash ({@link #sha256}). */
  public BrowserPage script(String script) {
    if (script.toLowerCase(Locale.ROOT).contains("</script")) {
      throw new IllegalArgumentException("The script contains </script");
    }
    this.script = script;
    return this;
  }

  /** The whole document. */
  public String render() {
    Objects.requireNonNull(tile, "tile");
    Objects.requireNonNull(heading, "heading");
    StringBuilder h = new StringBuilder(STYLE.length() + 4096);
    h.append("<!doctype html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\">\n")
        .append("<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n")
        .append("<meta name=\"color-scheme\" content=\"light dark\">\n")
        .append("<meta name=\"referrer\" content=\"no-referrer\">\n")
        .append("<title>").append(esc(title)).append(" · GateRook</title>\n")
        .append("<style>").append(STYLE).append("</style>\n")
        .append("</head>\n<body>\n")
        .append("<main class=\"gw-status-screen gw-status-screen--page\" aria-labelledby=\"title\"").append(attributes)
        .append(">\n<div class=\"gw-status-screen__column\">\n")
        .append("<span class=\"gw-logo gw-logo--xl\">").append(withClass(MARK, "gw-logo__mark"))
        .append("<span class=\"gw-logo__name\">GateRook</span></span>\n")
        .append("<section class=\"gw-card gw-status-screen__card\" aria-labelledby=\"title\">\n")
        .append("<div class=\"gw-card__body gw-status-screen__body\">\n")
        .append("<div class=\"gw-status-screen__intro\"><span class=\"gw-icon-tile gw-icon-tile--lg gw-icon-tile--")
        .append(esc(tile.tone())).append("\">").append(icon(tile.icon(), "gw-icon gw-icon--lg")).append("</span>")
        .append("<div class=\"gw-status-screen__text\"><h1 class=\"gw-text-h1\" id=\"title\">").append(esc(heading))
        .append("</h1>");
    if (text != null) {
      h.append("<p class=\"gw-text-body-read\">").append(text).append("</p>");
    }
    h.append("</div></div>\n").append(body).append("</div>\n");
    if (footer != null) {
      h.append("<footer class=\"gw-card__footer\">").append(footer).append("</footer>\n");
    }
    h.append("</section>\n</div>\n</main>\n");
    if (script != null) {
      h.append("<script>").append(script).append("</script>\n");
    }
    return h.append("</body>\n</html>\n").toString();
  }

  /** A Lucide icon of these pages as inline SVG with the kit's {@code classes}; decorative (aria-hidden). */
  public static String icon(String name, String classes) {
    String svg = ICONS.get(name);
    if (svg == null) {
      throw new IllegalArgumentException("The browser pages have no icon " + name);
    }
    return withClass(svg, classes);
  }

  /** Text for HTML: {@code & < > " '} escaped. */
  public static String esc(String s) {
    if (s == null) {
      return "";
    }
    StringBuilder out = new StringBuilder(s.length());
    for (char c : s.toCharArray()) {
      switch (c) {
        case '&' -> out.append("&amp;");
        case '<' -> out.append("&lt;");
        case '>' -> out.append("&gt;");
        case '"' -> out.append("&quot;");
        case '\'' -> out.append("&#39;");
        default -> out.append(c);
      }
    }
    return out.toString();
  }

  /** The base64 SHA-256 of {@code inline}'s UTF-8 bytes: what a CSP hash source names after {@code sha256-}. */
  public static String sha256(String inline) {
    try {
      return Base64.getEncoder().encodeToString(MessageDigest.getInstance("SHA-256")
          .digest(inline.getBytes(StandardCharsets.UTF_8)));
    } catch (NoSuchAlgorithmException e) {
      throw new IllegalStateException(e);
    }
  }

  private static String withClass(String svg, String classes) {
    return "<svg class=\"" + esc(classes) + "\"" + svg.substring("<svg".length());
  }

  private static String svgPart(String markup) {
    if (!markup.startsWith("<svg ") || !markup.endsWith("</svg>") || markup.contains(" class=")) {
      throw new IllegalStateException("Not an inline SVG part of the browser pages: " + markup);
    }
    return markup;
  }

  /**
   * A resource of {@code browser-page/}, with line ends as an HTML parser reads them: a browser hashes an inline
   * style after turning CR LF and CR into LF, so the hash here must be of that text.
   */
  private static String load(String file) {
    try (InputStream in = BrowserPage.class.getResourceAsStream(ROOT + file)) {
      if (in == null) {
        throw new IllegalStateException("Missing browser-page resource: " + file);
      }
      return new String(in.readAllBytes(), StandardCharsets.UTF_8).replace("\r\n", "\n").replace('\r', '\n');
    } catch (IOException e) {
      throw new IllegalStateException("Could not read browser-page resource: " + file, e);
    }
  }
}
