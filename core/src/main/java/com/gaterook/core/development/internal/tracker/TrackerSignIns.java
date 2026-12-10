package com.gaterook.core.development.internal.tracker;

import com.gaterook.core.development.ConnectForm;
import com.gaterook.core.development.ConnectionView;
import com.gaterook.core.development.SignInView;
import com.gaterook.core.development.internal.persistence.TrackerConnectionEntity;
import com.gaterook.core.development.internal.tracker.TrackerException.Kind;
import com.gaterook.core.platform.EventBus;
import com.gaterook.core.platform.Ids;
import com.gaterook.core.platform.LoopbackCallback;
import com.gaterook.core.platform.ProblemException;
import com.gaterook.core.platform.SecretFingerprints;
import java.io.IOException;
import java.net.URI;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.security.SecureRandom;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Base64;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.stream.Collectors;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.DisposableBean;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;

/**
 * Connecting a tracker by signing in in the browser: "Sign in with Atlassian" for Jira Cloud and "Sign in with
 * GitHub" for github.com, in the person's own browser with a loopback redirect (RFC 8252). A sign-in listens once for
 * the redirect ({@link LoopbackCallback}): Atlassian's at the port its app registered, GitHub's at any free port and
 * proven with PKCE (S256). The renderer names a sign-in by its id only: Electron main asks
 * {@code /internal/development-sign-ins/{id}/authorization} for the page and opens it, so no page sees the state, the
 * code or a token. The code goes to GateRook's sign-in service with the redirect ({@link SignInBroker}), and the
 * tokens it hands back are tried on the tracker before anything is stored.
 *
 * <p>An Atlassian account can allow GateRook on several Jira sites: a sign-in connects one, which the person chooses
 * when there are several. Signing in again keeps a connection only for the same account and site. One sign-in runs at
 * a time, so a new one cancels the one under way and frees Atlassian's port. A sign-in ends after ten minutes.
 */
public class TrackerSignIns implements DisposableBean {

  static final String EVENT = "development.sign-in";

  private static final Logger log = LoggerFactory.getLogger(TrackerSignIns.class);
  private static final Duration LIFETIME = Duration.ofMinutes(10);
  private static final int MAX_SITES = 50;
  private static final String EXPIRED = "The sign-in took too long. Start a new one.";
  private static final Base64.Encoder B64 = Base64.getUrlEncoder().withoutPadding();

  private final OAuthApps apps;
  private final SignInBroker broker;
  private final SignInTokens tokens;
  private final TrackerConnections connections;
  private final TrackerRegistry registry;
  private final TrackerHttp http;
  private final EventBus events;
  private final Clock clock;
  private final JsonMapper json;
  private final SecureRandom random = new SecureRandom();
  private final Map<String, Flow> flows = new ConcurrentHashMap<>();

  TrackerSignIns(OAuthApps apps, SignInBroker broker, SignInTokens tokens, TrackerConnections connections,
      TrackerRegistry registry, TrackerHttp http, EventBus events, Clock clock, JsonMapper json) {
    this.apps = apps;
    this.broker = broker;
    this.tokens = tokens;
    this.connections = connections;
    this.registry = registry;
    this.http = http;
    this.events = events;
    this.clock = clock;
    this.json = json;
  }

  /** The connect form of {@code tracker} with the sign-in it offers, if any. */
  public ConnectForm connectForm(IssueTracker tracker) {
    return tracker.connectForm().withSignIn(apps.signIn(tracker.kind()));
  }

  /** Starts a sign-in that connects a new tracker of {@code kind}. */
  public SignInView start(String kind) {
    OAuthApps.App app = apps.app(kind);
    if (app == null || registry.all().stream().noneMatch(t -> t.kind().equals(kind))) {
      throw ProblemException.unprocessable("No sign-in", "This ticket system connects with a token.", "/kind");
    }
    return open(app, null);
  }

  /**
   * Starts a sign-in again for connection {@code id}, which keeps it for the same account and site; for a Jira Cloud
   * site connected with an API token, the sign-in takes the token's place.
   */
  public SignInView again(String id) {
    TrackerConnections.SignInTarget target = connections.signInTarget(id);
    OAuthApps.App app = apps.app(target.kind());
    if (app == null) {
      throw ProblemException.conflict("No sign-in", "This ticket system connects with a token.");
    }
    return open(app, target);
  }

  public SignInView view(String flowId) {
    sweep();
    return flow(flowId).view();
  }

