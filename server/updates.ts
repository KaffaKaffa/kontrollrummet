import { execFile } from './proc.ts';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { APP_ROOT, DATA_DIR } from './config.ts';
import { OWNER } from './owner.ts';
import { newConversation, requestRestart, sendMessage } from './godfather.ts';

/**
 * Updates from the public repo. Everyone's control room fetches from it at
 * start, whatever their own `origin` is (a fork, a private copy, nothing),
 * into a ref of its own, so no remote is added and nothing is ever pushed.
 * The owner then chooses: take it in (a merge, then a restart), let
 * Gudfadern resolve the conflicts in a worktree, or wait.
 */

const run = promisify(execFile);

const UPSTREAM = process.env.CONTROL_ROOM_UPSTREAM?.trim() || 'https://github.com/KaffaKaffa/kontrollrummet.git';
const BRANCH = process.env.CONTROL_ROOM_UPSTREAM_BRANCH?.trim() || 'main';
const REF = 'refs/kontrollrummet/upstream';
const SKIPPED = join(DATA_DIR, 'updates.json');

export interface UpdateStatus {
  /** ok: fetched. unavailable: not a git checkout, or the fetch failed. */
  state: 'ok' | 'unavailable';
  error?: string;
  upstream: string;
  /** The upstream commit fetched. */
  sha?: string;
  /** Commits upstream that this checkout does not have, newest first (at most 30). */
  commits: { sha: string; subject: string; date: string }[];
  behind: number;
  /** Commits here that upstream does not have: the owner's own adaptations. */
  ahead: number;
  /** Files that would conflict if merged now. */
  conflicts: string[];
  /** Uncommitted changes to tracked files: a merge has to wait for them. */
  dirty: boolean;
  /** The owner chose "Inte nu" for this very upstream commit. */
  skipped: boolean;
  checkedAt: string;
}

const gitIn = (args: string[]) =>
  run('git', args, { cwd: APP_ROOT, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }, maxBuffer: 4 * 1024 * 1024 });

function skippedSha(): string | null {
  try {
    return (JSON.parse(readFileSync(SKIPPED, 'utf8')) as { skipped?: string }).skipped ?? null;
  } catch {
    return null;
  }
}

/** Files a merge of the fetched commit would conflict on, without touching the working tree. */
async function wouldConflict(): Promise<string[]> {
  try {
    await gitIn(['merge-tree', '--write-tree', '--name-only', '--no-messages', 'HEAD', REF]);
    return [];
  } catch (err) {
    const e = err as { code?: number; stdout?: string };
    // Exit 1 means conflicts: the first line is the tree, the rest the conflicted files.
    if (e.code === 1 && e.stdout) return e.stdout.trim().split('\n').slice(1).filter(Boolean);
    throw err;
  }
}

async function check(): Promise<UpdateStatus> {
  const base = { upstream: UPSTREAM, commits: [], behind: 0, ahead: 0, conflicts: [], dirty: false, skipped: false, checkedAt: new Date().toISOString() };
  if (!existsSync(join(APP_ROOT, '.git'))) return { ...base, state: 'unavailable', error: 'kontrollrummet ligger inte i ett git-repo' };
  try {
    await gitIn(['fetch', '--quiet', '--no-tags', UPSTREAM, `+${BRANCH}:${REF}`]);
  } catch (err) {
    const msg = (err as { stderr?: string }).stderr?.trim() || (err as Error).message;
    return { ...base, state: 'unavailable', error: `kunde inte hämta från ${UPSTREAM}: ${msg.split('\n')[0]}` };
  }
  const [{ stdout: sha }, { stdout: counts }, { stdout: dirty }] = await Promise.all([
    gitIn(['rev-parse', REF]),
    gitIn(['rev-list', '--left-right', '--count', `HEAD...${REF}`]),
    gitIn(['status', '--porcelain', '--untracked-files=no']),
  ]);
  const [ahead, behind] = counts.trim().split(/\s+/).map(Number);
  if (!behind) return { ...base, state: 'ok', sha: sha.trim(), ahead };
  const { stdout: log } = await gitIn(['log', '--no-merges', '-30', '--format=%h%x09%cI%x09%s', `HEAD..${REF}`]);
  const commits = log
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [s, date, ...subject] = line.split('\t');
      return { sha: s, date, subject: subject.join('\t') };
    });
  return {
    ...base,
    state: 'ok',
    sha: sha.trim(),
    ahead,
    behind,
    commits,
    conflicts: await wouldConflict(),
    dirty: dirty.trim().length > 0,
    skipped: skippedSha() === sha.trim(),
  };
}

