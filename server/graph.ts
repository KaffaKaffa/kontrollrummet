import { execFile } from './proc.ts';
import { existsSync, lstatSync, statSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { Team } from './roles.ts';
import { setExcluded } from './project.ts';
import { holdRestart } from './holds.ts';

const run = promisify(execFile);

/**
 * A code graph per checkout, made with graphify (PyPI: graphifyy) when the
 * project has it turned on: graphify-out/ with GRAPH_REPORT.md and graph.json,
 * which agents read before searching broadly. Code only (tree-sitter, local, no
 * tokens): docs and images would go to a model. Nothing is written to the repo
 * but the folder, kept out of git through .git/info/exclude; no hooks, no
 * CLAUDE.md section. Without graphify on PATH nothing happens.
 */
export const GRAPH_DIR = 'graphify-out';
/** A graph older than this is made again when a card starts. */
const STALE_MS = 30 * 60_000;

const building = new Map<string, Promise<void>>();
// A restart waits for a build, so it does not leave a half-written graph.
holdRestart(() => building.size);

/** Makes the checkout's graph again, one build per checkout at a time. Never throws. */
export function refreshGraph(repo: string): Promise<void> {
  const busy = building.get(repo);
  if (busy) return busy;
  // Removed only once it is in the map: a build that fails at once must not stay there for good.
  const job = build(repo).finally(() => building.delete(repo));
  building.set(repo, job);
  return job;
}

async function build(repo: string) {
  const opts = { cwd: repo, timeout: 10 * 60_000, maxBuffer: 16 * 1024 * 1024 };
  try {
    setExcluded(repo, `/${GRAPH_DIR}`, true);
    await run('graphify', ['extract', '.', '--code-only', '--no-viz'], opts);
    // extract stops at graph.json; GRAPH_REPORT.md comes from cluster-only.
    // --no-label names the parts by their hubs instead of asking a model.
    await run('graphify', ['cluster-only', '.', '--no-label', '--no-viz'], opts);
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    if (e.code !== 'ENOENT') console.warn(`graphify i ${repo}: ${e.message.split('\n')[0]}`);
  }
}

/** Starts a build in the background when the checkout's graph is missing or old. */
export function refreshGraphIfStale(repo: string) {
  const file = join(repo, GRAPH_DIR, 'graph.json');
  if (existsSync(file) && Date.now() - statSync(file).mtimeMs < STALE_MS) return;
  void refreshGraph(repo);
}

/** Every checkout of a project that has the graph turned on. */
export function refreshTeamGraphs(team: Team) {
  if (!team.graph) return;
  for (const r of team.repos) void refreshGraph(r.path);
}

/**
 * The checkout's graph in a card's worktree, as a link: the worktree is cut
 * from origin and has no untracked folders. The link may point at a graph still
 * being built; the agent finds it once it is there.
 */
export function linkGraph(team: Team, repo: string, worktree: string) {
  if (!team.graph) return;
  refreshGraphIfStale(repo);
  const to = join(worktree, GRAPH_DIR);
  try {
    lstatSync(to);
    return;
  } catch {
    // Not there yet.
  }
  try {
    symlinkSync(join(repo, GRAPH_DIR), to, 'dir');
    setExcluded(worktree, `/${GRAPH_DIR}`, true);
  } catch {
    // Only a missing graph; the card still runs.
  }
}