  /** The page Electron main opens for {@code flowId}; never shown to a page. */
  public String authorizationUrl(String flowId) {
    sweep();
    Flow f = flow(flowId);
    if (!f.phase.equals("waiting")) {
      throw ProblemException.conflict("Sign-in over", "This sign-in is " + f.phase + ". Start a new one.");
    }
    return f.authorizationUrl.toString();
  }

  /** Connects the site the person chose among those a sign-in listed. */
  public SignInView chooseSite(String flowId, String cloudId) {
    sweep();
    Flow f = flow(flowId);
    SignInView.Site site;
    SignInBroker.Issued issued;
    synchronized (f) {
      if (!f.phase.equals("choose-site") || f.finishing) {
        throw ProblemException.conflict("No site to choose", "This sign-in isn't waiting for a site. Start a new one.");
      }
      site = f.sites.stream().filter(s -> s.cloudId().equals(cloudId)).findFirst()
          .orElseThrow(() -> ProblemException.unprocessable("Unknown site", "Choose one of the sites listed.",
              "/cloudId"));
      issued = f.issued;
      f.finishing = true;
    }
    String failure = null;
    ConnectionView made = null;
    try {
      made = finish(f, issued, site);
    } catch (RuntimeException e) {
      failure = failure(f.app, e);
    }
    synchronized (f) {
      f.finishing = false;
      if (failure != null) {
        f.fail(failure);
      } else {
        f.done(made);
      }
      return f.view();
    }
  }

  public void cancel(String flowId) {
    Flow f = flowId == null ? null : flows.get(flowId);
    if (f != null) {
      f.end("cancelled", null);
    }
  }

  @Override
  public void destroy() {
    flows.values().forEach(f -> f.end("cancelled", "GateRook stopped."));
    flows.clear();
  }

  // ── A sign-in ───────────────────────────────────────────────────────────────────────────────────────────────

  private SignInView open(OAuthApps.App app, TrackerConnections.SignInTarget target) {
    sweep();
    flows.values().forEach(f -> f.end("cancelled", "Another sign-in was started."));
    String state = B64.encodeToString(randomBytes(32));
    String verifier = app.pkce() ? B64.encodeToString(randomBytes(32)) : null;
    Flow flow = new Flow(Ids.next("dsi_"), app, target, state, verifier);
    try {
      flow.callback = LoopbackCallback.open(app.callbackHost(), app.callbackPort(), OAuthApps.CALLBACK_PATH,
          flow::handle);
    } catch (IOException e) {
      throw app.callbackPort() == 0
          ? ProblemException.conflict("No free port", "GateRook couldn't listen for the sign-in on this computer. "
              + "Try again, or connect with " + app.tokenWord() + ".")
          : ProblemException.conflict("Port " + app.callbackPort() + " in use", "Signing in with " + app.name()
              + " needs port " + app.callbackPort() + " of this computer, and another program is using it. Close "
              + "that program and try again, or connect with " + app.tokenWord() + ".");
    }
    Map<String, String> q = new LinkedHashMap<>();
    q.put("client_id", app.clientId());
    q.put("redirect_uri", flow.callback.redirectUri().toString());
    q.put("scope", app.scopes());
    q.put("state", state);
    q.putAll(app.extra());
    if (verifier != null) {
      q.put("code_challenge", challenge(verifier));
      q.put("code_challenge_method", "S256");
    }
    flow.authorizationUrl = URI.create(app.authorize() + "?" + q.entrySet().stream()
        .map(e -> encode(e.getKey()) + "=" + encode(e.getValue())).collect(Collectors.joining("&")));
    flows.put(flow.id, flow);
    // The listener closes when the sign-in's time is up, whether or not anyone asks about it again.
    Thread.ofVirtual().name("tracker-sign-in-" + flow.id).start(() -> {
      try {
        Thread.sleep(LIFETIME);
      } catch (InterruptedException e) {
        Thread.currentThread().interrupt();
      }
      flow.end("failed", EXPIRED);
    });
    return flow.view();
  }

  /** Tries the tokens on the tracker as the account they belong to, then stores the connection or its new sign-in. */
  private ConnectionView finish(Flow f, SignInBroker.Issued issued, SignInView.Site site) {
    String id = f.target != null ? f.target.id() : Ids.next(TrackerConnectionEntity.ID_PREFIX);
    String baseUrl = site != null ? site.url() : f.app.api();
    IssueTracker.Identity who = identify(id, f.app, issued, site);
    f.accountName = who.name();
    SignInTokens.Bundle bundle = tokens.bundle(issued);
    String cloudId = site == null ? null : site.cloudId();
    return f.target == null
        ? connections.connectSignedIn(id, f.app.kind(), baseUrl, cloudId, site != null ? site.name() : who.accountId(),
            who, bundle)
        : connections.signedInAgain(f.target, cloudId, who, bundle);
  }

