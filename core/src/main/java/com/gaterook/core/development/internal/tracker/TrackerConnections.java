package com.gaterook.core.development.internal.tracker;

import com.gaterook.connector.api.SecretResolver;
import com.gaterook.connector.api.SecretUnavailableException;
import com.gaterook.core.development.ConnectForm;
import com.gaterook.core.development.ConnectionView;
import com.gaterook.core.development.Trackers.Avatar;
import com.gaterook.core.development.internal.persistence.DevelopmentScopeRepository;
import com.gaterook.core.development.internal.persistence.TrackerConnectionEntity;
import com.gaterook.core.development.internal.persistence.TrackerConnectionRepository;
import com.gaterook.core.development.internal.tracker.IssueTracker.Identity;
import com.gaterook.core.platform.EventBus;
import com.gaterook.core.platform.Ids;
import com.gaterook.core.platform.ProblemException;
import com.gaterook.core.platform.SetupChangeRecorder;
import com.gaterook.core.platform.Taint;
import com.gaterook.core.secrets.ScopedSecretResolver;
import com.gaterook.core.secrets.SecretInfo;
import com.gaterook.core.secrets.SecretOwner;
import com.gaterook.core.secrets.SecretService;
import java.net.URI;
import java.time.Clock;
import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.Optional;
import java.util.Set;
import java.util.regex.Pattern;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.stereotype.Service;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;
import tools.jackson.databind.json.JsonMapper;
import tools.jackson.databind.node.ObjectNode;

/**
 * The tracker connections of this computer: what a person connected, where the token is kept (an encrypted secret of
 * owner kind {@code tracker}, field {@code token}, or field {@code sign-in} for the tokens of a sign-in in the browser,
 * {@link SignInTokens}) and the {@link Link} a call is made through. Nothing here holds a database transaction while it
 * talks to a tracker: a token or a sign-in is tested first, then everything is stored in one short transaction with
 * its Setup change.
 *
 * <p>A connection's address never changes after it is connected: the token goes only where it was first sent and
 * tested. To use another address, disconnect and connect again with the token.
 */
@Service
public class TrackerConnections {

  /** The secret field of a connection's token. */
  public static final String TOKEN_FIELD = "token";

  static final Pattern NAME = Pattern.compile("[a-z][a-z0-9]*(?:-[a-z0-9]+)*");
  private static final int MAX_NAME = 40;
  private static final int MAX_ANSWER = 256;
  private static final String ALLOW_PRIVATE = "allowPrivate";
  /** {@code oauth} for a connection signed in in the browser; absent for a token's. */
  private static final String AUTH = "auth";
  private static final String OAUTH = "oauth";
  /** The Jira Cloud site of a sign-in with Atlassian, whose API it reaches. */
  private static final String CLOUD_ID = "cloudId";
  /** The connection's settings for runs of its issues ({@code RunSettings}), as the person saved them. */
  private static final String RUN = "run";
  public static final String ISSUE_JQL = "issueJql";
  /** Settings the connection keeps for itself, never a form's answer. */
  private static final Set<String> RESERVED = Set.of(ALLOW_PRIVATE, AUTH, CLOUD_ID, RUN, ISSUE_JQL);

  private final TrackerRegistry registry;
  private final TrackerHttp http;
  private final OAuthApps apps;
  private final SignInTokens signIns;
  private final TrackerRows rows;
  private final TrackerIssueCache issueCache;
  private final TicketFieldCache ticketFields;
  private final TrackerConnectionRepository connections;
  private final DevelopmentScopeRepository scopes;
  private final SecretService secrets;
  private final ObjectProvider<SetupChangeRecorder> setupChanges;
  private final EventBus events;
  private final Clock clock;
  private final JsonMapper json;
  private final TransactionTemplate readTx;
  private final TransactionTemplate writeTx;

  TrackerConnections(TrackerRegistry registry, TrackerHttp http, OAuthApps apps, SignInTokens signIns, TrackerRows rows,
      TrackerConnectionRepository connections, DevelopmentScopeRepository scopes, TrackerIssueCache issueCache,
      TicketFieldCache ticketFields, SecretService secrets, ObjectProvider<SetupChangeRecorder> setupChanges,
      EventBus events, Clock clock, JsonMapper json, PlatformTransactionManager transactions) {
    this.registry = registry;
    this.http = http;
    this.apps = apps;
    this.signIns = signIns;
    this.rows = rows;
    this.issueCache = issueCache;
    this.ticketFields = ticketFields;
    this.connections = connections;
    this.scopes = scopes;
    this.secrets = secrets;
    this.setupChanges = setupChanges;
    this.events = events;
    this.clock = clock;
    this.json = json;
    this.readTx = new TransactionTemplate(transactions);
    this.readTx.setReadOnly(true);
    this.writeTx = new TransactionTemplate(transactions);
  }

