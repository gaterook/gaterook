import { TestBed } from '@angular/core/testing';
import { DesktopBridge } from '../../core/desktop/desktop-bridge';
import { ACTIVATION_DELAY_MS } from '../../kit/activation-guard';
import { GwComputerUseAccess } from './computer-use-access';

const editor = { id: 'app-1', name: 'TextEdit', bundleId: 'com.apple.TextEdit', canRemember: true };
const preview = { id: 'app-2', name: 'Preview', bundleId: 'com.apple.Preview', canRemember: false };
const pending = { token: 'ask-1', action: 'Press “Save”', choices: [editor] };
const empty = { pending: null, active: [] };

async function render(choices = [editor]) {
  let now = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  const wait = () => { now += ACTIVATION_DELAY_MS; };
  let update!: (run: string) => void;
  const state = vi.fn().mockResolvedValueOnce({ pending: { ...pending, choices }, active: [] }).mockResolvedValue(empty);
  const decide = vi.fn().mockResolvedValue(undefined);
  const desktop = {
    computerUseAvailable: true, computerAppsAvailable: true, computerAppState: state, computerAppDecision: decide,
    computerUseAccess: vi.fn().mockResolvedValue(null),
    onComputerUseAccess: (cb: typeof update) => { update = cb; return () => undefined; },
  };
  TestBed.configureTestingModule({ providers: [{ provide: DesktopBridge, useValue: desktop }] });
  const fixture = TestBed.createComponent(GwComputerUseAccess);
  const settle = async () => {
    fixture.detectChanges();
    await new Promise(resolve => setTimeout(resolve));
    await fixture.whenStable();
  };
  const run = async (id: string) => { fixture.componentRef.setInput('runId', id); await settle(); };
  await run('run_1');
  const el: HTMLElement = fixture.nativeElement;
  const button = (text: string) => [...el.querySelectorAll('button')].find(b => b.textContent.trim() === text);
  return { button, el, state, decide, run, settle, update: (id: string) => update(id), wait };
}

describe('Computer Use in task chat', () => {
  afterEach(() => vi.restoreAllMocks());

  it('shows the verified app, action and full scope before a deliberate task grant', async () => {
    const { el, button, wait, settle, decide } = await render();
    expect(el.querySelector('select')).toBeNull();
    const text = el.textContent.replace(/\s+/g, ' ');
    for (const term of [editor.name, editor.bundleId, pending.action, 'screenshots and button labels',
      'model provider', 'press buttons', 'arrange windows', 'future tasks']) expect(text).toContain(term);
    button('Allow for task')!.click();
    button('Deny')!.click();
    expect(decide).not.toHaveBeenCalled();
    wait();
    window.dispatchEvent(new Event('focus'));
    button('Always allow')!.click();
    expect(decide).not.toHaveBeenCalled();
    wait();
    button('Allow for task')!.click();
    button('Allow for task')!.click();
    await settle();
    expect(decide.mock.calls).toEqual([['allow', 'run_1', pending.token, editor.id]]);
    expect(button('Allow for task')).toBeUndefined();
  });

  it('requires a selection and waits again after each change before allowing a persistent choice', async () => {
    const { el, button, settle, wait, decide } = await render([editor, preview]);
    const select = el.querySelector('select')!;
    expect(select.value).toBe('');
    expect(select.options[2].textContent).toContain(preview.bundleId);
    expect(button('Allow for task')!.disabled).toBe(true);
    expect(button('Always allow')).toBeUndefined();
    wait();
    select.value = preview.id;
    select.dispatchEvent(new Event('change'));
    await settle();
    expect(button('Always allow')).toBeUndefined();
    expect(button('Allow for task')!.disabled).toBe(false);
    wait();
    select.value = editor.id;
    select.dispatchEvent(new Event('change'));
    await settle();
    button('Always allow')!.click();
    expect(decide).not.toHaveBeenCalled();
    wait();
    button('Always allow')!.click();
    await settle();
    expect(decide.mock.calls).toEqual([['always', 'run_1', pending.token, editor.id]]);
  });

  it('revokes a stale choice on a failed read and allows a fresh check without repeating the decision', async () => {
    const { el, button, wait, settle, decide, state } = await render([preview]);
    expect(button('Always allow')).toBeUndefined();
    decide.mockRejectedValueOnce(new Error('Private diagnostic'));
    state.mockRejectedValueOnce(new Error('Private diagnostic'));
    wait();
    button('Allow for task')!.click();
    await settle();
    expect(el.textContent).not.toContain('Private diagnostic');
    expect(button('Allow for task')).toBeUndefined();
    button('Refresh apps')!.click();
    await settle();
    expect(el.querySelector('[role="alert"]')).toBeNull();
    expect(decide.mock.calls).toEqual([['allow', 'run_1', pending.token, preview.id]]);
  });

  it('ignores late responses for a previous run and re-arms a replacement request even for the same app', async () => {
    const { el, button, state, update, run, settle, wait, decide } = await render();
    update('run_2');
    expect(state).toHaveBeenCalledOnce();
    let finish!: (v: unknown) => void;
    state.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    update('run_1');
    await run('run_2');
    finish({ pending, active: [] });
    await settle();
    expect(el.textContent).not.toContain(editor.bundleId);
    wait();
    state.mockResolvedValueOnce({ pending: { ...pending, token: 'ask-2' }, active: [] });
    update('run_2');
    await settle();
    wait();
    state.mockResolvedValueOnce({ pending: { ...pending, token: 'ask-3' }, active: [] });
    update('run_2');
    await settle();
    button('Deny')!.click();
    expect(decide).not.toHaveBeenCalled();
    wait();
    button('Deny')!.click();
    await settle();
    expect(decide.mock.calls).toEqual([['deny', 'run_2', 'ask-3']]);
  });
});
