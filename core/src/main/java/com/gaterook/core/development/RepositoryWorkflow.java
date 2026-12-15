package com.gaterook.core.development;

import java.nio.file.Path;
import java.util.List;

/**
 * A repository of a run with its workflow notes ({@link WorkflowNote}), in the order of {@link WorkflowNote#KINDS}.
 *
 * @param id         the repository's folder identity, which keeps its notes
 * @param repository its worktree folder in the run, by which an agent names it
 * @param folder     the name of the repository's own folder
 */
public record RepositoryWorkflow(String id, String repository, String folder, List<WorkflowNote> notes) {

  public RepositoryWorkflow {
    notes = List.copyOf(notes);
  }

  static RepositoryWorkflow of(RunRepository repository, List<WorkflowNote> notes) {
    return new RepositoryWorkflow(repository.id(), Path.of(repository.worktree()).getFileName().toString(),
        folderName(repository), notes);
  }

  /** The name of the repository's own folder, as the person knows it. */
  static String folderName(RunRepository repository) {
    Path name = Path.of(repository.folder()).getFileName();
    return name == null ? repository.folder() : name.toString();
  }
}
