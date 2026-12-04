package com.gaterook.core.development.internal.install;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.gaterook.connectors.support.egress.EgressClients;
import java.io.IOException;
import java.net.InetAddress;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Set;
import org.junit.jupiter.api.Test;

/** An installer script is fetched over https only, every redirect hop checked against the vendor's hosts. */
class GuardedScriptFetcherTest {

  private static final InstallCatalog.About NOTHING = new InstallCatalog.About(null, null, false, null);
  private static final InstallCatalog.Method METHOD = new InstallCatalog.Method("install",
      "https://vendor.example/install.sh", List.of("bash"), "install.sh", Set.of("vendor.example",
          "downloads.vendor.example"), Map.of(), NOTHING);
  private static final byte[] SCRIPT = "echo installed\n".getBytes(StandardCharsets.UTF_8);

  /** A transport that answers from a table and remembers what was asked. */
  private static final class Table implements GuardedScriptFetcher.Transport {
    final Map<String, GuardedScriptFetcher.Response> answers;
    final List<String> asked = new ArrayList<>();

    Table(Map<String, GuardedScriptFetcher.Response> answers) {
      this.answers = answers;
    }

    @Override
    public GuardedScriptFetcher.Response get(URI uri, int maxBytes) throws IOException {
      asked.add(uri.toString());
      GuardedScriptFetcher.Response r = answers.get(uri.toString());
      if (r == null) {
        throw new IOException("no route to " + uri);
      }
      return r;
    }
  }

  private static GuardedScriptFetcher.Response redirect(String to) {
    return new GuardedScriptFetcher.Response(302, to, new byte[0], false);
  }

  private static GuardedScriptFetcher.Response ok(byte[] body) {
    return new GuardedScriptFetcher.Response(200, null, body, false);
  }

  @Test
  void aScriptServedDirectlyOrThroughAllowedRedirectsIsReturnedWithItsAddresses() throws Exception {
    Table t = new Table(Map.of("https://vendor.example/install.sh",
        redirect("https://downloads.vendor.example/bootstrap.sh"), "https://downloads.vendor.example/bootstrap.sh",
        redirect("/final.sh"), "https://downloads.vendor.example/final.sh", ok(SCRIPT)));

    ScriptFetcher.Fetched fetched = new GuardedScriptFetcher(t).fetch(METHOD);

    assertThat(fetched.bytes()).isEqualTo(SCRIPT);
    assertThat(fetched.urls()).containsExactly("https://vendor.example/install.sh",
        "https://downloads.vendor.example/bootstrap.sh", "https://downloads.vendor.example/final.sh");
  }

  @Test
  void aRedirectToAnotherHostIsRefusedBeforeItIsRequested() {
    for (String evil : List.of("https://evil.example/install.sh", "https://vendor.example.evil.example/x",
        "https://vendor.example@evil.example/x", "https://evil.example:443/x", "https://127.0.0.1/x",
        "https://169.254.169.254/latest", "https://vendor.example:8443/x", "https://user@vendor.example/x",
        "https://VENDOR.EXAMPLE./x")) {
      Table t = new Table(Map.of("https://vendor.example/install.sh", redirect(evil)));

      assertThatThrownBy(() -> new GuardedScriptFetcher(t).fetch(METHOD)).as(evil)
          .isInstanceOf(ScriptFetcher.FetchException.class);
      assertThat(t.asked).as("only the first address was asked for " + evil).containsExactly(
          "https://vendor.example/install.sh");
    }
  }

  @Test
  void everyHopIsCheckedNotOnlyTheFirstRedirect() {
    Table t = new Table(Map.of("https://vendor.example/install.sh", redirect("https://downloads.vendor.example/a"),
        "https://downloads.vendor.example/a", redirect("https://evil.example/b")));

    assertThatThrownBy(() -> new GuardedScriptFetcher(t).fetch(METHOD)).isInstanceOf(
        ScriptFetcher.FetchException.class).hasMessageContaining("evil.example");
    assertThat(t.asked).containsExactly("https://vendor.example/install.sh", "https://downloads.vendor.example/a");
  }

  @Test
  void plainHttpIsRefusedAsARedirectAndAsTheMethodsOwnAddress() {
    Table t = new Table(Map.of("https://vendor.example/install.sh", redirect("http://vendor.example/install.sh")));
    assertThatThrownBy(() -> new GuardedScriptFetcher(t).fetch(METHOD)).hasMessageContaining("https");
    assertThat(t.asked).hasSize(1);

    InstallCatalog.Method http = new InstallCatalog.Method("install", "http://vendor.example/install.sh",
        List.of("bash"), "install.sh", Set.of("vendor.example"), Map.of(), NOTHING);
    Table none = new Table(Map.of());
    assertThatThrownBy(() -> new GuardedScriptFetcher(none).fetch(http)).hasMessageContaining("https");
    assertThat(none.asked).isEmpty();
  }

