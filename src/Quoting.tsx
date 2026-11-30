import { useEffect, useRef, useState } from 'react';
import type { ChangeEvent, ReactNode } from 'react';
import { DemoStrip, Shell, initialHash, type NavGroup, type ShellUser } from './Shell';
import './quoting.css';

type Request = <T>(path: string, method?: string, body?: unknown, csrf?: string) => Promise<T>;
type Product = { sku: string; name: string; unit: 'each' | 'hour'; cost: number; price: number; version: number };
type Line = { sku: string; quarters: number; price: number };
type Draft = { customer: string; job: string; notes: string; discount: number; lines: Line[] };
type Revision = { quote_id: number; reference: string; revision: number; version: number; issued_at: string | null; draft: Draft; totals: Totals | null };
type SupplierRow = { row: number; sku: string; description: string; cost: number | null; status: 'matched' | 'duplicate' | 'unmatched' | 'invalid'; previous_cost: number | null; resolved_sku?: string | null };
type SupplierImport = { id: number; filename: string; rows: SupplierRow[]; applied_at: string | null };
type Workspace = { catalog: Product[]; revisions: Revision[]; imports: SupplierImport[] };
type Totals = ReturnType<typeof estimate>;
type Customer = Pick<Draft, 'customer' | 'job' | 'notes' | 'discount'> & Pick<Totals, 'subtotal' | 'vat' | 'total' | 'discount_amount'> & {
  reference: string; revision: number; issued_at: string; valid_until: string; vat_rate: number;
  lines: (Line & { name: string; unit: string; gross: number })[];
};
type Tab = 'quotes' | 'catalog' | 'imports';
type Session = { csrf: string; support_enabled?: boolean; user: { username: string; role: 'admin' | 'viewer' | 'client' } | null };

