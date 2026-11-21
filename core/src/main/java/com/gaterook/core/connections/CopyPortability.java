package com.gaterook.core.connections;

import com.gaterook.connector.api.ConnectorManifest;
import com.gaterook.connectors.cloudauth.CloudCredentials;
import com.gaterook.core.connections.internal.LocalBindings;
import com.gaterook.core.connectors.ConnectorRegistry;
import com.gaterook.core.platform.Taint;
import com.gaterook.core.secrets.SecretInfo;
import com.gaterook.core.secrets.SecretOwner;
import com.gaterook.core.secrets.SecretService;
import java.nio.file.InvalidPathException;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import org.springframework.stereotype.Service;

/**
 * Which connections a teammate's copy can take to another computer, and what goes with each (docs/teams.md §8): the
 * person sharing is told this before they confirm, and the package then takes exactly that. A setting that reads this
 * computer's files, profiles or stores goes sealed when its contents can stand in for the file on the other computer
 * (an SSH key, a kubeconfig, the keys of an AWS profile, a Vault KV value); a connection that runs a program, uses a
 * sign-in of this computer or works on a database file there can't go, and is named with the reason.
 *
 * <p>Remote access needs none of this: its tools run here.
 */
@Service
public class CopyPortability {

  /**
   * What goes sealed with a connection.
   *
   * @param kind    {@code ssh-key-file}, {@code kubeconfig-file}, {@code aws-profile} or {@code vault-secret}
   * @param pointer the setting it fills
   * @param from    what it reads, as the connection's settings name it: a path, a profile, a store
   * @param words   what goes, in the sharer's words: never a value
   */
  public record Send(String kind, String pointer, String from, String words) {}

  /**
   * One connection as a copy takes it.
   *
   * @param version the connection's settings version this was read from
   * @param skip    why it stays on this computer, in the sharer's words; {@code null} when it can go
   */
  public record Assessment(String connectionId, String name, String type, long version, List<Send> sends,
      String skip) {
    public boolean shareable() {
      return skip == null;
    }
  }

  private final ConnectionConfigs configs;
  private final ConnectorRegistry registry;
  private final SecretService secrets;
  private final CloudCredentials cloud;

  public CopyPortability(ConnectionConfigs configs, ConnectorRegistry registry, SecretService secrets,
      CloudCredentials cloud) {
    this.configs = configs;
    this.registry = registry;
    this.secrets = secrets;
    this.cloud = cloud;
  }

  /** What a copy takes of connection {@code connectionId}, read now. */
  public Assessment assess(String connectionId) {
    ConnectionConfigs.Stored stored = configs.byId(connectionId).orElse(null);
    if (stored == null) {
      return new Assessment(connectionId, connectionId, "", 0, List.of(), "it no longer exists");
    }
    var c = stored.config();
    if (!stored.verified()) {
      return skipped(stored, "it was changed outside GateRook");
    }
    registry.awaitInstalled(c.type());
    var type = registry.type(c.type()).orElse(null);
    if (type == null || !type.usable()) {
      return skipped(stored, "its connector isn't available on this computer");
    }
    if (type.kind() == ConnectorManifest.Kind.MCP_SERVER) {
      return skipped(stored, "it is an MCP server, which each computer sets up for itself");
    }
    var schema = registry.manifest(c.type()).orElseThrow().configSchema();
    Map<String, SecretInfo> infos = new LinkedHashMap<>();
    List<String> skips = new ArrayList<>();
    stored.secretIds().forEach((field, id) -> {
      SecretInfo info = secrets.get(id);
      if (SecretOwner.connection(connectionId).equals(info.owner()) && field.equals(info.field())) {
        infos.put(field, info);
      } else {
        skips.add("its " + com.gaterook.core.connections.internal.SecretFields.displayName(field)
            + " is a secret of another connection");
      }
    });
    LocalBindings.Assessment a = LocalBindings.assess(c.config(), schema, infos, context(stored));
    if (a.skip() != null) {
      skips.addFirst(a.skip());
    }
    return new Assessment(connectionId, c.name(), c.type(), c.version(), a.sends().stream()
        .map(s -> new Send(s.kind(), s.pointer(), s.from(), s.words())).toList(), skips.isEmpty() ? null
        : skips.getFirst());
  }

  private static Assessment skipped(ConnectionConfigs.Stored stored, String why) {
    var c = stored.config();
    return new Assessment(c.id(), c.name(), c.type(), c.version(), List.of(), why);
  }

  /** What the rules read besides a connection's settings: this computer's home, its AWS profiles, the secret. */
  LocalBindings.Context context(ConnectionConfigs.Stored stored) {
    return new LocalBindings.Context() {
      @Override
      public Path home() {
        String home = System.getProperty("user.home");
        try {
          return home == null || home.isBlank() ? null : Path.of(home).toAbsolutePath().normalize();
        } catch (InvalidPathException e) {
          return null;
        }
      }

      @Override
      public LocalBindings.AwsKeys awsKeys(String name) {
        CloudCredentials.ProfileKeys keys = cloud.profileKeys(name);
        return new LocalBindings.AwsKeys(keys.kind(), keys.accessKeyId(), keys.secretAccessKey());
      }

      @Override
      public Optional<String> secretText(String pointer) {
        if (!stored.secretIds().containsKey(pointer)) {
          return Optional.empty();
        }
        Taint taint = new Taint();
        try (var resolver = secrets.resolver(SecretOwner.connection(stored.config().id()), stored.secretIds().keySet(),
            taint); var secret = resolver.secret(pointer)) {
          return Optional.of(secret.unsafeString());
        } catch (com.gaterook.connector.api.SecretUnavailableException | RuntimeException e) {
          return Optional.empty();
        } finally {
          taint.clear();
        }
      }
    };
  }
}
