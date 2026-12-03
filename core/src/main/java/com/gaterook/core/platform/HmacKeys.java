package com.gaterook.core.platform;

import java.security.MessageDigest;

/**
 * Port: HMAC-SHA256 with keys derived from the master keyset, one key per purpose (HKDF {@code info} =
 * {@link Purpose#info()}). Implemented by the {@code secrets} module, which owns the master key; declared here so that
 * {@code platform.RowMac}, {@code mcp.RequestStateCodec} and the handle codec don't depend on {@code secrets}.
 *
 * <p>Key material never leaves the implementation: callers get MACs, not keys. While the master key is missing
 * (locked mode, ARCHITECTURE.md §7.1) every method throws {@link IllegalStateException}.
 */
public interface HmacKeys {

  /** HMAC-SHA256 of {@code data} under the 32-byte key of {@code purpose}. */
  byte[] mac(Purpose purpose, byte[] data);

  /** Constant-time check of a MAC made by {@link #mac}. */
  default boolean verify(Purpose purpose, byte[] data, byte[] mac) {
    return mac != null && MessageDigest.isEqual(mac(purpose, data), mac);
  }

  /** What a key is for; a key of one purpose never verifies a MAC of another. */
  enum Purpose {
    /** {@code mac} column of the security-relevant rows (ARCHITECTURE.md §4). */
    ROW_MAC("row-mac/v1"),
    /** {@code requestState} of MRTR approval rounds (§5 step 11). */
    REQUEST_STATE("request-state/v1"),
    /** The AES-256-GCM key that seals the opaque cursors handed to agents ({@code ExecContext.handles()}). */
    HANDLES("handles/v1"),
    /** Unlinkable connector namespaces for work owned by an authenticated caller on a particular connection. */
    CONNECTOR_CALLER("connector-caller/v1"),
    /** MAC of the audit hash-chain head stored in {@code setting} and in every export. */
    AUDIT_HEAD("audit-head/v1"),
    /**
     * The AES-256-GCM key that seals the team credentials of this home: its device key and its sign-in tokens
     * (docs/teams.md §4, §5). Derived like the MAC keys, so it survives a rotation of the master key and dies with a
     * new one.
     */
    TEAM_SEAL("team-seal/v1");

    private final String info;

    Purpose(String info) {
      this.info = info;
    }

    /** HKDF {@code info} string; the version suffix lets a purpose move to a new key. */
    public String info() {
      return info;
    }
  }
}