let current: Promise<UpdateStatus> | null = null;

/** The last check, or a new one. Started once when the server starts. */
export function updateStatus(refresh = false): Promise<UpdateStatus> {
  if (!current || refresh) current = check().catch((err) => ({
    state: 'unavailable' as const,
    error: (err as Error).message,
    upstream: UPSTREAM,
    commits: [],
    behind: 0,
    ahead: 0,
    conflicts: [],
    dirty: false,
    skipped: false,
    checkedAt: new Date().toISOString(),
  }));
  return current;
}

/** "Inte nu": the dialog stays away until something newer comes upstream. */
export async function skipUpdate(): Promise<void> {
  const s = await updateStatus();
  if (s.sha) writeFileSync(SKIPPED, JSON.stringify({ skipped: s.sha }));
  current = Promise.resolve({ ...s, skipped: true });
}

/** Merges what was fetched, installs packages if the lockfile changed, then restarts once nothing runs. */
export async function applyUpdate(): Promise<{ merged: string }> {
  const s = await updateStatus(true);
  if (s.state !== 'ok') throw new Error(s.error ?? 'kunde inte söka efter uppdateringar');
  if (!s.behind) throw new Error('det finns inget nytt att hämta');
  if (s.dirty) throw new Error('det finns ändringar som inte är committade i kontrollrummets mapp. Committa eller ta bort dem först.');
  if (s.conflicts.length) throw new Error('uppdateringen krockar med ändringar här. Låt Gudfadern lösa det.');
  const { stdout: before } = await gitIn(['rev-parse', 'HEAD']);
  try {
    await gitIn(['merge', '--no-edit', '-m', 'Hämta det senaste från kontrollrummet', REF]);
  } catch (err) {
    await gitIn(['merge', '--abort']).catch(() => undefined);
    throw new Error(`kunde inte merga: ${(err as { stderr?: string }).stderr?.trim() || (err as Error).message}`);
  }
  const { stdout: lock } = await gitIn(['diff', '--name-only', before.trim(), 'HEAD', '--', 'package.json', 'package-lock.json']);
  if (lock.trim()) {
    const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    await run(npm, ['install', '--no-audit', '--no-fund'], { cwd: APP_ROOT, maxBuffer: 16 * 1024 * 1024, shell: process.platform === 'win32' });
  }
  const { stdout: head } = await gitIn(['log', '-1', '--format=%h %s']);
  current = null;
  requestRestart();
  return { merged: head.trim() };
}

/** A conversation in a worktree of its own that merges upstream, resolves the conflicts and commits. */
export async function resolveUpdateWithGodfather(): Promise<{ conversationId: number }> {
  const s = await updateStatus(true);
  if (s.state !== 'ok' || !s.behind) throw new Error(s.error ?? 'det finns inget nytt att hämta');
  const conversation = await newConversation({ cwd: APP_ROOT, worktree: true, title: 'Hämta uppdateringar' });
  const files = s.conflicts.length ? `Filerna som krockar: ${s.conflicts.join(', ')}.` : 'Ingen fil krockade när det kontrollerades, men gå igenom mergen ändå.';
  sendMessage(
    conversation.id,
    [
      `[Kontrollrummet] Det publika repot (${UPSTREAM}, ${BRANCH}) har ${s.behind} commits som den här kopian inte har, och den här har ${s.ahead} egna.`,
      `De är redan hämtade till \`${REF}\`. ${files}`,
      '',
      `1. Merga \`${REF}\` in i din branch.`,
      '2. Lös konflikterna så att både de egna ändringarna här och det nya från det publika repot finns kvar. Förstå vad båda sidor ville innan du väljer.',
      `3. Är du osäker på vad ${OWNER} vill behålla: fråga, gissa inte.`,
      '4. Kör `npm install` om package-lock.json ändrats, sedan `npm run typecheck` och `npm run build`.',
      `5. Committa mergen. Pusha inte. Säg sedan kort vad som krockade och hur det löstes, så tar ${OWNER} i bruk det med knappen.`,
    ].join('\n'),
  );
  return { conversationId: conversation.id };
}
