import { accountEnv } from './accounts.ts';
import { hostOf } from './scan.ts';
import { execFile, execFileSync } from './proc.ts';
import { promisify } from 'node:util';
import { submitTask } from './actions.ts';
import { startAgent } from './agent.ts';
import { bus } from './bus.ts';
import { addEvent, getMark, getSubtask, listMarks, setMark } from './db.ts';
import { getTeam, loadTeams, type Team } from './roles.ts';
import { addComment, createWorkItem, getWorkItem, getWorkItems, htmlToText, listComments, queryIds, textToHtml, updateWorkItem, wiqlString } from './boards.ts';

const run = promisify(execFile);

/**
 * Control rooms talk through the team's git host: GitHub issues, or work items
 * in Azure DevOps Boards when the repo lives there. An item labelled (tagged)
 * for this room (handoff.label) becomes a task for the team leader; an item
 * this room opened for a peer wakes the card that asked when the peer comments
 * or closes it. Every comment a room writes carries a marker with its name, so
 * neither answers itself. The check is gh or az on the clock: no tokens until
 * there is something to do.
 */

interface Handoff {
  team: string;
  subtaskId: number;
  direction: 'in' | 'out';
  /** Comments already passed on. */
  seen: number;
  closed: boolean;
}

const scope = (teamId: string) => `handoff:${teamId}`;

function load(teamId: string, issue: number): Handoff | null {
  const v = getMark(scope(teamId), String(issue));
  return v ? (JSON.parse(v) as Handoff) : null;
}

function save(issue: number, h: Handoff) {
  setMark(scope(h.team), String(issue), JSON.stringify(h));
}

