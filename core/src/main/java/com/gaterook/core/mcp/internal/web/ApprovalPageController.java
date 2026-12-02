package com.gaterook.core.mcp.internal.web;

import com.gaterook.core.platform.BrowserPage;
import java.nio.charset.StandardCharsets;
import java.util.regex.Pattern;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;

/**
 * {@code GET /approvals/{id}} on the local listener only (ARCHITECTURE.md §6 approvals, §9 "Approval cannot be
 * forged through the protocol"): the page an MRTR URL elicitation opens. It only hands over to the app
 * ({@code gaterook://approvals/<id>}); it shows no action, takes no decision and doesn't even say whether the request
 * exists — the same page for every well-formed id. A {@link BrowserPage}: no script, no frame, nothing loaded; its
 * one inline style is allowed by its SHA-256.
 */
@RestController
class ApprovalPageController {

  private static final Pattern ID = Pattern.compile("ap_[a-z0-9]{12}");

  static final String CSP = "default-src 'none'; style-src " + BrowserPage.STYLE_SOURCE + "; frame-ancestors 'none'; "
      + "base-uri 'none'; form-action 'none'";

  @GetMapping("/approvals/{id}")
  ResponseEntity<byte[]> page(@PathVariable String id) {
    if (!ID.matcher(id).matches()) {
      return ResponseEntity.status(HttpStatus.NOT_FOUND).build();
    }
    String link = "gaterook://approvals/" + id;
    String html = BrowserPage.titled("Approval request")
        .tile(new BrowserPage.Tile("warning", "user-check"))
        .heading("Decide in GateRook")
        .text("An agent asked for an action that needs your approval. The exact action and the decision are in the "
            + "GateRook window, never on this page.")
        // The id is a literal in the text: a button's label stays short enough for a narrow window.
        .html("<p class=\"gw-text-body-read\">If nothing opens, switch to the GateRook window: request <span "
            + "class=\"gw-mono\">" + BrowserPage.esc(id) + "</span> is under Approvals.</p>")
        .footer("<a class=\"gw-btn gw-btn--primary\" href=\"" + BrowserPage.esc(link) + "\">Open request in "
            + "GateRook</a>")
        .render();
    return ResponseEntity.ok()
        .contentType(new MediaType("text", "html", StandardCharsets.UTF_8))
        .header("Content-Security-Policy", CSP)
        .header("X-Content-Type-Options", "nosniff")
        .header("Referrer-Policy", "no-referrer")
        .header(HttpHeaders.CACHE_CONTROL, "no-store")
        .body(html.getBytes(StandardCharsets.UTF_8));
  }
}
