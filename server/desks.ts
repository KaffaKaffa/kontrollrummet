import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isFoundry, listAccounts } from './accounts.ts';
import { DATA_DIR } from './config.ts';

/**
 * Gudfadern has a desk (a Remote Control session) per Claude account, run by
 * the Mac app's background mode from services.json. When an account is added
 * or removed, the list is written again and the app is asked to read it
 * (SIGUSR2): new desks start, removed ones stop, the server runs on.
 */
interface Service {
  name: string;
  log: string;
  command: string[];
}

const SERVICES = join(DATA_DIR, 'services.json');
const SUPERVISOR = join(DATA_DIR, 'supervisor.pid');
const GODFATHER = 'desk-gudfadern-';

/**
 * 'started': the app picked up the new list. 'later': the list is written but the
 * app is from before it could reload, so it applies when Kontrollrummet starts
 * again. 'none': no background mode on this computer (Windows, or npm run dev).
 */
export type DeskSync = 'started' | 'later' | 'none';

export function syncDesks(): DeskSync {
  if (!existsSync(SERVICES)) return 'none';
  let services: Service[];
  try {
    services = JSON.parse(readFileSync(SERVICES, 'utf8')) as Service[];
  } catch {
    return 'none';
  }
  // The script and log folder are taken from a desk already there, so the paths are this computer's own.
  const template = services.find((s) => s.name.startsWith('desk-') && s.command.length >= 2);
  if (!template) return 'none';
  const [shell, script] = template.command;
  const logs = dirname(template.log);
  const godfathers = listAccounts()
    .filter((a) => !isFoundry(a))
    .map((a) => ({ name: GODFATHER + a.id, log: join(logs, `${GODFATHER}${a.id}.log`), command: [shell, script, 'gudfadern', a.id] }));
  const next = [...services.filter((s) => !s.name.startsWith(GODFATHER)), ...godfathers];
  const text = `${JSON.stringify(next, null, 2)}\n`;
  if (text !== readFileSync(SERVICES, 'utf8')) writeFileSync(SERVICES, text);
  return reloadSupervisor() ? 'started' : 'later';
}

/** Only an app that wrote its pid knows SIGUSR2; an older one would stop on it, so it is left alone. */
function reloadSupervisor(): boolean {
  try {
    const pid = Number(readFileSync(SUPERVISOR, 'utf8').trim());
    if (!Number.isInteger(pid) || pid <= 1) return false;
    // A pid left from before a reboot can belong to anything now.
    const cmd = execFileSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8' });
    if (!cmd.includes('--supervise')) return false;
    process.kill(pid, 'SIGUSR2');
    return true;
  } catch {
    return false;
  }
}
