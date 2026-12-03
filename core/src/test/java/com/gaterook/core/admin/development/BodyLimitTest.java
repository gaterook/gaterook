package com.gaterook.core.admin.development;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatCode;
import static org.assertj.core.api.Assertions.catchThrowableOfType;

import com.gaterook.core.admin.ApiRequestException;
import org.junit.jupiter.api.Test;
import org.springframework.http.HttpStatus;
import org.springframework.mock.web.MockHttpServletRequest;

/** The issue that carries pictures is read only with a declared length, and only up to its cap. */
class BodyLimitTest {

  private static MockHttpServletRequest post() {
    return new MockHttpServletRequest("POST", "/api/development/issues");
  }

  @Test
  void aBodySentInChunksIsRefusedAndAnEmptyOrDeclaredOneIsNot() {
    MockHttpServletRequest chunked = post();
    chunked.addHeader("Transfer-Encoding", "Chunked");
    assertThat(catchThrowableOfType(ApiRequestException.class, () -> BodyLimit.check(chunked)).status())
        .isEqualTo(HttpStatus.LENGTH_REQUIRED);

    MockHttpServletRequest large = new MockHttpServletRequest("POST", "/api/development/issues") {
      @Override
      public long getContentLengthLong() {
        return BodyLimit.MAX_BODY + 1;
      }
    };
    assertThat(catchThrowableOfType(ApiRequestException.class, () -> BodyLimit.check(large)).status())
        .isEqualTo(HttpStatus.CONTENT_TOO_LARGE);

    MockHttpServletRequest declared = post();
    declared.setContent("{\"title\":\"Totals overflow\"}".getBytes());
    assertThatCode(() -> BodyLimit.check(declared)).doesNotThrowAnyException();
    assertThatCode(() -> BodyLimit.check(post())).as("an empty POST").doesNotThrowAnyException();
    MockHttpServletRequest read = new MockHttpServletRequest("GET", "/api/development/issues");
    read.addHeader("Transfer-Encoding", "chunked");
    assertThatCode(() -> BodyLimit.check(read)).doesNotThrowAnyException();
  }
}
