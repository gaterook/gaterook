package com.gaterook.core.teams;

import com.gaterook.core.platform.ProblemException;
import com.gaterook.core.teams.internal.TeamAccounts;
import com.gaterook.core.teams.internal.TeamDevices;
import com.gaterook.core.teams.internal.TeamServiceClient;
import com.gaterook.core.teams.internal.TeamSignIns;
import com.gaterook.core.teams.internal.TeamsConfig;
import com.gaterook.teams.protocol.TeamsJson;
import java.time.Instant;
import java.time.format.DateTimeParseException;
import java.util.ArrayList;
import java.util.List;
import java.util.Optional;
import java.util.function.Supplier;
import org.springframework.boot.context.event.ApplicationReadyEvent;
import org.springframework.context.event.EventListener;
import org.springframework.stereotype.Service;
import tools.jackson.databind.JsonNode;

/**
 * Team features as the admin API uses them: who is signed in, signing in and out, the person's teams and devices.
 * Sharing (Mode R and Mode C) builds on this. Every answer of the Team Service is data: names and addresses are shown,
 * never trusted for a decision about keys or access.
 */
@Service
public class Teams {

  /** The signed-in account. {@code state}: {@code signed-in}, {@code session-ended}, {@code revalidation-failed}. */
  public record Account(String provider, String email, String name, String organization, String state,
      Instant signedInAt, Instant revalidateBy) {}

  /** This home's device key, when it has one: its id and the account it serves. */
  public record ThisDevice(String id, String accountLabel) {}

  /** What the Teams page shows first. */
  public record Status(List<String> providers, Account account, ThisDevice device) {}

  /** One sign-in: {@code waiting}, {@code signed-in}, {@code failed}, {@code cancelled} or {@code expired}. */
  public record SignIn(String id, String state, String provider, String message, String email) {}

  /** A member of a team. */
  public record Member(String accountId, String name, String email, String role, String state) {}

  /** A team the person belongs to, or one of their organization they may ask to join ({@code role} null). */
  public record Team(String id, String name, String provider, String organization, String role,
      List<Member> members) {}

  /** A device of the signed-in account. */
  public record Device(String id, String name, String platform, String appVersion, String state, Instant createdAt,
      Instant lastSeenAt, boolean current) {}

  private final TeamsConfig config;
  private final TeamAccounts accounts;
  private final TeamDevices devices;
  private final TeamSignIns signIns;

  public Teams(TeamsConfig config, TeamAccounts accounts, TeamDevices devices, TeamSignIns signIns) {
    this.config = config;
    this.accounts = accounts;
    this.devices = devices;
    this.signIns = signIns;
  }

  @EventListener(ApplicationReadyEvent.class)
  void ready() {
    accounts.started();
  }

  public Status status() {
    Account account = accounts.current().map(a -> new Account(a.provider(), a.email(), a.name(), a.organization(),
        a.state(), a.signedInAt(), a.revalidateBy())).orElse(null);
    ThisDevice device = devices.stored().map(s -> new ThisDevice(s.key().id(), s.accountLabel())).orElse(null);
    return new Status(config.offered(), account, device);
  }

  public SignIn startSignIn(String provider, boolean sameAccount) {
    return signIn(signIns.start(provider == null ? "" : provider, sameAccount));
  }

  public SignIn signIn(String id) {
    return signIn(signIns.view(id));
  }

  /** The page Electron main opens for sign-in {@code id}. */
  public String signInPage(String id) {
    return signIns.authorizationUrl(id);
  }

  public void cancelSignIn(String id) {
    signIns.cancel(id);
  }

  /** Signs out; {@code removeDevice} also deletes this home's device key. */
  public void signOut(boolean removeDevice) {
    accounts.signOut(removeDevice);
  }

  /** The person's teams and those of their organization they may ask to join. */
  public List<Team> teams() {
    JsonNode list = service(() -> accounts.call("GET", "/v1/teams", null));
    List<Team> out = new ArrayList<>();
    if (list != null && list.isArray()) {
      list.forEach(t -> out.add(team(t)));
    }
    return out;
  }

