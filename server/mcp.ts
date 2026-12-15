import { randomBytes, randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { bus, type Approval, type AskQuestion } from './bus.ts';
import { suggestRules } from './permissions.ts';
import { OWNER, OWNERS } from './owner.ts';
import { finishConsultation, progress, startConsultation } from './consultations.ts';
import {
  addEvent,
  addNotice,
  closeNotice,
  listNotices,
  setTaskTitle,
  createSubtask,
  savePlan,
  getSubtask,
  listLedger,
  listSubtasks,
  listTasks,
  updateSubtask,
  type Ask,
  type Login,
  type Subtask,
  type SubtaskStatus,
} from './db.ts';
import { attachImage, generateImage, IMAGE_MODEL, imagesAvailable } from './images.ts';
import { ADVISOR_CAP, API_PROVIDERS, consult, consultantWho, findConsultant, loadConsultants, PROVIDER_LABEL, type ApiProvider } from './consultants.ts';
import { askPeer, replyPeer } from './handoff.ts';
import { freePort } from './strays.ts';
import { doneWithApp, onTellCard, useApp } from './devapps.ts';
import { appendNote, findRole, getTeam, repoFor, who, whoIn, type Role, type RoleKind, type Team } from './roles.ts';
import { sleepVm, vmFor, wakeVm } from './vms.ts';
import { configure, economyEnabled, economyView, isEconomist, record, runSources, saveReport } from './economy.ts';
import { suggestInfra } from './infra.ts';
import { describePr, freshPr } from './pr-status.ts';

/**
 * The control room's own MCP server. Every agent process gets a token for its
 * card; the token is the agent's identity here, so a card can only act as
 * itself and only inside its own team.
 */

const tokens = new Map<string, number>();

export function issueToken(subtaskId: number): string {
  const token = randomBytes(24).toString('hex');
  tokens.set(token, subtaskId);
  return token;
}

export function revokeToken(token: string) {
  tokens.delete(token);
}

// ---------------------------------------------------------------- reports

export interface Report {
  status: 'done' | 'pr-open' | 'needs-you' | 'failed' | 'watching';
  summary: string;
  prUrl?: string;
  ask?: Ask;
}

const reports = new Map<number, Report>();
/** What the agent said with `report` during its turn; read once when the turn ends. */
export function takeReport(subtaskId: number): Report | undefined {
  const r = reports.get(subtaskId);
  reports.delete(subtaskId);
  return r;
}

// ---------------------------------------------------------------- locks

/** Things only one agent can use at a time: a simulator, an emulator, the Windows PC. */
export const RESOURCES = ['ios-simulator', 'android-emulator', 'windows-pc', 'parallels-vm', 'metro-8081'] as const;
const locks = new Map<string, number>();

/** VMs a card woke: they go back to sleep when the card lets go. */
const wokenVms = new Map<string, { teamId: string; subtaskId: number }>();

/** Cards on the same thing as the holder (the same PR), sharing what it runs. */
const sharers = new Map<string, Set<number>>();
/** What the holder uses it for: a branch or a PR. */
const using = new Map<string, string>();
/** Cards waiting their turn, first first, with what they will use it for. */
const queues = new Map<string, { id: number; what: string }[]>();
/** Holders told someone waits: `${resource}|${holder}|${waiter}`. */
const told = new Set<string>();

const sameUse = (a: string, b: string) => Boolean(a && b) && a.trim().toLowerCase() === b.trim().toLowerCase();

interface Shared {
  key: string;
  label: string;
  ports: number[];
}

/** A resource by the name an agent gives: the machine-wide ones, the team's VMs, or the team's own. */
function resourceOf(team: Team, id: string): Shared | null {
  if ((RESOURCES as readonly string[]).includes(id) || vmFor(team, id)) return { key: id, label: id, ports: id === 'metro-8081' ? [8081] : [] };
  const own = team.resources[id];
  return own ? { key: `${team.id}:${id}`, label: own.label, ports: own.ports } : null;
}

/** Lets go of a resource; the next in line gets it, its ports freed, and is woken. */
async function letGo(key: string, id: number) {
  sharers.get(key)?.delete(id);
  if (locks.get(key) !== id) return;
  locks.delete(key);
  const others = [...(sharers.get(key) ?? [])];
  if (others.length) {
    // Someone still uses the same instance: it carries on as the holder.
    locks.set(key, others[0]);
    sharers.get(key)!.delete(others[0]);
    return;
  }
  using.delete(key);
  const queue = (queues.get(key) ?? []).filter((w) => {
    const s = getSubtask(w.id);
    return s && s.status !== 'done' && s.status !== 'failed';
  });
  const next = queue.shift();
  if (!next) {
    queues.delete(key);
    return;
  }
  locks.set(key, next.id);
  using.set(key, next.what);
  // The rest waiting for the same thing share it.
  const along = queue.filter((w) => sameUse(w.what, next.what));
  sharers.set(key, new Set(along.map((w) => w.id)));
  queues.set(key, queue.filter((w) => !along.includes(w)));
  const card = getSubtask(next.id)!;
  const team = getTeam(card.team);
  const shared = team && resourceOf(team, key.includes(':') ? key.split(':')[1] : key);
  const freed = shared?.ports.length ? (await Promise.all(shared.ports.map((p) => freePort(p, card)))).join(' ') : '';
  const label = shared?.label ?? key;
  for (const w of [next, ...along]) {
    addEvent(w.id, 'system', `${label} är ledig från kort #${id}.`);
    void messageCard(
      w.id,
      `${label} är din nu: kort #${id} är klart med den.${freed ? ` ${freed}` : ''}${w !== next ? ` Kort #${next.id} kör samma sak (${next.what}); använd dess instans.` : ''} Fortsätt testet.`,
    );
  }
}

export function releaseLocks(subtaskId: number) {
  for (const [resource, holder] of [...locks]) if (holder === subtaskId) void letGo(resource, subtaskId).catch(() => undefined);
  for (const [resource, set] of sharers) if (set.has(subtaskId)) void letGo(resource, subtaskId).catch(() => undefined);
  for (const [resource, w] of wokenVms) {
    if (w.subtaskId !== subtaskId) continue;
    wokenVms.delete(resource);
    const team = getTeam(w.teamId);
    const vm = team && vmFor(team, resource);
    if (vm) void sleepVm(vm).catch(() => undefined);
  }
}

export const lockHolders = () => Object.fromEntries(locks);

/** Who shares and who waits, per resource, for the board. */
export const lockQueues = () =>
  Object.fromEntries([...new Set([...queues.keys(), ...sharers.keys()])].map((k) => [k, { sharing: [...(sharers.get(k) ?? [])], waiting: (queues.get(k) ?? []).map((w) => w.id) }]));

/** A line for a holder's tool results while others wait: once per waiter. */
function waitingNote(cardId: number): string {
  const notes: string[] = [];
  for (const [key, holder] of locks) {
    if (holder !== cardId) continue;
    for (const w of queues.get(key) ?? []) {
      const mark = `${key}|${cardId}|${w.id}`;
      if (told.has(mark)) continue;
      told.add(mark);
      notes.push(`Kort #${w.id} väntar på ${key}${w.what ? ` för ${w.what}` : ''}. Bli klar med det du gör där, stoppa dina servrar och släpp den med release_resource.`);
    }
  }
  return notes.join('\n');
}

/** A deploy job takes a resource too, so no card grabs the VM mid-build. Holder -1 is "a deploy". */
export function lockForDeploy(resource: string): number | null {
  const holder = locks.get(resource);
  if (holder !== undefined && holder !== -1) return holder;
  locks.set(resource, -1);
  return null;
}

export function unlockDeploy(resource: string) {
  if (locks.get(resource) === -1) locks.delete(resource);
}

// ---------------------------------------------------------------- approvals

/** The owner's answer; answers only for AskUserQuestion, keyed by question text. */
export interface Decision {
  allow: boolean;
  reason?: string;
  answers?: Record<string, string>;
}

const pending = new Map<string, { approval: Approval; resolve: (d: Decision) => void }>();

export const listApprovals = () => [...pending.values()].map((p) => p.approval);

export function decideApproval(id: string, allow: boolean, reason?: string, answers?: Record<string, string>) {
  const p = pending.get(id);
  if (!p) return false;
  pending.delete(id);
  p.resolve({ allow, reason, ...(allow && answers ? { answers } : {}) });
  bus.emit({ type: 'approval-done', id });
  return true;
}

/** An approval stays for hours: a no after half an hour made agents skip the test and open the PR. */
const APPROVAL_TIMEOUT = 4 * 60 * 60 * 1000;
const NO_ANSWER = 'Ingen svarade än.';

function askApproval(subtask: Subtask, tool: string, input: unknown): Promise<Decision> {
  const asked = requestApproval({ subtaskId: subtask.id, team: subtask.team }, tool, input);
  bus.emit({ type: 'event', event: addEvent(subtask.id, 'status', `Väntar på ditt godkännande: ${tool} ${asked.approval.summary.slice(0, 200)}`) });
  return asked.answer;
}

/** Asks the owner on the board; a card or a Gudfadern conversation. */
export function requestApproval(
  owner: { subtaskId: number | null; conversationId?: number; team: string },
  tool: string,
  input: unknown,
  denied?: string,
): { approval: Approval; answer: Promise<Decision> } {
  const questions = tool === 'AskUserQuestion' ? askedQuestions(input) : undefined;
  const detail = questions
    ? questions.map((q) => q.question).join('\n')
    :
    input && typeof input === 'object'
      ? String((input as Record<string, unknown>).command ?? (input as Record<string, unknown>).file_path ?? JSON.stringify(input))
      : String(input);
  const approval: Approval = {
    id: randomUUID(),
    ...owner,
    tool,
    summary: detail.slice(0, 600),
    ...(tool === 'Bash' ? { suggestedRules: suggestRules(detail) } : {}),
    at: new Date().toISOString(),
    ...(denied ? { denied } : {}),
    ...(questions ? { questions } : {}),
  };
  const answer = new Promise<Decision>((resolve) => {
    // Nothing waits on a denial, so it stays until the owner has seen it.
    const timer = denied ? undefined : setTimeout(() => decideApproval(approval.id, false, NO_ANSWER), APPROVAL_TIMEOUT);
    pending.set(approval.id, {
      approval,
      resolve: (d) => {
        clearTimeout(timer);
        resolve(d);
      },
    });
    bus.emit({ type: 'approval', approval });
  });
  return { approval, answer };
}

/** The questions of an AskUserQuestion call, or undefined if the input is not shaped like one. */
function askedQuestions(input: unknown): AskQuestion[] | undefined {
  const qs = (input as { questions?: unknown } | null)?.questions;
  if (!Array.isArray(qs) || !qs.length) return undefined;
  return qs.map((q: any) => ({
    question: String(q?.question ?? ''),
    ...(q?.header ? { header: String(q.header) } : {}),
    multiSelect: q?.multiSelect === true,
    options: Array.isArray(q?.options) ? q.options.map((o: any) => ({ label: String(o?.label ?? ''), ...(o?.description ? { description: String(o.description) } : {}) })) : [],
  }));
}

/** What Claude Code runs after a yes: the input as asked, with the owner's answers to AskUserQuestion. */
export const allowedInput = (input: unknown, answers?: Record<string, string>) =>
  answers ? { ...(input as Record<string, unknown>), answers } : input;

/**
 * Claude Code said no to a card on its own, without asking: a NEVER rule or auto
 * mode's classifier. Put it before the owner like an approval; a yes is kept on
 * the card (grants.ts) and the agent is told to run it again, which starts its
 * next turn with the command allowed. The same command denied again while the
 * first is still open is not asked twice.
 */
export function reportDenial(subtask: Subtask, tool: string, input: unknown, reason: string, onAllow: (what: string) => void) {
  const what = tool === 'Bash' && input && typeof input === 'object' ? String((input as Record<string, unknown>).command ?? '') : JSON.stringify(input);
  const open = [...pending.values()].some((p) => p.approval.subtaskId === subtask.id && p.approval.denied && p.approval.tool === tool && p.approval.summary === what.slice(0, 600));
  if (open) return;
  const { answer } = requestApproval({ subtaskId: subtask.id, team: subtask.team }, tool, tool === 'Bash' ? { command: what } : input, reason);
  bus.emit({ type: 'event', event: addEvent(subtask.id, 'status', `Nekades: ${tool} ${what.slice(0, 200)}. ${OWNER} kan tillåta det i Kräver beslut.`) });
  void answer.then(({ allow }) => {
    if (allow) onAllow(what);
  });
}

/**
 * A lead that watches says what is left, step by step. A step an agent is to do
 * now must name the card that does it, a card of this project that is not closed
 * (or done, for a step already done): a plan that says "the jurist writes the line
 * after the test" with no card for it waits forever. A later step (later: true)
 * has no card yet: the lead starts it when the steps before it are merged.
 * Returns the plan as text for the card's summary; throws with every step that
 * is missing its card.
 */
function checkPlan(raw: unknown, ctx: Ctx): string {
  const steps = Array.isArray(raw) ? raw.filter((s) => s && typeof s === 'object' && String((s as Record<string, unknown>).step ?? '').trim()) : [];
  if (!steps.length)
    throw new Error(`skicka med plan: stegen som återstår, i ordning, med vem som gör varje steg (agent med kortets nummer, owner eller person)`);
  const cards = listSubtasks().filter((c) => c.team === ctx.team.id);
  const missing: string[] = [];
  const lines = steps.map((raw, i) => {
    const s = raw as Record<string, unknown>;
    const step = String(s.step).trim();
    const by = String(s.by ?? '');
    if (s.later === true && !s.card) return `${i + 1}. ${step} (senare)`;
    if (by !== 'agent') return `${i + 1}. ${step} (${by === 'owner' ? OWNER : 'person'})`;
    const card = cards.find((c) => c.id === Number(s.card));
    if (!card) missing.push(`"${step}"`);
    else if (card.status === 'failed') missing.push(`"${step}" (kort #${card.id} gick inte; skapa ett nytt)`);
    return `${i + 1}. ${step} (#${s.card ?? '?'})`;
  });
  if (missing.length)
    throw new Error(
      `${missing.length === 1 ? 'Ett steg' : `${missing.length} steg`} som en agent ska göra saknar kort: ${missing.join(', ')}. Är det steget som pågår nu: skapa kortet med create_subtask och rapportera igen med kortnumret. Ska det göras först när stegen före är klara: sätt later: true på det, så startar du det när de är mergade.`,
    );
  return `\n\nPlan:\n${lines.join('\n')}`;
}

/** Card and consultant pairs the owner has said yes to, for consent once per card. */
const consented = new Set<string>();
const advised = new Map<string, number>();

// ---------------------------------------------------------------- tools

interface Ctx {
  subtask: Subtask;
  team: Team;
  role: Role;
}

interface Tool {
  name: string;
  description: string;
  kinds: RoleKind[] | 'all';
  /** Narrows it further to roles that pass, such as the economist. */
  only?: (role: Role, team: Team) => boolean;
  inputSchema: Record<string, unknown>;
  run: (args: Record<string, any>, ctx: Ctx) => Promise<string> | string;
}

let onBoardChange = () => {};
/** The scheduler hears about new cards an agent made, so they start without waiting. */
export function onCardsCreated(listener: () => void) {
  onBoardChange = listener;
}

let messageCard: (id: number, text: string) => Promise<void> = async () => {};
/** How a lead's reply reaches another card's agent; set by the server, which owns the agents. */
export function onMessageCard(listener: (id: number, text: string) => Promise<void>) {
  messageCard = listener;
  onTellCard(listener);
}


function emitSubtask(s: Subtask) {
  bus.emit({ type: 'subtask', subtask: s });
}

function roster(team: Team): string {
  return team.roles.map((r) => `${r.id} (${who(r)}: ${r.title})`).join('; ');
}

function sameTeamCard(id: unknown, ctx: Ctx): Subtask {
  const s = getSubtask(Number(id));
  if (!s || s.team !== ctx.team.id) throw new Error(`kort ${id} finns inte i ${ctx.team.name}`);
  return s;
}

function newCard(ctx: Ctx, ref: string, brief: string, dependsOn: number[], parentId: number | null, repo?: string | null): Subtask {
  const agent = findRole(ctx.team, ref)?.id;
  if (!agent) throw new Error(`okänd agent "${ref}". Teamet: ${roster(ctx.team)}`);
  for (const d of dependsOn) sameTeamCard(d, ctx);
  // Several repos: a card may name the one it is about; the agent's own is the default.
  if (repo && !ctx.team.repos.some((r) => r.id === repo)) throw new Error(`okänt repo "${repo}". Teamets repon: ${ctx.team.repos.map((r) => r.id).join(', ')}`);
  const s = createSubtask({ id: ctx.subtask.taskId, team: ctx.team.id }, agent, brief, { dependsOn, parentId, repo: repo || null });
  emitSubtask(s);
  addEvent(s.id, 'system', `Skapat av ${who(ctx.role)} (kort ${ctx.subtask.id}).`);
  onBoardChange();
  return s;
}

/** The lead of a task, if it has one: the card a delegation is reported to. */
function leadOf(taskId: number, team: Team): Subtask | undefined {
  const leads = new Set(team.roles.filter((r) => r.kind === 'lead' || r.kind === 'bug').map((r) => r.id));
  return listSubtasks().find((s) => s.taskId === taskId && leads.has(s.agent));
}

/**
 * Where a card's question goes first: the task's lead, when the card has one
 * that is still working. The lead's own questions, top cards and cards the
 * owner started go straight to the owner.
 */
function routeTo(ctx: Ctx): Subtask | undefined {
  if (ctx.role.kind === 'lead' || ctx.role.kind === 'bug' || ctx.subtask.parentId == null) return undefined;
  const lead = leadOf(ctx.subtask.taskId, ctx.team);
  if (!lead || lead.id === ctx.subtask.id || lead.status === 'done' || lead.status === 'failed') return undefined;
  return lead;
}

/** Cards in one task that do work for the owner at once: one step at a time, as one agent would. */
const MAX_OPEN = 3;
const CLOSED = new Set<SubtaskStatus>(['done', 'failed']);

/**
 * New work waits until the task's open work is merged. Testers do not count:
 * they verify what is open. A card for a PR that is already open (pr) is part
 * of the work in progress and always goes.
 */
function checkCap(ctx: Ctx, agent: string, pr: unknown) {
  if (pr != null && String(pr).trim()) return;
  const tester = ctx.team.roles.find((r) => r.kind === 'tester')?.id;
  if (findRole(ctx.team, agent)?.id === tester) return;
  const leads = new Set(ctx.team.roles.filter((r) => r.kind === 'lead' || r.kind === 'bug').map((r) => r.id));
  const open = listSubtasks().filter(
    (c) => c.taskId === ctx.subtask.taskId && c.team === ctx.team.id && !CLOSED.has(c.status) && c.agent !== tester && !leads.has(c.agent) && c.id !== ctx.subtask.id,
  );
  if (open.length < MAX_OPEN) return;
  throw new Error(
    `Uppgiften har redan ${open.length} kort i arbete (${open.map((c) => `#${c.id} ${c.status}`).join(', ')}). Gör klart det steget först: PR:erna testade och mergade, frågorna besvarade. Lägg det nya som ett senare steg i planen (later: true). Gäller kortet en PR som redan är öppen, ange pr med dess nummer.`,
  );
}

/**
 * One card per role in a task: the owner answers one colleague, not several clones of it.
 * New work for a role that already has an open card in the task goes to that card;
 * a big piece of work is split with subagents inside the card, not into more cards.
 * Testers and the leads are not counted. Returns the reply when the work went to a card.
 */
async function toOpenCard(ctx: Ctx, agent: string, brief: string, dependsOn: number[] = []): Promise<string | null> {
  const role = findRole(ctx.team, agent);
  if (!role || role.kind === 'tester' || role.kind === 'lead' || role.kind === 'bug') return null;
  if (role.id === ctx.role.id) {
    throw new Error(`Du är själv ${who(role)} i den här uppgiften: gör det i ditt eget kort. Är det stort, dela upp det med subagenter (Agent) i stället för fler kort.`);
  }
  const same = listSubtasks().find((c) => c.taskId === ctx.subtask.taskId && c.team === ctx.team.id && c.agent === role.id && !CLOSED.has(c.status) && c.id !== ctx.subtask.id);
  if (!same) return null;
  const wait = dependsOn.length ? `\n\nBörja inte på det här förrän ${dependsOn.map((d) => `#${d}`).join(', ')} är klara.` : '';
  const text = `${brief}${wait}`;
  if (same.status === 'queued' && !same.sessionId) {
    emitSubtask(updateSubtask(same.id, { brief: `${same.brief}\n\n---\n\n${text}` }));
  } else {
    await messageCard(same.id, `[${who(ctx.role)}, kort ${ctx.subtask.id}] Mer i samma uppgift. Gör det i det här kortet; är det stort, dela upp det med subagenter (Agent).\n\n${text}`);
  }
  addEvent(same.id, 'system', `Mer arbete från ${who(ctx.role)} (kort ${ctx.subtask.id}) i stället för ett kort till.`);
  return `${who(role)} har redan kort #${same.id} i uppgiften, så det fick det här i stället för ett nytt kort. Ett kort per roll och uppgift: ${OWNER} svarar en medarbetare, inte flera.`;
}

function describe(s: Subtask): string {
  const parts = [`#${s.id} ${whoIn(s.team, s.agent)} [${s.status}]`, s.brief.split('\n')[0].slice(0, 140)];
  if (s.dependsOn.length) parts.push(`väntar på ${s.dependsOn.map((d) => `#${d}`).join(', ')}`);
  if (s.prUrl) parts.push(s.prUrl);
  // Where the PR stands now, from the host: not what anyone remembers from earlier.
  if (s.prUrl && s.status !== 'done' && s.status !== 'failed') parts.push(describePr(s.prUrl));
  if (s.note) parts.push(`notis: ${s.note.slice(0, 200)}`);
  return parts.join(' · ');
}

/** A login from report, with only fixes the card's button can run. */
function loginOf(raw: unknown): Login | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const what = typeof r.what === 'string' ? r.what.trim() : '';
  if (!what) return null;
  const fix = typeof r.fix === 'string' && /^(login-claude|login-foundry|login-host:(github|azure)|azure-profile|azure-portal|infra:[\w-]+|mcp-[\w.-]+|key:control-room-[\w.-]+)$/.test(r.fix.trim()) ? r.fix.trim() : undefined;
  const url = typeof r.url === 'string' && /^https:\/\//.test(r.url.trim()) ? r.url.trim() : undefined;
  return { what, ...(fix ? { fix } : {}), ...(url ? { url } : {}) };
}

/** Roles that run things themselves; the lead and the architect only plan and hand out, and do not get these tools. */
const HANDS_ON: RoleKind[] = ['app', 'tester', 'designer', 'bug'];

const TOOLS: Tool[] = [
  {
    name: 'report',
    kinds: 'all',
    description:
      `Säg hur ditt kort slutar, precis innan du avslutar turen. status: "pr-open" (PR öppen, ange pr_url), "done" (klart utan PR), "needs-you" (bara när du behöver ett beslut eller något av ${OWNER} som du inte kan ordna själv; inte för att berätta att du är klar eller väntar), "failed" (går inte), eller "watching" (du har kort ute, t.ex. en designfråga hos designern, och väntar på dem; du väcks när de är klara). Vid needs-you: question = frågan i en eller två meningar; options = 2–4 korta alternativ när det finns några att välja mellan (${OWNER} klickar ett eller skriver eget); unblock = om det gäller ett test du inte kunde göra: exakt vad du behöver för att göra det själv (en inloggning, en enhet, en fil, en miljö); login = när du stoppar för att något är utloggat eller en inloggning gått ut (gh, az, en MCP-server, App Store Connect, en webbsida): vad som är utloggat, så får ${OWNER} en knapp som loggar in igen.`,
    inputSchema: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: ['pr-open', 'done', 'needs-you', 'failed', 'watching'] },
        summary: { type: 'string', description: 'Ett par meningar på svenska.' },
        pr_url: { type: 'string' },
        question: { type: 'string', description: `Vid needs-you: frågan till ${OWNER}.` },
        options: { type: 'array', items: { type: 'string' }, description: 'Vid needs-you: 2–4 korta alternativ.' },
        unblock: { type: 'string', description: 'Vid needs-you för ett test: vad du behöver för att testa själv.' },
        plan: {
          type: 'array',
          description: `Teamleader som bevakar (watching): stegen som återstår, i ordning. by: "agent" (en agent i teamet gör det), "owner" (${OWNER}) eller "person" (någon annan, t.ex. en granskare). Ett agentsteg i det steg som pågår nu har card: kortet som gör det. Ett steg som väntar på att stegen före ska bli klara har later: true och inget kort än; du skapar kortet när det är dess tur.`,
          items: {
            type: 'object',
            properties: {
              step: { type: 'string', description: 'Vad som ska göras, en rad.' },
              by: { type: 'string', enum: ['agent', 'owner', 'person'] },
              card: { type: 'number', description: 'Kortet som gör steget, när by är agent och steget pågår nu.' },
              later: { type: 'boolean', description: 'Steget görs efter de som pågår nu och har inget kort än.' },
            },
            required: ['step', 'by'],
          },
        },
        login: {
          type: 'object',
          description: 'Vid needs-you för att något är utloggat.',
          properties: {
            what: { type: 'string', description: 'Vad som är utloggat, med konto om du vet det, t.ex. "gh (GitHub) för kontot anna" eller "MCP-servern figma".' },
            fix: {
              type: 'string',
              description:
                'Om det loggas in med ett kommando: "login-host:github" (gh), "login-host:azure" (az), "azure-profile" (projektets az-profil för DevOps), "azure-portal" (projektets az-profil för Azure-portalen), "infra:<post-id>" (en post under Infrastruktur, står i din prompt), "mcp-<server-id>" (en MCP-server), "login-claude" (Claude-kontot), "login-foundry" (Foundry-kontot: nyckel eller az login), "key:control-room-<namn>" (en API-nyckel som saknas: ägaren får en knapp som öppnar en dold prompt och sparar nyckeln i nyckelringen under det namnet; sätt url till sidan där nyckeln skapas).',
            },
            url: { type: 'string', description: 'Annars: sidan där man loggar in i webbläsaren.' },
          },
          required: ['what'],
        },
      },
      required: ['status', 'summary'],
    },
    run: (a, ctx) => {
      // Anyone with cards out may wait on them: an app agent that sent a design question to the designer.
      const open = listSubtasks().some((c) => c.parentId === ctx.subtask.id && c.status !== 'done' && c.status !== 'failed');
      const standing = listTasks().find((t) => t.id === ctx.subtask.taskId)?.title === 'Boarden';
      if (a.status === 'watching' && !open && !standing)
        throw new Error(`du har inga öppna kort att bevaka: rapportera done om arbetet är klart, eller needs-you om något väntar på ${OWNER}`);
      // A lead's plan: every step an agent is to do has a card, or nobody ever does it.
      const plan = ctx.role.kind === 'lead' && a.status === 'watching' && !standing ? checkPlan(a.plan, ctx) : '';
      if (a.status === 'needs-you' && !String(a.question ?? '').trim() && !loginOf(a.login) && !String(a.unblock ?? '').trim())
        throw new Error(`needs-you kräver question: vad ska ${OWNER} besluta eller göra? Behövs inget av ${OWNER}: gör klart och rapportera done, eller vänta in det du väntar på i samma tur`);
      const options = Array.isArray(a.options) ? a.options.map(String).map((o: string) => o.trim()).filter(Boolean).slice(0, 4) : [];
      const ask: Ask | undefined =
        a.status === 'needs-you'
          ? {
              question: String(a.question ?? a.summary).trim(),
              ...(options.length ? { options } : {}),
              ...(a.unblock && String(a.unblock).trim() ? { unblock: String(a.unblock).trim() } : {}),
              ...(loginOf(a.login) ? { login: loginOf(a.login)! } : {}),
            }
          : undefined;
      // A question goes to the task's lead first, so the owner hears it once and from one place.
      const lead = ask && !ask.login ? routeTo(ctx) : undefined;
      if (ask && lead) ask.lead = lead.id;
      reports.set(ctx.subtask.id, { status: a.status, summary: `${String(a.summary)}${plan}`, prUrl: a.pr_url, ask });
      return lead ? `Noterat. Frågan går till ${whoIn(lead.team, lead.agent)} (kort ${lead.id}), som svarar eller tar den vidare till ${OWNER}. Avsluta turen nu.` : 'Noterat. Avsluta turen nu.';
    },
  },
  {
    name: 'create_subtask',
    kinds: ['lead', 'bug', 'tester'],
    description:
      `Skapa ett kort åt en agent i teamet, under samma uppgift. Briefen ska stå på egna ben: agenten ser bara den. depends_on: kort som måste vara klara (status done, alltså PR mergad) innan det här startar. Du blir förälder och väcks när kortet rör sig. En roll har ett kort per uppgift: arbete åt en roll som redan har ett öppet kort i uppgiften går dit i stället för till ett nytt kort, så ge den hela steget i ett kort. Högst ${MAX_OPEN} kort i arbete per uppgift (testare oräknade): nytt arbete väntar tills det som är öppet är mergat, utom kort som rättar en PR som redan är öppen (ange pr).`,
    inputSchema: {
      type: 'object',
      properties: {
        agent: { type: 'string', description: 'Agentens roll-id (backend, ios, web, designer, tester …) eller namn.' },
        brief: { type: 'string' },
        depends_on: { type: 'array', items: { type: 'number' } },
        repo: { type: 'string', description: 'Bara när teamet har flera repon och kortet gäller ett annat än agentens eget: repots id.' },
        pr: { type: 'number', description: 'När kortet rättar en PR som redan är öppen: PR:ens nummer.' },
      },
      required: ['agent', 'brief'],
    },
    run: async (a, ctx) => {
      const merged = await toOpenCard(ctx, String(a.agent), String(a.brief), (a.depends_on ?? []).map(Number));
      if (merged) return merged;
      if (ctx.role.kind !== 'tester') checkCap(ctx, String(a.agent), a.pr);
      // A tester is done when it reports; what it found belongs to the task's lead.
      const parent = ctx.role.kind === 'tester' ? (leadOf(ctx.subtask.taskId, ctx.team)?.id ?? ctx.subtask.id) : ctx.subtask.id;
      const s = newCard(ctx, String(a.agent), String(a.brief), (a.depends_on ?? []).map(Number), parent, a.repo ? String(a.repo) : null);
      return `Kort #${s.id} skapat åt ${whoIn(s.team, s.agent)}${s.dependsOn.length ? `, väntar på ${s.dependsOn.join(', ')}` : ''}.`;
    },
  },
  {
    name: 'delegate',
    kinds: ['app', 'designer', 'architect'],
    description:
      'Lämna över något som hör till en annan agent, t.ex. ett nytt API-fält till backend eller samma ändring på Android. Blir ett eget kort under samma uppgift, eller går till agentens kort om den redan har ett i uppgiften; teamleadern ser det. Gör inte jobbet själv. Arkitekten: be om underlag till planen (skisser, driftkostnad, juridik); du väntar alltid på svaret.',
    inputSchema: {
      type: 'object',
      properties: {
        agent: { type: 'string', description: 'Roll-id eller namn.' },
        brief: { type: 'string', description: 'Vad som behövs och varför, så att agenten klarar sig utan dig.' },
        wait: { type: 'boolean', description: 'true: du väntar på svaret (t.ex. en design att bygga efter). Du blir förälder och väcks när kortet är klart; rapportera watching.' },
        pr: { type: 'number', description: 'När det gäller en PR som redan är öppen: PR:ens nummer.' },
        repo: { type: 'string', description: 'Bara när teamet har flera repon och det gäller ett annat än agentens eget: repots id.' },
      },
      required: ['agent', 'brief'],
    },
    run: async (a, ctx) => {
      const lead = leadOf(ctx.subtask.taskId, ctx.team);
      // The architect asks for input to a plan the owner has not decided on: nothing is built yet, and the answer comes back to the plan.
      const planning = ctx.role.kind === 'architect';
      const brief = planning
        ? `Underlag till en plan som arkitekten tar fram (kort ${ctx.subtask.id}). ${OWNER} har inte bestämt om planen ska genomföras: ta fram det som efterfrågas, men bygg eller ändra inget i produkten. Svara med resultatet i din rapport.\n\n${String(a.brief)}`
        : String(a.brief);
      const wait = Boolean(a.wait) || planning;
      if (!planning) {
        // The architect's questions for a plan are not work on the product: they keep their own card.
        const merged = await toOpenCard(ctx, String(a.agent), brief);
        if (merged) return wait ? `${merged} Du väcks inte av det kortet; ${lead ? `${whoIn(lead.team, lead.agent)} (kort ${lead.id}) följer det` : 'fråga teamleadern om läget'}.` : merged;
        checkCap(ctx, String(a.agent), a.pr);
      }
      const s = newCard(ctx, String(a.agent), brief, [], wait ? ctx.subtask.id : (lead?.id ?? ctx.subtask.id), a.repo ? String(a.repo) : null);
      if (wait) return `Kort #${s.id} skapat åt ${whoIn(s.team, s.agent)}. Rapportera watching nu; du väcks när det är klart.`;
      return `Kort #${s.id} skapat åt ${whoIn(s.team, s.agent)}.${lead ? ` ${whoIn(lead.team, lead.agent)} (kort ${lead.id}) följer det.` : ''}`;
    },
  },
  {
    name: 'request_test',
    kinds: ['app', 'designer'],
    description: 'Be testaren verifiera ditt arbete, t.ex. din PR på simulatorn. Beskriv vad som ska provas och hur det ser ut när det fungerar.',
    inputSchema: {
      type: 'object',
      properties: { what: { type: 'string' }, pr_url: { type: 'string' } },
      required: ['what'],
    },
    run: async (a, ctx) => {
      const tester = ctx.team.roles.find((r) => r.kind === 'tester');
      if (!tester) throw new Error('teamet har ingen testare');
      const brief = `Verifiera kort #${ctx.subtask.id} (${who(ctx.role)})${a.pr_url ? ` – ${a.pr_url}` : ''}.\n\n${a.what}`;
      // One tester card per PR: a new round goes to the card that already knows it.
      const pr = a.pr_url ? String(a.pr_url).trim() : ctx.subtask.prUrl;
      const same = pr
        ? listSubtasks().find((c) => c.team === ctx.team.id && c.agent === tester.id && !CLOSED.has(c.status) && (c.prUrl === pr || c.brief.split('\n')[0].includes(pr)))
        : undefined;
      if (same) {
        if (same.status === 'queued' && !same.sessionId) {
          emitSubtask(updateSubtask(same.id, { brief: `${same.brief}\n\n---\n\n${brief}` }));
        } else {
          await messageCard(same.id, `[${who(ctx.role)}, kort ${ctx.subtask.id}] Ny testrunda på samma PR.\n\n${brief}`);
        }
        addEvent(same.id, 'system', `Ny testbegäran från ${who(ctx.role)} (kort ${ctx.subtask.id}).`);
        return `Testkort #${same.id} finns redan för PR:en och har fått din begäran. Du får svaret som ett meddelande.`;
      }
      // The tester checks out the PR in the repo it was made in.
      const s = newCard(ctx, tester.id, brief, [], ctx.subtask.id, ctx.team.repos.length > 1 ? repoFor(ctx.team, ctx.role, ctx.subtask).id : null);
      return `Testkort #${s.id} skapat. Du får svaret som ett meddelande.`;
    },
  },
  {
    name: 'ask_peer',
    kinds: ['lead', 'architect'],
    description:
      'Fråga eller lämna något till ett annat kontrollrum (en kollegas, med eget namn i handoff) via en GitHub-issue i repot, eller ett work item (Issue) i Azure DevOps Boards när repot ligger där. Använd det för det som kräver den andra personens beslut, kod eller miljö, inte för sådant teamet kan själv. Rapportera sedan watching; du väcks när de svarar eller stänger issuen eller work itemet.',
    inputSchema: {
      type: 'object',
      properties: {
        peer: { type: 'string', description: 'Mottagarens namn, som det står i handoff.peers.' },
        title: { type: 'string' },
        body: { type: 'string', description: 'Vad som behövs och varför, så att mottagaren klarar sig utan följdfrågor.' },
      },
      required: ['peer', 'title', 'body'],
    },
    run: async (a, ctx) => `Skapad: ${await askPeer(ctx.team.id, ctx.subtask.id, String(a.peer), String(a.title), String(a.body))}. Rapportera watching.`,
  },
  {
    name: 'reply_peer',
    kinds: ['lead', 'architect'],
    description: 'Svara på en GitHub-issue eller ett work item i DevOps Boards från eller till ett annat kontrollrum. issue är numret (work itemets id i Boards). close: true stänger den.',
    inputSchema: {
      type: 'object',
      properties: { issue: { type: 'number' }, text: { type: 'string' }, close: { type: 'boolean' } },
      required: ['issue', 'text'],
    },
    run: async (a, ctx) => {
      await replyPeer(ctx.team.id, Number(a.issue), String(a.text), Boolean(a.close));
      return a.close ? 'Svarat och stängd.' : 'Svarat.';
    },
  },
  {
    name: 'list_board',
    kinds: ['lead', 'bug'],
    description:
      'Teamets board: alla kort som inte är klara, plus de senast klara. Varje öppen PR har sitt PR-läge från GitHub eller Azure DevOps (utkast, konflikter, granskning, olösta trådar, CI) och när det kollades. Använd det för att se läget innan du planerar, följer upp eller uttalar dig om en PR.',
    inputSchema: { type: 'object', properties: { include_done: { type: 'boolean' } } },
    run: async (a, ctx) => {
      const mine = () => listSubtasks().filter((s) => s.team === ctx.team.id);
      // The watcher reads every open PR each minute; only one it has missed is asked again here.
      const open = [...new Set(mine().filter((s) => s.prUrl && s.status !== 'done' && s.status !== 'failed').map((s) => s.prUrl!))];
      await Promise.all(open.map((url) => freshPr(url, 3 * 60_000)));
      // Read after the refresh: settling a PR can have moved its card to done.
      const cards = mine().filter((s) => a.include_done || s.status !== 'done');
      const tasks = new Map(listTasks().map((t) => [t.id, t]));
      if (!cards.length) return 'Boarden är tom.';
      const byTask = new Map<number, Subtask[]>();
      for (const c of cards) byTask.set(c.taskId, [...(byTask.get(c.taskId) ?? []), c]);
      return [...byTask]
        .map(([id, cs]) => `Uppgift ${id}: ${tasks.get(id)?.title ?? ''}\n${cs.map((c) => `  ${describe(c)}`).join('\n')}`)
        .join('\n\n');
    },
  },
  {
    name: 'get_subtask',
    kinds: 'all',
    description: 'Läs ett kort i teamet: brief, status, PR och senaste rapport. Har kortet en öppen PR hämtas dess läge från GitHub eller Azure DevOps just då.',
    inputSchema: { type: 'object', properties: { id: { type: 'number' } }, required: ['id'] },
    run: async (a, ctx) => {
      let s = sameTeamCard(a.id, ctx);
      if (s.prUrl && s.status !== 'done' && s.status !== 'failed') {
        await freshPr(s.prUrl);
        // Settling the PR can have changed the card: show it as it is now.
        s = sameTeamCard(a.id, ctx);
      }
      return `${describe(s)}\n\nBrief:\n${s.brief}${s.summary ? `\n\nSenaste svar:\n${s.summary}` : ''}`;
    },
  },
  {
    name: 'update_subtask',
    kinds: ['lead'],
    description:
      'Styr ett kort: ge det till en annan agent (reassign), ändra beroenden, skriv en notis, eller sätt status queued (kör igen), done eller failed. Ett kort som arbetar just nu kan bara få notis.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'number' },
        reassign: { type: 'string', description: 'Roll-id eller namn.' },
        depends_on: { type: 'array', items: { type: 'number' } },
        note: { type: 'string' },
        status: { type: 'string', enum: ['queued', 'done', 'failed'] },
      },
      required: ['id'],
    },
    run: (a, ctx) => {
      const s = sameTeamCard(a.id, ctx);
      const changes: Parameters<typeof updateSubtask>[1] = {};
      if (a.note) changes.note = String(a.note);
      if (s.status !== 'running') {
        if (a.reassign) {
          const to = findRole(ctx.team, a.reassign);
          if (!to) throw new Error(`okänd agent ${a.reassign}. Teamet: ${roster(ctx.team)}`);
          Object.assign(changes, { agent: to.id, sessionId: null, worktree: null, branch: null });
        }
        if (a.depends_on) changes.dependsOn = a.depends_on.map(Number);
        if (a.status) changes.status = a.status as SubtaskStatus;
      }
      const updated = updateSubtask(s.id, changes);
      emitSubtask(updated);
      addEvent(s.id, 'system', `Ändrat av ${who(ctx.role)}: ${JSON.stringify(a)}`);
      onBoardChange();
      return describe(updated);
    },
  },
  {
    name: 'save_plan',
    kinds: ['architect'],
    description:
      `Spara planen så att ${OWNER} ser den under Planer, där planen kan genomföras, parkeras eller kastas. Spara igen när du reviderat: samma plan uppdateras. body är markdown: Bakgrund, Förslag, Steg per app/roll (vem gör vad, i vilken ordning, beroenden), Underlag (det teamet tagit fram åt planen: skisser, driftkostnad, juridik, med kort och datum), Risker och öppna frågor, Verifiering. Skriv för teamleadern: den ska kunna dela ut planen utan att fråga dig.`,
    inputSchema: {
      type: 'object',
      properties: { title: { type: 'string', description: 'Kort namn på featuren.' }, body: { type: 'string' } },
      required: ['title', 'body'],
    },
    run: (a, ctx) => {
      const plan = savePlan(ctx.team.id, ctx.subtask.id, String(a.title), String(a.body));
      bus.emit({ type: 'plan', plan });
      return `Plan #${plan.id} sparad. Avsluta med report status done, eller needs-you om du har frågor till ${OWNER}.`;
    },
  },
  {
    name: 'reply_to_card',
    kinds: ['lead', 'bug'],
    description:
      `Svara ett kort som väntar på ett beslut, när svaret är ditt att ge (en teknisk fråga, ett förtydligande av uppgiften). Agenten fortsätter med ditt svar. Beslut som är ${OWNERS} (pengar, design, prioritet, något utåtriktat) lämnar du åt ${OWNER}.`,
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'number' }, text: { type: 'string' } },
      required: ['id', 'text'],
    },
    run: async (a, ctx) => {
      const s = sameTeamCard(a.id, ctx);
      if (s.id === ctx.subtask.id) throw new Error('du kan inte svara dig själv');
      await messageCard(s.id, `[${who(ctx.role)}, kort ${ctx.subtask.id}] ${a.text}`);
      return `Skickat till kort #${s.id}.`;
    },
  },
  {
    name: 'escalate_card',
    kinds: ['lead', 'bug'],
    description: `Lämna en fråga som kommit till dig vidare till ${OWNER}, när beslutet är ${OWNERS} och du inte kan svara själv. Kortet hamnar i ${OWNERS} inkorg. Skriv om frågan så att den står på egna ben: vad som ska bestämmas, ditt förslag och vilka andra kort som väntar på samma svar, så att ${OWNER} svarar en gång. Väntar flera kort på samma sak: lyft ett av dem och svara de andra med reply_to_card när ${OWNER} har svarat.`,
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'number' },
        question: { type: 'string', description: `Frågan till ${OWNER}, en eller två meningar, med ditt förslag.` },
        options: { type: 'array', items: { type: 'string' }, description: '2–4 korta alternativ.' },
      },
      required: ['id', 'question'],
    },
    run: (a, ctx) => {
      const s = sameTeamCard(a.id, ctx);
      if (s.status !== 'needs-you' || !s.ask) throw new Error(`kort #${s.id} väntar inte på något svar`);
      const options = Array.isArray(a.options) ? a.options.map(String).map((o: string) => o.trim()).filter(Boolean).slice(0, 4) : s.ask.options;
      const { lead: _, ...rest } = s.ask;
      const updated = updateSubtask(s.id, { ask: { ...rest, question: String(a.question).trim(), ...(options?.length ? { options } : {}) } });
      emitSubtask(updated);
      addEvent(s.id, 'system', `${who(ctx.role)} (kort ${ctx.subtask.id}) lämnade frågan till ${OWNER}.`);
      return `Kort #${s.id} ligger nu i ${OWNERS} inkorg. Svaret går direkt till kortet; du hör vad det blev när dess tur är slut.`;
    },
  },
  {
    name: 'set_task_title',
    kinds: 'all',
    description:
      'Ge uppgiften en bättre titel på boarden när du vet mer än det första som skrevs. Handlar den om ett ärende med nummer (user story, bugg, issue, PR): ärendets egen titel med numret först, t.ex. "US 2491: Radera inaktiva användare" eller "BUG 1403: Bilagor saknas i frågor". Annars en kort sammanfattning, högst ett par rader. Bara kortet överst i uppgiften (utan förälder) byter titel.',
    inputSchema: { type: 'object', properties: { title: { type: 'string' } }, required: ['title'] },
    run: (a, ctx) => {
      if (ctx.subtask.parentId != null) throw new Error('bara kortet överst i uppgiften byter titel; säg till det kortet i din rapport');
      const title = String(a.title).replace(/\s+/g, ' ').trim().slice(0, 120);
      if (!title) throw new Error('tom titel');
      bus.emit({ type: 'task', task: setTaskTitle(ctx.subtask.taskId, title) });
      return 'Titeln är ändrad.';
    },
  },
  {
    name: 'notify_user',
    kinds: ['lead'],
    description:
      `Säg något till ${OWNER} i inkorgen (och som push till telefonen). Bara när det kräver ${OWNER} eller är värt att veta, aldrig en notis per händelse. En notis per sak som kräver ${OWNER}, inte en lista med flera: då försvinner var och en när den är löst. Nämn kortet den gäller med #nummer och PR:en med PR #nummer: när kortet är klart eller PR:en mergad stryks raden och notisen stängs av sig själv.`,
    inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
    run: (a, ctx) => {
      const notice = addNotice(ctx.team.id, ctx.subtask.id, String(a.text));
      bus.emit({ type: 'notice', notice });
      return `Skickat som notis ${notice.id}.`;
    },
  },
  {
    name: 'close_notice',
    kinds: ['lead'],
    description: `Ta bort en av dina notiser ur ${OWNERS} inkorg när den inte längre stämmer: det den bad om är gjort, mergat eller löst med ${OWNER} direkt på kortet. Gäller en del fortfarande: stäng den och skicka en ny notis med bara det.`,
    inputSchema: { type: 'object', properties: { id: { type: 'number' } }, required: ['id'] },
    run: (a, ctx) => {
      const n = listNotices().find((x) => x.id === Number(a.id));
      if (!n || n.team !== ctx.team.id) throw new Error(`notis ${a.id} finns inte i projektet`);
      if (n.closedAt) return 'Den var redan stängd.';
      const closed = closeNotice(n.id);
      if (closed) bus.emit({ type: 'notice', notice: closed });
      return 'Stängd.';
    },
  },
  {
    name: 'acquire_resource',
    kinds: HANDS_ON,
    description: `Lås en delad resurs innan du använder den, så att två agenter inte krockar: ${RESOURCES.join(', ')}, projektets virtuella maskiner och de resurser som står under Delade resurser i din prompt. Ange what: branchen eller PR:en du kör, så kan två kort på samma sak dela. Är den upptagen ställs du i kö: förbered allt utom att starta, rapportera watching, och du väcks när den är din (portarna frigörs åt dig). Släpps när din tur slutar.`,
    inputSchema: {
      type: 'object',
      properties: {
        resource: { type: 'string' },
        what: { type: 'string', description: 'Branchen eller PR:en du kör på den, t.ex. PR 862.' },
      },
      required: ['resource'],
    },
    run: (a, ctx) => {
      const shared = resourceOf(ctx.team, String(a.resource));
      if (!shared) {
        const own = Object.keys(ctx.team.resources);
        throw new Error(`okänd resurs ${a.resource}. Finns: ${[...RESOURCES, ...own].join(', ')}`);
      }
      const { key, label } = shared;
      const me = ctx.subtask.id;
      const what = String(a.what ?? '').trim();
      const holder = locks.get(key);
      const ports = shared.ports.length ? ` Portar: ${shared.ports.join(', ')}.` : '';
      if (holder === undefined || holder === me) {
        locks.set(key, me);
        using.set(key, what);
        queues.set(key, (queues.get(key) ?? []).filter((w) => w.id !== me));
        return `${label} är din.${ports}`;
      }
      if (holder === -1) return `${label} används av ett bygge just nu. Försök igen om en stund.`;
      if (sameUse(what, using.get(key) ?? '')) {
        if (!sharers.has(key)) sharers.set(key, new Set());
        sharers.get(key)!.add(me);
        return `Kort #${holder} kör redan ${using.get(key)} på ${label}. Använd den instansen och starta inget eget; ni delar den. Starta inte om den och rör inte data som kort #${holder} testar med.`;
      }
      const queue = queues.get(key) ?? [];
      if (!queue.some((w) => w.id === me)) queue.push({ id: me, what });
      queues.set(key, queue);
      const place = queue.findIndex((w) => w.id === me) + 1;
      return `${label} används av kort #${holder}${using.get(key) ? ` (${using.get(key)})` : ''}. Du står som nummer ${place} i kön. Förbered allt utom att starta (branch, beroenden, bygge, databas), rapportera sedan watching. Du väcks när ${label} är din, och servern frigör dess portar åt dig.`;
    },
  },
  {
    name: 'use_app',
    kinds: HANDS_ON,
    description:
      'Använd en av projektets appar lokalt (se Projektets appar i din prompt) i stället för att starta en egen. Startas från din worktree om ingen använder den, delas med kort på samma PR (what), annars står du i kö och väcks när den är din. Väntar tills appen svarar och ger adressen, inloggningen och var loggen är. restart: true startar om den från din worktree (bara när ingen annan använder den).',
    inputSchema: {
      type: 'object',
      properties: {
        app: { type: 'string', description: 'Appens id.' },
        what: { type: 'string', description: 'Branchen eller PR:en du kör, t.ex. PR 862.' },
        restart: { type: 'boolean' },
      },
      required: ['app'],
    },
    run: (a, ctx) => useApp(ctx.team, String(a.app), ctx.subtask, String(a.what ?? ctx.subtask.branch ?? ''), a.restart === true),
  },
  {
    name: 'done_with_app',
    kinds: HANDS_ON,
    description: `Säg att du är klar med en app du använt med use_app. Stoppa den inte själv: nästa i kön får den, annars väljer ${OWNER} om den ska stängas eller få fortsätta.`,
    inputSchema: { type: 'object', properties: { app: { type: 'string' } }, required: ['app'] },
    run: (a, ctx) => doneWithApp(ctx.team, String(a.app), ctx.subtask),
  },
  {
    name: 'free_port',
    kinds: HANDS_ON,
    description:
      'Frigör en port som ett tidigare kort lämnat en process på (en dev-server, en backend). Stoppa aldrig andras processer själv med kill: det nekas, och det här verktyget gör det rätt. Stoppar allt som kör kvar i det gamla kortets worktree. Processer som inte hör till något kort, eller ett kort som arbetar just nu, rörs inte; då får du veta vad som håller porten.',
    inputSchema: { type: 'object', properties: { port: { type: 'number' } }, required: ['port'] },
    run: (a, ctx) => {
      const port = Number(a.port);
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('ogiltig port');
      return freePort(port, ctx.subtask);
    },
  },
  {
    name: 'release_resource',
    kinds: HANDS_ON,
    description: 'Släpp en resurs du låst.',
    inputSchema: { type: 'object', properties: { resource: { type: 'string' } }, required: ['resource'] },
    run: async (a, ctx) => {
      const shared = resourceOf(ctx.team, String(a.resource));
      await letGo(shared?.key ?? String(a.resource), ctx.subtask.id);
      return 'Släppt.';
    },
  },
  {
    name: 'start_vm',
    kinds: ['tester', 'app'],
    description:
      `Be om att få starta en virtuell maskin, t.ex. parallels-vm (Windows 11 i Parallels på Macen), när den inte är igång. ${OWNER} godkänner i Inkorgen; sedan väcks den, servern väntar tills SSH svarar och den låses åt ditt kort. Startade du den pausas den igen när din tur slutar. Säg varför i reason.`,
    inputSchema: {
      type: 'object',
      properties: { vm: { type: 'string', description: 'Resursnamnet, t.ex. parallels-vm.' }, reason: { type: 'string' } },
      required: ['vm', 'reason'],
    },
    run: async (a, ctx) => {
      const id = String(a.vm);
      const vm = vmFor(ctx.team, id);
      if (!vm) throw new Error(`${id} finns inte i team.json. Finns: ${Object.keys(ctx.team.vms ?? {}).join(', ') || 'inga'}`);
      const holder = locks.get(id);
      if (holder && holder !== ctx.subtask.id) return `Upptagen av kort #${holder}.`;
      const { allow, reason } = await askApproval(ctx.subtask, `Starta ${vm.name}`, { command: String(a.reason) });
      if (!allow) return `${OWNER} sa nej${reason ? `: ${reason}` : ''}. Testa på annat sätt eller rapportera needs-you.`;
      const { woke, message } = await wakeVm(vm);
      locks.set(id, ctx.subtask.id);
      if (woke) wokenVms.set(id, { teamId: ctx.team.id, subtaskId: ctx.subtask.id });
      bus.emit({ type: 'event', event: addEvent(ctx.subtask.id, 'status', message) });
      return `${message} Den är låst åt dig.${woke ? ' Den pausas igen när din tur slutar.' : ''}`;
    },
  },
  {
    name: 'generate_image',
    kinds: ['lead', 'designer'],
    description: `Generera en bild eller illustration med OpenAI (${IMAGE_MODEL}). Bra till skisser, illustrationer, tomma lägen, ikoner att rita om, moodboards. Prompten skickas till OpenAI: inga personuppgifter, kunddata eller hemligheter i den. save_to kopierar bilden till en sökväg i din worktree (för att checka in); annars sparas den bara i kontrollrummet och visas på kortet.`,
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string' },
        name: { type: 'string', description: 'Kort filnamn utan ändelse.' },
        size: { type: 'string', enum: ['1024x1024', '1536x1024', '1024x1536', 'auto'] },
        save_to: { type: 'string', description: 'Relativ sökväg i worktreen, t.ex. design/illustrations/empty-library.png' },
      },
      required: ['prompt'],
    },
    run: async (a, ctx) => {
      if (!imagesAvailable()) throw new Error('OpenAI-nyckel saknas på servern');
      const img = await generateImage({
        team: ctx.team.id,
        prompt: String(a.prompt),
        name: a.name,
        size: a.size,
        saveTo: a.save_to,
        worktree: ctx.subtask.worktree,
      });
      bus.emit({ type: 'event', event: addEvent(ctx.subtask.id, 'image', img.url) });
      return `Bild sparad: ${img.path}${img.copiedTo ? `\nKopierad till ${img.copiedTo}` : ''}\nVisas på kortet. Öppna filen med Read om du vill se den.`;
    },
  },
  {
    name: 'consult',
    kinds: 'all',
    description:
      'Fråga en av projektets konsulter (se Konsulter i din prompt): en jurist om en policy, en illustratör om en bild. En fråga i taget, med allt konsulten behöver veta i frågan; den ser inte repot eller kortet. Svaret kommer tillbaka till dig (och bilder sparas och visas på kortet); du gör sedan jobbet med det. Inga personuppgifter, kunddata eller hemligheter. GitHub Copilot kostar AI-credits (1 credit = 0,01 USD) mot en gräns per kort och per dag; är gränsen nådd, eller ser frågan ut att innehålla en nyckel eller token, nekas den.',
    inputSchema: {
      type: 'object',
      properties: {
        consultant: { type: 'string', description: 'Konsultens id eller namn.' },
        question: { type: 'string', description: 'Frågan eller beställningen, med sammanhanget: vad projektet är, vem det är till, befintlig text att utgå från, format du vill ha tillbaka.' },
        save_to: { type: 'string', description: 'Bara för en bildkonsult: relativ sökväg i din worktree att kopiera bilden till.' },
        size: { type: 'string', enum: ['1024x1024', '1536x1024', '1024x1536'], description: 'Bara för en bildkonsult på OpenAI.' },
      },
      required: ['consultant', 'question'],
    },
    run: async (a, ctx) => {
      const question = String(a.question);
      const target = findConsultant(ctx.team.id, String(a.consultant));
      if (!target) throw new Error(`ingen konsult som heter ${a.consultant}. Finns: ${loadConsultants(ctx.team.id).map((c) => c.id).join(', ') || 'inga'}`);
      if (target.askers !== 'all' && !target.askers.includes(ctx.role.id)) {
        const may = target.askers.map((id) => ctx.team.roles.find((r) => r.id === id)).filter(Boolean).map((r) => `${r!.id} (${who(r!)})`);
        throw new Error(`Du får inte fråga ${consultantWho(target)}. ${may.length ? `Be ${may.join(' eller ')} med delegate.` : 'Ingen i teamet får fråga just nu.'}`);
      }
      // The owner's consent: every question, the first on this card, or never.
      const mark = `${ctx.subtask.id}:${target.id}`;
      if (target.provider === 'claude') {
        const n = advised.get(mark) ?? 0;
        if (n >= ADVISOR_CAP) throw new Error(`Du har redan frågat ${consultantWho(target)} ${ADVISOR_CAP} gånger på det här kortet. Bestäm själv, eller fråga ${OWNER} med report needs-you om det är ett vägval som inte är ditt.`);
        advised.set(mark, n + 1);
      }
      if (target.consent === 'always' || (target.consent === 'session' && !consented.has(mark))) {
        const { allow, reason } = await askApproval(ctx.subtask, `Fråga ${consultantWho(target)}`, { command: question });
        if (!allow) throw new Error(`${OWNER} sa nej till frågan${reason ? `: ${reason}` : ''}. Gör utan konsulten, eller fråga ${OWNER} hur.`);
        consented.add(mark);
      }
      bus.emit({ type: 'event', event: addEvent(ctx.subtask.id, 'system', `Frågar ${consultantWho(target)}: ${question.length > 600 ? `${question.slice(0, 600)} …` : question}`) });
      // A service reached through MCP: the agent uses the server's tools itself, with the consultant's instructions.
      if (target.mcp || !API_PROVIDERS.includes(target.provider as ApiProvider)) {
        const server = target.mcp;
        if (!server) throw new Error(`${consultantWho(target)} har ingen MCP-server vald (Inställningar → Konsulter).`);
        bus.emit({ type: 'event', event: addEvent(ctx.subtask.id, 'system', `${consultantWho(target)} nås via MCP-servern ${server}.`) });
        return [
          `${consultantWho(target)} är ${PROVIDER_LABEL[target.provider]} via MCP-servern \`${server}\`. Använd dess verktyg (mcp__${server}__…) för beställningen, enligt konsultens instruktioner:`,
          '',
          target.instructions,
          '',
          `Beställningen: ${question}`,
          '',
          `Har du inte verktygen: rapportera needs-you och be ${OWNER} ge din roll MCP-servern ${server}, eller logga in på den.${a.save_to ? ` Spara resultatet i ${a.save_to}.` : ''}`,
        ].join('\n');
      }
      // Followed live in the consultant's panel: the reasoning, searches and answer as they come.
      const session = startConsultation({ team: ctx.team.id, consultant: target.id, subtaskId: ctx.subtask.id, asker: ctx.role.id, question });
      let consultant: Awaited<ReturnType<typeof consult>>['consultant'];
      let answer: Awaited<ReturnType<typeof consult>>['answer'];
      try {
        ({ consultant, answer } = await consult(ctx.team.id, target.id, question, {
          subtaskId: ctx.subtask.id,
          saveTo: a.save_to,
          worktree: ctx.subtask.worktree,
          size: a.size,
          onProgress: (p) => progress(session, p),
        }));
        finishConsultation(session, { answer: answer.text || (answer.images.length ? `${answer.images.length} bild(er)` : '') });
      } catch (err) {
        finishConsultation(session, { error: (err as Error).message });
        throw err;
      }
      for (const img of answer.images) bus.emit({ type: 'event', event: addEvent(ctx.subtask.id, 'image', img.url) });
      if (answer.text) {
        const shown = answer.text.length > 4000 ? `${answer.text.slice(0, 4000)} …` : answer.text;
        bus.emit({ type: 'event', event: addEvent(ctx.subtask.id, 'system', `${consultantWho(consultant)} svarar:\n\n${shown}`) });
      }
      const pics = answer.images.map((i) => `Bild: ${i.path}${i.copiedTo ? ` (kopierad till ${i.copiedTo})` : ''}`).join('\n');
      return [answer.text, pics].filter(Boolean).join('\n\n');
    },
  },
  {
    name: 'save_note',
    kinds: 'all',
    description:
      'Spara något du lärt dig som nästa kort med din roll har nytta av: ett kommando som fungerar, en fallgrop, var något ligger, hur något testas, eller en rättelse du fått och hur du gör framöver. En mening, konkret. Läggs i din rolls anteckningar och syns i nästa korts prompt. Inte för kortets status (det är report) och inte för det som redan står i CLAUDE.md eller memory.',
    inputSchema: { type: 'object', properties: { note: { type: 'string' } }, required: ['note'] },
    run: (a, ctx) => {
      appendNote(ctx.team.id, ctx.role.id, String(a.note), ctx.subtask.id);
      return 'Sparat.';
    },
  },
  {
    name: 'suggest_infra',
    kinds: HANDS_ON,
    description:
      `Föreslå en post under projektets Infrastruktur när du saknar uppgifter om var något körs eller loggar (ett molnprojekt, ett konto, en resurs, Sentry, App Insights, en databas), eller när en post är fel. ${OWNER} godkänner, och sedan får alla agenter den i sin prompt. Ange bara det du har en källa för, och var du hittade det i source. Ändrar du en befintlig post: samma id.`,
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Kort, t.ex. appinsights-prod. Samma id som en befintlig post för att rätta den.' },
        title: { type: 'string' },
        kind: { type: 'string', description: 'google, azure, cloudflare, expo, sentry, appinsights, database …' },
        facts: { type: 'object', additionalProperties: { type: 'string' }, description: 'Det en agent behöver veta: projekt-id, konto, prenumeration, resursnamn.' },
        notes: { type: 'string', description: 'Hur en agent använder det rätt, t.ex. flaggor som aldrig får utelämnas.' },
        env: { type: 'object', additionalProperties: { type: 'string' }, description: 'Variabler agenterna ska få. En token: "secret:<namn>".' },
        check: { type: 'object', properties: { command: { type: 'array', items: { type: 'string' } } }, description: 'Ett kommando som bara läser och lyckas när inloggningen fungerar.' },
        monitor: { type: 'object', description: 'För en felkälla: { type: "sentry", org, project } | { type: "appInsights", appId, subscription } | { type: "googleLogging", project, account }.' },
        source: { type: 'string', description: 'Var du hittade det: fil, kommando eller samtal.' },
      },
      required: ['title', 'kind', 'facts', 'source'],
    },
    run: (a, ctx) => {
      const item = suggestInfra(ctx.team, a, `Föreslaget av ${who(ctx.role)} på kort #${ctx.subtask.id}: ${String(a.source ?? '')}`.slice(0, 300));
      const notice = addNotice(ctx.team.id, ctx.subtask.id, `${who(ctx.role)} föreslår en post under Infrastruktur: ${item.title}. Godkänn eller avvisa under Inställningar → Infrastruktur (#/${ctx.team.id}/settings).`);
      bus.emit({ type: 'notice', notice });
      return `Föreslaget som "${item.title}". ${OWNER} ser det under Inställningar → Infrastruktur och godkänner.`;
    },
  },
  {
    name: 'show_image',
    kinds: 'all',
    description:
      `Visa en bild du själv tagit på ditt kort, så att ${OWNER} ser den: en skärmdump från simulatorn (xcrun simctl io <udid> screenshot), emulatorn (adb exec-out screencap -p) eller webbläsaren (Playwright). Ange sökvägen, gärna med en bildtext. Krymp stora bilder först med sips -Z 1600.`,
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Absolut, eller relativ till din worktree.' },
        caption: { type: 'string', description: 'Vad bilden visar, en mening.' },
      },
      required: ['path'],
    },
    run: (a, ctx) => {
      const img = attachImage({ team: ctx.team.id, path: String(a.path), worktree: ctx.subtask.worktree ?? ctx.team.repo });
      if (a.caption) bus.emit({ type: 'event', event: addEvent(ctx.subtask.id, 'status', String(a.caption)) });
      bus.emit({ type: 'event', event: addEvent(ctx.subtask.id, 'image', img.url) });
      return 'Bilden syns nu på kortet.';
    },
  },
  {
    name: 'approve',
    kinds: 'all',
    description: `Används av Claude Code för att be ${OWNER} om lov. Anropa inte själv.`,
    inputSchema: {
      type: 'object',
      properties: { tool_name: { type: 'string' }, input: { type: 'object' }, tool_use_id: { type: 'string' } },
      required: ['tool_name', 'input'],
    },
    run: async (a, ctx) => {
      const { allow, reason, answers } = await askApproval(ctx.subtask, String(a.tool_name), a.input);
      bus.emit({
        type: 'event',
        event: addEvent(ctx.subtask.id, 'status', allow ? `Godkänt av ${OWNER}.` : `Nekat${reason ? `: ${reason}` : '.'}`),
      });
      return JSON.stringify(
        allow
          ? { behavior: 'allow', updatedInput: allowedInput(a.input, answers) }
          : {
              behavior: 'deny',
              message:
                reason === NO_ANSWER
                  ? `${NO_ANSWER} Gör klart det som inte beror på det, och avsluta med report needs-you med frågan. Öppna ingen PR som om det vore gjort.`
                  : `${OWNER} sa nej till just det här${reason ? `: ${reason}` : ''}. Försök en annan väg till samma mål. Finns ingen, rapportera needs-you med frågan. Öppna inte en PR som om det vore gjort, och skriv i PR:en vad som inte gjordes.`,
            },
      );
    },
  },
];

