package com.gaterook.connectors.ssh;

import com.gaterook.connector.api.ConnectionConfig;
import com.gaterook.connector.api.ConnectorException;
import java.time.Duration;
import java.util.Locale;
import tools.jackson.databind.JsonNode;

/**
 * The SSH tunnel of a database connection as {@link SshTunnels} uses it: the {@code sshTunnel} section that
 * {@code tunnel.schema.json} adds to the connector's form. Secrets are only named here (the pointers under
 * {@code /sshTunnel/credentials}); their values come from the call's {@code SecretResolver}.
 *
 * @param target          the SSH server and the user GateRook signs in as
 * @param credentials     how it signs in, the SSH connector's methods
 * @param hostKeys        the SSH server's trusted keys, pinned by Test connection's Trust ({@code /sshTunnel/hostKeys})
 * @param legacyAlgorithms ssh-rsa (SHA-1), CBC ciphers and hmac-sha1 for an old SSH server
 */
record SshTunnelSettings(SshSettings.Target target, SshSettings.Credentials credentials,
    SshSettings.HostKeyConfig hostKeys, boolean legacyAlgorithms) {

  static final String POINTER = "/sshTunnel";
  /** TCP and key exchange with the SSH server, as the SSH connector's default. */
  static final Duration CONNECT_TIMEOUT = Duration.ofSeconds(10);

  private static final String USER = "^[A-Za-z_][A-Za-z0-9_.-]{0,63}$";

  /** Whether the connection goes through an SSH server: its section names one. */
  static boolean configured(ConnectionConfig cfg) {
    JsonNode t = cfg.config() == null ? null : cfg.config().path("sshTunnel");
    return t != null && t.isObject() && !t.path("host").asString("").isBlank();
  }

  /** The settings of a connection that has a tunnel ({@link #configured}). */
  static SshTunnelSettings of(ConnectionConfig cfg) throws ConnectorException {
    JsonNode t = cfg.config().path("sshTunnel");
    String host = t.path("host").asString("").strip();
    if (host.startsWith("[") && host.endsWith("]") && host.length() > 2) {
      host = host.substring(1, host.length() - 1);
    }
    if (host.isEmpty() || host.length() > 253
        || host.chars().anyMatch(ch -> ch <= ' ' || ch == '/' || ch == '@' || ch == '[' || ch == ']' || ch == 0x7f)) {
      throw ConnectorException.badInput("The SSH tunnel's host must be a host name or an address.");
    }
    JsonNode portNode = t.path("port");
    int port = portNode.isMissingNode() || portNode.isNull() ? 22 : portNode.asInt(-1);
    if (port < 1 || port > 65535) {
      throw ConnectorException.badInput("The SSH tunnel's port must be 1–65535.");
    }
    String user = t.path("username").asString("").strip();
    if (!user.matches(USER)) {
      throw ConnectorException.badInput("The SSH tunnel's user must be a user name such as deploy.");
    }
    JsonNode credentials = t.path("credentials");
    if (!credentials.isObject()) {
      throw ConnectorException.badInput("Choose how GateRook signs in to the SSH tunnel's server.");
    }
    SshSettings.Credentials c = SshSettings.credentials(credentials, POINTER + "/credentials");
    return new SshTunnelSettings(new SshSettings.Target(host.toLowerCase(Locale.ROOT), port, user), c,
        SshSettings.hostKeys(t.path("hostKeys"), POINTER + "/hostKeys"), t.path("legacyAlgorithms").asBoolean(false));
  }

  /** {@code deploy@bastion.example.com:22}. */
  String label() {
    return target.label();
  }

  /** "deploy · private key": how this tunnel signs in, for Test connection. */
  String signIn() {
    String how = switch (credentials.method()) {
      case VAULT_SSH_CA -> "Vault SSH CA certificate, valid " + credentials.vault().ttl().toMinutes() + " min";
      case PRIVATE_KEY -> credentials.certificate() == null ? "private key" : "private key and certificate";
      case PASSWORD -> "password";
    };
    return target.username() + " · " + how;
  }
}
