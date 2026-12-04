package com.gaterook.core.platform.boot;

import com.gaterook.core.platform.Bootstrap;
import com.gaterook.core.platform.BuildFlags;
import com.gaterook.core.platform.LaunchSecret;
import java.security.SecureRandom;
import java.util.Base64;
import org.springframework.core.env.Environment;

/**
 * The bootstrap of a core started without Electron: {@code mvn spring-boot:run}, the IDE, {@code ng serve} in front of
 * it, and the tests (ARCHITECTURE.md §2.4). Only with {@code gateway.dev=true} and never in a release build; the launch
 * secret comes from {@code GW_DEV_INTERNAL_SECRET} (or the property {@code gateway.dev.launch-secret}, for tests). A
 * test that needs an OS-protected keyset gives its file key as {@code gateway.dev.file-key}, as the bootstrap line would.
 */
final class DevBootstrap {

  static final String SECRET_ENV = "GW_DEV_INTERNAL_SECRET";
  static final String SECRET_PROPERTY = "gateway.dev.launch-secret";
  static final String FILE_KEY_PROPERTY = "gateway.dev.file-key";

  private DevBootstrap() {}

  /** Whether the launcher may skip stdin: a dev run with its secret in the environment. */
  static boolean requestedByLauncher() {
    return !BuildFlags.RELEASE && Boolean.getBoolean("gateway.dev") && System.getenv(SECRET_ENV) != null;
  }

  static Bootstrap from(Environment environment) {
    boolean dev = environment.getProperty("gateway.dev", Boolean.class, false);
    if (BuildFlags.RELEASE || !dev) {
      throw new GatewayStartupException(StartupReason.BOOTSTRAP_TIMEOUT, "No bootstrap: the core must be started by "
          + "GateRook (development builds: -Dgateway.dev=true and " + SECRET_ENV + ")");
    }
    String secret = environment.getProperty(SECRET_PROPERTY, System.getenv(SECRET_ENV) == null ? ""
        : System.getenv(SECRET_ENV));
    LaunchSecret launchSecret;
    try {
      launchSecret = LaunchSecret.fromBase64Url(secret);
    } catch (IllegalArgumentException e) {
      throw new GatewayStartupException(StartupReason.BOOTSTRAP_INVALID, SECRET_ENV
          + " must be at least " + LaunchSecret.MIN_KEY_BYTES + " bytes of base64url (openssl rand -base64 32 | tr '+/' '-_')");
    }
    int port = environment.getProperty("server.port", Integer.class, 7465);
    int publicPort = environment.getProperty("gateway.public-port", Integer.class, 7466);
    String encodedKey = environment.getProperty(FILE_KEY_PROPERTY);
    byte[] fileKey = null;
    try {
      fileKey = encodedKey == null ? null : Bootstrap.decodeFileKey(encodedKey.toCharArray());
      return new Bootstrap(launchSecret, randomNonce(), fileKey, "off", port, publicPort, true);
    } catch (IllegalArgumentException e) {
      throw new GatewayStartupException(StartupReason.BOOTSTRAP_INVALID, FILE_KEY_PROPERTY + ": " + e.getMessage());
    } finally {
      if (fileKey != null) {
        java.util.Arrays.fill(fileKey, (byte) 0);
      }
    }
  }

  private static String randomNonce() {
    byte[] bytes = new byte[16];
    new SecureRandom().nextBytes(bytes);
    return Base64.getUrlEncoder().withoutPadding().encodeToString(bytes);
  }
}
