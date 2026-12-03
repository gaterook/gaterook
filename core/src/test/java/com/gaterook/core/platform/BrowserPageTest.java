package com.gaterook.core.platform;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import org.junit.jupiter.api.Test;

/**
 * A page of a browser tab of its own: the stylesheet it carries is the shipped one, follows the system's light, dark
 * and high-contrast settings by itself and loads nothing; the CSP source is the hash of the text the page sends; the
 * mark and icons are inline; whatever a caller passes is escaped.
 */
class BrowserPageTest {

  private static final String CSP = "default-src 'none'; style-src " + BrowserPage.STYLE_SOURCE;

  @Test
  void theStylesheetIsTheShippedOneAndThemesItselfWithoutAScript() throws Exception {
    try (InputStream in = BrowserPage.class.getResourceAsStream("/com/gaterook/core/platform/browser-page/"
        + "gw-browser-page.css")) {
      assertThat(new String(in.readAllBytes(), StandardCharsets.UTF_8)).isEqualTo(BrowserPage.STYLE);
    }
    assertThat(BrowserPage.STYLE)
        .contains("@media (prefers-color-scheme: dark){:root{")
        .contains("@media (prefers-color-scheme: light) and (prefers-contrast: more){:root{")
        .contains("@media (prefers-color-scheme: dark) and (prefers-contrast: more){:root{")
        .doesNotContain("data-theme").doesNotContain("url(").doesNotContain("@import").doesNotContain("@font-face");
    assertThat(BrowserPage.STYLE_SOURCE).matches("'sha256-[A-Za-z0-9+/]{43}='");
  }

  @Test
  void aPageCarriesItsStyleByTheHashItsCspNames() {
    String html = BrowserPage.titled("Signed in to GateRook").tile(BrowserPage.Tile.DONE)
        .heading("Signed in to GateRook").text("You can close this tab and go back to GateRook.").render();
    BrowserPageAssertions.assertPage(html, CSP);
    assertThat(html).startsWith("<!doctype html>\n<html lang=\"en\">")
        .contains("<title>Signed in to GateRook · GateRook</title>")
        .contains("<main class=\"gw-status-screen gw-status-screen--page\" aria-labelledby=\"title\">")
        .contains("<h1 class=\"gw-text-h1\" id=\"title\">Signed in to GateRook</h1>")
        .contains("<p class=\"gw-text-body-read\">You can close this tab and go back to GateRook.</p>")
        .contains("<span class=\"gw-icon-tile gw-icon-tile--lg gw-icon-tile--success\"><svg class=\"gw-icon "
            + "gw-icon--lg\"")
        // The mark: the canonical artwork, decorative beside the name.
        .contains("<span class=\"gw-logo gw-logo--xl\"><svg class=\"gw-logo__mark\" viewBox=\"0 0 64 64\" "
            + "aria-hidden=\"true\"")
        .contains("fill=\"#6C56EE\"").contains("<span class=\"gw-logo__name\">GateRook</span>")
        .doesNotContain("<script").doesNotContain("<footer");
  }

  @Test
  void everyPartOfAPageUsesOnlyTheStylesheetsClasses() {
    String html = BrowserPage.titled("Approval request").attribute("data-rid", "ar_1")
        .tile(new BrowserPage.Tile("warning", "user-check")).heading("Decide in GateRook")
        .textHtml("Text with <span class=\"gw-mono\">a literal</span>.").paragraph("More text.")
        .html("<div class=\"gw-alert gw-alert--warning gw-alert--compact\">"
            + BrowserPage.icon("triangle-alert", "gw-icon gw-alert__icon")
            + "<div class=\"gw-alert__content\"><p class=\"gw-alert__body\">Careful.</p></div></div>")
        .footer("<a class=\"gw-btn gw-btn--primary\" href=\"gaterook://approvals\">Open</a>").render();
    BrowserPageAssertions.assertPage(html, CSP);
    assertThat(html).contains("<main class=\"gw-status-screen gw-status-screen--page\" aria-labelledby=\"title\" "
        + "data-rid=\"ar_1\">").contains("<footer class=\"gw-card__footer\"><a class=\"gw-btn gw-btn--primary\"");
    for (String tone : new String[] {"brand", "success", "warning", "danger"}) {
      assertThat(BrowserPage.STYLE).contains(".gw-icon-tile--" + tone + "{");
    }
    for (String icon : new String[] {"circle-check", "triangle-alert", "circle-alert", "log-in", "user-check"}) {
      assertThat(BrowserPage.icon(icon, "gw-icon")).startsWith("<svg class=\"gw-icon\" ")
          .contains("aria-hidden=\"true\"").endsWith("</svg>");
    }
  }

  @Test
  void whatACallerPassesIsEscaped() {
    String html = BrowserPage.titled("<b>t</b>").tile(BrowserPage.Tile.FAILED).heading("\"h\" & 'h'")
        .text("<script>alert(1)</script>").paragraph("</p><p class=\"x\">").attribute("data-rid", "\"><script>")
        .render();
    BrowserPageAssertions.assertPage(html, CSP);
    assertThat(html).contains("<title>&lt;b&gt;t&lt;/b&gt; · GateRook</title>")
        .contains("&quot;h&quot; &amp; &#39;h&#39;").contains("&lt;script&gt;alert(1)&lt;/script&gt;")
        .contains("&lt;/p&gt;&lt;p class=&quot;x&quot;&gt;").contains("data-rid=\"&quot;&gt;&lt;script&gt;\"");
  }

  @Test
  void aPageRefusesWhatItCannotCarry() {
    assertThatThrownBy(() -> BrowserPage.icon("database", "gw-icon")).isInstanceOf(IllegalArgumentException.class);
    assertThatThrownBy(() -> BrowserPage.titled("x").attribute("onload", "y"))
        .isInstanceOf(IllegalArgumentException.class);
    assertThatThrownBy(() -> BrowserPage.titled("x").script("a</script><script>b"))
        .isInstanceOf(IllegalArgumentException.class);
    assertThatThrownBy(() -> BrowserPage.titled("x").heading("y").render()).isInstanceOf(NullPointerException.class);
  }
}
