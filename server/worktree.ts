import { execFile } from './proc.ts';
import { existsSync, mkdirSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { DATA_DIR } from './config.ts';
import { promisify } from 'node:util';
import type { RepoInfo, Team } from './roles.ts';
import { setExcluded } from './project.ts';

const run = promisify(execFile);
/** Files outside git from removed worktrees, one tgz per card. */
const ARCHIVE_DIR = join(DATA_DIR, 'worktree-arkiv');

/** "Lägg till en rad i loggen" → "lagg-till-en-rad-i-loggen", capped. */
export function slug(text: string): string {
  return (
    text
      .normalize('NFD')
      .replace(/[̀-ͯ]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40)
      .replace(/-+$/g, '') || 'uppgift'
  );
}

/**
 * Skills that are only on this Mac (in the checkout's .claude/skills but not
 * in git) are not in a new worktree; a link makes the agent find them.
 */
export function linkLocalSkills(repo: string, worktree: string) {
  // Commands that are only on this Mac (the folder of several repos has them) come along too.
  const commands = join(repo, '.claude/commands');
  if (existsSync(commands)) {
    for (const name of readdirSync(commands).filter((f) => f.endsWith('.md'))) {
      const to = join(worktree, '.claude/commands', name);
      if (existsSync(to)) continue;
      try {
        mkdirSync(join(worktree, '.claude/commands'), { recursive: true });
        symlinkSync(join(commands, name), to);
        setExcluded(worktree, `/.claude/commands/${name}`, true);
      } catch {
        // Only missing; the card still runs.
      }
    }
  }
  const from = join(repo, '.claude/skills');
  if (!existsSync(from)) return;
  for (const name of readdirSync(from)) {
    const to = join(worktree, '.claude/skills', name);
    if (existsSync(to)) continue;
    try {
      mkdirSync(join(worktree, '.claude/skills'), { recursive: true });
      symlinkSync(join(from, name), to);
      // The link is this Mac's, never the repo's: kept out of git (info/exclude is shared by the worktrees).
      setExcluded(worktree, `/.claude/skills/${name}`, true);
    } catch {
      // A skill that cannot be linked is only missing; the card still runs.
    }
  }
}

export interface Worktree {
  path: string;
  branch: string;
}

/**
 * One worktree and one branch per card, cut from the team's base branch on
 * origin, so two cards never share a working copy. An existing worktree for the
 * card is reused: a card resumed after a restart picks up where it was. One
 * removed after the card was done is made again from the card's branch.
 */
export async function ensureWorktree(team: Team, repo: RepoInfo, subtaskId: number, agent: string, title: string): Promise<Worktree> {
  const name = `cr-${subtaskId}-${agent}-${slug(title)}`.slice(0, 60).replace(/-+$/g, '');
  const path = join(repo.path, '.claude/worktrees', name);
  const branch = `feature/${name}`;
  if (existsSync(path)) return { path, branch };

  await run('git', ['fetch', 'origin', repo.baseBranch, '--quiet'], { cwd: repo.path });
  // --no-track: the branch must not track the base, or a bare `git push` would aim at it.
  // Worktrees never show up as changes in the checkout: kept out through the
  // repo's own, never committed ignore list (.git/info/exclude), not .gitignore.
  setExcluded(repo.path, '/.claude/worktrees/', true);
  // A worktree removed after the card was done (removeWorktree) comes back on its own branch.
  await run('git', ['worktree', 'prune'], { cwd: repo.path });
  const exists = await run('git', ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], { cwd: repo.path }).then(
    () => true,
    () => false,
  );
  await run('git', exists ? ['worktree', 'add', path, branch] : ['worktree', 'add', '--no-track', '-b', branch, path, `origin/${repo.baseBranch}`], {
    cwd: repo.path,
  });
  linkLocalSkills(repo.path, path);
  // Several repos under one folder: the folder's own local skills too.
  if (team.repo !== repo.path) linkLocalSkills(team.repo, path);
  return { path, branch };
}

/** Folders a card's worktree is in: made by ensureWorktree, never a hand-made one (release, demo). */
export const isCardWorktree = (path: string) => /[/\\]\.claude[/\\]worktrees[/\\]cr-\d+-/.test(path);

/**
 * Removes a done card's worktree to give the disk back (node_modules, Pods,
 * builds: gigabytes each). The branch stays, so the card can be picked up again.
 * What is in git and changed keeps it where it is. Files outside git (a tester's
 * screenshots, a designer's sketches) are packed into the archive first: a
 * tester's worktree almost always has some, and would otherwise never go.
 */
const locks = new Map<string, Promise<unknown>>();

/**
 * Runs fn alone for the worktree at path: removing it and starting an agent in it
 * queue behind each other, so a sweep never removes a folder an agent just took.
 */
export function withWorktreeLock<T>(path: string, fn: () => Promise<T>): Promise<T> {
  const next = (locks.get(path) ?? Promise.resolve()).catch(() => undefined).then(fn);
  locks.set(path, next);
  void next.finally(() => {
    if (locks.get(path) === next) locks.delete(path);
  }).catch(() => undefined);
  return next;
}

/** idle is asked again under the lock, right before anything is touched: false leaves the worktree be. */
export function removeWorktree(path: string, idle: () => boolean): Promise<boolean> {
  if (!isCardWorktree(path)) return Promise.resolve(false);
  return withWorktreeLock(path, () => removeNow(path, idle));
}

async function removeNow(path: string, idle: () => boolean): Promise<boolean> {
  if (!existsSync(path) || !idle()) return false;
  try {
    const status = (await run('git', ['status', '--porcelain'], { cwd: path })).stdout;
    const lines = status.split('\n').filter(Boolean);
    if (lines.some((l) => !l.startsWith('??'))) return false;
    if (lines.length) {
      mkdirSync(ARCHIVE_DIR, { recursive: true });
      const files = (await run('git', ['ls-files', '-o', '--exclude-standard', '-z'], { cwd: path })).stdout;
      const list = join(ARCHIVE_DIR, `.${basename(path)}.list`);
      writeFileSync(list, files);
      await run('tar', ['--null', '-T', list, '-czf', join(ARCHIVE_DIR, `${basename(path)}-${new Date().toISOString().replace(/[:.]/g, '-')}.tgz`)], { cwd: path });
      rmSync(list, { force: true });
    }
    // Last look before --force: an agent that started meanwhile, or a change in git, keeps it.
    if (!idle()) return false;
    const after = (await run('git', ['status', '--porcelain'], { cwd: path })).stdout;
    if (after.split('\n').some((l) => l && !l.startsWith('??'))) return false;
    // From the main checkout: a worktree is not removed from inside itself.
    const repo = path.replace(/[/\\]\.claude[/\\]worktrees[/\\].*$/, '');
    await run('git', ['worktree', 'remove', '--force', path], { cwd: repo });
    return true;
  } catch {
    return false;
  }
}
