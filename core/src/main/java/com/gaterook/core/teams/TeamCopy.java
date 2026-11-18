package com.gaterook.core.teams;

import java.time.Instant;
import java.util.List;

/** What the person sees of a copy this computer received (docs/teams.md §8, §13). */
public final class TeamCopy {

  private TeamCopy() {}

  /**
   * What became of a copy this home received.
   *
   * @param version    the share version of the package held here ({@code 0} while none arrived)
   * @param hash       the SHA-256 of that package: adding or updating names it, so what is added is what was shown
   * @param applied    the version its endpoint and connections were made from, or {@code null} until it is added
   * @param endpoint   that endpoint, while it exists
   * @param suspended  its lease ran out: it serves nothing until a new lease comes
   * @param leaseUntil until when the lease held here lets it run
   * @param update     a later package waits for the person's review
   * @param hosted     this computer holds it as a host of the team or organization it was given for, and so serves
   *                   it to their clients by remote access (docs/teams.md §6)
   */
  public record State(long version, String hash, Long applied, String endpoint, boolean suspended,
      Instant leaseUntil, boolean update, boolean hosted) {

    /** A copy this computer holds without serving it on, or doesn't hold yet. */
    public State(long version, String hash, Long applied, String endpoint, boolean suspended, Instant leaseUntil,
        boolean update) {
      this(version, hash, applied, endpoint, suspended, leaseUntil, update, false);
    }
  }

  /** What adding or updating a copy made: its endpoint, its connections and the import's warnings. */
  public record Added(String endpoint, List<String> connections, List<String> warnings) {}
}
