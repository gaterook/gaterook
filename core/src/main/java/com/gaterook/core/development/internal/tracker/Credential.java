package com.gaterook.core.development.internal.tracker;

import java.util.Arrays;

/**
 * Where a provider gets the token for one call: opened when a request is built and closed right after, so the value
 * is zeroed and never kept by a provider. Production credentials come from {@code SecretService.resolver(...)}
 * (stored encrypted, every value handed out tainted for the masker); {@link #of} serves a token that was typed and is
 * not stored yet (Connect tests it first).
 */
@FunctionalInterface
public interface Credential {

  Held open();

  /**
   * After the tracker refused {@code refused} (401): gets the token a new call should use, a renewed sign-in or the
   * one another call renewed meanwhile. {@code false} when there is none to try, as for a token the person made.
   *
   * @throws TrackerException when the sign-in can't be renewed, with what the person does about it
   */
  default boolean renew(char[] refused) {
    return false;
  }

  /**
   * The token a connection keeps, whose refusal its state says; a typed one being tried, or a sign-in's, says nothing
   * of a connection's token.
   */
  default boolean stored() {
    return false;
  }

  /** {@code credential}, as the token its connection keeps. */
  static Credential stored(Credential credential) {
    return new Credential() {
      @Override
      public Held open() {
        return credential.open();
      }

      @Override
      public boolean renew(char[] refused) {
        return credential.renew(refused);
      }

      @Override
      public boolean stored() {
        return true;
      }
    };
  }

  /** The token's characters until {@link #close()}. */
  interface Held extends AutoCloseable {
    char[] chars();

    @Override
    void close();
  }

  /** A credential over a copy of {@code typed}; the caller zeroes its own array. */
  static Credential of(char[] typed) {
    char[] copy = typed.clone();
    return () -> new Held() {
      @Override
      public char[] chars() {
        return copy;
      }

      @Override
      public void close() {
        // The copy lives as long as the credential: one test may build several requests from it.
      }

      @Override
      public String toString() {
        return "‹secret›";
      }
    };
  }

  /** Zeroes what {@link #of} keeps; for the caller that made it. */
  static void wipe(char[] chars) {
    Arrays.fill(chars, '\0');
  }
}
