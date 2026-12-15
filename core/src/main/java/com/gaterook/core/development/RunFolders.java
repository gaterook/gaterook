package com.gaterook.core.development;

import com.gaterook.core.development.internal.tracker.TrackerScopes;
import com.gaterook.core.development.internal.tracker.TrackerScopes.Folder;
import com.gaterook.core.platform.ProblemException;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;

/** Where the preview got access to each selected repository. Only the run that starts redeems the picker grants. */
record RunFolders(List<Folder> configured, boolean allConfigured, Folder remote, Map<Folder, String> picked) {
  static RunFolders select(TrackerScopes scopes, List<Folder> configured, Folder match, List<String> ids,
      List<String> tokens) {
    if (ids == null && tokens.isEmpty()) {
      return new RunFolders(configured, true, match, Map.of());
    }
    if (ids == null || ids.isEmpty() || ids.size() > TrackerScopes.MAX_FOLDERS || tokens.size() > ids.size()) {
      throw invalid();
    }
    Set<String> requested = new HashSet<>(ids);
    if (requested.size() != ids.size()) throw invalid();
    List<Folder> saved = new ArrayList<>();
    for (Folder folder : configured) {
      if (requested.remove(folder.id())) saved.add(folder);
    }
    Folder remote = null;
    if (match != null && !tokens.isEmpty() && requested.remove("remote")) remote = match;
    Map<Folder, String> picked = new LinkedHashMap<>();
    for (String token : tokens) {
      Folder folder = new Folder(scopes.grantedFolder(token, false), null);
      if (!requested.remove(folder.id()) || match != null && folder.path().equals(match.path())) throw invalid();
      picked.put(folder, token);
    }
    if (!requested.isEmpty()) throw invalid();
    return new RunFolders(List.copyOf(saved), false, remote, Collections.unmodifiableMap(picked));
  }

  private static ProblemException invalid() {
    return ProblemException.unprocessable("Project folders", "Choose between 1 and " + TrackerScopes.MAX_FOLDERS
        + " distinct repositories from the project or the folder picker.", "/folderIds");
  }

  /** Project order first, followed by the order in which the person added folders. */
  List<Folder> targets() {
    List<Folder> targets = new ArrayList<>(configured);
    if (remote != null) targets.add(remote);
    targets.addAll(picked.keySet());
    return targets;
  }

  String source() {
    if (!picked.isEmpty()) return "manual";
    if (remote != null) return "remote";
    return configured.isEmpty() ? null : "scope";
  }

  @Override
  public String toString() {
    return "RunFolders[configured=" + configured.size() + ", remote=" + (remote != null) + ", picked=" + picked.size() + "]";
  }

  Map<String, Path> grants() {
    Map<String, Path> expected = new LinkedHashMap<>();
    picked.forEach((folder, token) -> expected.put(token, Path.of(folder.path())));
    return expected;
  }
}
