package com.gaterook.core.development;

import com.gaterook.core.development.internal.git.Changes;
import com.google.common.base.Ticker;
import com.google.common.cache.Cache;
import com.google.common.cache.CacheBuilder;
import java.time.Duration;
import java.util.List;
import java.util.Objects;

/** Short-lived metadata of reviews issued by this core. File contents and patches stay out of the cache. */
final class RunDiffSnapshots {

  private record Key(String runId, String treeSha) {}

  record Repository(RunRepository repo, String base, String tree, List<Changes.File> files) {
    Repository {
      files = List.copyOf(files);
    }
  }

  private final Cache<Key, List<Repository>> entries;

  RunDiffSnapshots() {
    this(Ticker.systemTicker(), 32 * 1024 * 1024);
  }

  RunDiffSnapshots(Ticker ticker, int maxWeight) {
    entries = CacheBuilder.newBuilder().ticker(ticker).concurrencyLevel(1)
        .expireAfterWrite(Duration.ofMinutes(10)).maximumWeight(maxWeight)
        .weigher((Key key, List<Repository> repos) -> weight(repos)).build();
  }

  List<Repository> get(String runId, String treeSha) {
    return entries.getIfPresent(new Key(runId, treeSha));
  }

  void put(String runId, String treeSha, List<Repository> repos) {
    entries.put(new Key(runId, treeSha), List.copyOf(repos));
  }

  void remove(String runId) {
    entries.asMap().keySet().removeIf(key -> key.runId().equals(runId));
  }

  /** Bound both entry overhead and retained path text, including when a run spans many repositories. */
  private static int weight(List<Repository> repos) {
    long size = 256;
    for (Repository repo : repos) {
      RunRepository r = repo.repo();
      size += 1024L + 2L * (Objects.toString(r.folder(), "").length() + Objects.toString(r.worktree(), "").length()
          + Objects.toString(r.branch(), "").length() + Objects.toString(r.baseBranch(), "").length());
      for (Changes.File file : repo.files()) {
        size += 192L + 2L * (file.path().length() + (file.from() == null ? 0 : file.from().length()));
      }
    }
    return (int) Math.min(size, Integer.MAX_VALUE);
  }
}
