import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { DevelopmentApi } from '../../core/api/development.api';
import { provideKitIcons } from '../../kit/icons';
import { SkillSetsPage } from './skill-sets.page';

const builtIn = { id: 'ecc', name: 'ECC', bundled: true, skills: [
  { id: '/ecc:orch-fix-defect', provider: 'ECC', name: 'Fix a defect', description: 'Diagnose a regression.' },
] };
const imported = { id: 'ss_1', name: 'Team 東京', bundled: false, skills: [
  { id: '/team:review', provider: 'Team', name: 'Review', description: 'Review a change.' },
] };

async function render() {
  const api = {
    skillSets: vi.fn().mockResolvedValue([builtIn]),
    connectSkillSet: vi.fn().mockResolvedValue(imported),
    disconnectSkillSet: vi.fn().mockResolvedValue(undefined),
  };
  TestBed.configureTestingModule({
    providers: [provideRouter([]), provideKitIcons(), { provide: DevelopmentApi, useValue: api }],
  });
  const fixture = TestBed.createComponent(SkillSetsPage);
  await fixture.whenStable();
  const el = fixture.nativeElement as HTMLElement;
  const select = async (files: readonly File[]) => {
    const input = el.querySelector<HTMLInputElement>('input[type=file]')!;
    Object.defineProperty(input, 'files', { configurable: true, value: files });
    input.dispatchEvent(new Event('change'));
    await fixture.whenStable();
  };
  return { api, el, fixture, select };
}

function file(path: string, content = 'Example instructions') {
  const f = new File([content], path.split('/').at(-1)!);
  Object.defineProperty(f, 'webkitRelativePath', { value: path });
  Object.defineProperty(f, 'text', { value: vi.fn().mockResolvedValue(content) });
  return f;
}

describe('Skill sets', () => {
  it('lists bundled skills and connects only the chosen folder’s SKILL.md documents after submit', async () => {
    const { el, api, fixture, select } = await render();
    expect(el.querySelector('nav a')?.getAttribute('href')).toBe('/agents');
    expect(el.querySelector('details')?.textContent).toContain('/ecc:orch-fix-defect');
    expect(el.querySelector('ul button')).toBeNull();
    const skill = file('Team 東京/review/SKILL.md');
    const ignored = file('Team 東京/notes.md');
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
    expect(el.querySelector('dialog h2')?.textContent).toBe('Disconnect Team 東京?');
    el.querySelector<HTMLButtonElement>('dialog .gw-btn--danger')!.click();
    await fixture.whenStable();
    expect(api.disconnectSkillSet).toHaveBeenCalledWith('ss_1');
    expect(el.textContent).not.toContain('/team:review');
    expect(document.activeElement).toBe(el.querySelector('#ag-skill-sets'));
  });

  it('rejects oversized folders before reading their contents and clears a previous choice', async () => {
    const { el, api, select } = await render();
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