  /** Who the tokens belong to, as the tracker says: through {@code site} for Jira Cloud. */
  private IssueTracker.Identity identify(String linkId, OAuthApps.App app, SignInBroker.Issued issued,
      SignInView.Site site) {
    String baseUrl = site != null ? site.url() : app.api();
    String apiUrl = site != null ? apps.jiraApi(site.cloudId()) : app.api();
    char[] access = issued.accessToken().toCharArray();
    try {
      return registry.get(app.kind()).connect(new Link(linkId, "sign-in", baseUrl, apiUrl, "cloud", null, Map.of(),
          false, true, Credential.of(access)));
    } finally {
      Credential.wipe(access);
      http.evict(linkId);
    }
  }

  /** The Jira Cloud sites the account allowed GateRook on, as Atlassian lists them for the token. */
  private List<SignInView.Site> sites(Flow f, SignInBroker.Issued issued) {
    char[] access = issued.accessToken().toCharArray();
    Link link = new Link(f.id, "sign-in", apps.sites().toString(), apps.sites().toString(), "cloud", null, Map.of(),
        false, true, Credential.of(access));
    Credential.wipe(access);
    JsonNode list;
    try {
      list = http.tree(http.require(http.signed(link, new TrackerHttp.Request("GET", apps.sites(),
          Map.of("Accept", "application/json"), null), t -> "Bearer " + new String(t), false),
          "list the Jira sites your account allowed"));
    } finally {
      http.evict(f.id);
    }
    if (!list.isArray()) {
      throw new TrackerException(Kind.INVALID, "Atlassian's list of your Jira sites isn't valid. Try again.");
    }
    List<SignInView.Site> out = new ArrayList<>();
    Set<String> seen = new HashSet<>();
    for (JsonNode s : list) {
      String cloudId = s.path("id").asString("");
      boolean jira = false;
      for (JsonNode scope : s.path("scopes")) {
        jira |= "read:jira-work".equals(scope.asString(""));
      }
      if (!jira || !OAuthApps.cloudId(cloudId) || !seen.add(cloudId)) {
        continue;
      }
      String url;
      try {
        url = TrackerUrls.normalize(s.path("url").asString(""), http.loopbackAllowed());
      } catch (TrackerException e) {
        continue;
      }
      String name = TrackerHttp.clean(s.path("name").asString(""));
      out.add(new SignInView.Site(cloudId, name.isEmpty() || name.length() > 128 ? URI.create(url).getHost() : name,
          url));
      if (out.size() == MAX_SITES) {
        break;
      }
    }
    return out;
  }

  /**
   * Why a sign-in again can't use its connection's site, as what to do. Atlassian signs in with the account the browser
   * is signed in to, which may be another one than the connection's: a site the sign-in reached says who it was.
   */
  private String notItsSite(String flowId, OAuthApps.App app, TrackerConnections.SignInTarget target,
      List<SignInView.Site> listed, SignInBroker.Issued issued) {
    String host = URI.create(target.baseUrl()).getHost();
    String whose = target.whose() != null ? target.whose() : "this connection's account";
    if (listed.isEmpty()) {
      return "The Atlassian account you signed in with has allowed GateRook on no Jira site. Make sure your browser "
          + "is signed in to Atlassian as " + whose + ", then sign in again and choose " + host + ".";
    }
    String allowed = hosts(listed);
    String accountId;
    try {
      accountId = identify(flowId, app, issued, listed.get(0)).accountId();
    } catch (RuntimeException e) {
      accountId = null;
    }
    if (accountId == null || target.accountId() == null) {
      return "The Atlassian account you signed in with has allowed GateRook on " + allowed + ", not on " + host
          + ". Make sure your browser is signed in to Atlassian as " + whose + ", then sign in again and choose "
          + host + ".";
    }
    if (!accountId.equals(target.accountId())) {
      return "You signed in to Atlassian as another account than " + whose + ": it has allowed GateRook on "
          + allowed + ", not on " + host + ". In your browser, switch Atlassian to " + whose + ", then sign in "
          + "again and choose " + host + ".";
    }
    return "Your Atlassian account has allowed GateRook on " + allowed + ", not on " + host + ". Sign in again and "
        + "choose " + host + " on Atlassian's page; if it isn't offered there, your account can't use that site.";
  }

