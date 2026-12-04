package com.gaterook.teams.protocol;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatCode;

import java.time.Instant;
import java.util.List;
import java.util.Locale;
import org.assertj.core.api.SoftAssertions;
import org.junit.jupiter.api.Test;

/**
 * Review of the formats of an organization's log (docs/teams.md §11): one meaning for one sequence of bytes, on any
 * computer and any runtime. One test for each defect found, written as the rule that should hold; every test here
 * fails on the reviewed revision.
 */
class OrgFormatsReviewTest {

  private static boolean address(String address) {
    try {
      return Addresses.normalize(address).equals(address);
    } catch (ProtocolException e) {
      return false;
    }
  }

  // --- Locale ----------------------------------------------------------------------------------------------------

  /**
   * Two people read the company code to each other, so every computer writes the same digits. The test vector of
   * OrgFormatsTest must come out whatever the computer's locale is.
   */
  @Test
  void theCompanyCodeIsWrittenInTheSameDigitsOnEveryComputer() {
    String hash = "hlWiafp0-qbN6JOGTnxDf6Vd6R8VsaUTWhEO8hldPIE";
    Locale locale = Locale.getDefault();
    SoftAssertions all = new SoftAssertions();
    try {
      for (String tag : List.of("en-US", "fa-IR", "ar-EG", "bn-BD", "th-TH-u-nu-thai")) {
        Locale.setDefault(Locale.forLanguageTag(tag));
        all.assertThat(OrgIds.companyCode(hash)).as("the company code on a computer set to %s", tag)
            .isEqualTo("50750 14280 89027 83828 25284");
      }
    } finally {
      Locale.setDefault(locale);
    }
    all.assertAll();
  }

  // --- Addresses and names -----------------------------------------------------------------------------------------

  /**
   * Addresses refuse invisible formatting characters (docs/teams.md §11). The ones beyond the basic plane are
   * formatting characters too: a tag letter (U+E0061) shows nothing, and so does a musical beam control (U+1D173).
   */
  @Test
  void anAddressHoldsNoInvisibleCharacterBeyondTheBasicPlane() {
    assertThat(Character.getType(0xE0061)).isEqualTo((int) Character.FORMAT);
    assertThat(Character.getType(0x1D173)).isEqualTo((int) Character.FORMAT);
    SoftAssertions all = new SoftAssertions();
    all.assertThat(address("priya" + new String(Character.toChars(0xE0061)) + "@acme.com"))
        .as("an address with an invisible tag letter (U+E0061) is taken as a normalized address").isFalse();
    all.assertThat(address("pri" + new String(Character.toChars(0x1D173)) + "ya@acme.com"))
        .as("an address with an invisible beam control (U+1D173) is taken as a normalized address").isFalse();
    all.assertAll();
  }

  /**
   * Whether an operation is well formed must not depend on which Unicode version the reader's runtime knows: every
   * reader gives the same answer for the same entries at any time. So text is judged by number. A name takes a code
   * point this runtime doesn't know yet as it takes any other outside its frozen table, and refuses what the table
   * names whatever the runtime thinks of it; an address and an account key are ASCII.
   */
  @Test
  void aNameOrAnAddressIsJudgedByNumberNotByWhatThisRuntimeKnows() {
    int unknown = 0x0378;
    while (Character.getType(unknown) != Character.UNASSIGNED) {
      unknown++;
    }
    String stranger = new String(Character.toChars(unknown));
    SoftAssertions all = new SoftAssertions();
    all.assertThat(OrgOperation.isTitle("Team " + stranger + "x"))
        .as("a name with U+%04X, which Java %d doesn't know", unknown, Runtime.version().feature()).isTrue();
    // The 28 code points that Java 25 and Java 26 read differently in an address's local part are no address at all.
    all.assertThat(address("\uA7CEx@acme.com")).as("an address with U+A7CE").isFalse();
    all.assertThat(address("a" + stranger + "@acme.com")).as("an address with an unassigned code point").isFalse();
    all.assertThat(address("ana@b\u00FCcher.example")).as("a domain that isn't in its ASCII form").isFalse();
    all.assertThat(address("ana@xn--bcher-kva.example")).as("the same domain in its ASCII form").isTrue();
    all.assertThat(address("Ana@acme.com")).as("an address with an upper-case letter").isFalse();
    all.assertThat(address("ana.o'neil+ops@acme.com")).isTrue();
    for (int refused : new int[] {0x0000, 0x001F, 0x007F, 0x009F, 0x00AD, 0x061C, 0x200B, 0x200D, 0x200E, 0x202E,
        0x2028, 0x2066, 0x2800, 0x3164, 0xFDD0, 0xFE0F, 0xFEFF, 0xFFFE, 0xFFFF, 0x1D173, 0x1FFFE, 0xE0001, 0xE0061,
        0x10FFFF}) {
      all.assertThat(OrgOperation.isTitle("Ac" + new String(Character.toChars(refused)) + "me"))
          .as("a name with U+%04X", refused).isFalse();
    }
    all.assertThat(OrgOperation.isTitle("Ac" + "\uD800" + "me")).as("a name with a lone surrogate").isFalse();
    for (String taken : new String[] {"Acme", "Acme Corp", "\u00C5ngstr\u00F6m AB", "\u682A\u5F0F\u4F1A\u793E",
        "\u0645\u0624\u0633\u0633\u0629", "Caf\u00E9 \uD83D\uDE80", "x"}) {
      all.assertThat(OrgOperation.isTitle(taken)).as(taken).isTrue();
    }
    all.assertAll();
  }

