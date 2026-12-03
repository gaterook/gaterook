package com.gaterook.core.mcp.internal.web;

import com.gaterook.core.mcp.McpGateway;
import com.gaterook.core.mcp.internal.JsonRpc;
import jakarta.servlet.http.HttpServletRequest;
import java.io.IOException;
import java.io.InputStream;
import java.util.Locale;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import tools.jackson.core.JacksonException;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;
import tools.jackson.databind.node.ObjectNode;

/** One authenticated MCP POST, bounded before parsing and charged to its principal. */
record McpPostBody(ObjectNode request, ResponseEntity<byte[]> rejection) {

  static final int MAX_BODY = 1 << 20;

  static McpPostBody read(HttpServletRequest http, String principal, RequestBudget budget, JsonMapper json)
      throws IOException {
    String type = http.getContentType();
    if (type == null || !McpHttpController.isJson(type)) {
      return new McpPostBody(null, ResponseEntity.status(HttpStatus.UNSUPPORTED_MEDIA_TYPE).build());
    }
    long declared = http.getContentLengthLong();
    if (declared > MAX_BODY) {
      return new McpPostBody(null, ResponseEntity.status(HttpStatus.CONTENT_TOO_LARGE).build());
    }
    if (declared > 0 && !budget.charge(principal, declared)) {
      return overBudget(budget, json);
    }
    byte[] body;
    try (InputStream in = http.getInputStream()) {
      body = in.readNBytes(MAX_BODY + 1);
    }
    if (body.length > MAX_BODY) {
      return new McpPostBody(null, ResponseEntity.status(HttpStatus.CONTENT_TOO_LARGE).build());
    }
    // A chunked body declares no length: counted once it is read, and what the declaration undercounted too.
    if (body.length > Math.max(0, declared) && !budget.charge(principal,
        body.length - Math.max(0, declared))) {
      return overBudget(budget, json);
    }
    JsonNode root;
    try {
      root = json.readTree(body);
    } catch (JacksonException e) {
      return error(json, 400, JsonRpc.PARSE_ERROR, "Parse error");
    }
    if (root == null || root.isArray()) {
      return error(json, 400, JsonRpc.INVALID_REQUEST, "Batch requests are not supported");
    }
    if (!root.isObject()) {
      return error(json, 400, JsonRpc.INVALID_REQUEST, "A request is one JSON object");
    }
    return new McpPostBody((ObjectNode) root, null);
  }

  private static McpPostBody overBudget(RequestBudget budget, JsonMapper json) {
    return error(json, 429, JsonRpc.OVER_BUDGET, String.format(Locale.ROOT, "This token or grant has sent %,d MiB "
        + "of requests this hour, its budget. Try again later.", budget.bytesPerHour() >> 20));
  }

  private static McpPostBody error(JsonMapper json, int status, int code, String message) {
    return new McpPostBody(null, write(json, status, McpGateway.error(code, message)));
  }

  static ResponseEntity<byte[]> write(JsonMapper json, int status, ObjectNode body) {
    return ResponseEntity.status(status).contentType(MediaType.APPLICATION_JSON)
        .header(HttpHeaders.CACHE_CONTROL, "no-store").body(json.writeValueAsBytes(body));
  }
}