function gitRemote(repo: string): string | null {
  try {
    return execFileSync('git', ['remote', 'get-url', 'origin'], { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return null;
  }
}

interface Item {
  id: number;
  title: string;
  /** Plain text, the marker taken out. */
  body: string;
  url: string;
  author: string;
}

/** Where two rooms meet: the same few things on GitHub issues and on Boards work items. */
interface Channel {
  /** "GitHub-issue" or "work item i DevOps Boards", for the agents' text. */
  noun: string;
  open(team: Team, label: string, peer: string, title: string, body: string): Promise<{ id: number; url: string }>;
  comment(team: Team, id: number, text: string): Promise<void>;
  close(team: Team, id: number): Promise<void>;
  /** Open items for this room's label. */
  inbox(team: Team): Promise<Item[]>;
  /** Comments not written by this room, oldest first, and whether the item is closed. */
  thread(team: Team, id: number): Promise<{ closed: boolean; theirs: string[] }>;
}

const ghMarker = (name: string) => `<!-- kontrollrum:${name} -->`;
const unmark = (s: string) => s.replace(/<!-- kontrollrum:[^>]*-->/g, '').trim();

async function gh(team: Team, args: string[]): Promise<string> {
  // As the team's account.
  const { stdout } = await run('gh', args, { cwd: team.repo, env: accountEnv(team.account), maxBuffer: 8 * 1024 * 1024 });
  return stdout;
}

const github: Channel = {
  noun: 'GitHub-issue',
  async open(team, label, peer, title, body) {
    await gh(team, ['label', 'create', label, '--color', '7c3aed', '--description', `Till ${peer}s kontrollrum`, '--force']);
    const url = (await gh(team, ['issue', 'create', '--title', title, '--label', label, '--body', `${body}\n\n${ghMarker(team.handoff!.name)}`])).trim();
    return { id: Number(/\/issues\/(\d+)/.exec(url)?.[1]), url };
  },
  async comment(team, id, text) {
    await gh(team, ['issue', 'comment', String(id), '--body', `${text}\n\n${ghMarker(team.handoff!.name)}`]);
  },
  async close(team, id) {
    await gh(team, ['issue', 'close', String(id)]);
  },
  async inbox(team) {
    const open = JSON.parse(await gh(team, ['issue', 'list', '--label', team.handoff!.label, '--state', 'open', '--json', 'number,title,body,url,author', '--limit', '30'])) as {
      number: number;
      title: string;
      body: string;
      url: string;
      author: { login: string };
    }[];
    return open.map((i) => ({ id: i.number, title: i.title, body: unmark(i.body), url: i.url, author: i.author.login }));
  },
  async thread(team, id) {
    const view = JSON.parse(await gh(team, ['issue', 'view', String(id), '--json', 'state,comments'])) as { state: string; comments: { body: string }[] };
    const mine = ghMarker(team.handoff!.name);
    return { closed: view.state === 'CLOSED', theirs: view.comments.filter((c) => !c.body.includes(mine)).map((c) => unmark(c.body)) };
  },
};

/**
 * Boards strips HTML comments, so the marker is an empty span with a data
 * attribute, which it keeps (without the quotes).
 */
const boardsMarker = (name: string) => `<span data-kontrollrum="${textToHtml(name)}"></span>`;
const hasBoardsMarker = (html: string, name: string) => new RegExp(`data-kontrollrum="?${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:"|[\\s>])`).test(html);
const target = (team: Team) => ({ repo: team.repo, who: { account: team.account, azureConfigDir: team.azureConfigDir } });
/** An Issue in Agile-based processes: Active or Closed. */
const BOARDS_TYPE = 'Issue';

const boards: Channel = {
  noun: 'work item i DevOps Boards',
  async open(team, label, _peer, title, body) {
    const item = await createWorkItem(target(team), BOARDS_TYPE, {
      'System.Title': title,
      'System.Tags': label,
      'System.Description': `${textToHtml(body)}${boardsMarker(team.handoff!.name)}`,
    });
    return { id: item.id, url: item.url };
  },
  async comment(team, id, text) {
    await addComment(target(team), id, `${textToHtml(text)}${boardsMarker(team.handoff!.name)}`);
  },
  async close(team, id) {
    await updateWorkItem(target(team), id, { 'System.State': 'Closed' });
  },
  async inbox(team) {
    const t = target(team);
    const ids = await queryIds(
      t,
      `SELECT [System.Id] FROM WorkItems WHERE [System.TeamProject] = @project AND [System.Tags] CONTAINS ${wiqlString(team.handoff!.label)} AND [System.State] NOT IN ('Closed', 'Removed', 'Resolved', 'Done') ORDER BY [System.Id]`,
      30,
    );
    // Tags match by prefix too (kontrollrum:anna in kontrollrum:annalena): only the exact tag counts.
    const items = (await getWorkItems(t, ids)).filter((w) => w.tags.some((x) => x.toLowerCase() === team.handoff!.label.toLowerCase()));
    return items.map((w) => ({ id: w.id, title: w.title, body: htmlToText(w.description), url: w.url, author: w.createdBy }));
  },
  async thread(team, id) {
    const t = target(team);
    const [item, comments] = await Promise.all([getWorkItem(t, id), listComments(t, id)]);
    const theirs = comments.filter((c) => !hasBoardsMarker(c.text, team.handoff!.name)).map((c) => htmlToText(c.text));
    return { closed: ['Closed', 'Removed', 'Resolved', 'Done'].includes(item.state), theirs };
  },
};

/** By host; exported for checking against a real host by hand. */
export const CHANNELS = { github, boards };

function channelOf(team: Team): Channel | null {
  const host = hostOf(gitRemote(team.repo));
  return host === 'github' ? github : host === 'azure' ? boards : null;
}

/** Opens an issue (or work item) for a peer room. The card that asked is woken when they answer. */
export async function askPeer(teamId: string, subtaskId: number, peer: string, title: string, body: string): Promise<string> {
  const team = getTeam(teamId);
  const cfg = team?.handoff;
  if (!team || !cfg) throw new Error('teamet har ingen handoff i team.local.json');
  const ch = channelOf(team);
  if (!ch) throw new Error('repot ligger varken på GitHub eller i Azure DevOps');
  const label = cfg.peers[peer];
  if (!label) throw new Error(`okänd mottagare ${peer}. Finns: ${Object.keys(cfg.peers).join(', ') || 'inga'}`);
  const { id, url } = await ch.open(team, label, peer, title, `${body}\n\n— ${cfg.name}s kontrollrum, kort #${subtaskId}`);
  save(id, { team: team.id, subtaskId, direction: 'out', seen: 0, closed: false });
  return url;
}

/** A comment on an issue (or work item) this room is part of, from the card working on it. */
export async function replyPeer(teamId: string, issue: number, text: string, close: boolean) {
  const team = getTeam(teamId);
  if (!team?.handoff) throw new Error('teamet har ingen handoff i team.local.json');
  const ch = channelOf(team);
  if (!ch) throw new Error('repot ligger varken på GitHub eller i Azure DevOps');
  await ch.comment(team, issue, text);
  if (close) await ch.close(team, issue);
  const h = load(team.id, issue);
  if (h) save(issue, { ...h, seen: h.seen + 1, closed: close || h.closed });
}

const wake = (subtaskId: number, text: string) => {
  bus.emit({ type: 'event', event: addEvent(subtaskId, 'status', text.split('\n')[0]) });
  void startAgent(subtaskId, text, { wake: true }).catch(() => undefined);
};

async function checkTeam(team: Team, ch: Channel) {
  // New items for this room.
  for (const i of await ch.inbox(team)) {
    if (load(team.id, i.id)) continue;
    const text = `${i.title}

Från ett annat kontrollrum, via ${ch.noun} #${i.id} (${i.url}, öppnad av ${i.author}):

${i.body}

Svara och ställ följdfrågor med reply_peer på issue ${i.id}. När det är klart: report done, så skrivs din summary som svar och ${ch.noun === github.noun ? 'issuen' : 'work itemet'} stängs.`;
    const { subtask } = submitTask(team.id, text);
    save(i.id, { team: team.id, subtaskId: subtask.id, direction: 'in', seen: 0, closed: false });
    await ch.comment(team, i.id, `Mottaget. Ligger hos teamleadern som kort #${subtask.id}.`).catch(() => undefined);
  }

  // Items already handed over: answers to pass on, finished work to report back.
  for (const { key, value } of listMarks(scope(team.id))) {
    if (!value) continue;
    const issue = Number(key);
    const h = JSON.parse(value) as Handoff;
    if (h.closed) continue;
    const card = getSubtask(h.subtaskId);
    if (h.direction === 'in' && card?.status === 'done') {
      await ch.comment(team, issue, card.summary ?? 'Klart.');
      await ch.close(team, issue);
      save(issue, { ...h, closed: true });
      continue;
    }
    const { closed, theirs } = await ch.thread(team, issue);
    const unseen = theirs.slice(h.seen);
    if (unseen.length) wake(h.subtaskId, `[Kontrollrummet] Nytt svar på ${ch.noun} #${issue}:\n\n${unseen.join('\n\n---\n\n')}`);
    if (closed && h.direction === 'out' && !unseen.length) wake(h.subtaskId, `[Kontrollrummet] ${ch.noun} #${issue} är stängd av mottagaren.`);
    save(issue, { ...h, seen: theirs.length, closed });
  }
}

export function startHandoff() {
  const round = () => {
    for (const team of loadTeams()) {
      const ch = team.handoff ? channelOf(team) : null;
      if (ch) void checkTeam(team, ch).catch((err) => console.warn(`[handoff] ${team.id}: ${(err as Error).message}`));
    }
  };
  setTimeout(round, 20_000);
  setInterval(round, 3 * 60_000);
}
