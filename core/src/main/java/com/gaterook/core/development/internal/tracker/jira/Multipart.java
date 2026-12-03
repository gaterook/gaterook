package com.gaterook.core.development.internal.tracker.jira;

import com.gaterook.core.development.CreateRequest;
import java.io.ByteArrayOutputStream;
import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;
import java.util.HexFormat;
import java.util.List;

/**
 * A {@code multipart/form-data} body written by hand (the guarded client sends bytes only): one {@code file} part per
 * picture. The file names are GateRook's own ({@code screenshot-1.png}), never the renderer's, so nothing in a header
 * line can be injected.
 */
final class Multipart {

  private static final SecureRandom RANDOM = new SecureRandom();

  private final String boundary;
  private final byte[] body;

  private Multipart(String boundary, byte[] body) {
    this.boundary = boundary;
    this.body = body;
  }

  static Multipart of(List<CreateRequest.Image> images) {
    byte[] random = new byte[12];
    RANDOM.nextBytes(random);
    return of("----gaterook" + HexFormat.of().formatHex(random), images);
  }

  static Multipart of(String boundary, List<CreateRequest.Image> images) {
    ByteArrayOutputStream out = new ByteArrayOutputStream();
    for (CreateRequest.Image image : images) {
      write(out, "--" + boundary + "\r\nContent-Disposition: form-data; name=\"file\"; filename=\"" + image.name()
          + "\"\r\nContent-Type: " + image.mimeType() + "\r\n\r\n");
      out.writeBytes(image.data());
      write(out, "\r\n");
    }
    write(out, "--" + boundary + "--\r\n");
    return new Multipart(boundary, out.toByteArray());
  }

  String contentType() {
    return "multipart/form-data; boundary=" + boundary;
  }

  byte[] body() {
    return body;
  }

  private static void write(ByteArrayOutputStream out, String text) {
    out.writeBytes(text.getBytes(StandardCharsets.US_ASCII));
  }
}
