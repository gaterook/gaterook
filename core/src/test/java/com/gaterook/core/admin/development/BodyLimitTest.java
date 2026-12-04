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
    assertThat(catchThrowableOfType(ApiRequestException.class, () -> BodyLimit.check(chunked, BodyLimit.MAX_BODY)).status())
        .isEqualTo(HttpStatus.LENGTH_REQUIRED);

    MockHttpServletRequest large = new MockHttpServletRequest("POST", "/api/development/issues") {
      @Override
      public long getContentLengthLong() {
        return BodyLimit.MAX_BODY + 1;
      }
    };
    assertThat(catchThrowableOfType(ApiRequestException.class, () -> BodyLimit.check(large, BodyLimit.MAX_BODY)).status())
        .isEqualTo(HttpStatus.CONTENT_TOO_LARGE);

    MockHttpServletRequest declared = post();
    declared.setContent("{\"title\":\"Totals overflow\"}".getBytes());
    assertThatCode(() -> BodyLimit.check(declared, BodyLimit.MAX_BODY)).doesNotThrowAnyException();
    assertThatCode(() -> BodyLimit.check(post(), BodyLimit.MAX_BODY)).as("an empty POST").doesNotThrowAnyException();
    MockHttpServletRequest read = new MockHttpServletRequest("GET", "/api/development/issues");
    read.addHeader("Transfer-Encoding", "chunked");
    assertThatCode(() -> BodyLimit.check(read, BodyLimit.MAX_BODY)).doesNotThrowAnyException();
  }

  @Test
  void aRunMessageRequiresABoundedLengthBeforeReadingScreenshots() {
    String path = "/api/development/runs/run-1/messages";
    MockHttpServletRequest large = new MockHttpServletRequest("POST", path) {
      @Override public long getContentLengthLong() { return BodyLimit.MESSAGE_BODY + 1; }
    };
    assertThat(catchThrowableOfType(ApiRequestException.class, () -> BodyLimit.check(large, BodyLimit.MESSAGE_BODY)).status())
        .isEqualTo(HttpStatus.CONTENT_TOO_LARGE);
    MockHttpServletRequest unknown = new MockHttpServletRequest("POST", path);
    assertThat(catchThrowableOfType(ApiRequestException.class, () -> BodyLimit.check(unknown, BodyLimit.MESSAGE_BODY)).status())
        .isEqualTo(HttpStatus.LENGTH_REQUIRED);
  }

  @Test
  void aDraftAllowsPicturesAndRequiresABoundedDeclaredLength() {
    String path = "/api/development/issues/draft";
    MockHttpServletRequest large = new MockHttpServletRequest("POST", path) {
      @Override public long getContentLengthLong() { return BodyLimit.DRAFT_BODY + 1; }
    };
    assertThat(catchThrowableOfType(ApiRequestException.class, () -> BodyLimit.check(large, BodyLimit.DRAFT_BODY)).status())
        .isEqualTo(HttpStatus.CONTENT_TOO_LARGE);
    MockHttpServletRequest unknown = new MockHttpServletRequest("POST", path);
    assertThat(catchThrowableOfType(ApiRequestException.class, () -> BodyLimit.check(unknown, BodyLimit.DRAFT_BODY)).status())
        .isEqualTo(HttpStatus.LENGTH_REQUIRED);
    MockHttpServletRequest withPicture = new MockHttpServletRequest("POST", path) {
      @Override public long getContentLengthLong() { return 5 * 1024 * 1024; }
    };
    assertThatCode(() -> BodyLimit.check(withPicture, BodyLimit.DRAFT_BODY)).doesNotThrowAnyException();
  }

  @Test
  void aSkillImportHasItsOwnSmallerLimitBeforeJsonIsDecoded() {
    MockHttpServletRequest large = new MockHttpServletRequest("POST", SkillSetsController.PATH) {
      @Override public long getContentLengthLong() { return 2L * 1024 * 1024 + 1; }
    };
    assertThat(catchThrowableOfType(ApiRequestException.class, () -> BodyLimit.check(large, BodyLimit.FILES_BODY)).status())
        .isEqualTo(HttpStatus.CONTENT_TOO_LARGE);
  }

  @Test
  void aGitHubLinkHasAnEightKiBRequestLimit() {
    MockHttpServletRequest request = new MockHttpServletRequest("POST", SkillSetsController.GITHUB);
    request.setContent(new byte[(int) BodyLimit.GITHUB_BODY + 1]);
    assertThat(catchThrowableOfType(ApiRequestException.class, () -> BodyLimit.check(request, BodyLimit.GITHUB_BODY)).status())
        .isEqualTo(HttpStatus.CONTENT_TOO_LARGE);
  }

}
