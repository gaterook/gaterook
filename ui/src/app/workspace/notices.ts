import { Injectable } from '@angular/core';
import type { Run } from './model';
import { agentName } from './parts';
import { plural } from './run-view';
import { testEnd } from './test-state';

/** What the desktop asks of the page: to look after its agents, or to open a run whose notice somebody has pressed. */
interface News {
  readonly look?: boolean;
  readonly open?: string;
}
interface Desktop {
  workspaceNotices?: (action: 'show' | 'count', payload: unknown) => void;
  onWorkspaceNotices?: (listener: (news: News) => void) => () => void;
}
const desktop = window as Window & Desktop;

/**
 * Tells the person about work that goes on while they are in another app: a notice of the system, and the number of
 * what waits on the icon. The desktop shows a notice only while the window is not in front.
 */
@Injectable({ providedIn: 'root' })
export class Notices {
  private counted?: number;

  show(run: Pick<Run, 'id'>, title: string, body: string) {
    if (!document.hasFocus()) desktop.workspaceNotices?.('show', { run: run.id, title, body });
  }
  count(waiting: number) {
    if (waiting === this.counted) return;
    this.counted = waiting;
    desktop.workspaceNotices?.('count', waiting);
  }
  /** Calls back until the returned function is called. */
  listen(look: () => void, open: (run: string) => void): () => void {
    const stop = desktop.onWorkspaceNotices?.((news) => {
      if (news.look) look();
      if (news.open) open(news.open);
    });
    return () => stop?.();
  }
}

/** What has happened to a run that needs the person or that has ended without a result. Empty for anything else. */
export function newsOf(before: Run, now: Run) {
  // Assist says itself what came of its own conversations.
  if (now.kind) return '';
  // Assist goes on by itself, so nothing of it needs the person yet.
  if (now.assist?.going) return '';
  const agent = agentName(now.agent);
  if (before.test?.state === 'running' && now.test && now.test.state !== 'running') return testEnd(now.test);
  if (now.status === before.status) return '';
  if (now.status === 'Failed') return `${agent} could not go on`;
  if (now.status !== 'Needs you') return '';
  const { question, request } = now.waits ?? {};
  if (question) return `${agent} asks: ${question}`;
  // What it wants to do stays in GRAI, where the person decides about it.
  return request ? `${agent} needs your decision about ${request.connection}` : `${agent} needs your answer`;
}
/** What an agent leaves behind that has finished. Git has just been asked about it. */
export function resultOf({ agent, status, standing, assist }: Run) {
  const { files = 0, into = [] } = standing ?? {};
  const name = agentName(agent);
  if (status !== 'Merged' && assist?.held) return assist.held;
  if (status === 'Merged' && into.length) return `${name} has finished. The work is in ${into.join(' and ')}`;
  return `${name} has finished` + (files ? `. ${plural(files, 'file')} changed` : '');
}
