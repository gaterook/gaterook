import { Component, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideKitIcons } from '../../kit/icons';
import { AddressTags, addresses, domainOf } from './address-tags';

@Component({
  imports: [AddressTags],
  template: `
    <form (submit)="$event.preventDefault(); submitted.set(submitted() + 1)">
      <label for="people">Email addresses</label>
      <gw-address-tags fieldId="people" listLabel="Addresses to invite" placeholder="name@company.com" [(addresses)]="list"
        [(draft)]="draft" [flagged]="flagged()" errorId="people-err" [invalid]="invalid()" describedBy="people-hint" />
      <button type="submit">Send</button>
    </form>
  `,
})
class Host {
  readonly list = signal<readonly string[]>([]);
  readonly draft = signal('');
  readonly flagged = signal<readonly string[]>([]);
  readonly invalid = signal(false);
  readonly submitted = signal(0);
}

/**
 * Email addresses entered as tags, as Invite people takes them: a separator or Enter after an address enters it, a
 * pasted list is entered at once, each address once, and a tag can be removed or taken back to be changed.
 */
describe('address tags', () => {
  let fixture: ComponentFixture<Host>;
  let host: Host;
  let root: HTMLElement;
  const field = () => root.querySelector<HTMLInputElement>('#people')!;
  const tags = () => Array.from(root.querySelectorAll('[aria-label="Addresses to invite"] .gw-tag'))
    .map((t) => t.querySelector('.gw-tag__label')!.textContent!.trim() + (t.classList.contains('gw-tag--danger') ? ' (wrong)' : ''));
  const said = () => root.querySelector('[role="status"]')!.textContent!.trim();

  beforeEach(async () => {
    TestBed.configureTestingModule({ providers: [provideKitIcons()] });
    fixture = TestBed.createComponent(Host);
    host = fixture.componentInstance;
    root = fixture.nativeElement;
    document.body.appendChild(root);
    await settle();
  });
  afterEach(() => { fixture.destroy(); root.remove(); });

  async function settle(): Promise<void> {
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  }

  async function type(value: string): Promise<void> {
    field().value = value;
    field().dispatchEvent(new Event('input'));
    await settle();
  }

  async function key(name: string, init: KeyboardEventInit = {}): Promise<KeyboardEvent> {
    const event = new KeyboardEvent('keydown', { key: name, cancelable: true, bubbles: true, ...init });
    field().dispatchEvent(event);
    await settle();
    return event;
  }

  async function paste(text: string): Promise<Event> {
    const event = new Event('paste', { cancelable: true, bubbles: true });
    Object.defineProperty(event, 'clipboardData', { value: { getData: () => text } });
    field().dispatchEvent(event);
    await settle();
    return event;
  }

  it('enters an address once a comma, a semicolon or a space follows it, and keeps what follows in the field', async () => {
    expect(field().placeholder).toBe('name@company.com');
    expect(root.querySelector('label')!.htmlFor).toBe(field().id);
    await type('dana@acme.example,');
    expect(host.list()).toEqual(['dana@acme.example']);
    expect(field().value).toBe('');
    expect(host.draft()).toBe('');
    expect(said()).toBe('dana@acme.example entered.');

    await type('eve@acme.example; frank@acme.example gus');
    expect(host.list()).toEqual(['dana@acme.example', 'eve@acme.example', 'frank@acme.example']);
    expect(field().value).toBe('gus');
    expect(host.draft()).toBe('gus');
    expect(tags()).toEqual(['dana@acme.example', 'eve@acme.example', 'frank@acme.example']);
    expect(said()).toBe('2 addresses entered.');
    expect(field().placeholder).toBe('');
    expect(Array.from(root.querySelectorAll('.gw-tag__remove')).map((b) => b.getAttribute('aria-label')))
      .toEqual(['Remove dana@acme.example', 'Remove eve@acme.example', 'Remove frank@acme.example']);
  });

  it('waits while an input method composes text, and enters it once the composition ends', async () => {
    field().value = 'dana@acme.example ';
    field().dispatchEvent(new InputEvent('input', { isComposing: true }));
    await settle();
    expect(host.list()).toEqual([]);
    expect(host.draft()).toBe('dana@acme.example ');
    field().dispatchEvent(new Event('compositionend'));
    await settle();
    expect(host.list()).toEqual(['dana@acme.example']);
    expect(field().value).toBe('');
  });

  it('Enter enters what is typed; only an empty field leaves Enter to the form', async () => {
    await type('dana@acme.example');
    expect(host.list()).toEqual([]);
    expect(host.draft()).toBe('dana@acme.example');
    expect((await key('Enter', { isComposing: true })).defaultPrevented).toBe(false);
    expect(host.list()).toEqual([]);

    const enter = await key('Enter');
    expect(enter.defaultPrevented).toBe(true);
    expect(host.list()).toEqual(['dana@acme.example']);
    expect(field().value).toBe('');
    expect((await key('Enter')).defaultPrevented).toBe(false);
  });

  it('leaving the field enters what is typed', async () => {
    await type(' <dana@acme.example> ');
    field().dispatchEvent(new Event('blur'));
    await settle();
    expect(host.list()).toEqual(['dana@acme.example']);
    expect(field().value).toBe('');
    field().dispatchEvent(new Event('blur'));
    await settle();
    expect(host.list()).toEqual(['dana@acme.example']);
  });

  it('a pasted list is entered at once; a single address is pasted to type on', async () => {
    expect((await paste('dana@acme.example')).defaultPrevented).toBe(false);
    expect(host.list()).toEqual([]);

    await type('eve@');
    field().setSelectionRange(4, 4);
    const list = await paste('acme.example\nfrank@acme.example, <gus@acme.example>');
    expect(list.defaultPrevented).toBe(true);
    expect(host.list()).toEqual(['eve@acme.example', 'frank@acme.example', 'gus@acme.example']);
    expect(field().value).toBe('');
    expect(host.draft()).toBe('');
  });

  it('an address entered twice stays one tag, whatever its case', async () => {
    await type('dana@acme.example, DANA@acme.example, eve@acme.example ');
    await type('Eve@Acme.Example ');
    expect(host.list()).toEqual(['dana@acme.example', 'eve@acme.example']);
  });

  it('Backspace in the empty field takes the last tag back to change it', async () => {
    await type('dana@acme.example eve@acme.exmaple ');
    const back = await key('Backspace');
    expect(back.defaultPrevented).toBe(true);
    expect(host.list()).toEqual(['dana@acme.example']);
    expect(field().value).toBe('eve@acme.exmaple');
    expect(host.draft()).toBe('eve@acme.exmaple');
    expect(said()).toBe('eve@acme.exmaple is back in the field.');
    expect((await key('Backspace')).defaultPrevented).toBe(false);
    expect(host.list()).toEqual(['dana@acme.example']);
  });

  it('Remove takes a tag out and returns to the field', async () => {
    await type('dana@acme.example eve@acme.example ');
    root.querySelector<HTMLButtonElement>('button[aria-label="Remove dana@acme.example"]')!.click();
    await settle();
    expect(host.list()).toEqual(['eve@acme.example']);
    expect(document.activeElement).toBe(field());
    expect(said()).toBe('dana@acme.example removed.');
    expect(host.submitted()).toBe(0);
  });

  it('shows the addresses an error names as wrong tags, which point to that error', async () => {
    await type('dana@acme.example not-an-address ');
    host.flagged.set(['NOT-AN-ADDRESS']);
    host.invalid.set(true);
    await settle();
    expect(tags()).toEqual(['dana@acme.example', 'not-an-address (wrong)']);
    expect(root.querySelector('button[aria-label="Remove not-an-address"]')!.getAttribute('aria-describedby')).toBe('people-err');
    expect(root.querySelector('button[aria-label="Remove dana@acme.example"]')!.hasAttribute('aria-describedby')).toBe(false);
    expect(field().getAttribute('aria-invalid')).toBe('true');
    expect(field().getAttribute('aria-describedby')).toBe('people-hint');

    host.flagged.set([]);
    host.invalid.set(false);
    await settle();
    expect(tags()).toEqual(['dana@acme.example', 'not-an-address']);
    expect(field().hasAttribute('aria-invalid')).toBe(false);
  });

  it('reads addresses and their domains as the page does', () => {
    expect(addresses(' sam@acme.example, <priya@acme.example>;\nSAM@acme.example  jonas@partner.example ')).toEqual([
      'sam@acme.example', 'priya@acme.example', 'jonas@partner.example',
    ]);
    expect(domainOf('Sam@Acme.Example')).toBe('acme.example');
    expect(domainOf(undefined)).toBe('');
  });
});