  @Test
  void atMostThreeRedirectsAreFollowed() throws Exception {
    Table three = new Table(Map.of("https://vendor.example/install.sh", redirect("https://vendor.example/1"),
        "https://vendor.example/1", redirect("https://vendor.example/2"), "https://vendor.example/2",
        redirect("https://vendor.example/3"), "https://vendor.example/3", ok(SCRIPT)));
    assertThat(new GuardedScriptFetcher(three).fetch(METHOD).bytes()).isEqualTo(SCRIPT);

    Table four = new Table(Map.of("https://vendor.example/install.sh", redirect("https://vendor.example/1"),
        "https://vendor.example/1", redirect("https://vendor.example/2"), "https://vendor.example/2",
        redirect("https://vendor.example/3"), "https://vendor.example/3", redirect("https://vendor.example/4"),
        "https://vendor.example/4", ok(SCRIPT)));
    assertThatThrownBy(() -> new GuardedScriptFetcher(four).fetch(METHOD)).hasMessageContaining("redirects");
    assertThat(four.asked).hasSize(4);
  }

  @Test
  void aRedirectWithoutALocationAnErrorStatusAnEmptyOrOversizedBodyAreRefused() {
    for (GuardedScriptFetcher.Response r : List.of(redirect(null), redirect("  "),
        new GuardedScriptFetcher.Response(404, null, new byte[0], false),
        new GuardedScriptFetcher.Response(500, null, SCRIPT, false), ok(new byte[0]),
        new GuardedScriptFetcher.Response(200, null, new byte[GuardedScriptFetcher.MAX_BYTES], true),
        ok(new byte[GuardedScriptFetcher.MAX_BYTES + 1]))) {
      Table t = new Table(Map.of("https://vendor.example/install.sh", r));
      assertThatThrownBy(() -> new GuardedScriptFetcher(t).fetch(METHOD)).as(r.status() + "/" + r.body().length)
          .isInstanceOf(ScriptFetcher.FetchException.class);
    }
  }

  @Test
  void aScriptAtTheSizeCapIsAccepted() throws Exception {
    byte[] big = new byte[GuardedScriptFetcher.MAX_BYTES];
    Table t = new Table(Map.of("https://vendor.example/install.sh", ok(big)));
    assertThat(new GuardedScriptFetcher(t).fetch(METHOD).bytes()).hasSize(GuardedScriptFetcher.MAX_BYTES);
  }

  @Test
  void aTransportFailureIsReportedWithoutTheStackAndACommandOnlyMethodHasNothingToFetch() {
    assertThatThrownBy(() -> new GuardedScriptFetcher(new Table(Map.of())).fetch(METHOD))
        .isInstanceOf(ScriptFetcher.FetchException.class).hasMessageContaining("vendor.example");
    InstallCatalog.Method winget = new InstallCatalog.Method("install", null, List.of("winget", "install", "X"), "",
        Set.of(), Map.of(), NOTHING);
    assertThatThrownBy(() -> new GuardedScriptFetcher(new Table(Map.of())).fetch(winget)).hasMessageContaining(
        "no script");
  }

  @Test
  void theEgressTransportNeverReachesThisComputerOrAPrivateAddress() {
    // A name that resolves to loopback or a private address: the guard refuses it before connecting.
    for (String address : List.of("127.0.0.1", "10.1.2.3", "169.254.169.254")) {
      EgressClients egress = new EgressClients(new EgressClients.Settings("GateRook/test", java.util.Set.of(),
          host -> List.of(InetAddress.ofLiteral(address))));
      GuardedScriptFetcher.Transport transport = GuardedScriptFetcher.egress(egress);

      assertThatThrownBy(() -> transport.get(URI.create("https://vendor.example/install.sh"), 1024)).as(address)
          .isInstanceOf(IOException.class);
    }
  }

  @Test
  void theCatalogHasOnlyHttpsAddressesAndNoWildcardHosts() {
    InstallCatalog catalog = InstallCatalog.standard();
    for (String agent : List.of("claude-code", "codex", "cursor", "antigravity", "copilot")) {
      for (InstallCatalog.Os os : InstallCatalog.Os.values()) {
        for (String id : List.of("install", "update")) {
          InstallCatalog.Method m = catalog.find(agent, os, id).orElseThrow();
          if (m.script()) {
            assertThat(m.url()).startsWith("https://");
            assertThat(m.hosts()).isNotEmpty().allMatch(h -> !h.contains("*") && !h.startsWith("."));
            assertThat(m.hosts()).contains(URI.create(m.url()).getHost());
          }
        }
      }
    }
    assertThat(catalog.find("codex", InstallCatalog.Os.MAC, "install").orElseThrow().env())
        .containsEntry("CODEX_NON_INTERACTIVE", "1");
    assertThat(catalog.find("copilot", InstallCatalog.Os.WINDOWS, "install").orElseThrow().commandText())
        .startsWith("winget install --id GitHub.Copilot --exact --source winget");
    assertThat(catalog.find("copilot", InstallCatalog.Os.MAC, "install").orElseThrow().hosts())
        .containsExactlyInAnyOrder("gh.io", "raw.githubusercontent.com");
    assertThat(catalog.find("codex", InstallCatalog.Os.MAC, "../x")).isEmpty();
    assertThat(catalog.find("nope", InstallCatalog.Os.MAC, "install")).isEmpty();
  }
}
