import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { identityEnv } from './accounts.ts';
import { bus } from './bus.ts';
import { expandHome, TEAMS_DIR } from './config.ts';
import { addNotice, deleteLedger, getMark, latestMetrics, listLedger, listSubtasks, setMark, upsertLedger, upsertMetrics, type LedgerRow, type MetricRow } from './db.ts';
import { infraEnv } from './infra.ts';
import { execFile } from './proc.ts';
import { getTeam, loadTeams, type Role, type Team } from './roles.ts';
import { readSecret } from './secrets.ts';
import { addRoleFromTemplate } from './project.ts';
import { submitTask } from './actions.ts';
import { OWNER } from './owner.ts';

const run = promisify(execFile);

/**
 * The project's economy: what it costs to run and what it brings in, in SEK.
 * Nothing here is filled in through forms. The owner asks the economist
 * (the role "ekonom") in plain words, and it keeps teams/<id>/economy/ up to
 * date through its tools: where costs and revenue are fetched from (a script
 * per source, run once a day by the control room at no token cost), budgets,
 * the subscription plans and what each costs to serve, and its reports.
 *
 * teams/<id>/economy/ is outside git like the rest of teams/: amounts never
 * end up in the public repo.
 */

export interface Source {
  id: string;
  title: string;
  /** Costs (cloud, services, fees) or revenue (Stripe, RevenueCat, the stores). */
  kind: 'cost' | 'revenue';
  /** Its script, in economy/sources/<id>.sh; prints JSON on stdout (see FORMAT). */
  script: string;
  /** Extra variables; a key from the keychain as "secret:<service>". */
  env: Record<string, string>;
  /** daily: the control room runs it once a day; manual: only when asked. */
  every: 'daily' | 'manual';
  notes: string;
}

export interface Budget {
  id: string;
  title: string;
  /** The category it covers; null: all costs. */
  category: string | null;
  /** SEK a month. */
  monthly: number;
}

export interface Plan {
  id: string;
  name: string;
  /** SEK a month, excluding VAT. A yearly plan: its yearly price / 12. */
  priceMonthly: number;
  /** Where it is sold: stripe, appstore, play, manual … */
  channel: string;
  /** What the channel keeps, in percent (App Store 15/30, Stripe about 2). */
  feePercent: number;
  /** Paying subscribers; overridden by the metric subscribers:<id> when a source reports it. */
  subscribers: number | null;
  /** What one subscriber on the plan costs to serve a month, SEK: the economist's estimate. */
  costPerSubscriber: number | null;
  /** How costPerSubscriber was reached, shown beside it. */
  assumptions: string;
}

export interface EconomyConfig {
  enabled: boolean;
  sources: Source[];
  budgets: Budget[];
  plans: Plan[];
  /** What the economist should keep in mind: the business, how billing works, decisions made. */
  notes: string;
}

const EMPTY: EconomyConfig = { enabled: false, sources: [], budgets: [], plans: [], notes: '' };

const dirOf = (teamId: string) => join(TEAMS_DIR, teamId, 'economy');
const configPath = (teamId: string) => join(dirOf(teamId), 'economy.json');
const scriptPath = (teamId: string, id: string) => join(dirOf(teamId), 'sources', `${id}.sh`);
const reportsDir = (teamId: string) => join(dirOf(teamId), 'reports');

const ID = /^[a-z0-9][\w-]{0,40}$/;
const str = (v: unknown, max = 2000) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && v.trim() && Number.isFinite(Number(v)) ? Number(v) : null);

export function loadEconomy(teamId: string): EconomyConfig {
  const path = configPath(teamId);
  if (!existsSync(path)) return { ...EMPTY };
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as Partial<EconomyConfig>;
    return {
      enabled: raw.enabled === true,
      sources: (raw.sources ?? []).map(cleanSource).filter((s): s is Source => s !== null),
      budgets: (raw.budgets ?? []).map(cleanBudget).filter((b): b is Budget => b !== null),
      plans: (raw.plans ?? []).map(cleanPlan).filter((p): p is Plan => p !== null),
      notes: str(raw.notes, 8000),
    };
  } catch {
    return { ...EMPTY };
  }
}

function saveEconomy(teamId: string, cfg: EconomyConfig) {
  mkdirSync(dirOf(teamId), { recursive: true });
  const path = configPath(teamId);
  writeFileSync(`${path}.tmp`, `${JSON.stringify(cfg, null, 2)}\n`);
  renameSync(`${path}.tmp`, path);
}

