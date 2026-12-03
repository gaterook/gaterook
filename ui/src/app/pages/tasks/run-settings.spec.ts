import { Component, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { ApiError } from '../../core/api/api-error';
import { DevelopmentApi, RunSettings, SaveRunSettings } from '../../core/api/development.api';
import { provideKitIcons } from '../../kit/icons';
import { ToastService } from '../../kit/toast.service';
import { GwRunSettings } from './run-settings';
import { GITHUB_SETTINGS, JIRA_SETTINGS } from './run-settings.fixtures';

@Component({
  imports: [GwRunSettings],
  template: `<form
    gwRunSettings
    [connectionId]="id()"
    [host]="host()"
    [jira]="jira()"
    [oauth]="oauth()"
    [active]="active()"
  >
    <p id="projected">Tickets in Tasks</p>
  </form>`,
})
class Host {
  readonly id = signal('tc_1');
  readonly host = signal('acme.atlassian.net');
  readonly jira = signal(true);
  readonly oauth = signal(true);
  readonly active = signal(true);
}

let api: { runSettings: ReturnType<typeof vi.fn>; saveRunSettings: ReturnType<typeof vi.fn> };

/** The settings as the core answers a save: the change applied. */
const applied = (s: RunSettings, { parts, ...rest }: SaveRunSettings): RunSettings =>
  ({
    ...s,
    ...rest,
    parts: s.parts.map((p) => (parts && p.id in parts ? { ...p, on: parts[p.id] } : p)),
  }) as RunSettings;

beforeEach(() => {
  api = {
    runSettings: vi.fn().mockResolvedValue(JIRA_SETTINGS),
    saveRunSettings: vi.fn((_id: string, change: SaveRunSettings) =>
      Promise.resolve(applied(JIRA_SETTINGS, change)),
    ),
  };
  TestBed.configureTestingModule({
    providers: [provideKitIcons(), { provide: DevelopmentApi, useValue: api }],
  });
});
afterEach(() => (document.body.innerHTML = ''));

async function render(setup: (h: Host) => void = () => undefined) {
  const fixture: ComponentFixture<Host> = TestBed.createComponent(Host);
  setup(fixture.componentInstance);
  document.body.appendChild(fixture.nativeElement);
  const settle = async () => {
    for (let i = 0; i < 3; i++) {
      await fixture.whenStable();
      await new Promise((r) => setTimeout(r));
    }
  };
  await settle();
  const el = fixture.nativeElement as HTMLElement;
  const form = el.querySelector<HTMLFormElement>('form')!;
  const squash = (s: string | null | undefined) => s?.replace(/\s+/g, ' ').trim() ?? '';
  const text = (sel: string) => squash(el.querySelector(sel)?.textContent);
  const boxes = () =>
    Array.from(el.querySelectorAll<HTMLInputElement>('.gw-checkbox__input')).map((b) => [
      squash(b.closest('.gw-checkbox')!.querySelector('.gw-checkbox__label')!.textContent),
      b.checked,
      b.disabled,
    ]);
  const box = (label: string) =>
    Array.from(el.querySelectorAll<HTMLInputElement>('.gw-checkbox__input')).find(
      (b) =>
        squash(b.closest('.gw-checkbox')!.querySelector('.gw-checkbox__label')!.textContent) ===
        label,
    )!;
  const toggle = async (label: string, on: boolean) => {
    const b = box(label);
    b.checked = on;
    b.dispatchEvent(new Event('change'));
    await settle();
  };
  const bar = () => el.querySelector<HTMLElement>('.gw-form__actions')!;
  const lastToast = () => TestBed.inject(ToastService).toasts().at(-1);
  return {
    fixture,
    el,
    form,
    settle,
    text,
    boxes,
    box,
    toggle,
    bar,
    lastToast,
    host: fixture.componentInstance,
  };
}

describe('Settings of a connection', () => {
  it('reads them the first time its tab shows, and shows them as the kit does', async () => {
    const { el, form, text, boxes, settle, host } = await render((h) => h.active.set(false));
    expect(form.getAttribute('aria-label')).toBe('Settings of acme.atlassian.net');
    expect(form.classList).toContain('gw-form--sticky-actions');
    expect(text('#projected')).toBe('Tickets in Tasks');
    expect(api.runSettings).not.toHaveBeenCalled();

    host.active.set(true);
    await settle();
    host.active.set(false);
    await settle();
    host.active.set(true);
    await settle();
    expect(api.runSettings).toHaveBeenCalledTimes(1);
    expect(api.runSettings).toHaveBeenCalledWith('tc_1');

    expect(
      Array.from(el.querySelectorAll('.gw-form__section .gw-form__legend')).map(
        (l) => l.textContent,
      ),
    ).toEqual(['What agents get', 'Updates to Jira']);
    expect(boxes()).toEqual([
      ['Title and description, always', true, true],
      ['Acceptance criteria', true, false],
      ['Comments, the 5 newest', true, false],
      ['Images, such as pasted screenshots', true, false],
      ['Titles of linked issues', false, false],
      ['Other attachments', false, true],
      ['When a run starts, move the ticket to', true, false],
      [
        "On hand off, comment with the agent's summary and the link to the pull request",
        true,
        false,
      ],
      ['On hand off, move the ticket to', true, false],
      ["On hand off, log the run's time as work on the ticket", false, false],
    ]);
    expect(text('.gw-checkbox__hint')).toBe(
      "GateRook can't mask a secret inside an image, so the start review shows each one and you can leave them out.",
    );
    const template = el.querySelector<HTMLTextAreaElement>('textarea')!;
    expect(template.value).toBe(JIRA_SETTINGS.template);
    expect(template.rows).toBe(12);
    expect(template.maxLength).toBe(10000);
    const selects = Array.from(el.querySelectorAll<HTMLSelectElement>('select'));
    expect(selects.map((s) => [s.value, s.disabled])).toEqual([
      ['In Progress', false],
      ['In Review', false],
    ]);
    expect(
      Array.from(el.querySelectorAll('p.gw-text-caption')).map((p) => (p.textContent ?? '').trim()),
    ).toEqual([
      'Never the sign-in: agents get no access to Jira through GateRook.',
      "The hand off shows these as its defaults; you can change the status there. A comment says it came from GateRook and names the agent and account; the agent's summary in it is marked unverified.",
    ]);
    expect(el.querySelector<HTMLElement>('.gw-form__actions')!.hidden).toBe(true);
  });

  it('shows the Save bar while something differs, and saves only what changed', async () => {
    const { el, toggle, settle, bar, text, lastToast } = await render();
    await toggle('Comments, the 5 newest', false);
    expect(bar().hidden).toBe(false);
    expect(text('.gw-form__note')).toBe('Unsaved changes');

    const template = el.querySelector<HTMLTextAreaElement>('textarea')!;
    template.value = 'Work on {key}: {summary}.';
    template.dispatchEvent(new Event('input'));
    const start = el.querySelectorAll<HTMLSelectElement>('select')[0];
    start.value = 'To Do';
    start.dispatchEvent(new Event('change'));
    await toggle('On hand off, move the ticket to', false);
    expect(el.querySelectorAll<HTMLSelectElement>('select')[1].disabled).toBe(true);

    el.querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
    await settle();
    expect(api.saveRunSettings).toHaveBeenCalledWith('tc_1', {
      parts: { comments: false },
      template: 'Work on {key}: {summary}.',
      startStatus: 'To Do',
      handOffStatus: null,
    });
    expect(lastToast()).toMatchObject({
      tone: 'success',
      title: 'Settings of acme.atlassian.net saved',
      body: 'Tasks lists and starts its tickets with them from now on.',
    });
    // Saved, nothing differs any more.
    expect(bar().hidden).toBe(true);
  });

  it('puts the saved settings back on Discard', async () => {
    const { el, toggle, box, settle, bar } = await render();
    await toggle("On hand off, log the run's time as work on the ticket", true);
    expect(bar().hidden).toBe(false);
    el.querySelector<HTMLButtonElement>('button[type="reset"]')!.click();
    await settle();
    expect(box("On hand off, log the run's time as work on the ticket").checked).toBe(false);
    expect(el.querySelector<HTMLTextAreaElement>('textarea')!.value).toBe(JIRA_SETTINGS.template);
    expect(bar().hidden).toBe(true);
    expect(api.saveRunSettings).not.toHaveBeenCalled();
  });

  it('shows the core’s refusal as it says it, and keeps the changes', async () => {
    api.saveRunSettings.mockRejectedValueOnce(
      new ApiError('unprocessable', 422, {
        title: 'First message',
        detail: 'Write the first message as text of at most 10,000 characters.',
      }),
    );
    const { el, toggle, settle, bar, text } = await render();
    await toggle('Titles of linked issues', true);
    el.querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
    await settle();
    expect(text('[role="alert"]')).toBe(
      'First message Write the first message as text of at most 10,000 characters.',
    );
    expect(bar().hidden).toBe(false);
  });

  it('GitHub: no statuses to move, “Fixes #<number>” on hand off, and the token', async () => {
    api.runSettings.mockResolvedValue(GITHUB_SETTINGS);
    api.saveRunSettings.mockResolvedValue(applied(GITHUB_SETTINGS, { fixes: false }));
    const { el, boxes, toggle, settle, text } = await render((h) => {
      h.id.set('tc_2');
      h.host.set('github.com');
      h.jira.set(false);
      h.oauth.set(false);
    });
    expect(boxes()).toEqual([
      ['Title and description, always', true, true],
      ['Comments, the 5 newest', true, false],
      ['Labels', true, false],
      ['Titles of linked issues and pull requests', false, false],
      ["On hand off, write “Fixes #<number>” in the pull request's description", true, false],
      [
        "On hand off, comment with the agent's summary and the link to the pull request",
        true,
        false,
      ],
    ]);
    expect(el.querySelector('select')).toBeNull();
    const from = el.querySelector('fieldset')!;
    expect(text(`#${from.getAttribute('aria-describedby')}`)).toBe(
      'Images in a ticket stay on GitHub; the description keeps their links.',
    );
    expect(el.querySelector<HTMLTextAreaElement>('textarea')!.rows).toBe(11);
    expect(
      Array.from(el.querySelectorAll('p.gw-text-caption')).map((p) => (p.textContent ?? '').trim()),
    ).toEqual([
      'Never the token: agents get no access to GitHub through GateRook, and git never gets it either.',
      "A comment says it came from GateRook and names the agent and account; the agent's summary in it is marked unverified.",
    ]);
    await toggle("On hand off, write “Fixes #<number>” in the pull request's description", false);
    el.querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
    await settle();
    expect(api.saveRunSettings).toHaveBeenCalledWith('tc_2', { fixes: false });
  });

  it('says why they didn’t load, and reads them again', async () => {
    api.runSettings.mockRejectedValueOnce(
      new ApiError('server', 500, { title: 'The core failed', detail: 'Try again in a moment.' }),
    );
    const { el, text, settle } = await render();
    expect(text('[role="alert"]')).toBe('The core failed Try again in a moment. Try again');
    expect(el.querySelector('textarea')).toBeNull();
    Array.from(el.querySelectorAll<HTMLButtonElement>('button'))
      .find((b) => b.textContent === 'Try again')!
      .click();
    await settle();
    expect(api.runSettings).toHaveBeenCalledTimes(2);
    expect(el.querySelector('[role="alert"]')).toBeNull();
    expect(el.querySelector('textarea')).not.toBeNull();
  });
});
