import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { createRoot } from 'react-dom/client';
import { Answers, type Answer } from './Answers';
import { SupportDesk } from './Support';
import { Quoting } from './Quoting';
import './style.css';

type Status = 'todo' | 'doing' | 'waiting' | 'done';
type User = { username: string; role: 'admin' | 'viewer' | 'client' };
type Session = { csrf: string; user: User | null; support_enabled: boolean };
type Client = { id: number; name: string; initials: string; sector: string; contact: string; brief: string };
type Task = { id: number; client_id: number; title: string; owner: string; due_date: string; status: Status; notes: string; version: number; updated_at: string; updated_by: string };
type Register = { clients: Client[]; tasks: Task[]; counts: Record<Status, number> };
type Draft = Pick<Task, 'client_id' | 'title' | 'owner' | 'due_date' | 'status' | 'notes'>;
const labels: Record<Status, string> = { todo: 'To do', doing: 'In progress', waiting: 'Waiting', done: 'Complete' };
const states = Object.keys(labels) as Status[];
const localDate = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const dateLabel = (value: string) => new Date(`${value}T12:00:00`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
class ApiError extends Error { constructor(message: string, public status: number) { super(message); } }
const demoUsers = [
  { username: 'admin', password: 'edit-demo-2026', name: 'Studio admin', hint: 'Triage and reply' },
  { username: 'viewer', password: 'view-demo-2026', name: 'Studio viewer', hint: 'Read-only studio access' },
  { username: 'dunmore', password: 'client-demo-2026', name: 'Dunmore Hotel', hint: 'Client access' },
  { username: 'bhatti', password: 'client-demo-2026', name: 'Bhatti Homeware', hint: 'Client access' },
];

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
      const message = typeof data.detail === 'string' ? data.detail : Array.isArray(data.detail) ? data.detail.map((e: { loc: string[]; msg: string }) => `${e.loc.at(-1)}: ${e.msg}`).join(' · ') : 'The request could not be completed.';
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
  const [showAnswers, setShowAnswers] = useState(false);
  const [showSupport, setShowSupport] = useState(true);
  const [clientId, setClientId] = useState(0);
  const [status, setStatus] = useState<Status | 'all'>('all');
  const [search, setSearch] = useState('');
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [editor, setEditor] = useState<Task | 'new' | null>(null);
  const user = session?.user;
  const isClient = user?.role === 'client';
  const inSupport = isClient || (supportEnabled && showSupport);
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
      if (s.user && s.user.role !== 'client') setRegister(await api<Register>('/register'));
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
      setShowAnswers(false); setShowSupport(true); setNotice(''); setClientId(0); setStatus('all'); setSearch(''); setSelectedId(null);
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
  const filteredClient = register?.clients.find(c => c.id === clientId);
  const scoped = (register?.tasks || []).filter(t => (!clientId || t.client_id === clientId) && `${t.title} ${t.owner} ${register?.clients.find(c => c.id === t.client_id)?.name}`.toLowerCase().includes(search.toLowerCase()));
  const visible = scoped.filter(t => status === 'all' || t.status === status);
  const selected = visible.find(t => t.id === selectedId) || visible.find(t => t.status !== 'done') || visible[0];
  const selectedClient = register?.clients.find(c => c.id === selected?.client_id);
  const overdue = (t: Task) => t.status !== 'done' && t.due_date < localDate();

  return <>
    {!user ? <div className="login-shell">
      <aside className="login-context">
        <a href="/" className="brand" aria-label="Jobsheet home"><span className="brand-icon">J</span>Jobsheet</a>
        {supportEnabled ? <div className="login-context-body"><span className="workspace-label">STUDIO SUPPORT</span><h1>Client support,<br />in one place.</h1><p>Report an incident, request an update or agree a change with your studio.</p>
          <div className="sample-task"><span className="sample-label">EXAMPLE REQUEST</span><span className="status doing"><i/>In progress</span><strong>Contact form confirmations, but no emails</strong><div><span>Dunmore Hotel</span><span>Incident</span></div></div>
        </div> : <div className="login-context-body"><span className="workspace-label">TEAM WORKSPACE</span><h1>Client work,<br />in one place.</h1><p>Tasks, owners and deadlines.<br />The details your team needs to get on with it.</p>
          <div className="sample-task"><span className="sample-label">EXAMPLE TASK</span><span className="status doing"><i/>In progress</span><strong>Prepare the homepage direction</strong><div><span>Dunmore Hotel</span><span>Janet</span></div></div>
          <div className="workspace-facts"><span>04 <small>sample clients</small></span><span>02 <small>access levels</small></span></div>
        </div>}<p className="login-context-footer">Local demo workspace · Fictional data</p>
      </aside>
      <main className="login-main"><section className="entry-form"><p className="login-kicker">JOBSHEET / SIGN IN</p><h2>Welcome back</h2><p>Choose a demo account to open the workspace.</p>
        {supportEnabled ? <div className="role-options support-accounts" aria-label="Choose demo account">
          {demoUsers.map(account => <button type="button" key={account.username} aria-pressed={username === account.username} disabled={busy} onClick={() => chooseAccount(account)}>
            <span className="role-option-title">{account.name}</span><small>{account.hint}</small>
          </button>)}
        </div> : <div className="role-options" aria-label="Choose demo account"><button disabled={busy} aria-pressed={username === 'viewer'} onClick={() => { setUsername('viewer'); setPassword('view-demo-2026'); }}><span className="role-option-title">Viewer<span aria-hidden="true">○</span></span><small>Browse clients and tasks</small></button><button disabled={busy} aria-pressed={username === 'admin'} onClick={() => { setUsername('admin'); setPassword('edit-demo-2026'); }}><span className="role-option-title">Admin<span aria-hidden="true">○</span></span><small>Create and update work</small></button></div>}
        <form onSubmit={signIn}><fieldset disabled={busy}><label>Username<input name="username" autoComplete="username" value={username} onChange={e => setUsername(e.target.value)} required maxLength={40}/></label><label>Password<input name="password" type="password" autoComplete="current-password" value={password} onChange={e => setPassword(e.target.value)} required maxLength={128}/></label><button className="primary full" type="submit">{busy ? 'Signing in…' : 'Sign in'}<span aria-hidden="true">→</span></button></fieldset></form>
        {error && <div role="alert" className="error">{error}<button className="text-button" onClick={connect} disabled={busy}>Reconnect</button></div>}
        <p className="entry-note">{supportEnabled ? 'Choose a studio or client account. All records are fictional.' : 'Credentials are filled in for this demonstration. Both accounts share the same fictional workspace.'} <a href="/quoting">Open Jobsheet Quoting</a></p>
      </section><p className="login-footer">Personal portfolio project · Fictional studio records.</p></main>
    </div> : <div className="app-shell">
      <aside className="sidebar">
        <a href="/" className="brand" aria-label="Jobsheet home"><span className="brand-icon">J</span>Jobsheet</a>
        {!isClient && <a className="portal-quoting-link" href="/quoting">Jobsheet Quoting <span aria-hidden="true">↗</span></a>}
        <div className="workspace-switch"><span className="workspace-avatar">JB</span><div>{isClient ? 'Client workspace' : 'Studio workspace'}<small>Local demonstration</small></div></div>
        {supportEnabled && <nav className="view-nav support-nav" aria-label="Workspace areas">
          <button aria-pressed={Boolean(inSupport)} onClick={() => { setShowSupport(true); setShowAnswers(false); }}><span className="nav-icon" aria-hidden="true">▣</span>{isClient ? 'My requests' : 'Support desk'}</button>
          {!isClient && <button aria-pressed={!inSupport} onClick={() => setShowSupport(false)}><span className="nav-icon" aria-hidden="true">▤</span>Tasks</button>}
        </nav>}
        {!inSupport && !isClient && <><nav aria-label="Task views" className="view-nav"><p className="nav-label">WORKSPACE</p>
          <button aria-pressed={!showAnswers && status === 'all' && !clientId} onClick={() => { setShowAnswers(false); setStatus('all'); setClientId(0); setSearch(''); }}><span className="nav-icon" aria-hidden="true">▤</span>All tasks<span className="nav-count">{register?.tasks.length || 0}</span></button>
          <button aria-pressed={!showAnswers && status === 'doing' && !clientId} onClick={() => { setShowAnswers(false); setStatus('doing'); setClientId(0); setSearch(''); }}><span className="nav-icon" aria-hidden="true">◷</span>In progress<span className="nav-count">{register?.counts.doing || 0}</span></button>
          <button aria-pressed={!showAnswers && status === 'waiting' && !clientId} onClick={() => { setShowAnswers(false); setStatus('waiting'); setClientId(0); setSearch(''); }}><span className="nav-icon" aria-hidden="true">◴</span>Waiting on client<span className="nav-count">{register?.counts.waiting || 0}</span></button>
          <button aria-pressed={!showAnswers && status === 'done' && !clientId} onClick={() => { setShowAnswers(false); setStatus('done'); setClientId(0); setSearch(''); }}><span className="nav-icon" aria-hidden="true">✓</span>Completed<span className="nav-count">{register?.counts.done || 0}</span></button>
        </nav>
        <nav className="client-nav" aria-label="Filter by client"><button className="all-client-filter" aria-pressed={!clientId} onClick={() => { setShowAnswers(false); setClientId(0); setStatus('all'); }}>All clients</button><p className="nav-label">CLIENTS<span>{register?.clients.length || 0}</span></p>{register?.clients.map(c => <button key={c.id} aria-pressed={clientId === c.id} onClick={() => { setClientId(c.id); setStatus('all'); }}><span className={`client-symbol client-${c.id}`}>{c.initials}</span><span>{c.name}</span><span className="nav-count">{register.tasks.filter(t => t.client_id === c.id && t.status !== 'done').length}</span></button>)}</nav></>}
        <div className="sidebar-footer"><div className="account"><span className="account-avatar">{user.role === 'admin' ? 'AD' : isClient ? user.username.slice(0, 2).toUpperCase() : 'VW'}</span><span>{user.role === 'admin' ? 'Demo admin' : isClient ? (user.username === 'dunmore' ? 'Dunmore Hotel' : 'Bhatti Homeware') : 'Demo viewer'}<small>{user.role === 'admin' ? 'Can create and edit' : isClient ? 'Client access' : 'Read-only access'}</small></span></div><button className="sign-out" disabled={busy} onClick={signOut}>Sign out <span aria-hidden="true">↪</span></button></div>
      </aside>
      <div className="main-area"><header className="topbar"><div className="breadcrumb">Workspace <span>/</span> <strong>{inSupport ? (isClient ? 'My requests' : 'Support desk') : filteredClient?.name || 'All clients'}</strong></div><div className="topbar-meta"><span className="local-indicator"><i/>Local demo</span><span className="role-badge">{user.role === 'admin' ? 'Admin' : isClient ? 'Client' : 'Viewer'}</span></div></header>
      <main className="workspace">{inSupport ? <>
        {error && <p className="error support-error" role="alert">{error}</p>}
        <SupportDesk key={user.username} request={supportRequest} role={user.role}/>
      </> : showAnswers && filteredClient && session ? <>
        <section className="page-heading"><div><h1>Jobsheet Answers</h1><p>Search {filteredClient.name}’s scope and the shared studio handbook.</p></div>
          <button className="secondary" onClick={() => setShowAnswers(false)}>Back to tasks</button></section>
        <Answers key={filteredClient.id} client={filteredClient.name} ask={async question => {
          try { return await api<Answer>('/answers', 'POST', { client_id: filteredClient.id, question }, session.csrf); }
          catch (e) { if (e instanceof ApiError && e.status === 401) report(e); throw e; }
        }}/>
      </> : <><section className="page-heading"><div><h1>{filteredClient ? filteredClient.name : 'Tasks'}<span className="heading-count">{scoped.length}</span></h1><p>{filteredClient ? filteredClient.brief : 'Track the work you’ve agreed with each client.'}</p></div><div className="heading-actions"><button className="secondary" disabled={!register?.clients.length} onClick={() => { setClientId(clientId || register!.clients[0].id); setShowAnswers(true); }}>Ask about scope</button>{user.role === 'admin' && <button className="primary" disabled={busy} onClick={() => { setError(''); setEditor('new'); }}><span aria-hidden="true">+</span> New task</button>}</div></section>
      <div className="feedback" aria-live="polite">{error ? <div role="alert" className="error">{error}<button className="text-button" onClick={refresh} disabled={busy}>Retry</button></div> : notice ? <p className="notice">✓ {notice}</p> : user.role === 'viewer' ? <p>You have read-only access. Sign in as admin to add or edit tasks.</p> : null}</div>
      {!register ? <div className="loading">{busy ? 'Loading tasks…' : 'Tasks could not be loaded.'}<button onClick={refresh} disabled={busy}>Try again</button></div> : <div className="work-layout">
        {selected && selectedClient && <a className="selected-task-link" href="#selected-task-details">
          <span>Selected task<strong>{selected.title}</strong></span><span aria-hidden="true">↓</span>
        </a>}
        <section id="task-register" tabIndex={-1} className="task-list" aria-label="Task register">
          <div className="table-toolbar"><label className="search"><svg aria-hidden="true" viewBox="0 0 24 24"><circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 5 5"/></svg><input aria-label="Search tasks" placeholder="Search tasks, clients, owners…" value={search} onChange={e => setSearch(e.target.value)}/></label><button className="secondary refresh" onClick={refresh} disabled={busy}><span aria-hidden="true">↻</span>{busy ? 'Refreshing…' : 'Refresh'}</button></div>
          <div className="status-filters" aria-label="Filter by status"><button aria-pressed={status === 'all'} onClick={() => setStatus('all')}>All<span>{scoped.length}</span></button>{states.map(s => <button key={s} aria-pressed={!showAnswers && status === s} onClick={() => setStatus(s)}>{labels[s]}<span>{!clientId && !search ? register.counts[s] : scoped.filter(t => t.status === s).length}</span></button>)}</div>
          {visible.length ? <div className="table-wrap"><table><thead><tr><th scope="col">Task</th><th scope="col" className="client-col">Client</th><th scope="col" className="owner-col">Owner</th><th scope="col">Due date <span aria-hidden="true">↓</span></th><th scope="col">Status</th></tr></thead><tbody>{visible.map(t => <tr key={t.id} className={selected?.id === t.id ? 'selected' : ''}><td><div className="task-cell"><span className="task-id">{String(t.id).padStart(3,'0')}</span><div><button className="task-title" aria-pressed={selected?.id === t.id} onClick={() => setSelectedId(t.id)}>{t.title}</button><small className="mobile-client">{register.clients.find(c => c.id === t.client_id)?.name}</small></div></div></td><td className="client-col">{register.clients.find(c => c.id === t.client_id)?.name}</td><td className="owner-col"><span className="owner">{t.owner}</span></td><td className={overdue(t) ? 'overdue' : ''}>{dateLabel(t.due_date)}{overdue(t) && <small>Overdue</small>}</td><td><span className={`status ${t.status}`}><i/>{labels[t.status]}</span></td></tr>)}</tbody></table></div> : <div className="empty"><strong>No matching tasks</strong><p>Try a different client, status or search term.</p><button className="secondary" onClick={() => { setClientId(0); setStatus('all'); setSearch(''); }}>Clear filters</button></div>}
          <div className="table-footer"><span>{visible.length} of {register.tasks.length} tasks</span><span>Sorted by due date</span></div>
        </section>
        <aside id="selected-task-details" tabIndex={-1} className="task-detail" aria-label="Selected task details">{selected && selectedClient ? <><div className="detail-heading"><span>Task details <a className="back-to-task-list" href="#task-register">↑ Task list</a></span><code>JB-{String(selected.id).padStart(3,'0')}</code></div><div className="detail-body"><span className={`status ${selected.status}`}><i/>{labels[selected.status]}</span><h2>{selected.title}</h2><dl className="task-meta"><div><dt>Client</dt><dd>{selectedClient.name}</dd></div><div><dt>Owner</dt><dd>{selected.owner}</dd></div><div><dt>Due date</dt><dd className={overdue(selected) ? 'overdue' : ''}>{dateLabel(selected.due_date)} {new Date(`${selected.due_date}T12:00:00`).getFullYear()}</dd></div></dl><h3>Working notes</h3><p className="task-notes">{selected.notes || 'No notes added.'}</p>{user.role === 'admin' && <button className="secondary full" disabled={busy} onClick={() => { setError(''); setEditor(selected); }}>Edit task</button>}<div className="client-brief"><span className={`client-symbol client-${selectedClient.id}`}>{selectedClient.initials}</span><div><strong>{selectedClient.name}</strong><small>{selectedClient.sector}</small><p>{selectedClient.brief}</p><small>{selectedClient.contact} · sample contact</small></div></div><p className="updated">Updated by {selected.updated_by}<br/>{new Date(selected.updated_at).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}</p></div></> : <div className="detail-placeholder">Select a task to view its details.</div>}</aside>
      </div>}
      </>}
      </main><footer className="page-footer"><span>Jobsheet · Personal portfolio project</span><span>Fictional records · Saved on this computer</span></footer></div>
    </div>}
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
  return <dialog ref={dialog} className="editor" aria-labelledby="editor-title" onCancel={e => { e.preventDefault(); if (!busy) onClose(); }}><form onSubmit={submit}><div className="editor-heading"><p className="editor-caption">TASK DETAILS</p><button type="button" aria-label="Close task editor" disabled={busy} onClick={onClose}>×</button></div><h2 id="editor-title">{original === 'new' ? 'New task' : 'Edit task'}</h2><fieldset disabled={busy}><label>Task title<input ref={titleInput} value={draft.title} onChange={e => update('title', e.target.value)} required minLength={3} maxLength={120} placeholder="What needs to happen next?"/></label><div className="form-pair"><label>Client<select value={draft.client_id} onChange={e => update('client_id', Number(e.target.value))}>{clients.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}</select></label><label>Owner<input value={draft.owner} onChange={e => update('owner', e.target.value)} required minLength={2} maxLength={50} placeholder="Fictional team member"/></label></div><div className="form-pair"><label>Due date<input type="date" value={draft.due_date} onInput={e => update('due_date', e.currentTarget.value)} required/></label><label>Status<select value={draft.status} onChange={e => update('status', e.target.value as Status)}>{states.map(s => <option key={s} value={s}>{labels[s]}</option>)}</select></label></div><label>Working notes<textarea rows={4} value={draft.notes} onChange={e => update('notes', e.target.value)} maxLength={1500} placeholder="Add context or a next step for your team"/></label></fieldset>{error && <p role="alert" className="error">{error}</p>}<div className="editor-actions"><button type="button" className="text-button" disabled={busy} onClick={onClose}>Cancel</button><button type="submit" className="primary" disabled={busy}>{busy ? 'Saving…' : original === 'new' ? 'Create task' : 'Save changes'}</button></div></form></dialog>;
}

const inQuoting = location.pathname === '/quoting' || location.pathname.startsWith('/quoting/customer/');
createRoot(document.getElementById('root')!).render(inQuoting ? <Quoting request={api}/> : <App/>);
