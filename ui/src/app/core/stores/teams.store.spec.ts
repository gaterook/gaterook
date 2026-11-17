import { describe, expect, it } from 'vitest';
import { initials } from './teams.store';

describe('initials', () => {
  it('takes the first letters of two words of a name', () => {
    expect(initials('Alice Martin')).toBe('AM');
    expect(initials('bob')).toBe('BO');
  });

  it('reads an address up to its @', () => {
    expect(initials('alice.martin@acme.example')).toBe('AM');
    expect(initials('bob@acme.example')).toBe('BO');
  });

  it('never leaves the avatar empty', () => {
    expect(initials('')).toBe('?');
  });
});
