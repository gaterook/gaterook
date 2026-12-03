import { lstat, stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import type { OpenDialogOptions, OpenDialogReturnValue } from 'electron';
import type { GrantedPath } from '../shared/contract.ts';

type ShowDialog = (options: OpenDialogOptions) => Promise<OpenDialogReturnValue>;
/** Registers a chosen path with the core (`/internal/files/grant`) and returns its one-time token. */
type Grant = (path: string, purpose: 'project-folder' | 'agent-folder' | 'agent-file') => Promise<string>;

// A message takes at most this many attachments; the core refuses more.
const MAX_AGENT_FILES = 10;

/**
 * The folder of a Development project. Main shows the native dialog and registers the chosen path with the core
 * (purpose `project-folder`); the renderer gets the grant token, and the path only to show it. Nothing here reads the
 * folder: the core checks it again when it redeems the token.
 */
export async function chooseProjectFolderPath(showDialog: ShowDialog, grant: Grant): Promise<GrantedPath | null> {
  return chooseFolder(showDialog, grant, 'project-folder', 'Choose the project’s folder');
}

/** A folder an agent may use (purpose `agent-folder`), granted as a project's folder is. */
export async function chooseAgentFolderPath(showDialog: ShowDialog, grant: Grant): Promise<GrantedPath | null> {
  return chooseFolder(showDialog, grant, 'agent-folder', 'Choose a folder for the agent');
}

/** Files an agent may use (purpose `agent-file`): all are checked before any is granted, so a pick is all or nothing. */
export async function chooseAgentFilePaths(showDialog: ShowDialog, grant: Grant): Promise<readonly GrantedPath[] | null> {
  const result = await showDialog({
    title: 'Choose files for the agent',
    buttonLabel: 'Choose files',
    properties: ['openFile', 'multiSelections'],
  });
  if (result.canceled || !result.filePaths.length) return null;
  return grantAgentFiles(result.filePaths, grant);
}

/** Checks the complete selection from the dialog or the isolated preload before issuing any grant. */
export async function grantAgentFiles(paths: unknown, grant: Grant): Promise<readonly GrantedPath[]> {
  if (!Array.isArray(paths) || !paths.length) throw new Error('Choose one or more files.');
  if (paths.length > MAX_AGENT_FILES) throw new Error(`Choose at most ${MAX_AGENT_FILES} files at a time.`);
  const files: string[] = [];
  for (const path of paths) {
    if (typeof path !== 'string' || !plainPath(path) || !(await lstat(path).catch(() => null))?.isFile()) {
      throw new Error('Choose existing files, not folders or links.');
    }
    files.push(path);
  }
  const granted: GrantedPath[] = [];
  for (const path of files) granted.push({ token: await grant(path, 'agent-file'), display: path });
  return granted;
}

async function chooseFolder(showDialog: ShowDialog, grant: Grant, purpose: 'project-folder' | 'agent-folder',
  title: string): Promise<GrantedPath | null> {
  const result = await showDialog({ title, buttonLabel: 'Choose folder', properties: ['openDirectory'] });
  if (result.canceled || !result.filePaths.length) return null;
  const path = result.filePaths[0]!;
  if (!plainPath(path) || !(await stat(path).catch(() => null))?.isDirectory()) {
    throw new Error('Choose an existing folder.');
  }
  return { token: await grant(path, purpose), display: path };
}

/** An absolute path of at most 2,000 characters, without control characters. */
export function plainPath(path: string): boolean {
  return isAbsolute(path) && path.length <= 2000 && !/[\u0000-\u001f\u007f]/.test(path);
}
