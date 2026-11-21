package com.gaterook.core.teams;

import com.gaterook.core.platform.ProblemException;
import com.gaterook.core.teams.internal.DeviceRemoval;
import com.gaterook.core.teams.internal.Reconfirmations;
import com.gaterook.core.teams.internal.TeamAccounts;
import com.gaterook.core.teams.internal.TeamDevices;
import com.gaterook.core.teams.internal.TeamServiceClient;
import com.gaterook.core.teams.internal.TeamServiceWords;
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
      Instant signedInAt, Instant revalidateBy, boolean verificationPending) {}

  /** This home's device key, when it has one: its id, the account it serves and that account's provider. */
  public record ThisDevice(String id, String accountLabel, String provider) {}

  /**
   * What the Teams page shows first.
   *
   * @param confirmBy by when the person has to confirm who they are again so that what teammates share with this
   *                  computer keeps working, or {@code null} while nothing is due
   */
  public record Status(List<String> providers, Account account, ThisDevice device, Instant confirmBy, boolean participantRoles, boolean shareAudienceChanges) {}

  /**
   * One sign-in, or one confirmation of the signed-in person ({@code kind} {@code confirm}): {@code waiting} (in the
   * browser), {@code code-sent} (an emailed code is awaited), {@code signed-in} ({@code confirmed} for a
   * confirmation), {@code failed}, {@code cancelled} or {@code expired}. A sign-in by emailed code says until when its
   * code can be typed and from when another may be asked for; the code itself is never part of it.
   */
  public record SignIn(String id, String state, String provider, String message, String email, String kind,
      Instant codeExpiresAt, Instant resendAfter) {

    public SignIn(String id, String state, String provider, String message, String email, String kind) {
      this(id, state, provider, message, email, kind, null, null);
    }
  }

  /**
   * A device of the signed-in account.
   *
   * @param signsIn the organizations whose verified history attests it for the person, outside their admins: what
   *                it stops doing there when it is removed
   * @param admin   the organizations whose verified history keeps it as one of the person's admin computers: it
   *                isn't removed from here until it is taken out of their admins
   */
  public record Device(String id, String name, String platform, String appVersion, String state, Instant createdAt,
      Instant lastSeenAt, boolean current, List<String> signsIn, List<AdminOf> admin) {}

  /**
   * An organization whose verified history keeps another computer of the person's as an admin computer: what to do
   * before it can be removed, and whether this computer can sign that change ({@code fromHere}, with how many
   * admins' signatures it needs in {@code need}).
   */
  public record AdminOf(String org, String name, String words, boolean fromHere, String need) {}

  /**
   * Another computer removed from the account: the organizations whose history this computer took it out of, and
   * those where an admin's computer will.
   */
  public record Removed(String device, String name, List<String> takenOut, List<String> waiting) {}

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

  /** Whether this build signs in by emailed code: it pins the Team Service's email-identity key (docs/teams.md §3). */
  public boolean emailCodeOffered() {
    return config.emailOffered();
  }

  public Status status() {
    Account account = accounts.current().map(a -> new Account(a.accountId(), a.provider(), a.email(), a.name(),
        a.organization(), a.state(), a.signedInAt(), a.revalidateBy(), a.verificationPending())).orElse(null);
    ThisDevice device = devices.stored().map(s -> new ThisDevice(s.key().id(), s.accountLabel(),
        s.accountKey() == null || !s.accountKey().contains(":") ? null
            : s.accountKey().substring(0, s.accountKey().indexOf(':')))).orElse(null);
    return new Status(config.offered(), account, device, account == null ? null : reconfirmations.ownDue(), true, true);
  }

  /**
   * Starts confirming who the signed-in person is again (docs/teams.md §4): the browser round of a sign-in, whose
   * certificate the Team Service keeps for the hosts of what is shared with this computer.
   */
  public SignIn reconfirm() {
    if (accounts.current().filter(a -> com.gaterook.teams.protocol.EmailIdentity.PROVIDER.equals(a.provider()))
        .isPresent()) {
      // The owner's decision of 2026-11-21: an account of an emailed code proves its address when a computer signs
      // in, and hosts don't ask it to again.
      throw ProblemException.conflict("Nothing to confirm", "An account that signs in with an emailed code "
          + "confirms its address when a computer signs in. Nothing needs confirming again.");
    }
    return signIn(signIns.reconfirm((certificate, verified) -> reconfirmations.send(certificate)));
  }

  public SignIn startSignIn(String provider, boolean sameAccount) {
    return signIn(signIns.start(provider == null ? "" : provider, sameAccount));
  }

  /** Starts a sign-in by emailed code for {@code address} (docs/teams.md §3). */
  public SignIn startEmailSignIn(String address, boolean sameAccount) {
    return signIn(signIns.startEmail(address, sameAccount));
  }

  /** The person typed the emailed code of sign-in {@code id}. */
  public SignIn submitCode(String id, String code) {
    return signIn(signIns.submitCode(id, code));
  }

  /** Asks for another emailed code for sign-in {@code id}. */
  public SignIn resendCode(String id) {
    return signIn(signIns.resendCode(id));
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
      List<com.gaterook.core.teams.internal.OrgLogs.Followed> followed = removal.followed();
      for (JsonNode d : me.get("devices")) {
        String id = d.path("id").asString("");
        boolean here = current.equals(id);
        boolean other = !here && "active".equals(d.path("state").asString(""));
        List<String> signsIn = other ? removal.signsIn(id, followed) : List.of();
        List<AdminOf> admin = other ? removal.adminOf(id, DeviceRemoval.name(d), followed).stream()
            .map(a -> new AdminOf(a.org(), a.name(), a.words(), a.fromHere(), a.need())).toList() : List.of();
        out.add(new Device(id, d.path("name").asString(""), d.path("platform").asString(""),
            d.path("appVersion").asString(""), d.path("state").asString(""), time(d, "createdAt"),
            time(d, "lastSeenAt"), here, signsIn, admin));
      }
    }
    return out;
  }

  /**
   * Removes another computer of the signed-in account (docs/teams.md §3): its sessions end, what was shared with it
   * and what it shared ends, and it stops signing for the person in the organizations' histories. A computer that
   * signs as an admin of an organization is refused, with what to do first.
   */
  public Removed removeDevice(String device) {
    if (device == null || !com.gaterook.teams.protocol.OrgOperation.isDeviceId(device)) {
      throw ProblemException.notFound("No such computer", "That computer isn't signed in to your account.");
    }
    try {
      DeviceRemoval.Removed r = removal.removeOther(device);
      return new Removed(r.device(), r.name(), r.takenOut(), r.waiting());
    } catch (TeamServiceClient.Failure f) {
      if ("root-device".equals(f.code())) {
        // An organization this computer doesn't follow yet: the service names it, and nothing was changed.
        String orgs = String.join(", ", f.orgs());
        throw ProblemException.conflict("An admin computer", "That computer signs as an admin of "
            + (orgs.isEmpty() ? "one of your organizations" : orgs) + ". Open the organization’s Team page to check its code, "
            + "then choose Remove again in Account and devices to see which signing computer can make the change.");
      }
      throw problem(f);
    } catch (IllegalStateException e) {
      throw ProblemException.conflict("Signed out", "Sign in to team features first.");
    }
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

  /**
   * A refusal of the Team Service as a problem the person reads (docs/teams.md §10): in GateRook's words for its code
   * ({@link TeamServiceWords}), never the service's own title or detail.
   */
  static ProblemException problem(TeamServiceClient.Failure f) {
    TeamServiceWords.Words w = TeamServiceWords.of(f);
    if ("revalidation-pending".equals(f.code())) {
      return ProblemException.typedConflict("urn:gaterook:teams:revalidation-pending", "Verifying sign-in",
          "GateRook will retry verification with the identity provider automatically.");
    }
    if ("revalidation-required".equals(f.code())) {
      return ProblemException.typedConflict("urn:gaterook:teams:revalidation-required", w.title(), w.detail());
    }
    return switch (f.status()) {
      case 404 -> ProblemException.notFound(w.title(), w.detail());
      case 400, 413, 422 -> ProblemException.unprocessable(w.title(), w.detail(), null);
      default -> ProblemException.conflict(w.title(), w.detail());
    };
  }

  static SignIn signIn(TeamSignIns.View v) {
    return new SignIn(v.id(), v.state(), v.provider(), v.message(), v.email(), v.kind(), v.codeExpiresAt(),
        v.resendAfter());
  }

  /** For tests and diagnostics: whether an account is signed in. */
  public boolean signedIn() {
    Optional<TeamAccounts.Account> a = accounts.current();
    return a.isPresent() && a.get().state().equals("signed-in");
  }
}
