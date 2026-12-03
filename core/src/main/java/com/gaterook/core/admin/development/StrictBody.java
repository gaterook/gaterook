package com.gaterook.core.admin.development;

import com.gaterook.core.platform.ProblemException;
import java.util.Set;
import tools.jackson.databind.JsonNode;

/**
 * A request body that has exactly the fields an endpoint names: another field (a path, a URL, an argument vector) is
 * refused with 422 instead of being ignored, so the renderer can't even try to hand the core something to run or open.
 */
final class StrictBody {

  private StrictBody() {}

  /** {@code body} as an object whose names are among {@code allowed}. */
  static JsonNode object(JsonNode body, Set<String> allowed) {
    if (body == null || !body.isObject()) {
      throw ProblemException.unprocessable("Request", "Send a JSON object.", null);
    }
    for (String name : body.propertyNames()) {
      if (!allowed.contains(name)) {
        throw ProblemException.unprocessable("Unknown field", "This request takes only " + String.join(", ",
            allowed.stream().sorted().toList()) + ".", "/" + name);
      }
    }
    return body;
  }

  /** A text field that must be present. */
  static String text(JsonNode body, String name) {
    JsonNode v = body.get(name);
    if (v == null || !v.isString()) {
      throw ProblemException.unprocessable("Field " + name, name + " is required and is text.", "/" + name);
    }
    return v.asString();
  }

  /** A whole number field that must be present. */
  static long number(JsonNode body, String name) {
    JsonNode v = body.get(name);
    if (v == null || !v.isIntegralNumber() || !v.canConvertToLong()) {
      throw ProblemException.unprocessable("Field " + name, name + " is required and is a whole number.", "/" + name);
    }
    return v.asLong();
  }
}
