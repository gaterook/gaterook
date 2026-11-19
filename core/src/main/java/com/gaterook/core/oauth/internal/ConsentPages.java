package com.gaterook.core.oauth.internal;

import com.gaterook.core.platform.BrowserPage;

/**
 * The browser pages of {@code /oauth/authorize} (report 02 §6.7): the waiting page with the code to compare, and the
 * error pages that never redirect (an invalid {@code client_id} or {@code redirect_uri} must not become an open
 * redirect). They are {@link BrowserPage}s: no external resource, the one style and the one script inline and allowed
 * by their SHA-256 in the CSP {@code default-src 'none'; script-src 'sha256-…'; style-src 'sha256-…'; connect-src
 * 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'}. The page decides nothing: the person allows
 * the sign-in in the app, the page only polls {@code /oauth/authorize/status} with its HttpOnly cookie and follows the
 * location it gets once.
 */
final class ConsentPages {

  static final String SCRIPT = """
      (function(){var m=document.querySelector('main[data-rid]');if(!m){return;}var rid=m.getAttribute('data-rid');
      var s=document.getElementById('status');function poll(){fetch('/oauth/authorize/status?rid='+\
      encodeURIComponent(rid),{credentials:'same-origin',cache:'no-store'}).then(function(r){if(r.status!==200){
      s.textContent='This sign-in is no longer waiting. Start it again in your client.';return null;}return r.json();})
      .then(function(j){if(!j){return;}if(j.status==='done'&&j.location){s.textContent='Done. Returning to the app…';
      window.location.replace(j.location);return;}if(j.status==='pending'){setTimeout(poll,2000);}})
      .catch(function(){setTimeout(poll,4000);});}setTimeout(poll,1500);})();""";

  static final String CSP = "default-src 'none'; script-src 'sha256-" + BrowserPage.sha256(SCRIPT) + "'; style-src "
      + BrowserPage.STYLE_SOURCE + "; img-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; "
      + "form-action 'none'";

  private ConsentPages() {}

  /**
   * The page the browser waits on while the person decides in the app. The code and the facts beside it are laid out
   * as the app's sign-in dialog shows them, so the two read alike; the status line is the one the script rewrites.
   *
   * @param client who asks, as the app's dialog names it ({@code OAuthServer.consentName})
   */
  static String waiting(String rid, String code, String client, String redirectHost, String endpoint,
      long secondsLeft) {
    return BrowserPage.titled("Confirm on your computer")
        .attribute("data-rid", rid)
        .tile(new BrowserPage.Tile("brand", "log-in"))
        .heading("Confirm in GateRook on your computer")
        .textHtml(esc(client) + " asks to sign in to endpoint <span class=\"gw-mono\">" + esc(endpoint) + "</span>. "
            + "GateRook shows the same code. Allow it there only if you started this sign-in and the codes match.")
        .html("<dl class=\"gw-kv\">"
            + fact("Code", "", "<span class=\"gw-mono gw-text-h2\" id=\"code\">" + esc(code) + "</span>")
            + fact("Client", "", esc(client))
            + fact("Returns to", " gw-mono", esc(redirectHost))
            + fact("Endpoint", " gw-mono", esc(endpoint)) + "</dl>")
        .html("<p class=\"gw-status gw-status--checking\" id=\"status\" role=\"status\"><span class=\"gw-spinner "
            + "gw-spinner--sm\" aria-hidden=\"true\"></span><span class=\"gw-status__label\">Waiting for you to allow "
            + "it… (" + secondsLeft / 60 + " min left)</span></p>")
        .html("<div class=\"gw-alert gw-alert--warning gw-alert--compact\">"
            + BrowserPage.icon("triangle-alert", "gw-icon gw-alert__icon") + "<div class=\"gw-alert__content\"><p "
            + "class=\"gw-alert__body\">If you didn't start this, deny it in GateRook.</p></div></div>")
        .script(SCRIPT)
        .render();
  }

  /** A refusal shown in the browser, without a redirect: this request can't be signed in to. */
  static String error(String title, String message) {
    return refusal(BrowserPage.Tile.FAILED, title, message);
  }

  /** A refusal shown in the browser, without a redirect, of a request that may come again later. */
  static String later(String title, String message) {
    return refusal(BrowserPage.Tile.ATTENTION, title, message);
  }

  private static String refusal(BrowserPage.Tile tile, String title, String message) {
    return BrowserPage.titled(title).tile(tile).heading(title).text(message)
        .paragraph("Nothing was shared. You can close this tab.").render();
  }

  private static String fact(String key, String valueClass, String valueHtml) {
    return "<div class=\"gw-kv__row\"><dt class=\"gw-kv__key\">" + key + "</dt><dd class=\"gw-kv__value" + valueClass
        + "\">" + valueHtml + "</dd></div>";
  }

  /** Text for HTML: {@code & < > " '} escaped. */
  static String esc(String s) {
    return BrowserPage.esc(s);
  }

  /**
   * A self-declared name made safe to show: control, format (bidi, zero-width) and private-use characters removed,
   * whitespace collapsed, at most {@code max} characters.
   */
  static String plain(String s, int max) {
    if (s == null) {
      return null;
    }
    StringBuilder out = new StringBuilder();
    s.codePoints().forEach(cp -> {
      int type = Character.getType(cp);
      if (type == Character.CONTROL || type == Character.FORMAT || type == Character.PRIVATE_USE
          || type == Character.SURROGATE || type == Character.UNASSIGNED) {
        return;
      }
      out.appendCodePoint(Character.isWhitespace(cp) ? ' ' : cp);
    });
    String t = out.toString().replaceAll(" {2,}", " ").strip();
    return t.length() > max ? t.substring(0, max) : t;
  }
}
