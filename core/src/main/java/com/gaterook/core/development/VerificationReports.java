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
    int total = 0, passed = 0, errors = 0, assertions = 0, skipped = 0;
    boolean expectedHit = false, infra = false, flaky = false, hasIntegration = false;
    Integer exit = null;
    String foundCase = "";
    int passedRequired = 0;
    try {
      var factory = DocumentBuilderFactory.newInstance();
      factory.setFeature("http://apache.org/xml/features/disallow-doctype-decl", true);
      factory.setAttribute(XMLConstants.ACCESS_EXTERNAL_DTD, "");
      factory.setAttribute(XMLConstants.ACCESS_EXTERNAL_SCHEMA, "");
      factory.setXIncludeAware(false);
      factory.setExpandEntityReferences(false);
      var builder = factory.newDocumentBuilder();
      builder.setErrorHandler(new DefaultHandler());
      for (String line : lines) {
        if (line.startsWith("EXIT ")) {
          if (exit != null) throw new IllegalArgumentException();
          exit = Integer.parseInt(line.substring(5));
        } else if (line.equals("ENVIRONMENT")) {
          infra = true;
        } else if (line.startsWith("REPORT ")) {
          String[] parts = line.split(" ", 3);
          boolean integration = parts[1].equals("failsafe");
          var root = builder.parse(new ByteArrayInputStream(Base64.getDecoder().decode(parts[2]))).getDocumentElement();
          if (!List.of("testsuite", "testsuites").contains(root.getTagName())) throw new IllegalArgumentException();
          var cases = root.getElementsByTagName("testcase");
          for (int i = 0; i < cases.getLength(); i++) {
            var test = (Element) cases.item(i);
            if (!matchesSelector(test, recipe, selector)) continue;
            if (integration) hasIntegration = true;
            total++;
            String failure = "", type = "";
            boolean skip = false;
            for (Node n = test.getFirstChild(); n != null; n = n.getNextSibling()) {
              if (!(n instanceof Element child)) continue;
              switch (child.getTagName()) {
                case "failure", "error" -> {
                  type = child.getAttribute("type");
                  failure = child.getAttribute("message") + "\n" + child.getTextContent();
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
              if (!expected.isEmpty() && failure.contains(expected)) {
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
      }
    } catch (Exception badReport) {
      return Result.outcome("inconclusive", "The runner returned an incomplete or invalid JUnit report.");
    }
    String outcome, detail;
    if (assertions > 0) {
      outcome = "product-failure";
      detail = assertions + " assertion failure(s)." + (infra ? " Other checks were blocked by the environment." : "");
    } else if (infra) {
      outcome = "environment-blocked";
      detail = "A runner prerequisite was unavailable. Check the image toolchain, offline dependencies and local capabilities.";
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
        expectedHit && !infra && errors == 0 && assertions == 1 && exit != null && exit != 0 && !flaky, foundCase);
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
