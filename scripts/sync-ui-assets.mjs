#!/usr/bin/env node
// Copies the bundled files that the interface loads by URL into Angular's workspace before start, build and test. The
// stylesheet brings its fonts itself. ui/public/assets is ignored by Git: only changed bytes are rewritten to avoid
// unnecessary rebuilds, and what is no longer listed here is removed.
// Usage: node scripts/sync-ui-assets.mjs [--check]

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const ASSETS = join(ROOT, 'assets');
const OUT = join(ROOT, 'ui', 'public', 'assets');

/** Files of assets/, copied under the same names. */
export const FILES = [
  'theme-boot.js',
  'logo-mark.svg',
  // Coding apps.
  'integrations/antigravity.png',
  'integrations/claude-desktop.png',
  'integrations/codex.png',
  'integrations/cursor.png',
  'integrations/github-copilot.svg',
  // The services that the setup names.
  'integrations/aws.svg',
  'integrations/grafana.svg',
  'integrations/kubernetes.svg',
  'integrations/postgresql.svg',
  'integrations/redis.svg',
  // Notices of the marks and licences of the fonts.
  'integrations/SOURCES.md',
  'integrations/LICENSE-Octicons.md',
  'fonts/OFL-Inter.txt',
  'fonts/OFL-JetBrainsMono.txt',
];

function sync(checkOnly) {
  let changed = 0;
  let stale = 0;
  const update = (what, name, apply) => {
    if (checkOnly) {
      stale += 1;
      console.error(`${what}: ui/public/assets/${name}`);
    } else {
      apply();
      changed += 1;
    }
  };
  for (const name of FILES) {
    const source = readFileSync(join(ASSETS, name));
    const target = join(OUT, name);
    if (existsSync(target) && readFileSync(target).equals(source)) continue;
    update('stale or missing', name, () => {
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, source);
    });
  }
  for (const entry of existsSync(OUT) ? readdirSync(OUT, { recursive: true, withFileTypes: true }) : []) {
    const path = join(entry.parentPath, entry.name);
    const name = relative(OUT, path).split(sep).join('/');
    if (!entry.isDirectory() && !FILES.includes(name)) update('no longer used', name, () => rmSync(path));
  }
  if (stale > 0) process.exitCode = 1;
  else if (checkOnly) console.log('UI assets are in sync');
  else console.log(`UI assets: ${changed === 0 ? 'up to date' : `${changed} file(s) changed`} in ui/public/assets`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) sync(process.argv.includes('--check'));
