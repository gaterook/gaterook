package com.gaterook.core.teams.internal;

import java.util.Map;
import java.util.regex.Pattern;

/**
 * What GateRook says when the Team Service refuses something (docs/teams.md §10): its own words for every code the
 * service's API lists, and one neutral sentence with the code for any other. Nothing the service writes, neither its
 * title nor its detail, reaches a person or an agent: a refusal is read by its code alone.
 */
public final class TeamServiceWords {

  /** A refusal in GateRook's words: a short title and a sentence or two of what to do. */
  public record Words(String title, String detail) {}

  private static final String MEMBERSHIP = "Company settings › Membership › Edit";
  private static final Pattern CODE = Pattern.compile("[a-z][a-z0-9-]{0,39}");

  private static final Words SIGNED_OUT = new Words("Signed out", "GateRook Teams signed this computer out. Sign in "
      + "again from Teamwork › Overview.");
  private static final Words SIGN_IN_AGAIN = new Words("Sign in again", "This computer's sign-in to GateRook Teams "
      + "ended. Sign in again from Teamwork › Overview.");
  private static final Words NOT_UNDERSTOOD = new Words("Not understood", "GateRook's team service didn't take what "
      + "this computer sent. Updating GateRook may help.");
  private static final Words CHANGED = new Words("Changed meanwhile", "This changed meanwhile. Reload the page and try "
      + "again.");
  private static final Words NEWER = new Words("Changed meanwhile", "A newer version of this exists already. Reload "
      + "the page and try again.");
  private static final Words OTHER_ORG = new Words("Another organization", "This belongs to another organization.");

