import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { APP_ROOT, TEAMS_DIR } from './config.ts';
import { listGrowthRuns, listGrowthSnapshots, saveGrowthSnapshot, setGrowthRun } from './db.ts';
import { withOwner } from './owner.ts';
import { addRoleFromTemplate } from './project.ts';
import { getTeam, loadTeams, type InfraItem, type Team } from './roles.ts';
import { readSecretAsync } from './secrets.ts';

/**
 * The Tillväxt page: the business in numbers. A source is an infrastructure
 * item with `metrics` (an endpoint the app itself serves, see FORMAT). It is
 * read once an hour and one snapshot per source and day is kept in the
 * database, so the changes over 7 and 30 days are computed from what was seen
 * since the source was added. Only aggregates are read and stored: plan
 * names and counts, never single customers.
 *
 * FORMAT, the JSON an `http` source returns (every part is optional):
 *   { plans: [{ plan, users, paying }], mrr: 842300 | { SEK: 842300, EUR: 12480 }, currency: "SEK",
 *     visits7d, signups7d, activated7d, newPaying7d,
 *     trials: [{ day: "2026-12-09", plan, count }], cancels: [{ plan, d7, d30 }] }
 */

export interface Snapshot {
  plans: { plan: string; users: number | null; paying: number | null }[];
  mrr: Record<string, number>;
  funnel: { visits: number | null; signups: number | null; activated: number | null; newPaying: number | null };
  trials: { day: string; plan: string; count: number }[] | null;
  cancels: { plan: string; d7: number; d30: number | null }[] | null;
}

const dirOf = (teamId: string) => join(TEAMS_DIR, teamId, 'growth');
const configPath = (teamId: string) => join(dirOf(teamId), 'growth.json');

export function growthEnabled(teamId: string): boolean {
  try {
    return existsSync(configPath(teamId)) && JSON.parse(readFileSync(configPath(teamId), 'utf8')).enabled === true;
  } catch {
    return false;
  }
}

/** Turns the tab on or off. On: the team gets the growth role from the library if it has none. */
export function setGrowthEnabled(teamId: string, enabled: boolean): { addedRole: string | null } {
  const team = getTeam(teamId);
  if (!team) throw new Error('teamet finns inte');
  mkdirSync(dirOf(teamId), { recursive: true });
  writeFileSync(`${configPath(teamId)}.tmp`, `${JSON.stringify({ enabled }, null, 2)}\n`);
  renameSync(`${configPath(teamId)}.tmp`, configPath(teamId));
  let addedRole: string | null = null;
  if (enabled && !team.roles.some((r) => r.id === 'growth' || /tillväxt|growth/i.test(r.name))) {
    try {
      addedRole = addRoleFromTemplate(teamId, 'growth');
    } catch {
      /* the tab works without the role */
    }
  }
  return { addedRole };
}

/**
 * The start analysis as the library has it today. A team that got the role earlier keeps its own copy,
 * so the card carries the steps itself instead of pointing at a role text that may be older.
 */
export function startSteps(): string {
  try {
    const source = readFileSync(join(APP_ROOT, 'library', 'roles', 'growth.md'), 'utf8').replace(/\r\n/g, '\n');
    const section = (title: string) => new RegExp(`^## ${title}\n([\\s\\S]*?)(?=^## |(?![\\s\\S]))`, 'm').exec(source)?.[0].trim() ?? '';
    return withOwner([section('Läs in dig först'), section('Kom igång')].filter(Boolean).join('\n\n'));
  } catch {
    return '';
  }
}

const sources = (team: Team): InfraItem[] => team.infraItems.filter((i) => i.metrics && !i.suggested);

// ---------------------------------------------------------------- reading a source

const count = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : null);
const text = (v: unknown, max = 120) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const CURRENCY = /^[A-Z]{3}$/;

