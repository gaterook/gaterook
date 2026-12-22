import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { FILES } from './sync-ui-assets.mjs';

const ui = fileURLToPath(new URL('../ui/', import.meta.url));
const read = (path) => readFileSync(join(ui, path), 'utf8');
const names = (text, pattern) => [...text.matchAll(pattern)].map((match) => match[1]);
const sources = readdirSync(join(ui, 'src'), { recursive: true })
  .filter((path) => /\.(html|ts)$/.test(path) && !path.endsWith('.spec.ts'))
  .map((path) => read(join('src', path)));

test('the build carries every image and script that the interface loads by URL', () => {
  const used = new Set(sources.flatMap((text) => names(text, /assets\/([\w/-]+\.(?:js|png|svg))/g)));
  // AgentMark builds the names of the coding apps' marks, and the setup those of the services.
  const apps = names(/const agents = new Map\(\[([\s\S]*?)\]\);/.exec(read('src/app/workspace/parts.ts'))[1], /\['([a-z-]+)'/g);
  for (const app of apps) used.add(`integrations/${app === 'copilot' ? 'github-copilot.svg' : `${app}.png`}`);
  const services = names(/@for \(mark of \[([^\]]+)\]/.exec(read('src/app/workspace/workspace.html'))[1], /'(\w+)'/g);
  for (const service of services) used.add(`integrations/${service.toLowerCase()}.svg`);
  const copied = FILES.filter((name) => /\.(js|png|svg)$/.test(name));
  assert.deepEqual([...used].sort(), copied.sort());
  for (const name of ['atlassian', 'github']) assert.ok(existsSync(join(ui, 'public/mcp-logos', `${name}.png`)), name);
});

test('every icon that a template names is registered', () => {
  const registered = new Set();
  for (const path of ['src/app/kit/icons.generated.ts', 'src/app/workspace/icons.ts']) {
    const text = read(path);
    for (const name of names(text, /["']?name["']?:\s*["']([a-z0-9-]+)["']/g)) registered.add(name);
    for (const list of names(text, /["']?aliases["']?:\s*\[([^\]]+)\]/g)) names(list, /["']([a-z0-9-]+)["']/g).forEach((name) => registered.add(name));
  }
  const fixed = sources.flatMap((text) => names(text, /\slucideIcon="([^"]+)"/g));
  // The values of a condition: `[lucideIcon]="open ? 'chevron-up' : 'chevron-down'"`.
  const chosen = sources.flatMap((text) => names(text, /\[lucideIcon\]="([^"]+)"/g)).flatMap((expression) => names(expression, /[?:]\s*'([a-z0-9-]+)'/g));
  assert.ok(fixed.length > 100 && chosen.length > 10);
  assert.deepEqual([...new Set([...fixed, ...chosen])].filter((name) => !registered.has(name)), []);
});
