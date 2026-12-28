import { Component, booleanAttribute, input } from '@angular/core';
import { GwIcon } from '../kit/icons';
import { AgentMark } from './parts';

/** One setting: its icon, its name, what it does, and its control at the end. */
@Component({
  selector: 'gw-setting',
  imports: [AgentMark, GwIcon],
  template: `
    @if (agent()) {
      <gw-agent-mark [agent]="agent()" />
    } @else {
      <span class="gw-icon-tile gw-icon-tile--sm" [class.gw-icon-tile--brand]="lit()" aria-hidden="true"
        ><svg [class]="'gw-icon ' + tint()" [lucideIcon]="icon()"></svg
      ></span>
    }
    <div class="gw-card__heading">
      @if (main()) {
        <h2 class="gw-text-h3">{{ name() }}</h2>
      } @else {
        <h3 class="gw-text-h3" [class.gw-mono]="code()">{{ name() }}</h3>
      }
      @if (text()) {
        <p class="gw-text-small gw-fg-muted" [class.gw-truncate]="code()">{{ text() }}</p>
      }
    </div>
    <div class="gw-toolbar__end"><ng-content /></div>
  `,
  host: { class: 'studio-web-setting' },
})
export class Setting {
  readonly name = input.required<string>();
  readonly text = input('');
  readonly icon = input.required<string>();
  /** A class with the color of the icon. */
  readonly tint = input('');
  /** The mark of this AI app takes the place of the icon. */
  readonly agent = input('');
  /** What the setting is about is on. */
  readonly lit = input(false, { transform: booleanAttribute });
  /** The page is about this one, and no name of a group stands above it. */
  readonly main = input(false, { transform: booleanAttribute });
  /** The name is one for a script. What follows keeps to one line. */
  readonly code = input(false, { transform: booleanAttribute });
}

/** Settings that belong together, on a card under their name. */
@Component({
  selector: 'gw-setting-group',
  template: `
    @if (name()) {
      <div class="gw-toolbar">
        <h2 class="gw-section__title" [id]="key()">{{ name() }}</h2>
        <ng-content select="[end]" />
      </div>
    }
    @if (text()) {
      <p class="gw-text-small gw-fg-secondary">{{ text() }}</p>
    }
    <div class="gw-card">
      <div class="gw-card__body gw-stack">
        <ng-content />
        @if (error()) {
          <p class="gw-field__error" role="alert">{{ error() }}</p>
        }
      </div>
    </div>
  `,
  host: { class: 'gw-section', role: 'group', '[attr.aria-labelledby]': 'name() ? key() : null' },
})
export class SettingGroup {
  readonly name = input('');
  /** The ID of the name. */
  readonly key = input('');
  readonly text = input('');
  /** Why the last change here did not go through. It stands beside what the person has just pressed. */
  readonly error = input('');
}
