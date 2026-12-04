import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { DevelopmentApi, SkillSet } from '../../core/api/development.api';
import { provideKitIcons } from '../../kit/icons';
import { SkillSetsPage } from './skill-sets.page';

const builtIn = { id: 'ecc', name: 'ECC', bundled: true, skills: [
  { id: '/ecc:orch-fix-defect', provider: 'ECC', name: 'Fix a defect', description: 'Diagnose a regression.' },
] };
const imported = { id: 'ss_1', name: 'Team 東京', bundled: false, skills: [
  { id: '/team:review', provider: 'Team', name: 'Review', description: 'Review a change.' },
] };

async function render(sets: SkillSet[] = [builtIn]) {
  const api = {
    skillSets: vi.fn().mockResolvedValue(sets),
    connectGithubSkillSet: vi.fn().mockResolvedValue(imported),
    connectSkillSet: vi.fn().mockResolvedValue(imported),
    disconnectSkillSet: vi.fn().mockResolvedValue(undefined),
  };
  TestBed.configureTestingModule({
    providers: [provideRouter([]), provideKitIcons(), { provide: DevelopmentApi, useValue: api }],
  });
  const fixture = TestBed.createComponent(SkillSetsPage);
  await fixture.whenStable();
  const el = fixture.nativeElement as HTMLElement;
  const opener = el.querySelector<HTMLButtonElement>('.gw-page-header__actions button')!;
  const dialog = el.querySelector<HTMLDialogElement>('#ag-add-skill-set')!;
  const open = async () => {
    opener.click();
    await fixture.whenStable();
  };
  const select = async (files: readonly File[]) => {
    el.querySelector<HTMLInputElement>('input[value=folder]')!.click();
    await fixture.whenStable();
    const input = el.querySelector<HTMLInputElement>('input[type=file]')!;
    Object.defineProperty(input, 'files', { configurable: true, value: files });
    input.dispatchEvent(new Event('change'));
    await fixture.whenStable();
  };
  return { api, el, fixture, select, opener, open, dialog };
}

function file(path: string, content = 'Example instructions') {
  const f = new File([content], path.split('/').at(-1)!);
  Object.defineProperty(f, 'webkitRelativePath', { value: path });
  Object.defineProperty(f, 'text', { value: vi.fn().mockResolvedValue(content) });
  return f;
}

