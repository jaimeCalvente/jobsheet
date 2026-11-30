import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { Answers, type Answer } from './Answers';
import './support.css';

type Kind = 'incident' | 'service_request' | 'change_request';
type Status = 'open' | 'in_progress' | 'waiting' | 'resolved';
type Priority = 'normal' | 'high' | 'urgent';
type Ticket = { id: number; client_id: number; client: string; kind: Kind; title: string; status: Status; updated_at: string; priority?: Priority; owner?: string };
type Entry = { id: number; kind: 'message' | 'note' | 'status' | 'assignment' | 'resolution'; author: string; body: string; created_at: string };
type Detail = Ticket & { entries: Entry[]; version: number; resolution: string; status_options?: Status[] };
type Queue = { clients: { id: number; name: string }[]; tickets: Ticket[] };
type Evidence = { observed: { id: number; fact: string; source: string; observed_at: string }[]; possible_causes: string[]; next_check: string };
export type SupportRequest = <T>(path: string, method?: string, body?: unknown) => Promise<T>;

const kinds: Record<Kind, string> = { incident: 'Incident', service_request: 'Service request', change_request: 'Change request' };
const states: Record<Status, string> = { open: 'Open', in_progress: 'In progress', waiting: 'Waiting', resolved: 'Resolved' };
const statusStyle: Record<Status, string> = { open: 'todo', in_progress: 'doing', waiting: 'waiting', resolved: 'done' };
const priorities: Priority[] = ['normal', 'high', 'urgent'];
const owners = ['Janet', 'Darren', 'Asif'];
const defaults: Record<Kind, string> = {
  incident: 'How should the studio investigate an enquiry form that accepts submissions but fails to deliver email?',
  service_request: 'Is a published opening-hours update included in website support?',
  change_request: 'Is a third round of homepage revisions included, and what should the studio do if it is extra?',
};
const ticketRef = (id: number) => 'JB-' + String(id).padStart(3, '0');
const timeLabel = (iso: string) => new Date(iso).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'UTC' }) + ' UTC';
const eventTime = (iso: string) => new Date(iso).toLocaleString('en-GB', {
  day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', second: '2-digit', timeZone: 'UTC',
}) + ' UTC';
const errorText = (error: unknown) => error instanceof Error ? error.message : 'This request could not be completed.';

function TicketStatus({ status }: { status: Status }) {
  return <span className={'state ' + statusStyle[status]}>{states[status]}</span>;
}

