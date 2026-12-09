import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Markdown, inline, plain, slug, type Fence } from './markdown.tsx';

/**
 * Reports from the economist: markdown with tables and callouts, plus two
 * fenced blocks of its own:
 *
 * ```chart
 * {"type": "bar", "title": "Kvar av nettot", "unit": "%", "labels": ["Basic", "Pro"],
 *  "series": [{"name": "Realistiskt", "values": [61, 58]}], "target": {"value": 50, "label": "Krav"}}
 * ```
 *
 * ```kpi
 * Break-even | 13 band | vid 1 000 kr fast drift i månaden
 * ```
 */

// ------------------------------------------------------------------ charts

type Kind = 'bar' | 'stacked' | 'hbar' | 'line';

interface Spec {
  kind: Kind;
  title: string;
  unit: string;
  labels: string[];
  series: { name: string; values: (number | null)[] }[];
  targets: { value: number; label: string }[];
  note: string;
}

const KINDS: Record<string, Kind> = {
  bar: 'bar',
  column: 'bar',
  stapel: 'bar',
  staplar: 'bar',
  stacked: 'stacked',
  staplad: 'stacked',
  stackad: 'stacked',
  hbar: 'hbar',
  horizontal: 'hbar',
  liggande: 'hbar',
  line: 'line',
  linje: 'line',
};

const toNum = (v: unknown): number | null => {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string') {
    const n = Number(v.replace(/\s/g, '').replace('−', '-').replace(',', '.'));
    return v.trim() && Number.isFinite(n) ? n : null;
  }
  return null;
};

function parseSpec(body: string): Spec | string {
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(body) as Record<string, unknown>;
  } catch (e) {
    return `Diagrammet gick inte att läsa: ${(e as Error).message}`;
  }
  if (!raw || typeof raw !== 'object') return 'Diagrammet ska vara ett JSON-objekt.';
  const kind = KINDS[String(raw.type ?? 'bar').toLowerCase()] ?? 'bar';
  let labels: string[] = [];
  let series: Spec['series'] = [];
  // Shortcut for one series: {"data": {"Basic": 61, "Pro": 58}}
  if (raw.data && typeof raw.data === 'object' && !Array.isArray(raw.data)) {
    const entries = Object.entries(raw.data as Record<string, unknown>);
    labels = entries.map(([k]) => k);
    series = [{ name: String(raw.name ?? raw.title ?? ''), values: entries.map(([, v]) => toNum(v)) }];
  } else {
    labels = Array.isArray(raw.labels) ? raw.labels.map(String) : [];
    series = (Array.isArray(raw.series) ? raw.series : [])
      .filter((s): s is Record<string, unknown> => !!s && typeof s === 'object')
      .map((s, i) => ({ name: String(s.name ?? s.label ?? `Serie ${i + 1}`), values: (Array.isArray(s.values) ? s.values : Array.isArray(s.data) ? s.data : []).map(toNum) }));
  }
  if (!labels.length || !series.length) return 'Diagrammet saknar labels eller series.';
  const t = raw.target ?? raw.targets;
  const targets = (Array.isArray(t) ? t : t !== undefined ? [t] : [])
    .map((x) => (typeof x === 'object' && x ? { value: toNum((x as Record<string, unknown>).value), label: String((x as Record<string, unknown>).label ?? '') } : { value: toNum(x), label: '' }))
    .filter((x): x is { value: number; label: string } => x.value !== null);
  return {
    kind,
    title: String(raw.title ?? ''),
    unit: String(raw.unit ?? ''),
    labels,
    series: series.slice(0, 8),
    targets,
    note: String(raw.note ?? raw.source ?? ''),
  };
}

const fmt = (n: number, unit: string) => {
  const s = n.toLocaleString('sv-SE', { maximumFractionDigits: Math.abs(n) < 10 ? 2 : Math.abs(n) < 1000 ? 1 : 0 });
  return unit ? `${s} ${unit}` : s;
};

const axis = (n: number, unit: string) => {
  const a = Math.abs(n);
  const s = a >= 1_000_000 ? `${(n / 1_000_000).toLocaleString('sv-SE', { maximumFractionDigits: 1 })} mn` : n.toLocaleString('sv-SE', { maximumFractionDigits: 2 });
  return unit === '%' ? `${s} %` : s;
};

function nice(v: number) {
  if (v <= 0) return 0;
  const p = 10 ** Math.floor(Math.log10(v));
  return [1, 2, 2.5, 5, 10].map((m) => m * p).find((m) => m >= v - 1e-9)!;
}

