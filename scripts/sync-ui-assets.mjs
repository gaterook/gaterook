#!/usr/bin/env node
// Copies bundled runtime assets into Angular's workspace before start, build, and test.
// ui/public/assets is ignored; only changed bytes are rewritten to avoid unnecessary rebuilds.
// Usage: node scripts/sync-ui-assets.mjs [--check]

import { build } from 'esbuild';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { prepareEditor } from './prepare-editor.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const ASSETS = join(ROOT, 'assets');
const OUT = join(ROOT, 'ui', 'public', 'assets');

/** [source relative to assets, target relative to ui/public/assets]. */
function entries() {
  const fonts = readdirSync(join(ASSETS, 'fonts'))
    .filter((f) => f.endsWith('.woff2') || f.endsWith('.txt'))
    .map((f) => [join('fonts', f), join('fonts', f)]);
  const integrations = readdirSync(join(ASSETS, 'integrations'))
    .filter((f) => f.endsWith('.svg') || f.endsWith('.png') || f.endsWith('.md'))
    .map((f) => [join('integrations', f), join('integrations', f)]);
  // The OpenSSF Best Practices artwork of the Overview map's seal, with its notice and the artwork's license.
  const openssf = readdirSync(join(ASSETS, 'openssf'))
    .filter((f) => f.endsWith('.svg') || f.endsWith('.md') || f.endsWith('.txt'))
    .map((f) => [join('openssf', f), join('openssf', f)]);
  return [...fonts, ...integrations, ...openssf, ['theme-boot.js', 'theme-boot.js'], ['logo-mark.svg', 'logo-mark.svg']];
}

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');

// Angular emits CSS imported by JavaScript into separate files. Give the dialog a stable URL for the
// stylesheet of its editor preset, including the upstream toolbar, menus and icons.
async function editorStyles() {
  const result = await build({
    absWorkingDir: ROOT,
    entryPoints: ['ui/src/app/pages/tasks/issue-description-model.ts'],
    bundle: true,
    format: 'esm',
    minify: true,
    write: false,
    outfile: 'issue-editor.js',
    define: {
      'process.env.NODE_ENV': '"production"',
      'process.env.REACT_SSR': 'false',
      'process.env.CLOUD_ENV': 'undefined',
    },
    loader: { '.png': 'empty', '.svg': 'empty' },
    plugins: [{
      name: 'static-editor-styles',
      setup(builder) {
        builder.onResolve({ filter: /.*/ }, (args) =>
          args.kind === 'dynamic-import' ? { path: args.path, external: true } : undefined);
      },
    }],
  });
  return result.outputFiles.find((file) => file.path.endsWith('.css')).contents;
}

async function sync(checkOnly) {
  let changed = 0;
  let stale = 0;
  const files = entries().map(([from, to]) => [to, readFileSync(join(ASSETS, from))]);
  files.push(['issue-editor.css', await editorStyles()]);
  for (const [to, source] of files) {
    const target = join(OUT, to);
    const same = existsSync(target) && sha(readFileSync(target)) === sha(source);
    if (same) continue;
    if (checkOnly) {
      stale += 1;
      console.error(`stale or missing: ui/public/assets/${to}`);
      continue;
    }
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, source);
    changed += 1;
  }
  if (checkOnly) {
    if (stale > 0) process.exit(1);
    console.log('UI assets are in sync');
  } else {
    console.log(`UI assets: ${changed === 0 ? 'up to date' : `${changed} file(s) copied`} → ui/public/assets`);
  }
}

const checkOnly = process.argv.includes('--check');
if (!checkOnly) prepareEditor(ROOT);
await sync(checkOnly);
