package com.gaterook.core.mcp.internal.web;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

import com.gaterook.core.development.BrowserHost;
import com.gaterook.core.development.RunBrowser;
import com.gaterook.core.mcp.internal.JsonRpc;
import com.gaterook.core.platform.SchemaValidator;
import java.time.Clock;
import java.util.List;
import java.util.Optional;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.mock.web.MockHttpServletRequest;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;
import tools.jackson.databind.node.ObjectNode;

class RunBrowserControllerTest {
  private final JsonMapper json = JsonMapper.builder().build();
  private final RunBrowser browser = mock(RunBrowser.class);
  private final RunBrowser.Access access = mock(RunBrowser.Access.class);
  private final RunBrowserController controller = new RunBrowserController(browser,
      new RequestBudget(64 * 1024, Clock.systemUTC()), json, new SchemaValidator());

  @BeforeEach
  void active() {
    when(browser.authenticate("active")).thenReturn(Optional.of(access));
    when(access.runId()).thenReturn("run-1");
  }

  @Test
  void aBatchAnswersEachResultInOrderAndEndsWithWhatStoppedIt() throws Exception {
    when(access.batch(any(), eq("1"))).thenReturn(new RunBrowser.Batch(List.of(
        new RunBrowser.Result("Clicked.", null, null), new RunBrowser.Result("The viewport.", "AAAA", "image/jpeg")),
        new BrowserHost.Failure("stale_ref", "Take a new snapshot.")));
    JsonNode result = post(batch("""
        [{"name":"browser_click","input":{"ref":"e1"}},{"name":"browser_take_screenshot","input":{}},
         {"name":"browser_snapshot","input":{}}]""")).path("result");
    assertThat(result.path("isError").asBoolean()).isFalse();
    assertThat(result.path("content")).extracting(c -> c.path("type").asString() + ":" + c.path("text").asString(""))
        .containsExactly("text:[1] browser_click\nClicked.", "text:[2] browser_take_screenshot\nThe viewport.",
            "image:", "text:[3] browser_snapshot stopped the batch: stale_ref: Take a new snapshot.");

    // When the first action fails, the batch fails as that call would.
    when(access.batch(any(), eq("1"))).thenReturn(new RunBrowser.Batch(List.of(),
        new BrowserHost.Failure("not_granted", "Ask for it.")));
    result = post(batch("[{\"name\":\"browser_snapshot\",\"input\":{}}]")).path("result");
    assertThat(result.path("isError").asBoolean()).isTrue();
    assertThat(result.at("/content/0/text").asString()).isEqualTo("not_granted: Ask for it.");
  }

  @Test
  void eachActionMustMatchItsOwnToolAndNoneMayWaitForThePerson() throws Exception {
    for (String actions : List.of("[{\"name\":\"browser_click\",\"input\":{\"ref\":7}}]",
        "[{\"name\":\"browser_snapshot\",\"input\":{}},{\"name\":\"browser_request_takeover\","
            + "\"input\":{\"reason\":\"Sign in\"}}]",
        "[{\"name\":\"browser_batch\",\"input\":{\"actions\":[]}}]", "[{\"name\":\"browser_open\",\"input\":{}}]",
        "[]")) {
      assertThat(post(batch(actions)).at("/error/code").asInt()).as(actions).isEqualTo(JsonRpc.INVALID_PARAMS);
    }
    verify(access, times(0)).batch(any(), anyString());
  }

  @Test
  void personalControlsAcceptOnlySelectedActionsAndNeverAcceptWindowHandlesOrTabTargets() throws Exception {
    String tab = "browser_user_tab";
    for (String invalid : List.of("{\"action\":\"open_link\"}", "{\"action\":\"open_link\",\"ref\":\"l0\"}",
        "{\"action\":\"connect\",\"origin\":\"https://example.com\"}", "{\"action\":\"scroll_up\",\"ref\":\"l1\"}",
        "{\"action\":\"evaluate\"}")) {
      assertThat(post(call(tab, invalid)).at("/error/code").asInt()).as(invalid).isEqualTo(JsonRpc.INVALID_PARAMS);
    }
    assertThat(post(call("desktop_window", "{\"action\":\"focus\",\"windowId\":123}"))
        .at("/error/code").asInt()).isEqualTo(JsonRpc.INVALID_PARAMS);
    for (String invalid : List.of("{\"action\":\"press_button\"}", "{\"action\":\"focus\",\"button\":\"Save\"}",
        "{\"action\":\"press_button\",\"button\":\" \"}", "{\"action\":\"press_button\",\"button\":\"OK\\nCancel\"}",
        "{\"action\":\"press_button\",\"button\":\"Save\\r\"}", "{\"action\":\"press_button\",\"button\":\"A\\u202eB\"}")) {
      assertThat(post(call("desktop_window", invalid)).at("/error/code").asInt()).as(invalid)
          .isEqualTo(JsonRpc.INVALID_PARAMS);
    }
    assertThat(post(batch("[{\"name\":\"browser_user_tab\",\"input\":{\"action\":\"connect\"}}]"))
        .at("/error/code").asInt()).isEqualTo(JsonRpc.INVALID_PARAMS);
    verify(access, never()).call(anyString(), any(), anyString());
    when(access.call(eq(tab), any(), anyString())).thenReturn(new RunBrowser.Result("Done.", null, null));
    assertThat(post(call(tab, "{\"action\":\"open_link\",\"ref\":\"l167\"}"))
        .at("/result/content/0/text").asString()).isEqualTo("Done.");
    when(access.call(eq("desktop_window"), any(), anyString())).thenReturn(new RunBrowser.Result("Done.", null, null));
    assertThat(post(call("desktop_window", "{\"action\":\"press_button\",\"button\":\"Save\"}"))
        .at("/result/content/0/text").asString()).isEqualTo("Done.");
  }