const moneyFormat = new Intl.NumberFormat('en-GB', { style: 'currency', currency: 'GBP' });
const money = (n: number) => moneyFormat.format(n / 100);
const pct = (n: number) => n.toFixed(1) + '%';
const date = (value: string) => new Date(value).toLocaleDateString('en-GB', { year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC' });
const keyOf = (q: Revision) => q.quote_id + '/' + q.revision;
const label = (q: Pick<Revision, 'reference' | 'revision'>) => q.reference + ' rev ' + q.revision;
const endpoint = '/quoting';
const newDraft = (): Draft => ({ customer: '', job: '', notes: '', discount: 0, lines: [] });
const marginOf = (cost: number, revenue: number) => revenue ? (revenue - cost) / revenue * 100 : 0;
const targetPrice = (cost: number, discount = 0) => Math.ceil(cost * 10000 / (70 * (100 - discount)));
const roundMoney = (n: number, d: number) => Math.floor((n * 2 + d) / (d * 2));
const quantity = (quarters: number) => String(quarters / 4);
const tabs: [Tab, string][] = [['quotes', 'Quotes'], ['catalog', 'Price book'], ['imports', 'Supplier imports']];

function estimate(draft: Draft, catalog: Product[]) {
  const lines = draft.lines.map(line => {
    const product = catalog.find(item => item.sku === line.sku)!;
    const gross = roundMoney(line.quarters * line.price, 4);
    const net = roundMoney(gross * (100 - draft.discount), 100);
    const cost = roundMoney(line.quarters * product.cost, 4);
    return { ...line, name: product.name, unit: product.unit, unit_cost: product.cost, gross, net, cost,
      margin: marginOf(cost, net), below_floor: !net || (net - cost) * 100 < net * 25 };
  });
  const subtotal = lines.reduce((sum, line) => sum + line.gross, 0);
  const net = lines.reduce((sum, line) => sum + line.net, 0);
  const cost = lines.reduce((sum, line) => sum + line.cost, 0);
  const vat = roundMoney(net * 20, 100);
  return { lines, subtotal, net, cost, vat, discount_amount: subtotal - net, total: net + vat, profit: net - cost, margin: marginOf(cost, net) };
}

function sampleDraft(catalog: Product[], marginExample = false): Draft {
  return {
    customer: 'Granby Court Hotel',
    job: 'Pool circulation pump replacement',
    notes: 'Supply and fit a replacement circulation pump and seal kit. Includes commissioning, a pressure test and handover to the maintenance team.',
    discount: 0,
    lines: ['PMP-075', 'SEAL-32', 'LABOUR'].map(sku => ({
      sku, quarters: sku === 'LABOUR' ? 10 : 4,
      price: marginExample && sku === 'PMP-075' ? 10000 : catalog.find(product => product.sku === sku)!.price,
    })),
  };
}

function Icon({ name, size = 16 }: { name: 'add' | 'remove'; size?: number }) {
  const paths = { add: <path d="M12 5v14M5 12h14"/>, remove: <path d="m7 7 10 10M7 17 17 7"/> };
  return <svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">{paths[name]}</svg>;
}

export function Quoting({ request }: { request: Request }) {
  const customerPath = location.pathname.match(/^\/quoting\/customer\/(\d+)\/(\d+)$/);
  document.title = 'Jobsheet Quoting';
  return customerPath ? <CustomerDocument request={request} revisionKey={customerPath.slice(1).join('/')}/> : <QuotingWorkspace request={request}/>;
}

function QuotingWorkspace({ request }: { request: Request }) {
  const [example, setExample] = useState<Product[]>();
  const [localDraft, setLocalDraft] = useState<Draft>();
  const [session, setSession] = useState<Session>();
  const [data, setData] = useState<Workspace>();
  const [tab, setTab] = useState<Tab>(() => initialHash() === 'catalog' || initialHash() === 'imports' ? initialHash() as Tab : 'quotes');
  const [selected, setSelected] = useState<Revision | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [initialDraft, setInitialDraft] = useState<Draft | null>(null);
  const [importId, setImportId] = useState<number>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [priceChanges, setPriceChanges] = useState<Record<string, string>>({});
  const [updatedSku, setUpdatedSku] = useState('');
  const [resolutions, setResolutions] = useState<Record<number, string>>({});
  const [addSku, setAddSku] = useState('PMP-075');
  const [preview, setPreview] = useState(false);
  const activeImport = data?.imports.find(record => record.id === importId) ?? data?.imports[0];
  const admin = session?.user?.role === 'admin';
  const marginExample = new URLSearchParams(location.search).get('example') === 'margin';
  const dirty = Boolean(draft && JSON.stringify(draft) !== JSON.stringify(selected?.draft ?? initialDraft));
  const sampleDirty = Boolean(!data && example && localDraft && JSON.stringify(localDraft) !== JSON.stringify(sampleDraft(example, marginExample && !session?.user)));
  useEffect(() => {
    if (!dirty && !sampleDirty) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty, sampleDirty]);

  const load = async (openSample = false) => {
    const workspace = await request<Workspace>(endpoint);
    setData(workspace);
    if (openSample && !workspace.revisions.length) {
      const initial = sampleDraft(workspace.catalog);
      setInitialDraft(initial);
      setDraft(initial);
    }
  };
  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    setError('');
    setNotice('');
    try { await work(); }
    catch (reason) { setError(reason instanceof Error ? reason.message : 'Please try again.'); }
    finally { setBusy(false); }
  };
  useEffect(() => {
    void run(async () => {
      const state = await request<Session>('/session');
      setSession(state);
      if (state.user && state.user.role !== 'client') await load(state.user.role === 'admin');
      else await loadExample(!state.user);
    });
  }, []);

  async function loadExample(guest: boolean) {
    const products = await request<Product[]>(endpoint + '/example');
    setExample(products);
    setLocalDraft(sampleDraft(products, guest && marginExample));
    setPreview(false);
  }

  function togglePreview() {
    if (preview || document.querySelector<HTMLFormElement>('#fq-draft-form')?.reportValidity()) setPreview(!preview);
  }

  async function login(saveSample: boolean) {
    if (!preview && !document.querySelector<HTMLFormElement>('#fq-draft-form')?.reportValidity()) return;
    await run(async () => {
      const state = session ?? await request<Session>('/session');
      const signedIn = await request<Session>('/login', 'POST', { username: 'admin', password: 'edit-demo-2026' }, state.csrf);
      setSession(signedIn);
      setDraft(localDraft ?? null);
      setInitialDraft(example ? sampleDraft(example, marginExample) : null);
      await load();
      if (saveSample && localDraft) {
        const saved = await request<Revision>(endpoint + '/quotes', 'POST', localDraft, signedIn.csrf);
        open(saved);
        setNotice('Draft saved to the quote register.');
        await load();
      } else {
        setSelected(null);
        setDraft(localDraft ? structuredClone(localDraft) : null);
        setPreview(false);
      }
    });
  }

  function choose(view: Tab) {
    setTab(view);
    setError('');
    setNotice('');
    history.replaceState(null, '', location.pathname + location.search + (view === 'quotes' ? '' : '#' + view));
  }

  function open(revision: Revision) {
    setPreview(false);
    setSelected(revision);
    setDraft(revision.issued_at ? null : structuredClone(revision.draft));
    choose('quotes');
  }

  function start(sample: boolean) {
    setPreview(false);
    setSelected(null);
    const initial = sample ? sampleDraft(data!.catalog) : newDraft();
    setInitialDraft(initial);
    setDraft(initial);
    choose('quotes');
  }

  function exitDraft() {
    if (dirty && !window.confirm('Discard unsaved quote changes?')) return;
    setDraft(null);
    setPreview(false);
    setSelected(null);
    choose('quotes');
  }

  async function save(issue: boolean) {
    if (!draft || !session) return;
    if (!document.querySelector<HTMLFormElement>('#fq-draft-form')?.reportValidity()) return;
    await run(async () => {
      let current = selected;
      if (!current) {
        current = await request<Revision>(endpoint + '/quotes', 'POST', draft, session.csrf);
        setSelected(current);
      }
      if (issue) {
        const book_versions = Object.fromEntries(draft.lines.map(line => [line.sku, data!.catalog.find(item => item.sku === line.sku)!.version]));
        current = await request<Revision>(endpoint + '/quotes/' + keyOf(current) + '/issue', 'POST', { ...draft, version: current.version, book_versions }, session.csrf);
      } else if (selected) {
        current = await request<Revision>(endpoint + '/quotes/' + keyOf(current), 'PATCH', { ...draft, version: current.version }, session.csrf);
      }
      open(current);
      setNotice(issue ? 'Quote issued.' : 'Draft saved.');
      await load();
    });
  }

  async function importFile(filename: string, text: string) {
    if (!session) return;
    const record = await request<SupplierImport>(endpoint + '/imports', 'POST', { filename, text }, session.csrf);
    setImportId(record.id);
    setResolutions({});
    await load();
  }

  async function upload(event: ChangeEvent<HTMLInputElement>) {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = '';
    if (!file || !session) return;
    await run(async () => {
      if (file.size > 100_000) throw new Error('Choose a CSV of up to 100 KB.');
      await importFile(file.name, await file.text());
    });
  }
  async function importExample() {
    await run(async () => {
      const response = await fetch('/supplier-prices.csv');
      if (!response.ok) throw new Error('The sample supplier file could not be opened.');
      await importFile('supplier-prices.csv', await response.text());
    });
  }

  async function apply() {
    if (!activeImport || !session) return;
    await run(async () => {
      await request(endpoint + '/imports/' + activeImport.id + '/apply', 'POST', {
        resolutions: activeImport.rows.filter(row => row.status !== 'matched').map(row => ({ row: row.row, sku: resolutions[row.row] || null })),
      }, session.csrf);
      await load();
      setNotice('Supplier costs applied. Review selling prices in the price book.');
    });
  }

  async function setPrice(product: Product, price: number) {
    await run(async () => {
      await request(endpoint + '/catalog/' + product.sku, 'PATCH', { price, version: product.version }, session?.csrf);
      await load();
      setPriceChanges(current => Object.fromEntries(Object.entries(current).filter(([sku]) => sku !== product.sku)));
      setUpdatedSku(product.sku);
      setNotice(product.sku + ' selling price updated.');
    });
  }

  async function revise(record: Revision) {
    await run(async () => {
      const next = await request<Revision>(endpoint + '/quotes/' + keyOf(record) + '/revise', 'POST', {}, session?.csrf);
      open(next);
      await load();
    });
  }

  async function logout() {
    if (dirty && !window.confirm('Discard unsaved quote changes?')) return;
    await run(async () => {
      await request('/logout', 'POST', {}, session?.csrf);
      setSelected(null);
      setDraft(null);
      setData(undefined);
      setSession(await request<Session>('/session'));
      await loadExample(true);
    });
  }

  const user = session?.user;
  const staff = Boolean(user && user.role !== 'client');
  const groups: NavGroup[] = [
    { label: 'Quoting', aria: 'Quoting navigation', items: data
      ? tabs.map(([view, text]) => ({ key: view, label: text, current: tab === view, onSelect: () => view === 'quotes' && tab === 'quotes' && (selected || draft) ? exitDraft() : choose(view) }))
      : [{ key: 'quotes', label: 'Quotes', current: true }] },
    { label: 'Office', aria: 'Office', items: staff ? [
      ...(session?.support_enabled ? [{ key: 'support', label: 'Support desk', href: '/#support' }] : []),
      { key: 'tasks', label: 'Tasks', href: '/#tasks' },
      { key: 'answers', label: 'Answers', href: '/#answers' },
    ] : [] },
  ];
  const account: ShellUser | undefined = !user ? undefined : user.role === 'admin' ? { name: 'Studio admin', detail: 'Estimator, can issue quotes' }
    : user.role === 'viewer' ? { name: 'Studio viewer', detail: 'Read-only access' } : { name: user.username === 'dunmore' ? 'Dunmore Hotel' : 'Bhatti Homeware', detail: 'Client account' };
  const latest = selected && data ? selected.revision === Math.max(...data.revisions.filter(record => record.quote_id === selected.quote_id).map(record => record.revision)) : false;
  const flash = <div className="fq-flash" aria-live="polite">{error && <p role="alert" className="fq-warning">{error}</p>}{notice && <p className="fq-success">{notice}</p>}</div>;
  const opened = draft ?? selected?.draft;

  return <Shell notice="Demo with a fictional company, customers and prices." groups={groups} user={account}
    onSignOut={user ? logout : undefined} signOutDisabled={busy} footer={!user ? <a href="/">Staff sign-in</a> : undefined}>
    {!session ? <div className="page">{flash}<p>{busy ? 'Loading workspace…' : 'Workspace could not be loaded.'}</p></div>
      : !session.user || session.user.role === 'client' ? (example && localDraft ? <>
        <header className="toolbar fq-editor-bar">
          <div><p className="fq-crumb"><span>Quotes</span><span aria-hidden="true">/</span><strong>Sample quotation</strong><span className="state">{preview ? 'Customer preview' : 'Editable draft'}</span></p>
            <h1>{localDraft.job || 'Untitled job'}</h1></div>
          <div className="toolbar-actions fq-actions"><button className="fq-secondary" aria-pressed={preview} onClick={togglePreview}>{preview ? 'Back to editor' : 'Customer preview'}</button>
            {!session.user && <button className="fq-primary" disabled={busy} onClick={() => login(false)}>Open estimator demo</button>}
          </div>
        </header>
        <div className="page">{flash}
          <QuoteEditor draft={localDraft} setDraft={setLocalDraft} catalog={example} addSku={addSku} setAddSku={setAddSku} admin busy={busy} preview={preview} reference="Sample quotation"
            onIssue={() => login(true)} sampleAccess={session.user ? 'client' : 'guest'}/>
        </div>
      </> : <div className="page">{flash}<p role="status">{error || 'Opening the sample quotation…'}</p></div>)
      : !data ? <div className="page">{flash}<button className="fq-secondary" disabled={busy} onClick={() => run(load)}>{busy ? 'Loading workspace…' : 'Retry'}</button></div>
      : tab === 'quotes' && (selected || draft) ? <>
        <header className="toolbar fq-editor-bar">
          <div>
            <p className="fq-crumb"><button className="fq-back" onClick={exitDraft}>Quotes</button><span aria-hidden="true">/</span><strong>{selected ? label(selected) : 'New estimate'}</strong>
              <span className={'state ' + (selected?.issued_at ? 'done' : 'todo')}>{selected?.issued_at ? 'Issued ' + date(selected.issued_at) : 'Draft'}</span></p>
            <h1>{opened?.job || 'Untitled job'}</h1>
          </div>
          <div className="toolbar-actions fq-actions">
            {draft && <><button className="fq-secondary" aria-pressed={preview} onClick={togglePreview}>{preview ? 'Back to editor' : 'Customer preview'}</button>{admin && !preview && <button className="fq-secondary" disabled={busy} onClick={() => save(false)}>Save draft</button>}</>}
            {selected?.issued_at && <>{admin && latest && <button className="fq-secondary" disabled={busy} onClick={() => revise(selected)}>Revise quote</button>}<a className="fq-primary" href={endpoint + '/customer/' + keyOf(selected)}>Customer document</a></>}
          </div>
        </header>
        <div className="page">{flash}
          {draft ? <QuoteEditor draft={draft} setDraft={value => { setDraft(value); setNotice(''); }} catalog={data.catalog} addSku={addSku} setAddSku={setAddSku} onIssue={() => save(true)} admin={admin} busy={busy} preview={preview} reference={selected ? label(selected) : 'Draft quotation'}/>
            : selected?.totals && <div className="fq-quote-layout">
              <QuoteSheet draft={selected.draft} totals={selected.totals}/>
              <PricingReview totals={selected.totals} discount={selected.draft.discount}>
                <p className="fq-help">Issued quotes are frozen. {admin && latest ? 'Use Revise quote to start the next revision.' : ''}</p>
              </PricingReview>
            </div>}
        </div>
      </> : <>
        <header className="toolbar fq-heading">
          <div><h1>{tabs.find(([view]) => view === tab)![1]}</h1>
            <p className="toolbar-sub">{tab === 'quotes' ? data.revisions.length + (data.revisions.length === 1 ? ' revision' : ' revisions') : tab === 'catalog' ? 'Minimum margin 25%, target 30%' : 'CSV columns: sku, description, cost in GBP'}</p></div>
          <div className="toolbar-actions">
            {tab === 'quotes' && admin && <button className="fq-primary" onClick={() => start(false)}><Icon name="add"/>New quote</button>}
            {tab === 'catalog' && draft && <button className="fq-secondary" onClick={() => choose('quotes')}>Back to the open quote</button>}
            {tab === 'catalog' && <button className="fq-secondary" disabled={busy} onClick={() => run(() => load())}>Refresh prices</button>}
            {tab === 'imports' && activeImport?.applied_at && <button className="fq-secondary" onClick={() => choose('catalog')}>Review updated prices</button>}
            {tab === 'imports' && admin && !activeImport && <button className="fq-secondary" disabled={busy} onClick={importExample}>Try the sample supplier file</button>}
            {tab === 'imports' && admin && <label className="fq-primary fq-upload">Upload CSV<input type="file" accept=".csv,text/csv" onChange={upload} disabled={busy}/></label>}
          </div>
        </header>
        <div className="page">{flash}
          {tab === 'quotes' && <section className="fq-panel" aria-label="Quote register">
            {data.revisions.length > 0 ? <div className="table-scroll"><table className="data-table fq-register">
              <thead><tr><th>Quote</th><th>Customer</th><th>Job</th><th>Status</th><th className="num">Total incl. VAT</th></tr></thead>
              <tbody>{data.revisions.map(record => <tr key={keyOf(record)}>
                <td><button className="fq-link" onClick={() => open(record)}>{record.reference} <small>r{record.revision}</small></button></td>
                <td>{record.draft.customer || 'Untitled customer'}</td>
                <td className="fq-job-cell">{record.draft.job || 'Untitled job'}</td>
                <td><span className={'state ' + (record.issued_at ? 'done' : 'todo')}>{record.issued_at ? 'Issued' : 'Draft'}</span></td>
                <td className="num">{record.totals ? money(record.totals.total) : '—'}</td>
              </tr>)}</tbody>
            </table></div> : <div className="fq-empty"><h2>No quotes yet</h2>{admin ? <button className="fq-secondary" onClick={() => start(true)}>Open sample estimate</button> : <p>Quotes appear here once the estimator saves one.</p>}</div>}
          </section>}
          {tab === 'catalog' && <section className="fq-panel" aria-label="Parts and labour">
            <div className="table-scroll"><table className="data-table fq-book"><thead><tr><th>Item</th><th>Unit</th><th className="num">Unit cost</th><th className="num">Selling price</th><th className="num">Margin</th>{admin && <th className="num">Price actions</th>}</tr></thead>
              <tbody>{data.catalog.map(product => {
                const margin = marginOf(product.cost, product.price);
                const suggested = targetPrice(product.cost);
                const changed = priceChanges[product.sku];
                const custom = Math.round(Number(changed) * 100);
                return <tr key={product.sku === updatedSku ? product.sku + ':' + product.version : product.sku} className={product.sku === updatedSku ? 'fq-price-updated' : margin < 25 ? 'fq-book-shortfall' : undefined}>
                  <td><strong>{product.name}</strong><small>{product.sku}</small></td>
                  <td>{product.unit === 'hour' ? 'Hour' : 'Each'}</td>
                  <td className="num">{money(product.cost)}</td>
                  <td className="num">{admin ? <input className="fq-money-field" aria-label={'Selling price for ' + product.sku} inputMode="decimal" value={changed ?? (product.price / 100).toFixed(2)} onChange={e => setPriceChanges({ ...priceChanges, [product.sku]: e.target.value })}/> : money(product.price)}</td>
                  <td className="num"><span className={'fq-status ' + (margin < 25 ? 'fq-bad' : margin < 30 ? 'fq-watch' : 'fq-ok')}>{pct(margin)}</span>{margin < 30 && <small className={margin < 25 ? 'fq-bad' : 'fq-watch'}>{margin < 25 ? 'Below minimum' : 'Below target'}</small>}</td>
                  {admin && <td className="num"><div className="fq-table-actions">{changed !== undefined && <button className="fq-link" disabled={busy || !/^\d+(\.\d{1,2})?$/.test(changed) || !custom} onClick={() => setPrice(product, custom)}>Save</button>}{margin < 30 && <button className="fq-fix" disabled={busy} onClick={() => setPrice(product, suggested)}>Use {money(suggested)}</button>}</div></td>}
                </tr>;
              })}</tbody></table></div>
          </section>}
          {tab === 'imports' && <SupplierReview data={data} active={activeImport} onSelect={id => { setImportId(id); setResolutions({}); }} resolutions={resolutions} setResolutions={setResolutions} apply={apply} admin={admin} busy={busy}/>}
        </div>
      </>}
  </Shell>;
}

function SupplierReview({ data, active, onSelect, resolutions, setResolutions, apply, admin, busy }: {
  data: Workspace; active?: SupplierImport; onSelect: (id: number) => void; resolutions: Record<number, string>;
  setResolutions: (value: Record<number, string>) => void; apply: () => void; admin: boolean; busy: boolean;
}) {
  if (!active) return <section className="fq-panel fq-empty"><h2>No supplier files yet</h2><p>Upload a supplier price list as CSV with the columns sku, description and cost.</p><a className="fq-secondary" href="/supplier-prices.csv" download>Download sample CSV</a></section>;
  const exceptions = active.rows.filter(row => row.status !== 'matched');
  const matched = active.rows.filter(row => row.status === 'matched');
  const available = data.catalog.filter(product => product.unit === 'each' && !matched.some(row => row.sku === product.sku));
  const complete = exceptions.every(row => row.row in resolutions);
  const updates = matched.length + exceptions.filter(row => resolutions[row.row]).length;
  const applied = active.rows.filter(row => row.resolved_sku).length;
  const waiting = exceptions.filter(row => !(row.row in resolutions)).length;
  const affected = (sku?: string | null) => sku ? data.revisions.filter(record => record.draft.lines.some(line => line.sku === sku)) : [];

  return <div className="fq-imports">
    <div className="fq-import-filter">
      <label>Supplier file<select value={active.id} onChange={e => onSelect(Number(e.target.value))}>{data.imports.map(record => <option key={record.id} value={record.id}>{record.filename} ({record.applied_at ? 'applied' : 'in review'})</option>)}</select></label>
      <p className="fq-import-summary">{active.rows.length} rows: {matched.length} matched to the price book, {exceptions.length} {active.applied_at ? 'reviewed' : 'need a decision'}.</p>
      <a className="fq-link" href="/supplier-prices.csv" download>Sample CSV</a>
    </div>
    <section className="fq-panel" aria-label="Cost review">
      <div className="table-scroll"><table className="data-table fq-import-table">
        <thead><tr><th className="num">Row</th><th>Supplier item</th><th className="num">{active.applied_at ? 'Old cost' : 'Current cost'}</th><th className="num">New cost</th><th className="num">Change</th><th>Quotes using it</th><th>Action</th></tr></thead>
        <tbody>{active.rows.map(row => {
          const target = active.applied_at ? row.resolved_sku : row.status === 'matched' ? row.sku : resolutions[row.row];
          const mapped = available.find(product => product.sku === resolutions[row.row]);
          const previous = row.previous_cost ?? mapped?.cost;
          const change = previous && row.cost != null ? (row.cost - previous) / previous * 100 : null;
          const quotes = affected(target);
          return <tr key={row.row} className={!active.applied_at && row.status !== 'matched' && !(row.row in resolutions) ? 'fq-needs-decision' : undefined}>
            <td className="num fq-row-no">{row.row}</td>
            <td><strong>{row.description || 'Missing description'}</strong><small>{row.sku || 'Missing SKU'}{row.status === 'unmatched' && mapped ? ', mapped to ' + mapped.sku : ''}</small></td>
            <td className="num">{previous == null ? '—' : money(previous)}</td>
            <td className="num"><strong>{row.cost == null ? '—' : money(row.cost)}</strong></td>
            <td className={'num ' + (change == null ? '' : change > 0 ? 'fq-up' : change < 0 ? 'fq-down' : '')}>{change == null ? '—' : (change > 0 ? '+' : change < 0 ? '−' : '') + Math.abs(change).toFixed(1) + '%'}</td>
            <td className="fq-affected">{!target ? '—' : quotes.length ? quotes.map(record => <span key={keyOf(record)}>{label(record)}{record.issued_at ? ' (issued)' : ''}</span>) : 'None'}</td>
            <td>{active.applied_at ? row.resolved_sku ? 'Applied to ' + row.resolved_sku : 'Skipped' : row.status === 'matched' ? <span className="fq-apply">Update cost</span> : <>
              <span className="fq-status fq-watch">{row.status === 'unmatched' ? 'Unknown SKU' : row.status === 'duplicate' ? 'Repeated SKU' : 'Invalid row'}</span>
              {admin && <select aria-label={'Resolution for row ' + row.row} value={resolutions[row.row] ?? 'pending'} onChange={e => setResolutions({ ...resolutions, [row.row]: e.target.value })}>
                <option value="pending" disabled>Choose action</option><option value="">Skip row</option>
                {row.status === 'unmatched' && available.map(product => <option key={product.sku} value={product.sku} disabled={Object.entries(resolutions).some(([number, sku]) => Number(number) !== row.row && sku === product.sku)}>Map to {product.sku}</option>)}
              </select>}
            </>}</td>
          </tr>;
        })}</tbody>
      </table></div>
      <div className="fq-panel-foot"><span>{active.applied_at ? applied + ' costs applied on ' + date(active.applied_at) + '.' : updates + (updates === 1 ? ' cost' : ' costs') + ' will change. ' + (waiting ? waiting + (waiting === 1 ? ' row needs' : ' rows need') + ' a decision first.' : 'Every row has a decision.')}</span>
        {!active.applied_at && admin && <button className="fq-primary" disabled={busy || !complete} onClick={apply}>{updates ? 'Apply costs' : 'Complete review'}</button>}</div>
    </section>
  </div>;
}

type Editing = {
  change: (fields: Partial<Draft>) => void;
  line: (index: number, fields: Partial<Line>) => void;
  remove: (index: number) => void;
  busy: boolean;
  picker: ReactNode;
  corrected: { index: number; change: number } | null;
  target: (index: number) => number;
  fix?: (index: number) => void;
};

/* Internal quote sheet: customer fields, the costed line table, scope and totals. */
function QuoteSheet({ draft, totals, editing }: { draft: Draft; totals: Totals; editing?: Editing }) {
  const field = (text: string, value: string, input: ReactNode) => editing ? <label>{text}{input}</label>
    : <div className="fq-readonly"><span>{text}</span><p>{value || '—'}</p></div>;
  return <div className="fq-sheet">
    <section className="fq-block" aria-labelledby="fq-customer-heading">
      <h2 id="fq-customer-heading">Customer and job</h2>
      <div className="fq-fields">
        {field('Customer', draft.customer, <input maxLength={100} placeholder="Customer name" value={draft.customer} disabled={editing?.busy} onChange={e => editing!.change({ customer: e.target.value })}/>)}
        {field('Job title', draft.job, <input maxLength={160} placeholder="What is being quoted" value={draft.job} disabled={editing?.busy} onChange={e => editing!.change({ job: e.target.value })}/>)}
      </div>
    </section>
    <section className="fq-block" aria-labelledby="fq-lines-heading">
      <h2 id="fq-lines-heading">Line items</h2>
      <div className="fq-lines-wrap"><table className="data-table fq-lines">
        <thead><tr><th>Item</th><th>Description</th><th className="num">Qty</th><th>Unit</th><th className="num">Unit price</th><th className="num">Cost</th><th className="num">Margin</th><th className="num">Line total</th>{editing && <th><span className="sr-only">Remove</span></th>}</tr></thead>
        <tbody>
          {totals.lines.map((item, i) => <tr key={item.sku + '-' + i} className={item.below_floor ? 'fq-short' : undefined}>
            <td className="fq-sku">{item.sku}</td>
            <td className="fq-desc"><span className="fq-desc-name">{item.name}</span><small className="fq-sku-inline">{item.sku}</small>
              {item.below_floor && <span className="fq-line-flag">Below 25% minimum.{editing && <> Target {money(editing.target(i))}{editing.fix && <> <button type="button" className="fq-link" disabled={editing.busy} onClick={() => editing.fix!(i)}>Use it<span className="sr-only"> for {item.name}</span></button></>}</>}</span>}
            </td>
            <td className="num" data-label="Qty">{editing ? <NumberField value={item.quarters / 4} disabled={editing.busy} aria={'Quantity for ' + item.name} min={item.unit === 'hour' ? .25 : 1} max={999} step={item.unit === 'hour' ? .25 : 1} onChange={value => editing.line(i, { quarters: value * 4 })}/> : quantity(item.quarters)}</td>
            <td className="fq-unit" data-label="Unit">{item.unit === 'hour' ? 'hour' : 'each'}</td>
            <td data-label="Unit price" className={'num' + (editing?.corrected?.index === i ? ' fq-price-updated' : '')} key={editing?.corrected?.index === i ? editing.corrected.change : 0}>{editing ? <NumberField value={item.price / 100} disabled={editing.busy} aria={'Unit price for ' + item.name} min={.01} max={100000} step={.01} currency onChange={value => editing.line(i, { price: Math.round(value * 100) })}/> : money(item.price)}</td>
            <td className="num fq-cost" data-label="Cost">{money(item.cost)}</td>
            <td className={'num fq-margin ' + (item.below_floor ? 'fq-bad' : 'fq-ok')} data-label="Margin">{pct(item.margin)}</td>
            <td className="num fq-line-total" data-label="Line total">{money(item.gross)}</td>
            {editing && <td className="fq-remove-cell"><button type="button" className="fq-remove" disabled={editing.busy} aria-label={'Remove ' + item.name} onClick={() => editing.remove(i)}><Icon name="remove"/></button></td>}
          </tr>)}
          {!totals.lines.length && <tr className="fq-no-lines"><td colSpan={editing ? 9 : 8}>No items yet.{editing && ' Add one from the price book below.'}</td></tr>}
        </tbody>
        {editing && <tfoot><tr><td colSpan={9}>{editing.picker}</td></tr></tfoot>}
      </table></div>
    </section>
    <div className="fq-bottom">
      <section className="fq-scope">{editing ? <label>Scope of work<textarea rows={4} maxLength={1000} value={draft.notes} disabled={editing.busy} placeholder="What is included in the price" onChange={e => editing.change({ notes: e.target.value })}/></label>
        : <div className="fq-readonly"><span>Scope of work</span><p>{draft.notes || '—'}</p></div>}</section>
      <TotalsBlock draft={draft} totals={totals} editing={editing}/>
    </div>
  </div>;
}

function TotalsBlock({ draft, totals, editing }: { draft: Pick<Draft, 'discount'>; totals: Pick<Totals, 'subtotal' | 'discount_amount' | 'vat' | 'total'>; editing?: Editing }) {
  return <dl className="fq-totals fq-doc-totals">
    <div><dt>Subtotal</dt><dd>{money(totals.subtotal)}</dd></div>
    {(editing || draft.discount > 0) && <div><dt>Discount {editing ? <span className="fq-discount"><NumberField aria="Quote discount percent" min={0} max={40} step={1} value={draft.discount} disabled={editing.busy} onChange={value => editing.change({ discount: value })}/>%</span> : '(' + draft.discount + '%)'}</dt><dd>{totals.discount_amount ? '−' : ''}{money(totals.discount_amount)}</dd></div>}
    <div><dt>VAT (20%)</dt><dd>{money(totals.vat)}</dd></div>
    <div className="fq-total"><dt>Total incl. VAT</dt><dd>{money(totals.total)}</dd></div>
  </dl>;
}

/* Customer-facing quotation: the only place with a letterhead, and never any cost or margin. */
function QuotePaper({ draft, totals, reference, issued, until }: {
  draft: Pick<Draft, 'customer' | 'job' | 'notes' | 'discount'>; totals: Pick<Totals, 'subtotal' | 'discount_amount' | 'vat' | 'total'> & { lines: Customer['lines'] };
  reference: string; issued?: string; until?: string;
}) {
  return <article className="fq-document">
    <header className="fq-letterhead">
      <div className="fq-letterbrand"><strong>Hepworth Pool Services Ltd</strong><span>Pool plant, maintenance and repairs</span></div>
      <div className="fq-docref"><h1>Quotation</h1>
        <dl>
          <div><dt>Quote</dt><dd>{reference}</dd></div>
          <div><dt>Date</dt><dd>{issued ? date(issued) : 'Not issued yet'}</dd></div>
          {until && <div><dt>Valid until</dt><dd>{date(until)}</dd></div>}
        </dl>
      </div>
    </header>
    <div className="fq-doc-parties">
      <div><h2>Prepared for</h2><p>{draft.customer || 'Customer name'}</p></div>
      <div><h2>Job</h2><p>{draft.job || 'Untitled job'}</p></div>
    </div>
    <div className="fq-doc-table"><table>
      <thead><tr><th>Description</th><th>Qty</th><th>Unit price</th><th>Amount</th></tr></thead>
      <tbody>{totals.lines.map((item, i) => <tr key={item.sku + '-' + i}>
        <td>{item.name}<small>{item.sku}</small></td>
        <td data-label="Qty">{quantity(item.quarters)}{item.unit === 'hour' ? ' h' : ''}</td>
        <td data-label="Unit price">{money(item.price)}</td>
        <td data-label="Amount">{money(item.gross)}</td>
      </tr>)}</tbody>
    </table></div>
    <div className="fq-paper-bottom">
      <section className="fq-scope"><h2>Scope of work</h2><p>{draft.notes || '—'}</p></section>
      <TotalsBlock draft={draft} totals={totals}/>
    </div>
    <footer className="fq-paper-foot">Prices are in pounds sterling. {until ? 'This quotation is valid for 14 days from its date.' : 'Draft for review; not yet issued to the customer.'}</footer>
  </article>;
}

function PricingReview({ totals, discount, onFix, emphasizeMargin, children }: {
  totals: Totals; discount: number; onFix?: (i: number) => void; emphasizeMargin?: boolean; children?: ReactNode;
}) {
  const below = totals.lines.filter(line => line.below_floor);
  return <aside className="fq-review" id="pricing-review" aria-label="Internal pricing review">
    <h2>Pricing and margin</h2>
    <p className="fq-private">Internal figures, never shown to the customer.</p>
    {below.length > 0 && <p className="fq-blocked" role="status"><strong>Issue blocked.</strong> {below.length === 1 ? below[0].name + ' is' : below.length + ' lines are'} below the 25% minimum margin.</p>}
    <div className={'fq-margin-hero' + (below.length ? ' fq-bad' : '')}><span>Gross margin</span><strong key={pct(totals.margin)} className={emphasizeMargin ? 'fq-margin-changed' : undefined}>{pct(totals.margin)}</strong></div>
    <dl className="fq-totals fq-figures">
      <div><dt>Sell price ex VAT</dt><dd>{money(totals.net)}</dd></div>
      <div><dt>Direct costs</dt><dd>{money(totals.cost)}</dd></div>
      <div><dt>Gross profit</dt><dd>{money(totals.profit)}</dd></div>
      <div><dt>Minimum per line</dt><dd>25.0%</dd></div>
    </dl>
    {totals.lines.length > 0 && <><h3>Margin by line</h3>
      <ul className="fq-check-list">{totals.lines.map((line, i) => <li key={line.sku + '-' + i} className={line.below_floor ? 'fq-shortfall' : undefined}>
        <div><span>{line.name}</span><strong>{pct(line.margin)}</strong></div>
        {line.below_floor && <p className="fq-shortfall-note">Below minimum</p>}
        {line.below_floor && onFix && <button className="fq-fix" onClick={() => onFix(i)}>
          Use target price {money(Math.min(10000000, targetPrice(line.unit_cost, discount)))}<span className="fq-sr-only"> for {line.name}</span>
        </button>}
      </li>)}</ul></>}
    {children}
  </aside>;
}

function QuoteEditor({ draft, setDraft, catalog, addSku, setAddSku, onIssue, admin, busy, preview, reference, sampleAccess }: {
  draft: Draft; setDraft: (draft: Draft) => void; catalog: Product[]; addSku: string; setAddSku: (sku: string) => void;
  onIssue: () => void; admin: boolean; busy: boolean; preview: boolean; reference: string; sampleAccess?: 'guest' | 'client';
}) {
  const [corrected, setCorrected] = useState<Editing['corrected']>(null);
  const [confirmation, setConfirmation] = useState('');
  const [emphasizeMargin, setEmphasizeMargin] = useState(false);
  const feedback = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (corrected) feedback.current?.focus({ preventScroll: true });
  }, [corrected]);
  const totals = estimate(draft, catalog);
  const setLine = (index: number, value: Partial<Line>) => {
    const next = { ...draft, lines: draft.lines.map((line, i) => i === index ? { ...line, ...value } : line) };
    setConfirmation('');
    setEmphasizeMargin(true);
    setDraft(next);
    return next;
  };
  const firstBelow = totals.lines.findIndex(line => line.below_floor);
  const below = totals.lines.filter(line => line.below_floor);
  const fixLine = admin && !busy ? (index: number) => {
    const line = totals.lines[index];
    const price = Math.min(10000000, targetPrice(line.unit_cost, draft.discount));
    if (price === line.price) return;
    const next = setLine(index, { price });
    setCorrected(previous => ({ index, change: (previous?.change ?? 0) + 1 }));
    setConfirmation(line.name + ' updated to ' + money(price) + ' per unit. Line margin ' + pct(estimate(next, catalog).lines[index].margin) + '.');
  } : undefined;
  const append = () => {
    const product = catalog.find(item => item.sku === addSku)!;
    setDraft({ ...draft, lines: [...draft.lines, { sku: addSku, quarters: 4, price: product.price }] });
  };
  const ready = draft.customer.trim() && draft.job.trim() && draft.lines.length;
  const picker = <div className="fq-item-toolbar"><select aria-label="Price book item" disabled={busy} value={addSku} onChange={e => setAddSku(e.target.value)}>{catalog.map(product => <option key={product.sku} value={product.sku}>{product.sku}: {product.name} ({money(product.price)} per {product.unit === 'hour' ? 'hour' : 'item'})</option>)}</select><button type="button" className="fq-secondary" disabled={busy || draft.lines.length >= 50} onClick={append}><Icon name="add"/>Add item</button></div>;
  const editing: Editing | undefined = admin && !preview ? {
    change: fields => setDraft({ ...draft, ...fields }), line: setLine,
    remove: index => { setCorrected(null); setDraft({ ...draft, lines: draft.lines.filter((_, i) => i !== index) }); }, busy, picker, corrected,
    target: index => Math.min(10000000, targetPrice(totals.lines[index].unit_cost, draft.discount)), fix: fixLine,
  } : undefined;
  if (preview) return <div className="fq-preview">
    <form id="fq-draft-form" hidden onSubmit={e => e.preventDefault()}/>
    <QuotePaper draft={draft} totals={totals} reference={reference}/>
  </div>;
  return <div className="fq-quote-layout">
    <form id="fq-draft-form" hidden onSubmit={e => e.preventDefault()}/>
    <div className="fq-mobile-jump">
      {firstBelow >= 0 && <div className="fq-mobile-warning">
        <strong>Issue blocked: {totals.lines[firstBelow].name} is at {pct(totals.lines[firstBelow].margin)}, below the 25% minimum.</strong>
        {fixLine && <button className="fq-fix" onClick={() => fixLine(firstBelow)}>
          Use target price {money(Math.min(10000000, targetPrice(totals.lines[firstBelow].unit_cost, draft.discount)))}<span className="fq-sr-only"> for {totals.lines[firstBelow].name}</span>
        </button>}
      </div>}
      <a href="#pricing-review">Pricing and margin ({pct(totals.margin)} gross)</a>
    </div>
    <div className="fq-price-feedback" role="status" aria-atomic="true" tabIndex={-1} ref={feedback}>{confirmation && <p key={corrected?.change}>{confirmation}</p>}</div>
    <QuoteSheet draft={draft} totals={totals} editing={editing}/>
    <PricingReview totals={totals} discount={draft.discount} onFix={fixLine} emphasizeMargin={emphasizeMargin}>
      {sampleAccess ? <div className="fq-issue-block">
        {sampleAccess === 'guest' ? <><button className="fq-primary fq-issue" disabled={busy} onClick={onIssue}>Save draft to the demo</button>
          <p className="fq-help">Saving signs in to the shared estimator demo. Use fictional details.</p></> : <p className="fq-help">Sign out of the client account to save a demo quote.</p>}
      </div> : admin && <div className="fq-issue-block">
        <button className="fq-primary fq-issue" disabled={busy || !ready || below.length > 0} onClick={onIssue}>Issue quote</button>
        {below.length > 0 ? <p className="fq-issue-reason">Raise the price of {below.map(line => line.name).join(', ')} to at least a 25% margin to issue.</p>
          : !ready ? <p className="fq-issue-reason">Add a customer, a job title and at least one item to issue.</p>
          : <p className="fq-help">Issuing freezes the lines and totals. Changes after that need a new revision.</p>}
      </div>}
    </PricingReview>
  </div>;
}