  public static SecretOwner owner(String connectionId) {
    return new SecretOwner(SecretOwner.Kind.TRACKER, connectionId);
  }

  // ── Reading ─────────────────────────────────────────────────────────────────────────────────────────────────

  public List<ConnectionView> list() {
    return readTx.execute(s -> connections.findAllByOrderByNameAsc().stream().map(this::view).toList());
  }

  /** The connection as a page shows it, or 404. */
  public ConnectionView get(String id) {
    return readTx.execute(s -> view(row(id)));
  }

  public List<String> ids() {
    return readTx.execute(s -> connections.findAllByOrderByNameAsc().stream()
        .filter(rows::verify).map(TrackerConnectionEntity::getId).toList());
  }

  /**
   * The tracker and the link of connection {@code id}, for one call: refused (409) when the row was changed outside
   * GateRook. The credential is read from the secret only when a provider opens it.
   */
  public Opened open(String id) {
    TrackerConnectionEntity row = readTx.execute(s -> row(id));
    requireVerified(row);
    return new Opened(registry.get(row.getKind()), link(row), row.getVersion());
  }

  /** A tracker with the link of one connection. */
  public record Opened(IssueTracker tracker, Link link, long version) {}

  public Avatar avatar(String connectionId, String id) {
    Link link = open(connectionId).link();
    if (link.oauth() && signIns.needsSignIn(connectionId)) {
      return null;
    }
    return http.avatars().read(link, id);
  }

  /**
   * The origin of connection {@code id}'s web pages, which Electron main checks a link against: 404 for an id that
   * isn't one, an unknown connection and a row changed outside GateRook; 409 when its address isn't https.
   */
  public String webOrigin(String id) {
    TrackerConnectionEntity row = Ids.matches(TrackerConnectionEntity.ID_PREFIX, id)
        ? readTx.execute(s -> connections.findById(id).orElse(null)) : null;
    if (row == null || !rows.verify(row)) {
      throw ProblemException.notFound("No such connection", "There is no ticket system connection with that id.");
    }
    try {
      return registry.get(row.getKind()).webOrigin(row.getBaseUrl());
    } catch (TrackerException e) {
      throw ProblemException.conflict("No https address", e.getMessage());
    }
  }

  /** The kind and the saved run settings of a connection whose row verifies; empty settings when none were saved. */
  public record RunSettingsRow(String kind, Map<String, Object> saved) {}

  public RunSettingsRow runSettings(String id) {
    TrackerConnectionEntity row = readTx.execute(s -> row(id));
    requireVerified(row);
    return new RunSettingsRow(row.getKind(), row.getSettings().get(RUN) instanceof Map<?, ?> saved
        ? copy(saved) : Map.of());
  }

  /** Saves the run settings, checked by the caller, under the row's MAC, with a Setup change; never a value in it. */
  public void saveRunSettings(String id, Map<String, Object> run) {
    writeTx.executeWithoutResult(s -> {
      TrackerConnectionEntity row = row(id);
      requireVerified(row);
      Map<String, Object> stored = new LinkedHashMap<>(row.getSettings());
      stored.put(RUN, new LinkedHashMap<>(run));
      row.reconfigure(row.getName(), row.getBaseUrl(), row.getDeployment(), row.getLogin(), row.getAccountId(),
          row.getAccountName(), stored);
      rows.saveSigned(row);
      record("Ticket system " + row.getName() + " run settings changed", null, null, null);
    });
    changed(id);
  }

  public ConnectionView saveIssueFilter(String id, long version, String filter) {
    writeTx.executeWithoutResult(s -> {
      TrackerConnectionEntity row = row(id);
      requireVerified(row);
      if (row.getVersion() != version) {
        throw ProblemException.conflict("Changed meanwhile", "Reload this connection before saving the filter.");
      }
      Map<String, Object> stored = new LinkedHashMap<>(row.getSettings());
      if (filter == null) stored.remove(ISSUE_JQL);
      else stored.put(ISSUE_JQL, filter);
      row.reconfigure(row.getName(), row.getBaseUrl(), row.getDeployment(), row.getLogin(), row.getAccountId(),
          row.getAccountName(), stored);
      rows.saveSigned(row);
      issueCache.clear(id);
      record("Ticket system " + row.getName() + " issue filter changed", null, null, null);
    });
    changed(id);
    return get(id);
  }