  @Test
  void computerUseAcceptsOnlyAnOptionalAppNameOrBundleIdentifierForEachWindowAction() throws Exception {
    for (String app : List.of("", "  ", " Preview", "Preview ", "Preview\u00a0", "Preview\n", "Foo\tBar",
        "A\u202eB", "Test\u2029Title", "123", ".", "..", "/Applications/Preview.app", "a\\b", "x".repeat(101),
        "🚀".repeat(51))) {
      String invalid = json.writeValueAsString(json.createObjectNode().put("action", "focus").put("app", app));
      assertThat(post(call("desktop_window", invalid)).at("/error/code").asInt()).as(invalid)
          .isEqualTo(JsonRpc.INVALID_PARAMS);
    }
    verify(access, never()).call(anyString(), any(), anyString());
    when(access.call(eq("desktop_window"), any(), anyString())).thenReturn(new RunBrowser.Result("Done.", null, null));
    for (String action : List.of("focus", "left", "right", "maximize", "list_buttons", "press_button", "screenshot")) {
      String app = action.equals("screenshot") ? "com.apple.Preview" : "Adobe Photoshop 2025";
      ObjectNode args = json.createObjectNode().put("action", action).put("app", app);
      if (action.equals("press_button")) args.put("button", "Save");
      assertThat(post(call("desktop_window", json.writeValueAsString(args))).at("/result/content/0/text").asString())
          .as(action).isEqualTo("Done.");
      verify(access).call("desktop_window", args, "1");
    }
  }

  @Test
  void aScreenshotTakesNoDisplayWindowHandleOrPathAndReturnsAnInlineImage() throws Exception {
    for (String extra : List.of("\"displayId\":123", "\"filename\":\"shot.jpg\"", "\"button\":\"Allow\"",
        "\"pid\":42", "\"title\":\"Document\"", "\"windowScope\":\"forged\"", "\"app\":42", "\"app\":null")) {
      assertThat(post(call("desktop_window", "{\"action\":\"screenshot\"," + extra + "}"))
          .at("/error/code").asInt()).as(extra).isEqualTo(JsonRpc.INVALID_PARAMS);
    }
    assertThat(post(batch("[{\"name\":\"desktop_window\",\"input\":{\"action\":\"screenshot\"}}]"))
        .at("/error/code").asInt()).isEqualTo(JsonRpc.INVALID_PARAMS);
    verify(access, never()).call(anyString(), any(), anyString());
    verify(access, never()).batch(any(), anyString());
    when(access.call(eq("desktop_window"), any(), anyString()))
        .thenReturn(new RunBrowser.Result("Approved.", "AAAA", "image/jpeg"));
    JsonNode content = post(call("desktop_window", "{\"action\":\"screenshot\"}")).at("/result/content");
    assertThat(content.at("/0/text").asString()).isEqualTo("Approved.");
    assertThat(content.at("/1/type").asString()).isEqualTo("image");
    assertThat(content.at("/1/mimeType").asString()).isEqualTo("image/jpeg");
    assertThat(content.at("/1/data").asString()).isEqualTo("AAAA");
  }

  private ObjectNode batch(String actions) {
    ObjectNode request = call("browser_batch", "{}");
    ((ObjectNode) request.at("/params/arguments")).set("actions", json.readTree(actions));
    return request;
  }

  private ObjectNode call(String name, String args) {
    ObjectNode request = json.createObjectNode().put("jsonrpc", "2.0").put("id", 1).put("method", "tools/call");
    request.putObject("params").put("name", name).set("arguments", json.readTree(args));
    return request;
  }

  private JsonNode post(ObjectNode body) throws Exception {
    MockHttpServletRequest request = new MockHttpServletRequest("POST", RunBrowser.PATH);
    request.addHeader("Authorization", "Bearer active");
    request.setContentType("application/json");
    request.setContent(json.writeValueAsBytes(body));
    return json.readTree(controller.post(request).getBody());
  }
}
