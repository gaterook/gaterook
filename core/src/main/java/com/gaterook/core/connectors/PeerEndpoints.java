package com.gaterook.core.connectors;

import com.gaterook.connector.api.ConnectorException;
import com.gaterook.connector.api.ConnectorManifest;
import com.gaterook.connector.api.ToolDefinition;
import com.gaterook.connector.api.ToolDefinition.Mode;
import com.gaterook.core.platform.CanonicalJson;
import java.time.Duration;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * The connection type of a share received from a teammate (docs/teams.md §7): a <b>peer endpoint</b>. Its tools are
 * not this computer's: they come from the host's signed remote catalog, and a call of one runs on the host's GateRook.
 * Like an external MCP server's, they are the connection's own, and what runs without a person here holds only for
 * the definition it was set for.
 *
 * <p>A peer tool has three modes: Off, <b>Forward</b> (the call leaves this computer without asking its person, and
 * the host's rules decide) and Approval (this computer's person approves each call first). There is no Bypass: Forward
 * is kept as Read only for a tool the host's catalog marks read-only, and as the mode that asks nobody here for every
 * other tool, whose calls the host holds for its own person. A tool whose approval the host left to the recipient has
 * no Forward at all.
 */
public final class PeerEndpoints {

  /** The connector type id. */
  public static final String TYPE = "peer-endpoint";

  /** The recipient's time for admission, opening the channel, authenticating the host and verifying its catalog. */
  public static final Duration SESSION_SETUP_TIMEOUT = Duration.ofSeconds(30);

  /** Implemented by a local connector backed by a received grant and its verified catalog. */
  public interface SessionSetup {
    void connectForCall(Duration timeout) throws ConnectorException;
  }

  /**
   * The member of {@link ToolDefinition#declared()} that marks a peer tool and says who approves a call of it that
   * needs approval: {@code host} or {@code recipient}.
   */
  public static final String APPROVES = "approves";

  public static final String REVIEW_HASH = "peerReviewHash";

  /** Policy-independent identity from the verified catalog, when its host supports it. */
  public static String reviewedDefinition(ToolDefinition tool) {
    return tool(tool) ? tool.declared().path(REVIEW_HASH).asString(null) : null;
  }

  /** The binding written before catalogs distinguished the tool definition from current approval rules. */
  public static String legacyReviewedDefinition(ToolDefinition tool) {
    if (!tool(tool)) return null;
    ObjectNode old = ((ObjectNode) tool.declared()).deepCopy();
    old.remove(REVIEW_HASH);
    return CanonicalJson.sha256Hex(old);
  }

  private PeerEndpoints() {}

  public static boolean is(String type) {
    return TYPE.equals(type);
  }

  public static boolean is(ConnectorManifest manifest) {
    return manifest != null && TYPE.equals(manifest.id());
  }

  /** Whether {@code tool} comes from a teammate's share. */
  public static boolean tool(ToolDefinition tool) {
    JsonNode declared = tool == null ? null : tool.declared();
    return declared != null && declared.path(APPROVES).isString();
  }

  /** Whether the host left the approval of this tool's calls to the recipient: this computer asks its person. */
  public static boolean recipientApproves(ToolDefinition tool) {
    return tool(tool) && !"host".equals(tool.declared().path(APPROVES).asString(""));
  }

  /**
   * The stored mode that is Forward for a peer tool: Read only for one the host's catalog marks read-only, the mode
   * that asks nobody here for one whose calls the host approves, and {@code null} for one this computer's person
   * approves (it has no Forward).
   */
  public static Mode forward(ToolDefinition tool) {
    if (tool.nature() == ToolDefinition.Nature.READ && tool.readOnlyModeAllowed()) {
      return Mode.READ_ONLY;
    }
    return recipientApproves(tool) ? null : Mode.BYPASS;
  }

  /** Whether {@code mode} is one a peer tool can have: Off, Approval, or its Forward. */
  public static boolean allows(ToolDefinition tool, Mode mode) {
    return mode == Mode.OFF || mode == Mode.APPROVAL || mode == forward(tool);
  }

  /** A mode of a peer tool as a person reads it. */
  public static String label(ToolDefinition tool, Mode mode) {
    return switch (mode) {
      case OFF -> "Off";
      case APPROVAL -> "Approval";
      case READ_ONLY, BYPASS -> "Forward";
    };
  }

  /**
   * Whether {@code tool} is a teammate's tool that {@code mode} forwards: its calls go to the other computer, whose
   * rules decide, whichever of the two modes stores Forward.
   */
  public static boolean forwarded(ToolDefinition tool, Mode mode) {
    return tool(tool) && (mode == Mode.READ_ONLY || mode == Mode.BYPASS);
  }
}