  private static Map<String, Object> copy(Map<?, ?> saved) {
    Map<String, Object> out = new LinkedHashMap<>();
    saved.forEach((k, v) -> out.put(String.valueOf(k), v));
    return out;
  }

  // ── Connect, change, disconnect ─────────────────────────────────────────────────────────────────────────────

  /**
   * Connects a tracker: tests the typed token against the tracker, then stores the connection, its token and a Setup
   * change.
   *
   * @param answers the connect form's answers except the token
   * @param token   zeroed before this returns
   */
  public ConnectionView connect(String kind, String name, String typedUrl, boolean allowPrivate,
      Map<String, String> answers, char[] token) {
    try {
      IssueTracker tracker = registry.get(kind);
      checkName(name);
      if (token == null || token.length == 0) {
        throw ProblemException.unprocessable("Token needed", "Enter the token.", "/fields/" + TOKEN_FIELD);
      }
      String baseUrl = baseUrl(tracker, typedUrl);
      Map<String, String> settings = settings(tracker, answers);
      if (readTx.execute(s -> connections.existsByName(name))) {
        throw ProblemException.conflict("Name in use", "A ticket system connection named " + name + " already exists.");
      }
      String id = Ids.next(TrackerConnectionEntity.ID_PREFIX);
      Link draft = new Link(id, name, baseUrl, null, settings.get("email"), settings, allowPrivate,
          Credential.of(token));
      Identity who;
      try {
        who = tracker.connect(draft);
      } finally {
        http.evict(id);
      }
      String login = "cloud".equals(who.deployment()) ? settings.get("email") : null;
      Map<String, Object> stored = new LinkedHashMap<>(settings);
      stored.remove("email");
      stored.put(ALLOW_PRIVATE, allowPrivate);
      writeTx.executeWithoutResult(s -> {
        if (connections.existsByName(name)) {
          throw ProblemException.conflict("Name in use", "A ticket system connection named " + name + " already exists.");
        }
        TrackerConnectionEntity row = rows.saveSigned(new TrackerConnectionEntity(id, kind, name, baseUrl,
            who.deployment(), login, who.accountId(), who.name(), stored, clock.instant()));
        secrets.createLocal(owner(row.getId()), TOKEN_FIELD, secretName(name), token.clone());
        record("Ticket system " + name + " connected", null, tracker.label() + " · " + host(baseUrl), null);
      });
      changed(id);
      return get(id);
    } catch (TrackerException e) {
      throw Problems.of(e, "/fields/" + TOKEN_FIELD);
    } finally {
      if (token != null) {
        Arrays.fill(token, '\0');
      }
    }
  }

  /**
   * Renames a connection, changes its non-secret answers or the private-range switch. Never its address.
   *
   * @param version the version the page read; another one is a 409
   */
  public ConnectionView update(String id, long version, String name, Boolean allowPrivate, Map<String, String> answers) {
    TrackerConnectionEntity before = readTx.execute(s -> row(id));
    requireVerified(before);
    if (before.getVersion() != version) {
      throw ProblemException.conflict("Changed meanwhile", "This connection was changed in the meantime. Reload and "
          + "try again.");
    }
    IssueTracker tracker = registry.get(before.getKind());
    String newName = name == null ? before.getName() : name;
    if (!newName.equals(before.getName())) {
      checkName(newName);
    }
    boolean signedIn = oauth(before);
    if (signedIn && Boolean.TRUE.equals(allowPrivate)) {
      throw ProblemException.unprocessable("Public API only", "A connection signed in in the browser reaches only "
          + "the ticket system's public API.", "/allowPrivate");
    }
    Map<String, Object> stored = new LinkedHashMap<>(before.getSettings());
    String login = before.getLogin();
    if (answers != null) {
      Map<String, String> checked = settings(tracker, answers);
      if (signedIn && checked.containsKey("email")) {
        throw ProblemException.unprocessable("No email", "A connection signed in with Atlassian has no email: it "
            + "acts as the account that signed in.", "/fields/email");
      }
      if (checked.containsKey("email") && "cloud".equals(before.getDeployment())) {
        login = checked.remove("email");
      }
      checked.remove("email");
      stored.keySet().removeIf(k -> !RESERVED.contains(k));
      stored.putAll(checked);
    }
    if (allowPrivate != null) {
      stored.put(ALLOW_PRIVATE, allowPrivate);
    }
    String finalLogin = login;
    writeTx.executeWithoutResult(s -> {
      TrackerConnectionEntity row = row(id);
      requireVerified(row);
      if (row.getVersion() != version) {
        throw ProblemException.conflict("Changed meanwhile", "This connection was changed in the meantime. Reload "
            + "and try again.");
      }
      if (!newName.equals(row.getName()) && connections.existsByName(newName)) {
        throw ProblemException.conflict("Name in use", "A ticket system connection named " + newName + " already exists.");
      }
      String oldName = row.getName();
      row.reconfigure(newName, row.getBaseUrl(), row.getDeployment(), finalLogin, row.getAccountId(),
          row.getAccountName(), stored);
      rows.saveSigned(row);
      if (!newName.equals(oldName)) {
        secrets.renameForOwner(owner(id), "tracker/" + oldName, "tracker/" + newName);
      }
      record("Ticket system " + newName + " changed", oldName.equals(newName) ? null : oldName, newName, null);
    });
    http.evict(id);
    changed(id);
    return get(id);
  }

