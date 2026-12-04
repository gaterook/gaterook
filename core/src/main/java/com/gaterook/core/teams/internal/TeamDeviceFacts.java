package com.gaterook.core.teams.internal;

import com.gaterook.core.platform.CoreBuild;
import com.gaterook.core.secrets.MasterKeyService;
import java.net.InetAddress;
import java.util.Locale;
import org.springframework.stereotype.Component;

/**
 * What enrolling this device tells the Team Service about it (its contract, {@code /v1/auth/sessions}): a short
 * computer name the person recognizes, the platform, the GateRook version, the key class and whether the master key
 * is protected by the OS. Nothing else about the computer leaves it.
 */
@Component
public class TeamDeviceFacts {

  private final MasterKeyService masterKey;

  public TeamDeviceFacts(MasterKeyService masterKey) {
    this.masterKey = masterKey;
  }

  public TeamSignIns.DeviceFacts current() {
    return new TeamSignIns.DeviceFacts(host(), platform(), CoreBuild.VERSION, protection());
  }

  private String protection() {
    try {
      String p = masterKey.status().osProtection();
      return p.equals("off") || p.equals("unavailable") ? p : "os";
    } catch (RuntimeException e) {
      return "unavailable";
    }
  }

  static String platform() {
    String os = System.getProperty("os.name", "").toLowerCase(Locale.ROOT);
    if (os.contains("mac") || os.contains("darwin")) {
      return "darwin";
    }
    return os.contains("win") ? "win32" : "linux";
  }

  static String host() {
    String name = System.getenv("COMPUTERNAME");
    if (name == null || name.isBlank()) {
      name = System.getenv("HOSTNAME");
    }
    if (name == null || name.isBlank()) {
      try {
        name = InetAddress.getLocalHost().getHostName();
      } catch (java.io.IOException | RuntimeException e) {
        name = null;
      }
    }
    if (name == null || name.isBlank() || name.equals("localhost")) {
      return "GateRook " + platform();
    }
    int dot = name.indexOf('.');
    name = dot > 0 ? name.substring(0, dot) : name;
    return name.length() > 63 ? name.substring(0, 63) : name;
  }
}
