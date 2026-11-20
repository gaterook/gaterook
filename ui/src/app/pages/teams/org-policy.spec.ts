import { ENV_SETTINGS, POLICY_SETTINGS, PolicyObject, allowedIn, changed, daysIn, loosened, numberErrors, settingWords, valueAt, withValue } from './org-policy';

/**
 * The policy as the Teams screen edits it: each setting compared by the order of its values, as the core compares
 * it again when the change is made (docs/teams.md §6), and the words the editor and its card use.
 */

const POLICY: PolicyObject = {
  sharing: { enabled: true, external: { dev: 'allowed', stage: 'allowed', prod: 'not-allowed' } },
  modes: { remote: { dev: 'allowed', stage: 'allowed', prod: 'allowed' }, copy: { dev: 'allowed', stage: 'allowed', prod: 'not-allowed' } },
  lease: { days: { dev: { default: 7, max: 30 }, stage: { default: 7, max: 30 }, prod: { default: 1, max: 3 } } },
  reconfirm: { days: { dev: 30, stage: 30, prod: 7 } },
  share: { maxDays: { dev: 365, stage: 365, prod: 90 } },
  updates: { widen: { dev: 'auto', stage: 'auto', prod: 'confirm' } },
  proxies: { relay: 'allowed', serve: { dev: 'allowed', stage: 'allowed', prod: 'not-allowed' } },
  transport: { relay: 'auto' },
  invite: { members: true },
  remote: { limits: { callsPerMinute: 60 } },
};

const looser = (path: string, value: boolean | number | string): string[] => loosened(POLICY, withValue(POLICY, path, value)).map((s) => settingWords(s));

describe('the policy the Teams screen edits', () => {
  it('reads and writes a setting by its path, copying only the objects on the way', () => {
    const next = withValue(POLICY, 'share.maxDays.prod', 30);
    expect(valueAt(next, 'share.maxDays.prod')).toBe(30);
    expect(valueAt(POLICY, 'share.maxDays.prod')).toBe(90);
    expect(next['modes']).toBe(POLICY['modes']);
    expect(valueAt(POLICY, 'share.nothing.here')).toBeUndefined();
  });

  it('compares each setting by the order of its values', () => {
    expect(looser('modes.copy.prod', 'allowed')).toEqual(['Copies (production)']);
    expect(loosened(POLICY, withValue(POLICY, 'sharing.external.prod', 'allowed')).map((s) => settingWords(s, 'Acme'))).toEqual(['People outside Acme (production)']);
    expect(looser('modes.copy.dev', 'not-allowed')).toEqual([]);
    expect(looser('share.maxDays.prod', 91)).toEqual(['Longest share (production)']);
    expect(looser('share.maxDays.prod', 30)).toEqual([]);
    expect(looser('updates.widen.prod', 'auto')).toEqual(['Tools added later (production)']);
    expect(looser('updates.widen.dev', 'confirm')).toEqual([]);
    expect(looser('sharing.enabled', false)).toEqual([]);
    expect(looser('invite.members', false)).toEqual([]);
    expect(looser('proxies.relay', 'not-allowed')).toEqual([]);
    // A relay only and directly only can't be compared with each other; either is stricter than both ways.
    expect(looser('transport.relay', 'relay-only')).toEqual([]);
    expect(loosened(withValue(POLICY, 'transport.relay', 'relay-only'), withValue(POLICY, 'transport.relay', 'direct-only')).map((s) => settingWords(s)))
      .toEqual(['How sessions connect']);
    expect(loosened(withValue(POLICY, 'sharing.enabled', false), POLICY).map((s) => settingWords(s))).toEqual(['Admins and hosts may share endpoints']);
  });

  it('counts a value of a kind the setting doesn’t take as looser, and ignores settings it doesn’t edit', () => {
    expect(looser('share.maxDays.prod', 'ninety')).toEqual(['Longest share (production)']);
    expect(looser('modes.copy.prod', 'sometimes')).toEqual(['Copies (production)']);
    expect(looser('remote.limits.callsPerMinute', 600)).toEqual([]);
    expect(changed(POLICY, withValue(POLICY, 'remote.limits.callsPerMinute', 600))).toBe(false);
    expect(changed(POLICY, withValue(POLICY, 'reconfirm.days.dev', 14))).toBe(true);
  });

  it('checks the numbers typed, and that a copy’s lease is no longer than its longest one', () => {
    const typed = Object.fromEntries(POLICY_SETTINGS.filter((s) => s.row.kind === 'number').map((s) => [s.path, String(valueAt(POLICY, s.path))]));
    expect(numberErrors(typed)).toEqual({});
    expect(numberErrors({ ...typed, 'share.maxDays.dev': '366', 'reconfirm.days.prod': ' 7 ', 'lease.days.stage.max': '1.5' })).toEqual({
      'share.maxDays.dev': 'A whole number of days from 1 to 365.',
      'lease.days.stage.max': 'A whole number of days from 1 to 30.',
    });
    expect(numberErrors({ ...typed, 'lease.days.prod.default': '4' })).toEqual({ 'lease.days.prod.default': 'No longer than the longest lease, 3 days.' });
    expect(numberErrors({ ...typed, 'lease.days.prod.default': '1', 'lease.days.prod.max': '1' })).toEqual({});
  });

  it('says on the card where something is allowed, and how long, in few words', () => {
    const row = (id: string) => ENV_SETTINGS.find((r) => r.id === id)!;
    expect(allowedIn(POLICY, row('remote'))).toBe('Every environment');
    expect(allowedIn(POLICY, row('copy'))).toBe('Development and staging');
    expect(allowedIn(withValue(POLICY, 'modes.copy.dev', 'not-allowed'), row('copy'))).toBe('Staging only');
    expect(allowedIn(withValue(withValue(POLICY, 'modes.copy.dev', 'not-allowed'), 'modes.copy.stage', 'not-allowed'), row('copy'))).toBe('Not allowed');
    expect(daysIn(POLICY, row('share-days'))).toBe('365 days; production 90');
    expect(daysIn(withValue(POLICY, 'share.maxDays.prod', 365), row('share-days'))).toBe('365 days');
    expect(daysIn(withValue(POLICY, 'share.maxDays.stage', 30), row('share-days'))).toBe('Development 365, staging 30, production 90 days');
    expect(daysIn(withValue(withValue(withValue(POLICY, 'share.maxDays.dev', 1), 'share.maxDays.stage', 1), 'share.maxDays.prod', 1), row('share-days'))).toBe('1 day');
  });
});
