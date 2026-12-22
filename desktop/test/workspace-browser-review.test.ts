import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeDomain } from '../src/main/browser-cookies.ts';
import { activeReview, applySiteRules, canExcludeDomain, canExcludeSite, type SiteReview } from '../src/workspace/browser-review.ts';

const profile = { id: 'test', browser: 'Browser', profile: 'Work' };
const state = { profiles: [profile], unavailable: null, sites: [], excluded: [] };
const review: SiteReview = {
  profile: profile.id,
  label: 'Browser · Work',
  rows: ['mail.example.org', 'other.example', '127.0.0.1'].map((site, i) => ({
    site, cookies: i, storage: 1, imported: i === 0, excluded: i === 2,
  })),
};

test('only a current review of the selected profile can authorize a row exclusion', () => {
  const until = Date.now() + 300000;
  assert.equal(activeReview(review, profile.id, state, until), review);
  assert.equal(activeReview(undefined, profile.id, state, until), undefined);
  assert.equal(activeReview(review, 'different', state, until), undefined);
  assert.equal(activeReview(review, profile.id, state, Date.now()), undefined);
  for (const change of [
    { profiles: [] },
    { profiles: [{ ...profile, profile: 'Personal' }] },
    { unavailable: 'Access revoked' },
  ]) {
    assert.equal(activeReview(review, profile.id, { ...state, ...change }, until), undefined);
  }
  assert(canExcludeSite(review, 'mail.example.org'));
  for (const domain of ['example.org', 'sub.mail.example.org', '127.0.0.1', 'unknown.example', null]) {
    assert(!canExcludeSite(review, domain));
  }
});

test('an exclusion names a site, never a top-level domain', () => {
  for (const domain of ['bank.example', 'localhost', '127.0.0.1', '[::1]', 'b\u00fccher.example'])
    assert(canExcludeDomain(normalizeDomain(domain)), domain);
  for (const domain of ['com', 'Com.', 'example', 'localhosts']) assert(!canExcludeDomain(normalizeDomain(domain)), domain);
});

test('rule changes update the reviewed rows without changing their counts, order or source data', () => {
  const rows = applySiteRules(review.rows, { ...state, excluded: ['example.org', '127.0.0.1'] });
  assert.deepEqual(rows, [{ ...review.rows[0], excluded: true, imported: false }, ...review.rows.slice(1)]);
  assert(!canExcludeSite({ ...review, rows }, 'mail.example.org'));
  assert(canExcludeSite(review, 'mail.example.org'));
  const restored = applySiteRules(rows, state);
  assert(restored.every((row) => !row.excluded && !row.imported));
});