  private static final Map<String, Words> BY_CODE = Map.ofEntries(
      // Sessions and signatures of requests.
      Map.entry("unauthorized", SIGNED_OUT),
      Map.entry("invalid-token", SIGNED_OUT),
      Map.entry("invalid-dpop-proof", SIGN_IN_AGAIN),
      Map.entry("use-dpop-nonce", new Words("Try again", "GateRook's team service asked for the request again. Try "
          + "again.")),
      Map.entry("session-revoked", SIGNED_OUT),
      Map.entry("session-expired", new Words("Signed out", "The sign-in to GateRook Teams ran out. Sign in again from "
          + "Teamwork › Overview.")),
      Map.entry("revalidation-required", new Words("Confirm the sign-in", "GateRook Teams wants this computer's "
          + "sign-in confirmed again. Sign in again with the same account to continue sharing.")),
      // HTTP's own answers.
      Map.entry("forbidden", new Words("Not allowed", "GateRook Teams doesn't let you do this.")),
      Map.entry("not-found", new Words("Not found", "GateRook's team service doesn't know this any more: it may have "
          + "been removed. Reload the page.")),
      Map.entry("conflict", new Words("Already there", "This exists already, or it changed meanwhile. Reload the page "
          + "and try again.")),
      Map.entry("gone", new Words("No longer there", "This is no longer available.")),
      Map.entry("rate-limited", new Words("Too many requests", "Too many requests in a short time. Try again in a few "
          + "minutes.")),
      Map.entry("too-large", new Words("Too large", "This is too large for GateRook's team service.")),
      Map.entry("unsupported-media-type", NOT_UNDERSTOOD),
      Map.entry("method-not-allowed", NOT_UNDERSTOOD),
      Map.entry("invalid-request", NOT_UNDERSTOOD),
      Map.entry("precondition-required", CHANGED),
      Map.entry("precondition-failed", CHANGED),
      Map.entry("unavailable", new Words("Team service busy", "GateRook's team service can't take this right now. Try "
          + "again in a moment.")),
      Map.entry("internal-error", new Words("Team service problem", "GateRook's team service ran into a problem. Try "
          + "again later.")),
      // The protocol library's codes: what a signed statement or a token said wasn't taken.
      Map.entry("malformed", NOT_UNDERSTOOD),
      Map.entry("bad-signature", new Words("Signature not accepted", "GateRook's team service didn't accept this "
          + "computer's signature. Sign in again from Teamwork › Overview.")),
      Map.entry("bad-nonce", SIGN_IN_AGAIN),
      Map.entry("stale", new Words("Too old", "This took too long, or this computer's clock is off. Check the date and "
          + "time, then try again.")),
      Map.entry("wrong-issuer", new Words("Sign-in not accepted", "GateRook Teams doesn't take a sign-in from that "
          + "identity provider.")),
      Map.entry("wrong-audience", new Words("Sign-in not accepted", "The sign-in was made for another application. "
          + "Sign in again from Teamwork › Overview.")),
      Map.entry("unknown-key", new Words("Sign-in not accepted", "The identity provider's sign-in couldn't be checked "
          + "right now. Try again in a few minutes.")),
      Map.entry("wrong-type", NOT_UNDERSTOOD),
      Map.entry("wrong-context", NOT_UNDERSTOOD),
      Map.entry("unknown-device", new Words("Unknown computer", "GateRook Teams doesn't know this computer's key. Sign "
          + "in again from Teamwork › Overview.")),
      Map.entry("not-allowed", new Words("Not allowed", "GateRook Teams doesn't allow this.")),
      Map.entry("unsupported", NOT_UNDERSTOOD),
      // The service's own codes.
      Map.entry("bad-challenge", new Words("Sign-in took too long", "The sign-in took too long or was used already. "
          + "Start it again.")),
      Map.entry("wrong-scope", OTHER_ORG),
      Map.entry("wrong-request", new Words("Doesn't match", "This doesn't match the request it answers. Reload the "
          + "page and try again.")),
      Map.entry("wrong-recipient", new Words("For someone else", "This was made for another person or computer.")),
      Map.entry("wrong-account", new Words("Another account", "This belongs to another account than the one signed "
          + "in.")),
      Map.entry("wrong-device", new Words("Another computer", "This needs the computer it was made for.")),
      Map.entry("replayed", new Words("Sent already", "This was sent once already.")),
      Map.entry("not-a-member", new Words("Not a member", "This person isn't a member of the organization.")),
      Map.entry("not-admitted", new Words("Not allowed in this organization", "This address isn't of the company's "
          + "domains or tenants. Invite it as someone outside the company, which an admin allows under " + MEMBERSHIP
          + " (Allow external members).")),
      Map.entry("not-allowed-to-invite", new Words("Can't invite", "Only an admin invites people who aren't members "
          + "of the organization yet, or adds people to a team: a host shares with people already in the team.")),
      Map.entry("not-origin-device", new Words("Another computer", "Only the computer this was shared from can "
          + "change it.")),
      Map.entry("invitation-mismatch", new Words("Invitation for another address", "The invitation is for another "
          + "address than the one your identity provider confirms. Sign in with the invited account.")),
      Map.entry("policy-forbids", new Words("Not allowed by policy", "The organization's policy doesn't allow this.")),
      Map.entry("invalid-policy", new Words("Policy not valid", "These policy settings can't be used. Check them and "
          + "try again.")),
      Map.entry("looser-than-org", new Words("Looser than the organization", "A team's settings may only be stricter "
          + "than the organization's.")),
      Map.entry("member-limit", new Words("Member limit reached", "This organization has as many members as it may "
          + "have (" + com.gaterook.core.teams.Organizations.DEFAULT_MEMBER_LIMIT + " unless support raised it). "
          + "Contact " + com.gaterook.core.teams.Organizations.SUPPORT + " to add more.")),
      Map.entry("device-revoked", new Words("Computer removed", "This computer was removed from GateRook Teams. Sign "
          + "in again to use it as a new computer.")),
      Map.entry("root-device", new Words("An admin computer", "That computer signs as an admin of an organization. "
          + "Open Account and devices on another of your signing computers to remove it, or ask an admin to help.")),
      Map.entry("guest-not-supported", new Words("Guest accounts can't sign in", "Sign in with the account of your "
          + "own organization, not as a guest of another.")),
      Map.entry("no-organization", new Words("Work account needed", "A company needs a work account: sign in with "
          + "your company's Google Workspace or Microsoft 365 account.")),
      Map.entry("not-signed-in-to-source", new Words("Work account needed", "Trust a Microsoft tenant while signed "
          + "in with a work account of it. Any admin can trust a domain.")),
      Map.entry("members-behind", new Words("Members need a newer GateRook", "Before a domain is trusted, every "
          + "member's computer needs a GateRook that reads it. " + MEMBERSHIP + " names who has to update.")),
      Map.entry("update-required", new Words("Update GateRook", "This company's history needs a newer GateRook on "
          + "the computer this is for. Once GateRook is updated there, try again.")),
      Map.entry("reconfirmation-required", new Words("Confirm who you are", "Your identity has to be confirmed again: "
          + "open Teamwork › Overview and choose Confirm who I am.")),
      Map.entry("stale-sequence", NEWER),
      Map.entry("stale-version", NEWER),
      Map.entry("stale-offer", NEWER),
      Map.entry("wrong-mode", new Words("Not for this share", "This doesn't apply to a share of this kind.")),
      Map.entry("not-opted-in", new Words("Not served by hosts", "This share isn't served by the organization's "
          + "hosts.")),
      Map.entry("not-a-proxy", new Words("Not a host", "That computer doesn't serve shares of the organization.")),
      Map.entry("not-a-relay", new Words("Not a relay", "That computer isn't a relay of the organization.")),
      Map.entry("relay-offline", new Words("Relay offline", "The organization's relay is offline right now. Try again "
          + "later.")),
      Map.entry("organization-changed", new Words("Sign in again", "Your account's organization changed at your "
          + "identity provider. Sign in again from Teamwork › Overview.")),
      Map.entry("device-limit", new Words("Too many computers", "This account has as many computers as it may. Open "
          + "Account and devices from the account menu on a signed-in computer. Remove one, then sign in again.")),
      Map.entry("too-many-invitees", new Words("Too many people at once", "That's more people than one account may "
          + "invite in a day. Invite fewer at a time.")),
      // Sign-in by emailed code.
      Map.entry("email-code-not-offered", new Words("Use your work account", "GateRook emails codes only to "
          + "personal addresses at public mail services such as Outlook, Yahoo or iCloud. Sign in with Google or "
          + "Microsoft for this address.")),
      Map.entry("wrong-code", new Words("Wrong code", "That isn't the code GateRook emailed. Check it and try "
          + "again.")),
      Map.entry("code-expired", new Words("Code expired", "The code ran out, was used or was replaced by a newer one. "
          + "Ask for a new code.")),
      Map.entry("email-code-account", new Words("Not for an emailed code", "Somebody who signs in with a code GateRook "
          + "emails can't administer a company, host, relay or receive a copy of credentials.")),
      Map.entry("host-required", new Words("Only a host", "Clients use what admins and hosts share: only a host "
          + "shares an endpoint with a team they're in, or receives a copy. An admin can make you a host on the "
          + "organization's Team page.")),
      Map.entry("admin-required", new Words("Only an admin", "Only an admin of the organization gives a copy, shares "
          + "with all of it or adds people to it. A host shares by remote access with the teams they're in, with "
          + "people already in them.")),
      Map.entry("last-admin", new Words("The last admin", "An organization always keeps an admin. Make someone else an "
          + "admin first.")),
      // The organization's signed log.
      Map.entry("op-required", NOT_UNDERSTOOD),
      Map.entry("signer-not-allowed", new Words("Not allowed", "This computer may not sign this for the "
          + "organization.")),
      Map.entry("wrong-org", OTHER_ORG),
      Map.entry("expired", new Words("Expired", "This has expired.")),
      Map.entry("proposal-required", new Words("Needs more admins", "This needs the signatures of more admins: it "
          + "waits for them.")),
      Map.entry("proposal-limit", new Words("Too many changes wait", "Twenty changes of this organization already "
          + "wait for other admins. Sign or withdraw some of them first.")),
      Map.entry("overtaken", new Words("Changed meanwhile", "Something was removed in the organization after this "
          + "was signed, so it no longer counts. Reload the page, and make the change again if you still want it.")),
      Map.entry("signed-already", new Words("Signed already", "You signed this already.")),
      Map.entry("exists", new Words("Already there", "This exists already.")),
      Map.entry("unknown-account", new Words("Unknown account", "GateRook Teams doesn't know this account.")),
      Map.entry("unknown-certificate", new Words("Sign in again", "GateRook Teams doesn't know this computer's "
          + "sign-in. Sign in again from Teamwork › Overview.")),
      Map.entry("address-mismatch", new Words("Another address", "The address isn't the one your identity provider "
          + "confirms.")),
      Map.entry("organization-mismatch", OTHER_ORG),
      Map.entry("invitation-not-accepted", new Words("Not accepted yet", "The invitation hasn't been accepted yet.")),
      Map.entry("request-not-pending", new Words("Decided already", "This request was decided already.")),
      Map.entry("offer-mismatch", new Words("Changed meanwhile", "The share's offer changed meanwhile. Reload the "
          + "page and try again.")),
      Map.entry("not-a-team-member", new Words("Not in the team", "This person isn't a member of the team.")),
      Map.entry("leave-organizations-first", new Words("Leave the organizations first", "Leave your organizations "
          + "first; then the account can be deleted.")));

