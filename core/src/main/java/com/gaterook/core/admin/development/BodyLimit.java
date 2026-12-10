package com.gaterook.core.admin.development;

import com.gaterook.core.admin.ApiRequestException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import java.util.Locale;
import org.springframework.context.annotation.Configuration;
import org.springframework.http.HttpStatus;
import org.springframework.web.servlet.HandlerInterceptor;
import org.springframework.web.servlet.config.annotation.InterceptorRegistry;
import org.springframework.web.servlet.config.annotation.WebMvcConfigurer;

/**
 * The server accepts a JSON body of any size, so the request that carries pictures ({@code POST
 * /api/development/issues}: up to 15 MiB of pictures as base64, a little over 20 MiB) is refused by its declared length
 * before the body is read; one sent in chunks, of no declared length, is refused as well (411). The pictures' own
 * counts and sizes are checked when it is decoded. Run messages allow 35 MiB for base64 screenshots and text.
 * Markdown uploads allow up to 2 MiB of JSON and GitHub links 8 KiB.
 */
@Configuration
class BodyLimit implements WebMvcConfigurer {

  /** 15 MiB of pictures as base64 plus the text of an issue. */
  static final long MAX_BODY = 21L * 1024 * 1024 + 512 * 1024;

  static final long MESSAGE_BODY = 35L * 1024 * 1024;
  static final long FILES_BODY = 2L * 1024 * 1024;
  static final long GITHUB_BODY = 8L * 1024;
  /** A browser answer: a picture of at most 1 MiB as base64, or 256 KiB of a response body, and its text. */
  static final long BROWSER_ANSWER_BODY = 4L * 1024 * 1024;
  /** 15 MiB of pictures in base64 plus the bounded prompt and clarification history. */
  static final long DRAFT_BODY = 20L * 1024 * 1024 + 160L * 1024;

  @Override
  public void addInterceptors(InterceptorRegistry registry) {
    // An issue's text with its pictures: a new one, or a field changed in the issue tab.
    registry.addInterceptor(limit(MAX_BODY)).addPathPatterns("/api/development/issues", "/api/development/issue/fields");
    registry.addInterceptor(limit(DRAFT_BODY)).addPathPatterns("/api/development/issues/draft");
    registry.addInterceptor(limit(MESSAGE_BODY)).addPathPatterns("/api/development/runs",
        "/api/development/runs/{id}/messages");
    registry.addInterceptor(limit(FILES_BODY)).addPathPatterns(SkillSetsController.PATH);
    registry.addInterceptor(limit(GITHUB_BODY)).addPathPatterns(SkillSetsController.GITHUB);
    registry.addInterceptor(limit(BROWSER_ANSWER_BODY)).addPathPatterns(BrowserHostController.ANSWERS);
  }

  private static HandlerInterceptor limit(long maximum) {
    return new HandlerInterceptor() {
      @Override
      public boolean preHandle(HttpServletRequest request, HttpServletResponse response, Object handler) {
        check(request, maximum);
        return true;
      }
    };
  }

  /** Checks the wire size before JSON decoding. */
  static void check(HttpServletRequest request, long maximum) {
    if (!"POST".equals(request.getMethod())) {
      return;
    }
    String encoding = request.getHeader("Transfer-Encoding");
    if ((encoding != null && encoding.toLowerCase(Locale.ROOT).contains("chunked"))
        || (maximum != MAX_BODY && request.getContentLengthLong() < 0)) {
      throw new ApiRequestException(HttpStatus.LENGTH_REQUIRED, "Length required",
          "Send the request with its length (Content-Length).", null);
    }
    if (request.getContentLengthLong() <= maximum) return;
    if (maximum == DRAFT_BODY) {
      throw new ApiRequestException(HttpStatus.CONTENT_TOO_LARGE, "Draft too large",
          "Shorten the prompt or answers, or use smaller pictures (15 MiB total).", null);
    }
    if (maximum == MESSAGE_BODY) {
      throw new ApiRequestException(HttpStatus.CONTENT_TOO_LARGE, "Message too large",
          "Send at most 25 MiB of attachments in one message.", "/attachments");
    } else if (maximum == GITHUB_BODY) {
      throw new ApiRequestException(HttpStatus.CONTENT_TOO_LARGE, "GitHub link too large",
          "Send at most 8 KiB of JSON with the skill set name and GitHub link.", "/url");
    } else if (maximum == FILES_BODY) {
      throw new ApiRequestException(HttpStatus.CONTENT_TOO_LARGE, "Skill set too large",
          "Send at most 2 MiB of JSON with the selected Markdown files.", "/files");
    } else {
      throw new ApiRequestException(HttpStatus.CONTENT_TOO_LARGE, "Too large", "An issue with its pictures can be at "
          + "most 20 MiB.", null);
    }
  }
}
