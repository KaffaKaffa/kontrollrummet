import type { ReactNode } from 'react';
import { linkify } from './links.tsx';

/**
 * Markdown for plans and reports: headings, lists (one level of nesting),
 * tables, quotes and callouts (`> [!beslut]`), rules, code blocks, inline code,
 * bold and italics. Fenced blocks with a language listed in `fences` are handed
 * to that renderer (charts and key figures in reports). Built as React
 * elements, never as HTML, so nothing an agent writes can inject markup.
 */

const INLINE = /(`[^`]+`|\*\*[^*]+\*\*|(?<![\w*])\*(?![\s*])[^*\n]+?(?<!\s)\*(?![\w*])|(?<![\w_])_(?![\s_])[^_\n]+?(?<!\s)_(?![\w_]))/g;

export function inline(text: string): ReactNode[] {
  const out: ReactNode[] = [];
  let last = 0;
  for (const m of text.matchAll(INLINE)) {
    if (m.index > last) out.push(...linkify(text.slice(last, m.index)));
    const t = m[0];
    const k = m.index;
    if (t.startsWith('`')) out.push(<code key={k}>{t.slice(1, -1)}</code>);
    else if (t.startsWith('**')) out.push(<strong key={k}>{inline(t.slice(2, -2))}</strong>);
    else out.push(<em key={k}>{inline(t.slice(1, -1))}</em>);
    last = k + t.length;
  }
  if (last < text.length) out.push(...linkify(text.slice(last)));
  return out;
}

/** Plain text of a heading, for anchors and the table of contents. */
export const plain = (s: string) => s.replace(/[`*_]/g, '').replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').trim();

export const slug = (s: string) =>
  plain(s)
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '') || 'avsnitt';

// ------------------------------------------------------------------ tables

const splitRow = (line: string) => {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
  const cells: string[] = [];
  let cur = '';
  let code = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '\\' && s[i + 1] === '|') {
      cur += '|';
      i++;
    } else if (ch === '`') {
      code = !code;
      cur += ch;
    } else if (ch === '|' && !code) {
      cells.push(cur.trim());
      cur = '';
    } else cur += ch;
  }
  cells.push(cur.trim());
  return cells;
};

