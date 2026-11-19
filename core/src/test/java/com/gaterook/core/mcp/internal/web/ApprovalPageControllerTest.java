package com.gaterook.core.mcp.internal.web;

import static org.assertj.core.api.Assertions.assertThat;

import com.gaterook.core.platform.BrowserPage;
import com.gaterook.core.platform.BrowserPageAssertions;
import java.nio.charset.StandardCharsets;
import org.junit.jupiter.api.Test;
import org.springframework.http.ResponseEntity;

/**
 * The approval page hands over to the app and nothing else: one violet action to the deep link, no action or decision
 * on the page, no script; its CSP allows the one style by the hash of what it sends.
 */
class ApprovalPageControllerTest {

  private final ApprovalPageController controller = new ApprovalPageController();

  @Test
  void thePageOnlyOpensTheAppAndItsStyleIsAllowedByHash() {
    ResponseEntity<byte[]> r = controller.page("ap_3kq7m2x9vt4p");
    assertThat(r.getStatusCode().value()).isEqualTo(200);
    String csp = r.getHeaders().getFirst("Content-Security-Policy");
    assertThat(csp).isEqualTo("default-src 'none'; style-src " + BrowserPage.STYLE_SOURCE + "; frame-ancestors "
        + "'none'; base-uri 'none'; form-action 'none'");
    assertThat(r.getHeaders().getFirst("Referrer-Policy")).isEqualTo("no-referrer");
    assertThat(r.getHeaders().getFirst("X-Content-Type-Options")).isEqualTo("nosniff");
    assertThat(r.getHeaders().getCacheControl()).isEqualTo("no-store");
    String html = new String(r.getBody(), StandardCharsets.UTF_8);
    BrowserPageAssertions.assertPage(html, csp);
    assertThat(BrowserPageAssertions.markup(html)).contains("<title>Approval request · GateRook</title>")
        .contains("<h1 class=\"gw-text-h1\" id=\"title\">Decide in GateRook</h1>")
        .contains("The exact action and the decision are in the GateRook window, never on this page.")
        .contains("If nothing opens, switch to the GateRook window: request <span class=\"gw-mono\">ap_3kq7m2x9vt4p"
            + "</span> is under Approvals.")
        .contains("<footer class=\"gw-card__footer\"><a class=\"gw-btn gw-btn--primary\" "
            + "href=\"gaterook://approvals/ap_3kq7m2x9vt4p\">Open request in GateRook</a></footer>")
        .contains("gw-icon-tile--warning").doesNotContain("gw-btn--approve").doesNotContain("<script")
        .doesNotContain("<form");
  }

  @Test
  void anIdThatIsNoApprovalsGetsNoPage() {
    assertThat(controller.page("ap_3kq7m2x9vt4").getStatusCode().value()).isEqualTo(404);
    assertThat(controller.page("ap_3KQ7M2X9VT4P").getStatusCode().value()).isEqualTo(404);
    assertThat(controller.page("ap_\"><script>1").getStatusCode().value()).isEqualTo(404);
  }
}