  /** A name is one people can read: not blank, and with no space of any kind at its ends. */
  @Test
  void aNameShowsSomethingAndHasNoSpaceAtItsEnds() {
    SoftAssertions all = new SoftAssertions();
    all.assertThat(OrgOperation.isTitle(" ")).as("a name that is one no-break space is taken").isFalse();
    all.assertThat(OrgOperation.isTitle("Acme ")).as("a name that ends with a no-break space is taken")
        .isFalse();
    all.assertThat(OrgOperation.isTitle(" Acme")).as("a name that starts with a figure space is taken")
        .isFalse();
    all.assertThat(OrgOperation.isTitle("Ac￾me")).as("a name with the noncharacter U+FFFE is taken").isFalse();
    all.assertAll();
  }

  // --- Entries -----------------------------------------------------------------------------------------------------

  /**
   * An entry that can be made can be read back: its time has one spelling, of four-digit years. The constructor
   * takes a time of the year 10000, which {@link OrgEntry#fromJson} refuses in the entry's own JSON.
   */
  @Test
  void anEntryThatCanBeMadeCanBeReadBack() {
    OrgEntry made;
    try {
      made = new OrgEntry(0, null, Instant.parse("+10000-01-01T00:00:00Z"), List.of("a.b.c"));
    } catch (IllegalArgumentException refusedAtOnce) {
      return; // Refusing the time when the entry is made keeps the rule as well.
    }
    OrgEntry entry = made;
    assertThatCode(() -> OrgEntry.fromJson(entry.toJson()))
        .as("reading back the entry whose JSON is %s", Jcs.text(entry.toJson())).doesNotThrowAnyException();
  }

  // --- The recovery code -------------------------------------------------------------------------------------------

  /**
   * A recovery code is read in either case with spaces or dashes anywhere, and anything else isn't a code. The
   * dotless i and the long s are no letters of its alphabet, though Unicode's uppercase of them is.
   */
  @Test
  void aRecoveryCodeTakesOnlyTheLettersOfItsAlphabet() {
    assertThat(OrgRecovery.isCode("AAAQE AYEAU DAOCA JBIFQ YDIOB 4")).isTrue();
    assertThat(OrgRecovery.isCode("SAAQE AYEAU DAOCA JBIFQ YDIOB 4")).isTrue();
    SoftAssertions all = new SoftAssertions();
    all.assertThat(OrgRecovery.isCode("AAAQE AYEAU DAOCA JBıFQ YDıOB 4"))
        .as("a code typed with the dotless i (U+0131) is taken").isFalse();
    all.assertThat(OrgRecovery.isCode("ſAAQE AYEAU DAOCA JBIFQ YDIOB 4"))
        .as("a code typed with the long s (U+017F) is taken").isFalse();
    all.assertAll();
  }
}
