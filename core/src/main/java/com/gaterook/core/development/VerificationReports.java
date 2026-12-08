package com.gaterook.core.development;

import java.io.ByteArrayInputStream;
import java.util.Base64;
import java.util.List;
import java.util.Locale;
import javax.xml.XMLConstants;
import javax.xml.parsers.DocumentBuilderFactory;
import org.w3c.dom.Element;
import org.w3c.dom.Node;
import org.xml.sax.helpers.DefaultHandler;

/** Fresh JUnit XML exported from a disposable guest. A build banner never counts as a test result. */
final class VerificationReports {
  record Result(String outcome, String diagnostic, Integer exitCode, int discovered, int passed, int failed,
      int skipped, boolean expectedAssertion, String assertionCase) {
    static Result outcome(String state, String detail) {
      return new Result(state, detail, null, 0, 0, 0, 0, false, "");
    }
  }

  static Result parse(List<String> lines, String recipe, String selector, String expected, String requiredCase) {
    var reports = new VerificationReports(recipe, selector, expected, requiredCase);
    lines.forEach(reports::accept);
    return reports.result();
  }

  private final String recipe, selector, expected, requiredCase;
  private final javax.xml.parsers.DocumentBuilder builder;
  private int total, passed, errors, assertions, skipped, passedRequired;
  private boolean expectedHit, infra, flaky, hasIntegration, malformed;
  private Integer exit;
  private String foundCase = "", prerequisite = "", firstFailedCase = "";

  VerificationReports(String recipe, String selector, String expected, String requiredCase) {
    this.recipe = recipe;
    this.selector = selector;
    this.expected = expected;
    this.requiredCase = requiredCase;
    try {
      var factory = DocumentBuilderFactory.newInstance();
      factory.setFeature("http://apache.org/xml/features/disallow-doctype-decl", true);
      factory.setAttribute(XMLConstants.ACCESS_EXTERNAL_DTD, "");
      factory.setAttribute(XMLConstants.ACCESS_EXTERNAL_SCHEMA, "");
      factory.setXIncludeAware(false);
      factory.setExpandEntityReferences(false);
      builder = factory.newDocumentBuilder();
      builder.setErrorHandler(new DefaultHandler());
    } catch (javax.xml.parsers.ParserConfigurationException invalid) {
      throw new IllegalStateException("Secure JUnit parser unavailable", invalid);
    }
  }

  void accept(String line) {
    try {
      if (line.startsWith("EXIT ")) {
        if (exit != null) throw new IllegalArgumentException();
        exit = Integer.parseInt(line.substring(5));
      } else if (line.equals("ENVIRONMENT") || line.startsWith("ENVIRONMENT ")) {
        infra = true;
        prerequisite = line.length() > 12 ? line.substring(12) : "";
      } else if (line.startsWith("REPORT ")) {
        String[] parts = line.split(" ", 3);
        boolean integration = parts[1].equals("failsafe");
        var root = builder.parse(new ByteArrayInputStream(Base64.getDecoder().decode(parts[2]))).getDocumentElement();
        if (!List.of("testsuite", "testsuites").contains(root.getTagName())) throw new IllegalArgumentException();
        var cases = root.getElementsByTagName("testcase");
        for (int i = 0; i < cases.getLength(); i++) {
          var test = (Element) cases.item(i);
          if (!matchesSelector(test, recipe, selector)) continue;
          // node:test synthesizes one passing file case for an empty module.
          String testName = test.getAttribute("name");
          if (recipe.equals("node-test") && (testName.equals(selector) || testName.equals("./" + selector)
              || testName.equals("/work/src/" + selector)) && !test.hasAttribute("failure")
              && test.getElementsByTagName("failure").getLength() == 0) continue;
          if (integration) hasIntegration = true;
          total++;
          String failure = "", failureMessage = "", type = "";
          boolean skip = false;
          for (Node n = test.getFirstChild(); n != null; n = n.getNextSibling()) {
            if (!(n instanceof Element child)) continue;
            switch (child.getTagName()) {
              case "failure", "error" -> {
                type = child.getAttribute("type");
                failureMessage = child.getAttribute("message");
                failure = failureMessage + "\n" + child.getTextContent();
                if (failure.isBlank()) failure = child.getTagName();
              }
              case "skipped" -> skip = true;
              case "flakyFailure", "flakyError", "rerunFailure", "rerunError" -> flaky = true;
              default -> { }
            }
          }
          String identity = caseIdentity(test.getAttribute("classname"), test.getAttribute("name"));
          if (skip) skipped++;
          else if (failure.isEmpty()) {
            passed++;
            if (identity.equals(requiredCase)) passedRequired++;
          }
          else if ((type + failure).contains("AssertionError") || type.contains("AssertionFailedError")
              || failure.contains("ERR_ASSERTION")) {
            assertions++;
            if (firstFailedCase.isEmpty()) firstFailedCase = displayCase(test);
            if (!expected.isEmpty() && failureMessage.contains(expected)) {
              expectedHit = true;
              foundCase = identity;
            }
          } else {
            errors++;
            String reason = failure.toLowerCase(Locale.ROOT);
            infra |= reason.contains("operation not permitted") || reason.contains("eacces")
                || reason.contains("permission denied") || reason.contains("cannot attach")
                || reason.contains("could not attach") || reason.contains("address already in use");
          }
        }
      }
    } catch (Exception badReport) {
      malformed = true;
    }
  }

