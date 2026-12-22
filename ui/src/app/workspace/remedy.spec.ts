import { TestBed } from '@angular/core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Toasts } from '../kit/toast';
import { folderProblem } from './folders';
import { RemedyButton, hasRemedy } from './remedy';

type Reply = { value: unknown } | { error: string };

describe('Remedy', () => {
  afterEach(() => {
    TestBed.resetTestingModule();
    document.body.replaceChildren();
    delete window.workspace;
  });

  function show(
    code: string,
    call = vi.fn(async (_input: object): Promise<Reply> => ({ value: true })),
  ) {
    window.workspace = { 'program.install': call, 'github.signin': call };
    const fixture = TestBed.createComponent(RemedyButton);
    document.body.append(fixture.nativeElement);
    fixture.componentRef.setInput('code', code);
    const done = vi.fn();
    fixture.componentInstance.done.subscribe(done);
    fixture.detectChanges();
    const host: HTMLElement = fixture.nativeElement;
    const button = () => host.querySelector('button');
    /** Until GateRook has an answer. */
    const press = async () => {
      button()!.click();
      await vi.waitFor(() => {
        fixture.detectChanges();
        expect(button()!.getAttribute('aria-busy')).not.toBe('true');
      });
    };
    const said = () => host.querySelector('[role="alert"]')?.textContent;
    return { fixture, host, button, press, said, done, call };
  }

  it.each([
    ['GIT_REQUIRED', 'Download Git', { id: 'git' }],
    ['GITHUB_CLI_REQUIRED', 'Download GitHub CLI', { id: 'gh' }],
    ['GITHUB_SIGN_IN', 'Sign in to GitHub', {}],
    ['GITHUB_ACCESS', 'Use another account', {}],
  ])('gets what %s stands for', async (code, label, input) => {
    const { button, press, said, done, call } = show(code);
    expect(hasRemedy(code)).toBe(true);
    expect(button()?.textContent?.trim()).toBe(label);
    await press();
    expect(call).toHaveBeenCalledExactlyOnceWith(input);
    expect(done).toHaveBeenCalledOnce();
    expect(said()).toBeUndefined();
    expect(TestBed.inject(Toasts).all()).toHaveLength(1);
  });

  it.each(['', 'DENIED', 'STALE', 'constructor'])('has nothing for "%s"', (code) => {
    const { host, button } = show(code);
    expect(hasRemedy(code)).toBe(false);
    expect(button()).toBeNull();
    expect(host.hidden).toBe(true);
  });

  it('starts once, and keeps quiet when the person says no', async () => {
    let answer = (_: Reply) => {};
    const call = vi.fn((_input: object) => new Promise<Reply>((resolve) => (answer = resolve)));
    const { fixture, button, said, done } = show('GIT_REQUIRED', call);
    button()!.click();
    fixture.detectChanges();
    expect(button()!.getAttribute('aria-busy')).toBe('true');
    button()!.click();
    expect(call).toHaveBeenCalledOnce();
    answer({ error: 'CANCELLED' });
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(button()!.getAttribute('aria-busy')).not.toBe('true');
    });
    expect(said()).toBeUndefined();
    expect(done).not.toHaveBeenCalled();
    expect(TestBed.inject(Toasts).all()).toEqual([]);
  });

  it.each([
    ['GIT_REQUIRED', 'INTEGRITY', 'The download was not the expected file'],
    ['GIT_REQUIRED', 'UNAVAILABLE', 'The download did not finish.'],
    ['GITHUB_CLI_REQUIRED', 'INCOMPATIBLE', 'There is no download for this computer.'],
    ['GITHUB_SIGN_IN', 'EXPIRED', 'expired'],
  ])('says why %s could not be solved: %s', async (code, error, reason) => {
    const call = vi.fn(async (_input: object): Promise<Reply> => ({ value: true }));
    call.mockResolvedValueOnce({ error });
    const { press, said, done } = show(code, call);
    await press();
    expect(said()).toContain(reason);
    expect(done).not.toHaveBeenCalled();
    // Another try starts without the old reason.
    await press();
    expect(said()).toBeUndefined();
    expect(done).toHaveBeenCalledOnce();
  });

  it('leaves an action alone that the person has left', async () => {
    let answer = (_: Reply) => {};
    const call = vi.fn((_input: object) => new Promise<Reply>((resolve) => (answer = resolve)));
    const { fixture, button, done } = show('GITHUB_SIGN_IN', call);
    button()!.click();
    fixture.destroy();
    answer({ value: true });
    await vi.waitFor(() => expect(TestBed.inject(Toasts).all()).toHaveLength(1));
    expect(done).not.toHaveBeenCalled();
  });

  it('explains a download that a folder needed the same way', () => {
    const refusal = (code: string) => Object.assign(new Error('Refused.'), { code });
    expect(folderProblem(refusal('INTEGRITY'))).toContain('The download was not the expected file');
    expect(folderProblem(refusal('FOLDER_PRIVATE'))).toBe('Refused.');
    expect(folderProblem(refusal('DENIED'))).toContain('Could not open this folder.');
    expect(folderProblem(refusal('CANCELLED'))).toBe('');
  });
});
