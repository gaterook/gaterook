package com.gaterook.core.development;

import java.util.List;
import java.util.regex.Pattern;

/**
 * A sign-in to a tracker in the browser, as the pages follow it. The renderer names it by {@code flowId} only: Electron
 * opens its page, and no code or token of it ever reaches a page.
 *
 * @param state      {@code waiting} for the browser; {@code choose-site} when the Atlassian account allowed GateRook on
 *                   several Jira sites and one is to be chosen from {@code sites}; {@code done} with the
 *                   {@code connection}; {@code failed} with the {@code error} to show; or {@code cancelled}
 * @param sites      the sites to choose from, empty otherwise
 * @param connection  the connection made or signed in again, once {@code done}
 * @param accountName the name of the account that signed in, as the tracker reports it, while {@code choose-site} and
 *                    once {@code done}: Jira's display name, GitHub's name or else its login; {@code null} when the
 *                    tracker reported none and never an email address
 */
public record SignInView(String flowId, String kind, String state, List<Site> sites, ConnectionView connection,
    String error, String accountName) {

  private static final Pattern EMAIL = Pattern.compile("[^\\s@]+@[^\\s@]+");

  /** A Jira Cloud site the account allowed GateRook on. */
  public record Site(String cloudId, String name, String url) {}

  public SignInView {
    sites = sites == null ? List.of() : List.copyOf(sites);
    String line = accountName == null ? "" : accountName.replaceAll("\\p{Cntrl}+", " ").strip();
    accountName = line.isEmpty() || EMAIL.matcher(line).find() ? null : line.substring(0, Math.min(line.length(), 128));
  }
}
