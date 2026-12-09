import type { ChildProcess } from 'node:child_process';

const GRACE_MS = 15_000;
const KILL_MS = 10_000;

/**
 * A turn is over once Claude has sent its result, but the process can linger:
 * a background shell it started (a dev server) keeps it alive after stdin
 * closes. A lingering process still counts as running, holds its slot and
 * holds up a restart (an agent out of quota would hold it until the reset),
 * so it is ended. `onReap` runs first, so the close reads as a finished turn.
 */
export function endLingering(child: ChildProcess, onReap: () => void) {
  // 'close' waits for stdio too, which a grandchild that inherited it can hold open.
  const release = () => {
    child.stdout?.destroy();
    child.stderr?.destroy();
  };
  let kill: NodeJS.Timeout | undefined;
  const term = setTimeout(() => {
    onReap();
    if (child.exitCode !== null || child.signalCode !== null) return release();
    child.once('exit', release);
    child.kill('SIGTERM');
    kill = setTimeout(() => child.kill('SIGKILL'), KILL_MS);
  }, GRACE_MS);
  child.once('close', () => {
    clearTimeout(term);
    clearTimeout(kill);
  });
}
