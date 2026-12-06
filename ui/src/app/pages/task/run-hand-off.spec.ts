import { Component, signal, viewChild } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { ApiError } from '../../core/api/api-error';
import {
  DevelopmentApi,
  HandOffDone,
  HandOffPlan,
  HandedOff,
  Run,
} from '../../core/api/development.api';
import { DesktopBridge } from '../../core/desktop/desktop-bridge';
import { AriaDisabledGuard } from '../../kit/aria-disabled';
import { provideKitIcons } from '../../kit/icons';
import { ToastService } from '../../kit/toast.service';
import { ReviewBranches } from './review-branch-action';
import { GwRunHandOff } from './run-hand-off';
import { PLAN, run } from './task.fixtures';

@Component({
  imports: [GwRunHandOff],
  template: `<form
    gwRunHandOff
    [run]="run()"
    [plan]="plan()"
    agent="Claude Code"
    (handedOff)="result = $event"
    (stale)="stale = stale + 1"
    (publish)="published = $event"
  ></form>`,
})
class Host {
  readonly handoff = viewChild.required(GwRunHandOff);
  readonly run = signal<Run>(run({ state: 'idle' }));
  readonly plan = signal<HandOffPlan>(PLAN);
  result: HandedOff | null = null;
  published: ReviewBranches | null = null;
  stale = 0;
}

/** The hand-off pushed the branch and left the pull request out; nothing changed since. */
const LEFT_OUT: HandOffPlan = {
  ...PLAN,
  files: [],
  repositories: [{
    id: 'web', folderDisplay: 'payments-api', branch: PLAN.branch, baseBranch: 'main', defaultTarget: 'release/2.4',
    repository: PLAN.repository, pullRequestVia: 'cli', pullRequestUrl: null, changed: false, pullRequestPending: true,
    pushDestinations: ['github.com/acme/payments-api'], targetBranches: { main: 'aaa111' }, targetBranchOrder: ['main'],
    localMergeChanged: true, localTargetBranches: { develop: 'ccc333' }, localTargetBranchOrder: ['develop'],
  }],
};

const GITHUB_RUN = run({
  state: 'idle',
  connectionId: 'tc_2',
  trackerKind: 'github',
  key: 'acme/web#412',
  branch: 'gaterook/web-412',
});
const GITHUB_PLAN: HandOffPlan = {
  ...PLAN,
  branch: 'gaterook/web-412',
  repository: 'acme/web',
  pullRequestVia: 'connection',
  moves: [
    {
      id: 'leave',
      label: 'Leave open (the pull request closes it)',
      preferred: true,
      status: null,
    },
    { id: 'close', label: 'Close as completed', preferred: false, status: null },
  ],
  worklog: null,
  pullRequestBody: 'Shows order times in the shop’s time zone.\n\nFixes #412',
};

const done = (more: Partial<HandOffDone> = {}, masked = 0): HandedOff => ({
  run: run({ state: 'handed-off' }),
  handoff: {
    commitSha: 'c0ffee',
    branch: 'gaterook/pay-311',
    pullRequestUrl: null,
    compareUrl: null,
    via: 'cli',
    commented: false,
    moved: null,
    warnings: [],
    at: '2026-10-22T12:40:00Z',
    loggedSeconds: null,
    ...more,
  },
  masked,
});

let api: { handOff: ReturnType<typeof vi.fn>; cancelBringIn: ReturnType<typeof vi.fn> };
let openCompareUrl: ReturnType<typeof vi.fn>;

beforeEach(() => {
  api = { handOff: vi.fn().mockResolvedValue(done()), cancelBringIn: vi.fn().mockResolvedValue(run({ state: 'idle' })) };
  openCompareUrl = vi.fn().mockResolvedValue(undefined);
  TestBed.configureTestingModule({
    providers: [
      provideKitIcons(),
      { provide: DevelopmentApi, useValue: api },
      { provide: DesktopBridge, useValue: { openCompareUrl } },
    ],
  });
  TestBed.inject(AriaDisabledGuard).install();
});
afterEach(() => (document.body.innerHTML = ''));