function useWidth<T extends HTMLElement>(): [React.RefObject<T | null>, number] {
  const ref = useRef<T>(null);
  const [w, setW] = useState(560);
  useLayoutEffect(() => {
    if (!ref.current) return;
    const ro = new ResizeObserver(([e]) => setW(Math.max(260, Math.floor(e.contentRect.width))));
    ro.observe(ref.current);
    return () => ro.disconnect();
  }, []);
  return [ref, w];
}

const color = (i: number) => `var(--eco-${i + 1}, var(--color-chart-${(i % 4) + 1}))`;

/** A path for a bar with 4px rounding on the end away from the baseline. */
function bar(x: number, y: number, w: number, h: number, dir: 'up' | 'down' | 'right' | 'left') {
  const r = Math.min(4, (dir === 'up' || dir === 'down' ? w : h) / 2, dir === 'up' || dir === 'down' ? h : w);
  if (dir === 'up') return `M${x},${y + h}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h}Z`;
  if (dir === 'down') return `M${x},${y}V${y + h - r}Q${x},${y + h} ${x + r},${y + h}H${x + w - r}Q${x + w},${y + h} ${x + w},${y + h - r}V${y}Z`;
  if (dir === 'right') return `M${x},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h - r}Q${x + w},${y + h} ${x + w - r},${y + h}H${x}Z`;
  return `M${x + w},${y}H${x + r}Q${x},${y} ${x},${y + r}V${y + h - r}Q${x},${y + h} ${x + r},${y + h}H${x + w}Z`;
}