export function toolsFor(role: Role, team: Team): Tool[] {
  return TOOLS.filter((t) => (t.kinds === 'all' || t.kinds.includes(role.kind)) && (!t.only || t.only(role, team)));
}

/**
 * What a role can do here, for its system prompt: one line per tool. The full
 * description comes with the tool itself, so it is not paid for twice.
 */
export function toolGuide(role: Role, team: Team): string {
  return toolsFor(role, team)
    .filter((t) => t.name !== 'approve')
    .map((t) => `- \`mcp__control-room__${t.name}\`: ${t.description.split(/(?<=\.)\s/)[0]}`)
    .join('\n');
}

// ---------------------------------------------------------------- JSON-RPC over HTTP

interface RpcRequest {
  jsonrpc: '2.0';
  id?: string | number;
  method: string;
  params?: Record<string, any>;
}

async function handle(msg: RpcRequest, ctx: Ctx): Promise<unknown | undefined> {
  const tools = toolsFor(ctx.role, ctx.team);
  switch (msg.method) {
    case 'initialize':
      return {
        protocolVersion: msg.params?.protocolVersion ?? '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'control-room', version: '0.2.0' },
      };
    case 'ping':
      return {};
    case 'tools/list':
      return { tools: tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) };
    case 'tools/call': {
      const tool = tools.find((t) => t.name === msg.params?.name);
      if (!tool) return { content: [{ type: 'text', text: `Okänt verktyg ${msg.params?.name}` }], isError: true };
      // The card may have changed since the process started (a reassign, a note).
      const fresh = { ...ctx, subtask: getSubtask(ctx.subtask.id) ?? ctx.subtask };
      const args = (msg.params?.arguments ?? {}) as Record<string, unknown>;
      // A field the schema requires and the agent left out would be stored as "undefined".
      const required = ((tool.inputSchema as { required?: string[] }).required ?? []).filter(
        (k) => args[k] == null || (typeof args[k] === 'string' && !(args[k] as string).trim()),
      );
      const props = ((tool.inputSchema as { properties?: Record<string, { enum?: unknown[] }> }).properties ?? {});
      const wrong = Object.entries(props).find(([k, p]) => p.enum && args[k] != null && !p.enum.includes(args[k]));
      if (wrong) {
        return { content: [{ type: 'text', text: `${wrong[0]} måste vara ett av ${wrong[1].enum!.map((v) => JSON.stringify(v)).join(', ')}.` }], isError: true };
      }
      if (required.length) {
        return { content: [{ type: 'text', text: `Saknar ${required.join(', ')}. Anropa ${tool.name} igen med ${required.length > 1 ? 'dem' : 'det'} ifyllt.` }], isError: true };
      }
      try {
        const text = await tool.run(args, fresh);
        const waiting = waitingNote(fresh.subtask.id);
        return { content: [{ type: 'text', text: waiting ? `${text}\n\n${waiting}` : text }] };
      } catch (err) {
        return { content: [{ type: 'text', text: (err as Error).message }], isError: true };
      }
    }
    default:
      return msg.method.startsWith('notifications/') ? undefined : { __error: `okänd metod ${msg.method}` };
  }
}

