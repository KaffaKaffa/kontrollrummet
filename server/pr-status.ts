import type { PrState } from './git.ts';

/**
 * The latest word from GitHub or Azure DevOps on each card's PR, by PR link:
 * what the lead reads on the board instead of what it remembers. Kept in
 * memory; the watcher fills it again within a minute of a restart.
 */
export interface PrLive extends PrState {
  at: number;
}

const live = new Map<string, PrLive>();
let refresher: ((prUrl: string) => Promise<void>) | null = null;
/** One question to the host per PR at a time, however many ask. */
const asking = new Map<string, Promise<void>>();

export const prLive = (prUrl: string) => live.get(prUrl);

export function setPrLive(prUrl: string, state: PrState) {
  live.set(prUrl, { ...state, at: Date.now() });
}

/** How the watcher asks the host again; set once it starts. */
export function onPrRefresh(fn: (prUrl: string) => Promise<void>) {
  refresher = fn;
}

/** The PR's state, asked again when older than `maxAgeMs`; the last known if the host is slow or down. */
export async function freshPr(prUrl: string, maxAgeMs = 30_000): Promise<PrLive | undefined> {
  const known = live.get(prUrl);
  if (known && Date.now() - known.at < maxAgeMs) return known;
  if (refresher) {
    const timeout = new Promise<void>((resolve) => setTimeout(resolve, 20_000));
    let ask = asking.get(prUrl);
    if (!ask) {
      ask = refresher(prUrl)
        .catch(() => undefined)
        .finally(() => asking.delete(prUrl));
      asking.set(prUrl, ask);
    }
    await Promise.race([ask, timeout]);
  }
  return live.get(prUrl);
}

const ago = (ms: number) => {
  const min = Math.round(ms / 60_000);
  return min < 1 ? 'nyss' : min < 60 ? `för ${min} min sedan` : `för ${Math.round(min / 60)} h sedan`;
};

/** "PR: utkast · CI grön · 2 olösta trådar · kollad nyss", as the lead reads it. */
export function describePr(prUrl: string): string {
  const p = live.get(prUrl);
  if (!p) return 'PR-läge: inte kollat än';
  if (p.state === 'MERGED') return `PR-läge: mergad (kollad ${ago(Date.now() - p.at)})`;
  if (p.state === 'CLOSED') return `PR-läge: stängd utan merge (kollad ${ago(Date.now() - p.at)})`;
  const parts: string[] = [p.review.draft ? 'utkast' : 'klar för granskning'];
  if (p.mergeable === 'CONFLICTING') parts.push('mergekonflikter');
  const who = p.review.who.join(', ');
  if (p.review.state === 'waiting') parts.push(`väntar på godkännande${who ? ` från ${who}` : ''}`);
  else if (p.review.state === 'changes') parts.push(`${who || 'granskare'} vill ha ändringar`);
  else if (p.review.state === 'approved') parts.push(`godkänd${who ? ` av ${who}` : ''}`);
  if (p.threads != null) parts.push(p.threads ? `${p.threads} olösta trådar` : 'inga olösta trådar');
  if (p.checks?.length) {
    const failing = p.checks.filter((c) => c.state === 'failing').map((c) => c.name);
    const pending = p.checks.filter((c) => c.state === 'pending').map((c) => c.name);
    if (failing.length) parts.push(`rött: ${failing.join(', ')}`);
    if (pending.length) parts.push(`pågår eller köad: ${pending.join(', ')}`);
    if (!failing.length && !pending.length) parts.push('alla kontroller gröna');
  }
  return `PR-läge: ${parts.join(' · ')} (kollad ${ago(Date.now() - p.at)})`;
}