/** What an endpoint returned, cut down to the numbers the page shows. Anything else is dropped. */
export function normalize(raw: unknown): Snapshot {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const plans = (Array.isArray(r.plans) ? r.plans : []).slice(0, 50).flatMap((p) => {
    const o = (p ?? {}) as Record<string, unknown>;
    const plan = text(o.plan);
    return plan ? [{ plan, users: count(o.users), paying: count(o.paying) }] : [];
  });
  const mrr: Record<string, number> = {};
  if (typeof r.mrr === 'number' && Number.isFinite(r.mrr)) mrr[CURRENCY.test(String(r.currency)) ? String(r.currency) : 'SEK'] = Math.round(r.mrr);
  else if (r.mrr && typeof r.mrr === 'object')
    for (const [c, v] of Object.entries(r.mrr as Record<string, unknown>)) if (CURRENCY.test(c) && typeof v === 'number' && Number.isFinite(v)) mrr[c] = Math.round(v);
  const trials = Array.isArray(r.trials)
    ? r.trials.slice(0, 200).flatMap((t) => {
        const o = (t ?? {}) as Record<string, unknown>;
        const day = text(o.day, 10);
        const n = count(o.count);
        return /^\d{4}-\d{2}-\d{2}$/.test(day) && n !== null ? [{ day, plan: text(o.plan), count: n }] : [];
      })
    : null;
  const cancels = Array.isArray(r.cancels)
    ? r.cancels.slice(0, 50).flatMap((c) => {
        const o = (c ?? {}) as Record<string, unknown>;
        const d7 = count(o.d7);
        return text(o.plan) && d7 !== null ? [{ plan: text(o.plan), d7, d30: count(o.d30) }] : [];
      })
    : null;
  return {
    plans,
    mrr,
    funnel: { visits: count(r.visits7d), signups: count(r.signups7d), activated: count(r.activated7d), newPaying: count(r.newPaying7d) },
    trials,
    cancels,
  };
}

async function fetchSource(item: InfraItem): Promise<Snapshot> {
  const m = item.metrics;
  if (!m) throw new Error('källan saknar adress');
  const headers: Record<string, string> = { accept: 'application/json' };
  if (m.secret) {
    const token = await readSecretAsync(m.secret);
    if (!token) throw new Error(`nyckeln ${m.secret} finns inte i nyckelringen`);
    headers.authorization = `Bearer ${token}`;
  }
  const res = await fetch(m.url, { headers, signal: AbortSignal.timeout(15_000), redirect: 'error' });
  if (!res.ok) throw new Error(`${res.status}${res.status === 401 || res.status === 403 ? ', nyckeln godtas inte' : ''}`);
  const body = await res.text();
  if (body.length > 1_000_000) throw new Error('svaret är för stort');
  try {
    return normalize(JSON.parse(body));
  } catch {
    throw new Error('svaret är inte JSON');
  }
}

const dayOf = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

const running = new Set<string>();

/** Reads every source of the team once and stores today's snapshot. */
export async function refreshGrowth(teamId: string): Promise<void> {
  const team = getTeam(teamId);
  if (!team || running.has(teamId)) return;
  running.add(teamId);
  try {
    await Promise.all(
      sources(team).map(async (item) => {
        try {
          saveGrowthSnapshot(teamId, item.id, dayOf(), await fetchSource(item));
          setGrowthRun(teamId, item.id, true, null);
        } catch (err) {
          setGrowthRun(teamId, item.id, false, (err as Error).message.slice(0, 300));
        }
      }),
    );
  } finally {
    running.delete(teamId);
  }
}

export const isRefreshing = (teamId: string) => running.has(teamId);

export function startGrowth() {
  const round = async () => {
    for (const team of loadTeams()) if (growthEnabled(team.id) && sources(team).length) await refreshGrowth(team.id);
  };
  const go = () => void round().catch((err) => console.warn(`[growth] ${(err as Error).message}`));
  setTimeout(go, 90_000);
  setInterval(go, 3_600_000);
}

