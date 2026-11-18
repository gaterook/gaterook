package com.gaterook.core.teams;

import com.gaterook.core.platform.ProblemException;
import com.gaterook.core.teams.internal.DeviceRemoval;
import com.gaterook.core.teams.internal.Reconfirmations;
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
 * Team features as the admin API uses them: who is signed in, signing in and out, and the account's devices.
 * Organizations live in {@link Organizations}; sharing (remote access and copies) builds on both. Every answer of the
 * Team Service is data: names and addresses are shown, never trusted for a decision about keys or access.
 */
@Service
public class Teams {

  /** The signed-in account. {@code state}: {@code signed-in}, {@code session-ended}, {@code revalidation-failed}. */
  public record Account(String id, String provider, String email, String name, String organization, String state,
      Instant signedInAt, Instant revalidateBy) {}

  /** This home's device key, when it has one: its id, the account it serves and that account's provider. */
  public record ThisDevice(String id, String accountLabel, String provider) {}

  /**
   * What the Teams page shows first.
   *
   * @param confirmBy by when the person has to confirm who they are again so that what teammates share with this
   *                  computer keeps working, or {@code null} while nothing is due
   */
  public record Status(List<String> providers, Account account, ThisDevice device, Instant confirmBy) {}

  /**
   * One sign-in, or one confirmation of the signed-in person ({@code kind} {@code confirm}): {@code waiting},
   * {@code signed-in} ({@code confirmed} for a confirmation), {@code failed}, {@code cancelled} or {@code expired}.
   */
  public record SignIn(String id, String state, String provider, String message, String email, String kind) {}

  /** A device of the signed-in account. */
  public record Device(String id, String name, String platform, String appVersion, String state, Instant createdAt,
      Instant lastSeenAt, boolean current) {}

  private final TeamsConfig config;
  private final TeamAccounts accounts;
  private final TeamDevices devices;
  private final TeamSignIns signIns;
  private final DeviceRemoval removal;
  private final Reconfirmations reconfirmations;

  public Teams(TeamsConfig config, TeamAccounts accounts, TeamDevices devices, TeamSignIns signIns,
      DeviceRemoval removal, Reconfirmations reconfirmations) {
    this.reconfirmations = reconfirmations;
    this.config = config;
    this.accounts = accounts;
    this.devices = devices;
    this.signIns = signIns;
    this.removal = removal;
  }

  @EventListener(ApplicationReadyEvent.class)
  void ready() {
    accounts.started();
  }

  public Status status() {
    Account account = accounts.current().map(a -> new Account(a.accountId(), a.provider(), a.email(), a.name(),
        a.organization(), a.state(), a.signedInAt(), a.revalidateBy())).orElse(null);
    ThisDevice device = devices.stored().map(s -> new ThisDevice(s.key().id(), s.accountLabel(),
        s.accountKey() == null || !s.accountKey().contains(":") ? null
            : s.accountKey().substring(0, s.accountKey().indexOf(':')))).orElse(null);
    return new Status(config.offered(), account, device, account == null ? null : reconfirmations.ownDue());
  }

  /**
   * Starts confirming who the signed-in person is again (docs/teams.md §4): the browser round of a sign-in, whose
   * certificate the Team Service keeps for the hosts of what is shared with this computer.
   */
  public SignIn reconfirm() {
    return signIn(signIns.reconfirm((certificate, verified) -> reconfirmations.send(certificate)));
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

  /**
   * Signs out; {@code removeDevice} also deletes this home's device key. Before the key goes, everything shared
   * from this computer ends and the Team Service is told that the computer is no device of the account any more:
   * afterwards nothing here could sign either.
   */
  public void signOut(boolean removeDevice) {
    if (removeDevice) {
      removal.beforeTheKeyGoes();
    }
    accounts.signOut(removeDevice);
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
      throw ProblemException.notFound("Not found", "There is no such organization, team or member.");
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
    if (f.code().equals("member-limit")) {
      return ProblemException.conflict("Member limit reached", "This organization has as many members as it may "
          + "have (" + Organizations.DEFAULT_MEMBER_LIMIT + " unless support raised it). Contact "
          + Organizations.SUPPORT + " to add more.");
    }
    // The organization's roles (docs/teams.md §6), in words that say who can do it instead.
    if (f.code().equals("admin-required")) {
      return ProblemException.conflict("Only an admin gives a copy", "A copy puts credentials on a host's computer, so "
          + "only an admin of the organization offers one. Share it by remote access instead.");
    }
    if (f.code().equals("host-required")) {
      return ProblemException.conflict("Only a host shares here", "Clients use what hosts and admins share. An admin "
          + "can make you a host of the team or the organization under Teams, People.");
    }
    if (f.code().equals("last-admin")) {
      return ProblemException.conflict("The last admin", "An organization always keeps an admin. Make someone else an "
          + "admin first.");
    }
    if (f.code().equals("not-admitted")) {
      // The organization's own rule about who may be invited, in words the person can act on.
      return ProblemException.unprocessable("Not allowed in this organization", f.getMessage().contains("external")
          ? "This company doesn't allow people outside its domains. An admin can turn on Allow external members "
              + "under Teams, People."
          : f.getMessage(), null);
    }
    return switch (f.status()) {
      case 0 -> ProblemException.conflict("Team Service unreachable", f.getMessage());
      case 401 -> ProblemException.conflict("Signed out", f.getMessage());
      case 404 -> ProblemException.notFound(title, f.getMessage());
      case 400, 413, 422 -> ProblemException.unprocessable(title, f.getMessage(), null);
      default -> ProblemException.conflict(title, f.getMessage());
    };
  }

  static SignIn signIn(TeamSignIns.View v) {
    return new SignIn(v.id(), v.state(), v.provider(), v.message(), v.email(), v.kind());
  }

  /** For tests and diagnostics: whether an account is signed in. */
  public boolean signedIn() {
    Optional<TeamAccounts.Account> a = accounts.current();
    return a.isPresent() && a.get().state().equals("signed-in");
  }
}
