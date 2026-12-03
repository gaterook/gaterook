package com.gaterook.teams.protocol;

import java.security.interfaces.ECPublicKey;

/**
 * A key that signs operations of an organization's log (docs/teams.md §6): a device key, whose id is its RFC 7638
 * thumbprint, or an organization's recovery key, whose id is {@code recovery:} and its thumbprint. Signatures are the
 * 64-byte low-s ES256 signatures of {@link EcKeys#sign}.
 */
public interface OrgSigner {

  /** The id that names this signer in a root set and in a JWS's {@code kid}. */
  String id();

  ECPublicKey publicKey();

  /** An ES256 signature of {@code data}, low-s, in the 64-byte JOSE form. */
  byte[] sign(byte[] data);

  /** A device key as a signer of operations. */
  static OrgSigner of(DeviceKey key) {
    return new OrgSigner() {
      @Override
      public String id() {
        return key.id();
      }

      @Override
      public ECPublicKey publicKey() {
        return key.publicKey();
      }

      @Override
      public byte[] sign(byte[] data) {
        return key.sign(data);
      }
    };
  }
}
