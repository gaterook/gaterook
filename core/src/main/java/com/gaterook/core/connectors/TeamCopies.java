package com.gaterook.core.connectors;

import com.gaterook.connector.api.ConnectionConfig;
import com.gaterook.connector.api.ToolDefinition.Mode;
import tools.jackson.databind.JsonNode;

/**
 * A connection that a teammate's <b>copy</b> brought to this computer (docs/teams.md §8): it is a shared object of the
 * grant, marked in its metadata ({@value #KEY}), which only the core writes and the row's MAC covers. Its settings and
 * secrets are the source's: nobody edits, duplicates, exports, backs up or shares it onwards, its tools run in their
 * package's modes or stricter ({@link #ceiling}), and it goes when the grant ends.
 *
 * <p>The marker: {@code {"grant": "gr_…", "share": "sh_…", "ceilings": {"<toolKey>": "<mode>"}, "suspended": bool}}.
 */
public final class TeamCopies {

  /** The member of a connection's metadata that marks it. */
  public static final String KEY = "teamCopy";

  private TeamCopies() {}

  /** Trusted-time admission for a grant that placed credentials on this home. */
  public interface Access {
    boolean usable(String grantId);

    default boolean usable(String grantId, boolean sourcePolicyRecorded) { return usable(grantId); }
  }

  /** Whether {@code config} is a connection a teammate's copy brought. */
  public static boolean is(ConnectionConfig config) {
    return config != null && is(config.metadata());
  }

  public static boolean is(JsonNode metadata) {
    return metadata != null && metadata.path(KEY).isObject();
  }

  /** The grant whose copy brought the connection, or {@code null}. */
  public static String grant(ConnectionConfig config) {
    return is(config) ? config.metadata().path(KEY).path("grant").asString(null) : null;
  }

  /** Whether the copy's lease ran out: its connection serves no call until a new one comes. */
  public static boolean suspended(ConnectionConfig config) {
    return is(config) && config.metadata().path(KEY).path("suspended").asBoolean(false);
  }

  /**
   * The loosest mode tool {@code toolKey} of the connection may have: the one its package gave it; Off for a tool the
   * package doesn't name. {@code null} for a connection no copy brought.
   */
  public static Mode ceiling(ConnectionConfig config, String toolKey) {
    if (!is(config)) {
      return null;
    }
    JsonNode mode = config.metadata().path(KEY).path("ceilings").path(toolKey);
    try {
      return mode.isString() ? Mode.valueOf(mode.asString()) : Mode.OFF;
    } catch (IllegalArgumentException e) {
      return Mode.OFF;
    }
  }

  /** The source's restrictions on an assigned host. Its locally editable endpoint can narrow them further. */
  public static JsonNode sourcePolicy(ConnectionConfig config) {
    return is(config) ? config.metadata().path(KEY).path("sourcePolicy") : null;
  }

  /**
   * How much a mode lets run without a person: Off nothing, Approval nothing without approval, Read only reads, Bypass
   * everything.
   */
  public static int permissiveness(Mode mode) {
    return switch (mode) {
      case OFF -> 0;
      case APPROVAL -> 1;
      case READ_ONLY -> 2;
      case BYPASS -> 3;
    };
  }

  /** Whether {@code mode} is no looser than {@code ceiling}. */
  public static boolean within(Mode mode, Mode ceiling) {
    return ceiling != null && permissiveness(mode) <= permissiveness(ceiling);
  }
}