async function render(plan: HandOffPlan = PLAN, r?: Run) {
  const fixture: ComponentFixture<Host> = TestBed.createComponent(Host);
  fixture.componentInstance.plan.set(plan);
  if (r) fixture.componentInstance.run.set(r);
  document.body.appendChild(fixture.nativeElement);
  const settle = async () => {
    for (let i = 0; i < 3; i++) {
      await fixture.whenStable();
      await new Promise((res) => setTimeout(res));
    }
  };
  await settle();
  const el = fixture.nativeElement as HTMLElement;
  const squash = (s: string | null | undefined) => s?.replace(/\s+/g, ' ').trim() ?? '';
  const submit = async () => {
    el.querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
    await settle();
  };
  const toggle = (sel: string, on: boolean) => {
    const box = el.querySelector<HTMLInputElement>(sel)!;
    box.checked = on;
    box.dispatchEvent(new Event('change'));
  };
  const toasts = () => TestBed.inject(ToastService).toasts();
  return { el, squash, submit, settle, toggle, toasts, host: fixture.componentInstance };
}

describe('Hand off', () => {
  it('says exactly what GateRook does, and does it with the plan’s head and tree', async () => {
    api.handOff.mockResolvedValue(
      done({
        pullRequestUrl: 'https://github.com/acme/payments-api/pull/215',
        commented: true,
        moved: 'Move to In Review',
        loggedSeconds: 1320,
      }),
    );
    const { el, squash, submit, toggle, toasts, host } = await render();
    expect(squash(el.querySelector('#tk-handoff-d')!.textContent)).toBe(
      'Nothing leaves this computer until you confirm. The worktree stays until the pull request is merged or you discard the run.',
    );
    // GateRook's own steps come first; the agent can be asked instead.
    expect(Array.from(el.querySelectorAll('.gw-radio__label')).map((l) => squash(l.textContent))).toEqual([
      'Open a pull request',
      'Ask Claude Code to open the pull request',
      'Merge into a local branch',
    ]);
    expect(el.querySelector<HTMLInputElement>('#tk-ho-how-gaterook')!.checked).toBe(true);
    expect(squash(el.querySelector('#tk-ho-how-gaterook-h')!.textContent)).toBe(
      'GateRook commits, pushes and opens it, then updates PAY-311 in Jira. Exactly the steps below; the agent does none of it.',
    );
    expect(
      Array.from(el.querySelectorAll('.gw-checkbox__label')).map((l) => squash(l.textContent)),
    ).toEqual([
      'Commit the reviewed changes and push to origin/gaterook/pay-311',
      'Open a pull request into main on acme/payments-api',
      'As a draft',
      'Comment on PAY-311 with the summary and the link to the pull request',
      'Move PAY-311 to',
      "Log the run's time as work on PAY-311",
    ]);
    // Leaving the ticket as it is is the unchecked box; the preferred move is selected.
    const to = el.querySelector<HTMLSelectElement>('#tk-ho-status-to')!;
    expect(Array.from(to.options).map((o) => o.textContent)).toEqual(['In Review', 'Done']);
    expect(to.value).toBe('31');
    // A Jira issue's pull request gets the plan's description.
    expect(el.querySelector('#tk-gh-pr')).toBeNull();

    toggle('#tk-ho-worklog', true);
    await submit();
    expect(api.handOff).toHaveBeenCalledWith('run_1', {
      headSha: 'def456',
      treeSha: 'fed654',
      commitMessage: 'PAY-311: Retry failed refund webhooks',
      pullRequest: true,
      draft: false,
      comment: 'Refund webhooks are retried 3 times.',
      moveId: '31',
      worklog: true,
    });
    expect(host.result?.handoff.commitSha).toBe('c0ffee');
    expect(toasts().at(-1)).toMatchObject({
      tone: 'success',
      title: 'PAY-311 handed off',
      body: 'Pushed gaterook/pay-311, opened pull request #215, commented on PAY-311, moved it to In Review and logged 22 min of work.',
    });
    expect(toasts().at(-1)!.actions ?? []).toEqual([]);
  });

  it('offers a PR for a changed secondary repository and lets the core use a description specific to each repository', async () => {
    api.handOff.mockResolvedValue(done());
    const { el, submit } = await render({
      ...GITHUB_PLAN,
      repository: null,
      pullRequestVia: null,
      repositories: [
        { id: 'one', folderDisplay: 'frontend', branch: 'work', baseBranch: 'main', changed: false, repository: null, pullRequestVia: null, pullRequestUrl: null },
        { id: 'two', folderDisplay: 'backend', branch: 'work', baseBranch: 'develop', defaultTarget: 'master', changed: true, repository: 'acme/server', pullRequestVia: 'connection', pullRequestUrl: null },
      ],
    }, run({ trackerKind: 'github' }));
    expect(el.textContent).toContain('No pending changes');
    expect(el.textContent).toContain('acme/server');
    expect(el.querySelector<HTMLInputElement>('#tk-ho-pr')?.checked).toBe(true);
    const target = el.querySelector<HTMLSelectElement>('select:has(option[value="master"])')!;
    expect(target.value).toBe('develop');
    target.value = 'master';
    target.dispatchEvent(new Event('change'));
    await submit();
    expect(api.handOff.mock.calls[0][1]).toMatchObject({ pullRequest: true, pullRequestTargets: { two: 'master' } });
    expect(api.handOff.mock.calls[0][1]).not.toHaveProperty('pullRequestBody');
  });

  it('preselects an offered PR target only and still waits for submission', async () => {
    const { el, host, settle, submit } = await render({
      ...PLAN,
      baseBranch: 'develop',
      repositories: [{ id: 'web', folderDisplay: 'web', branch: PLAN.branch, baseBranch: 'develop',
        defaultTarget: 'master', repository: PLAN.repository, changed: true, pullRequestVia: 'cli', pullRequestUrl: null }],
    });
    const select = el.querySelector<HTMLSelectElement>('select:has(option[value="master"])')!;
    host.handoff().suggestTarget('missing');
    await settle();
    expect(select.value).toBe('develop');
    expect(el.querySelector('[role="status"]')?.textContent).toContain('missing');
    host.handoff().suggestTarget('master');
    await settle();
    expect(el.querySelector('[role="status"]')).toBeNull();
    expect(select.value).toBe('master');
    expect(api.handOff).not.toHaveBeenCalled();
    await submit();
    expect(api.handOff.mock.calls[0][1].pullRequestTargets).toEqual({ web: 'master' });
  });

  it('offers the compare page when GateRook can’t open the pull request, and leaves the ticket as it is when asked', async () => {
    api.handOff.mockResolvedValue(
      done({
        via: 'page',
        compareUrl: 'https://github.com/acme/payments-api/compare/main...gaterook/pay-311',
      }),
    );
    const { el, squash, submit, toggle, toasts } = await render({ ...PLAN, pullRequestVia: 'page' });
    // A draft is chosen on the compare page, and the comment has no pull request to link yet.
    expect(el.querySelector('#tk-ho-draft')).toBeNull();
    expect(squash(el.querySelector('label:has(#tk-ho-comment)')!.textContent)).toBe(
      'Comment on PAY-311 with the summary',
    );
    toggle('#tk-ho-status', false);
    toggle('#tk-ho-comment', false);
    await submit();
    const body = api.handOff.mock.calls[0][1];
    expect(body).not.toHaveProperty('moveId');
    expect(body).not.toHaveProperty('comment');
    expect(body).toMatchObject({ pullRequest: true, draft: false, worklog: false });
    const toast = toasts().at(-1)!;
    expect(toast.body).toBe('Pushed gaterook/pay-311.');
    expect(toast.actions![0].label).toBe('Open the compare page');
    // Straight from the click: the desktop opens it only for the focused window.
    toast.actions![0].onClick!();
    expect(openCompareUrl).toHaveBeenCalledWith('run_1');
  });

  it('links the pull request that is open already in the comment, and opens none', async () => {
    const { el, squash, submit } = await render({
      ...PLAN,
      pullRequestVia: 'open',
      pullRequestUrl: 'https://github.com/acme/payments-api/pull/215',
    });
    expect(el.querySelector('#tk-ho-pr')).toBeNull();
    expect(squash(el.querySelector('label:has(#tk-ho-comment)')!.textContent)).toBe(
      'Comment on PAY-311 with the summary and the link to the pull request',
    );
    await submit();
    expect(api.handOff.mock.calls[0][1]).toMatchObject({
      pullRequest: false,
      comment: 'Refund webhooks are retried 3 times.',
    });
  });

  it('after a hand-off that left the pull request out, opens only the pull request and writes nothing more to the ticket', async () => {
    api.handOff.mockResolvedValue(done({ pullRequestUrl: 'https://github.com/acme/payments-api/pull/215', commented: true }));
    const { el, squash, submit, toggle, toasts } = await render(LEFT_OUT, run({ state: 'handed-off' }));
    expect(squash(el.querySelector('#tk-handoff-t')!.textContent)).toBe('Merge or open a pull request');
    expect(squash(el.querySelector('#tk-handoff-d')!.textContent)).toBe('The hand-off of PAY-311 pushed gaterook/pay-311 and '
      + 'left the pull request out. Nothing leaves this computer until you confirm, and PAY-311 stays as it is in Jira.');
    expect(Array.from(el.querySelectorAll('.gw-radio__label')).map((l) => squash(l.textContent))).toEqual([
      'Open a pull request',
      'Ask Claude Code to open the pull request',
      'Merge into a local branch',
    ]);
    expect(squash(el.querySelector('#tk-ho-how-gaterook-h')!.textContent)).toBe(
      'GateRook opens it from the branch it pushed. The agent does none of it.',
    );
    // The hand-off updated the ticket already: no comment, move or work log, and nothing to push.
    expect(el.querySelector('#tk-ho-push, #tk-ho-comment, #tk-ho-status, #tk-ho-worklog')).toBeNull();
    expect(squash(el.querySelector('label[for="tk-commit"]')!.textContent)).toBe('Title');
    const into = el.querySelector<HTMLSelectElement>('#tk-ho-into-0')!;
    expect(Array.from(into.options).map((o) => o.value)).toEqual(['main', 'release/2.4']);
    expect(squash(el.querySelector('#tk-ho-into-0-h')!.textContent)).toBe('From gaterook/pay-311 on acme/payments-api.');
    into.value = 'release/2.4';
    into.dispatchEvent(new Event('change'));
    toggle('#tk-ho-draft', true);
    expect(squash(el.querySelector('button[type="submit"]')!.textContent)).toBe('Open pull request');
    await submit();
    expect(api.handOff).toHaveBeenCalledWith('run_1', {
      headSha: 'def456',
      treeSha: 'fed654',
      commitMessage: 'PAY-311: Retry failed refund webhooks',
      pullRequest: true,
      draft: true,
      pullRequestTargets: { web: 'release/2.4' },
      worklog: false,
    });
    expect(toasts().at(-1)).toMatchObject({
      tone: 'success',
      title: 'Pull request opened',
      body: 'GateRook opened pull request #215 from gaterook/pay-311 into release/2.4.',
    });
  });

  it('says once, with the reason, that the pull request wasn’t opened after a hand-off that left it out', async () => {
    api.handOff.mockResolvedValue(done({
      via: 'page',
      compareUrl: 'https://github.com/acme/payments-api/compare/main...gaterook/pay-311',
      warnings: ['The GitHub CLI could not open the pull request: run gh auth login.'],
    }));
    const { submit, toasts } = await render(LEFT_OUT, run({ state: 'handed-off' }));
    const before = toasts().length;
    await submit();
    const shown = toasts().slice(before);
    expect(shown).toHaveLength(1);
    expect(shown[0]).toMatchObject({
      tone: 'warning',
      title: 'Pull request not opened',
      body: 'GateRook didn’t open the pull request from gaterook/pay-311. The GitHub CLI could not open the pull request: run gh auth login.',
    });
    expect(shown[0].actions![0].label).toBe('Open the compare page');
  });

  it('says once what an incomplete hand-off did and what failed', async () => {
    api.handOff.mockResolvedValue(done({ partial: true, warnings: ['git could not push gaterook/pay-311: the remote refused it.'] }));
    const { submit, toasts } = await render();
    const before = toasts().length;
    await submit();
    const shown = toasts().slice(before);
    expect(shown).toHaveLength(1);
    expect(shown[0]).toMatchObject({ tone: 'warning', title: 'Hand-off of PAY-311 is incomplete' });
    expect(shown[0].body).toContain('git could not push gaterook/pay-311: the remote refused it.');
  });

  it('asks the agent for a pull request GateRook has no way to open, or merges the pushed branch locally', async () => {
    const repo = { ...LEFT_OUT.repositories![0], pullRequestVia: null };
    const { el, squash, submit, settle, host } = await render(
      { ...LEFT_OUT, pullRequestVia: null, repositories: [repo] }, run({ state: 'handed-off' }));
    expect(Array.from(el.querySelectorAll('.gw-radio__label')).map((l) => squash(l.textContent))).toEqual([
      'Ask Claude Code to open the pull request',
      'Merge into a local branch',
    ]);
    expect(el.querySelector<HTMLInputElement>('#tk-ho-how-agent-pr')!.checked).toBe(true);
    expect(squash(el.querySelector('#tk-ho-how-agent-pr-h')!.textContent)).toBe(
      'Claude Code writes the pull request itself, from the branch GateRook pushed.',
    );
    expect(squash(el.querySelector('#tk-review-pr-targets-0-h')!.textContent)).toBe('Claude Code opens the pull request from '
      + 'gaterook/pay-311 on acme/payments-api. Outside its worktree it asks you first, unless permissions are bypassed.');
    await submit();
    expect(host.published).toEqual({ action: 'pr', headSha: 'def456', treeSha: 'fed654', targets: { web: { branch: 'main', sha: 'aaa111' } } });
    const merge = el.querySelector<HTMLInputElement>('#tk-ho-how-merge')!;
    merge.checked = true;
    merge.dispatchEvent(new Event('change'));
    await settle();
    expect(squash(el.querySelector('#tk-ho-how-merge-h')!.textContent)).toBe('GateRook commits the task\'s work and merges it. Nothing is pushed.');
    expect(squash(el.querySelector('button[type="submit"]')!.textContent)).toBe('Merge');
    await submit();
    expect(host.published).toEqual({ action: 'merge', headSha: 'cab321', treeSha: 'fed654', targets: { web: { branch: 'develop', sha: 'ccc333' } } });
    expect(api.handOff).not.toHaveBeenCalled();
  });

  it('offers to cancel a merge that waits for its conflicts', async () => {
    const waiting = { ...LEFT_OUT.repositories![0], merging: true };
    const { el, squash, settle, toasts, host } = await render({ ...LEFT_OUT, repositories: [waiting] });
    const alert = el.querySelector('.gw-alert--warning')!;
    expect(squash(alert.querySelector('.gw-alert__title')!.textContent)).toBe('A merge into the task waits for its conflicts');
    alert.querySelector<HTMLButtonElement>('button')!.click();
    await settle();
    expect(api.cancelBringIn).toHaveBeenCalledExactlyOnceWith('run_1', 'web');
    expect(toasts().at(-1)).toMatchObject({ tone: 'success', title: 'Merge cancelled' });
    expect(host.stale).toBe(1);
  });

  it('sends a GitHub pull request’s description as edited, says what was masked and what wasn’t done', async () => {
    api.handOff.mockResolvedValue(
      done(
        {
          branch: 'gaterook/web-412',
          via: 'connection',
          pullRequestUrl: 'https://github.com/acme/web/pull/7',
          warnings: ['GateRook could not comment on acme/web#412: GitHub answered 403.'],
        },
        2,
      ),
    );
    const { el, squash, submit, settle, toasts } = await render(GITHUB_PLAN, GITHUB_RUN);
    const description = el.querySelector<HTMLTextAreaElement>('#tk-gh-pr')!;
    expect(description.value).toBe(GITHUB_PLAN.pullRequestBody);
    expect(squash(el.querySelector('#tk-gh-pr-hint')!.textContent)).toBe(
      "Markdown, from Claude Code's summary. Fixes #412 closes the ticket when the pull request is merged into the default branch.",
    );
    // GitHub's issue closes with the pull request, and GitHub logs no work.
    expect(el.querySelector('#tk-ho-status')).toBeNull();
    expect(el.querySelector('#tk-ho-worklog')).toBeNull();

    description.value = 'Times in the shop’s zone.\n\nFixes #412';
    description.dispatchEvent(new Event('input'));
    await settle();
    await submit();
    const body = api.handOff.mock.calls[0][1];
    expect(body.pullRequestBody).toBe('Times in the shop’s zone.\n\nFixes #412');
    expect(body).not.toHaveProperty('moveId');
    expect(body).not.toHaveProperty('worklog');
    const [success, warning] = toasts().slice(-2);
    expect(success.body).toBe(
      'Pushed gaterook/web-412 and opened pull request #7 that fixes #412. GateRook masked 2 values that looked like a card number, password or key.',
    );
    expect(warning).toMatchObject({
      tone: 'warning',
      title: 'acme/web#412: not everything was done',
      body: 'GateRook could not comment on acme/web#412: GitHub answered 403.',
    });
  });

  it('won’t hand off without a commit message', async () => {
    const { el, submit, settle } = await render();
    const message = el.querySelector<HTMLInputElement>('#tk-commit')!;
    message.value = '  ';
    message.dispatchEvent(new Event('input'));
    await settle();
    expect(el.querySelector('button[type="submit"]')!.getAttribute('aria-disabled')).toBe('true');
    await submit();
    expect(api.handOff).not.toHaveBeenCalled();
  });

  it('won’t hand off while the plan has problems, and says them', async () => {
    const { el, squash, submit } = await render({
      ...PLAN,
      problems: ['The worktree has a merge in progress. Finish or abort it first.'],
    });
    expect(squash(el.querySelector('#tk-ho-problems')!.textContent)).toBe(
      "PAY-311 can't be handed off yet The worktree has a merge in progress. Finish or abort it first.",
    );
    const button = el.querySelector('button[type="submit"]')!;
    expect(button.getAttribute('aria-disabled')).toBe('true');
    expect(button.getAttribute('aria-describedby')).toBe('tk-ho-problems');
    await submit();
    expect(api.handOff).not.toHaveBeenCalled();
  });

  it('asks the page for a new plan when the worktree changed since', async () => {
    api.handOff.mockRejectedValueOnce(
      new ApiError('conflict', 409, {
        title: 'The worktree changed',
        detail: 'Review the changes again before you hand off.',
      }),
    );
    const { submit, host, toasts } = await render();
    await submit();
    expect(host.stale).toBe(1);
    expect(host.result).toBeNull();
    expect(toasts().at(-1)).toMatchObject({ tone: 'danger', title: 'The worktree changed' });
  });
});