function Chart({ spec }: { spec: Spec }) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const [table, setTable] = useState(false);
  const { kind, labels, series, unit, targets } = spec;
  const many = series.length > 1;

  const val = (s: number, i: number) => series[s].values[i] ?? 0;
  const totals = labels.map((_, i) => series.reduce((t, _s, j) => t + val(j, i), 0));
  // Stacked: positives pile up from zero and negatives down from it, so the scale needs both reaches.
  const reach = (sign: 1 | -1) => labels.map((_, i) => sign * series.reduce((t, _s, j) => t + Math.max(0, sign * val(j, i)), 0));
  const all = kind === 'stacked' ? [...reach(1), ...reach(-1)] : series.flatMap((s) => s.values.filter((v): v is number => v !== null));
  const hi = nice(Math.max(0, ...all, ...targets.map((t) => t.value)));
  const lo = -nice(-Math.min(0, ...all, ...targets.map((t) => t.value)));
  const span = hi - lo || 1;
  const ticks = (() => {
    const step = nice(span / 4) || 1;
    const out: number[] = [];
    for (let v = Math.ceil(lo / step) * step; v <= hi + 1e-9; v += step) out.push(Number(v.toFixed(6)));
    return out;
  })();

  const tip = (i: number) => (
    <>
      <strong>{labels[i]}</strong>
      {series.map((s, j) =>
        s.values[i] === null || s.values[i] === undefined ? null : (
          <span key={j}>
            {many && <span className="eco-swatch" style={{ background: color(j) }} />}
            {many ? s.name : spec.title || s.name}
            <span className="num">{fmt(s.values[i]!, unit)}</span>
          </span>
        ),
      )}
      {kind === 'stacked' && many && (
        <span className="eco-tip-total">
          Totalt <span className="num">{fmt(totals[i], unit)}</span>
        </span>
      )}
    </>
  );

  let svg: ReactNode;
  let height: number;
  let tipAt = 0;

  if (kind === 'hbar') {
    // Horizontal bars: labels on the left, a group of bars per label, values at the bar ends.
    const labelW = Math.min(Math.max(...labels.map((l) => l.length)) * 7 + 12, width * 0.36);
    const pad = { top: 4, right: 56, bottom: 22, left: labelW };
    const barH = many ? 14 : 20;
    const group = series.length * (barH + 2) - 2;
    const rowH = group + 14;
    height = pad.top + rowH * labels.length + pad.bottom;
    const plotW = width - pad.left - pad.right;
    const x = (v: number) => pad.left + ((v - lo) / span) * plotW;
    tipAt = hover === null ? 0 : pad.top + rowH * hover + rowH;
    svg = (
      <svg width={width} height={height} role="img" aria-label={spec.title || 'Diagram'}>
        {ticks.map((t) => (
          <g key={t}>
            <line className={t === 0 ? 'eco-zero' : 'eco-grid'} x1={x(t)} x2={x(t)} y1={pad.top} y2={height - pad.bottom} />
            <text className="eco-axis" x={x(t)} y={height - 6} textAnchor="middle">
              {axis(t, unit)}
            </text>
          </g>
        ))}
        {labels.map((l, i) => {
          const y0 = pad.top + rowH * i + 7;
          return (
            <g key={i} opacity={hover === null || hover === i ? 1 : 0.45}>
              <text className="rep-label" x={pad.left - 8} y={y0 + group / 2} dy="0.32em" textAnchor="end">
                {l.length > 40 ? `${l.slice(0, 39)}…` : l}
              </text>
              {series.map((s, j) => {
                const v = s.values[i];
                if (v === null || v === undefined) return null;
                const y = y0 + j * (barH + 2);
                const a = x(Math.min(0, v));
                const w = Math.abs(x(v) - x(0));
                return (
                  <g key={j}>
                    <path d={bar(a, y, Math.max(w, 1), barH, v < 0 ? 'left' : 'right')} fill={color(j)} />
                    <text className="rep-value" x={v < 0 ? x(0) + 6 : x(v) + 6} y={y + barH / 2} dy="0.32em">
                      {fmt(v, unit)}
                    </text>
                  </g>
                );
              })}
              <rect x={0} y={pad.top + rowH * i} width={width} height={rowH} fill="transparent" onMouseEnter={() => setHover(i)} />
            </g>
          );
        })}
        {targets.map((t, k) => (
          <g key={k} className="rep-target">
            <line x1={x(t.value)} x2={x(t.value)} y1={pad.top} y2={height - pad.bottom} />
            {t.label && (
              <text x={x(t.value) + 4} y={pad.top + 8}>
                {t.label}
              </text>
            )}
          </g>
        ))}
      </svg>
    );
  } else {
    height = 240;
    const pad = { top: 16, right: 12, bottom: 28, left: 52 };
    const plotW = width - pad.left - pad.right;
    const plotH = height - pad.top - pad.bottom;
    const y = (v: number) => pad.top + plotH - ((v - lo) / span) * plotH;
    const col = plotW / labels.length;
    const every = Math.max(1, Math.ceil((labels.reduce((m, l) => Math.max(m, l.length), 0) * 6.5 + 8) / col));
    tipAt = 0;
    const lineX = (i: number) => pad.left + col * i + col / 2;
    svg = (
      <svg width={width} height={height} role="img" aria-label={spec.title || 'Diagram'}>
        {ticks.map((t) => (
          <g key={t}>
            <line className={t === 0 ? 'eco-zero' : 'eco-grid'} x1={pad.left} x2={width - pad.right} y1={y(t)} y2={y(t)} />
            <text className="eco-axis" x={pad.left - 6} y={y(t)} dy="0.32em" textAnchor="end">
              {axis(t, unit)}
            </text>
          </g>
        ))}
        {kind === 'line' &&
          series.map((s, j) => {
            const pts = s.values.map((v, i) => (v === null ? null : `${lineX(i)},${y(v)}`));
            const segs: string[] = [];
            let cur: string[] = [];
            for (const p of pts) {
              if (p) cur.push(p);
              else if (cur.length) (segs.push(cur.join(' ')), (cur = []));
            }
            if (cur.length) segs.push(cur.join(' '));
            return (
              <g key={j}>
                {segs.map((d, k) => (
                  <polyline key={k} points={d} fill="none" stroke={color(j)} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
                ))}
                {s.values.map((v, i) => (v === null ? null : <circle key={i} cx={lineX(i)} cy={y(v)} r={hover === i ? 5 : labels.length > 24 ? 0 : 3.5} fill={color(j)} stroke="var(--color-surface-1)" strokeWidth={2} />))}
              </g>
            );
          })}
        {labels.map((l, i) => {
          const cx = lineX(i);
          let barsEl: ReactNode = null;
          if (kind === 'stacked') {
            const w = Math.min(36, col * 0.6);
            let base = y(0);
            const shown = series.map((_, j) => j).filter((j) => val(j, i) > 0);
            barsEl = shown.map((j, n) => {
              const h = y(0) - y(val(j, i));
              const top = n === shown.length - 1;
              const gap = n > 0 ? 2 : 0;
              const yTop = base - h;
              const d = top ? bar(cx - w / 2, yTop, w, Math.max(0, h - gap), 'up') : `M${cx - w / 2},${base - gap}V${yTop}H${cx + w / 2}V${base - gap}Z`;
              base = yTop;
              return <path key={j} d={d} fill={color(j)} />;
            });
            let below = y(0);
            const neg = series.map((_, j) => j).filter((j) => val(j, i) < 0);
            barsEl = [
              ...(barsEl as ReactNode[]),
              ...neg.map((j, n) => {
                const h = y(val(j, i)) - y(0);
                const gap = n > 0 ? 2 : 0;
                const d = `M${cx - w / 2},${below + gap}V${below + h}H${cx + w / 2}V${below + gap}Z`;
                below += h;
                return <path key={`n${j}`} d={d} fill={color(j)} />;
              }),
            ];
          } else if (kind === 'bar') {
            const w = Math.max(3, Math.min(many ? 22 : 36, (col * 0.7 - (series.length - 1) * 2) / series.length));
            const groupW = series.length * (w + 2) - 2;
            barsEl = series.map((s, j) => {
              const v = s.values[i];
              if (v === null || v === undefined || v === 0) return null;
              const bx = cx - groupW / 2 + j * (w + 2);
              const top = Math.min(y(v), y(0));
              return <path key={j} d={bar(bx, top, w, Math.abs(y(v) - y(0)), v < 0 ? 'down' : 'up')} fill={color(j)} />;
            });
          }
          return (
            <g key={i} opacity={kind === 'line' || hover === null || hover === i ? 1 : 0.45}>
              {barsEl}
              {i % every === 0 && (
                <text className="eco-axis" x={cx} y={height - 8} textAnchor="middle">
                  {l.length > 18 ? `${l.slice(0, 17)}…` : l}
                </text>
              )}
              {kind === 'line' && hover === i && <line className="rep-cross" x1={cx} x2={cx} y1={pad.top} y2={pad.top + plotH} />}
              <rect x={pad.left + col * i} y={pad.top} width={col} height={plotH} fill="transparent" onMouseEnter={() => setHover(i)} />
            </g>
          );
        })}
        {targets.map((t, k) => (
          <g key={k} className="rep-target">
            <line x1={pad.left} x2={width - pad.right} y1={y(t.value)} y2={y(t.value)} />
            {t.label && (
              <text x={width - pad.right} y={y(t.value) - 5} textAnchor="end">
                {t.label}
              </text>
            )}
          </g>
        ))}
      </svg>
    );
  }

  const tipLeft =
    hover === null
      ? 0
      : kind === 'hbar'
        ? Math.max(0, width - 220)
        : Math.min(width - 220, Math.max(0, 52 + ((width - 64) / labels.length) * (hover + 0.5) + 16));

  return (
    <figure className="rep-figure">
      <div className="eco-card-head">
        {spec.title ? <figcaption>{inline(spec.title)}</figcaption> : <span />}
        <button type="button" className="btn btn-quiet rep-print-hide" onClick={() => setTable((t) => !t)}>
          {table ? 'Visa diagram' : 'Visa tabell'}
        </button>
      </div>
      {many && (
        <ul className="eco-legend">
          {series.map((s, j) => (
            <li key={j}>
              <span className="eco-swatch" style={{ background: color(j) }} />
              {s.name}
            </li>
          ))}
        </ul>
      )}
      {table ? (
        <div className="md-table-wrap">
          <table className="md-table">
            <thead>
              <tr>
                <th />
                {series.map((s, j) => (
                  <th key={j} className="num">
                    {s.name}
                  </th>
                ))}
                {kind === 'stacked' && many && <th className="num">Totalt</th>}
              </tr>
            </thead>
            <tbody>
              {labels.map((l, i) => (
                <tr key={i}>
                  <td>{l}</td>
                  {series.map((s, j) => (
                    <td key={j} className={`num${(s.values[i] ?? 0) < 0 ? ' neg' : ''}`}>
                      {s.values[i] === null || s.values[i] === undefined ? '–' : fmt(s.values[i]!, unit)}
                    </td>
                  ))}
                  {kind === 'stacked' && many && <td className="num">{fmt(totals[i], unit)}</td>}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="eco-chart" ref={ref} onMouseLeave={() => setHover(null)}>
          {svg}
          {hover !== null && (
            <div className="eco-tip" style={{ left: tipLeft, top: tipAt }}>
              {tip(hover)}
            </div>
          )}
        </div>
      )}
      {spec.note && <p className="rep-note">{inline(spec.note)}</p>}
    </figure>
  );
}

// -------------------------------------------------------------- key figures

function Kpis({ body }: { body: string }) {
  const rows = body
    .split('\n')
    .map((l) => l.split('|').map((c) => c.trim()))
    .filter((c) => c[0] && c[1]);
  return (
    <div className="rep-kpis">
      {rows.map(([label, value, sub, tone], i) => {
        const t = (tone ?? '').toLowerCase();
        const cls = /^(bra|good|up|upp|grön)/.test(t) ? 'good' : /^(dålig|bad|varning|warn|risk|röd)/.test(t) ? 'bad' : '';
        return (
          <div key={i} className={`rep-kpi${cls ? ` rep-kpi-${cls}` : ''}`}>
            <small>{inline(label)}</small>
            <strong>{inline(value)}</strong>
            {sub && <span>{inline(sub)}</span>}
          </div>
        );
      })}
    </div>
  );
}

const FENCES: Record<string, Fence> = {
  chart: (body, key) => {
    const spec = parseSpec(body);
    return typeof spec === 'string' ? (
      <p key={key} className="rep-note">
        {spec}
      </p>
    ) : (
      <Chart key={key} spec={spec} />
    );
  },
  kpi: (body, key) => <Kpis key={key} body={body} />,
};
FENCES.diagram = FENCES.chart;
FENCES.nyckeltal = FENCES.kpi;

// ---------------------------------------------------------------- the view

/** Splits off the first "# Title" so the sheet can show it as the document's title. */
function split(body: string) {
  const m = /^\s*#\s+(.+)\n?/.exec(body);
  return m ? { title: m[1].trim(), rest: body.slice(m[0].length) } : { title: '', rest: body };
}

export function ReportBody({ body }: { body: string }) {
  return <Markdown source={body} fences={FENCES} anchors className="report" />;
}

export function ReportSheet({ title, at, body, onClose }: { title: string; at: string; body: string; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const doc = useMemo(() => split(body), [body]);
  const toc = useMemo(() => {
    const used = new Map<string, number>();
    const out: { id: string; text: string }[] = [];
    let fenced = false;
    for (const line of doc.rest.split('\n')) {
      if (line.startsWith('```')) fenced = !fenced;
      const m = !fenced && /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
      if (!m) continue;
      const base = slug(m[2]);
      const n = used.get(base) ?? 0;
      used.set(base, n + 1);
      if (m[1].length === 2) out.push({ id: n ? `${base}-${n + 1}` : base, text: plain(m[2]) });
    }
    return out;
  }, [doc.rest]);

  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    d.showModal();
    const done = () => document.documentElement.classList.remove('printing-report');
    window.addEventListener('afterprint', done);
    return () => {
      window.removeEventListener('afterprint', done);
      done();
    };
  }, []);

  const print = () => {
    document.documentElement.classList.add('printing-report');
    window.print();
  };

  const date = new Date(at).toLocaleDateString('sv-SE', { day: 'numeric', month: 'long', year: 'numeric' });

  return (
    <dialog ref={ref} className="rep-dialog" onClose={onClose} onClick={(e) => e.target === ref.current && ref.current?.close()}>
      <div className="rep-bar rep-print-hide">
        <span className="rep-bar-title">{doc.title || title}</span>
        <button type="button" className="btn btn-quiet" onClick={print}>
          Skriv ut / PDF
        </button>
        <button type="button" className="btn" onClick={() => ref.current?.close()} autoFocus>
          Stäng
        </button>
      </div>
      <div className="rep-scroll" ref={scroller}>
        <div className={`rep-layout${toc.length > 2 ? '' : ' rep-layout-single'}`}>
          {toc.length > 2 && (
            <nav className="rep-toc rep-print-hide" aria-label="Innehåll">
              <small>Innehåll</small>
              <ol>
                {toc.map((t) => (
                  <li key={t.id}>
                    <a
                      href={`#${t.id}`}
                      onClick={(e) => {
                        e.preventDefault();
                        scroller.current?.querySelector(`#${CSS.escape(t.id)}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
                      }}
                    >
                      {t.text}
                    </a>
                  </li>
                ))}
              </ol>
            </nav>
          )}
          <article className="rep-sheet">
            <header className="rep-head">
              <small>Ekonomirapport · {date}</small>
              <h1>{inline(doc.title || title)}</h1>
            </header>
            <ReportBody body={doc.rest} />
          </article>
        </div>
      </div>
    </dialog>
  );
}
