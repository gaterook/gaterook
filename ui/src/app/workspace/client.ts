interface Response {
  value?: unknown;
  error?: string;
}
declare global {
  interface Window {
    readonly workspaceTitlebar?: boolean;
    workspace?: Record<string, (input: object) => Promise<Response>>;
  }
}
const errors: Record<string, string> = {
  DENIED: 'Access denied. Check the account, repository and permissions.',
  AGENT_PAGE: 'This page belongs to an agent. Do this in the window of GateRook.',
  STALE: 'This changed while you were working. Refresh and review it again.',
  CONFLICT: 'A conflicting change was found. Refresh before trying again.',
  EXPIRED: 'The selection expired. Choose it again.',
  BUSY: 'This operation is busy. Try again shortly.',
  INTEGRITY: 'The record could not be verified. Check the workspace profile.',
  CANCELLED: 'Cancelled.',
  INVALID_INPUT: 'Check the selected values and try again.',
  AUTH_REQUIRED: 'Reconnect this account in Settings.',
  OTHER_ACCOUNT: 'This is a different account. To connect it as well, use “Add account”.',
  IN_USE: 'Another connected account already shows one of these projects or repositories. Choose others.',
  LIMIT: 'The response is too large. Narrow the selection.',
  FILE_CHANGED: 'An attached file changed or its access expired. Remove it from the message, then add it again.',
  SOURCE_BUSY: 'Close GateRook 2 and inspect the source again.',
  LEGACY_UNLOCK_REQUIRED: 'Unlock the GateRook 2 profile in the system keychain and try again.',
  GRAI_UPGRADE_REQUIRED:
    'This GRAI installation cannot review protected imports. Update GRAI before moving services. You can transfer ticket systems and history separately.',
  TRANSFER_DENIED: 'GateRook could not verify this transfer. Inspect the source and destinations again.',
  RATE_LIMITED: 'The provider is rate limiting requests. Try again later.',
  REFUSED: 'The provider refused this change. Check what it requires there and try again.',
  INCOMPATIBLE: 'This action is unavailable on this system.',
  OUTCOME_UNKNOWN: 'The result is unknown. Check the destination before trying again.',
  AUTHOR_REQUIRED: 'Git needs your name and email for a commit. Set user.name and user.email, then try again.',
  CHANGES_STAGED:
    'The folder of this run has staged changes. Commit or unstage them in your Git client, then try again.',
  GIT_REQUIRED: 'This needs Git, and this computer has no recent version of it.',
  GITHUB_CLI_REQUIRED: 'GateRook opens pull requests with the GitHub CLI, and this computer has no recent version of it.',
  GITHUB_SIGN_IN: 'Sign in to GitHub to work with pull requests.',
  NO_PLACE: 'GateRook cannot tell where the tickets of this project belong. Choose the place yourself.',
  FOLDER_PRIVATE: 'This folder holds private data of your account or your apps. Choose another folder.',
  FOLDER_CHANGED:
    'A folder of this run was moved or deleted, or an original folder is on another branch. Put it back, then try again.',
};
/** The code of a refusal, or nothing for any other error. */
export const codeOf = (e: unknown) =>
  e instanceof Error && 'code' in e && typeof e.code === 'string' ? e.code : '';
export async function request<T>(method: string, input: object = {}): Promise<T> {
  const api = window.workspace;
  if (!api || !Object.hasOwn(api, method)) throw new Error('Open the GateRook workspace desktop build.');
  const r = await api[method](input);
  if (r.error)
    throw Object.assign(new Error(errors[r.error] ?? 'Unavailable. Check the application and connection.'), {
      code: r.error,
    });
  return r.value as T;
}
