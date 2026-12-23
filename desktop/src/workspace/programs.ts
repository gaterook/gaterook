import type { MessageBoxOptions } from 'electron';
import type { Core } from './core.ts';

type CoreClient = Pick<Core, 'call'>;
type Ask = (options: MessageBoxOptions) => Promise<{ response: number }>;

const names = { git: 'Git', gh: 'the GitHub CLI' } as const;
type Program = keyof typeof names;

/** What GitHub asks a person to open. Nothing else is ever opened for a sign-in. */
const page = 'https://github.com/login/device';

/** What the core would download. Its hash ships with the application. Nothing when the program is there. */
async function offered(id: Program, core: CoreClient) {
  const { ready, version, source, size } = (await core.call('private.program.offer', { id })) as {
    ready?: boolean;
    version: string;
    source: string;
    size: number;
  };
  if (ready) return undefined;
  const title = id === 'git' ? 'Git' : 'GitHub CLI';
  return [
    `${title} ${version}, ${Math.round(size / 1e6)} MB, from ${source}.`,
    'GateRook checks the download and keeps it in its own folder. Nothing else on this computer changes.',
  ];
}

/** The download goes on in the core, so one request never has to wait for all of it. */
async function download(id: Program, core: CoreClient, valid: () => boolean) {
  for (;;) {
    const { done } = (await core.call('private.program.install', { id })) as { done: boolean };
    if (!valid()) throw new Error('CANCELLED');
    if (done) return;
  }
}

export async function installProgram(
  ask: Ask,
  input: Record<string, unknown>,
  core: CoreClient,
  valid: () => boolean,
) {
  const id = input['id'];
  if (Object.keys(input).length !== 1 || (id !== 'git' && id !== 'gh')) throw new Error('INVALID_INPUT');
  const detail = await offered(id, core);
  if (!detail) return true;
  const answer = await ask({
    message: `Download ${names[id]} for GateRook?`,
    detail: detail.join('\n'),
    buttons: ['Cancel', 'Download'],
    defaultId: 0,
    cancelId: 0,
  });
  if (answer.response !== 1 || !valid()) throw new Error('CANCELLED');
  await download(id, core, valid);
  return true;
}

/** Adds a folder that the person chose. A repository can need a Git that this computer lacks. */
export async function addFolder(ask: Ask, path: string, core: CoreClient, valid: () => boolean) {
  const add = (input: object) => core.call('repository.pick', input);
  try {
    return await add({ path });
  } catch (e) {
    if (!(e instanceof Error) || e.message !== 'GIT_REQUIRED') throw e;
  }
  const detail = await offered('git', core).catch(() => undefined);
  const answer = await ask({
    message: 'This folder is a Git repository, but this computer has no recent Git.',
    detail: [
      JSON.stringify(path),
      ...(detail ?? ['Install Git to use branches and to review changes.']),
      'Without Git, agents change the folder itself, and there is no review of what they changed.',
    ].join('\n'),
    buttons: ['Cancel', 'Add without Git', ...(detail ? ['Download Git'] : [])],
    defaultId: 0,
    cancelId: 0,
  });
  if (answer.response < 1 || !valid()) throw new Error('CANCELLED');
  if (answer.response === 1) return add({ path, withoutGit: true });
  await download('git', core, valid);
  return add({ path });
}

interface Desk {
  ask: Ask;
  copy: (text: string) => void;
  open: (url: string) => Promise<void>;
}

/**
 * Signs the GitHub CLI in. GitHub shows its own page in the browser, and the GitHub CLI keeps the
 * sign-in. The page of GateRook learns only whether it worked.
 */
export class GitHubSignIn {
  private active?: AbortController;

  cancel() {
    this.active?.abort();
  }

  async run(input: Record<string, unknown>, desk: Desk, core: CoreClient, valid: () => boolean) {
    if (Object.keys(input).length) throw new Error('INVALID_INPUT');
    if (this.active) throw new Error('BUSY');
    const stop = (this.active = new AbortController());
    const finished = new AbortController();
    const check = () => {
      if (stop.signal.aborted || !valid()) throw new Error('CANCELLED');
    };
    let begun = false;
    try {
      const { code, own } = (await core.call('private.github.begin', {})) as { code: string; own: boolean };
      begun = true;
      check();
      const answer = await desk.ask({
        message: 'Sign in to GitHub with the code ' + code,
        detail: [
          'GateRook copies the code and opens ' + page.slice('https://'.length) + ' in your browser.',
          'Enter the code there and approve the GitHub CLI. ' +
            (own
              ? 'The copy that belongs to GateRook keeps the sign-in. Another GitHub CLI on this computer may then ask you to sign in again.'
              : 'It keeps the sign-in, so it counts in your terminal too.'),
        ].join('\n'),
        buttons: ['Cancel', 'Copy code and open GitHub'],
        defaultId: 1,
        cancelId: 0,
        signal: stop.signal,
      });
      if (answer.response !== 1) throw new Error('CANCELLED');
      check();
      desk.copy(code);
      await desk.open(page);
      void desk
        .ask({
          message: 'Waiting for GitHub',
          detail: 'Enter the code ' + code + ' in your browser and approve the GitHub CLI.',
          buttons: ['Cancel'],
          signal: AbortSignal.any([stop.signal, finished.signal]),
        })
        .then(
          () => stop.abort(),
          () => undefined,
        );
      for (let done = false; !done;) {
        check();
        ({ done } = (await core.call('private.github.finish', {}, stop.signal)) as { done: boolean });
      }
      begun = false;
      return true;
    } finally {
      this.active = undefined;
      finished.abort();
      if (begun) await core.call('private.github.cancel', {}).catch(() => undefined);
    }
  }
}
