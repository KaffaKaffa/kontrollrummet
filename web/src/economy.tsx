import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { post, type Board, type Role, type Subtask, type Team } from './api.ts';
import { ReportSheet } from './report.tsx';
import { Avatar, CardDetail, Composer } from './ui.tsx';

// Mirrors EconomyView in server/economy.ts.
interface Source {
  id: string;
  title: string;
  kind: 'cost' | 'revenue';
  every: 'daily' | 'manual';
  notes: string;
  env: Record<string, string>;
  state: { at: string; ok: boolean; rows: number; error: string | null } | null;
  scriptText: string;
}
interface Budget {
  id: string;
  title: string;
  category: string | null;
  monthly: number;
  spent: number;
  forecast: number;
}
interface Plan {
  id: string;
  name: string;
  priceMonthly: number;
  channel: string;
  feePercent: number;
  subscribers: number | null;
  subscribersFrom: 'metric' | 'config' | null;
  costPerSubscriber: number | null;
  assumptions: string;
  net: number;
  margin: number | null;
  marginPercent: number | null;
}
interface LedgerRow {
  source: string;
  key: string;
  kind: 'cost' | 'revenue';
  date: string;
  category: string;
  item: string;
  plan: string | null;
  amount: number;
  currency: string;
  amountSek: number;
  note: string | null;
  updatedAt: string;
}
interface MonthSum {
  month: string;
  cost: Record<string, number>;
  revenue: Record<string, number>;
}
interface View {
  enabled: boolean;
  economist: { id: string; name: string } | null;
  config: { notes: string };
  months: MonthSum[];
  current: { month: string; cost: number; revenue: number; forecast: number; throughDay: number; daysInMonth: number; lastMonthCost: number };
  budgets: Budget[];
  plans: Plan[];
  costPerSubscriber: number | null;
  metrics: { source: string; name: string; date: string; value: number; previous: number | null }[];
  sources: Source[];
  reports: { file: string; title: string; at: string; body: string }[];
  recent: LedgerRow[];
}

const kr = (n: number) => `${Math.round(n).toLocaleString('sv-SE')} kr`;
const short = (n: number) => (Math.abs(n) >= 10_000 ? `${Math.round(n / 1000).toLocaleString('sv-SE')} tkr` : kr(n));
const monthName = (m: string, long = false) =>
  new Date(Number(m.slice(0, 4)), Number(m.slice(5, 7)) - 1, 1).toLocaleString('sv-SE', long ? { month: 'long', year: 'numeric' } : { month: 'short' }).replace('.', '');