// ---------------------------------------------------------------- the page

function merge(parts: Snapshot[]): Snapshot {
  const plans = new Map<string, Snapshot['plans'][number]>();
  const mrr: Record<string, number> = {};
  const funnel: Snapshot['funnel'] = { visits: null, signups: null, activated: null, newPaying: null };
  let trials: Snapshot['trials'] = null;
  const cancels = new Map<string, NonNullable<Snapshot['cancels']>[number]>();
  let anyCancels = false;
  for (const s of parts) {
    for (const p of s.plans) if (!plans.has(p.plan)) plans.set(p.plan, p);
    for (const [c, v] of Object.entries(s.mrr)) mrr[c] = (mrr[c] ?? 0) + v;
    for (const k of Object.keys(funnel) as (keyof Snapshot['funnel'])[]) funnel[k] ??= s.funnel[k];
    if (s.trials) trials = [...(trials ?? []), ...s.trials];
    if (s.cancels) {
      anyCancels = true;
      for (const c of s.cancels) if (!cancels.has(c.plan)) cancels.set(c.plan, c);
    }
  }
  return { plans: [...plans.values()], mrr, funnel, trials, cancels: anyCancels ? [...cancels.values()] : null };
}

const addDays = (day: string, n: number) => {
  const d = new Date(`${day}T12:00:00`);
  d.setDate(d.getDate() + n);
  return dayOf(d);
};
const daysBetween = (a: string, b: string) => Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 86_400_000);

export interface GrowthView {
  enabled: boolean;
  /** The start analysis from the library, sent with the start card. */
  startSteps: string;
  sources: { id: string; title: string }[];
  /** none: no source; fetching: a source but nothing read yet; ok: numbers to show. */
  state: 'none' | 'fetching' | 'ok';
  refreshing: boolean;
  today: string;
  /** The day of the first snapshot, and how many days of history there are. */
  since: string | null;
  historyDays: number;
  /** The newest successful read of any source. */
  readAt: string | null;
  errors: { source: string; title: string; error: string; okAt: string | null; nextTryMinutes: number }[];
  plans: { plan: string; users: number | null; u7: number | null; u30: number | null; paying: number | null; p7: number | null; p30: number | null }[];
  mrr: { currency: string; value: number; d30: number | null; series: number[]; days: string[] }[];
  funnel: Snapshot['funnel'];
  trials: { day: string; plan: string; count: number }[] | null;
  cancels: { plan: string; d7: number; d30: number | null }[] | null;
}