  /** The hosts of the sites a sign-in reached, for a message: three at most, then how many more. */
  private static String hosts(List<SignInView.Site> sites) {
    List<String> named = sites.stream().map(s -> URI.create(s.url()).getHost()).distinct().toList();
    List<String> shown = named.subList(0, Math.min(3, named.size()));
    int more = named.size() - shown.size();
    if (more > 0) {
      return String.join(", ", shown) + " and " + more + " more " + (more == 1 ? "site" : "sites");
    }
    return shown.size() == 1 ? shown.getFirst()
        : String.join(", ", shown.subList(0, shown.size() - 1)) + " and " + shown.getLast();
  }

  /** What the person reads when a sign-in fails: the service's refusal in GateRook's words, or the tracker's. */
  private String failure(OAuthApps.App app, RuntimeException e) {
    if (e instanceof SignInBroker.Failure f) {
      return switch (f.kind()) {
        case GRANT -> "Sign-in didn't complete. Try again.";
        case UNAVAILABLE -> "Couldn't reach GateRook's sign-in service at " + apps.serviceHost() + ". Try again in "
            + "a moment, or connect with " + app.tokenWord() + ".";
        case BUSY -> SignInTokens.busy(apps, app);
        case BUG -> "GateRook couldn't finish the sign-in. Try again, or connect with " + app.tokenWord() + ".";
      };
    }
    if (e instanceof TrackerException || e instanceof ProblemException) {
      return e.getMessage();
    }
    log.warn("A sign-in with {} failed: {}", app.name(), e.getClass().getSimpleName());
    return "GateRook couldn't finish the sign-in. Try again, or connect with " + app.tokenWord() + ".";
  }

  private final class Flow {
    final String id;
    final OAuthApps.App app;
    /** The connection a sign-in again is for, or {@code null} for a new one. */
    final TrackerConnections.SignInTarget target;
    final String state;
    /** GitHub's PKCE verifier; only in memory, only for this sign-in. */
    final String verifier;
    final Instant expiresAt;
    LoopbackCallback callback;
    URI authorizationUrl;
    volatile String phase = "waiting";
    /** A callback or a choice of site is finishing the sign-in outside the monitor. */
    boolean finishing;
    volatile String error;
    volatile List<SignInView.Site> sites = List.of();
    volatile ConnectionView connection;
    /** The name the tracker gives the account that signed in; shown only while choosing a site and once done. */
    volatile String accountName;
    /** The tokens of a sign-in that waits for its site; dropped when it ends. */
    SignInBroker.Issued issued;

    Flow(String id, OAuthApps.App app, TrackerConnections.SignInTarget target, String state, String verifier) {
      this.id = id;
      this.app = app;
      this.target = target;
      this.state = state;
      this.verifier = verifier;
      this.expiresAt = clock.instant().plus(LIFETIME);
    }

    SignInView view() {
      boolean signedIn = phase.equals("choose-site") || phase.equals("done");
      return new SignInView(id, app.kind(), phase, phase.equals("choose-site") ? sites : List.of(), connection,
          error, signedIn ? accountName : null);
    }

    /** Ends a sign-in that is waiting, for the browser or for its site; one that is finishing is left to finish. */
    synchronized void end(String phase, String error) {
      if ((this.phase.equals("waiting") || this.phase.equals("choose-site")) && !finishing) {
        this.phase = phase;
        this.error = error;
        issued = null;
        callback.close();
        publish(this);
      }
    }

