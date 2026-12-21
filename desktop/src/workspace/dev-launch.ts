import { createInterface } from 'node:readline';
import type { Readable } from 'node:stream';

export function watchDevLauncher(input: Readable, quit: () => void) {
  // npm can forward the terminal's interrupt again. The pipe may combine or split writes.
  const commands = createInterface({ input, terminal: false });
  commands.once('close', quit); // Also quit if the launcher exits and closes the pipe.
  commands.on('line', (line) => {
    if (line === 'quit') commands.close();
  });
}