describe('Skill sets', () => {
  it('opens from the header, returns focus on dismissal and resets the form for the next import', async () => {
    const { api, el, fixture, select, open, opener, dialog } = await render();
    expect(opener.textContent?.trim()).toBe('Add skill set');
    expect(dialog.open).toBe(false);
    await open();
    expect(dialog.open).toBe(true);
    expect(document.activeElement).toBe(dialog.querySelector('#ag-skill-url'));
    await select([file('Review/guides/SKILL.md')]);
    expect(el.querySelector<HTMLInputElement>('#ag-skill-set-name')!.value).toBe('Review');
    dialog.querySelector<HTMLButtonElement>('footer button[type=button]')!.click();
    await fixture.whenStable();
    expect(dialog.open).toBe(false);
    expect(document.activeElement).toBe(opener);
    await open();
    expect(dialog.querySelector<HTMLInputElement>('input[value=github]')!.checked).toBe(true);
    expect(dialog.querySelector<HTMLInputElement>('#ag-skill-set-name')!.value).toBe('');
    expect(document.activeElement).toBe(dialog.querySelector('#ag-skill-url'));
    expect(dialog.querySelector('button[type=submit]')?.hasAttribute('disabled')).toBe(true);
    // jsdom delegates the default Escape action back to the test.
    if (dialog.dispatchEvent(new Event('cancel', { cancelable: true }))) dialog.close();
    await fixture.whenStable();
    expect(document.activeElement).toBe(opener);
    expect(api.connectSkillSet).not.toHaveBeenCalled();
  });

  it('imports a public GitHub tree through the core and preserves an edited set name', async () => {
    const { el, api, fixture, open, dialog, opener } = await render();
    await open();
    const input = el.querySelector<HTMLInputElement>('#ag-skill-url')!;
    const name = el.querySelector<HTMLInputElement>('#ag-skill-set-name')!;
    input.value = 'https://github.com/example/skills';
    input.dispatchEvent(new Event('input'));
    await fixture.whenStable();
    expect(name.value).toBe('skills');
    name.value = 'Team checks';
    name.dispatchEvent(new Event('input'));
    input.value += '/tree/main/review';
    input.dispatchEvent(new Event('input'));
    await fixture.whenStable();
    expect(name.value).toBe('Team checks');
    expect(api.connectGithubSkillSet).not.toHaveBeenCalled();
    el.querySelector('form')!.dispatchEvent(new Event('submit'));
    await fixture.whenStable();
    expect(api.connectGithubSkillSet).toHaveBeenCalledWith('Team checks', 'https://github.com/example/skills/tree/main/review');
    expect(api.connectSkillSet).not.toHaveBeenCalled();
    expect(input.value).toBe('');
    expect(dialog.open).toBe(false);
    expect(document.activeElement).toBe(opener);
  });

  it('keeps a pending import open and lets the person correct the form after a failure', async () => {
    const { api, fixture, open, dialog } = await render();
    await open();
    const input = dialog.querySelector<HTMLInputElement>('#ag-skill-url')!;
    input.value = 'https://github.com/example/skills';
    input.dispatchEvent(new Event('input'));
    await fixture.whenStable();
    let fail!: (reason: Error) => void;
    api.connectGithubSkillSet.mockReturnValueOnce(new Promise((_resolve, reject) => { fail = reject; }));
    const submit = dialog.querySelector<HTMLButtonElement>('button[type=submit]')!;
    submit.click();
    await fixture.whenStable();
    expect(submit.disabled).toBe(true);
    expect(dialog.querySelector<HTMLButtonElement>('footer button[type=button]')!.disabled).toBe(true);
    expect(dialog.dispatchEvent(new Event('cancel', { cancelable: true }))).toBe(false);
    fail(new Error('No response'));
    await fixture.whenStable();
    expect(dialog.open).toBe(true);
    expect(dialog.querySelector('[role=alert]')?.textContent).toContain('Could not import');
    expect(input.value).toBe('https://github.com/example/skills');
    expect(submit.disabled).toBe(false);
    submit.click();
    await fixture.whenStable();
    expect(dialog.open).toBe(false);
    expect(api.connectGithubSkillSet).toHaveBeenCalledTimes(2);
  });

  it('keeps credentials and query parameters in pasted URLs out of import requests', async () => {
    const { el, api, fixture, open, dialog } = await render();
    await open();
    const input = el.querySelector<HTMLInputElement>('#ag-skill-url')!;
    for (const url of ['https://account:example@github.com/demo/skills', 'https://github.com/demo/skills?token=example']) {
      input.value = url;
      input.dispatchEvent(new Event('input'));
      await fixture.whenStable();
      el.querySelector('form')!.dispatchEvent(new Event('submit'));
      await fixture.whenStable();
      expect(el.querySelector('[role=alert]')?.textContent).toContain('without credentials');
      expect(dialog.open).toBe(true);
    }
    expect(api.connectGithubSkillSet).not.toHaveBeenCalled();
  });

  it('searches the full catalog while rendering a bounded list of matches', async () => {
    const skills = Array.from({ length: 330 }, (_, i) => ({ id: '/ecc:test-' + i, name: 'Test ' + i, description: 'Run checks.', provider: 'ECC' }));
    const { el, fixture } = await render([{ ...builtIn, skills }]);
    const rows = () => el.querySelectorAll('details ul li');
    expect(rows().length).toBe(12);
    el.querySelector<HTMLButtonElement>('details button')!.click();
    await fixture.whenStable();
    expect(rows().length).toBe(24);
    const details = el.querySelector('details')!;
    details.open = false;
    details.dispatchEvent(new Event('toggle'));
    await fixture.whenStable();
    const query = el.querySelector<HTMLInputElement>('#ag-skill-search')!;
    query.value = 'ECC 329';
    query.dispatchEvent(new Event('input'));
    await fixture.whenStable();
    expect(rows().length).toBe(1);
    expect(details.open).toBe(true);
    expect(rows()[0].textContent).toContain('/ecc:test-329');
    query.value = '';
    query.dispatchEvent(new Event('input'));
    await fixture.whenStable();
    expect(rows().length).toBe(12);
  });

  it('lists bundled skills and connects only the chosen folder’s SKILL.md documents after submit', async () => {
    const { el, api, fixture, select, open } = await render();
    expect(el.querySelector('nav a')?.getAttribute('href')).toBe('/agents');
    expect(el.querySelector('details')?.textContent).toContain('/ecc:orch-fix-defect');
    expect(el.querySelector('ul button')).toBeNull();
    const skill = file('Team 東京/review/SKILL.md');
    const ignored = file('Team 東京/notes.md');
    await open();
    await select([skill, ignored]);
    expect(el.querySelector<HTMLInputElement>('#ag-skill-set-name')!.value).toBe('Team 東京');
    expect(el.textContent).toContain('1 skill file selected');
    expect(api.connectSkillSet).not.toHaveBeenCalled();
    expect(skill.text).not.toHaveBeenCalled();
    api.skillSets.mockResolvedValueOnce([builtIn, imported]);
    el.querySelector('form')!.dispatchEvent(new Event('submit'));
    await fixture.whenStable();
    expect(api.connectSkillSet).toHaveBeenCalledWith('Team 東京', [{ path: 'review/SKILL.md', content: 'Example instructions' }]);
    expect(ignored.text).not.toHaveBeenCalled();
    expect(el.textContent).toContain('/team:review');
    expect(el.querySelector<HTMLButtonElement>('button[type=submit]')!.disabled).toBe(true);
    el.querySelector<HTMLButtonElement>('ul button')!.click();
    await fixture.whenStable();
    expect(api.disconnectSkillSet).not.toHaveBeenCalled();
    expect(el.querySelector('dialog[open] h2')?.textContent).toBe('Disconnect Team 東京?');
    el.querySelector<HTMLButtonElement>('dialog .gw-btn--danger')!.click();
    await fixture.whenStable();
    expect(api.disconnectSkillSet).toHaveBeenCalledWith('ss_1');
    expect(el.textContent).not.toContain('/team:review');
    expect(document.activeElement).toBe(el.querySelector('#ag-skill-sets'));
  });

  it('rejects oversized folders before reading their contents and clears a previous choice', async () => {
    const { el, api, select, open } = await render();
    await open();
    await select([file('Team/review/SKILL.md')]);
    const large = file('Team/review/SKILL.md', 'x'.repeat(16 * 1024 + 1));
    await select([large]);
    expect(el.querySelector('[role=alert]')?.textContent).toContain('16 KiB');
    expect(el.querySelector<HTMLButtonElement>('button[type=submit]')!.disabled).toBe(true);
    el.querySelector('form')!.dispatchEvent(new Event('submit'));
    expect(large.text).not.toHaveBeenCalled();
    expect(api.connectSkillSet).not.toHaveBeenCalled();
  });
});