function cleanSource(raw: unknown): Source | null {
  const r = (raw ?? {}) as Record<string, unknown>;
  const id = str(r.id, 41).toLowerCase();
  if (!ID.test(id)) return null;
  const env = Object.fromEntries(
    Object.entries((r.env ?? {}) as Record<string, unknown>)
      .filter(([k, v]) => /^[A-Z_][A-Z0-9_]*$/.test(k) && typeof v === 'string' && !['PATH', 'HOME'].includes(k))
      .map(([k, v]) => [k, String(v)]),
  );
  return {
    id,
    title: str(r.title, 80) || id,
    kind: r.kind === 'revenue' ? 'revenue' : 'cost',
    script: `sources/${id}.sh`,
    env,
    every: r.every === 'manual' ? 'manual' : 'daily',
    notes: str(r.notes),
  };
}

function cleanBudget(raw: unknown): Budget | null {
  const r = (raw ?? {}) as Record<string, unknown>;
  const id = str(r.id, 41).toLowerCase();
  const monthly = num(r.monthly);
  if (!ID.test(id) || monthly === null || monthly < 0) return null;
  return { id, title: str(r.title, 80) || id, category: str(r.category, 60) || null, monthly };
}

function cleanPlan(raw: unknown): Plan | null {
  const r = (raw ?? {}) as Record<string, unknown>;
  const id = str(r.id, 41).toLowerCase();
  const price = num(r.priceMonthly);
  if (!ID.test(id) || price === null) return null;
  const subs = num(r.subscribers);
  const cost = num(r.costPerSubscriber);
  return {
    id,
    name: str(r.name, 80) || id,
    priceMonthly: price,
    channel: str(r.channel, 40),
    feePercent: Math.min(100, Math.max(0, num(r.feePercent) ?? 0)),
    subscribers: subs === null ? null : Math.max(0, Math.round(subs)),
    costPerSubscriber: cost,
    assumptions: str(r.assumptions),
  };
}

// ---------------------------------------------------------------- the switch

/** Turns the tab on or off. On: the team gets an economist from the library if it has none. */
export function setEnabled(teamId: string, enabled: boolean): { addedRole: string | null } {
  const team = getTeam(teamId);
  if (!team) throw new Error('teamet finns inte');
  const cfg = loadEconomy(teamId);
  saveEconomy(teamId, { ...cfg, enabled });
  let addedRole: string | null = null;
  if (enabled && !economistOf(team)) addedRole = addRoleFromTemplate(teamId, 'ekonom');
  return { addedRole };
}

export const isEconomist = (role: Pick<Role, 'id' | 'name'>) => role.id === 'ekonom' || /ekonom/i.test(role.name);
export const economistOf = (team: Team) => team.roles.find(isEconomist);
export const economyEnabled = (teamId: string) => loadEconomy(teamId).enabled;

// ---------------------------------------------------------------- what the economist changes

/**
 * Adds or replaces sources, budgets and plans by id, removes those named, and
 * sets the notes. A source's script is written to sources/<id>.sh.
 */
export function configure(teamId: string, a: Record<string, unknown>): string {
  const cfg = loadEconomy(teamId);
  const done: string[] = [];
  const upsert = <T extends { id: string }>(list: T[], items: unknown, clean: (x: unknown) => T | null, label: string): T[] => {
    if (!Array.isArray(items)) return list;
    const out = [...list];
    for (const raw of items) {
      const prev = out.find((x) => x.id === str((raw as Record<string, unknown>)?.id, 41).toLowerCase());
      const item = clean({ ...(prev ?? {}), ...(raw as object) });
      if (!item) throw new Error(`ogiltig ${label}: ${JSON.stringify(raw).slice(0, 200)}`);
      const i = out.findIndex((x) => x.id === item.id);
      if (i >= 0) out[i] = item;
      else out.push(item);
      done.push(`${label} ${item.id} ${i >= 0 ? 'ändrad' : 'tillagd'}`);
    }
    return out;
  };
  cfg.sources = upsert(cfg.sources, a.sources, cleanSource, 'källa');
  cfg.budgets = upsert(cfg.budgets, a.budgets, cleanBudget, 'budget');
  cfg.plans = upsert(cfg.plans, a.plans, cleanPlan, 'plan');
  // Scripts: a source given with a script gets it written.
  for (const raw of Array.isArray(a.sources) ? a.sources : []) {
    const r = raw as Record<string, unknown>;
    const id = str(r.id, 41).toLowerCase();
    if (typeof r.script === 'string' && r.script.trim() && !r.script.startsWith('sources/')) {
      mkdirSync(join(dirOf(teamId), 'sources'), { recursive: true });
      const body = r.script.startsWith('#!') ? r.script : `#!/bin/bash\nset -euo pipefail\n${r.script}`;
      writeFileSync(scriptPath(teamId, id), body.endsWith('\n') ? body : `${body}\n`, { mode: 0o700 });
    }
    if (!existsSync(scriptPath(teamId, id))) throw new Error(`källan ${id} saknar skript: skicka med script`);
  }
  const remove = (a.remove ?? {}) as Record<string, unknown>;
  const ids = (v: unknown) => (Array.isArray(v) ? v.map((x) => String(x).toLowerCase()) : []);
  for (const [key, label] of [['sources', 'källa'], ['budgets', 'budget'], ['plans', 'plan']] as const) {
    const gone = ids(remove[key]);
    if (!gone.length) continue;
    (cfg[key] as { id: string }[]) = (cfg[key] as { id: string }[]).filter((x) => !gone.includes(x.id));
    done.push(...gone.map((id) => `${label} ${id} borttagen`));
  }
  if (typeof a.notes === 'string') {
    cfg.notes = str(a.notes, 8000);
    done.push('anteckningar sparade');
  }
  saveEconomy(teamId, cfg);
  return done.length ? `${done.join(', ')}.` : 'Inget ändrat.';
}