function NumberField({ value, disabled, aria, min, max, step, currency, onChange }: {
  value: number; disabled: boolean; aria: string; min: number; max: number; step: number; currency?: boolean; onChange: (value: number) => void;
}) {
  const [editing, setEditing] = useState<string | null>(null);
  return <input className="fq-money-field" type="number" form="fq-draft-form" required min={min} max={max} step={step} disabled={disabled} aria-label={aria}
    value={editing ?? (currency ? value.toFixed(2) : value)}
    onBlur={e => { if (e.currentTarget.validity.valid) setEditing(null); }} onChange={e => {
      const input = e.currentTarget;
      setEditing(input.value);
      if (input.value && input.validity.valid && Number.isFinite(input.valueAsNumber)) onChange(input.valueAsNumber);
    }}/>;
}

function CustomerDocument({ request, revisionKey }: { request: Request; revisionKey: string }) {
  const [quote, setQuote] = useState<Customer>();
  const [error, setError] = useState('');
  const url = endpoint + '/quotes/' + revisionKey + '/customer';
  useEffect(() => {
    request<Customer>(url).then(record => {
      setQuote(record);
      document.title = record.reference + ' r' + record.revision + ', Hepworth Pool Services';
    }, reason => setError(reason instanceof Error ? reason.message : 'Quotation unavailable.'));
  }, [url]);

  return <div className="fq-document-page">
    <DemoStrip>Demo with a fictional company, customer and prices.</DemoStrip>
    <header className="fq-doc-controls"><a className="fq-back" href="/quoting">Back to quotes</a>
      {quote && <div className="fq-actions"><a className="fq-secondary" href={'/api' + url + '.csv'}>Download CSV</a><button className="fq-primary" onClick={() => window.print()}>Print / save PDF</button></div>}
    </header>
    <main>{!quote ? <p className="fq-doc-message" role="status">{error || 'Loading quotation…'}</p> : <QuotePaper draft={quote} totals={quote} reference={label(quote)} issued={quote.issued_at} until={quote.valid_until}/>}</main>
  </div>;
}
