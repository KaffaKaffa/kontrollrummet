import { useState } from 'react';
import { del, post, put, type Account, type UnlistedProfile } from './api.ts';
import { useAction } from './project.tsx';

type DeskSync = 'started' | 'later' | 'none';

/** What happened to Gudfaderns skrivbord for the account, in words. */
function deskNote(desks: DeskSync | undefined, added: boolean): string | null {
  if (desks === 'started') return added ? 'Gudfaderns skrivbord för kontot har startat.' : 'Gudfaderns skrivbord för kontot har stängts.';
  if (desks === 'later') return added ? 'Gudfaderns skrivbord för kontot startar nästa gång Kontrollrummet startar.' : 'Gudfaderns skrivbord för kontot stängs nästa gång Kontrollrummet startar.';
  return null;
}

/** A Claude account's own row: login, default, rename and remove. */
export function ClaudeRow({ account, onNote }: { account: Account; onNote: (note: string | null) => void }) {
  const act = useAction();
  const [renaming, setRenaming] = useState(false);
  const [name, setName] = useState(account.name);
  const rename = () =>
    void act.run(async () => {
      await put(`/api/accounts/${account.id}`, { name });
      setRenaming(false);
    });
  return (
    <div className="settings-row">
      {account.loggedIn ? (
        <small className="settings-muted">{account.organization ?? 'Inloggad'}</small>
      ) : (
        <button type="button" className="btn btn-quiet" onClick={() => void act.run(() => post(`/api/accounts/${account.id}/login`))}>
          Logga in
        </button>
      )}
      {account.isDefault ? (
        <small>Standard</small>
      ) : (
        <button type="button" className="link-btn" disabled={act.busy} title="Nya projekt och Gudfadern-samtal får det här kontot" onClick={() => void act.run(() => post(`/api/accounts/${account.id}/default`))}>
          Gör till standard
        </button>
      )}
      {renaming ? (
        <form
          className="field-inline"
          onSubmit={(e) => {
            e.preventDefault();
            rename();
          }}
        >
          <input value={name} onChange={(e) => setName(e.target.value)} aria-label="Kontots namn" autoFocus />
          <button type="submit" className="btn btn-quiet" disabled={act.busy}>
            Spara
          </button>
          <button type="button" className="link-btn" onClick={() => setRenaming(false)}>
            Avbryt
          </button>
        </form>
      ) : (
        <button type="button" className="link-btn" onClick={() => setRenaming(true)}>
          Byt namn
        </button>
      )}
      {!account.isDefault && (
        <button
          type="button"
          className="link-btn"
          disabled={act.busy}
          onClick={() => {
            if (confirm(`Ta bort ${account.name} från Kontrollrummet? Profilmappen och inloggningen lämnas kvar, så kontot kan läggas till igen.`))
              void act.run(async () => {
                const out = (await del(`/api/accounts/${account.id}`, {})) as { desks?: DeskSync };
                onNote(deskNote(out.desks, false));
              });
          }}
        >
          Ta bort
        </button>
      )}
      {act.error && <span className="composer-error">{act.error}</span>}
    </div>
  );
}

/** Profiles found on the computer, and the form for a new one. */
export function AddClaude({ profiles, onNote }: { profiles: UnlistedProfile[]; onNote: (note: string | null) => void }) {
  const act = useAction();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const add = (body: { name?: string; folder?: string }, login: boolean) =>
    void act.run(async () => {
      const out = (await post('/api/accounts', { kind: 'claude', ...body })) as { id: string; desks?: DeskSync };
      // A new profile has no login yet: Terminal opens with /login straight away.
      if (login) await post(`/api/accounts/${out.id}/login`);
      onNote([login ? 'Logga in i Terminal-fönstret som öppnades.' : null, deskNote(out.desks, true)].filter(Boolean).join(' ') || null);
      setOpen(false);
      setName('');
    });
  return (
    <>
      {profiles.length > 0 && (
        <>
          <p className="settings-muted">Claude-profiler på datorn som inte är tillagda:</p>
          <ul className="settings-list">
            {profiles.map((p) => (
              <li key={p.folder} className="settings-row">
                <strong>{p.folder}</strong>
                <small className="settings-muted">{p.email ? `${p.email}${p.organization ? ` · ${p.organization}` : ''}` : 'Inte inloggad'}</small>
                <button type="button" className="btn btn-quiet" disabled={act.busy} onClick={() => add({ folder: p.folder }, !p.email)}>
                  Lägg till
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
      {open ? (
        <form
          className="settings-section"
          onSubmit={(e) => {
            e.preventDefault();
            add({ name }, true);
          }}
        >
          <h3>Lägg till Claude-konto</h3>
          <label className="field">
            <span>Namn</span>
            <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Jobb" autoFocus />
            <small>Kontot får en egen profil, ~/.claude-{name.trim() ? name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'profil' : '<namn>'}, med egen inloggning, egna MCP-servrar och skills. Du loggar in i Terminal efter att du sparat.</small>
          </label>
          <div className="field-inline">
            <button type="submit" className="btn" disabled={act.busy || !name.trim()}>
              Spara och logga in
            </button>
            <button type="button" className="btn btn-quiet" onClick={() => setOpen(false)}>
              Avbryt
            </button>
          </div>
        </form>
      ) : (
        <button type="button" className="btn btn-quiet" onClick={() => setOpen(true)}>
          + Lägg till Claude-konto
        </button>
      )}
      {act.error && <span className="composer-error">{act.error}</span>}
    </>
  );
}
