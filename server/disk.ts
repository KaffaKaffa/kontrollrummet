import { existsSync, readdirSync, rmSync, statfsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { bus } from './bus.ts';
import { addEvent, addNotice, listSubtasks, type Subtask } from './db.ts';
import { isRunning } from './agent.ts';
import { loadTeams } from './roles.ts';
import { allProcesses } from './strays.ts';
import { isCardWorktree, removeWorktree } from './worktree.ts';
import { IS_WINDOWS } from './proc.ts';

/**
 * The disk fills fast when native apps are built in a worktree per card: each
 * one gets its own node_modules, Pods and iOS/Android builds, gigabytes apiece.
 * This keeps it in check without anyone remembering to:
 * - a settled card's worktree goes once it has been quiet a while (at start and
 *   every so often, not only on a timer a restart would lose);
 * - a card worktree no card knows of goes too;
 * - when the disk runs low, the build folders of cards not running are thrown
 *   away (they are rebuilt on the next build), and Xcode's DerivedData when no
 *   build runs;
 * - when it is still too low, no new card starts until there is room.
 * `git worktree remove` refuses when anything in it is changed or untracked,
 * so nothing that is not in git or rebuilt on its own is ever thrown away.
 */

const GB = 1024 ** 3;
/** Below this, build folders of idle worktrees are thrown away. */
const LOW_GB = Number(process.env.CONTROL_ROOM_DISK_LOW_GB ?? 30);
/** Below this, no new card starts. */
const STOP_GB = Number(process.env.CONTROL_ROOM_DISK_STOP_GB ?? 15);
/** A settled card keeps its worktree this long, in case the owner has a last word for it. */
const QUIET_MS = 30 * 60 * 1000;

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

/** Removes a worktree no one needs any more; tells the card when it was one. */
async function tidy(path: string, card?: Subtask): Promise<boolean> {
  const removed = await removeWorktree(path);
  if (removed && card)
    bus.emit({
      type: 'event',
      event: addEvent(card.id, 'system', `Worktreen är borttagen för att spara plats. Branchen ${card.branch ?? ''} finns kvar och worktreen görs om om kortet väcks.`),
    });
  return removed;
}

/** Worktrees of settled cards, quiet long enough, that no other open card works in. */
async function tidySettled(all: Subtask[]) {
  const open = new Set(all.filter((s) => !settled(s) && s.worktree).map((s) => s.worktree));
  const now = Date.now();
  for (const s of all) {
    if (!s.worktree || !settled(s) || isRunning(s.id) || open.has(s.worktree)) continue;
    if (!isCardWorktree(s.worktree) || !existsSync(s.worktree)) continue;
    if (now - Date.parse(s.updatedAt) < QUIET_MS) continue;
    await tidy(s.worktree, s);
  }
}

/** Card worktrees in the teams' repos that no card on the board points to (a card deleted, a lost database). */
async function tidyOrphans(all: Subtask[]) {
  const known = new Set(all.map((s) => s.worktree).filter(Boolean));
  for (const team of loadTeams())
    for (const repo of team.repos) {
      const dir = join(repo.path, '.claude/worktrees');
      if (!existsSync(dir)) continue;
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (isCardWorktree(path) && !known.has(path)) await tidy(path);
      }
    }
}

/** Build output that is made again on the next build. Relative to an app folder. */
const BUILD_DIRS = ['ios/build', 'android/build', 'android/app/build', 'android/.cxx', 'android/app/.cxx', '.expo'];

/** App folders of a worktree: its root and the folders right under it (a monorepo's native/, mobile/). */
function appFolders(root: string): string[] {
  const out = [root];
  try {
    for (const e of readdirSync(root, { withFileTypes: true })) if (e.isDirectory() && !e.name.startsWith('.') && e.name !== 'node_modules') out.push(join(root, e.name));
  } catch {
    // Gone meanwhile.
  }
  return out;
}

/** Throws away build folders in worktrees where nothing runs: no running card and no process inside. */
async function trimBuilds(all: Subtask[]) {
  const busy = new Set(all.filter((s) => s.worktree && (isRunning(s.id) || s.status === 'running')).map((s) => s.worktree!));
  const procs = await allProcesses();
  const cwds = procs.map((p) => p.cwd);
  for (const team of loadTeams())
    for (const repo of team.repos) {
      const dir = join(repo.path, '.claude/worktrees');
      if (!existsSync(dir)) continue;
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (busy.has(path) || cwds.some((c) => c === path || c.startsWith(path + '/'))) continue;
        for (const app of appFolders(path))
          for (const b of BUILD_DIRS) {
            const target = join(app, b);
            if (existsSync(target)) rmSync(target, { recursive: true, force: true });
          }
      }
    }
  // Xcode rebuilds DerivedData on its own; only while no build uses it.
  const derived = join(homedir(), 'Library/Developer/Xcode/DerivedData');
  const building = procs.some((p) => /xcodebuild|XCBBuildService|Xcode/.test(p.command));
  if (!building && existsSync(derived)) for (const e of readdirSync(derived)) rmSync(join(derived, e), { recursive: true, force: true });
}

let sweeping = false;
let lastSweep = 0;

export async function sweepDisk(): Promise<void> {
  if (sweeping) return;
  sweeping = true;
  lastSweep = Date.now();
  try {
    const all = listSubtasks();
    await tidySettled(all);
    await tidyOrphans(all);
    if (!IS_WINDOWS && freeGb() < LOW_GB) await trimBuilds(listSubtasks());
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
