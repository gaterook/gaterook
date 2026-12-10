package com.gaterook.core.development;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.gaterook.core.platform.MaskPolicy;
import com.gaterook.core.platform.Masker;
import com.gaterook.core.platform.ProblemException;
import com.gaterook.core.platform.Taint;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;

class IssueDescriptionTest {

  private static final JsonMapper JSON = JsonMapper.builder().build();
  private static final String FORMATTED = """
      {"type":"doc","content":[
        {"type":"paragraph","content":[{"type":"text","text":"Start","marks":[{"type":"strong"}]},
          {"type":"hard_break"},{"type":"text","text":"tests","marks":[{"type":"em"}]}]},
        {"type":"bullet_list","content":[{"type":"list_item","content":[{"type":"paragraph","content":[
          {"type":"text","text":"run","marks":[{"type":"code"}]}]},
          {"type":"ordered_list","content":[{"type":"list_item","content":[{"type":"paragraph","content":[
            {"type":"text","text":"one"}]}]}]}]}]},
        {"type":"code_block","content":[{"type":"text","text":"x = `a`;"}]},
        {"type":"paragraph","content":[{"type":"text","text":"*[plain]* <img>"}]}
      ]}
      """;

  private static IssueDescription.Rendered render(String json, boolean jira, int images) {
    JsonNode doc = JSON.readTree(json);
    return IssueDescription.render("unused", doc, images, jira,
        s -> Masker.standard().text(s, new Taint(), MaskPolicy.SECRETS_ONLY));
  }

  @Test
  void formatsTheSameDocumentAsJiraWikiOrGitHubMarkdownAndEscapesLiteralMarkup() {
    assertThat(render(FORMATTED, true, 0).text()).isEqualTo("""
        *Start*\\\\
        _tests_

        * {{run}}
        *# one

        {code}
        x = `a`;
        {code}

        \\*\\[plain\\]\\* &lt;img>""");
    assertThat(render(FORMATTED, false, 0).text()).isEqualTo("""
        **Start**\s\s
        *tests*

        - `run`
          1. one

        ```
        x = `a`;
        ```

        \\*\\[plain\\]\\* &lt;img\\>""");
  }

  @Test
  void rendersTwoHeadingLevelsAndKeepsParagraphsAndLineBreaksInsideAQuote() {
    String doc = """
        {"type":"doc","content":[
          {"type":"heading","attrs":{"level":1},"content":[{"type":"text","text":"Report"}]},
          {"type":"heading","attrs":{"level":6},"content":[{"type":"text","text":"Observed"}]},
          {"type":"blockquote","content":[
            {"type":"paragraph","content":[{"type":"text","text":"First"},{"type":"hard_break"},
              {"type":"text","text":"line","marks":[{"type":"strong"}]}]},
            {"type":"paragraph","content":[{"type":"text","text":"Again"}]}]},
          {"type":"paragraph","content":[{"type":"text","text":"Outside"}]}]}
        """;
    assertThat(render(doc, true, 0).text())
        .isEqualTo("h1. Report\n\nh6. Observed\n\n{quote}\nFirst\\\\\n*line*\n\nAgain\n{quote}\n\nOutside");
    assertThat(render(doc, false, 0).text())
        .isEqualTo("# Report\n\n###### Observed\n\n> First  \n> **line**\n>\n> Again\n\nOutside");
  }

  @Test
  void rejectsUnsupportedHeadingLevelsAndInvalidQuoteContents() {
    String doc = "{\"type\":\"doc\",\"content\":[%s]}";
    for (String block : new String[] {"{\"type\":\"heading\"}",
        "{\"type\":\"heading\",\"attrs\":{\"level\":7}}", "{\"type\":\"heading\",\"attrs\":{\"level\":\"1\"}}",
        "{\"type\":\"blockquote\",\"content\":[{\"type\":\"text\",\"text\":\"outside a paragraph\"}]}",
        "{\"type\":\"blockquote\"}"}) {
      assertThatThrownBy(() -> render(doc.formatted(block), true, 0)).isInstanceOf(ProblemException.class);
    }
  }

  @Test
  void usesFencesThatCannotBeClosedByTheTextOfTheCode() {
    String block = "{\"type\":\"doc\",\"content\":[{\"type\":\"code_block\",\"content\":["
        + "{\"type\":\"text\",\"text\":\"```\\n{code}\\n!example!\"}]}]}";
    assertThat(render(block, false, 0).text()).isEqualTo("````\n```\n{code}\n!example!\n````");
    assertThat(render(block, true, 0).text()).isEqualTo("{noformat}\n```\n{code}\n!example!\n{noformat}");
  }

  @Test
  void masksASecretSplitByAnInlineMarkBeforeWritingMarkup() {
    String doc = """
        {"type":"doc","content":[{"type":"paragraph","content":[
          {"type":"text","text":"Key AKIAIOSF"},{"type":"text","text":"ODNN7EXAMPLE","marks":[{"type":"strong"}]}]},
          {"type":"paragraph","content":[{"type":"text","text":"safe","marks":[{"type":"strong"}]}]}]}
        """;
    var result = render(doc, false, 0);
    assertThat(result.text()).isEqualTo("Key " + Masker.MASK + "\n\n**safe**");
    assertThat(result.masked()).isEqualTo(1);
  }

