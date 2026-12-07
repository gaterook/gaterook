package com.gaterook.core.development.internal.run;

import static org.assertj.core.api.Assertions.assertThat;

import org.junit.jupiter.api.Test;

/** The texts are written with escapes, so that this file holds no invisible character itself. */
class InvisibleTextTest {

  private static final String JOINER = "‍";
  private static final String NON_JOINER = "‌";
  private static final String WOMAN = "👩";
  private static final String LAPTOP = "💻";
  /** A woman technologist: woman, joiner, laptop. */
  private static final String TECHNOLOGIST = WOMAN + JOINER + LAPTOP;

  @Test
  void theJoinersAScriptOrAnEmojiNeedsAreText() {
    for (String text : new String[] {
        "می" + NON_JOINER + "خواهم", // a Persian word with its non-joiner
        "क्" + JOINER + "ष", // Devanagari: a joiner after a virama
        TECHNOLOGIST,
        "👨" + JOINER + WOMAN + JOINER + "👧", // a family: man, woman, girl
        WOMAN + "🏽" + JOINER + LAPTOP, // a joiner after a skin tone
        "❤️" + JOINER + "🔥", // a heart on fire: a joiner after a variation selector
        "Round half up, then log it ✓"}) {
      assertThat(InvisibleText.has(text)).as(text).isFalse();
      assertThat(InvisibleText.strip(text)).as(text).isEqualTo(text);
    }
  }

  @Test
  void otherFormatCharactersAndJoinersOutsideAWordOrAnEmojiAreInvisible() {
    String flag = "🏴󠁧󠁢󠁿"; // a black flag with tags
    for (String text : new String[] {"half​up", "‮evil", "a⁦b⁩", "﻿rule", "­soft",
        "a" + JOINER + "b", "a" + NON_JOINER + "b", JOINER + LAPTOP, WOMAN + JOINER, WOMAN + JOINER + JOINER + LAPTOP,
        "م " + NON_JOINER + " م", "flag " + flag}) {
      assertThat(InvisibleText.has(text)).as(text).isTrue();
    }
    assertThat(InvisibleText.strip("Round money half​ up in the one ‮helper"))
        .isEqualTo("Round money half up in the one helper");
    assertThat(InvisibleText.strip("a" + JOINER + "b " + TECHNOLOGIST)).isEqualTo("ab " + TECHNOLOGIST);
  }
}
