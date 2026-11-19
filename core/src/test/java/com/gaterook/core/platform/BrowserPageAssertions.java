package com.gaterook.core.platform;

import static org.assertj.core.api.Assertions.assertThat;

import java.util.Arrays;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Set;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import java.util.stream.Collectors;

/**
 * What every {@link BrowserPage} must hold, whoever renders it: its CSP allows its one style and its script by the
 * SHA-256 of the exact text the page carries and allows nothing else; it loads nothing; every kit class it uses is in
 * the browser-page stylesheet.
 */
public final class BrowserPageAssertions {

  private static final Pattern STYLE = Pattern.compile("(?s)<style>(.*?)</style>");
  private static final Pattern SCRIPT = Pattern.compile("(?s)<script>(.*?)</script>");
  private static final Pattern CLASS_ATTRIBUTE = Pattern.compile("\\bclass=\"([^\"]*)\"");
  private static final Pattern DEFINED = Pattern.compile("\\.(gw-[A-Za-z0-9_-]+)");

  private BrowserPageAssertions() {}

  /** Checks {@code html} served with {@code csp}; returns the page's style text. */
  public static String assertPage(String html, String csp) {
    String style = assertStyleAllowed(html, csp);
    assertScriptsAllowed(html, csp);
    assertLoadsNothing(html);
    assertKitClasses(html);
    return style;
  }

  /** One {@code <style>}, the shipped stylesheet, allowed by its hash alone; no style attribute (it can't be). */
  public static String assertStyleAllowed(String html, String csp) {
    List<String> styles = all(STYLE, html);
    assertThat(styles).as("one inline style").hasSize(1);
    String style = styles.getFirst();
    assertThat(style).isEqualTo(BrowserPage.STYLE);
    assertThat(directive(csp, "style-src")).as(csp).containsExactly("'sha256-" + BrowserPage.sha256(style) + "'");
    assertThat(markup(html)).as("style attributes need 'unsafe-inline'").doesNotContainPattern("\\sstyle=");
    assertThat(directive(csp, "default-src")).containsExactly("'none'");
    return style;
  }

  /** Each inline script allowed by its hash; a script source is never anything but a hash. */
  public static void assertScriptsAllowed(String html, String csp) {
    List<String> scripts = all(SCRIPT, html);
    assertThat(html.split("<script", -1).length - 1).as("inline scripts only").isEqualTo(scripts.size());
    List<String> allowed = directive(csp, "script-src");
    assertThat(allowed).as(csp).allMatch(s -> s.matches("'sha256-[A-Za-z0-9+/]{43}='"));
    assertThat(allowed).as(csp).containsAll(scripts.stream().map(s -> "'sha256-" + BrowserPage.sha256(s) + "'")
        .toList());
    assertThat(markup(html)).as("event handler attributes need 'unsafe-inline'").doesNotContainPattern("\\son[a-z]+=");
  }

  /** The page without the text of its stylesheet, which names every class and tone it could use. */
  public static String markup(String html) {
    return STYLE.matcher(html).replaceFirst("<style></style>");
  }

  /** No stylesheet, image, font, frame or script from anywhere: links navigate, nothing else has an address. */
  public static void assertLoadsNothing(String html) {
    assertThat(markup(html)).doesNotContain("<link").doesNotContain("<img").doesNotContain("<iframe")
        .doesNotContain("<object").doesNotContain("<embed").doesNotContain("src=").doesNotContain("srcset=");
    assertThat(html).doesNotContain("url(").doesNotContain("@import");
  }

  /** Every gw-* class of the page has a rule in the browser-page stylesheet. */
  public static void assertKitClasses(String html) {
    Set<String> defined = new LinkedHashSet<>(all(DEFINED, BrowserPage.STYLE));
    Set<String> used = all(CLASS_ATTRIBUTE, markup(html)).stream().flatMap(c -> Arrays.stream(c.split("\\s+")))
        .filter(c -> c.startsWith("gw-")).collect(Collectors.toCollection(LinkedHashSet::new));
    assertThat(used).as("the page uses kit classes").isNotEmpty();
    assertThat(defined).as("classes the browser-page stylesheet defines").containsAll(used);
  }

  /** The sources of one CSP directive, empty when the policy doesn't have it. */
  public static List<String> directive(String csp, String name) {
    for (String part : csp.split(";")) {
      List<String> words = Arrays.stream(part.trim().split("\\s+")).filter(w -> !w.isEmpty()).toList();
      if (!words.isEmpty() && words.getFirst().equals(name)) {
        return words.subList(1, words.size());
      }
    }
    return List.of();
  }

  private static List<String> all(Pattern pattern, String text) {
    Matcher m = pattern.matcher(text);
    List<String> out = new java.util.ArrayList<>();
    while (m.find()) {
      out.add(m.group(1));
    }
    return out;
  }
}
