import { useEffect, useState } from 'react';
import { post } from './api.ts';
import { Modal } from './settings.tsx';

interface UpdateStatus {
  state: 'ok' | 'unavailable';
  error?: string;
  upstream: string;
  sha?: string;
  commits: { sha: string; subject: string; date: string }[];
  behind: number;
  ahead: number;
  conflicts: string[];
  dirty: boolean;
  skipped: boolean;
}

/**
 * Shown when the control room opens and the public repo has something new:
 * take it in, let Gudfadern resolve the conflicts, or wait until next time.
 */
export function UpdatesDialog() {
  const [status, setStatus] = useState<UpdateStatus | null>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    fetch('/api/updates')
      .then((r) => (r.ok ? (r.json() as Promise<UpdateStatus>) : null))
      .then((s) => {
        if (!alive || !s) return;
        setStatus(s);
        setOpen(s.state === 'ok' && s.behind > 0 && !s.skipped);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, []);

  if (!open || !status) return null;

  const act = async (path: string, after: (r: unknown) => void) => {
    setBusy(true);
    setError(null);
    try {
      after(await post(path));
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const later = () => {
    void post('/api/updates/skip').catch(() => undefined);
    setOpen(false);
  };

  const conflicts = status.conflicts.length > 0;
  const blocked = status.dirty || conflicts;

  return (
    <Modal label="Uppdateringar" onClose={done ? () => setOpen(false) : later}>
      <header className="modal-head">
        <div>
          <p className="eyebrow">Uppdateringar</p>
          <h2>
            {status.behind} {status.behind === 1 ? 'ny ändring' : 'nya ändringar'} i kontrollrummet
          </h2>
        </div>
      </header>
      <div className="updates-body">
        <ul className="updates-commits">
          {status.commits.map((c) => (
            <li key={c.sha}>
              <span className="updates-subject">{c.subject}</span>
              <span className="settings-muted">{new Date(c.date).toLocaleDateString('sv-SE')}</span>
            </li>
          ))}
          {status.behind > status.commits.length && <li className="settings-muted">…och merges och fler ändringar.</li>}
        </ul>
        {done ? (
          <p>{done}</p>
        ) : status.dirty ? (
          <p className="composer-error">Det finns ändringar som inte är committade i kontrollrummets mapp. Committa dem eller låt Gudfadern ta hand om det.</p>
        ) : conflicts ? (
          <>
            <p>Det nya krockar med ändringar som bara finns här ({status.ahead} egna commits):</p>
            <ul className="updates-conflicts">
              {status.conflicts.map((f) => (
                <li key={f}>
                  <code>{f}</code>
                </li>
              ))}
            </ul>
            <p className="settings-muted">Gudfadern löser det i en egen worktree och frågar dig om det som är oklart. När det är klart tar du i bruk det med knappen i samtalet.</p>
          </>
        ) : (
          <p className="settings-muted">
            Går att ta in utan krockar{status.ahead ? `, och dina ${status.ahead} egna commits ligger kvar` : ''}. Servern startar om när inga agenter arbetar. Ingenting skickas härifrån.
          </p>
        )}
        {error && <p className="composer-error">{error}</p>}
      </div>
      <footer className="modal-foot">
        {done ? (
          <button type="button" className="btn btn-primary" onClick={() => setOpen(false)}>
            Stäng
          </button>
        ) : (
          <>
            <button type="button" className="btn" disabled={busy} onClick={later}>
              Inte nu
            </button>
            {blocked ? (
              <button
                type="button"
                className="btn btn-primary"
                disabled={busy}
                onClick={() =>
                  act('/api/updates/resolve', (r) => {
                    setOpen(false);
                    location.hash = `#/gudfadern/${(r as { conversationId: number }).conversationId}`;
                  })
                }
              >
                Låt Gudfadern lösa det
              </button>
            ) : (
              <button
                type="button"
                className="btn btn-primary"
                disabled={busy}
                onClick={() => act('/api/updates/apply', (r) => setDone(`Hämtat: ${(r as { merged: string }).merged}. Servern startar om när inga agenter arbetar.`))}
              >
                {busy ? 'Hämtar…' : 'Hämta och starta om'}
              </button>
            )}
          </>
        )}
      </footer>
    </Modal>
  );
}