  /** Replaces the token after testing the new one against the stored address; it must belong to the same account. */
  public ConnectionView replaceCredential(String id, char[] token, String reason) {
    try {
      if (token == null || token.length == 0) {
        throw ProblemException.unprocessable("Token needed", "Enter the token.", "/token");
      }
      TrackerConnectionEntity row = readTx.execute(s -> row(id));
      requireVerified(row);
      if (oauth(row)) {
        throw ProblemException.conflict("Signed in in the browser", "This connection is signed in with "
            + apps.app(row.getKind()).name() + ". Sign in again instead of entering a token.");
      }
      IssueTracker tracker = registry.get(row.getKind());
      Link typed = new Link(id, row.getName(), row.getBaseUrl(), row.getDeployment(), row.getLogin(), strings(row),
          allowPrivate(row), Credential.of(token));
      Identity who;
      try {
        who = tracker.connect(typed);
      } finally {
        http.evict(id);
      }
      if (row.getAccountId() != null && !row.getAccountId().equals(who.accountId())) {
        throw ProblemException.conflict("Another account", "This token belongs to another account than the one "
            + "connected. To switch accounts, disconnect this connection and connect it again.");
      }
      SecretInfo stored = secrets.listForOwner(owner(id)).stream().filter(i -> TOKEN_FIELD.equals(i.field()))
          .findFirst().orElseThrow(() -> ProblemException.conflict("No token stored", "This connection has no "
              + "token. Disconnect it and connect it again."));
      secrets.replace(stored.id(), token.clone(), false, reason);
      http.credentialChanged(id);
      ticketFields.forget(id);
      changed(id, true);
      return get(id);
    } catch (TrackerException e) {
      throw Problems.of(e, "/token");
    } finally {
      if (token != null) {
        Arrays.fill(token, '\0');
      }
    }
  }

  /** Disconnects: the token's secret and the connection's scope settings are deleted with it. */
  public void disconnect(String id, String reason) {
    writeTx.executeWithoutResult(s -> {
      TrackerConnectionEntity row = row(id);
      scopes.deleteByConnectionId(id);
      scopes.flush();
      secrets.deleteForOwner(owner(id));
      connections.delete(row);
      connections.flush();
      record("Ticket system " + row.getName() + " disconnected", row.getName(), null, reason);
    });
    rows.forget(id);
    signIns.forget(id);
    http.evict(id);
    http.credentialChanged(id);
    ticketFields.forget(id);
    changed(id);
  }

  // ── Sign-in in the browser ──────────────────────────────────────────────────────────────────────────────────

  /**
   * What signing in again needs to know of a connection, read from its verified row. {@code whose}: how the person
   * knows its account, the token's email or the account's name, {@code null} when neither is known. {@code token}: the
   * connection uses an API token, which the sign-in replaces on the same site.
   */
  public record SignInTarget(String id, String kind, String whose, String accountId, String cloudId, String baseUrl,
      boolean token) {}

