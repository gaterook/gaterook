import { Directive, ElementRef, inject } from '@angular/core';

/** The button changes the current shell's layout. Hover only reveals labels over the page. */
@Directive({ selector: 'button[gwSidebarToggle]', host: { '(click)': 'toggle()' } })
export class GwSidebarToggle {
  private readonly el = inject<ElementRef<HTMLButtonElement>>(ElementRef).nativeElement;

  toggle(): void {
    const shell = this.el.closest('.gw-shell');
    if (!shell) return;
    const collapsed = shell.toggleAttribute('data-collapsed');
    this.el.setAttribute('aria-expanded', String(!collapsed));
    this.el.setAttribute('aria-label', collapsed ? 'Expand sidebar' : 'Collapse sidebar');
  }
}