export function growthView(teamId: string): GrowthView {
  const team = getTeam(teamId);
  const items = team ? sources(team) : [];
  const runs = listGrowthRuns(teamId);
  const snaps = listGrowthSnapshots(teamId).filter((s) => items.some((i) => i.id === s.source));
  const today = dayOf();
  const base = { enabled: growthEnabled(teamId), startSteps: startSteps(), sources: items.map((i) => ({ id: i.id, title: i.title })), refreshing: running.has(teamId), today };
  const empty = { since: null, historyDays: 0, readAt: null, errors: [], plans: [], mrr: [], funnel: { visits: null, signups: null, activated: null, newPaying: null }, trials: null, cancels: null };
  if (!items.length) return { ...base, state: 'none', ...empty };
  const errors = runs
    .filter((r) => !r.ok && items.some((i) => i.id === r.source))
    .map((r) => ({
      source: r.source,
      title: items.find((i) => i.id === r.source)?.title ?? r.source,
      error: r.error ?? 'okänt fel',
      okAt: r.okAt,
      nextTryMinutes: Math.max(1, 60 - Math.round((Date.now() - Date.parse(r.at)) / 60_000)),
    }));
  if (!snaps.length) return { ...base, state: errors.length ? 'ok' : 'fetching', ...empty, errors };
  const at = (day: string): Snapshot | null => {
    const parts = items.flatMap((i) => {
      const own = snaps.filter((s) => s.source === i.id && s.day <= day);
      return own.length ? [own[own.length - 1].data as Snapshot] : [];
    });
    return parts.length ? merge(parts) : null;
  };
  const days = [...new Set(snaps.map((s) => s.day))];
  const last = days[days.length - 1];
  const now = at(last) as Snapshot;
  const since = days[0];
  const historyDays = daysBetween(since, today);
  const before = (n: number) => (since <= addDays(today, -n) ? at(addDays(today, -n)) : null);
  const [b7, b30] = [before(7), before(30)];
  const diff = (a: number | null, b: number | null | undefined) => (a === null || b === null || b === undefined ? null : a - b);
  const plans = now.plans.map((p) => {
    const old = (s: Snapshot | null) => s?.plans.find((x) => x.plan === p.plan);
    return { plan: p.plan, users: p.users, u7: diff(p.users, old(b7)?.users), u30: diff(p.users, old(b30)?.users), paying: p.paying, p7: diff(p.paying, old(b7)?.paying), p30: diff(p.paying, old(b30)?.paying) };
  });
  const recent = days.filter((d) => d >= addDays(today, -30));
  const mrr = Object.entries(now.mrr).map(([currency, value]) => {
    const was = b30?.mrr[currency];
    const series = recent.map((d) => at(d)?.mrr[currency]).filter((v): v is number => typeof v === 'number');
    return {
      currency,
      value,
      d30: was ? Math.round(((value - was) / was) * 1000) / 10 : null,
      series,
      days: recent.filter((d) => typeof at(d)?.mrr[currency] === 'number'),
    };
  });
  const cancels = now.cancels?.map((c) => ({ ...c, d30: historyDays >= 30 ? c.d30 : null })) ?? null;
  const readAt = runs.map((r) => r.okAt).filter((x): x is string => Boolean(x)).sort().pop() ?? null;
  const horizon = addDays(today, 7);
  const trials = now.trials?.filter((t) => t.day >= today && t.day <= horizon).sort((a, b) => a.day.localeCompare(b.day)) ?? null;
  return { ...base, state: 'ok', since, historyDays, readAt, errors, plans, mrr, funnel: now.funnel, trials, cancels };
}

// ---------------------------------------------------------------- the portfolio

export interface PortfolioRow {
  team: string;
  name: string;
  paying: number | null;
  payingD30: number | null;
  mrr: { currency: string; value: number; d30: number | null }[];
  /** The 30-day line of the first currency. */
  series: number[];
  note: string | null;
  warn: boolean;
}

export function portfolio(): PortfolioRow[] {
  const rows: PortfolioRow[] = [];
  for (const team of loadTeams()) {
    if (!growthEnabled(team.id)) continue;
    const v = growthView(team.id);
    if (v.state !== 'ok' || !v.sources.length) continue;
    const sum = (k: 'paying' | 'p30') => (v.plans.some((p) => p[k] !== null) ? v.plans.reduce((a, p) => a + (p[k] ?? 0), 0) : null);
    const err = v.errors[0];
    const note = err
      ? `Källan svarar inte${err.okAt ? ` · siffror från ${new Date(err.okAt).toLocaleDateString('sv-SE', { day: 'numeric', month: 'short' }).replace('.', '')}` : ''}`
      : v.mrr.length > 1
        ? 'Flera valutor'
        : v.historyDays < 30 && v.since
          ? `Historik sedan ${new Date(`${v.since}T12:00:00`).toLocaleDateString('sv-SE', { day: 'numeric', month: 'short' }).replace('.', '')}`
          : null;
    rows.push({ team: team.id, name: team.name, paying: sum('paying'), payingD30: sum('p30'), mrr: v.mrr.map(({ currency, value, d30 }) => ({ currency, value, d30 })), series: v.mrr[0]?.series ?? [], note, warn: Boolean(err) });
  }
  return rows;
}
