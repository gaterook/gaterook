package com.gaterook.core.development;

import java.math.BigDecimal;
import java.util.Map;

/** Standard short-context API text rates in USD per million tokens. See docs/coding-agents.md. */
final class TaskTokenPricing {
  private record Rates(BigDecimal input, BigDecimal cached, BigDecimal write, BigDecimal output) {
    Rates(String input, String cached, String write, String output) {
      this(new BigDecimal(input), new BigDecimal(cached), write == null ? null : new BigDecimal(write),
          new BigDecimal(output));
    }
  }

  // OpenAI's public model prices on 2026-12-07. Persist each estimate when the usage is recorded.
  private static final Map<String, Rates> CODEX = Map.of(
      "gpt-6.2-astra", new Rates("8", "0.40", "10", "40"),
      "gpt-6.2-sol", new Rates("2", "0.10", "2.50", "10"),
      "gpt-6-astra", new Rates("10", "1", "12.50", "50"),
      "gpt-6.1-sol", new Rates("2", "0.10", "2.50", "10"),
      "gpt-6.1-terra", new Rates("1", "0.05", "1.25", "5"),
      "gpt-6-luna", new Rates("0.10", "0.01", "0.125", "0.50"),
      "gpt-5.4", new Rates("2.50", "0.25", null, "15"),
      "gpt-5.3-codex", new Rates("1.75", "0.175", null, "14"));

  private TaskTokenPricing() {}

  /** Cache reads and writes are subsets of input. Use the 30-minute tier for reported writes. */
  static BigDecimal estimateUsd(String agent, String model, Long inputTokens, Long cachedInputTokens,
      Long cacheWriteTokens, Long outputTokens) {
    long written = cacheWriteTokens == null ? 0 : cacheWriteTokens;
    if (!"codex".equals(agent) || model == null || inputTokens == null || cachedInputTokens == null
        || outputTokens == null || cachedInputTokens < 0 || inputTokens < cachedInputTokens || outputTokens < 0
        || written < 0 || written > inputTokens - cachedInputTokens) return null;
    Rates rates = CODEX.get(model);
    if (rates == null || (written != 0 && rates.write() == null)) return null;
    BigDecimal writeCost = written == 0 ? BigDecimal.ZERO : rates.write().multiply(BigDecimal.valueOf(written));
    return rates.input().multiply(BigDecimal.valueOf(inputTokens - cachedInputTokens - written))
        .add(writeCost)
        .add(rates.cached().multiply(BigDecimal.valueOf(cachedInputTokens)))
        .add(rates.output().multiply(BigDecimal.valueOf(outputTokens))).movePointLeft(6);
  }
}