  void incomplete() { malformed = true; }

  Result result() {
    if (malformed && assertions == 0) return Result.outcome("inconclusive", "The runner returned an incomplete or invalid JUnit report.");
    String outcome, detail;
    if (assertions > 0) {
      outcome = "product-failure";
      detail = assertions + " assertion failure(s). Inspect " + firstFailedCase + "." + (malformed ? " Other reports were incomplete." : "") + (infra ? " Other checks were blocked by the environment." : "");
    } else if (infra) {
      outcome = "environment-blocked";
      detail = switch (prerequisite) {
        case "loopback" -> "The private loopback listener was denied. Use a local runner image with loopback enabled.";
        case "node" -> "Install the Node version pinned by the repository in the local runner image.";
        case "npm" -> "Install the repository's pinned npm version in the local runner image.";
        case "npm-cache" -> "Populate the local image's offline npm cache for this lockfile and retry.";
        case "maven" -> "Use a local runner with a JDK and Maven 3.9 or newer.";
        case "maven-cache" -> "Populate the local Maven runner's offline repository for this build and retry.";
        case "workspace" -> "Check writable temporary storage and memory in the local container.";
        case "timeout" -> "The test command exceeded its scoped time limit. Select a smaller suite and retry.";
        case "process" -> "The test process could not access a required local capability.";
        default -> "A runner prerequisite was unavailable. Check the image toolchain, offline dependencies and local capabilities.";
      };
    } else if (recipe.equals("npm-build") && exit != null && exit == 0) {
      outcome = "build-passed";
      detail = "The workspace build command exited successfully.";
    } else if (exit == null || exit != 0 || errors > 0 || passed == 0 || flaky
        || recipe.equals("maven-verify") && !hasIntegration || !requiredCase.isEmpty() && passedRequired != 1) {
      outcome = "inconclusive";
      detail = flaky ? "A test failed before a rerun. Inspect the first failure before retrying."
          : "The command did not supply a successful fresh report for the selected tests.";
    } else {
      outcome = "passed";
      detail = "Fresh JUnit results from the isolated test process.";
    }
    return new Result(outcome, detail, exit, total, passed, errors + assertions, skipped,
        expectedHit && !infra && !malformed && errors == 0 && assertions == 1 && exit != null && exit != 0 && !flaky, foundCase);
  }

  /** Names can contain parameter values. Show only bounded masked identifiers and omit raw assertion values. */
  private static String displayCase(Element test) {
    String cls = test.getAttribute("classname"), name = test.getAttribute("name");
    if (cls.length() + name.length() > 300 || !cls.matches("[a-zA-Z0-9_.$/-]{0,160}")
        || !name.matches("[a-zA-Z0-9_.$/ -]{1,160}")) return "the selected test's assertion";
    String label = cls.isEmpty() ? name : cls + " / " + name;
    return com.gaterook.core.platform.Masker.standard().text(label, new com.gaterook.core.platform.Taint(),
        com.gaterook.core.platform.MaskPolicy.SECRETS_ONLY).text();
  }

  private static String caseIdentity(String cls, String name) throws java.security.NoSuchAlgorithmException {
    return java.util.HexFormat.of().formatHex(java.security.MessageDigest.getInstance("SHA-256")
        .digest((cls + "\0" + name).getBytes(java.nio.charset.StandardCharsets.UTF_8)));
  }

  private static boolean matchesSelector(Element test, String recipe, String selector) {
    if (!recipe.startsWith("maven-") || selector.isEmpty()) return true;
    String spec = selector.substring(selector.indexOf(':') + 1);
    if (spec.isEmpty()) return true;
    String[] parts = spec.split("#", 2);
    String cls = test.getAttribute("classname"), name = test.getAttribute("name");
    return (cls.equals(parts[0]) || cls.endsWith("." + parts[0]))
        && (parts.length < 2 || name.equals(parts[1]) || name.startsWith(parts[1] + "(")
            || name.startsWith(parts[1] + "["));
  }
}
