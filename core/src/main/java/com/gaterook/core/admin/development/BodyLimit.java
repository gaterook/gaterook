package com.gaterook.core.admin.development;

import com.gaterook.core.admin.ApiRequestException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import java.util.Locale;
import org.springframework.context.annotation.Configuration;
import org.springframework.http.HttpStatus;
import org.springframework.web.method.HandlerMethod;
import org.springframework.web.servlet.HandlerInterceptor;
import org.springframework.web.servlet.config.annotation.InterceptorRegistry;
import org.springframework.web.servlet.config.annotation.WebMvcConfigurer;

/**
 * The server accepts a JSON body of any size, so the request that carries pictures ({@code POST
 * /api/development/issues}: up to 15 MiB of pictures as base64, a little over 20 MiB) is refused by its declared length
 * before the body is read; one sent in chunks, of no declared length, is refused as well (411). The pictures' own
 * counts and sizes are checked when it is decoded. Imported Markdown documents have a separate 2 MiB wire limit.
 */
@Configuration
class BodyLimit implements WebMvcConfigurer {

  /** 15 MiB of pictures as base64 plus the text of an issue. */
  static final long MAX_BODY = 21L * 1024 * 1024 + 512 * 1024;

  @Override
  public void addInterceptors(InterceptorRegistry registry) {
    registry.addInterceptor(new HandlerInterceptor() {
      @Override
      public boolean preHandle(HttpServletRequest request, HttpServletResponse response, Object handler) {
        check(request, handler instanceof HandlerMethod method && method.getBeanType() == SkillSetsController.class);
        return true;
      }
    }).addPathPatterns("/api/development/issues", SkillSetsController.PATH);
  }

  /** Refuses a POST sent in chunks, or declared larger than {@link #MAX_BODY}. */
  static void check(HttpServletRequest request, boolean skills) {
    if (!"POST".equals(request.getMethod())) {
      return;
    }
    String encoding = request.getHeader("Transfer-Encoding");
    if ((encoding != null && encoding.toLowerCase(Locale.ROOT).contains("chunked"))
        || (skills && request.getContentLengthLong() < 0)) {
      throw new ApiRequestException(HttpStatus.LENGTH_REQUIRED, "Length required",
          "Send the request with its length (Content-Length).", null);
    }
    if (skills && request.getContentLengthLong() > 2L * 1024 * 1024) {
      throw new ApiRequestException(HttpStatus.CONTENT_TOO_LARGE, "Skill set too large",
          "Send at most 2 MiB of JSON with the selected Markdown files.", "/files");
    } else if (request.getContentLengthLong() > MAX_BODY) {
      throw new ApiRequestException(HttpStatus.CONTENT_TOO_LARGE, "Too large", "An issue with its pictures can be at "
          + "most 20 MiB.", null);
    }
  }
}