  /**
   * Connection {@code id} for a sign-in again, or for its first one when a Jira Cloud site connected with an API token
   * moves to signing in: 409 for another token's connection and for a row changed outside GateRook.
   */
  public SignInTarget signInTarget(String id) {
    TrackerConnectionEntity row = readTx.execute(s -> row(id));
    requireVerified(row);
    boolean token = !oauth(row);
    if (token && !switchable(row)) {
      throw ProblemException.conflict("Connected with a token", "This connection uses a token. Replace the token "
          + "instead of signing in.");
    }
    return new SignInTarget(row.getId(), row.getKind(), row.getLogin() != null ? row.getLogin()
        : row.getAccountName(), row.getAccountId(), cloudId(row), row.getBaseUrl(), token);
  }

  /** A Jira Cloud site connected with an API token, which can sign in with Atlassian in its place. */
  private boolean switchable(TrackerConnectionEntity row) {
    return "jira".equals(row.getKind()) && "cloud".equals(row.getDeployment()) && apps.app("jira") != null;
  }

  /**
   * Stores a connection made by a sign-in in the browser, after its token was tried on the tracker: the row (a Jira
   * Cloud site with its id, or github.com), the tokens and a Setup change, in one transaction. It is named after the
   * kind and the site or the account, with a number when that name is taken; the person can rename it.
   *
   * @param cloudId the Jira Cloud site's id, {@code null} for GitHub
   * @param about   the site's or the account's name, which the connection's name is made of
   */
  ConnectionView connectSignedIn(String id, String kind, String baseUrl, String cloudId, String about, Identity who,
      SignInTokens.Bundle bundle) {
    IssueTracker tracker = registry.get(kind);
    Map<String, Object> stored = new LinkedHashMap<>();
    stored.put(AUTH, OAUTH);
    if (cloudId != null) {
      stored.put(CLOUD_ID, cloudId);
    }
    stored.put(ALLOW_PRIVATE, false);
    String base = suggestedName(kind, about);
    signIns.replace(id, bundle, () -> writeTx.executeWithoutResult(s -> {
      String name = base;
      for (int n = 2; connections.existsByName(name); n++) {
        name = base + "-" + n;
      }
      rows.saveSigned(new TrackerConnectionEntity(id, kind, name, baseUrl, "cloud", null, who.accountId(), who.name(),
          stored, clock.instant()));
      signIns.store(id, name, bundle);
      record("Ticket system " + name + " connected", null, tracker.label() + " · " + host(baseUrl) + " · signed in", null);
    }));
    changed(id);
    return get(id);
  }

  /**
   * Stores the tokens of a sign-in again: the same account on the same site, or nothing changes. A connection that used
   * an API token signs in from then on: its name, settings and tasks stay, and its token is deleted.
   */
  ConnectionView signedInAgain(SignInTarget target, String cloudId, Identity who, SignInTokens.Bundle bundle) {
    signIns.replace(target.id(), bundle, () -> writeTx.executeWithoutResult(s -> {
      TrackerConnectionEntity row = row(target.id());
      requireVerified(row);
      boolean token = !oauth(row);
      boolean same = token
          ? target.token() && switchable(row) && cloudId != null && sameSite(row.getBaseUrl(), target.baseUrl())
          : !target.token() && Objects.equals(cloudId(row), cloudId);
      if (!same || !row.getKind().equals(target.kind())) {
        throw ProblemException.conflict("Changed meanwhile", "This connection changed while you signed in. Reload "
            + "and try again.");
      }
      if (row.getAccountId() == null || !row.getAccountId().equals(who.accountId())) {
        // The token's email names its account where two accounts share a display name.
        String whose = row.getLogin() != null ? row.getLogin() : row.getAccountName();
        throw ProblemException.conflict("Another account", token
            ? "You signed in as another account than the one whose token this connection uses. Sign in to "
                + apps.app(row.getKind()).name() + " as " + (whose == null ? "that account" : whose) + " and try "
                + "again, or disconnect this connection and connect it again."
            : "You signed in as another account than the one connected. To switch accounts, disconnect this "
                + "connection and connect it again.");
      }
      if (token) {
        Map<String, Object> stored = new LinkedHashMap<>(row.getSettings());
        stored.put(AUTH, OAUTH);
        stored.put(CLOUD_ID, cloudId);
        // A sign-in reaches Atlassian's public API only.
        stored.put(ALLOW_PRIVATE, false);
        row.reconfigure(row.getName(), row.getBaseUrl(), row.getDeployment(), null, row.getAccountId(), who.name(),
            stored);
        rows.saveSigned(row);
        secrets.deleteForOwnerFields(owner(row.getId()), List.of(TOKEN_FIELD));
      }
      signIns.store(row.getId(), row.getName(), bundle);
      issueCache.clear(row.getId());
      record(token ? "Ticket system " + row.getName() + " signs in with " + apps.app(row.getKind()).name()
          + " instead of its token" : "Ticket system " + row.getName() + " signed in again", null, null, null);
    }));
    http.evict(target.id());
    http.credentialChanged(target.id());
    ticketFields.forget(target.id());
    changed(target.id(), true);
    return get(target.id());
  }

