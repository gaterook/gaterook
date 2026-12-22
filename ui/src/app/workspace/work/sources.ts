import type { FolderNames } from '../folders';
import { plain, type Project } from '../model';
import { plural } from '../run-view';
import type { Binding, Provider } from '../tickets/tickets-store';

/** Task sources of one system, such as the codes of Jira projects. */
export const sourcesOf = ({ sources }: Pick<Project, 'sources'>, provider: Provider) =>
  sources.filter((s) => s.startsWith(provider + ':')).map((s) => s.slice(provider.length + 1));
/** The projects or repositories that the connected accounts can read. */
export const scopesOf = (bindings: readonly Binding[], provider: Provider) => [
  ...new Set(bindings.filter((b) => b.provider === provider).flatMap((b) => b.scopes)),
];
const nameOf = (scope: string) => scope.split('/').at(-1) ?? scope;

/**
 * The GitHub repositories among `scopes` that the folders come from. A folder without a github.com remote
 * goes by its name.
 */
export function repositoriesFor(
  folders: readonly string[],
  names: FolderNames,
  origins: ReadonlyMap<string, string>,
  scopes: readonly string[],
) {
  const found = folders.flatMap((id) => {
    const origin = plain(origins.get(id) ?? '');
    const name = plain(names[id] ?? '');
    return scopes.filter((scope) =>
      origin ? plain(scope) === origin : plain(nameOf(scope)) === name,
    );
  });
  return [...new Set(found)];
}
/** The repositories to offer for a project: those of its folders, and what it has already. */
export function repositoriesOf(
  project: Project,
  names: FolderNames,
  origins: ReadonlyMap<string, string>,
  bindings: readonly Binding[],
) {
  const scopes = scopesOf(bindings, 'github');
  const chosen = sourcesOf(project, 'github').filter((scope) => scopes.includes(scope));
  return [...new Set([...repositoriesFor(project.folders, names, origins, scopes), ...chosen])];
}

/** The person who looks at the workspace is `You` in its tickets. */
export const assigneeLabel = (name: string) => (name === 'You' ? 'Assigned to me' : name);

/** The Jira tasks that a project suggests, in one line. */
export function jiraSummary(project: Project, bindings: readonly Binding[]) {
  const scopes = scopesOf(bindings, 'jira');
  const codes = sourcesOf(project, 'jira').map((code) =>
    scopes.includes(code) ? code : code + ' (paused)',
  );
  if (!codes.length) return 'Choose projects';
  const { assignee, status, keyword } = project;
  return [codes.join(', '), assigneeLabel(assignee), status, keyword && `“${keyword}”`]
    .filter(Boolean)
    .join(' · ');
}
/** The repositories whose issues a project suggests, out of those that it could. */
export function githubSummary(project: Project, repositories: readonly string[]) {
  if (!repositories.length) return { label: 'No matching repos', hint: 'No matching repos' };
  const chosen = sourcesOf(project, 'github').filter((scope) => repositories.includes(scope));
  const count = `${chosen.length} of ${plural(repositories.length, 'repo')}`;
  return {
    label: chosen.length === 1 ? count + ' · ' + nameOf(chosen[0]) : count,
    hint: chosen.join(', ') || 'Choose repositories',
  };
}
