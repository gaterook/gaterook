package com.gaterook.core.development;

import static org.assertj.core.api.Assertions.assertThat;

import org.junit.jupiter.api.Test;

class TaskTokenPricingTest {
  @Test
  void chargesCachedReadsOnceAtTheirOwnRate() {
    assertThat(TaskTokenPricing.estimateUsd("codex", "gpt-6.2-sol", 1_000_000L, 600_000L, null, 10_000L))
        .isEqualByComparingTo("0.96");
    assertThat(TaskTokenPricing.estimateUsd("codex", "gpt-6-luna", 0L, 0L, 0L, 0L)).isZero();
    assertThat(TaskTokenPricing.estimateUsd("codex", "gpt-6.2-sol", 1_000_000L, 600_000L, 100_000L, 10_000L))
        .isEqualByComparingTo("1.01");
  }

  @Test
  void requiresAnExactModelAndEnoughConsistentUsageToPriceIt() {
    assertThat(TaskTokenPricing.estimateUsd("codex", "gpt-6.2-sol-preview", 10L, 8L, null, 2L)).isNull();
    assertThat(TaskTokenPricing.estimateUsd("cursor", "gpt-6.2-sol", 10L, 8L, null, 2L)).isNull();
    assertThat(TaskTokenPricing.estimateUsd("codex", "gpt-6.2-sol", 10L, null, null, 2L)).isNull();
    assertThat(TaskTokenPricing.estimateUsd("codex", "gpt-6.2-sol", 10L, 11L, null, 2L)).isNull();
    assertThat(TaskTokenPricing.estimateUsd("codex", "gpt-5.4", 10L, 8L, 1L, 2L)).isNull();
  }
}