  /** Two addresses of the same site: scheme, host and port, a default port written or not. */
  static boolean sameSite(String a, String b) {
    try {
      URI one = URI.create(a);
      URI two = URI.create(b);
      return one.getScheme() != null && one.getScheme().equalsIgnoreCase(two.getScheme()) && one.getHost() != null
          && one.getHost().equalsIgnoreCase(two.getHost()) && port(one) == port(two);
    } catch (IllegalArgumentException e) {
      return false;
    }
  }

  private static int port(URI uri) {
    return uri.getPort() != -1 ? uri.getPort() : "https".equalsIgnoreCase(uri.getScheme()) ? 443 : 80;
  }

  /** A name the connection pattern accepts: the kind, then the site or the account in lower case. */
  private static String suggestedName(String kind, String about) {
    String slug = (about == null ? "" : about).toLowerCase(Locale.ROOT).replaceAll("[^a-z0-9]+", "-")
        .replaceAll("^-+|-+$", "");
    String name = slug.isEmpty() ? kind : kind + "-" + slug;
    return name.length() <= MAX_NAME - 4 ? name : name.substring(0, MAX_NAME - 4).replaceAll("-+$", "");
  }

  // ── Plumbing ────────────────────────────────────────────────────────────────────────────────────────────────

  private TrackerConnectionEntity row(String id) {
    return connections.findById(id == null ? "" : id).orElseThrow(() -> ProblemException.notFound(
        "No such connection", "There is no ticket system connection with that id."));
  }

  private void requireVerified(TrackerConnectionEntity row) {
    if (!rows.verify(row)) {
      throw ProblemException.conflict("Changed outside GateRook", "The connection " + row.getName() + " was changed "
          + "outside GateRook, so its token is not used. Disconnect it and connect it again.");
    }
  }

  private Link link(TrackerConnectionEntity row) {
    if (oauth(row)) {
      // A sign-in's token goes to the provider's public API only: Atlassian's for the site, or GitHub's.
      String api = row.getSettings().containsKey(CLOUD_ID) ? apps.jiraApi(cloudId(row)) : row.getBaseUrl();
      return new Link(row.getId(), row.getName(), row.getBaseUrl(), api, row.getDeployment(), null, strings(row),
          false, true, signIns.credential(row.getId(), row.getName(), row.getKind()));
    }
    return new Link(row.getId(), row.getName(), row.getBaseUrl(), row.getDeployment(), row.getLogin(), strings(row),
        allowPrivate(row), credential(row.getId()));
  }

  /** The token of connection {@code id}, opened when a provider builds a request and zeroed when it closes it. */
  private Credential credential(String id) {
    return Credential.stored(() -> {
      Taint taint = new Taint();
      ScopedSecretResolver resolver = secrets.resolver(owner(id), List.of(TOKEN_FIELD), taint);
      try {
        SecretResolver.Secret secret = resolver.secret(TOKEN_FIELD);
        return new Credential.Held() {
          @Override
          public char[] chars() {
            return secret.chars();
          }

          @Override
          public void close() {
            resolver.close();
          }

          @Override
          public String toString() {
            return "‹secret›";
          }
        };
      } catch (SecretUnavailableException e) {
        resolver.close();
        throw new TrackerException(TrackerException.Kind.REJECTED, "The token of this connection can't be read: "
            + TrackerHttp.clean(e.getMessage()) + " Replace the token.");
      }
    });
  }