const SEPARATOR = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;
/** A cell that reads as a figure: starts with a sign, an approximation or a digit. */
const NUMERIC = /^[\s*(]*[−\-+±≈~≥≤<>]?\s*\d/;
/** A negative figure: a real minus sign, or a hyphen right before a digit at a word start. */
const NEGATIVE = /(^|[\s(*/])[−-]\d/;

type Align = 'left' | 'right' | 'center' | null;

function Table({ head, align, rows }: { head: string[]; align: Align[]; rows: string[][] }) {
  // Columns without an explicit alignment go right when most cells are figures.
  const resolved = head.map((_, c) => {
    if (align[c]) return align[c];
    const cells = rows.map((r) => r[c] ?? '').filter((x) => x && x !== '–' && x !== '-');
    if (!cells.length || c === 0) return 'left';
    // Figures, not prose that happens to start with one: most numeric cells must be short.
    const figures = cells.filter((x) => NUMERIC.test(x) && plain(x).length <= 24);
    return figures.length / cells.length >= 0.6 ? 'right' : 'left';
  });
  const cls = (c: number, text: string, isHead = false) =>
    [
      resolved[c] === 'right' ? 'num' : resolved[c] === 'center' ? 'mid' : '',
      // Short figures stay on one line; longer text in a figure column may wrap.
      resolved[c] !== 'left' && plain(text).length <= 24 ? 'tight' : '',
      !isHead && resolved[c] !== 'left' && NEGATIVE.test(text) ? 'neg' : '',
    ]
      .filter(Boolean)
      .join(' ') || undefined;
  return (
    <div className="md-table-wrap">
      <table className="md-table">
        <thead>
          <tr>
            {head.map((h, c) => (
              <th key={c} className={cls(c, h, true)}>
                {inline(h)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => {
            // A row whose first cell is all bold is a highlighted row (a total, the recommendation).
            const strong = /^\*\*[^*]+\*\*$/.test(r[0] ?? '');
            return (
              <tr key={i} className={strong ? 'strong' : undefined}>
                {head.map((_, c) => (
                  <td key={c} className={cls(c, r[c] ?? '')}>
                    {inline(r[c] ?? '')}
                  </td>
                ))}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

// ---------------------------------------------------------------- callouts

const CALLOUTS: Record<string, { kind: string; label: string }> = {
  beslut: { kind: 'decision', label: 'Att besluta' },
  decision: { kind: 'decision', label: 'Att besluta' },
  slutsats: { kind: 'summary', label: 'Slutsats' },
  sammanfattning: { kind: 'summary', label: 'Sammanfattning' },
  summary: { kind: 'summary', label: 'Sammanfattning' },
  important: { kind: 'summary', label: 'Viktigt' },
  viktigt: { kind: 'summary', label: 'Viktigt' },
  rekommendation: { kind: 'good', label: 'Rekommendation' },
  tips: { kind: 'good', label: 'Tips' },
  tip: { kind: 'good', label: 'Tips' },
  obs: { kind: 'info', label: 'Obs' },
  note: { kind: 'info', label: 'Obs' },
  info: { kind: 'info', label: 'Information' },
  antagande: { kind: 'info', label: 'Antagande' },
  varning: { kind: 'warning', label: 'Varning' },
  warning: { kind: 'warning', label: 'Varning' },
  risk: { kind: 'warning', label: 'Risk' },
  caution: { kind: 'danger', label: 'Se upp' },
  kritiskt: { kind: 'danger', label: 'Kritiskt' },
};

// ------------------------------------------------------------------- lists

const ITEM = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;

interface Item {
  text: string[];
  children: { ordered: boolean; items: Item[] } | null;
}

function List({ ordered, items, start }: { ordered: boolean; items: Item[]; start?: number }) {
  const Tag = ordered ? 'ol' : 'ul';
  return (
    <Tag start={ordered && start && start !== 1 ? start : undefined}>
      {items.map((it, k) => (
        <li key={k}>
          {inline(it.text.join(' '))}
          {it.children && <List ordered={it.children.ordered} items={it.children.items} />}
        </li>
      ))}
    </Tag>
  );
}

// ------------------------------------------------------------------ blocks

export type Fence = (body: string, key: number) => ReactNode;

interface Options {
  fences?: Record<string, Fence>;
  /** Give headings ids (from their text) so a table of contents can link to them. */
  anchors?: boolean;
}

const BLOCK_START = /^(#{1,6}\s|```|>|\s*([-*+]|\d+[.)])\s|\s*\|)|^(-{3,}|\*{3,}|_{3,})\s*$/;

function blocksOf(source: string, opt: Options): ReactNode[] {
  const blocks: ReactNode[] = [];
  const lines = source.replace(/\r\n?/g, '\n').split('\n');
  const used = new Map<string, number>();
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const fence = /^```\s*([\w-]*)/.exec(line);
    if (fence) {
      const code: string[] = [];
      i++;
      while (i < lines.length && !lines[i].startsWith('```')) code.push(lines[i++]);
      i++;
      const lang = fence[1].toLowerCase();
      // Own keys only: a fence named constructor or toString is plain code, not a lookup on the prototype.
      const render = opt.fences && Object.hasOwn(opt.fences, lang) ? opt.fences[lang] : undefined;
      blocks.push(render ? render(code.join('\n'), blocks.length) : <pre key={blocks.length}>{code.join('\n')}</pre>);
      continue;
    }
    const heading = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
    if (heading) {
      const level = Math.min(heading[1].length + 2, 6);
      const Tag = `h${level}` as 'h3';
      let id: string | undefined;
      if (opt.anchors) {
        const base = slug(heading[2]);
        const n = used.get(base) ?? 0;
        used.set(base, n + 1);
        id = n ? `${base}-${n + 1}` : base;
      }
      blocks.push(
        <Tag key={blocks.length} id={id}>
          {inline(heading[2])}
        </Tag>,
      );
      i++;
      continue;
    }
    if (/^(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      blocks.push(<hr key={blocks.length} />);
      i++;
      continue;
    }
    if (/^\s*\|/.test(line) && i + 1 < lines.length && SEPARATOR.test(lines[i + 1])) {
      const head = splitRow(line);
      const align: Align[] = splitRow(lines[i + 1]).map((s) => (s.startsWith(':') && s.endsWith(':') ? 'center' : s.endsWith(':') ? 'right' : s.startsWith(':') ? 'left' : null));
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && /^\s*\|/.test(lines[i])) rows.push(splitRow(lines[i++]));
      blocks.push(<Table key={blocks.length} head={head} align={align} rows={rows} />);
      continue;
    }
    if (line.startsWith('>')) {
      const quoted: string[] = [];
      while (i < lines.length && lines[i].startsWith('>')) quoted.push(lines[i++].replace(/^>\s?/, ''));
      const tag = /^\[!([\wåäöÅÄÖ]+)\]\s*(.*)$/.exec(quoted[0] ?? '');
      const callout = tag ? CALLOUTS[tag[1].toLowerCase()] : undefined;
      if (callout && tag) {
        const body = quoted.slice(1).join('\n');
        blocks.push(
          <aside key={blocks.length} className={`md-callout md-callout-${callout.kind}`}>
            <strong className="md-callout-label">{tag[2] ? inline(tag[2]) : callout.label}</strong>
            {body.trim() && <div className="markdown">{blocksOf(body, { ...opt, anchors: false })}</div>}
          </aside>,
        );
      } else {
        blocks.push(
          <blockquote key={blocks.length}>
            <div className="markdown">{blocksOf(quoted.join('\n'), { ...opt, anchors: false })}</div>
          </blockquote>,
        );
      }
      continue;
    }
    if (ITEM.test(line)) {
      const first = ITEM.exec(line)!;
      const ordered = /\d/.test(first[2]);
      const start = ordered ? parseInt(first[2], 10) : undefined;
      const base = first[1].length;
      const items: Item[] = [];
      while (i < lines.length) {
        const m = ITEM.exec(lines[i]);
        if (m && m[1].length <= base + 1) {
          items.push({ text: [m[3]], children: null });
          i++;
        } else if (m && items.length) {
          const last = items[items.length - 1];
          const childOrdered = /\d/.test(m[2]);
          last.children ??= { ordered: childOrdered, items: [] };
          last.children.items.push({ text: [m[3]], children: null });
          i++;
        } else if (items.length && lines[i].trim() && /^\s{2,}\S/.test(lines[i])) {
          // A continuation line belongs to the latest item (or its latest child).
          const last = items[items.length - 1];
          (last.children?.items.at(-1) ?? last).text.push(lines[i].trim());
          i++;
        } else break;
      }
      blocks.push(<List key={blocks.length} ordered={ordered} items={items} start={start} />);
      continue;
    }
    if (!line.trim()) {
      i++;
      continue;
    }
    const para: string[] = [];
    while (i < lines.length && lines[i].trim() && (para.length === 0 || !BLOCK_START.test(lines[i]))) para.push(lines[i++]);
    blocks.push(<p key={blocks.length}>{inline(para.join(' '))}</p>);
  }
  return blocks;
}

export function Markdown({ source, fences, anchors, className }: { source: string; className?: string } & Options) {
  return <div className={className ? `markdown ${className}` : 'markdown'}>{blocksOf(source, { fences, anchors })}</div>;
}
