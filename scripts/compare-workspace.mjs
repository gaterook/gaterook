// Optional visual acceptance check. The reference and its test tooling are
// external inputs. Only the compiled Angular application runs on the app origin.
import { createRequire } from 'node:module';
import { mkdirSync, readFileSync, writeFileSync, realpathSync } from 'node:fs';
import { extname, join, sep } from 'node:path';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { APP_URL, routeAppUrl, serveUi } from '../desktop/src/main/app-protocol.ts';

import { heightOf, populatedRoutes, openPopulated } from './workspace-fixtures.mjs';
const root = fileURLToPath(new URL('../', import.meta.url));
const kit = realpathSync(process.argv[2]);
const require = createRequire(join(kit, 'package.json'));
const { chromium } = require('playwright-core');
const { PNG } = require(join(kit, 'node_modules/playwright-core/lib/utilsBundle.js'));
const populatedOnly = process.argv.includes('--populated');
const output = join(root, 'ai', populatedOnly ? 'comparison-populated' : 'comparison');
mkdirSync(output, { recursive: true });
async function serve(base, desktop = false) {
  const types = {
    '.html': 'text/html',
    '.js': 'text/javascript',
    '.png': 'image/png',
    '.svg': 'image/svg+xml',
    '.css': 'text/css',
    '.woff2': 'font/woff2',
  };
  const server = createServer(async (req, res) => {
    try {
      // Use the desktop's actual headers and nonce. A permissive test origin
      // can hide layout regressions caused by blocked inline styles.
      if (desktop) {
        const response = await serveUi(base, routeAppUrl(new URL(req.url, APP_URL)));
        res.writeHead(response.status, Object.fromEntries(response.headers));
        res.end(Buffer.from(await response.arrayBuffer()));
        return;
      }
      const name = new URL(req.url, 'http://localhost').pathname;
      const path = realpathSync(join(base, name === '/' ? 'index.html' : name));
      const type = types[extname(path)];
      if (!type || !path.startsWith(base + sep)) throw Error();
      res.setHeader('Content-Type', type);
      res.end(readFileSync(path));
    } catch {
      res.writeHead(404).end();
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { url: 'http://127.0.0.1:' + server.address().port, close: () => server.close() };
}
const app = await serve(join(root, 'ui/dist/workspace/browser'), true);
const reference = await serve(kit);
const browser = await chromium.launch({
  channel: 'chrome',
  args: [
    '--force-color-profile=srgb',
    '--disable-partial-raster',
    '--run-all-compositor-stages-before-draw',
    '--disable-gpu-rasterization',
  ],
});
// --matrix compares every variant, and --matrix=phone,small only the named ones.
const matrix = process.argv.find((arg) => /^--matrix(=|$)/.test(arg));
const names = matrix?.split('=')[1]?.split(',') ?? (matrix ? undefined : ['light']);
const variants = [
  ['light', 1320, 'light', 'no-preference'],
  ['dark', 1320, 'dark', 'no-preference'],
  ['high', 1320, 'light', 'more'],
  ['dark-high', 1320, 'dark', 'more'],
  ['narrow', 780, 'light', 'no-preference'],
  ['phone', 390, 'light', 'no-preference'],
  ['small', 320, 'light', 'no-preference'],
].filter(([name]) => !names || names.includes(name));
if (!variants.length) throw new Error('Unknown variant: ' + names);

const reports = [];
// --view=tasks,chats compares only these views.
const only = process.argv
  .find((arg) => arg.startsWith('--view='))
  ?.slice(7)
  .split(',');
const pages = (
  populatedOnly
    ? populatedRoutes
    : [
        'welcome',
        'home',
        'new',
        'tasks',
        'chats',
        'settings',
        'settings/apps',
        'settings/folders',
        'settings/general',
        'settings/grai',
        'settings/browser',
        'usage',
        'usage/runs',
        'new-project',
        'search',
        'account',
        'notifications',
        'grai',
      ]
).filter((page) => !only || only.includes(page));
if (!pages.length) throw new Error('Unknown view: ' + only);
const triggers = {
  'new-project': '[aria-label="New project"]',
  search: '#workspace-search',
  account: '[data-action=account]',
  notifications: '[data-action=inbox]',
};
try {
  const compare = async (route, [variant, width, colorScheme, contrast]) => {
    const viewport = { width, height: heightOf(route) };
    const key = (variant === 'light' ? '' : variant + '-') + route.replace('/', '-');
    const ctx = await browser.newContext({
      viewport,
      deviceScaleFactor: 1,
      reducedMotion: 'reduce',
      colorScheme,
      contrast,
    });
    await ctx.route('**/*', (r) =>
      [app.url, reference.url].includes(new URL(r.request().url()).origin) ? r.continue() : r.abort(),
    );
    const [a, b] = await Promise.all([ctx.newPage(), ctx.newPage()]);
    const errors = [];
    for (const p of [a, b]) {
      p.on('pageerror', (e) => errors.push(e.message));
      p.on('console', (m) => {
        if (m.type() === 'error') errors.push(m.text().slice(0, 160));
      });
    }
    if (populatedRoutes.includes(route)) await openPopulated(route, a, b, reference.url, app.url);
    else {
      await b.addInitScript(() => {
        const ok = (value) => async () => ({ value });
        window.workspace = {
          'workspace.snapshot': ok({
            capabilities: { simulated: true, browserAuth: true, serviceCount: 100 },
            started: true,
            projects: [],
            folders: {},
            connected: {},
            assignments: {},
            drafts: {},
            runs: [],
            migration: { present: false },
            identity: {
              name: 'Alex Morgan',
              workspace: 'Acme',
              account: 'alex@acme.example',
            },
          }),
          'agent.list': ok(
            ['Claude Desktop', 'Codex', 'Antigravity', 'Cursor', 'GitHub Copilot'].map((name, i) => ({
              name,
              id: ['claude-desktop', 'codex', 'antigravity', 'cursor', 'copilot'][i],
              installed: false,
              ready: false,
            })),
          ),
          'preferences.get': ok(null),
          'repository.folders': ok([]),
          'integration.status': ok([]),
          'services.status': ok({
            state: 'missing',
            count: 0,
            message: 'Installation failed. Check your connection and try again. You can still use chat.',
          }),
        };
        window.workspaceBrowser = ok({
          capabilities: { tabPairing: true, sampleData: true },
          enabled: true,
          sites: [],
          excluded: [],
          profiles: [],
          unavailable: null,
        });
        window.workspaceComputer = ok({ on: true, apps: [], permissions: { control: false, screen: false } });
      });
      const page = triggers[route] ? 'home' : route;
      await Promise.all([
        a.goto(reference.url + '/pages/workspace.html?setup=first&apps=missing&grai=error#' + page),
        b.goto(app.url + '/#' + page),
      ]);
      if (triggers[route])
        await Promise.all(
          [a, b].map(async (p) => {
            await p.waitForSelector('h1.gw-text-stat');
            await p.locator(triggers[route]).click({ timeout: 4000 });
            await p.waitForSelector('dialog[open]');
          }),
        );
    }
    const snaps = await Promise.all(
      [a, b].map(async (p, i) => {
        // A narrow window hides the heading under an open browser.
        await p.waitForSelector('h1', { timeout: 6000, state: 'attached' });
        await p.evaluate(() => document.fonts.ready);
        await p.waitForTimeout(150);
        const layout = await p
          .locator(
            '#screen, #screen *, .gw-titlebar__actions > *, .gw-sidebar__account, .gw-sidebar__account > *',
          )
          .evaluateAll((els) =>
            els.flatMap((el) => {
              const { x, y, width: w, height: h } = el.getBoundingClientRect();
              return h > 0 && w > 0 && el.tagName !== 'path'
                ? [{ el: el.tagName + '.' + el.classList[0], x, y, w, h }]
                : [];
            }),
          );
        writeFileSync(join(output, key + (i ? '-app' : '-kit') + '.json'), JSON.stringify(layout, null, 2));
        return PNG.sync.read(
          await p.screenshot({
            path: join(output, key + (i ? '-app' : '-kit') + '.png'),
            animations: 'disabled',
            caret: 'hide',
          }),
        );
      }),
    );
    const [expected, actual] = snaps;
    let different = 0;
    const regions = [0, 0, 0];
    const diff = new PNG({ ...viewport });
    for (let i = 0; i < expected.data.length; i += 4) {
      if (expected.data.readUInt32LE(i) !== actual.data.readUInt32LE(i)) {
        different++;
        regions[(i / 4) % viewport.width < 240 ? 0 : i / 4 < viewport.width * 56 ? 1 : 2]++;
        diff.data.writeUInt32BE(0xdc174bff, i);
      }
    }
    writeFileSync(join(output, key + '-diff.png'), PNG.sync.write(diff));
    const result = {
      route,
      variant,
      viewport,
      key,
      different,
      match: 100 * (1 - different / (viewport.width * viewport.height)),
      regions,
      errors,
    };
    console.log(result);
    reports.push(result);
    await ctx.close();
  };
  for (const variant of variants)
    for (let i = 0; i < pages.length; i += 5)
      await Promise.all(pages.slice(i, i + 5).map((route) => compare(route, variant)));
  reports.sort((a, b) => pages.indexOf(a.route) - pages.indexOf(b.route));
  const version = browser.version();
  writeFileSync(join(output, 'index.html'), report(reports, version));
  writeFileSync(join(output, 'results.json'), JSON.stringify({ version, reports }, null, 2));
  if (reports.some((r) => r.different || r.errors.length)) process.exitCode = 1;
} finally {
  await browser.close();
  reference.close();
  app.close();
}

function report(rows, version) {
  const passed = rows.filter((r) => r.different === 0 && !r.errors.length).length;
  return `<!doctype html><html lang="en"><meta charset="utf-8"><title>GateRook · Workspace visual comparison</title>
 <meta name="viewport" content="width=device-width,initial-scale=1">
 <style>
 *{box-sizing:border-box}body{font:15px system-ui;margin:0;color:#1a2531;background:#f4f6fa}
 main{max-width:1400px;margin:auto;padding:24px}h1{font-size:26px;margin:0 0 10px}
 header,nav{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}
 p{color:#4c596b;line-height:1.55;margin:8px 0 20px;max-width:100ch}
 b{font-variant-numeric:tabular-nums}strong{font-size:19px}nav{margin:16px 0}
 select,button{font:inherit;color:inherit;padding:7px;border:1px solid #b6bfcc;border-radius:7px;background:white}
 button{cursor:pointer}button[aria-pressed=true]{background:#1b385c;color:white}button:focus-visible,select:focus-visible{outline:3px solid #565bd9}
 #frame{overflow:auto;border:1px solid #c6cdda;border-radius:10px;background:white}
 figure{position:relative;margin:auto}img{width:100%;display:block}#top{position:absolute;inset:0}#bar{width:100%;margin:12px 0;accent-color:#334bbc}
 @media(prefers-color-scheme:dark){body{background:#111923;color:white}p{color:#d9e0f0}select,button{background:#223449}button[aria-pressed=true]{background:#9dc5ff;color:#152436}}
 </style><main><header><h1>GateRook · Workspace v3</h1><strong>${passed} of ${rows.length} exact matches</strong></header>
 <p>Compiled Angular screens compared with the design kit in Chrome ${version}. ${populatedOnly ? 'Both use the same simulated account, tickets and projects.' : 'Both use the same simulated first profile with no apps, no tickets and a failed GRAI install.'} Scale 1×, reduced motion, no masks, no pixel tolerance. This checks visible pixels only. Live credentials are outside this comparison.</p>
 <nav><select id="view" aria-label="Screen and viewport">${rows.map((r, i) => '<option value="' + i + '">' + r.route + ' · ' + r.variant + ' · ' + r.viewport.width + ' × ' + r.viewport.height + (r.different ? ' · ' + r.different + ' px' : '') + '</option>').join('')}</select>
 <div><button>Kit</button> <button>App</button> <button>Split</button> <button>Difference</button></div><b id="score"></b></nav>
 <div id="frame"><figure><img id="bottom" alt="Reference"><img id="top" alt="Comparison"></figure></div>
 <input id="bar" type="range" aria-label="Slide between kit and app" value="50"><p id="note"></p></main>
 <script>
 const rows=${JSON.stringify(rows.map(({ key, match, different, viewport }) => ({ key, match, different, viewport })))};
 const $=id=>document.getElementById(id);let mode=2;
 function show(){const r=rows[+$('view').value];document.querySelector('figure').style.width=r.viewport.width+'px';
 $('bottom').src=r.key+'-kit.png';$('top').src=r.key+(mode===3?'-diff.png':'-app.png');
 $('top').style.clipPath='inset(0 '+[100,0,100-$('bar').value,0][mode]+'% 0 0)';
 $('bottom').style.opacity=mode===3?.28:1;$('bar').hidden=mode!==2;
 $('score').textContent=(r.different?r.match.toFixed(6):'100')+'% · '+r.different+' different pixels';
 document.querySelectorAll('button').forEach((b,i)=>b.setAttribute('aria-pressed',i===mode));
 $('note').textContent=['Design kit','Angular application','App on the left, kit on the right. Move the slider to compare.','Red marks every changed pixel over a faded reference.'][mode]}
 document.querySelectorAll('button').forEach((b,i)=>b.onclick=()=>{mode=i;show()});$('view').onchange=show;$('bar').oninput=show;show()
 </script></html>`;
}