  private ConnectionView view(TrackerConnectionEntity row) {
    boolean ok = rows.verify(row);
    String label = registry.all().stream().filter(t -> t.kind().equals(row.getKind())).map(IssueTracker::label)
        .findFirst().orElse(row.getKind());
    boolean signedIn = oauth(row);
    String state = !ok ? "changed" : signedIn ? (signIns.needsSignIn(row.getId()) ? "needs-sign-in" : "connected")
        : http.tokenRefused(row.getId()) ? "token-refused" : "connected";
    return new ConnectionView(row.getId(), row.getKind(), label, row.getName(), row.getBaseUrl(), row.getDeployment(),
        row.getLogin(), row.getAccountName(), allowPrivate(row), strings(row), row.getConnectedAt(), row.getVersion(),
        signedIn ? OAUTH : "token", state);
  }

  private static boolean allowPrivate(TrackerConnectionEntity row) {
    return Boolean.TRUE.equals(row.getSettings().get(ALLOW_PRIVATE));
  }

  private static boolean oauth(TrackerConnectionEntity row) {
    return OAUTH.equals(row.getSettings().get(AUTH));
  }

  private static String cloudId(TrackerConnectionEntity row) {
    return row.getSettings().get(CLOUD_ID) instanceof String id ? id : null;
  }

  /** The non-secret answers: the settings that are text, without the ones the connection keeps for itself. */
  private static Map<String, String> strings(TrackerConnectionEntity row) {
    Map<String, String> out = new LinkedHashMap<>();
    row.getSettings().forEach((k, v) -> {
      if (v instanceof String s && (!RESERVED.contains(k) || ISSUE_JQL.equals(k))) {
        out.put(k, s);
      }
    });
    return out;
  }

  private String baseUrl(IssueTracker tracker, String typed) {
    try {
      return tracker.baseUrl(typed, http.loopbackAllowed());
    } catch (TrackerException e) {
      throw ProblemException.unprocessable("Address not accepted", e.getMessage(), "/baseUrl");
    }
  }

  /** The answers of the connect form that are kept, checked against the form: unknown ids and long values are refused. */
  private Map<String, String> settings(IssueTracker tracker, Map<String, String> answers) {
    Map<String, ConnectForm.Field> form = new LinkedHashMap<>();
    tracker.connectForm().fields().forEach(f -> form.put(f.id(), f));
    Map<String, String> out = new LinkedHashMap<>();
    if (answers != null) {
      answers.forEach((id, value) -> {
        ConnectForm.Field field = form.get(id);
        if (field == null || field.kind().equals("secret")) {
          throw ProblemException.unprocessable("Unknown field", "This ticket system has no field '"
              + id.replaceAll("[^A-Za-z0-9_-]", "?") + "'.", "/fields/" + id.replaceAll("[^A-Za-z0-9_-]", "?"));
        }
        if (value == null || value.isBlank()) {
          return;
        }
        if (value.length() > MAX_ANSWER || value.chars().anyMatch(c -> c < 0x20 || c == 0x7f)) {
          throw ProblemException.unprocessable("Value not accepted", field.label() + " is too long or has a control "
              + "character.", "/fields/" + id);
        }
        out.put(id, value.strip());
      });
    }
    form.values().stream().filter(f -> f.required() && !f.kind().equals("secret") && !out.containsKey(f.id()))
        .findFirst().ifPresent(f -> {
          throw ProblemException.unprocessable("Field needed", f.label() + " is needed.", "/fields/" + f.id());
        });
    return out;
  }

  private static void checkName(String name) {
    if (name == null || name.length() > MAX_NAME || !NAME.matcher(name).matches()) {
      throw ProblemException.unprocessable("Invalid name", "Use lower-case letters, digits and hyphens, like "
          + "acme-jira.", "/name");
    }
  }

  private static String secretName(String name) {
    return "tracker/" + name + "/token";
  }

  private static String host(String baseUrl) {
    return Optional.ofNullable(URI.create(baseUrl).getAuthority()).orElse(baseUrl);
  }

  private void record(String subject, String from, String to, String reason) {
    setupChanges.getObject().record(new SetupChangeRecorder.SetupChange(SetupChangeRecorder.What.SETTINGS, subject,
        from, to, reason, null, null, null, null));
  }

  /** Tells the pages the list of connections changed: ids only, never a value. */
  private void changed(String id) {
    changed(id, false);
  }

  /**
   * @param reloadTicketFields the credential changed, so issue types and users for this connection are read once more
   */
  private void changed(String id, boolean reloadTicketFields) {
    ObjectNode node = json.createObjectNode().put("changed", true).put("connectionId", id);
    if (reloadTicketFields) {
      node.put("reloadTicketFields", true);
    }
    events.publish("development.trackers", node);
  }
}
