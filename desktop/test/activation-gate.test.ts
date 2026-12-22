import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ACTIVATION_DELAY_MS, ActivationGate } from '../src/main/activation-gate.ts';

describe('the 700 ms activation guard', () => {
  it('takes no answer until the question has been open for the whole delay', () => {
    let now = 1000;
    const gate = new ActivationGate(() => now);
    assert.equal(ACTIVATION_DELAY_MS, 700);
    assert.equal(gate.ready(), false);
    now += ACTIVATION_DELAY_MS - 1;
    assert.equal(gate.ready(), false);
    now += 1;
    assert.equal(gate.ready(), true);
  });
});
