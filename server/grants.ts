import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DATA_DIR } from './config.ts';
import { NEVER } from './claude-run.ts';

/**
 * What the owner has allowed a card after Claude Code said no on its own: a
 * hard rule (NEVER) or auto mode's classifier. Neither asks the permission
 * prompt tool, so without this the agent just stops with "denied" and the
 * owner has no button to say yes. A grant lives on the card and applies from
 * its next turn: the command is allowed outright, and a NEVER rule it hit is
 * left out for that card.
 */
export interface Grant {
  tool: string;
  /** The Bash command, or the tool input as JSON for other tools. */
  what: string;
  /** The NEVER rules this grant lifts for the card. */
  lifts: string[];
  at: string;
}

const FILE = join(DATA_DIR, 'grants.json');

function load(): Record<string, Grant[]> {
  try {
    return existsSync(FILE) ? (JSON.parse(readFileSync(FILE, 'utf8')) as Record<string, Grant[]>) : {};
  } catch {
    return {};
  }
}

const grants = load();

export const grantsFor = (subtaskId: number): Grant[] => grants[subtaskId] ?? [];

export function addGrant(subtaskId: number, tool: string, what: string): Grant {
  const grant: Grant = { tool, what, lifts: tool === 'Bash' ? neverRulesHit(what) : [], at: new Date().toISOString() };
  grants[subtaskId] = [...grantsFor(subtaskId).filter((g) => !(g.tool === grant.tool && g.what === grant.what)), grant];
  writeFileSync(FILE, JSON.stringify(grants, null, 2));
  return grant;
}

/** The NEVER rules a card still has: all of them minus what the owner lifted. */
export function neverFor(subtaskId: number): string[] {
  const lifted = new Set(grantsFor(subtaskId).flatMap((g) => g.lifts));
  return NEVER.filter((r) => !lifted.has(r));
}

/** Allow rules for the card's granted commands, for --allowedTools. */
export function allowedFor(subtaskId: number): string[] {
  return grantsFor(subtaskId).map((g) => (g.tool === 'Bash' ? `Bash(${g.what})` : g.tool));
}

/**
 * What runs in front of the real command and that Claude Code looks through
 * when it reads deny rules: VAR=x, env, timeout, nice, nohup, time, command.
 * Without this a grant for `env -u X az …` would not lift the rule Claude Code
 * still applies, and the owner's yes would end in a no again.
 */
interface Wrapper {
  /** Options whose argument is the next word, unless attached (-uX, --unset=X). */
  valued?: string[];
  /** Words of its own before the command (timeout's duration). */
  operands?: number;
  /** Short options that only look the command up, so nothing runs. */
  lookup?: RegExp;
}

const WRAPPERS: Record<string, Wrapper> = {
  env: { valued: ['-u', '--unset', '-C', '--chdir', '-P'] },
  timeout: { valued: ['-s', '--signal', '-k', '--kill-after'], operands: 1 },
  nice: { valued: ['-n', '--adjustment'] },
  nohup: {},
  time: { valued: ['-o', '--output', '-f', '--format'] },
  command: { lookup: /[vV]/ },
};

/** One shell word, quotes and escapes included, and the space after it. */
const WORD = /^((?:"(?:\\.|[^"\\])*"|'[^']*'|\\.|[^\s"'\\])+)\s*/;
const ASSIGNMENT = /^\w+=/;

/** Whether the option's argument is the word after it. In a cluster (-iu X) the first valued letter decides. */
function takesNext(option: string, valued: string[]): boolean {
  if (option.startsWith('--')) return valued.includes(option);
  const letters = option.slice(1).split('');
  const at = letters.findIndex((l) => valued.includes(`-${l}`));
  return at >= 0 && at === letters.length - 1;
}

/** The part without the assignments and wrappers in front of its command. */
function unwrap(part: string): string {
  let rest = part.trim();
  const peek = () => WORD.exec(rest)?.[1];
  const take = () => {
    rest = rest.slice(WORD.exec(rest)?.[0].length ?? 0);
  };
  for (let word = peek(); word !== undefined; word = peek()) {
    if (ASSIGNMENT.test(word)) {
      take();
      continue;
    }
    if (!Object.hasOwn(WRAPPERS, word)) break;
    const { valued = [], operands = 0, lookup } = WRAPPERS[word];
    const whole = rest;
    take();
    for (let option = peek(); option?.startsWith('-'); option = peek()) {
      take();
      if (option === '--') break;
      if (lookup && !option.startsWith('--') && lookup.test(option)) return whole;
      if (takesNext(option, valued)) take();
    }
    for (let i = 0; i < operands; i++) take();
  }
  return rest;
}

/** A Bash rule's glob as a regex. A trailing " *" also takes the bare command, as in Claude Code. */
function globToRegExp(glob: string): RegExp {
  const esc = (s: string) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
  const tail = glob.endsWith(' *');
  const body = (tail ? glob.slice(0, -2) : glob).split('*').map(esc).join('.*');
  return new RegExp(`^${body}${tail ? '(?: .*)?' : ''}$`, 's');
}

/** The NEVER rules a command hits, matched per part like Claude Code does (a && b; c | d). */
export function neverRulesHit(command: string): string[] {
  const parts = command
    .split(/&&|\|\||;|\||\n/)
    .map(unwrap)
    .filter(Boolean);
  return NEVER.filter((rule) => {
    const glob = /^Bash\((.*)\)$/.exec(rule)?.[1];
    if (!glob) return false;
    const re = globToRegExp(glob);
    return parts.some((p) => re.test(p));
  });
}

/**
 * Rules in NEVER that were reworded. neverFor() compares the text, so a grant
 * saved with the old one lifts the new one only if its command still hits it:
 * the old `run*` also caught `runs list`, which must not lift the run rule.
 */
const REWORDED: Record<string, string> = { 'Bash(az pipelines run*)': 'Bash(az pipelines run *)' };

// Down here since neverRulesHit needs the constants above.
for (const grant of Object.values(grants).flat()) {
  if (!grant.lifts.some((r) => Object.hasOwn(REWORDED, r))) continue;
  const hit = new Set(neverRulesHit(grant.what));
  grant.lifts = grant.lifts.flatMap((r) => (!Object.hasOwn(REWORDED, r) ? [r] : hit.has(REWORDED[r]) ? [REWORDED[r]] : []));
}