export async function handleMcp(req: IncomingMessage, res: ServerResponse, body: unknown) {
  const auth = req.headers.authorization ?? '';
  const subtaskId = tokens.get(auth.replace(/^Bearer /, ''));
  const subtask = subtaskId == null ? undefined : getSubtask(subtaskId);
  const team = subtask && getTeam(subtask.team);
  const role = team?.roles.find((r) => r.id === subtask?.agent);
  if (!subtask || !team || !role) {
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'okänd token' }));
    return;
  }
  const ctx = { subtask, team, role };
  const batch = Array.isArray(body) ? (body as RpcRequest[]) : [body as RpcRequest];
  const out: unknown[] = [];
  for (const msg of batch) {
    const result = await handle(msg, ctx);
    if (msg.id === undefined || result === undefined) continue;
    const r = result as { __error?: string };
    out.push(
      r.__error
        ? { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: r.__error } }
        : { jsonrpc: '2.0', id: msg.id, result },
    );
  }
  if (!out.length) {
    res.writeHead(202);
    res.end();
    return;
  }
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify(Array.isArray(body) ? out : out[0]));
}

// ---------------------------------------------------------------- the economy tab

const economist = (role: Role, team: Team) => isEconomist(role) && economyEnabled(team.id);

const ECONOMY_TOOLS: Tool[] = [
  {
    name: 'economy_read',
    kinds: 'all',
    only: economist,
    description:
      'Läs projektets ekonomi: inställningen (källor, budgetar, planer, anteckningar), summor per månad och kategori för de senaste 12 månaderna, månadens prognos, budgetläget, planernas marginal, mått, källornas status och de senaste posterna. Ange months för rader per post (bara de månaderna).',
    inputSchema: {
      type: 'object',
      properties: {
        rows: { type: 'boolean', description: 'Ta med de senaste posterna rad för rad.' },
        months: { type: 'array', items: { type: 'string', pattern: '^\\d{4}-\\d{2}$' }, description: 'Månader (YYYY-MM) att ta med alla poster för, rad för rad.' },
        scripts: { type: 'boolean', description: 'Ta med källornas skript.' },
      },
    },
    run: (a, ctx) => {
      const v = economyView(ctx.team.id);
      const months = Array.isArray(a.months) ? a.months.filter((m): m is string => typeof m === 'string' && /^\d{4}-\d{2}$/.test(m)) : [];
      const out = {
        ...v,
        sources: v.sources.map(({ scriptText, ...s }) => (a.scripts ? { ...s, scriptText } : s)),
        reports: v.reports.map(({ body, ...r }) => r),
        recent: a.rows ? v.recent : undefined,
        rows: months.length ? listLedger(ctx.team.id, [...months].sort()[0]).filter((r) => months.includes(r.date.slice(0, 7))) : undefined,
      };
      return JSON.stringify(out, null, 1);
    },
  },
  {
    name: 'economy_configure',
    kinds: 'all',
    only: economist,
    description:
      'Ställ in Ekonomi-fliken: lägg till eller ändra källor, budgetar och planer (per id; bara fälten du skickar ändras), ta bort per id, och spara anteckningar. En källa med script får sitt skript sparat i economy/sources/<id>.sh.',
    inputSchema: {
      type: 'object',
      properties: {
        sources: {
          type: 'array',
          description: 'Källor: {id, title, kind: "cost"|"revenue", script (bash som skriver ut JSON), env ({"NAMN": "secret:<nyckelringstjänst>"} eller ett värde), every: "daily"|"manual", notes}.',
          items: { type: 'object' },
        },
        budgets: { type: 'array', description: 'Budgetar: {id, title, category (null = alla kostnader), monthly (SEK)}.', items: { type: 'object' } },
        plans: {
          type: 'array',
          description: 'Planer: {id, name, priceMonthly (SEK ex moms per månad), channel, feePercent, subscribers, costPerSubscriber (SEK per månad), assumptions}.',
          items: { type: 'object' },
        },
        remove: { type: 'object', description: '{sources: [id], budgets: [id], plans: [id]}' },
        notes: { type: 'string', description: 'Ersätter anteckningarna helt.' },
      },
    },
    run: (a, ctx) => {
      const out = configure(ctx.team.id, a);
      bus.emit({ type: 'teams' });
      return out;
    },
  },
  {
    name: 'economy_record',
    kinds: 'all',
    only: economist,
    description:
      'Bokför poster för hand: en betalning utanför Stripe, en faktura, en engångskostnad, eller mått. Samma key i samma source skrivs över; remove tar bort per key.',
    inputSchema: {
      type: 'object',
      properties: {
        source: { type: 'string', description: 'Standard "manual".' },
        kind: { type: 'string', enum: ['cost', 'revenue'] },
        entries: { type: 'array', items: { type: 'object' }, description: '{date, amount, currency, item, category, key, plan, note}' },
        metrics: { type: 'array', items: { type: 'object' }, description: '{name, date, value}' },
        remove: { type: 'array', items: { type: 'string' }, description: 'Keys att ta bort ur source.' },
      },
    },
    run: async (a, ctx) => {
      const out = await record(ctx.team.id, a);
      bus.emit({ type: 'teams' });
      return out;
    },
  },
  {
    name: 'economy_run_source',
    kinds: 'all',
    only: economist,
    description: 'Kör en källa (eller alla) nu och bokför det den skriver ut. Använd för att testa ett nytt eller ändrat skript; felet kommer tillbaka.',
    inputSchema: { type: 'object', properties: { source: { type: 'string', description: 'Källans id; utelämna för alla.' } } },
    run: async (a, ctx) => {
      const out = await runSources(ctx.team.id, a.source ? String(a.source) : undefined, { byEconomist: true });
      bus.emit({ type: 'teams' });
      return Object.entries(out)
        .map(([id, s]) => (s.ok ? `${id}: ok, ${s.rows} rader` : `${id}: FEL\n${s.error}`))
        .join('\n') || 'Inga källor.';
    },
  },
  {
    name: 'economy_save_report',
    kinds: 'all',
    only: economist,
    description: 'Spara en rapport (analys, prognos, budgetförslag, prisförslag) i Ekonomi-fliken. Markdown, slutsatsen först.',
    inputSchema: { type: 'object', properties: { title: { type: 'string' }, body: { type: 'string' } }, required: ['title', 'body'] },
    run: (a, ctx) => {
      const file = saveReport(ctx.team.id, String(a.title), String(a.body));
      bus.emit({ type: 'teams' });
      return `Sparad som ${file}.`;
    },
  },
];

TOOLS.push(...ECONOMY_TOOLS);