export function SupportDesk({ request, role }: { request: SupportRequest; role: 'admin' | 'viewer' | 'client' }) {
  const [queue, setQueue] = useState<Queue | null>(null);
  const [selected, setSelected] = useState<number | null>(null);
  const [filter, setFilter] = useState<Status | 'all'>('all');
  const [search, setSearch] = useState('');
  const [create, setCreate] = useState(false);
  const [loading, setLoading] = useState(false);
  const [refreshToken, setRefreshToken] = useState(0);
  const [error, setError] = useState('');
  const isClient = role === 'client';

  async function refresh() {
    setLoading(true); setError('');
    try { setQueue(await request<Queue>('/tickets')); setRefreshToken(n => n + 1); }
    catch (err) { setError(errorText(err)); }
    finally { setLoading(false); }
  }
  useEffect(() => { void refresh(); }, []);

  function record(ticket: Detail) {
    const { entries, version, status_options, resolution, ...summary } = ticket;
    setQueue(previous => previous && {
      ...previous,
      tickets: [...previous.tickets.filter(t => t.id !== summary.id), summary].sort(
        (a, b) => Number(a.status === 'resolved') - Number(b.status === 'resolved')
          || b.updated_at.localeCompare(a.updated_at) || a.id - b.id
      ),
    });
  }

  const filtered = (queue?.tickets || []).filter(t => (filter === 'all' || filter === t.status)
    && (ticketRef(t.id) + ' ' + t.title + ' ' + t.client).toLowerCase().includes(search.trim().toLowerCase()));
  const ticket = filtered.find(t => t.id === selected) || filtered[0];
  useEffect(() => {
    if (ticket && ticket.id !== selected) setSelected(ticket.id);
  }, [ticket?.id, selected]);

  return <div className="support">
    <header className="toolbar"><div><h1>{isClient ? 'My requests' : 'Support desk'}</h1>
      <p className="toolbar-sub">{isClient ? queue?.clients[0]?.name : 'Incidents, service requests and changes from clients'}</p>
    </div>
    <div className="toolbar-actions">
      <button className="secondary" type="button" onClick={refresh} disabled={loading}>{loading ? 'Refreshing…' : 'Refresh'}</button>
      {role !== 'viewer' && <button className="primary" type="button" onClick={() => setCreate(true)} disabled={!queue}>New request</button>}
    </div></header>
    {error && <p role="alert" className="error support-error">{error}</p>}
    <div className="support-layout">
      <section className="support-queue" aria-label="Ticket queue">
        <div className="queue-controls">
          <label>Search requests<input type="search" value={search} placeholder="Ticket, subject or client" onChange={e => setSearch(e.target.value)}/></label>
          <label>Status<select value={filter} onChange={e => setFilter(e.target.value as Status | 'all')}>
            <option value="all">All statuses</option>
            {Object.entries(states).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select></label>
        </div>
        {queue ? filtered.length ? <ul className="queue-list">
          {filtered.map(t => <li key={t.id}>
            <button type="button" aria-pressed={ticket?.id === t.id} onClick={() => setSelected(t.id)}>
              <span className="queue-top"><span className="queue-ref">{ticketRef(t.id)}</span><span>{kinds[t.kind]}</span><TicketStatus status={t.status}/></span>
              <strong>{t.title}</strong>
              <span className="queue-meta"><span>{isClient ? timeLabel(t.updated_at) : t.client}</span>{t.priority && t.priority !== 'normal' && <b className={'priority-' + t.priority}>{t.priority === 'urgent' ? 'Urgent' : 'High priority'}</b>}</span>
            </button>
          </li>)}
        </ul> : <p className="support-empty">{queue.tickets.length ? 'No requests match these filters.' : 'No requests yet.'}</p>
          : <p className="support-empty">{loading ? 'Loading requests…' : 'Refresh to load requests.'}</p>}
        {queue && <p className="queue-footer">{filtered.length} of {queue.tickets.length} requests</p>}
      </section>
      {ticket ? <TicketView key={ticket.id} ticket={ticket} role={role} request={request} onCommit={record} refreshToken={refreshToken}/>
        : <div className="support-thread support-empty">Select a request to see its conversation.</div>}
    </div>
    {create && queue && <NewTicket clients={queue.clients} isClient={isClient} request={request} close={() => setCreate(false)}
      onCreate={detail => { record(detail); setSelected(detail.id); setFilter('all'); setSearch(''); setCreate(false); }}/>}
  </div>;
}

function TicketView({ ticket, role, request, onCommit, refreshToken }: { ticket: Ticket; role: 'admin' | 'viewer' | 'client'; request: SupportRequest; onCommit: (detail: Detail) => void; refreshToken: number }) {
  const path = '/tickets/' + ticket.id;
  const [detail, setDetail] = useState<Detail | null>(null);
  const [tab, setTab] = useState<'conversation' | 'evidence' | 'answers'>('conversation');
  const [refreshing, setRefreshing] = useState(false);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState('');
  const [publicDraft, setPublicDraft] = useState('');
  const [internalDraft, setInternalDraft] = useState('');
  const [visibility, setVisibility] = useState<'public' | 'internal'>('public');
  const isClient = role === 'client';
  const canReply = role !== 'viewer';

  useEffect(() => {
    let active = true;
    setRefreshing(true); setError('');
    request<Detail>(path).then(result => { if (active) setDetail(result); })
      .catch(err => { if (active) setError(errorText(err)); })
      .finally(() => { if (active) setRefreshing(false); });
    return () => { active = false; };
  }, [path, refreshToken]);

  async function mutate(method: string, suffix: string, body: unknown) {
    if (working || refreshing) return false;
    setWorking(true); setError('');
    try {
      const saved = await request<Detail>(path + suffix, method, body);
      setDetail(saved); onCommit(saved);
      return true;
    } catch (err) { setError(errorText(err)); return false; }
    finally { setWorking(false); }
  }

  async function reply(event: FormEvent) {
    event.preventDefault();
    if (await mutate('POST', '/replies', { body: draft, visibility: replyVisibility })) editDraft('');
  }
  const staff = !isClient;
  const admin = role === 'admin';
  const resolved = detail?.status === 'resolved';
  const busy = working || refreshing;
  const replyVisibility = resolved ? 'internal' : visibility;
  const draft = replyVisibility === 'internal' ? internalDraft : publicDraft;
  const editDraft = replyVisibility === 'internal' ? setInternalDraft : setPublicDraft;
  return <section className="support-thread" aria-label="Selected request">
    <header className="ticket-heading">
      <p className="ticket-kicker"><span className="queue-ref">{ticketRef(ticket.id)}</span><span>{kinds[ticket.kind]}</span></p>
      <h2>{ticket.title}</h2>
      <dl className="ticket-facts">
        <div><dt>Status</dt><dd><TicketStatus status={detail?.status || ticket.status}/></dd></div>
        <div><dt>Client</dt><dd>{ticket.client}</dd></div>
        {staff && <div><dt>Owner</dt><dd>{detail?.owner || ticket.owner || 'Unassigned'}</dd></div>}
        {staff && ticket.priority && <div><dt>Priority</dt><dd className={'priority-' + ticket.priority}>{ticket.priority.charAt(0).toUpperCase() + ticket.priority.slice(1)}</dd></div>}
      </dl>
    </header>
    <nav className="ticket-tabs" aria-label="Ticket sections">
      <button type="button" aria-pressed={tab === 'conversation'} onClick={() => setTab('conversation')}>Conversation</button>
      {staff && ticket.kind === 'incident' && <button type="button" aria-pressed={tab === 'evidence'} onClick={() => setTab('evidence')}>Incident evidence</button>}
      {staff && <button type="button" aria-pressed={tab === 'answers'} onClick={() => setTab('answers')}>Answers</button>}
    </nav>
    {error && <p role="alert" className="error support-error">{error}</p>}
    {tab === 'evidence' && staff && <EvidencePanel request={request} path={path}/>}
    {tab === 'answers' && staff && <div className="ticket-answers">
      <Answers client={ticket.client} initialQuestion={defaults[ticket.kind]}
        ask={question => request<Answer>(path + '/answers', 'POST', { question })}
        onDraft={admin && detail && !resolved ? () => {
          setVisibility('public'); setTab('conversation');
          requestAnimationFrame(() => document.getElementById('ticket-reply')?.focus());
        } : undefined}/>
    </div>}
    {tab === 'conversation' && (detail ? <>
      {admin && <ManageTicket key={detail.version} detail={detail} busy={busy} save={body => mutate('PATCH', '', body)}/>}
      {resolved && <div className="resolution-summary"><h3>Resolution</h3><p>{detail.resolution}</p></div>}
      <ol className="ticket-timeline" aria-label="Conversation and status history">
        {detail.entries.map(e => <li key={e.id} className={'ticket-entry entry-' + e.kind}>
          <div className="entry-meta"><strong>{e.author}</strong>
            {e.kind !== 'message' && <span>{({ note: 'Internal note', status: 'Status changed', assignment: 'Assignment changed', resolution: 'Resolution recorded' })[e.kind]}</span>}
            <time dateTime={e.created_at}>{timeLabel(e.created_at)}</time></div>
          <p>{e.kind === 'status' ? 'From ' + e.body.split(' → ').map(s => states[s as Status] || s).join(' to ') : e.body}</p>
        </li>)}
      </ol>
      {canReply && resolved && <div className="reopen-box">
        <button type="button" className="secondary" disabled={busy} onClick={() => void mutate('POST', '/reopen', { version: detail.version })}>Reopen request</button>
      </div>}
      {canReply && (!resolved || admin) && <form className="ticket-composer" onSubmit={reply}>
        <fieldset disabled={busy}>
          {admin && <label>Visibility<select value={replyVisibility}
            onChange={e => setVisibility(e.target.value as 'public' | 'internal')}>
            {!resolved && <option value="public">Public reply</option>}
            <option value="internal">Internal note</option>
          </select></label>}
          <label htmlFor="ticket-reply">{replyVisibility === 'internal' ? 'Internal note' : 'Write a reply'}
            <textarea id="ticket-reply" rows={4} value={draft} required minLength={3} maxLength={2000}
              onChange={e => editDraft(e.target.value)}/>
          </label>
          <div className="composer-action"><span>{replyVisibility === 'internal' ? 'Only studio staff can see this note.' : 'Visible to the client and studio.'}</span>
            <button className="primary" type="submit" disabled={draft.trim().length < 3 || draft.length > 2000}>
              {replyVisibility === 'internal' ? 'Save internal note' : 'Post public reply'}
            </button></div>
        </fieldset>
      </form>}
    </> : <p className="support-empty">{refreshing ? 'Loading conversation…' : 'Refresh to load this request.'}</p>)}
  </section>;
}

function ManageTicket({ detail, busy, save }: { detail: Detail; busy: boolean; save: (body: unknown) => Promise<boolean> }) {
  const [status, setStatus] = useState(detail.status);
  const [priority, setPriority] = useState(detail.priority || 'normal');
  const [owner, setOwner] = useState(detail.owner || '');
  const [resolution, setResolution] = useState(detail.resolution);
  const allowSave = status !== detail.status || priority !== detail.priority || owner !== detail.owner
    || (status === 'resolved' && resolution.trim() !== detail.resolution);
  function submit(e: FormEvent) {
    e.preventDefault();
    void save({ version: detail.version, status, priority, owner, resolution: status === 'resolved' ? resolution : '' });
  }
  return <form className="ticket-management" onSubmit={submit}>
    <fieldset disabled={busy}>
      <div className="management-fields">
        <label>Status<select value={status} onChange={e => setStatus(e.target.value as Status)}>
          {[detail.status, ...(detail.status_options || [])].map(s => <option key={s} value={s}>{states[s]}</option>)}
        </select></label>
        <label>Priority<select value={priority} onChange={e => setPriority(e.target.value as Priority)}>
          {priorities.map(p => <option key={p} value={p}>{p.charAt(0).toUpperCase() + p.slice(1)}</option>)}
        </select></label>
        <label>Owner<select value={owner} onChange={e => setOwner(e.target.value)}>
          <option value="">Unassigned</option>{owners.map(value => <option key={value}>{value}</option>)}
        </select></label>
        <button type="submit" className="secondary" disabled={!allowSave}>Save changes</button>
      </div>
      {status === 'resolved' && <label className="resolution-input">Customer-visible resolution<textarea value={resolution} required rows={2} maxLength={2000} onChange={e => setResolution(e.target.value)}/></label>}
    </fieldset>
  </form>;
}

function EvidencePanel({ request, path }: { request: SupportRequest; path: string }) {
  const [evidence, setEvidence] = useState<Evidence | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    request<Evidence>(path + '/evidence').then(value => { if (active) setEvidence(value); })
      .catch(err => { if (active) setError(errorText(err)); });
    return () => { active = false; };
  }, [path]);
  if (error) return <p role="alert" className="error support-error">{error}</p>;
  if (!evidence) return <p className="support-empty">Loading incident evidence…</p>;
  return <div className="incident-evidence">
    <section><h3>Observed facts</h3>
      {evidence.observed.length ? <ol>{evidence.observed.map(e => <li key={e.id}>
        <div><strong>{e.source}</strong> <time dateTime={e.observed_at}>{eventTime(e.observed_at)}</time></div>
        <p>{e.fact}</p>
      </li>)}</ol> : <p>No evidence has been recorded for this incident.</p>}
    </section>
    <section><h3>Possible causes</h3>
      {evidence.possible_causes.length ? <ul>{evidence.possible_causes.map(c => <li key={c}>{c}</li>)}</ul>
        : <p>More evidence is needed before suggesting a cause.</p>}
    </section>
    <section><h3>Next check</h3><p>{evidence.next_check}</p></section>
  </div>;
}

