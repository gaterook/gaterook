package com.gaterook.core.oauth.internal;

import static org.assertj.core.api.Assertions.assertThat;

import com.gaterook.core.platform.BrowserPage;
import com.gaterook.core.platform.BrowserPageAssertions;
import org.junit.jupiter.api.Test;

/**
 * The browser pages of {@code /oauth/authorize}: the waiting page shows the code and the facts as the app's dialog does
 * and carries the one script that polls; its CSP allows that script and the style by the hashes of what the page sends
 * and nothing else; the refusals say whether the request failed or may come again, and that nothing was shared.
 */
class ConsentPagesTest {

  @Test
  void theWaitingPageCarriesTheCodeTheFactsAndItsScriptByHash() {
    String html = ConsentPages.waiting("ar_3kq7m2x9vt4p", "K7M-4QX", "claude.ai", "claude.ai", "stage-readonly", 300);
    BrowserPageAssertions.assertPage(html, ConsentPages.CSP);
    assertThat(BrowserPageAssertions.directive(ConsentPages.CSP, "script-src"))
        .containsExactly("'sha256-" + BrowserPage.sha256(ConsentPages.SCRIPT) + "'");
    assertThat(BrowserPageAssertions.markup(html))
        .contains("<title>Confirm on your computer · GateRook</title>")
        // What the script reads: the request on <main>, the status line it rewrites.
        .contains("aria-labelledby=\"title\" data-rid=\"ar_3kq7m2x9vt4p\">")
        .contains("<p class=\"gw-status gw-status--checking\" id=\"status\" role=\"status\">")
        .contains("Waiting for you to allow it… (5 min left)</span></p>")
        .contains("<script>" + ConsentPages.SCRIPT + "</script>")
        .contains(">Confirm in GateRook on your computer</h1>")
        .contains("claude.ai asks to sign in to endpoint <span class=\"gw-mono\">stage-readonly</span>.")
        .contains("<dt class=\"gw-kv__key\">Code</dt><dd class=\"gw-kv__value\"><span class=\"gw-mono gw-text-h2\" "
            + "id=\"code\">K7M-4QX</span></dd>")
        .contains("<dt class=\"gw-kv__key\">Returns to</dt><dd class=\"gw-kv__value gw-mono\">claude.ai</dd>")
        .contains("<dt class=\"gw-kv__key\">Endpoint</dt><dd class=\"gw-kv__value gw-mono\">stage-readonly</dd>")
        .contains("If you didn't start this, deny it in GateRook.")
        .contains("gw-icon-tile--brand").doesNotContain("<form");
    assertThat(ConsentPages.CSP).contains("connect-src 'self'").contains("frame-ancestors 'none'")
        .contains("form-action 'none'").contains("base-uri 'none'");
  }

  @Test
  void whatAClientSaysAboutItselfIsEscaped() {
    String html = ConsentPages.waiting("ar_1", "K7M-4QX", "<img alt=x>", "evil\"host", "<b>dev</b>", 300);
    BrowserPageAssertions.assertPage(html, ConsentPages.CSP);
    assertThat(BrowserPageAssertions.markup(html)).contains("&lt;img alt=x&gt; asks to sign in")
        .contains("evil&quot;host").contains("&lt;b&gt;dev&lt;/b&gt;").doesNotContain("<img")
        .doesNotContain("<b>dev");
  }

  @Test
  void aRefusalSaysWhetherItFailedOrMayComeAgain() {
    String failed = ConsentPages.error("This sign-in can't continue", "The redirect URI isn't one claude.ai "
        + "registered.");
    BrowserPageAssertions.assertPage(failed, ConsentPages.CSP);
    assertThat(BrowserPageAssertions.markup(failed)).contains("gw-icon-tile--danger")
        .contains(">This sign-in can&#39;t continue</h1>")
        .contains("<p class=\"gw-text-body-read\">Nothing was shared. You can close this tab.</p>")
        .doesNotContain("<script");
    String later = ConsentPages.later("A sign-in from this browser is still waiting", "Answer it in GateRook — deny "
        + "it if you didn't start it — or wait a few minutes, then start again.");
    BrowserPageAssertions.assertPage(later, ConsentPages.CSP);
    assertThat(BrowserPageAssertions.markup(later)).contains("gw-icon-tile--warning")
        .contains("Nothing was shared. You can close this tab.").contains("deny it if you didn&#39;t start it");
  }
}
