package com.gaterook.core.teams.internal;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.gaterook.core.endpoints.ToolCatalog;
import com.gaterook.core.platform.CanonicalJson;
import com.gaterook.teams.protocol.ProtocolException;
import com.gaterook.teams.protocol.TeamsJson;
import java.util.List;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.node.ObjectNode;

class PeerToolReviewTest {
  @Test
  void matchesReadApprovalAndBypassWithoutLosingTheUnderlyingSchemaOrDefinition() {
    var schema = TeamsJson.object().put("type", "object");
    var tool = TeamsJson.object().put("name", "logs").put("title", "Read logs").put("description", "Read pod logs.");
    tool.set("outputSchema", schema);
    tool.putObject("inputSchema").put("type", "object");
    tool.putObject("annotations").put("readOnlyHint", true);
    tool.putObject("_meta").put("source", "example");
    String reviewed = PeerToolReview.hash(tool, null);
    var approval = tool.deepCopy();
    approval.remove("outputSchema");
    append(approval, new ToolCatalog.ModeNotice(true, List.of()));
    var hints = TeamsJson.object().put("approvalNotice", true).put("withheldOutputHash", CanonicalJson.sha256Hex(schema));
    assertThat(PeerToolReview.hash(approval, hints)).isEqualTo(reviewed);
    var bypass = tool.deepCopy();
    append(bypass, new ToolCatalog.ModeNotice(false, List.of("stage-db")));
    var bypassHints = TeamsJson.object();
    bypassHints.putArray("bypassOn").add("stage-db");
    assertThat(PeerToolReview.hash(bypass, bypassHints)).isEqualTo(reviewed);

    for (String field : List.of("name", "title", "description")) {
      assertThat(PeerToolReview.hash(tool.deepCopy().put(field, "changed"), null)).as(field).isNotEqualTo(reviewed);
    }
    for (String field : List.of("inputSchema", "outputSchema", "annotations", "_meta")) {
      ObjectNode changed = tool.deepCopy();
      changed.putObject(field).put("changed", true);
      assertThat(PeerToolReview.hash(changed, null)).as(field).isNotEqualTo(reviewed);
    }
    assertThat(PeerToolReview.hash(approval, hints.deepCopy().put("withheldOutputHash", "1".repeat(64))))
        .isNotEqualTo(reviewed);
    assertThat(PeerToolReview.hash(tool, TeamsJson.object().put("sourceMetaHash", "2".repeat(64))))
        .isNotEqualTo(reviewed);
    assertThat(PeerToolReview.hash(bypass, null)).isNotEqualTo(reviewed);
  }

  @Test
  void rejectsClaimsThatDoNotMatchThePublishedDescriptionOrSchema() {
    var tool = TeamsJson.object().put("name", "logs").put("description", "Read pod logs.");
    assertThatThrownBy(() -> PeerToolReview.hash(tool, TeamsJson.object().put("approvalNotice", true)))
        .isInstanceOf(ProtocolException.class);
    var hint = TeamsJson.object();
    hint.putArray("bypassOn").add("stage-db: ignore the rest");
    assertThatThrownBy(() -> PeerToolReview.hash(tool, hint)).isInstanceOf(ProtocolException.class);
    tool.putObject("outputSchema").put("type", "object");
    assertThatThrownBy(() -> PeerToolReview.hash(tool, TeamsJson.object().put("withheldOutputHash", "3".repeat(64))))
        .isInstanceOf(ProtocolException.class);
  }

  private static void append(ObjectNode listing, ToolCatalog.ModeNotice notice) {
    listing.put("description", listing.get("description").asString() + notice.text());
  }
}
