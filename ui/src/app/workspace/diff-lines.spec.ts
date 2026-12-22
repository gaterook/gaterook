import { TestBed } from '@angular/core/testing';
import { afterEach, expect, it } from 'vitest';
import { DiffLines } from './diff-lines';
import type { DiffLine } from './run-view';

afterEach(() => TestBed.resetTestingModule());

function show(lines: DiffLine[]) {
  const fixture = TestBed.createComponent(DiffLines);
  fixture.componentRef.setInput('lines', lines);
  fixture.componentRef.setInput('label', 'src/a.ts');
  fixture.detectChanges();
  const host: HTMLElement = fixture.nativeElement;
  const texts = () => Array.from(host.querySelectorAll('.gw-diff__text'), (el) => el.textContent);
  return { fixture, host, texts };
}

it('shows each line exactly as it is in the file', () => {
  const { host, texts } = show([
    { kind: 'hunk', text: '@@ -1,2 +1,2 @@' },
    { kind: 'context', before: 1, after: 1, text: '\tif (a)  {' },
    { kind: 'del', before: 2, text: '' },
    { kind: 'add', after: 2, text: '    return;  ' },
  ]);
  expect(texts()).toEqual(['@@ -1,2 +1,2 @@', '\tif (a)  {', '', '    return;  ']);
  const [, , removed, added] = Array.from(host.children);
  expect(removed.textContent).toBe('2−Removed: ');
  expect(added.textContent).toBe('2+Added:     return;  ');
});

it('writes out the characters that could hide something, and no others', () => {
  const { host, texts } = show([
    { kind: 'add', after: 1, text: "name = '\u0416\u00fc\u5b57'; // \u202eadmin" },
  ]);
  const hidden = Array.from(host.querySelectorAll<HTMLElement>('.gw-tok-invisible'));
  expect(hidden.map((el) => el.title)).toEqual(['U+202E right-to-left override']);
  expect(texts()).toEqual(["name = '\u0416\u00fc\u5b57'; // \u2039U+202E\u203aadmin"]);
});

it('opens a long file at once and shows the rest on request', () => {
  const lines = Array.from({ length: 450 }, (_, i): DiffLine => ({
    kind: 'add',
    after: i,
    text: 'x',
  }));
  const { fixture, host } = show(lines);
  expect(host.querySelectorAll('.gw-diff__line--add')).toHaveLength(400);
  expect(host.querySelector('button')?.textContent?.trim()).toBe('Show 50 more lines');
  host.querySelector('button')!.click();
  fixture.detectChanges();
  expect(host.querySelectorAll('.gw-diff__line--add')).toHaveLength(450);
  expect(host.querySelector('button')).toBeNull();
});