  /** Creates a team of the person's organization; they become its owner. */
  public Team createTeam(String name) {
    String n = name == null ? "" : name.strip();
    if (n.isEmpty() || n.length() > 80) {
      throw ProblemException.unprocessable("Name needed", "Give the team a name of at most 80 characters.", "/name");
    }
    return team(service(() -> accounts.call("POST", "/v1/teams", TeamsJson.object().put("name", n))));
  }

  /** Asks to join a team of the person's organization; {@code true} when it joined at once. */
  public boolean join(String teamId) {
    JsonNode answer = service(() -> accounts.call("POST", "/v1/teams/" + segment(teamId) + "/join-requests",
        TeamsJson.object()));
    return answer != null && answer.has("id");
  }

  /** The devices of the signed-in account. */
  public List<Device> devices() {
    JsonNode me = service(() -> accounts.call("GET", "/v1/me", null));
    String current = devices.stored().map(s -> s.key().id()).orElse("");
    List<Device> out = new ArrayList<>();
    if (me != null && me.path("devices").isArray()) {
      me.get("devices").forEach(d -> out.add(new Device(d.path("id").asString(""), d.path("name").asString(""),
          d.path("platform").asString(""), d.path("appVersion").asString(""), d.path("state").asString(""),
          time(d, "createdAt"), time(d, "lastSeenAt"), current.equals(d.path("id").asString("")))));
    }
    return out;
  }

  private static Team team(JsonNode t) {
    List<Member> members = new ArrayList<>();
    if (t.path("members").isArray()) {
      t.get("members").forEach(m -> members.add(new Member(m.path("account").path("id").asString(""),
          m.path("account").path("name").asString(""), m.path("account").path("email").asString(""),
          m.path("role").asString(""), m.path("state").asString(""))));
    }
    JsonNode role = t.get("role");
    return new Team(t.path("id").asString(""), t.path("name").asString(""), t.path("provider").asString(""),
        t.path("organization").asString(""), role == null || role.isNull() ? null : role.asString(""), members);
  }

  private static Instant time(JsonNode n, String name) {
    try {
      String s = n.path(name).asString("");
      return s.isEmpty() ? null : Instant.parse(s);
    } catch (DateTimeParseException e) {
      return null;
    }
  }

  /** A path segment of an id the service made: letters, digits, {@code _} and {@code -} only. */
  static String segment(String id) {
    if (id == null || !id.matches("[A-Za-z0-9_-]{1,64}")) {
      throw ProblemException.notFound("Not found", "There is no such team.");
    }
    return id;
  }

  /** Runs a request to the Team Service, turning its failures into problems the person can act on. */
  static <T> T service(Supplier<T> request) {
    try {
      return request.get();
    } catch (TeamServiceClient.Failure f) {
      throw problem(f);
    } catch (IllegalStateException e) {
      throw ProblemException.conflict("Signed out", "Sign in to team features first.");
    }
  }

  static ProblemException problem(TeamServiceClient.Failure f) {
    String title = f.title().isEmpty() ? "Team Service" : f.title();
    return switch (f.status()) {
      case 0 -> ProblemException.conflict("Team Service unreachable", f.getMessage());
      case 401 -> ProblemException.conflict("Signed out", f.getMessage());
      case 404 -> ProblemException.notFound(title, f.getMessage());
      case 400, 413, 422 -> ProblemException.unprocessable(title, f.getMessage(), null);
      default -> ProblemException.conflict(title, f.getMessage());
    };
  }

  private static SignIn signIn(TeamSignIns.View v) {
    return new SignIn(v.id(), v.state(), v.provider(), v.message(), v.email());
  }

  /** For tests and diagnostics: whether an account is signed in. */
  public boolean signedIn() {
    Optional<TeamAccounts.Account> a = accounts.current();
    return a.isPresent() && a.get().state().equals("signed-in");
  }
}