    /** The browser came back: the monitor decides that this callback finishes the sign-in; the network runs outside. */
    LoopbackCallback.Page handle(Map<String, String> query) {
      String code;
      synchronized (this) {
        if (!phase.equals("waiting") || finishing) {
          return new LoopbackCallback.Page(400, "Sign-in over", "This sign-in has ended already. Go back to "
              + "GateRook.", true, LoopbackCallback.Tone.ATTENTION);
        }
        String got = query.getOrDefault("state", "");
        if (!MessageDigest.isEqual(got.getBytes(StandardCharsets.UTF_8), state.getBytes(StandardCharsets.UTF_8))) {
          return new LoopbackCallback.Page(400, "Not this sign-in", "This isn't the sign-in GateRook is waiting "
              + "for. Go back to GateRook and try again.", false);
        }
        String refused = query.get("error");
        if (refused != null) {
          fail("access_denied".equals(refused) ? "You didn't allow GateRook to connect."
              : app.name() + " refused the sign-in (" + TrackerHttp.clean(refused.length() > 40
                  ? refused.substring(0, 40) : refused) + ").");
          return failedPage();
        }
        code = query.get("code");
        if (code == null || code.isEmpty()) {
          fail("The browser came back without a sign-in. Try again.");
          return failedPage();
        }
        // From here this callback owns the sign-in: a second callback, a cancel or the expiry no longer end it.
        finishing = true;
      }
      String failure = null;
      List<SignInView.Site> choose = null;
      SignInBroker.Issued got = null;
      ConnectionView made = null;
      try {
        got = broker.exchange(app, code, callback.redirectUri(), verifier);
        SecretFingerprints.process().learnReplacing("tracker-sign-in:" + id, 4, got.accessToken(),
            got.refreshToken() == null ? "" : got.refreshToken());
        SignInView.Site site = null;
        if (app.kind().equals("jira")) {
          List<SignInView.Site> listed = sites(this, got);
          if (target != null) {
            // A connection that used a token has no site id yet: its site is the one at its address.
            site = listed.stream().filter(s -> target.cloudId() != null ? s.cloudId().equals(target.cloudId())
                : TrackerConnections.sameSite(s.url(), target.baseUrl())).findFirst().orElse(null);
            if (site == null) {
              throw new TrackerException(Kind.REJECTED, notItsSite(id, app, target, listed, got));
            }
          } else if (listed.isEmpty()) {
            throw new TrackerException(Kind.REJECTED, "Your Atlassian account allowed GateRook on no Jira Cloud "
                + "site. Sign in again and choose a site, or connect with an API token.");
          } else if (listed.size() == 1) {
            site = listed.get(0);
          } else {
            choose = listed;
            // Who signed in, for the choice. Atlassian's own profile needs a scope GateRook doesn't ask for, so the
            // first site listed says; without an answer the choice is shown without a name.
            try {
              accountName = identify(id, app, got, listed.get(0)).name();
            } catch (RuntimeException e) {
              accountName = null;
            }
          }
        }
        if (choose == null) {
          made = finish(this, got, site);
        }
      } catch (RuntimeException e) {
        failure = failure(app, e);
      }
      synchronized (this) {
        finishing = false;
        if (failure != null) {
          fail(failure);
          return failedPage();
        }
        if (choose != null) {
          phase = "choose-site";
          sites = List.copyOf(choose);
          issued = got;
          publish(this);
          return new LoopbackCallback.Page(200, "Choose a site", "Go back to GateRook and choose the Jira site to "
              + "connect.", true);
        }
        done(made);
        return new LoopbackCallback.Page(200, "Connected", "You can close this tab and go back to GateRook.", true);
      }
    }

    private void done(ConnectionView made) {
      phase = "done";
      connection = made;
      error = null;
      issued = null;
      sites = List.of();
      publish(this);
    }

    private void fail(String text) {
      phase = "failed";
      error = text;
      issued = null;
      sites = List.of();
      publish(this);
    }

    private LoopbackCallback.Page failedPage() {
      return new LoopbackCallback.Page(400, "Sign-in failed", error + " Go back to GateRook.", true);
    }
  }

  private Flow flow(String id) {
    Flow f = id == null ? null : flows.get(id);
    if (f == null) {
      throw ProblemException.notFound("No such sign-in", "This sign-in isn't known any more. Start a new one.");
    }
    return f;
  }

  /** Sign-ins past their time end, and ten minutes later they are forgotten. */
  private void sweep() {
    Instant now = clock.instant();
    flows.values().removeIf(f -> {
      if (f.expiresAt.isBefore(now)) {
        f.end("failed", EXPIRED);
      }
      return f.expiresAt.isBefore(now.minus(LIFETIME));
    });
  }

  private void publish(Flow f) {
    events.publish(EVENT, json.createObjectNode().put("flowId", f.id).put("state", f.phase));
  }

  private byte[] randomBytes(int n) {
    byte[] b = new byte[n];
    random.nextBytes(b);
    return b;
  }

  private static String challenge(String verifier) {
    try {
      return B64.encodeToString(MessageDigest.getInstance("SHA-256").digest(verifier.getBytes(
          StandardCharsets.US_ASCII)));
    } catch (NoSuchAlgorithmException e) {
      throw new IllegalStateException("SHA-256 is missing", e);
    }
  }

  private static String encode(String value) {
    return URLEncoder.encode(value, StandardCharsets.UTF_8).replace("+", "%20");
  }
}