// ---------------------------------------------------------------- amounts in, in SEK

interface EntryIn {
  date?: unknown;
  amount?: unknown;
  currency?: unknown;
  item?: unknown;
  category?: unknown;
  kind?: unknown;
  key?: unknown;
  plan?: unknown;
  note?: unknown;
}

/** Rates to SEK by currency and day, from the ECB through Frankfurter (no key, no personal data). */
const rates = new Map<string, Map<string, number>>();

async function loadRates(currency: string, from: string, to: string) {
  const have = rates.get(currency) ?? new Map<string, number>();
  rates.set(currency, have);
  // A week before the first day: a weekend or holiday uses the last banking day.
  const start = new Date(`${from}T00:00:00Z`);
  start.setUTCDate(start.getUTCDate() - 7);
  const s = start.toISOString().slice(0, 10);
  const missing = (() => {
    for (let d = new Date(`${s}T00:00:00Z`); d.toISOString().slice(0, 10) <= to; d.setUTCDate(d.getUTCDate() + 1)) {
      if (d.getUTCDay() !== 0 && d.getUTCDay() !== 6 && !have.has(d.toISOString().slice(0, 10)) && d.getTime() < Date.now() - 86_400_000) return true;
    }
    return have.size === 0;
  })();
  if (!missing) return;
  const res = await fetch(`https://api.frankfurter.dev/v1/${s}..${to}?base=${currency}&symbols=SEK`, { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`växelkurs ${currency}: HTTP ${res.status}`);
  const body = (await res.json()) as { rates?: Record<string, { SEK?: number }> };
  for (const [day, r] of Object.entries(body.rates ?? {})) if (typeof r.SEK === 'number') have.set(day, r.SEK);
}

function rateOn(currency: string, day: string): number {
  const have = rates.get(currency);
  if (!have?.size) throw new Error(`ingen växelkurs för ${currency}`);
  const days = [...have.keys()].sort();
  const at = days.filter((d) => d <= day).pop() ?? days[0];
  return have.get(at)!;
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const MONTH = /^\d{4}-\d{2}$/;

/** Checks and converts entries; throws with the first bad one, so nothing half is saved. */
async function toRows(source: string, kindDefault: 'cost' | 'revenue', entries: EntryIn[]): Promise<Omit<LedgerRow, 'updatedAt'>[]> {
  const clean = entries.map((e, i) => {
    const date = str(e.date, 10);
    const amount = num(e.amount);
    const currency = (str(e.currency, 3) || 'SEK').toUpperCase();
    const item = str(e.item, 120);
    if (!DAY.test(date) && !MONTH.test(date)) throw new Error(`rad ${i + 1}: date ska vara YYYY-MM-DD eller YYYY-MM, fick "${String(e.date)}"`);
    if (amount === null) throw new Error(`rad ${i + 1}: amount saknas eller är inte ett tal`);
    if (!/^[A-Z]{3}$/.test(currency)) throw new Error(`rad ${i + 1}: currency ska vara en valutakod som SEK eller USD`);
    if (!item) throw new Error(`rad ${i + 1}: item saknas`);
    const kind = e.kind === 'revenue' || e.kind === 'cost' ? e.kind : kindDefault;
    return {
      source,
      key: str(e.key, 200) || `${date}|${item}`,
      kind,
      date,
      category: str(e.category, 60) || (kind === 'revenue' ? 'Intäkter' : 'Övrigt'),
      item,
      plan: str(e.plan, 41).toLowerCase() || null,
      amount,
      currency,
      note: str(e.note, 500) || null,
    };
  });
  // The day a row's rate is read on: a month's row the 15th, never later than today. The same day is fetched and used.
  const today = new Date().toISOString().slice(0, 10);
  const rateDay = (date: string) => {
    const day = date.length === 7 ? `${date}-15` : date;
    return day > today ? today : day;
  };
  for (const cur of new Set(clean.map((e) => e.currency).filter((c) => c !== 'SEK'))) {
    const days = clean.filter((e) => e.currency === cur).map((e) => rateDay(e.date)).sort();
    await loadRates(cur, days[0], days[days.length - 1]);
  }
  return clean.map((e) => ({
    ...e,
    amountSek: e.currency === 'SEK' ? e.amount : Math.round(e.amount * rateOn(e.currency, rateDay(e.date)) * 100) / 100,
  }));
}

function toMetrics(source: string, raw: unknown): MetricRow[] {
  return (Array.isArray(raw) ? raw : []).map((m, i) => {
    const r = (m ?? {}) as Record<string, unknown>;
    const name = str(r.name, 80);
    const date = str(r.date, 10);
    const value = num(r.value);
    if (!name || (!DAY.test(date) && !MONTH.test(date)) || value === null) throw new Error(`mått ${i + 1}: name, date och value krävs`);
    return { source, name, date, value };
  });
}

/** Entries the economist books by hand: a payment outside Stripe, a one-off cost. */
export async function record(teamId: string, a: Record<string, unknown>): Promise<string> {
  const source = str(a.source, 41).toLowerCase() || 'manual';
  if (!ID.test(source)) throw new Error('ogiltig source');
  const rows = await toRows(source, a.kind === 'revenue' ? 'revenue' : 'cost', Array.isArray(a.entries) ? (a.entries as EntryIn[]) : []);
  const metrics = toMetrics(source, a.metrics);
  const removed = Array.isArray(a.remove) ? deleteLedger(teamId, source, a.remove.map(String)) : 0;
  if (rows.length) upsertLedger(teamId, rows);
  if (metrics.length) upsertMetrics(teamId, metrics);
  const sek = rows.reduce((s, r) => s + r.amountSek, 0);
  return `${rows.length} rader sparade (${fmt(sek)} kr)${metrics.length ? `, ${metrics.length} mått` : ''}${removed ? `, ${removed} borttagna` : ''}.`;
}

// ---------------------------------------------------------------- sources

export interface SourceState {
  at: string;
  ok: boolean;
  rows: number;
  error: string | null;
}

const stateScope = (teamId: string) => `economy-source:${teamId}`;
const sourceState = (teamId: string, id: string): SourceState | null => {
  const v = getMark(stateScope(teamId), id);
  return v ? (JSON.parse(v) as SourceState) : null;
};

/**
 * Runs a source's script and books what it prints. Never throws: the outcome is
 * its state. A failure on a scheduled run (or the owner's Hämta nu) becomes a
 * card for the economist; not when the economist runs it while working on it.
 */
const runs = new Map<string, Promise<SourceState>>();

export function runSource(team: Team, source: Source, opts: { byEconomist?: boolean } = {}): Promise<SourceState> {
  // One run per source at a time: the schedule, Hämta nu and the economist queue behind each other,
  // so an older run can never book its amounts or its state over a newer one.
  const key = `${team.id}/${source.id}`;
  const next = (runs.get(key) ?? Promise.resolve()).catch(() => undefined).then(() => runSourceNow(team, source, opts));
  runs.set(key, next);
  void next.finally(() => {
    if (runs.get(key) === next) runs.delete(key);
  });
  return next;
}

async function runSourceNow(team: Team, source: Source, opts: { byEconomist?: boolean }): Promise<SourceState> {
  let state: SourceState;
  let output = '';
  try {
    const env: NodeJS.ProcessEnv = {
      ...identityEnv({ account: team.account, azureConfigDir: team.azurePortalConfigDir ?? team.azureConfigDir }),
      ...infraEnv(team),
      CI: '1',
    };
    for (const [k, v] of Object.entries(source.env)) {
      const value = v.startsWith('secret:') ? readSecret(v.slice(7)) : v.startsWith('~') ? expandHome(v) : v;
      if (value === null) throw new Error(`nyckeln ${v.slice(7)} finns inte i nyckelringen`);
      env[k] = value;
    }
    const { stdout } = await run('bash', [scriptPath(team.id, source.id)], { cwd: dirOf(team.id), env, timeout: 180_000, maxBuffer: 32 * 1024 * 1024 });
    output = stdout;
    const parsed = JSON.parse(stdout) as unknown;
    const body = (Array.isArray(parsed) ? { entries: parsed } : parsed) as { entries?: EntryIn[]; metrics?: unknown };
    const rows = await toRows(source.id, source.kind, body.entries ?? []);
    const metrics = toMetrics(source.id, body.metrics);
    if (rows.length) upsertLedger(team.id, rows);
    if (metrics.length) upsertMetrics(team.id, metrics);
    state = { at: new Date().toISOString(), ok: true, rows: rows.length + metrics.length, error: null };
  } catch (err) {
    const e = err as Error & { stderr?: string };
    const why = (e.stderr?.trim() || e.message).split('\n').slice(-6).join('\n').slice(0, 800);
    state = { at: new Date().toISOString(), ok: false, rows: 0, error: output && e instanceof SyntaxError ? `utskriften är inte JSON: ${output.slice(0, 200)}` : why };
  }
  setMark(stateScope(team.id), source.id, JSON.stringify(state));
  if (!state.ok && !opts.byEconomist) {
    handToEconomist(
      team,
      `källan ${source.id}`,
      `Källan ${source.title} under Ekonomi går inte att hämta

Felet (källan "${source.id}", ${source.kind === 'cost' ? 'kostnader' : 'intäkter'}):
${state.error ?? 'okänt'}

Ta reda på varför. Kan du rätta det själv (skriptet, ett ändrat API, fel endpoint), gör det med economy_configure och kör economy_run_source tills det går.
Behövs något av ${OWNER} (en nyckel som saknas eller gått ut, en behörighet, ett konto): avsluta med report needs-you och en guide steg för steg: vilken sida, vad som klickas, vilken behörighet (bara läsning om det går), och var det ska in. Är det en API-nyckel: sätt login.what till tjänsten och nyckelns behörighet, login.fix till "key:<nyckelringsnamnet källan läser>" och login.url till sidan där nyckeln skapas, så får ${OWNER} en knapp som lägger in den. Kör källan igen när ${OWNER} säger att den är inlagd.`,
    );
  }
  return state;
}

export async function runSources(teamId: string, only?: string, opts: { byEconomist?: boolean } = {}): Promise<Record<string, SourceState>> {
  const team = getTeam(teamId);
  if (!team) throw new Error('teamet finns inte');
  const cfg = loadEconomy(teamId);
  const list = only ? cfg.sources.filter((s) => s.id === only) : cfg.sources;
  if (only && !list.length) throw new Error(`källan ${only} finns inte`);
  const out: Record<string, SourceState> = {};
  for (const s of list) out[s.id] = await runSource(team, s, opts);
  checkBudgets(teamId);
  return out;
}

/** Once a day for the daily sources: a script costs no tokens. */
export function startEconomy() {
  const round = async () => {
    for (const team of loadTeams()) {
      const cfg = loadEconomy(team.id);
      if (!cfg.enabled) continue;
      for (const s of cfg.sources.filter((x) => x.every === 'daily')) {
        const last = sourceState(team.id, s.id);
        if (last && Date.now() - Date.parse(last.at) < 20 * 3_600_000) continue;
        await runSource(team, s);
      }
      checkBudgets(team.id);
    }
  };
  const go = () => void round().catch((err) => console.warn(`[economy] ${(err as Error).message}`));
  setTimeout(go, 60_000);
  setInterval(go, 3_600_000);
}

// ---------------------------------------------------------------- the dashboard

const monthOf = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
const fmt = (n: number) => Math.round(n).toLocaleString('sv-SE');

export interface MonthSum {
  month: string;
  cost: Record<string, number>;
  revenue: Record<string, number>;
}

export interface EconomyView {
  enabled: boolean;
  economist: { id: string; name: string } | null;
  config: EconomyConfig;
  months: MonthSum[];
  current: {
    month: string;
    cost: number;
    revenue: number;
    forecast: number;
    /** Day of the month the latest day row is from: what the forecast projects from. */
    throughDay: number;
    daysInMonth: number;
    lastMonthCost: number;
  };
  budgets: (Budget & { spent: number; forecast: number })[];
  plans: (Plan & { subscribersFrom: 'metric' | 'config' | null; net: number; margin: number | null; marginPercent: number | null })[];
  /** Last full month's costs over all paying subscribers. */
  costPerSubscriber: number | null;
  metrics: (MetricRow & { previous: number | null })[];
  sources: (Source & { state: SourceState | null; scriptText: string })[];
  reports: { file: string; title: string; at: string; body: string }[];
  recent: LedgerRow[];
}

function add(to: Record<string, number>, key: string, v: number) {
  to[key] = Math.round(((to[key] ?? 0) + v) * 100) / 100;
}

/** This month: what is booked, and day rows projected over the month. Monthly bills that came last month are expected again. */
function forecastMonth(rows: LedgerRow[], month: string, today: Date) {
  const cost = rows.filter((r) => r.kind === 'cost');
  const thisMonth = cost.filter((r) => r.date.startsWith(month));
  const daysInMonth = new Date(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0).getDate();
  const dayRows = thisMonth.filter((r) => r.date.length === 10);
  const lumps = thisMonth.filter((r) => r.date.length === 7);
  const throughDay = dayRows.length ? Math.max(...dayRows.map((r) => Number(r.date.slice(8, 10)))) : Math.max(1, today.getDate() - 1);
  const daily = (cat: string | null) => dayRows.filter((r) => cat === null || r.category === cat).reduce((s, r) => s + r.amountSek, 0);
  const prev = new Date(Number(month.slice(0, 4)), Number(month.slice(5, 7)) - 2, 1);
  const prevLumps = cost.filter((r) => r.date === monthOf(prev));
  const expected = prevLumps.filter((p) => !lumps.some((l) => l.source === p.source && l.item === p.item));
  const forecastFor = (cat: string | null) => {
    const f = (r: LedgerRow) => cat === null || r.category === cat;
    return (
      lumps.filter(f).reduce((s, r) => s + r.amountSek, 0) +
      expected.filter(f).reduce((s, r) => s + r.amountSek, 0) +
      (daily(cat) / Math.max(1, throughDay)) * daysInMonth
    );
  };
  return { throughDay, daysInMonth, forecastFor, spentFor: (cat: string | null) => thisMonth.filter((r) => cat === null || r.category === cat).reduce((s, r) => s + r.amountSek, 0) };
}

export function economyView(teamId: string): EconomyView {
  const team = getTeam(teamId);
  if (!team) throw new Error('teamet finns inte');
  const cfg = loadEconomy(teamId);
  const today = new Date();
  const months: string[] = [];
  for (let i = 11; i >= 0; i--) months.push(monthOf(new Date(today.getFullYear(), today.getMonth() - i, 1)));
  const rows = listLedger(teamId, months[0]);
  const sums: MonthSum[] = months.map((month) => ({ month, cost: {}, revenue: {} }));
  for (const r of rows) {
    const m = sums.find((s) => s.month === r.date.slice(0, 7));
    if (m) add(r.kind === 'cost' ? m.cost : m.revenue, r.category, r.amountSek);
  }
  const month = months[11];
  const fc = forecastMonth(rows, month, today);
  const total = (o: Record<string, number>) => Object.values(o).reduce((s, v) => s + v, 0);
  const metrics = latestMetrics(teamId);
  const plans = cfg.plans.map((p) => {
    const metric = metrics.find((m) => m.name === `subscribers:${p.id}`);
    const subscribers = metric ? metric.value : p.subscribers;
    const net = p.priceMonthly * (1 - p.feePercent / 100);
    const margin = p.costPerSubscriber === null ? null : net - p.costPerSubscriber;
    return {
      ...p,
      subscribers,
      subscribersFrom: metric ? ('metric' as const) : p.subscribers !== null ? ('config' as const) : null,
      net,
      margin,
      marginPercent: margin === null || net <= 0 ? null : (margin / net) * 100,
    };
  });
  const paying = plans.filter((p) => p.priceMonthly > 0).reduce((s, p) => s + (p.subscribers ?? 0), 0);
  const lastMonthCost = total(sums[10].cost);
  const reports = existsSync(reportsDir(teamId))
    ? readdirSync(reportsDir(teamId))
        .filter((f) => f.endsWith('.md'))
        .map((f) => {
          const body = readFileSync(join(reportsDir(teamId), f), 'utf8');
          return { file: f, title: /^#\s+(.+)$/m.exec(body)?.[1] ?? f.replace(/\.md$/, ''), at: statSync(join(reportsDir(teamId), f)).mtime.toISOString(), body };
        })
        .sort((a, b) => b.file.localeCompare(a.file))
        .slice(0, 30)
    : [];
  const economist = economistOf(team);
  return {
    enabled: cfg.enabled,
    economist: economist ? { id: economist.id, name: economist.nick || economist.name } : null,
    config: cfg,
    months: sums,
    current: {
      month,
      cost: total(sums[11].cost),
      revenue: total(sums[11].revenue),
      forecast: Math.round(fc.forecastFor(null)),
      throughDay: fc.throughDay,
      daysInMonth: fc.daysInMonth,
      lastMonthCost,
    },
    budgets: cfg.budgets.map((b) => ({ ...b, spent: Math.round(fc.spentFor(b.category)), forecast: Math.round(fc.forecastFor(b.category)) })),
    plans,
    costPerSubscriber: paying > 0 && lastMonthCost > 0 ? lastMonthCost / paying : null,
    metrics,
    sources: cfg.sources.map((s) => ({
      ...s,
      state: sourceState(teamId, s.id),
      scriptText: existsSync(scriptPath(teamId, s.id)) ? readFileSync(scriptPath(teamId, s.id), 'utf8') : '',
    })),
    reports,
    recent: [...rows].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, 40),
  };
}

/**
 * Something in the tab that needs looking at becomes a card for the economist,
 * not a bare notice: the economist finds out why and comes back to the owner
 * with what to do. One open card per thing.
 */
function handToEconomist(team: Team, tag: string, brief: string) {
  const economist = economistOf(team);
  if (!economist) {
    const notice = addNotice(team.id, null, `Ekonomi: ${brief.split('\n')[0]}. Teamet har ingen ekonom som kan ta det.`);
    bus.emit({ type: 'notice', notice });
    return;
  }
  const marker = `[ekonomi: ${tag}]`;
  const open = listSubtasks().some((s) => s.team === team.id && s.agent === economist.id && s.status !== 'done' && s.status !== 'failed' && s.brief.includes(marker));
  if (!open) submitTask(team.id, `${brief}\n\n${marker}`, economist.id);
}

/** A card once a month per budget whose forecast goes over it. */
function checkBudgets(teamId: string) {
  const view = economyView(teamId);
  for (const b of view.budgets) {
    if (b.monthly < 0 || b.forecast <= b.monthly) continue;
    const key = `${b.id}:${view.current.month}`;
    if (getMark(`economy-budget:${teamId}`, key) !== undefined) continue;
    setMark(`economy-budget:${teamId}`, key);
    const team = getTeam(teamId);
    if (!team) continue;
    handToEconomist(
      team,
      `budgeten ${b.id}`,
      `${b.title} ser ut att gå över budgeten i ${view.current.month}

Prognosen är ${fmt(b.forecast)} kr mot budgeten ${fmt(b.monthly)} kr. Ta reda på vad som driver det (vilka poster, vilken tjänst, sedan när) och vad som går att göra. Avsluta med report needs-you: question = vad som hänt och ditt förslag; options = förslagen, t.ex. "Höj budgeten till … kr", "Gör åtgärden …", "Låt det vara".`,
    );
  }
}

export function saveReport(teamId: string, title: string, body: string): string {
  const t = str(title, 120);
  if (!t || !body.trim()) throw new Error('title och body krävs');
  mkdirSync(reportsDir(teamId), { recursive: true });
  const day = new Date().toISOString().slice(0, 10);
  const name = `${day}-${t.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60)}.md`;
  const text = body.trimStart().startsWith('# ') ? body : `# ${t}\n\n${body}`;
  writeFileSync(join(reportsDir(teamId), name), text.endsWith('\n') ? text : `${text}\n`);
  return name;
}

// ---------------------------------------------------------------- the economist's prompt

export const FORMAT = `Ett källskript skriver ut JSON på stdout och inget annat (loggar till stderr):
{"entries": [{"date": "2026-11-03", "amount": 12.4, "currency": "USD", "item": "Azure App Service", "category": "Drift"}],
 "metrics": [{"name": "subscribers:pro", "date": "2026-11-03", "value": 42}]}
- date: YYYY-MM-DD för en dags kostnad, YYYY-MM för en månadsfaktura (räknas som hela månaden och antas återkomma i prognosen).
- amount i valfri valuta med currency (SEK, USD, EUR …): kontrollrummet räknar om till SEK med ECB:s kurs för dagen. Belopp exklusive moms.
- item: tjänsten eller posten. category: gruppen i staplarna (håll få: Drift, AI, Verktyg, Butiksavgifter, Intäkter …).
- kind: "cost" eller "revenue" (annars källans). key: unik per rad i källan (standard date|item); samma key skrivs över, så ett skript kan hämta de senaste 35 dagarna varje gång.
- plan: plan-id på en intäktsrad. metrics: mått över tid; "subscribers:<plan-id>" sätter planens antal betalande, andra (active_users, ai_calls, storage_gb) syns i fliken och hjälper dig räkna kostnad per användare.`;

export function economySection(team: Team, role: Role): string {
  if (!isEconomist(role)) return '';
  const cfg = loadEconomy(team.id);
  if (!cfg.enabled) return '';
  const dir = dirOf(team.id);
  return `## Ekonomifliken (du sköter den)

Projektet har en Ekonomi-flik som visar kostnader och intäkter per månad, budget mot utfall, prenumerationsplanernas marginal, mått och dina rapporter. Allt där kommer från dig: det finns inga formulär. Ägaren ber dig i klartext, och du ställer in det med verktygen economy_*. Underlaget ligger i ${dir} (utanför git; lägg aldrig siffror i repot).

- **Källor** (economy_configure sources): ett bash-skript per tjänst som hämtar kostnader eller intäkter över deras API eller CLI (az, gh, curl mot Stripe, RevenueCat, App Store Connect, Google Play, OpenAI, Vercel …). Kontrollrummet kör dem en gång om dygnet utan att det kostar tokens. Testa alltid med economy_run_source innan du är klar. Nycklar ligger i nyckelringen, aldrig i skriptet: env {"STRIPE_KEY": "secret:control-room-${team.id}-stripe"}; saknas nyckeln eller har den gått ut: report needs-you med en guide steg för steg (vilken sida, vad som klickas, vilken behörighet, helst bara läsning) och login: what = tjänsten och behörigheten, fix = "key:<nyckelringsnamnet>", url = sidan där nyckeln skapas. Då får ägaren en knapp som lägger in nyckeln. Skripten får bara läsa.
- **Manuella poster** (economy_record): en betalning utanför Stripe, en engångskostnad, en faktura ägaren berättar om. Fråga hellre än gissa datum och belopp.
- **Budgetar** (budgets): SEK per månad, per kategori eller totalt. Går prognosen över får du ett kort om det.
- **Planer** (plans): pris per månad ex moms, kanal och avgift, antal betalande (från mått eller angivet), och din uppskattning costPerSubscriber med assumptions: vad en abonnent på planen kostar i drift. Räkna från riktiga kostnader och mått; visa hur i en rapport.
- **Rapporter** (economy_save_report): analyser, prognoser, budgetförslag, uppskalningskalkyler och prisförslag. Ägaren ska kunna ta ställning efter att ha läst första skärmen. Markdown, och fliken visar den som ett dokument:
  - \`# Titel\` först, sedan \`> [!slutsats]\` med slutsatsen i en eller två meningar, ett \`kpi\`-block med 2–4 nyckeltal och \`> [!beslut]\` med det ägaren ska bestämma som en numrerad lista (varje punkt ett konkret ja/nej).
  - Avsnitt med \`##\` (de blir innehållsförteckningen). Korta stycken, en tanke per stycke, punktlistor för uppräkningar. Fetstil bara på det viktigaste.
  - Tabeller (\`| a | b |\` med \`|---|---:|\`) för allt som jämförs: siffror i egna kolumner med enheten i rubriken, högerställda. En rad vars första cell är helt i fetstil markeras (rekommendationen, totalen). Negativa tal med minustecken (−) blir röda.
  - Faktarutor: \`> [!obs]\`, \`> [!risk]\`, \`> [!rekommendation]\`, \`> [!antagande]\`; text efter taggen blir rubrik.
  - Nyckeltal: \`\`\`kpi\` med en rad per tal: \`Etikett | Värde | förklaring | bra/dålig\` (sista fältet valfritt).
  - Diagram: \`\`\`chart\` med JSON: {"type": "bar" | "stacked" | "hbar" | "line", "title", "unit": "kr" | "%" | …, "labels": [...], "series": [{"name", "values": [...]}], "target": {"value", "label"}, "note": "källa eller formel"}. En serie går att skriva {"data": {"Basic": 61, "Pro": 58}}. Staplar för jämförelser, hbar när etiketterna är långa, line för utveckling över tid, stacked för delar av en total; target för krav, budget eller break-even. Högst sex serier, ett diagram per fråga och en mening om vad det visar. Diagrammet ersätter inte tabellen när exakta siffror behövs.
  - Sist \`## Antaganden\` som punktlista.
- **Anteckningar** (notes): det du behöver minnas om affären, faktureringen och beslut.
- **Avstämning**: ett kort från ägaren slutar aldrig tyst. Avsluta med report needs-you: question = avstämningen (vad du gjorde, siffrorna, slutsatsen, vad som återstår), kort och med det viktigaste först; options = rimliga nästa steg plus "Bra, klart". Säger ägaren klart: report done med samma sammanfattning. Kort som kontrollrummet själv skapar (en källa som slutat fungera, en budget som spricker) avslutas likadant när ägaren behöver göra eller bestämma något; har du löst det själv räcker report done med vad som var fel och vad du gjorde.
- **Ekonomkonsulten** ser inte fliken själv: när du frågar den (consult), ta med de siffror ur economy_read den behöver.

${FORMAT}

Läget nu: ${cfg.sources.length} källor, ${cfg.budgets.length} budgetar, ${cfg.plans.length} planer. Läs economy_read innan du ändrar.${cfg.notes ? `\n\nDina anteckningar:\n${cfg.notes}` : ''}`;
}
