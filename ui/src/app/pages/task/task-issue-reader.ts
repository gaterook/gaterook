import { ChangeDetectionStrategy, Component, computed, inject, input, resource } from '@angular/core';
import { DevelopmentApi, Issue } from '../../core/api/development.api';
import { DesktopBridge } from '../../core/desktop/desktop-bridge';
import { initials } from '../../core/stores/teams.store';
import { TimeService } from '../../core/time/time.service';
import { GwIcon } from '../../kit/icons';
import { ToastService } from '../../kit/toast.service';
import { openTrackerPage, problem } from '../tasks/trackers.data';
import { pictureSrc } from './attachment-image';
import { GwImageGallery } from './image-gallery';
import { GwTicketDescription } from './ticket-description';

/** Source fields are read independently of the run and its first-message settings. */
@Component({
  selector: 'gw-task-issue-reader',
  imports: [GwIcon, GwImageGallery, GwTicketDescription],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'work-reader' },
  templateUrl: './task-issue-reader.html',
})
export class GwTaskIssueReader {
  readonly issue = input.required<Issue>();
  readonly tracker = input.required<string>();
  readonly jira = input.required<boolean>();
  private readonly api = inject(DevelopmentApi);
  private readonly desktop = inject(DesktopBridge);
  private readonly toasts = inject(ToastService);
  protected readonly time = inject(TimeService);
  protected readonly initials = initials;
  private readonly ref = computed(() => ({ connection: this.issue().connectionId, key: this.issue().key }),
    { equal: (a, b) => a.connection === b.connection && a.key === b.key });
  protected readonly details = resource({
    params: this.ref,
    loader: ({ params }) => this.api.issueDetails(params.connection, params.key),
  });
  protected readonly pictures = computed(() => {
    if (!this.details.hasValue()) return [];
    return this.details.value().images.flatMap(image => {
      const src = pictureSrc(image);
      return src ? [{ name: image.name, src }] : [];
    });
  });
  protected readonly failure = computed(() => {
    const error = this.details.error();
    return error ? problem(error, 'The additional issue details didn’t load') : null;
  });

  protected openSource(event: Event): void {
    event.preventDefault();
    const ticket = this.issue();
    void openTrackerPage(this.desktop, this.toasts, ticket.connectionId, ticket.url);
  }
}
