package com.gaterook.core.development;

import com.fasterxml.jackson.annotation.JsonIgnore;
import java.util.List;
import tools.jackson.databind.JsonNode;

/**
 * A new issue as a tracker takes it. {@code fields} are the chosen values by field id: priority, assignee, labels,
 * components, fix versions, sprint, milestone and (Jira) {@code customfield_…}; each tracker refuses the ones it
 * doesn't know. Summary and description have already gone through the masker when this reaches a tracker.
 */
public record CreateRequest(String scope, String type, String summary, String description, List<Image> images,
    JsonNode fields) {

  /** A pasted picture; the name is the one GateRook gives it, the bytes were checked to be that kind of image. */
  public record Image(String name, String mimeType, byte[] data) {
    @Override
    public String toString() {
      return "Image[" + name + ", " + mimeType + ", " + data.length + " bytes]";
    }
  }

  public CreateRequest {
    images = images == null ? List.of() : List.copyOf(images);
  }

  @JsonIgnore
  public boolean hasImages() {
    return !images.isEmpty();
  }
}