function NewTicket({ clients, isClient, request, close, onCreate }: { clients: Queue['clients']; isClient: boolean; request: SupportRequest; close: () => void; onCreate: (detail: Detail) => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [client, setClient] = useState(clients[0].id);
  const [kind, setKind] = useState<Kind>('service_request');
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => { dialog.current?.showModal(); }, []);
  async function submit(e: FormEvent) {
    e.preventDefault(); setBusy(true); setError('');
    try { onCreate(await request<Detail>('/tickets', 'POST', { ...(isClient ? {} : { client_id: client }), kind, title, body })); }
    catch (err) { setError(errorText(err)); }
    finally { setBusy(false); }
  }
  return <dialog ref={dialog} className="editor" aria-labelledby="new-request-title" onCancel={e => { e.preventDefault(); if (!busy) close(); }}>
    <form onSubmit={submit}>
      <h2 id="new-request-title">New request</h2>
      <fieldset disabled={busy}>
        {!isClient && <label>Client<select value={client} onChange={e => setClient(Number(e.target.value))}>
          {clients.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
        </select></label>}
        <label>Request type<select value={kind} onChange={e => setKind(e.target.value as Kind)}>
          {Object.entries(kinds).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select></label>
        <label>Subject<input value={title} required minLength={3} maxLength={120} onChange={e => setTitle(e.target.value)}/></label>
        <label>What do you need?<textarea rows={4} value={body} required minLength={3} maxLength={2000} onChange={e => setBody(e.target.value)}/></label>
      </fieldset>
      {error && <p role="alert" className="error">{error}</p>}
      <div className="editor-actions">
        <button type="button" className="text-button" disabled={busy} onClick={close}>Cancel</button>
        <button type="submit" className="primary" disabled={busy}>Create request</button>
      </div>
    </form>
  </dialog>;
}
