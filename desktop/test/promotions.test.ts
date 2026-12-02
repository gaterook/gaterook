import assert from 'node:assert/strict';
import { readFileSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { DAY_MS, MAX_INSTALL_DAYS, promotionInstallTime } from '../src/main/promotion-age.ts';
import { Promotions } from '../src/main/promotions.ts';
import { tempDir } from './helpers.ts';

const today = Date.parse('2026-11-25T00:00:00Z');
const campaign = {
  id: '189bf894-a3e1-4b84-b53b-3441b8992746', title: 'Enjoying GateRook?', description: 'Help other developers find the project.',
  actionLabel: 'Star on GitHub', url: 'https://github.com/gaterook/gaterook', icon: 'star',
  startsAt: '2026-11-24T00:00:00Z', endsAt: '2026-11-30T00:00:00Z', minDaysInstalled: 7,
};
const pixel = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aPncAAAAASUVORK5CYII=';
type FetchFeed = (url: string, init: RequestInit) => Promise<Response>;

function reply(url: string, body: BodyInit, init?: ResponseInit) {
  const res = new Response(body, init ?? { headers: { 'Content-Type': 'application/json' } });
  return Object.defineProperty(res, 'url', { value: url });
}

function fixture(opts: { platform?: NodeJS.Platform; installedAt?: number | null; now?: number } = {}) {
  let now = opts.now ?? today;
  let payload: unknown = { promotions: [campaign] };
  const calls: { url: string; init: RequestInit }[] = [];
  let respond: FetchFeed = async url => reply(url, JSON.stringify(payload));
  const service = new Promotions({ platform: opts.platform ?? 'darwin', now: () => now,
    installedAt: opts.installedAt === undefined ? today - DAY_MS * 7 : opts.installedAt,
    request: async (url, init) => { calls.push({ url, init }); return respond(url, init); } });
  return { service, calls, advance: (ms: number) => { now += ms; },
    feed: (rows: unknown) => { payload = { promotions: rows }; }, respond: (fn: FetchFeed) => { respond = fn; } };
}

describe('desktop promotions', () => {
  it('requests only OS and completed days from the canonical HTTPS endpoint and exposes display fields', async () => {
    for (const [platform, os] of [['darwin', 'macos'], ['win32', 'windows']] as const) {
      const f = fixture({ platform });
      const [result] = await f.service.list();
      assert.deepEqual(result, { id: campaign.id, title: campaign.title, description: campaign.description,
        actionLabel: campaign.actionLabel, icon: 'star', startsAt: campaign.startsAt, endsAt: campaign.endsAt });
      const { url, init } = f.calls[0]!;
      assert.equal(url, 'https://gaterook.com/api/v1/promotions?os=' + os + '&daysInstalled=7');
      assert.equal(init.method, 'GET');
      assert.equal(init.redirect, 'error');
      assert.equal(init.credentials, 'omit');
      assert.equal(init.cache, 'no-store');
      assert.deepEqual(init.headers, { Accept: 'application/json' });
      assert.ok(init.signal instanceof AbortSignal);
    }
  });

  it('skips unsupported systems and unreadable age markers and clamps clock rollback and old ages', async () => {
    for (const f of [fixture({ platform: 'linux' }), fixture({ installedAt: null })]) {
      assert.deepEqual(await f.service.list(), []);
      assert.equal(f.calls.length, 0);
    }
    const future = fixture({ installedAt: today + 1000 });
    assert.deepEqual(await future.service.list(), []);
    assert.match(future.calls[0]!.url, /daysInstalled=0$/);
    const past = fixture({ installedAt: today - (MAX_INSTALL_DAYS + 10) * DAY_MS });
    await past.service.list();
    assert.match(past.calls[0]!.url, new RegExp('daysInstalled=' + MAX_INSTALL_DAYS + '$'));
  });

  it('keeps the origin allowlist exact, validates lengths, UTC dates and ages, and drops malformed records', async () => {
    const badUrls = ['http://github.com/repo', 'https://user@github.com/', 'https://github.com:443/', 'https://github.com:8443/',
      'https://github.com.evil.example/', 'https://www.reddit.com@evil.example/', 'https://reddit.com./', 'https://github.com\\@example.org/',
      '//gaterook.com/', 'javascript:alert(1)', 'https://gaterook.com/' + 'a'.repeat(2048)];
    const invalid = [
      ...badUrls.map(url => ({ ...campaign, url })),
      { ...campaign, title: 'x'.repeat(101) }, { ...campaign, description: 'x'.repeat(241) }, { ...campaign, actionLabel: 'x'.repeat(51) },
      { ...campaign, title: '\u2063hidden' }, { ...campaign, actionLabel: 'two\u2028lines' },
      { ...campaign, icon: 'unknown' }, { ...campaign, id: '' }, { ...campaign, minDaysInstalled: 0.5 },
      { ...campaign, startsAt: '2026-11-10' }, { ...campaign, startsAt: '2026-02-30T00:00:00Z' },
      { ...campaign, endsAt: campaign.startsAt }, { ...campaign, id: {} },
    ];
    for (const row of invalid) {
      const f = fixture();
      f.feed([row, { ...campaign, id: '2', url: 'https://www.reddit.com/r/example/' }]);
      assert.deepEqual((await f.service.list()).map(p => p.id), ['2']);
    }
    const f = fixture(); f.feed([campaign, campaign]);
    assert.deepEqual(await f.service.list(), []);
  });

  it('accepts bounded static PNG illustrations only and keeps the built-in icon on invalid images', async () => {
    const match = pixel.slice(pixel.indexOf(',') + 1);
    const badDimensions = Buffer.from(match, 'base64'); badDimensions.writeUInt32BE(97, 16);
    const badType = Buffer.from(match, 'base64'); badType.write('acTL', 37);
    const badSignature = Buffer.from(match, 'base64'); badSignature[0] = 0;
    const invalid = [null, 'https://github.com/icon.png', 'data:image/svg+xml,<svg/>', pixel + '!', pixel + 'AA==',
      pixel + 'A'.repeat(65_536), ...[badDimensions, badType, badSignature].map(b => 'data:image/png;base64,' + b.toString('base64'))];
    for (const value of [pixel, ...invalid]) {
      const f = fixture();
      f.feed([{ ...campaign, illustration: value }]);
      const [p] = await f.service.list();
      assert.equal(p?.icon, 'star');
      assert.equal(p?.illustration, value === pixel ? pixel : undefined);
    }
  });

  it('applies exclusive expiry, submillisecond UTC edges, and completed-day eligibility even on cached reads', async () => {
    const f = fixture({ installedAt: today - DAY_MS * 7 + 1 });
    f.feed([{ ...campaign, startsAt: '2026-11-25T00:00:00.000001Z', endsAt: '2026-11-25T00:00:00.003Z' }]);
    assert.deepEqual(await f.service.list(), []);
    f.advance(1); assert.equal((await f.service.list()).length, 1);
    assert.match(f.calls.at(-1)!.url, /daysInstalled=7$/);
    f.advance(2); assert.deepEqual(await f.service.list(), []);
    assert.equal(f.calls.length, 2);
    await assert.rejects(f.service.open(campaign.id, async () => assert.fail()), /no longer available/);
  });

  it('coalesces requests, limits caching and fails closed on a failed refresh', async () => {
    const f = fixture();
    await Promise.all([f.service.list(), f.service.list(), f.service.list()]);
    f.advance(59_999); assert.equal((await f.service.list()).length, 1); assert.equal(f.calls.length, 1);
    f.advance(2); f.respond(async () => { throw Error('Offline'); });
    assert.deepEqual(await f.service.list(), []); assert.equal(f.calls.length, 2);
    await assert.rejects(f.service.open(campaign.id, async () => assert.fail()), /no longer available/);
  });

  it('requires an advertised ID and freshly verifies that the same destination and campaign still exist', async () => {
    const f = fixture();
    const opened: string[] = [];
    const launch = async (url: string) => { opened.push(url); };
    await assert.rejects(f.service.open(campaign.id, launch));
    await f.service.list();
    for (const id of [campaign.url, {}, 'unknown']) await assert.rejects(f.service.open(id, launch));
    await f.service.open(campaign.id, launch);
    assert.deepEqual(opened, [campaign.url]); assert.equal(f.calls.length, 2);
    for (const replacement of [[], [{ ...campaign, title: 'Another title' }], [{ ...campaign, url: 'https://reddit.com/' }],
        [{ ...campaign, minDaysInstalled: 8 }], [{ ...campaign, endsAt: '2026-11-24T12:00:00Z' }]]) {
      f.feed(replacement);
      await assert.rejects(f.service.open(campaign.id, launch));
    }
    assert.equal(opened.length, 1);
  });

  it('binds an in-flight action to the original document', async () => {
    const f = fixture();
    await f.service.list();
    const deferred = Promise.withResolvers<void>();
    f.respond(async url => { await deferred.promise; return reply(url, JSON.stringify({ promotions: [campaign] })); });
    const action = f.service.open(campaign.id, async () => assert.fail());
    f.service.forgetWindow(); deferred.resolve();
    await assert.rejects(action, /no longer available/);
    await assert.rejects(f.service.open(campaign.id, async () => assert.fail()), /no longer available/);
  });

  it('rejects redirects, other issuers, oversized streamed or declared bodies and invalid envelopes', async () => {
    const payload = JSON.stringify({ promotions: [campaign] });
    const failures: FetchFeed[] = [
      async () => reply('https://evil.example/api', payload),
      async url => Object.defineProperty(reply(url, payload), 'redirected', { value: true }),
      async url => reply(url, payload, { status: 302 }), async url => reply(url, payload, { headers: { 'Content-Type': 'text/html' } }),
      async url => reply(url, payload, { headers: { 'Content-Type': 'application/json', 'Content-Length': '2000000' } }),
      async url => reply(url, new ReadableStream({ start(controller) {
        controller.enqueue(new Uint8Array(900_000)); controller.enqueue(new Uint8Array(900_000)); controller.close();
      }})),
      async url => reply(url, JSON.stringify({ promotions: Array(21).fill(campaign) })), async url => reply(url, '{'),
    ];
    for (const fail of failures) {
      const f = fixture(); f.respond(fail); assert.deepEqual(await f.service.list(), []);
    }
  });
});

describe('promotion installation age', () => {
  it('migrates from a long-lived legacy profile marker without reading or transferring its identity', t => {
    const temp = tempDir('promo-age'); t.after(temp.remove);
    const old = new Date('2020-11-05T00:00:00Z');
    const legacy = join(temp.dir, 'install-id');
    writeFileSync(legacy, 'fixture'); utimesSync(legacy, old, old);
    assert.equal(promotionInstallTime(temp.dir), old.getTime());
    utimesSync(legacy, new Date(), new Date());
    assert.equal(promotionInstallTime(temp.dir), old.getTime());
    assert.equal(readFileSync(legacy, 'utf8'), 'fixture');
  });

  it('initializes new profiles on launch, survives upgrades/clock rollback and rejects corrupt or linked state', t => {
    const temp = tempDir('promo-new'); t.after(temp.remove);
    const profile = join(temp.dir, 'new-profile');
    const before = Date.now() - 1000;
    const first = promotionInstallTime(profile);
    assert.ok(first && first >= before && first <= Date.now());
    assert.equal(promotionInstallTime(profile, first - DAY_MS), first);
    writeFileSync(join(profile, 'installed-at'), 'invalid'); assert.equal(promotionInstallTime(profile), null);
    if (process.platform !== 'win32') {
      const linked = join(temp.dir, 'profile-link');
      symlinkSync(profile, linked);
      assert.equal(promotionInstallTime(linked), null);
    }
  });
});