const sum = (o: Record<string, number>) => Object.values(o).reduce((s, v) => s + v, 0);
const when = (iso: string) => new Date(iso).toLocaleString('sv-SE', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

/** Categorical slots in fixed order; the eighth is "Övrigt" when there are more. */
const SLOTS = 8;
const slot = (i: number) => `var(--eco-${i + 1})`;

const IDEAS = [
  'Sätt upp källor som hämtar våra driftkostnader varje dag (molnet, GitHub och de tjänster vi betalar för).',
  'Hämta intäkterna från Stripe och apparnas butiker, per plan.',
  'Lägg in våra prenumerationsplaner och räkna ut vad en abonnent på varje plan kostar i drift.',
  'Föreslå en månadsbudget utifrån de senaste månaderna.',
];

export function Economy({ team, board, loadEvents }: { team: Team; board: EconomyBoard; loadEvents: (id: number) => Promise<void> }) {
  const [view, setView] = useState<View | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(() => {
    fetch(`/api/teams/${team.id}/economy`)
      .then(async (r) => {
        const body = (await r.json()) as View & { error?: string };
        if (!r.ok) throw new Error(body.error ?? `HTTP ${r.status}`);
        setView(body);
        setError(null);
      })
      .catch((err: Error) => setError(err.message));
  }, [team.id]);
  useEffect(() => {
    load();
    const t = setInterval(load, 30_000);
    return () => clearInterval(t);
  }, [load]);

  const [picked, setPicked] = useState<number | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const refresh = async () => {
    setRefreshing(true);
    try {
      await post(`/api/teams/${team.id}/economy/refresh`);
      // The sources run in the background; look again a few times.
      for (const ms of [3000, 10_000, 30_000]) setTimeout(load, ms);
      setTimeout(() => setRefreshing(false), 10_000);
    } catch (err) {
      setError((err as Error).message);
      setRefreshing(false);
    }
  };

  if (!view) return <p className="empty">{error ?? 'Hämtar …'}</p>;
  const hasData = view.months.some((m) => sum(m.cost) || sum(m.revenue));
  const hasRevenue = view.months.some((m) => sum(m.revenue));
  const c = view.current;
  const change = c.lastMonthCost > 0 ? ((c.forecast - c.lastMonthCost) / c.lastMonthCost) * 100 : null;

  return (
    <div className="eco-layout">
    <div className="economy">
      <header className="releases-head">
        <div>
          <p className="eyebrow">Ekonomi</p>
          <h2>{monthName(c.month, true)}</h2>
        </div>
        {view.sources.length > 0 && (
          <button type="button" className="btn" disabled={refreshing} onClick={() => void refresh()}>
            {refreshing ? 'Hämtar …' : 'Hämta nu'}
          </button>
        )}
      </header>


      {error && <p className="settings-note">{error}</p>}
      {view.economist && !view.sources.length && !hasData && <Start team={team} economist={view.economist} pick={setPicked} />}

      {hasData && (
        <div className="eco-tiles">
          <Tile label="Kostnad hittills" value={kr(c.cost)} sub={`t.o.m. dag ${c.throughDay} av ${c.daysInMonth}`} />
          <Tile
            label="Prognos för månaden"
            value={kr(c.forecast)}
            sub={change === null ? 'ingen jämförelse än' : `${change >= 0 ? '+' : '−'}${Math.abs(Math.round(change))} % mot förra månaden (${kr(c.lastMonthCost)})`}
          />
          {hasRevenue && <Tile label="Intäkter hittills" value={kr(c.revenue)} sub={`resultat hittills ${kr(c.revenue - c.cost)}`} />}
          {view.costPerSubscriber !== null && <Tile label="Kostnad per betalande" value={kr(view.costPerSubscriber)} sub="förra månadens kostnader / betalande" />}
        </div>
      )}

      {hasData && <CostChart months={view.months} />}
      {hasRevenue && <ResultChart months={view.months} />}
      {view.budgets.length > 0 && <Budgets budgets={view.budgets} />}
      {view.plans.length > 0 && <Plans plans={view.plans} />}
      {view.metrics.length > 0 && <Metrics metrics={view.metrics} />}
      {view.reports.length > 0 && <Reports reports={view.reports} />}
      {view.sources.length > 0 && <Sources sources={view.sources} />}
      {view.recent.length > 0 && <Recent rows={view.recent} />}
    </div>
    <Panel team={team} economist={view.economist} board={board} loadEvents={loadEvents} picked={picked} pick={setPicked} />
    </div>
  );
}

// ---------------------------------------------------------------- the economist, beside the numbers

/** What the page needs of the board: the economist's cards and their conversations, live. */
export type EconomyBoard = Pick<Board, 'subtasks' | 'events' | 'generation' | 'owner'> & { roles: Role[] };

/**
 * The economist's side panel: ask something new, pick one of its recent cards,
 * and follow and answer the card's conversation without leaving the numbers.
 */
function Panel({
  team,
  economist,
  board,
  loadEvents,
  picked,
  pick,
}: {
  team: Team;
  economist: View['economist'];
  board: EconomyBoard;
  loadEvents: (id: number) => Promise<void>;
  picked: number | null;
  pick: (id: number) => void;
}) {
  const role = economist ? board.roles.find((r) => r.id === economist.id) : undefined;
  const mine = economist
    ? board.subtasks.filter((s) => s.team === team.id && s.agent === economist.id && s.parentId === null).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    : [];
  // Without a pick: what waits for the owner first, then what runs, then the latest.
  const open =
    mine.find((s) => s.id === picked) ??
    (picked === null ? (mine.find((s) => s.status === 'needs-you') ?? mine.find((s) => s.status === 'running' || s.status === 'queued') ?? mine[0]) : undefined);
  if (!economist) {
    return (
      <aside className="eco-panel">
        <p className="settings-note">Teamet har ingen ekonom. Stäng av och slå på fliken igen under Inställningar så läggs en till.</p>
      </aside>
    );
  }
  return (
    <aside className="eco-panel" aria-label={`${economist.name}, ekonomen`}>
      <div className="eco-panel-head">
        <Avatar team={team.id} role={role} size="sm" />
        <h3>Be {economist.name}</h3>
      </div>
      <Composer
        draftKey={`economy:${team.id}`}
        rows={2}
        placeholder="En ny fråga, t.ex. en manuell betalning på 2 400 kr kom in i dag"
        submitLabel="Ny fråga"
        onSubmit={async (text) => {
          const r = (await ask(team, economist, text)) as { subtask: Subtask };
          pick(r.subtask.id);
        }}
      />
      {mine.length > 0 && (
        <label className="select eco-panel-pick">
          <span>Kort</span>
          <select value={open?.id ?? ''} onChange={(e) => pick(Number(e.target.value))}>
            {mine.slice(0, 20).map((s) => (
              <option key={s.id} value={s.id}>
                {s.status === 'needs-you' ? '● ' : ''}#{s.id} {s.brief.split('\n')[0].slice(0, 60)}
              </option>
            ))}
          </select>
        </label>
      )}
      {open ? (
        <CardDetail
          key={open.id}
          subtask={open}
          role={role}
          team={team.id}
          events={board.events[open.id] ?? []}
          loadEvents={loadEvents}
          generation={board.generation}
          all={board.subtasks}
          owner={board.owner}
        />
      ) : (
        <p className="settings-muted">Svaren och samtalet med {economist.name} syns här.</p>
      )}
    </aside>
  );
}

const ask = (team: Team, economist: NonNullable<View['economist']>, text: string) => post('/api/tasks', { team: team.id, text: text.trim(), agent: economist.id });

/** The empty tab: what the economist can set up, one click away. */
function Start({ team, economist, pick }: { team: Team; economist: NonNullable<View['economist']>; pick: (id: number) => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const go = async (idea: string) => {
    setBusy(true);
    setError(null);
    try {
      const r = (await ask(team, economist, idea)) as { subtask: Subtask };
      pick(r.subtask.id);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="eco-card">
      <h3>Kom igång</h3>
      <p className="settings-note">
        Här står inget än. {economist.name} ställer in allt: var kostnader och intäkter hämtas, budgetar, planer och rapporter. Skriv i panelen vad du vill ha, eller ge {economist.name} något av det här.
      </p>
      <div className="eco-ideas">
        {IDEAS.map((idea) => (
          <button key={idea} type="button" className="btn btn-quiet" disabled={busy} onClick={() => void go(idea)}>
            {idea}
          </button>
        ))}
      </div>
      {error && <p className="composer-error">{error}</p>}
    </section>
  );
}

function Tile({ label, value, sub }: { label: string; value: string; sub: string }) {
  return (
    <div className="eco-tile">
      <span className="channel-label">{label}</span>
      <strong className="num">{value}</strong>
      <small>{sub}</small>
    </div>
  );
}

// ---------------------------------------------------------------- charts

interface Series {
  key: string;
  label: string;
  color: string;
}

function useWidth<T extends HTMLElement>(): [React.RefObject<T | null>, number] {
  const ref = useRef<T>(null);
  const [w, setW] = useState(640);
  useLayoutEffect(() => {
    if (!ref.current) return;
    const ro = new ResizeObserver(([e]) => setW(Math.max(280, Math.floor(e.contentRect.width))));
    ro.observe(ref.current);
    return () => ro.disconnect();
  }, []);
  return [ref, w];
}

/** A rect with only its top corners rounded (the data end); flat at the baseline. */
function topRounded(x: number, y: number, w: number, h: number, r = 4) {
  const rr = Math.min(r, w / 2, h);
  return `M${x},${y + h}V${y + rr}Q${x},${y} ${x + rr},${y}H${x + w - rr}Q${x + w},${y} ${x + w},${y + rr}V${y + h}Z`;
}

function niceMax(v: number) {
  if (v <= 0) return 100;
  const p = 10 ** Math.floor(Math.log10(v));
  return [1, 2, 2.5, 5, 10].map((m) => m * p).find((m) => m >= v)!;
}

/**
 * Monthly bars: stacked (one bar per month, a segment per series) or grouped
 * (a bar per series side by side). Hover a month for its numbers; the table
 * view shows the same.
 */
function Bars({ months, series, values, stacked, title, note }: { months: string[]; series: Series[]; values: Record<string, number>[]; stacked: boolean; title: string; note?: string }) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const [table, setTable] = useState(false);
  const height = 220;
  const pad = { top: 12, right: 8, bottom: 24, left: 56 };
  const plotW = width - pad.left - pad.right;
  const plotH = height - pad.top - pad.bottom;
  // Credits make negative values: they go below a zero line, so the bars show what the table sums.
  const reach = (v: Record<string, number>, sign: 1 | -1) =>
    stacked ? series.reduce((s, x) => s + Math.max(0, sign * (v[x.key] ?? 0)), 0) : Math.max(0, ...series.map((x) => sign * (v[x.key] ?? 0)));
  const max = niceMax(Math.max(...values.map((v) => reach(v, 1))));
  const negRaw = Math.max(...values.map((v) => reach(v, -1)));
  const min = negRaw > 0 ? niceMax(negRaw) : 0;
  const y = (v: number) => (v / (max + min)) * plotH;
  const zero = pad.top + y(max);
  const col = plotW / months.length;
  const barW = Math.min(stacked ? 28 : 14, (col - 8) / (stacked ? 1 : series.length) - (stacked ? 0 : 2));
  const ticks = [...(min > 0 ? [-min, -min / 2] : []), ...[0, 0.25, 0.5, 0.75, 1].map((t) => t * max)];

  return (
    <section className="eco-card">
      <div className="eco-card-head">
        <h3>{title}</h3>
        <button type="button" className="btn btn-quiet" onClick={() => setTable((t) => !t)}>
          {table ? 'Visa diagram' : 'Visa tabell'}
        </button>
      </div>
      {note && <p className="settings-note">{note}</p>}
      {series.length > 1 && (
        <ul className="eco-legend">
          {series.map((s) => (
            <li key={s.key}>
              <span className="eco-swatch" style={{ background: s.color }} />
              {s.label}
            </li>
          ))}
        </ul>
      )}
      {table ? (
        <div className="eco-table-wrap">
          <table className="eco-table">
            <thead>
              <tr>
                <th>Månad</th>
                {series.map((s) => (
                  <th key={s.key}>{s.label}</th>
                ))}
                {stacked && <th>Totalt</th>}
              </tr>
            </thead>
            <tbody>
              {months.map((m, i) => (
                <tr key={m}>
                  <td>{monthName(m, true)}</td>
                  {series.map((s) => (
                    <td key={s.key} className="num">
                      {values[i][s.key] ? kr(values[i][s.key]) : '–'}
                    </td>
                  ))}
                  {stacked && <td className="num">{kr(series.reduce((t, s) => t + (values[i][s.key] ?? 0), 0))}</td>}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="eco-chart" ref={ref} onMouseLeave={() => setHover(null)}>
          <svg width={width} height={height} role="img" aria-label={title}>
            {ticks.map((t) => (
              <g key={t}>
                <line className="eco-grid" x1={pad.left} x2={width - pad.right} y1={zero - y(t)} y2={zero - y(t)} />
                <text className="eco-axis" x={pad.left - 6} y={zero - y(t)} dy="0.32em" textAnchor="end">
                  {short(t)}
                </text>
              </g>
            ))}
            {months.map((m, i) => {
              const cx = pad.left + col * i + col / 2;
              const v = values[i];
              let base = zero;
              let below = zero;
              const shown = series.filter((s) => (v[s.key] ?? 0) > 0);
              return (
                <g key={m} opacity={hover === null || hover === i ? 1 : 0.45}>
                  {stacked
                    ? [
                        ...shown.map((s, j) => {
                          const h = y(v[s.key]);
                          const top = j === shown.length - 1;
                          // A 2px surface gap between segments.
                          const gap = j > 0 ? 2 : 0;
                          const yTop = base - h;
                          const d = top ? topRounded(cx - barW / 2, yTop, barW, Math.max(0, h - gap)) : `M${cx - barW / 2},${base - gap}V${yTop}H${cx + barW / 2}V${base - gap}Z`;
                          base = yTop;
                          return <path key={s.key} d={d} fill={s.color} />;
                        }),
                        ...series
                          .filter((s) => (v[s.key] ?? 0) < 0)
                          .map((s, j) => {
                            const h = y(-v[s.key]);
                            const gap = j > 0 ? 2 : 0;
                            const d = `M${cx - barW / 2},${below + gap}V${below + h}H${cx + barW / 2}V${below + gap}Z`;
                            below += h;
                            return <path key={`${s.key}-neg`} d={d} fill={s.color} />;
                          }),
                      ]
                    : series.map((s, j) => {
                        const val = v[s.key] ?? 0;
                        const h = y(Math.abs(val));
                        const x = cx - (series.length * (barW + 2) - 2) / 2 + j * (barW + 2);
                        if (h <= 0) return null;
                        return val > 0 ? <path key={s.key} d={topRounded(x, zero - h, barW, h)} fill={s.color} /> : <rect key={s.key} x={x} y={zero} width={barW} height={h} fill={s.color} />;
                      })}
                  <text className="eco-axis" x={cx} y={height - 6} textAnchor="middle">
                    {monthName(m)}
                  </text>
                  {/* Hit target: the whole column. */}
                  <rect x={pad.left + col * i} y={pad.top} width={col} height={plotH} fill="transparent" onMouseEnter={() => setHover(i)} />
                </g>
              );
            })}
          </svg>
          {hover !== null && (
            <div className="eco-tip" style={{ left: Math.min(width - 200, Math.max(0, pad.left + col * hover + col / 2 - 100)) }}>
              <strong>{monthName(months[hover], true)}</strong>
              {series
                .filter((s) => values[hover][s.key])
                .map((s) => (
                  <span key={s.key}>
                    <span className="eco-swatch" style={{ background: s.color }} />
                    {s.label}
                    <span className="num">{kr(values[hover][s.key])}</span>
                  </span>
                ))}
              {stacked && series.length > 1 && (
                <span className="eco-tip-total">
                  Totalt <span className="num">{kr(series.reduce((t, s) => t + (values[hover][s.key] ?? 0), 0))}</span>
                </span>
              )}
              {!stacked && values[hover].revenue !== undefined && (
                <span className="eco-tip-total">
                  Resultat <span className="num">{kr((values[hover].revenue ?? 0) - (values[hover].cost ?? 0))}</span>
                </span>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  );
}

function CostChart({ months }: { months: MonthSum[] }) {
  const totals = new Map<string, number>();
  for (const m of months) for (const [k, v] of Object.entries(m.cost)) totals.set(k, (totals.get(k) ?? 0) + v);
  const cats = [...totals.entries()].sort((a, b) => b[1] - a[1]).map(([k]) => k);
  const fold = cats.length > SLOTS;
  const kept = fold ? cats.slice(0, SLOTS - 1) : cats;
  const series: Series[] = kept.map((k, i) => ({ key: k, label: k, color: slot(i) }));
  if (fold) series.push({ key: '__other', label: 'Övrigt', color: slot(SLOTS - 1) });
  const values = months.map((m) => {
    const v: Record<string, number> = {};
    for (const [k, x] of Object.entries(m.cost)) {
      const key = kept.includes(k) ? k : '__other';
      v[key] = (v[key] ?? 0) + x;
    }
    return v;
  });
  return <Bars title="Kostnader per månad" months={months.map((m) => m.month)} series={series} values={values} stacked note="I SEK exklusive moms. Innevarande månad är hittills." />;
}

function ResultChart({ months }: { months: MonthSum[] }) {
  const series: Series[] = [
    { key: 'revenue', label: 'Intäkter', color: slot(2) },
    { key: 'cost', label: 'Kostnader', color: slot(0) },
  ];
  return (
    <Bars
      title="Intäkter mot kostnader"
      months={months.map((m) => m.month)}
      series={series}
      values={months.map((m) => ({ revenue: sum(m.revenue), cost: sum(m.cost) }))}
      stacked={false}
      note="Håll muspekaren över en månad för resultatet."
    />
  );
}

// ---------------------------------------------------------------- budgets, plans, metrics

function Budgets({ budgets }: { budgets: Budget[] }) {
  return (
    <section className="eco-card">
      <h3>Budget denna månad</h3>
      <div className="eco-budgets">
        {budgets.map((b) => {
          // A 0 kr budget: anything forecast at all is over it.
          const status = b.forecast > b.monthly ? 'over' : b.monthly > 0 && b.forecast >= b.monthly * 0.9 ? 'warn' : 'ok';
          const scale = Math.max(b.monthly, b.forecast, 1);
          return (
            <div key={b.id} className="eco-budget">
              <div className="eco-budget-head">
                <strong>{b.title}</strong>
                <span className={`eco-status eco-status-${status}`}>{status === 'over' ? 'Över budget' : status === 'warn' ? 'Nära gränsen' : 'Inom budget'}</span>
              </div>
              <div className="eco-meter" role="img" aria-label={`${kr(b.spent)} hittills, prognos ${kr(b.forecast)}, budget ${kr(b.monthly)}`}>
                <span className="eco-meter-forecast" style={{ width: `${(b.forecast / scale) * 100}%` }} />
                <span className="eco-meter-spent" style={{ width: `${(b.spent / scale) * 100}%` }} />
                <span className="eco-meter-limit" style={{ left: `${(b.monthly / scale) * 100}%` }} />
              </div>
              <small className="num">
                {kr(b.spent)} hittills · prognos {kr(b.forecast)} · budget {kr(b.monthly)}
                {b.category ? ` · ${b.category}` : ' · alla kostnader'}
              </small>
            </div>
          );
        })}
      </div>
    </section>
  );
}

function Plans({ plans }: { plans: Plan[] }) {
  return (
    <section className="eco-card">
      <h3>Prenumerationsplaner</h3>
      <p className="settings-note">Pris per månad exklusive moms. Netto är efter kanalens avgift; marginalen är netto minus vad en abonnent kostar i drift.</p>
      <div className="eco-table-wrap">
        <table className="eco-table">
          <thead>
            <tr>
              <th>Plan</th>
              <th>Pris</th>
              <th>Kanal</th>
              <th>Netto</th>
              <th>Driftkostnad</th>
              <th>Marginal</th>
              <th>Betalande</th>
              <th>Netto per månad</th>
            </tr>
          </thead>
          <tbody>
            {plans.map((p) => (
              <tr key={p.id}>
                <td>
                  <strong>{p.name}</strong>
                  {p.assumptions && <small className="eco-sub">{p.assumptions}</small>}
                </td>
                <td className="num">{kr(p.priceMonthly)}</td>
                <td>
                  {p.channel || '–'}
                  {p.feePercent ? ` (${p.feePercent} %)` : ''}
                </td>
                <td className="num">{kr(p.net)}</td>
                <td className="num">{p.costPerSubscriber === null ? 'ej uppskattad' : kr(p.costPerSubscriber)}</td>
                <td className="num">
                  {p.margin === null ? '–' : (
                    <span className={p.margin < 0 ? 'eco-neg' : undefined}>
                      {kr(p.margin)}
                      {p.marginPercent !== null && ` (${Math.round(p.marginPercent)} %)`}
                      {p.margin < 0 && ' · förlust'}
                    </span>
                  )}
                </td>
                <td className="num">
                  {p.subscribers ?? '–'}
                  {p.subscribersFrom === 'config' && <small className="eco-sub">angivet</small>}
                </td>
                <td className="num">{p.subscribers ? kr(p.net * p.subscribers) : '–'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function Metrics({ metrics }: { metrics: View['metrics'] }) {
  return (
    <section className="eco-card">
      <h3>Mått</h3>
      <div className="eco-tiles">
        {metrics.map((m) => (
          <Tile
            key={`${m.source}-${m.name}`}
            label={m.name}
            value={m.value.toLocaleString('sv-SE')}
            sub={`${m.date}${m.previous !== null && m.previous !== m.value ? ` · förut ${m.previous.toLocaleString('sv-SE')}` : ''}`}
          />
        ))}
      </div>
    </section>
  );
}

// ---------------------------------------------------------------- reports, sources, entries

function Reports({ reports }: { reports: View['reports'] }) {
  const [open, setOpen] = useState<string | null>(null);
  const shown = reports.find((r) => r.file === open);
  return (
    <section className="eco-card">
      <h3>Rapporter</h3>
      <ul className="rep-list">
        {[...reports]
          .sort((a, b) => b.file.localeCompare(a.file))
          .map((r) => (
            <li key={r.file}>
              <button type="button" onClick={() => setOpen(r.file)}>
                <strong>{r.title}</strong>
                <small>{when(r.at)}</small>
              </button>
            </li>
          ))}
      </ul>
      {shown && <ReportSheet title={shown.title} at={shown.at} body={shown.body} onClose={() => setOpen(null)} />}
    </section>
  );
}

function Sources({ sources }: { sources: Source[] }) {
  return (
    <section className="eco-card">
      <h3>Källor</h3>
      <ul className="eco-list">
        {sources.map((s) => (
          <li key={s.id}>
            <details>
              <summary>
                <strong>{s.title}</strong>
                <span className={`eco-status eco-status-${!s.state ? 'idle' : s.state.ok ? 'ok' : 'over'}`}>
                  {!s.state ? 'Inte körd' : s.state.ok ? `Hämtad ${when(s.state.at)}` : `Fel ${when(s.state.at)}`}
                </span>
                <small>
                  {s.kind === 'revenue' ? 'intäkter' : 'kostnader'} · {s.every === 'daily' ? 'varje dygn' : 'vid behov'}
                </small>
              </summary>
              {s.notes && <p className="settings-note">{s.notes}</p>}
              {s.state?.error && <pre className="eco-pre">{s.state.error}</pre>}
              {Object.keys(s.env).length > 0 && (
                <p className="settings-note">
                  Miljö: {Object.entries(s.env).map(([k, v]) => `${k}=${v.startsWith('secret:') ? v : '…'}`).join(', ')}
                </p>
              )}
              <pre className="eco-pre">{s.scriptText || '(inget skript)'}</pre>
            </details>
          </li>
        ))}
      </ul>
    </section>
  );
}

function Recent({ rows }: { rows: LedgerRow[] }) {
  return (
    <section className="eco-card">
      <details>
        <summary>
          <h3>Senaste posterna</h3>
        </summary>
        <div className="eco-table-wrap">
          <table className="eco-table">
            <thead>
              <tr>
                <th>Datum</th>
                <th>Post</th>
                <th>Kategori</th>
                <th>Källa</th>
                <th>Belopp</th>
                <th>SEK</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={`${r.source}-${r.key}`}>
                  <td className="num">{r.date}</td>
                  <td>
                    {r.item}
                    {r.note && <small className="eco-sub">{r.note}</small>}
                  </td>
                  <td>{r.category}</td>
                  <td>{r.source}</td>
                  <td className="num">
                    {r.kind === 'revenue' ? '+' : ''}
                    {r.amount.toLocaleString('sv-SE')} {r.currency}
                  </td>
                  <td className="num">{kr(r.amountSek)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </section>
  );
}