  private TeamServiceWords() {}

  /** GateRook's words for {@code f}: by its code, or by its status when the service named none. */
  public static Words of(TeamServiceClient.Failure f) {
    String code = f.code();
    if (f.status() == 0) {
      // Nothing answered: the client's own codes, never an exception's text or the service's address.
      return "interrupted".equals(code) ? new Words("Interrupted", "The request to GateRook's team service was "
          + "interrupted. Try again.") : new Words("Team Service unreachable", "The team service didn't answer. Check "
              + "the connection and try again.");
    }
    if ("external".equals(code) || "not-admitted".equals(code) && f.getMessage() != null
        && f.getMessage().contains("external")) {
      // The company admits nobody outside its domains: what its admin can change.
      return new Words("Not allowed in this organization", "This company doesn't allow people outside its domains. An "
          + "admin can turn on Allow external members under " + MEMBERSHIP + ".");
    }
    Words known = BY_CODE.get(code);
    if (known != null) {
      return known;
    }
    return switch (f.status()) {
      case 401 -> SIGNED_OUT;
      case 404 -> BY_CODE.get("not-found");
      case 429 -> BY_CODE.get("rate-limited");
      default -> new Words("Refused by the team service", "GateRook's team service refused this"
          + (CODE.matcher(code).matches() ? " (" + code + ")." : "."));
    };
  }

  /** Whether {@code code} has words of its own here (tests: every code the service's API lists has). */
  static boolean worded(String code) {
    return BY_CODE.containsKey(code);
  }

  /** {@link #of} as one sentence, for a message that has its own title. */
  public static String sentence(TeamServiceClient.Failure f) {
    return of(f).detail();
  }
}
