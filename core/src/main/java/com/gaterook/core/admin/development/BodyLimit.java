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
 * The server accepts a JSON body of any size, so the one request that carries pictures ({@code POST
 * /api/development/issues}: up to 15 MiB of pictures as base64, a little over 20 MiB) is refused by its declared length
 * before the body is read; one sent in chunks, of no declared length, is refused as well (411). The pictures' own
 * counts and sizes are checked when it is decoded.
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
        check(request);
        return true;
      }
    }).addPathPatterns("/api/development/issues");
  }

  /** Refuses a POST sent in chunks, or declared larger than {@link #MAX_BODY}. */
  static void check(HttpServletRequest request) {
    if (!"POST".equals(request.getMethod())) {
      return;
    }
    String encoding = request.getHeader("Transfer-Encoding");
    if (encoding != null && encoding.toLowerCase(Locale.ROOT).contains("chunked")) {
      throw new ApiRequestException(HttpStatus.LENGTH_REQUIRED, "Length required", "Send the issue with its length "
          + "(Content-Length), not in chunks.", null);
    }
    if (request.getContentLengthLong() > MAX_BODY) {
      throw new ApiRequestException(HttpStatus.CONTENT_TOO_LARGE, "Too large", "An issue with its pictures can be at "
          + "most 20 MiB.", null);
    }
  }
}
