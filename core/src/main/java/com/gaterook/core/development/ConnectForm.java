package com.gaterook.core.development;

import java.util.List;

/**
 * The questions a tracker asks to connect: its address and then the fields below. A {@code secret} field is the
 * token: it is written once and never read back; {@code text} and {@code url} fields are kept as settings.
 *
 * @param baseUrlHint     what the address looks like ({@code https://acme.atlassian.net})
 * @param baseUrlRequired whether the address must be typed (GitHub knows its own)
 * @param signIn          the sign-in in the browser offered beside the token, or {@code null} when there is none
 */
public record ConnectForm(String baseUrlHint, boolean baseUrlRequired, List<Field> fields, SignIn signIn) {

  /** @param kind {@code text}, {@code url} or {@code secret} */
  public record Field(String id, String label, String kind, String hint, boolean required) {}

  /**
   * Connecting by signing in in the browser instead of typing a token, for one deployment of the tracker only: Jira
   * Cloud ("Sign in with Atlassian") and github.com ("Sign in with GitHub"). Jira Data Center and GitHub Enterprise
   * Server connect with a token.
   *
   * @param deployment the deployment a sign-in connects ({@code cloud})
   * @param hint       what the sign-in allows and where it goes, for the form
   */
  public record SignIn(boolean available, String label, String deployment, String hint) {}

  public ConnectForm {
    fields = List.copyOf(fields);
  }

  public ConnectForm(String baseUrlHint, boolean baseUrlRequired, List<Field> fields) {
    this(baseUrlHint, baseUrlRequired, fields, null);
  }

  public ConnectForm withSignIn(SignIn offered) {
    return new ConnectForm(baseUrlHint, baseUrlRequired, fields, offered);
  }
}
