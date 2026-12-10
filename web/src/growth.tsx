import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { post, type Role, type Subtask, type Team } from './api.ts';
import { Logo } from './project.tsx';
import { Modal } from './settings.tsx';

/** What GET /api/teams/:id/growth returns (server/growth.ts GrowthView). */
interface Funnel {
  visits: number | null;
  signups: number | null;
  activated: number | null;
  newPaying: number | null;
}
interface GrowthData {
  enabled: boolean;
  startSteps: string;
  sources: { id: string; title: string }[];
  state: 'none' | 'fetching' | 'ok';
  refreshing: boolean;
  today: string;
  since: string | null;
  historyDays: number;
  readAt: string | null;
  errors: { source: string; title: string; error: string; okAt: string | null; nextTryMinutes: number }[];
  plans: { plan: string; users: number | null; u7: number | null; u30: number | null; paying: number | null; p7: number | null; p30: number | null }[];
  mrr: { currency: string; value: number; d30: number | null; series: number[]; days: string[] }[];
  funnel: Funnel;
  trials: { day: string; plan: string; count: number }[] | null;
  cancels: { plan: string; d7: number; d30: number | null }[] | null;
}

interface PortfolioRow {
  team: string;
  name: string;
  paying: number | null;
  payingD30: number | null;
  mrr: { currency: string; value: number; d30: number | null }[];
  series: number[];
  note: string | null;
  warn: boolean;
}

// ---------------------------------------------------------------- format

const nf = new Intl.NumberFormat('sv-SE');
const money = (n: number, c = 'SEK') => new Intl.NumberFormat('sv-SE', { style: 'currency', currency: c, maximumFractionDigits: 0 }).format(n);
const compact = (n: number, c = 'SEK') =>
  n >= 1e6 ? new Intl.NumberFormat('sv-SE', { style: 'currency', currency: c, notation: 'compact', maximumFractionDigits: 1 }).format(n) : money(n, c);
const noDot = (s: string) => s.replace(/\./g, '');
const dayLabel = (day: string) => noDot(new Date(`${day}T12:00:00`).toLocaleDateString('sv-SE', { day: 'numeric', month: 'short' }));
const longDay = (day: string, today: string) =>
  day === today ? 'i dag' : noDot(new Date(`${day}T12:00:00`).toLocaleDateString('sv-SE', { weekday: 'short', day: 'numeric', month: 'short' }));
const ago = (iso: string) => {
  const min = Math.max(1, Math.round((Date.now() - Date.parse(iso)) / 60_000));
  if (min < 60) return `${min} min`;
  if (min < 48 * 60) return `${Math.round(min / 60)} tim`;
  return `${Math.round(min / 1440)} dagar`;
};
const joinTitles = (t: string[]) => (t.length > 1 ? `${t.slice(0, -1).join(', ')} och ${t[t.length - 1]}` : (t[0] ?? ''));

function Delta({ n, unit = '' }: { n: number | null; unit?: string }) {
  if (n === null)
    return (
      <span className="delta" title="Historiken räcker inte än">
        –
      </span>
    );
  const cls = n > 0 ? 'delta-up' : n < 0 ? 'delta-down' : '';
  const sign = n > 0 ? '+' : n < 0 ? '−' : '±';
  return (
    <span className={`delta ${cls}`}>
      {sign}
      {nf.format(Math.abs(n))}
      {unit}
    </span>
  );
}

const Dash = () => <span className="delta">–</span>;
const val = (v: number | null) => (v === null ? <Dash /> : nf.format(v));

// ---------------------------------------------------------------- charts

const points = (v: number[], w: number, h: number) => {
  const min = Math.min(...v);
  const max = Math.max(...v);
  const span = max - min || 1;
  return v.map((y, i) => [v.length > 1 ? (i / (v.length - 1)) * w : w, max === min ? h / 2 : h - 3 - ((y - min) / span) * (h - 6)]);
};
const path = (p: number[][]) => p.map((c, i) => `${i ? 'L' : 'M'}${c[0].toFixed(1)} ${c[1].toFixed(1)}`).join('');

function Spark({ values, label }: { values: number[]; label: string }) {
  const v = values.length > 1 ? values : [values[0] ?? 0, values[0] ?? 0];
  return (
    <svg className="spark" viewBox="0 0 100 32" preserveAspectRatio="none" role="img" aria-label={label}>
      <path className="chart-line" d={path(points(v, 100, 32))} />
    </svg>
  );
}

