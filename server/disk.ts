import { execFile, IS_WINDOWS } from './proc.ts';
import { existsSync, statfsSync } from 'node:fs';
import { readdir, rm, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';
import { bus } from './bus.ts';
import { APP_ROOT } from './config.ts';
import { addConvEvent, addNotice, listConversations, listSubtasks, updateConversation, type Subtask } from './db.ts';
import { isRunning } from './agent.ts';
import { loadTeams } from './roles.ts';
import { allProcesses, inside } from './strays.ts';
import { isCardWorktree, removeWorktree, withWorktreeLock } from './worktree.ts';

const run = promisify(execFile);

/**
 * The disk fills fast when native apps are built in a worktree per card: each
 * one gets its own node_modules, Pods and iOS/Android builds, gigabytes apiece.
 * A done card's worktree goes in the PR round (tidyWorktrees in watch.ts). This
 * takes the rest, without anyone remembering to:
 * - card worktrees no card knows of, Xcode builds left in /tmp, and Gudfadern's
 *   worktrees whose branch is merged;
 * - when the disk runs low, the build folders of cards not running (made again
 *   on the next build), and Xcode's DerivedData when no build runs;
 * - when it is still too low, no new card starts until there is room.
 */

const GB = 1024 ** 3;
/** Below this, build folders of idle worktrees are thrown away. */
const LOW_GB = Number(process.env.CONTROL_ROOM_DISK_LOW_GB ?? 30);
/** Below this, no new card starts. */
const STOP_GB = Number(process.env.CONTROL_ROOM_DISK_STOP_GB ?? 15);
const HOUR = 60 * 60 * 1000;
/** A worktree no card knows of is left alone this long: it may be brand new. */
const ORPHAN_MS = 2 * HOUR;
/** A build in /tmp untouched this long is left behind. */
const TMP_MS = 12 * HOUR;
/** An open card still for this long gives up node_modules and Pods too when the disk is low. */
const STILL_MS = 72 * HOUR;
/** A merged Gudfadern worktree is kept this long after the last sign of life. */
const MERGED_MS = 7 * 24 * HOUR;

const settled = (s: Subtask) => s.status === 'done' || s.status === 'failed';

export function freeGb(): number {
  try {
    const st = statfsSync(homedir());
    return (st.bavail * st.bsize) / GB;
  } catch {
    return Infinity;
  }
}

let held = false;

/** Whether new cards must wait for room on the disk. Starts a sweep when so, which tells the owner once. */
export function diskFull(): boolean {
  if (IS_WINDOWS || freeGb() >= STOP_GB) return false;
  // tick runs on every card change: a sweep at most every other minute.
  if (Date.now() - lastSweep > 2 * 60_000) void sweepDisk().catch((err: Error) => console.error('disk:', err.message));
  return true;
}

/**
 * Card worktrees in the teams' repos that no card points to (a card deleted, or
 * handed to another agent). One whose card, by the folder's name, is still open
 * stays, as does a fresh one: its card may not know of it yet.
 */
async function tidyOrphans() {
  for (const path of await cardTrees()) {
    const id = Number(/^cr-(\d+)-/.exec(basename(path))?.[1]);
    const idle = () => !listSubtasks().some((s) => s.worktree === path || (s.id === id && !settled(s)));
    if (!idle() || (await ageMs(path)) < ORPHAN_MS || (await busyFolder(path))) continue;
    await removeWorktree(path, idle);
  }
}

/** Every card worktree in the teams' repos. */
async function cardTrees(): Promise<string[]> {
  const out = new Set<string>();
  for (const team of loadTeams())
    for (const repo of team.repos) {
      const dir = join(repo.path, '.claude/worktrees');
      for (const name of await readdir(dir).catch(() => [] as string[])) if (isCardWorktree(join(dir, name))) out.add(join(dir, name));
    }
  return [...out];
}

const ageMs = async (path: string) => Date.now() - ((await stat(path).catch(() => undefined))?.mtimeMs ?? Date.now());
const busyFolder = async (path: string) => (await allProcesses()).some((p) => inside(p.cwd, path));

/** Build output that is made again on the next build. */
const BUILD_DIRS = new Set(['bin', 'obj', 'build', '.cxx', '.gradle', '.expo', '.next', 'DerivedData']);
/** Downloads that an install brings back: only from cards that have been still for days. */
const INSTALL_DIRS = new Set(['node_modules', 'Pods']);

/**
 * Throws away build folders in card worktrees where nothing runs. Only folders
 * git ignores as a whole: a tracked or merely new `build/` is someone's work.
 * Under the worktree's lock, so an agent that starts meanwhile waits for it.
 */
async function trimBuilds() {
  for (const path of await cardTrees())
    await withWorktreeLock(path, async () => {
      const cards = listSubtasks().filter((s) => s.worktree === path);
      if (cards.some((s) => isRunning(s.id) || s.status === 'running') || (await busyFolder(path))) return;
      const still = cards.length > 0 && cards.every((s) => Date.now() - Date.parse(s.updatedAt) > STILL_MS);
      const { stdout } = await run('git', ['ls-files', '-o', '-i', '--exclude-standard', '--directory', '-z'], { cwd: path, maxBuffer: 32 * 1024 * 1024 });
      for (const entry of stdout.split('\0')) {
        // Only folders end in a slash; a link to one does not, and stays.
        if (!entry.endsWith('/')) continue;
        const name = basename(entry);
        if (BUILD_DIRS.has(name) || (still && INSTALL_DIRS.has(name))) await remove(join(path, entry));
      }
    }).catch(() => undefined);
}

const remove = (path: string) => rm(path, { recursive: true, force: true }).catch(() => undefined);

const xcodeBuilds = async () => (await allProcesses()).some((p) => /^(xcodebuil|XCBBuild|Xcode)/.test(p.command));

/** Xcode makes DerivedData again on its own; thrown away only while no build uses it. */
async function trimDerivedData() {
  const derived = join(homedir(), 'Library/Developer/Xcode/DerivedData');
  if (!existsSync(derived) || (await xcodeBuilds())) return;
  for (const e of await readdir(derived)) await remove(join(derived, e));
}

/**
 * Builds an agent put in /tmp with -derivedDataPath: no worktree holds them, so
 * they would stay until the next reboot. Known by what Xcode writes in them.
 */
async function tidyTmpBuilds() {
  for (const name of await readdir('/tmp').catch(() => [] as string[])) {
    const path = join('/tmp', name);
    if (!existsSync(join(path, 'info.plist')) || !existsSync(join(path, 'Build')) || !existsSync(join(path, 'ModuleCache.noindex'))) continue;
    const ages = await Promise.all([path, join(path, 'Build'), join(path, 'Logs'), join(path, 'Build/Intermediates.noindex')].map(async (p) => (existsSync(p) ? ageMs(p) : Infinity)));
    if (Math.min(...ages) < TMP_MS || (await xcodeBuilds())) continue;
    await remove(path);
  }
}

/**
 * Gudfadern's own worktrees, once their branch is merged into the checkout and
 * nothing has happened for a week. Without --force: git refuses when a file is
 * changed or new. The branch stays. Its conversation goes on in the checkout,
 * in a new session (a session belongs to its folder).
 */
async function tidyConversationTrees() {
  const repos = new Set([APP_ROOT, ...listConversations().flatMap((c) => (c.repo ? [c.repo] : []))]);
  for (const repo of repos) {
    if (!existsSync(repo)) continue;
    const { stdout } = await run('git', ['worktree', 'list', '--porcelain'], { cwd: repo }).catch(() => ({ stdout: '' }));
    for (const block of stdout.split('\n\n')) {
      const path = /^worktree (.+)$/m.exec(block)?.[1];
      const branch = /^branch refs\/heads\/(gudfadern\/.+)$/m.exec(block)?.[1];
      if (!path || !branch || !path.includes('/.claude/worktrees/') || !existsSync(path)) continue;
      const mine = () => listConversations().filter((c) => inside(c.cwd, path));
      const quiet = () => mine().every((c) => c.status !== 'running' && Date.now() - Date.parse(c.updatedAt) > MERGED_MS);
      if (!quiet() || (await ageMs(path)) < MERGED_MS) continue;
      const merged = await run('git', ['merge-base', '--is-ancestor', branch, 'HEAD'], { cwd: repo }).then(() => true, () => false);
      const last = Number((await run('git', ['log', '-1', '--format=%ct', branch], { cwd: repo })).stdout) * 1000;
      if (!merged || Date.now() - last < MERGED_MS || (await busyFolder(path)) || !quiet()) continue;
      const gone = await run('git', ['worktree', 'remove', path], { cwd: repo }).then(() => true, () => false);
      if (!gone) continue;
      for (const c of mine()) {
        bus.emit({ type: 'conversation', conversation: updateConversation(c.id, { cwd: repo, repo: null, branch: null, sessionId: null, contextTokens: 0 }) });
        bus.emit({ type: 'conv-event', event: addConvEvent(c.id, 'system', `Worktreen är borttagen för att spara plats: ${branch} är inmergad. Samtalet fortsätter i ${repo} i en ny session.`) });
      }
    }
  }
}

let sweeping = false;
let lastSweep = 0;

export async function sweepDisk(): Promise<void> {
  if (sweeping) return;
  sweeping = true;
  lastSweep = Date.now();
  try {
    // Without a list of processes (Windows) there is no telling what is in use.
    if (!IS_WINDOWS) {
      const tidy = async (steps: (() => Promise<void>)[]) => {
        for (const step of steps) await step().catch((err: Error) => console.error('disk:', err.message));
      };
      await tidy([tidyOrphans, tidyTmpBuilds, tidyConversationTrees]);
      if (freeGb() < LOW_GB) await tidy([trimBuilds, trimDerivedData]);
    }
    const free = freeGb();
    const wasHeld = held;
    held = free < STOP_GB;
    if (held && !wasHeld) {
      const waiting = listSubtasks().find((s) => s.status === 'queued');
      const team = waiting?.team ?? loadTeams()[0]?.id;
      const text = `Disken är nästan full (${free.toFixed(0)} GB ledigt). Inga nya kort startar förrän det finns minst ${STOP_GB} GB. Byggmappar i lediga worktrees och DerivedData är redan rensade; resten behöver du titta på.`;
      if (team) bus.emit({ type: 'notice', notice: addNotice(team, null, text) });
    }
    if (wasHeld && !held) onRoom?.();
  } finally {
    sweeping = false;
  }
}

let onRoom: (() => void) | undefined;

/** Sweeps at start and every ten minutes; `room` is called when held cards may start again. */
export function startDiskSweep(room: () => void) {
  onRoom = room;
  const go = () => void sweepDisk().catch((err: Error) => console.error('disk:', err.message));
  setTimeout(go, 60_000).unref();
  setInterval(go, 10 * 60_000).unref();
}