  @Test
  void rejectsUnknownNodesMarksAndReferencesBeforeWritingAnyMarkup() {
    String paragraph = "{\"type\":\"doc\",\"content\":[{\"type\":\"paragraph\",\"content\":[%s]}]}";
    for (String node : new String[] {
        "{\"type\":\"image\",\"attrs\":{\"src\":\"https://example.test/x\"}}",
        "{\"type\":\"text\",\"text\":\"x\",\"marks\":[{\"type\":\"link\"}]}",
        "{\"type\":\"screenshot\",\"attrs\":{\"index\":1}}",
        "{\"type\":\"screenshot\",\"attrs\":{\"index\":0.1}}",
        "{\"type\":\"list_item\"}"}) {
      assertThatThrownBy(() -> render(paragraph.formatted(node), true, 1)).isInstanceOf(ProblemException.class);
    }
    assertThatThrownBy(() -> render(paragraph.formatted(""), true, 1)).isInstanceOf(ProblemException.class);
    assertThatThrownBy(() -> render(paragraph.formatted("{\"type\":\"screenshot\",\"attrs\":{\"index\":0}}"),
        false, 1)).isInstanceOf(ProblemException.class);
  }

  @Test
  void keptJiraMarkupIsWrittenAsItWasAndTheTextAroundItAsEver() {
    String doc = """
        {"type":"doc","content":[
          {"type":"raw_block","attrs":{"wiki":"||Step||Result||\\n|1|*ok*|"}},
          {"type":"paragraph","content":[{"type":"text","text":"See "},
            {"type":"raw","attrs":{"wiki":"!screenshot-1.png|thumbnail!"}},{"type":"text","text":" and a*b"}]}
        ]}
        """;

    assertThat(render(doc, true, 0).text()).isEqualTo("||Step||Result||\n|1|*ok*|\n\nSee !screenshot-1.png|thumbnail! and a\\*b");
  }

  @Test
  void aMaskedParagraphKeepsItsKeptMarkupAndPictureInPlace() {
    String doc = """
        {"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"See "},
          {"type":"raw","attrs":{"wiki":"[PROJ-1|https://example.test/y]"}},
          {"type":"text","text":" key AKIAIOSFODNN7EXAMPLE "},{"type":"screenshot","attrs":{"index":0}},
          {"type":"text","text":" *end*","marks":[{"type":"strong"}]}]}]}
        """;

    IssueDescription.Rendered result = render(doc, true, 1);

    assertThat(result.text()).isEqualTo("See [PROJ-1|https://example.test/y] key ‹masked›  \\*end\\*");
    assertThat(result.imagePositions()).singleElement()
        .satisfies(at -> assertThat(at.offset()).isEqualTo(result.text().indexOf(" \\*end")));
    assertThat(result.flattened()).isFalse();
  }

  @Test
  void aValueRunningAcrossBlocksIsReportedWithTheTextWrittenPlain() {
    String doc = """
        {"type":"doc","content":[
          {"type":"heading","attrs":{"level":2},"content":[{"type":"text","text":"Key"}]},
          {"type":"paragraph","content":[{"type":"text","text":"-----BEGIN OPENSSH PRIVATE KEY-----"}]},
          {"type":"paragraph","content":[{"type":"text","text":"b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW"}]},
          {"type":"paragraph","content":[{"type":"text","text":"-----END OPENSSH PRIVATE KEY-----"}]}]}
        """;

    IssueDescription.Rendered result = render(doc, true, 0);

    assertThat(result.flattened()).isTrue();
    assertThat(result.text()).doesNotContain("b3BlbnNzaC1rZXktdjEA").doesNotContain("h2.");
  }

  @Test
  void keptMarkupIsMaskedAndOnlyJiraTakesItAndOnlyAsAWholeBlockAtTheTop() {
    String secret = """
        {"type":"doc","content":[{"type":"raw_block","attrs":{"wiki":"{panel}AKIAIOSFODNN7EXAMPLE{panel}"}}]}
        """;
    IssueDescription.Rendered masked = render(secret, true, 0);
    assertThat(masked.text()).doesNotContain("AKIAIOSFODNN7EXAMPLE");
    assertThat(masked.masked()).isPositive();

    String inline = """
        {"type":"doc","content":[{"type":"paragraph","content":[{"type":"raw","attrs":{"wiki":"%s"}}]}]}
        """;
    assertThatThrownBy(() -> render(inline.formatted("[link|https://example.com]"), false, 0))
        .as("GitHub's Markdown has no Jira markup").isInstanceOf(ProblemException.class);
    assertThatThrownBy(() -> render(inline.formatted("two\\nlines"), true, 0)).isInstanceOf(ProblemException.class);
    assertThatThrownBy(() -> render(inline.formatted(""), true, 0)).isInstanceOf(ProblemException.class);
    assertThatThrownBy(() -> render("""
        {"type":"doc","content":[{"type":"bullet_list","content":[{"type":"list_item","content":[
          {"type":"paragraph","content":[{"type":"text","text":"a"}]},{"type":"raw_block","attrs":{"wiki":"|x|"}}]}]}]}
        """, true, 0)).as("a kept block only at the top").isInstanceOf(ProblemException.class);
  }
}