function Chart({ values, currency, from, to }: { values: number[]; currency: string; from: string; to: string }) {
  const p = points(values, 600, 160);
  const last = p[p.length - 1];
  return (
    <div className="chart-box">
      <div className="chart-y">
        <span>Lägst {money(Math.min(...values), currency)}</span>
        <span>Högst {money(Math.max(...values), currency)}</span>
      </div>
      <svg className="mrr-chart" viewBox="0 0 600 160" preserveAspectRatio="none" role="img" aria-label={`MRR i ${currency} från ${from} till ${to}`}>
        {[3, 80, 157].map((y) => (
          <line key={y} className="grid" x1="0" x2="600" y1={y} y2={y} />
        ))}
        <path className="chart-area" d={`${path(p)}L600 160L${p[0][0]} 160Z`} />
        <path className="chart-line" d={path(p)} />
        <path d={`M${last[0]} ${last[1]}h0.01`} stroke="var(--color-chart-2)" strokeWidth="8" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
      </svg>
      <div className="chart-x">
        <span>{from}</span>
        <span>{to}</span>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- the page

const PARTS = ['Affärsläget', 'Översikt', 'Utkast', 'Kampanjer', 'Trådar', 'Statistik', 'Experiment', 'Mediebank'];

function Head({ eyebrow, onRefresh, busy }: { eyebrow: string; onRefresh?: () => void; busy?: boolean }) {
  return (
    <>
      <header className="releases-head">
        <div>
          <h2 className="section-title">Tillväxt</h2>
          <p className="eyebrow">{eyebrow}</p>
        </div>
        {onRefresh && (
          <button type="button" className="btn" onClick={onRefresh} disabled={busy}>
            {busy ? 'Läser…' : 'Uppdatera'}
          </button>
        )}
      </header>
      <div className="segmented growth-nav" role="tablist" aria-label="Delar">
        {PARTS.map((p, i) => (
          <button key={p} type="button" role="tab" aria-selected={!i} disabled={i > 0} title={i ? 'Kommer senare' : undefined}>
            {p}
          </button>
        ))}
      </div>
    </>
  );
}

const sum = (rows: (number | null)[]) => (rows.every((r) => r === null) ? null : rows.reduce<number>((a, r) => a + (r ?? 0), 0));

function PlanCard({ plans }: { plans: GrowthData['plans'] }) {
  const total = {
    plan: 'Summa',
    users: sum(plans.map((p) => p.users)),
    u7: sum(plans.map((p) => p.u7)),
    u30: sum(plans.map((p) => p.u30)),
    paying: sum(plans.map((p) => p.paying)),
    p7: sum(plans.map((p) => p.p7)),
    p30: sum(plans.map((p) => p.p30)),
  };
  type Row = typeof total;
  const wide = (r: Row) => (
    <>
      <td className="n group">{val(r.users)}</td>
      <td className="n">
        <Delta n={r.u7} />
      </td>
      <td className="n">
        <Delta n={r.u30} />
      </td>
      <td className="n group">{val(r.paying)}</td>
      <td className="n">{r.paying === null ? '' : <Delta n={r.p7} />}</td>
      <td className="n">{r.paying === null ? '' : <Delta n={r.p30} />}</td>
    </>
  );
  const card = (r: Row) => (
    <table className="growth-table" key={r.plan}>
      <caption>{r.plan}</caption>
      <thead>
        <tr>
          <th></th>
          <th>Antal</th>
          <th>7 d</th>
          <th>30 d</th>
        </tr>
      </thead>
      <tbody>
        <tr>
          <td>Användare</td>
          <td>{val(r.users)}</td>
          <td>
            <Delta n={r.u7} />
          </td>
          <td>
            <Delta n={r.u30} />
          </td>
        </tr>
        <tr>
          <td>Betalande</td>
          <td>{val(r.paying)}</td>
          <td>{r.paying === null ? '' : <Delta n={r.p7} />}</td>
          <td>{r.paying === null ? '' : <Delta n={r.p30} />}</td>
        </tr>
      </tbody>
    </table>
  );
  return (
    <section className="release growth-card" aria-label="Per plan">
      <h3>Per plan</h3>
      <table className="growth-table plan-table">
        <thead>
          <tr>
            <th rowSpan={2}>Plan</th>
            <th className="group" colSpan={3}>
              Användare
            </th>
            <th className="group" colSpan={3}>
              Betalande
            </th>
          </tr>
          <tr>
            <th className="group">Antal</th>
            <th>7 d</th>
            <th>30 d</th>
            <th className="group">Antal</th>
            <th>7 d</th>
            <th>30 d</th>
          </tr>
        </thead>
        <tbody>
          {plans.map((r) => (
            <tr key={r.plan}>
              <td>{r.plan}</td>
              {wide(r)}
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr>
            <td>Summa</td>
            {wide(total)}
          </tr>
        </tfoot>
      </table>
      <div className="plan-cards">{[...plans, total].map(card)}</div>
    </section>
  );
}

function Mrr({ data }: { data: GrowthData }) {
  const { mrr, historyDays, since, today } = data;
  const note = 'Årsplaner delat på tolv.';
  const wrap = (title: string, n: string, body: ReactNode) => (
    <section className="release growth-card" aria-label="MRR">
      <div className="release-head">
        <h3>{title}</h3>
        <span className="growth-note">{n}</span>
      </div>
      {body}
    </section>
  );
  if (!mrr.length) return wrap('MRR', note, <p className="growth-note">Källan lämnar inget MRR.</p>);
  if (mrr.length > 1)
    return wrap(
      'MRR · per valuta',
      `Räknas inte om. ${note}`,
      <div className="currency-list">
        {mrr.map((m) => (
          <div className="currency" key={m.currency}>
            <div>
              <div className="growth-note">{m.currency}</div>
              <div className="mrr-row">
                <span className="mrr-value">{money(m.value, m.currency)}</span>
                <span>
                  <Delta n={m.d30} unit=" %" /> <span className="growth-note">30 d</span>
                </span>
              </div>
            </div>
            <Spark values={m.series} label={`MRR i ${m.currency}, 30 dagar`} />
          </div>
        ))}
      </div>,
    );
  const m = mrr[0];
  const values = m.series.length ? m.series : [m.value];
  const to = m.days[m.days.length - 1] === today || !m.days.length ? 'i dag' : dayLabel(m.days[m.days.length - 1]);
  const short = historyDays < 7;
  return wrap(
    `MRR · ${m.currency}`,
    note,
    <>
      <div className="mrr-row">
        <span className="mrr-value">{money(m.value, m.currency)}</span>
        <span>
          {short ? (
            <span className="growth-note">Förändringen visas efter 7 dagar.</span>
          ) : (
            <>
              <Delta n={m.d30} unit=" %" /> <span className="growth-note">30 dagar</span>
            </>
          )}
        </span>
      </div>
      <Chart values={values} currency={m.currency} from={m.days[0] ? dayLabel(m.days[0]) : 'i dag'} to={to} />
      {short && since && <p className="growth-note">Historiken börjar {dayLabel(since)}, den dag källan lades in.</p>}
    </>,
  );
}

function FunnelCard({ funnel, settings }: { funnel: Funnel; settings: string }) {
  const steps: [string, number | null][] = [
    ['Besök', funnel.visits],
    ['Registrerade', funnel.signups],
    ['Aktiverade', funnel.activated],
    ['Nya betalande', funnel.newPaying],
  ];
  const top = steps.find((s) => s[1] !== null)?.[1] ?? 0;
  const pct = (a: number, b: number) => `${new Intl.NumberFormat('sv-SE', { maximumFractionDigits: 1 }).format((a / b) * 100)} %`;
  return (
    <section className="release growth-card" aria-label="Tratten">
      <div className="release-head">
        <h3>Tratten</h3>
        <span className="growth-note">Senaste 7 dagarna</span>
      </div>
      <ol className="funnel">
        {steps.map(([label, v], i) => {
          const prev = i ? steps[i - 1][1] : null;
          const share = v !== null && prev ? `${pct(v, prev)} av ${i === 1 ? 'besök' : 'förra'}` : '';
          return (
            <li key={label} className={v === null ? 'missing' : ''}>
              <span>{label}</span>
              <span className="value">{v === null ? 'Ingen källa' : nf.format(v)}</span>
              <span className="share">{share}</span>
              <div className="bar">{v !== null && <span style={{ width: `${top ? (v / top) * 100 : 0}%` }}></span>}</div>
            </li>
          );
        })}
      </ol>
      {steps.some((s) => s[1] === null) && (
        <p className="growth-note">
          Lägg till en källa för det som saknas under <a href={settings}>Infrastruktur</a>.
        </p>
      )}
    </section>
  );
}

function Trials({ data }: { data: GrowthData }) {
  const rows = data.trials;
  const total = rows ? rows.reduce((a, r) => a + r.count, 0) : null;
  const from = joinTitles(data.sources.map((s) => s.title));
  return (
    <section className="release growth-card" aria-label="Provperioder">
      <div className="release-head">
        <h3>Provperioder som löper ut</h3>
        <span className="growth-note">Närmaste 7 dagarna · {total ?? '–'}</span>
      </div>
      {rows === null ? (
        <p className="growth-note">{from} lämnar inte provperioder.</p>
      ) : !rows.length ? (
        <p className="growth-note">Inga provperioder löper ut de närmaste dagarna.</p>
      ) : (
        <table className="growth-table">
          <thead>
            <tr>
              <th>Dag</th>
              <th className="text">Plan</th>
              <th>Antal</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r, i) => (
              <tr key={i}>
                <td className="n">{longDay(r.day, data.today)}</td>
                <td className="text">{r.plan}</td>
                <td>{r.count}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

function Cancels({ data }: { data: GrowthData }) {
  const rows = data.cancels;
  const from = joinTitles(data.sources.map((s) => s.title));
  return (
    <section className="release growth-card" aria-label="Uppsägningar">
      <div className="release-head">
        <h3>Uppsägningar</h3>
        <span className="growth-note"></span>
      </div>
      {rows === null ? (
        <p className="growth-note">{from} lämnar inte uppsägningar.</p>
      ) : !rows.length ? (
        <p className="growth-note">Inga uppsägningar.</p>
      ) : (
        <table className="growth-table">
          <thead>
            <tr>
              <th>Plan</th>
              <th>7 d</th>
              <th>30 d</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.plan}>
                <td>{r.plan}</td>
                <td>{r.d7}</td>
                <td>{r.d30 === null ? <Delta n={null} /> : r.d30}</td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr>
              <td>Summa</td>
              <td>{rows.reduce((a, r) => a + r.d7, 0)}</td>
              <td>{sum(rows.map((r) => r.d30)) === null ? <Delta n={null} /> : sum(rows.map((r) => r.d30))}</td>
            </tr>
          </tfoot>
        </table>
      )}
    </section>
  );
}

const START_TITLE = 'Kom igång med tillväxt';
/** The steps go with the card: a team that got the role before them has an older copy of it. */
const startText = (steps: string) =>
  `${START_TITLE}\n\nGör startanalysen: vad projektet har och saknar för att växa, och ett förslag på hur varje sak fixas.${steps ? ` Följ stegen nedan, de gäller före din rolltext om de skiljer sig.\n\n${steps}` : ''}`;

export interface GrowthBoard {
  roles: Role[];
  subtasks: Subtask[];
}

const growthRole = (roles: Role[]) => roles.find((r) => r.id === 'growth' || /tillväxt|growth/i.test(r.name));

/** The first step: the growth agent reads the project and lists what is missing, with a fix for each. */
function Start({ team, board, sources, steps }: { team: Team; board: GrowthBoard; sources: number; steps: string }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const role = growthRole(board.roles);
  const card = board.subtasks
    .filter((s) => s.team === team.id && s.brief.startsWith(START_TITLE))
    .sort((a, b) => b.id - a.id)[0];
  const open = (id: number) => (location.hash = `#/${team.id}/office/card/${id}`);
  const go = async () => {
    if (!role) return;
    setBusy(true);
    setError(null);
    try {
      const r = (await post('/api/tasks', { team: team.id, text: startText(steps), agent: role.id })) as { subtask?: Subtask };
      if (r.subtask) open(r.subtask.id);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  if (card?.status === 'done' && sources) return null;
  const status = card
    ? card.status === 'done'
      ? 'Startanalysen är klar.'
      : card.status === 'needs-you'
        ? 'Startanalysen väntar på dig.'
        : card.status === 'failed'
          ? 'Startanalysen avbröts.'
          : 'Startanalysen pågår.'
    : null;
  return (
    <div className="empty-state">
      <p className="empty-title">Kom igång</p>
      <p>
        {role
          ? `${role.name} läser in sig på projektet, går igenom vägen en ny kund tar och gör en checklista över vad som finns och vad som saknas: positionering, betalningar, siffror till den här fliken, tratten, SEO, butikssidor, blogg och e-post. För varje sak som saknas kommer ett förslag på hur den fixas, och du godkänner innan något görs.`
          : 'Projektet har ingen agent med rollen Tillväxt. Stäng av och slå på Tillväxt-fliken under projektets inställningar, så läggs rollen till.'}
      </p>
      {status && <p className="growth-note">{status}</p>}
      <div className="growth-start-actions">
        {card && (
          <button type="button" className={`btn${card.status === 'failed' ? '' : ' btn-primary'}`} onClick={() => open(card.id)}>
            Öppna kortet
          </button>
        )}
        {role && (!card || card.status === 'failed' || card.status === 'done') && (
          <button type="button" className={`btn${card && card.status !== 'failed' ? '' : ' btn-primary'}`} disabled={busy} onClick={() => void go()}>
            {busy ? 'Startar…' : card ? 'Gör en ny analys' : 'Starta analysen'}
          </button>
        )}
      </div>
      {error && <p className="composer-error">{error}</p>}
    </div>
  );
}

export function Growth({ team, board }: { team: Team; board: GrowthBoard }) {
  const [data, setData] = useState<GrowthData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const settings = `#/${team.id}/settings`;

  const load = useCallback(async () => {
    try {
      const res = await fetch(`/api/teams/${team.id}/growth`);
      const body = await res.json();
      if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
      setData(body as GrowthData);
      setError(null);
    } catch (err) {
      setError((err as Error).message);
    }
  }, [team.id]);

  const refresh = async () => {
    setBusy(true);
    try {
      setData((await post(`/api/teams/${team.id}/growth/refresh`)) as GrowthData);
      setError(null);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const waiting = data?.state === 'fetching';
  useEffect(() => {
    void load();
    const t = window.setInterval(() => void load(), waiting ? 3_000 : 5 * 60_000);
    return () => window.clearInterval(t);
  }, [load, waiting]);

  if (!data) return <div className="growth">{error ? <p className="composer-error">{error}</p> : <p className="empty">Läser…</p>}</div>;
  const titles = joinTitles(data.sources.map((s) => s.title));

  if (data.state === 'none')
    return (
      <div className="growth">
        <Head eyebrow="Inga källor än." />
        <Start team={team} board={board} sources={0} steps={data.startSteps} />
        <div className="empty-state">
          <p className="empty-title">Inga siffror än.</p>
          <p>Analysen föreslår en källa. Vill du lägga in den själv: en adress i appen under Infrastruktur som lämnar sammanräknade tal om planer, intäkt och tratt.</p>
          <p className="growth-note">Trenden börjar den dag källan läggs in. Bara sammanräknade tal sparas.</p>
          <a className="btn" href={settings}>
            Öppna Infrastruktur
          </a>
        </div>
      </div>
    );

  if (data.state === 'fetching')
    return (
      <div className="growth">
        <Head eyebrow="Läser från källorna…" onRefresh={() => void refresh()} />
        <Start team={team} board={board} sources={data.sources.length} steps={data.startSteps} />
        <p className="empty">Hämtar de första siffrorna från {titles}…</p>
      </div>
    );

  const err = data.errors[0];
  const eyebrow = err
    ? data.readAt
      ? `Senast läst för ${ago(data.readAt)} sedan.`
      : 'Ingen källa har svarat än.'
    : `Läst från ${titles} för ${data.readAt ? ago(data.readAt) : '0 min'} sedan.${data.historyDays < 7 && data.since ? ` Historik sedan ${dayLabel(data.since)}.` : ''}`;
  const when = err?.okAt
    ? noDot(new Date(err.okAt).toLocaleString('sv-SE', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }))
    : null;

  return (
    <div className="growth">
      <Head eyebrow={eyebrow} onRefresh={() => void refresh()} busy={busy} />
      {error && <p className="composer-error">{error}</p>}
      {err && (
        <div className="blocked growth-alert" role="alert">
          <div>
            <strong>
              {err.title} svarar inte: {err.error}.
            </strong>
            {when ? `Siffrorna nedan är från ${when}. ` : ''}Nytt försök om {err.nextTryMinutes} min.
          </div>
          <a className="btn" href={settings}>
            Öppna Infrastruktur
          </a>
        </div>
      )}
      <Start team={team} board={board} sources={data.sources.length} steps={data.startSteps} />
      {data.plans.length > 0 && <PlanCard plans={data.plans} />}
      {data.mrr.length > 0 || data.plans.length > 0 ? (
        <>
          <div className="growth-pair">
            <Mrr data={data} />
            <FunnelCard funnel={data.funnel} settings={settings} />
          </div>
          <div className="growth-pair">
            <Trials data={data} />
            <Cancels data={data} />
          </div>
        </>
      ) : (
        !err && <p className="empty">Källan lämnade inga tal.</p>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- the portfolio

export function Portfolio({ teams, onClose }: { teams: Team[]; onClose: () => void }) {
  const [rows, setRows] = useState<PortfolioRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    fetch('/api/portfolio')
      .then(async (r) => (r.ok ? ((await r.json()) as { rows: PortfolioRow[] }).rows : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then(setRows)
      .catch((e: Error) => setError(e.message));
  }, []);
  const list = rows ?? [];
  const multi = new Set(list.flatMap((r) => r.mrr.map((m) => m.currency))).size > 1;
  const byCurrency = new Map<string, number>();
  for (const r of list) for (const m of r.mrr) byCurrency.set(m.currency, (byCurrency.get(m.currency) ?? 0) + m.value);
  const first = [...byCurrency.entries()][0];
  const paying = list.reduce((a, r) => a + (r.paying ?? 0), 0);
  const payingD30 = sum(list.map((r) => r.payingD30));
  const oneCurrency = (r: PortfolioRow) => r.mrr[0];
  // Total change and trend, only when every row is in one currency.
  const single = !multi && list.length > 0;
  const before = list.reduce((t, r) => t + (r.mrr[0] ? r.mrr[0].value / (1 + (r.mrr[0].d30 ?? 0) / 100) : 0), 0);
  const sumD30 = single && before > 0 && first ? Math.round(((first[1] - before) / before) * 1000) / 10 : null;
  const len = Math.max(0, ...list.map((r) => r.series.length));
  const sumSeries = single && len > 1 ? Array.from({ length: len }, (_, i) => list.reduce((t, r) => t + (r.series.length ? (r.series[i - (len - r.series.length)] ?? r.series[0]) : 0), 0)) : [];
  return (
    <Modal label="Portföljen" onClose={onClose} drawer className="portfolio">
      <header className="modal-head">
        <div>
          <h2>Portföljen</h2>
          <p className="eyebrow">Alla projekt med källor · förändring över 30 dagar</p>
        </div>
        <button type="button" className="btn btn-quiet modal-close" onClick={onClose}>
          Stäng
        </button>
      </header>
      <div className="portfolio-body">
        {error && <p className="composer-error">{error}</p>}
        {rows && !list.length && <p className="empty">Inget projekt har några källor än. Slå på Tillväxt under projektets inställningar och lägg till en källa.</p>}
        {list.length > 0 && (
          <div className="portfolio-box">
            <div className="portfolio-row portfolio-head">
              <span>Projekt</span>
              <span>Betalande</span>
              <span>MRR · 30 d</span>
              <span></span>
            </div>
            {list.map((r) => {
              const t = teams.find((x) => x.id === r.team);
              const m = oneCurrency(r);
              return (
                <a className="portfolio-row" key={r.team} href={`#/${r.team}/growth`} title={r.name} onClick={onClose}>
                  <span className="portfolio-name">
                    <Logo team={t ?? { id: r.team, name: r.name, hasLogo: false }} />
                    <span>
                      <b>{r.name}</b>
                    </span>
                  </span>
                  <span>
                    {r.paying === null ? '–' : nf.format(r.paying)}
                    <small>
                      <Delta n={r.payingD30} />
                    </small>
                  </span>
                  <span title={m ? money(m.value, m.currency) : undefined}>
                    {m ? compact(m.value, m.currency) : '–'}
                    <small>
                      <Delta n={m?.d30 ?? null} unit=" %" />
                    </small>
                  </span>
                  <span>{r.series.length ? <Spark values={r.series} label={`MRR för ${r.name}, 30 dagar`} /> : ''}</span>
                  {r.note && <small className={`portfolio-note ${r.warn ? 'warn' : ''}`}>{r.note}</small>}
                </a>
              );
            })}
            <div className="portfolio-row portfolio-sum">
              <span>Summa</span>
              <span>
                {nf.format(paying)}
                <small>
                  <Delta n={payingD30} />
                </small>
              </span>
              <span>
                {multi
                  ? [...byCurrency.entries()].map(([c, v], i) => (
                      <span key={c}>
                        {i ? <br /> : null}
                        {i === 0 ? compact(v, c) : money(v, c)}
                      </span>
                    ))
                  : first
                    ? <>
                        {compact(first[1], first[0])}
                        <small>
                          <Delta n={sumD30} unit=" %" />
                        </small>
                      </>
                    : '–'}
              </span>
              <span>{sumSeries.length ? <Spark values={sumSeries} label="Summan av MRR, 30 dagar" /> : ''}</span>
            </div>
          </div>
        )}
      </div>
    </Modal>
  );
}
