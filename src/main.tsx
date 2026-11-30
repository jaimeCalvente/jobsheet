import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { createRoot } from 'react-dom/client';
import './shell.css';
import { Answers, type Answer } from './Answers';
import { SupportDesk } from './Support';
import { Quoting } from './Quoting';
import { Brand, DemoStrip, Shell, initialHash, type NavGroup } from './Shell';
import './style.css';

type Status = 'todo' | 'doing' | 'waiting' | 'done';
type User = { username: string; role: 'admin' | 'viewer' | 'client' };
type Session = { csrf: string; user: User | null; support_enabled: boolean };
type Client = { id: number; name: string; initials: string; sector: string; contact: string; brief: string };
type Task = { id: number; client_id: number; title: string; owner: string; due_date: string; status: Status; notes: string; version: number; updated_at: string; updated_by: string };
type Register = { clients: Client[]; tasks: Task[]; counts: Record<Status, number> };
type Draft = Pick<Task, 'client_id' | 'title' | 'owner' | 'due_date' | 'status' | 'notes'>;
type View = 'support' | 'tasks' | 'answers';
const labels: Record<Status, string> = { todo: 'To do', doing: 'In progress', waiting: 'Waiting', done: 'Complete' };
const states = Object.keys(labels) as Status[];
const localDate = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const dateLabel = (value: string) => new Date(`${value}T12:00:00`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
const taskRef = (id: number) => 'JB-' + String(id).padStart(3, '0');
class ApiError extends Error { constructor(message: string, public status: number) { super(message); } }
const demoUsers = [
  { username: 'admin', password: 'edit-demo-2026', name: 'Studio admin', hint: 'Triage, reply and edit' },
  { username: 'viewer', password: 'view-demo-2026', name: 'Studio viewer', hint: 'Read-only staff access' },
  { username: 'dunmore', password: 'client-demo-2026', name: 'Dunmore Hotel', hint: 'Client account' },
  { username: 'bhatti', password: 'client-demo-2026', name: 'Bhatti Homeware', hint: 'Client account' },
];
const demoNotice = 'Demo workspace. All companies, people and records are fictional.';

async function api<T>(path: string, method = 'GET', body?: unknown, csrf?: string): Promise<T> {
  const isAnswer = path.endsWith('/answers');
  try {
    const response = await fetch(`/api${path}`, {
      method, credentials: 'same-origin', signal: AbortSignal.timeout(isAnswer ? 90000 : 15000),
      headers: { 'Content-Type': 'application/json', ...(csrf ? { 'X-CSRF-Token': csrf } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const data = await response.json();
    if (!response.ok) {
      const message = typeof data.detail === 'string' ? data.detail : Array.isArray(data.detail) ? data.detail.map((e: { loc: string[]; msg: string }) => `${e.loc.at(-1)}: ${e.msg}`).join('; ') : 'The request could not be completed.';
      throw new ApiError(message, response.status);
    }
    return data;
  } catch (error) {
    if (error instanceof ApiError) throw error;
    const message = isAnswer
      ? 'The answer request was interrupted. Check the connection and ask again.'
      : 'Connection interrupted. Check that the local service is running, then refresh the register.';
    throw new ApiError(message, 0);
  }
}

function App() {
  const [session, setSession] = useState<Session | null>(null);
  const [supportEnabled, setSupportEnabled] = useState(false);
  const [register, setRegister] = useState<Register | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [username, setUsername] = useState('viewer');
  const [password, setPassword] = useState('view-demo-2026');
  const [view, setView] = useState<View>(() => (['support', 'tasks', 'answers'] as string[]).includes(initialHash()) ? initialHash() as View : 'support');
  const [clientId, setClientId] = useState(0);
  const [status, setStatus] = useState<Status | 'all'>('all');
  const [search, setSearch] = useState('');
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [editor, setEditor] = useState<Task | 'new' | null>(null);
  const user = session?.user;
  const isClient = user?.role === 'client';
  const inSupport = isClient || (supportEnabled && view === 'support');
  const showAnswers = !inSupport && view === 'answers';
  useEffect(() => {
    document.title = supportEnabled ? 'Jobsheet — Support' : 'Jobsheet — Tasks';
  }, [supportEnabled]);

  function report(e: unknown) {
    setError(e instanceof Error ? e.message : 'Something went wrong. Please retry.');
    if (e instanceof ApiError && e.status === 401) { setSession(null); setRegister(null); setEditor(null); }
  }
  async function connect() {
    setBusy(true); setError('');
    try {
      const s = await api<Session>('/session'); setSession(s); setSupportEnabled(s.support_enabled);
      if (s.user && s.user.role !== 'client') {
        const loaded = await api<Register>('/register');
        setRegister(loaded);
        if (view === 'answers' && loaded.clients.length) setClientId(loaded.clients[0].id);
      }
      else if (!s.user && s.support_enabled) chooseAccount(demoUsers[0]);
    } catch (e) { report(e); } finally { setBusy(false); }
  }
  useEffect(() => { void connect(); }, []);
  async function signIn(e: FormEvent) {
    e.preventDefault(); setBusy(true); setError('');
    try {
      const s = session || await api<Session>('/session');
      const authenticated = await api<Session>('/login', 'POST', { username, password }, s.csrf);
      setSession(authenticated); setSupportEnabled(authenticated.support_enabled);
      setRegister(authenticated.user?.role === 'client' ? null : await api<Register>('/register'));
      setView('support'); setNotice(''); setClientId(0); setStatus('all'); setSearch(''); setSelectedId(null);
    } catch (e) { report(e); } finally { setBusy(false); }
  }
  async function signOut() {
    setBusy(true); setError('');
    try {
      await api('/logout', 'POST', {}, session!.csrf);
      setRegister(null); setSession(await api<Session>('/session')); setNotice(''); setEditor(null);
    } catch (e) { report(e); } finally { setBusy(false); }
  }
  function chooseAccount(account: (typeof demoUsers)[number]) {
    setUsername(account.username); setPassword(account.password);
  }
  async function supportRequest<T>(path: string, method = 'GET', body?: unknown) {
    try { return await api<T>(path, method, body, session?.csrf); }
    catch (err) { if (err instanceof ApiError && err.status === 401) report(err); throw err; }
  }
  async function refresh() {
    setBusy(true); setError(''); setNotice('');
    try { setRegister(await api<Register>('/register')); setNotice('Register refreshed.'); }
    catch (e) { report(e); } finally { setBusy(false); }
  }
  async function save(draft: Draft, original: Task | 'new') {
    const saved = await api<Task>(original === 'new' ? '/tasks' : `/tasks/${original.id}`, original === 'new' ? 'POST' : 'PATCH', original === 'new' ? draft : { ...draft, version: original.version }, session!.csrf);
    // Apply the committed response immediately. A refresh failure must not invite a duplicate create.
    setRegister(current => {
      if (!current) return current;
      const tasks = [...current.tasks.filter(t => t.id !== saved.id), saved].sort((a, b) => a.due_date.localeCompare(b.due_date) || a.id - b.id);
      return { ...current, tasks, counts: Object.fromEntries(states.map(s => [s, tasks.filter(t => t.status === s).length])) as Record<Status, number> };
    });
    setSelectedId(saved.id); setClientId(0); setStatus('all'); setSearch(''); setEditor(null);
    setNotice(original === 'new' ? 'Task added to the register.' : 'Changes saved.');
  }
  function go(next: View) {
    setView(next); setError(''); setNotice('');
    if (next === 'answers' && !clientId && register?.clients.length) setClientId(register.clients[0].id);
  }
  const filteredClient = register?.clients.find(c => c.id === clientId);
  const clientName = (id: number) => register?.clients.find(c => c.id === id)?.name;
  const scoped = (register?.tasks || []).filter(t => (!clientId || t.client_id === clientId) && `${t.title} ${t.owner} ${clientName(t.client_id)}`.toLowerCase().includes(search.toLowerCase()));
  const visible = scoped.filter(t => status === 'all' || t.status === status);
  const selected = visible.find(t => t.id === selectedId) || visible.find(t => t.status !== 'done') || visible[0];
  const selectedClient = register?.clients.find(c => c.id === selected?.client_id);
  const overdue = (t: Task) => t.status !== 'done' && t.due_date < localDate();

  if (!user) return <div className="login">
    <DemoStrip>{demoNotice}</DemoStrip>
    <main className="login-main">
      <div className="login-box">
        <Brand/>
        <h1>Sign in</h1>
        <p className="login-lead">{supportEnabled ? 'Pick a demo account. Staff accounts open the support desk; client accounts see only their own requests.' : 'Pick a demo account. The viewer can read everything; the admin can also edit.'}</p>
        <div className="account-list" role="group" aria-label="Choose demo account">
          {(supportEnabled ? demoUsers : demoUsers.slice(0, 2)).map(account => <button type="button" key={account.username} aria-pressed={username === account.username} disabled={busy} onClick={() => chooseAccount(account)}>
            <span>{account.name}</span><small>{account.hint}</small>
          </button>)}
        </div>
        <form onSubmit={signIn}><fieldset disabled={busy}>
          <label>Username<input name="username" autoComplete="username" value={username} onChange={e => setUsername(e.target.value)} required maxLength={40}/></label>
          <label>Password<input name="password" type="password" autoComplete="current-password" value={password} onChange={e => setPassword(e.target.value)} required maxLength={128}/></label>
          <button className="primary full" type="submit">{busy ? 'Signing in…' : 'Sign in'}</button>
        </fieldset></form>
        {error && <div role="alert" className="error">{error}<button className="text-button" onClick={connect} disabled={busy}>Reconnect</button></div>}
        <p className="login-alt"><a href="/quoting">Open the sample quotation</a> without signing in.</p>
      </div>
    </main>
  </div>;

  const groups: NavGroup[] = isClient
    ? [{ label: 'Support', aria: 'Workspace areas', items: [{ key: 'support', label: 'My requests', current: true }] }]
    : [
      { label: 'Quoting', aria: 'Quoting', items: [
        { key: 'quotes', label: 'Quotes', href: '/quoting' },
        { key: 'catalog', label: 'Price book', href: '/quoting#catalog' },
        { key: 'imports', label: 'Supplier imports', href: '/quoting#imports' },
      ] },
      { label: 'Office', aria: 'Workspace areas', items: [
        ...(supportEnabled ? [{ key: 'support', label: 'Support desk', current: inSupport, onSelect: () => go('support') }] : []),
        { key: 'tasks', label: 'Tasks', current: !inSupport && !showAnswers, count: register?.tasks.length, onSelect: () => go('tasks') },
        { key: 'answers', label: 'Answers', current: showAnswers, onSelect: () => go('answers') },
      ] },
    ];
  const account = user.role === 'admin' ? { name: 'Studio admin', detail: 'Can create and edit' }
    : isClient ? { name: user.username === 'dunmore' ? 'Dunmore Hotel' : 'Bhatti Homeware', detail: 'Client account' }
    : { name: 'Studio viewer', detail: 'Read-only access' };

  return <>
    <Shell notice={demoNotice} groups={groups} user={account} onSignOut={signOut} signOutDisabled={busy}>
      {inSupport ? <>
        {error && <p className="error page-error" role="alert">{error}</p>}
        <SupportDesk key={user.username} request={supportRequest} role={user.role}/>
      </> : showAnswers ? <>
        <header className="toolbar"><div><h1>Answers</h1><p className="toolbar-sub">Answers quoted from the client's agreement and the shared studio handbook.</p></div></header>
        <div className="page">
          {error && <p className="error page-error" role="alert">{error}</p>}
          {!register ? <p className="muted-line">{busy ? 'Loading clients…' : 'Clients could not be loaded.'}</p> : <>
            <label className="answers-client">Client<select value={filteredClient?.id ?? ''} onChange={e => setClientId(Number(e.target.value))}>
              {!filteredClient && <option value="">Choose a client</option>}
              {register.clients.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select></label>
            {filteredClient && session && <Answers key={filteredClient.id} client={filteredClient.name} ask={async question => {
              try { return await api<Answer>('/answers', 'POST', { client_id: filteredClient.id, question }, session.csrf); }
              catch (e) { if (e instanceof ApiError && e.status === 401) report(e); throw e; }
            }}/>}
          </>}
        </div>
      </> : <>
        <header className="toolbar">
          <div><h1>Tasks</h1><p className="toolbar-sub">{scoped.length} {scoped.length === 1 ? 'task' : 'tasks'}{filteredClient ? ' for ' + filteredClient.name : ' across all clients'}</p></div>
          <div className="toolbar-actions">
            <button className="secondary" onClick={refresh} disabled={busy}>{busy ? 'Refreshing…' : 'Refresh'}</button>
            {user.role === 'admin' && <button className="primary" disabled={busy || !register} onClick={() => { setError(''); setEditor('new'); }}>New task</button>}
          </div>
        </header>
        <div className="page">
          <div className="feedback" aria-live="polite">{error ? <div role="alert" className="error">{error}<button className="text-button" onClick={refresh} disabled={busy}>Retry</button></div> : notice ? <p className="notice">{notice}</p> : user.role === 'viewer' ? <p className="readonly-line">Read-only access. Sign in as the admin to add or edit tasks.</p> : null}</div>
          {!register ? <div className="loading">{busy ? 'Loading tasks…' : 'Tasks could not be loaded.'} <button className="text-button" onClick={refresh} disabled={busy}>Try again</button></div> : <>
            <div className="filter-bar">
              <label className="filter-search">Search<input type="search" placeholder="Task, client or owner" value={search} onChange={e => setSearch(e.target.value)}/></label>
              <label className="filter-client">Client<select value={clientId} onChange={e => setClientId(Number(e.target.value))}>
                <option value={0}>All clients</option>{register.clients.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
              </select></label>
              <div className="segmented" role="group" aria-label="Filter by status">
                <button type="button" aria-pressed={status === 'all'} onClick={() => setStatus('all')}>All <span>{scoped.length}</span></button>
                {states.map(s => <button type="button" key={s} aria-pressed={status === s} onClick={() => setStatus(s)}>{labels[s]} <span>{scoped.filter(t => t.status === s).length}</span></button>)}
              </div>
            </div>
            {selected && selectedClient && <a className="jump-link" href="#selected-task-details">Details for {selected.title}</a>}
            <div className="work-layout">
              <section id="task-register" tabIndex={-1} className="task-list" aria-label="Task register">
                {visible.length ? <div className="table-scroll"><table className="data-table task-table">
                  <thead><tr><th scope="col" className="ref-col">Ref</th><th scope="col">Task</th><th scope="col" className="client-col">Client</th><th scope="col" className="owner-col">Owner</th><th scope="col">Due</th><th scope="col">Status</th></tr></thead>
                  <tbody>{visible.map(t => <tr key={t.id} className={selected?.id === t.id ? 'selected' : ''}>
                    <td className="ref-col tabular">{taskRef(t.id)}</td>
                    <td><button className="task-title" aria-pressed={selected?.id === t.id} onClick={() => setSelectedId(t.id)}>{t.title}</button><small className="mobile-client">{clientName(t.client_id)}</small></td>
                    <td className="client-col">{clientName(t.client_id)}</td>
                    <td className="owner-col">{t.owner}</td>
                    <td className={'due tabular' + (overdue(t) ? ' overdue' : '')}>{dateLabel(t.due_date)}{overdue(t) && <small>Overdue</small>}</td>
                    <td><span className={`state ${t.status}`}>{labels[t.status]}</span></td>
                  </tr>)}</tbody>
                </table></div> : <div className="empty"><strong>No matching tasks</strong><p>Try a different client, status or search.</p><button className="secondary" onClick={() => { setClientId(0); setStatus('all'); setSearch(''); }}>Clear filters</button></div>}
                <p className="table-foot">{visible.length} of {register.tasks.length} tasks, sorted by due date</p>
              </section>
              <aside id="selected-task-details" tabIndex={-1} className="task-detail" aria-label="Selected task details">{selected && selectedClient ? <>
                <p className="detail-ref tabular">{taskRef(selected.id)} <a className="back-to-list" href="#task-register">Back to list</a></p>
                <h2>{selected.title}</h2>
                <dl className="detail-fields">
                  <div><dt>Status</dt><dd><span className={`state ${selected.status}`}>{labels[selected.status]}</span></dd></div>
                  <div><dt>Client</dt><dd>{selectedClient.name}</dd></div>
                  <div><dt>Owner</dt><dd>{selected.owner}</dd></div>
                  <div><dt>Due</dt><dd className={overdue(selected) ? 'overdue' : ''}>{dateLabel(selected.due_date)} {new Date(`${selected.due_date}T12:00:00`).getFullYear()}{overdue(selected) && ', overdue'}</dd></div>
                </dl>
                <h3>Working notes</h3>
                <p className="task-notes">{selected.notes || 'No notes added.'}</p>
                {user.role === 'admin' && <button className="secondary" disabled={busy} onClick={() => { setError(''); setEditor(selected); }}>Edit task</button>}
                <h3>Client</h3>
                <p className="client-line"><strong>{selectedClient.name}</strong>, {selectedClient.sector}</p>
                <p className="client-brief">{selectedClient.brief}</p>
                <p className="client-line">Contact: {selectedClient.contact}</p>
                <p className="updated">Updated by {selected.updated_by}, {new Date(selected.updated_at).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}</p>
              </> : <p className="detail-placeholder">Select a task to see its details.</p>}</aside>
            </div>
          </>}
        </div>
      </>}
    </Shell>
    {editor && register && <TaskEditor key={editor === 'new' ? 'new' : `${editor.id}-${editor.version}`} original={editor} clients={register.clients} defaultClient={clientId || 1} onClose={() => setEditor(null)} onSave={save} onExpired={report}/>}
  </>;
}

function TaskEditor({ original, clients, defaultClient, onClose, onSave, onExpired }: { original: Task | 'new'; clients: Client[]; defaultClient: number; onClose: () => void; onSave: (draft: Draft, original: Task | 'new') => Promise<void>; onExpired: (e: unknown) => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleInput = useRef<HTMLInputElement>(null);
  const [draft, setDraft] = useState<Draft>(original === 'new' ? { client_id: defaultClient, title: '', owner: '', due_date: localDate(), status: 'todo', notes: '' } : { client_id: original.client_id, title: original.title, owner: original.owner, due_date: original.due_date, status: original.status, notes: original.notes });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => { dialog.current?.showModal(); titleInput.current?.focus(); }, []);
  async function submit(e: FormEvent) {
    e.preventDefault(); setBusy(true); setError('');
    try { await onSave(draft, original); }
    catch (e) { if (e instanceof ApiError && e.status === 401) onExpired(e); else setError(e instanceof Error ? e.message : 'Could not save.'); }
    finally { setBusy(false); }
  }
  const update = <K extends keyof Draft>(key: K, value: Draft[K]) => setDraft(d => ({ ...d, [key]: value }));
  return <dialog ref={dialog} className="editor" aria-labelledby="editor-title" onCancel={e => { e.preventDefault(); if (!busy) onClose(); }}><form onSubmit={submit}>
    <div className="editor-heading"><h2 id="editor-title">{original === 'new' ? 'New task' : 'Edit ' + taskRef(original.id)}</h2><button type="button" className="editor-close" aria-label="Close task editor" disabled={busy} onClick={onClose}>×</button></div>
    <fieldset disabled={busy}>
      <label>Task title<input ref={titleInput} value={draft.title} onChange={e => update('title', e.target.value)} required minLength={3} maxLength={120} placeholder="What needs to happen next?"/></label>
      <div className="form-pair"><label>Client<select value={draft.client_id} onChange={e => update('client_id', Number(e.target.value))}>{clients.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}</select></label><label>Owner<input value={draft.owner} onChange={e => update('owner', e.target.value)} required minLength={2} maxLength={50}/></label></div>
      <div className="form-pair"><label>Due date<input type="date" value={draft.due_date} onInput={e => update('due_date', e.currentTarget.value)} required/></label><label>Status<select value={draft.status} onChange={e => update('status', e.target.value as Status)}>{states.map(s => <option key={s} value={s}>{labels[s]}</option>)}</select></label></div>
      <label>Working notes<textarea rows={4} value={draft.notes} onChange={e => update('notes', e.target.value)} maxLength={1500} placeholder="Context or a next step for the team"/></label>
    </fieldset>
    {error && <p role="alert" className="error">{error}</p>}
    <div className="editor-actions"><button type="button" className="secondary" disabled={busy} onClick={onClose}>Cancel</button><button type="submit" className="primary" disabled={busy}>{busy ? 'Saving…' : original === 'new' ? 'Create task' : 'Save changes'}</button></div>
  </form></dialog>;
}

const inQuoting = location.pathname === '/quoting' || location.pathname.startsWith('/quoting/customer/');
createRoot(document.getElementById('root')!).render(inQuoting ? <Quoting request={api}/> : <App/>);
