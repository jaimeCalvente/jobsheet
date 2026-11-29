import { useEffect, useRef, useState } from 'react';
import type { ChangeEvent, ReactNode } from 'react';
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
type Session = { csrf: string; user: { username: string; role: 'admin' | 'viewer' | 'client' } | null };

const moneyFormat = new Intl.NumberFormat('en-GB', { style: 'currency', currency: 'GBP' });
const money = (n: number) => moneyFormat.format(n / 100);
const pct = (n: number) => n.toFixed(1) + '%';
const date = (value: string) => new Date(value).toLocaleDateString('en-GB', { year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC' });
const keyOf = (q: Revision) => q.quote_id + '/' + q.revision;
const endpoint = '/quoting';
const newDraft = (): Draft => ({ customer: '', job: '', notes: '', discount: 0, lines: [] });
const marginOf = (cost: number, revenue: number) => revenue ? (revenue - cost) / revenue * 100 : 0;
const targetPrice = (cost: number, discount = 0) => Math.ceil(cost * 10000 / (70 * (100 - discount)));
const roundMoney = (n: number, d: number) => Math.floor((n * 2 + d) / (d * 2));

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

function Icon({ name, size = 18 }: { name: string; size?: number }) {
  const paths: Record<string, ReactNode> = {
    quotes: <><path d="M6 3h8l4 4v14H6z"/><path d="M14 3v5h4M9 12h6m-6 4h6"/></>,
    catalog: <><rect x="4" y="5" width="16" height="14" rx="2"/><path d="M4 10h16m-10 0v9m5-9v9m-11-5h16"/></>,
    imports: <><path d="M4 15v4h16v-4M12 4v12m-4-4 4 4 4-4"/></>,
    arrow: <path d="m14 6-6 6 6 6"/>,
    external: <><path d="M13 5h6v6m0-6-9 9"/><path d="M19 13v6H5V5h6"/></>,
    add: <path d="M12 5v14M5 12h14"/>,
    remove: <path d="m7 7 10 10M7 17 17 7"/>,
  };
  return <svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round">{paths[name]}</svg>;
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
  const [tab, setTab] = useState<Tab>('quotes');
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

  const title = tab === 'catalog' ? 'Price book' : tab === 'imports' ? 'Supplier imports' : 'Quotes';
  return <div className="fq-app">
    <header className="fq-masthead">
      <a className="fq-wordmark" href="/quoting" aria-label="Jobsheet home">Jobsheet<span>.</span></a>
      {data && <nav aria-label="Quoting navigation">
        {([['quotes', 'Quotes'], ['catalog', 'Price book'], ['imports', 'Supplier imports']] as const).map(([view, label]) =>
          <button key={view} aria-current={tab === view ? 'page' : undefined} onClick={() => view === 'quotes' && tab === 'quotes' && (selected || draft) ? exitDraft() : choose(view)}>{label}</button>)}
      </nav>}
      <div className="fq-account"><a href="/">Studio portal <Icon name="external" size={13}/></a>{session?.user && <button disabled={busy} onClick={logout}>Sign out</button>}</div>
    </header>
    <div className="fq-main">
      <main className="fq-workspace">
        <div className="fq-flash" aria-live="polite">{error && <p role="alert" className="fq-warning">{error}</p>}{notice && <p className="fq-success">{notice}</p>}</div>
        {!session ? <p>{busy ? 'Loading workspace…' : 'Workspace could not be loaded.'}</p> : !session.user || session.user.role === 'client' ? (example && localDraft ? <>
          <div className="fq-editor-bar">
            <div className="fq-crumb"><strong>Sample quotation</strong><span>/</span><span>{preview ? 'Customer preview' : 'Editable draft'}</span></div>
            <div className="fq-actions"><button className="fq-secondary" aria-pressed={preview} onClick={togglePreview}>{preview ? 'Back to editor' : 'Customer preview'}</button>
              {!session.user && <button className="fq-secondary" disabled={busy} onClick={() => login(false)}>Open estimator demo</button>}
            </div>
          </div>
          <QuoteEditor draft={localDraft} setDraft={setLocalDraft} catalog={example} addSku={addSku} setAddSku={setAddSku} admin busy={busy} preview={preview} reference="Sample quotation"
            onIssue={() => login(true)} sampleAccess={session.user ? 'client' : 'guest'}/>
        </> : <p role="status">{error || 'Opening the sample quotation…'}</p>) : !data ? <button className="fq-secondary" disabled={busy} onClick={() => run(load)}>{busy ? 'Loading workspace…' : 'Retry'}</button> : <>
          {tab !== 'quotes' || !selected && !draft ? <div className="fq-heading">
            <div><h1>{title}</h1><p>{tab === 'quotes' ? 'Draft, issue and revise customer quotations.' : tab === 'catalog' ? 'Manage selling prices against current costs.' : 'Review supplier costs and resolve exceptions before applying.'}</p></div>
            {tab === 'quotes' && admin && <button className="fq-primary" onClick={() => start(false)}><Icon name="add" size={16}/>New quote</button>}
            {tab === 'catalog' && <button className="fq-secondary" disabled={busy} onClick={() => run(() => load())}>Refresh prices</button>}
            {tab === 'imports' && admin && <label className="fq-primary fq-upload">Upload CSV<input type="file" accept=".csv,text/csv" onChange={upload} disabled={busy}/></label>}
          </div> : null}
          {tab === 'quotes' && !selected && !draft && <section className="fq-panel">
            <div className="fq-section-head"><h2>Quote register</h2><span>{data.revisions.length} {data.revisions.length === 1 ? 'revision' : 'revisions'}</span></div>
            {data.revisions.length > 0 ? <div className="fq-scroll"><table>
              <thead><tr><th>Reference</th><th>Customer / job</th><th>Status</th><th className="fq-num">Total incl. VAT</th></tr></thead>
              <tbody>{data.revisions.map(record => <tr key={keyOf(record)}><td><button className="fq-link" onClick={() => open(record)}>{record.reference} <small>r{record.revision}</small></button></td><td><strong>{record.draft.customer || 'Untitled customer'}</strong><small>{record.draft.job || 'Untitled job'}</small></td><td><span className={record.issued_at ? 'fq-status fq-ok' : 'fq-status'}>{record.issued_at ? 'Issued' : 'Draft'}</span></td><td className="fq-num">{record.totals ? money(record.totals.total) : '—'}</td></tr>)}</tbody>
            </table></div> : <div className="fq-empty"><h3>No quotes yet</h3>{admin && <button className="fq-secondary" onClick={() => start(true)}>Open sample estimate</button>}</div>}
          </section>}
          {tab === 'quotes' && (selected || draft) && <div className="fq-editor">
            <div className="fq-editor-bar">
              <div className="fq-crumb"><button className="fq-back" onClick={exitDraft}><Icon name="arrow" size={14}/>Quote register</button><span>/</span><strong>{selected ? selected.reference + ' · Rev ' + selected.revision : 'New estimate'}</strong></div>
              <div className="fq-actions">
                {draft && <><button className="fq-secondary" aria-pressed={preview} onClick={togglePreview}>{preview ? 'Back to editor' : 'Customer preview'}</button>{admin && !preview && <button className="fq-secondary" disabled={busy} onClick={() => save(false)}>Save draft</button>}</>}
                {selected?.issued_at && <>{admin && selected.revision === Math.max(...data.revisions.filter(record => record.quote_id === selected.quote_id).map(record => record.revision)) && <button className="fq-secondary" disabled={busy} onClick={() => revise(selected)}>Revise quote</button>}<a className="fq-primary" href={endpoint + '/customer/' + keyOf(selected)}>Customer document <Icon name="external" size={14}/></a></>}
              </div>
            </div>
            {draft ? <QuoteEditor draft={draft} setDraft={value => { setDraft(value); setNotice(''); }} catalog={data.catalog} addSku={addSku} setAddSku={setAddSku} onIssue={() => save(true)} admin={admin} busy={busy} preview={preview} reference={selected ? selected.reference + ' / Rev ' + selected.revision : 'Draft quotation'}/>
              : selected?.totals && <div className="fq-quote-layout">
                <QuotePaper draft={selected.draft} totals={selected.totals} reference={selected.reference + ' / Rev ' + selected.revision} issued={selected.issued_at ?? undefined}/>
                <PricingReview totals={selected.totals} discount={selected.draft.discount}/>
              </div>}
          </div>}
          {tab === 'imports' && admin && !activeImport && <button className="fq-secondary fq-sample-file" disabled={busy} onClick={importExample}>Try the sample supplier file</button>}
          {tab === 'imports' && activeImport?.applied_at && <button className="fq-secondary fq-sample-file" onClick={() => choose('catalog')}>Review updated prices →</button>}
          {tab === 'catalog' && draft && <button className="fq-back fq-sample-file" onClick={() => choose('quotes')}>← Return to open estimate</button>}
          {tab === 'catalog' && <section className="fq-panel">
            <div className="fq-section-head"><h2>Parts and labour</h2><span>25% minimum · 30% target</span></div>
            <div className="fq-scroll"><table className="fq-book"><thead><tr><th>Item</th><th className="fq-num">Unit cost</th><th className="fq-num">Selling price</th><th className="fq-num">Margin</th>{admin && <th className="fq-num">Price actions</th>}</tr></thead>
              <tbody>{data.catalog.map(product => {
                const margin = marginOf(product.cost, product.price);
                const suggested = targetPrice(product.cost);
                const changed = priceChanges[product.sku];
                const custom = Math.round(Number(changed) * 100);
                return <tr key={product.sku === updatedSku ? product.sku + ':' + product.version : product.sku} className={product.sku === updatedSku ? 'fq-price-updated' : margin < 25 ? 'fq-book-shortfall' : undefined}><td><strong>{product.name}</strong><small>{product.sku} · per {product.unit}</small></td><td className="fq-num">{money(product.cost)}</td>
                  <td className="fq-num">{admin ? <input className="fq-money-field" aria-label={'Selling price for ' + product.sku} inputMode="decimal" value={changed ?? (product.price / 100).toFixed(2)} onChange={e => setPriceChanges({ ...priceChanges, [product.sku]: e.target.value })}/> : money(product.price)}</td>
                  <td className="fq-num"><span className={'fq-status ' + (margin < 25 ? 'fq-bad' : margin < 30 ? 'fq-watch' : 'fq-ok')}>{pct(margin)}</span>{margin < 30 && <small>{margin < 25 ? 'Below minimum' : 'Below target'}</small>}</td>
                  {admin && <td className="fq-num"><div className="fq-table-actions">{changed !== undefined && <button className="fq-link" disabled={busy || !/^\d+(\.\d{1,2})?$/.test(changed) || !custom} onClick={() => setPrice(product, custom)}>Save</button>}{margin < 30 && <button className="fq-fix" disabled={busy} onClick={() => setPrice(product, suggested)}>Use {money(suggested)}</button>}</div></td>}</tr>;
              })}</tbody></table></div>
          </section>}
          {tab === 'imports' && <SupplierReview data={data} active={activeImport} onSelect={id => { setImportId(id); setResolutions({}); }} resolutions={resolutions} setResolutions={setResolutions} apply={apply} admin={admin} busy={busy}/>}
        </>}
      </main>
    </div>
  </div>;
}

function SupplierReview({ data, active, onSelect, resolutions, setResolutions, apply, admin, busy }: {
  data: Workspace; active?: SupplierImport; onSelect: (id: number) => void; resolutions: Record<number, string>;
  setResolutions: (value: Record<number, string>) => void; apply: () => void; admin: boolean; busy: boolean;
}) {
  if (!active) return <section className="fq-panel fq-empty"><h2>No supplier files</h2><p>CSV columns are SKU, description and cost in GBP.</p><a className="fq-secondary" href="/supplier-prices.csv" download>Download sample CSV</a></section>;
  const exceptions = active.rows.filter(row => row.status !== 'matched');
  const matched = active.rows.filter(row => row.status === 'matched');
  const available = data.catalog.filter(product => product.unit === 'each' && !matched.some(row => row.sku === product.sku));
  const complete = exceptions.every(row => row.row in resolutions);
  const updates = matched.length + exceptions.filter(row => resolutions[row.row]).length;
  const applied = active.rows.filter(row => row.resolved_sku).length;

  return <div className="fq-imports">
    <div className="fq-import-filter"><label>Supplier file<select value={active.id} onChange={e => onSelect(Number(e.target.value))}>{data.imports.map(record => <option key={record.id} value={record.id}>{record.filename} · {record.applied_at ? 'Applied' : 'In review'}</option>)}</select></label><a className="fq-link" href="/supplier-prices.csv" download>Sample CSV</a></div>
    <section className="fq-panel">
      <div className="fq-section-head"><h2>Cost review</h2><span>{matched.length} matched · {exceptions.length} {active.applied_at ? 'reviewed' : 'to review'}</span></div>
      <div className="fq-scroll"><table className="fq-import-table">
        <thead><tr><th>Supplier item</th><th className="fq-num">{active.applied_at ? 'Previous cost' : 'Current cost'}</th><th className="fq-num">Incoming</th><th>Resolution</th></tr></thead>
        <tbody>{active.rows.map(row => {
          const mapped = available.find(product => product.sku === resolutions[row.row]);
          const previous = row.previous_cost ?? mapped?.cost;
          return <tr key={row.row}><td><strong>{row.description || 'Missing description'}</strong><small>{row.sku || 'Missing SKU'} · Row {row.row}</small></td><td className="fq-num">{previous == null ? '—' : money(previous)}</td><td className="fq-num">{row.cost == null ? '—' : money(row.cost)}</td>
            <td>{active.applied_at ? row.resolved_sku ? 'Applied to ' + row.resolved_sku : 'Excluded' : row.status === 'matched' ? <span className="fq-status fq-ok">Matched</span> : <>
              <span className="fq-status fq-watch">{row.status === 'unmatched' ? 'Unmatched SKU' : row.status === 'duplicate' ? 'Duplicate SKU' : 'Invalid row'}</span>
              {admin && <select aria-label={'Resolution for row ' + row.row} value={resolutions[row.row] ?? 'pending'} onChange={e => setResolutions({ ...resolutions, [row.row]: e.target.value })}>
                <option value="pending" disabled>Choose action</option><option value="">Exclude row</option>
                {row.status === 'unmatched' && available.map(product => <option key={product.sku} value={product.sku} disabled={Object.entries(resolutions).some(([number, sku]) => Number(number) !== row.row && sku === product.sku)}>Map to {product.sku}</option>)}
              </select>}
            </>}</td></tr>;
        })}</tbody>
      </table></div>
      <div className="fq-panel-foot"><span>{active.applied_at ? applied + ' costs applied on ' + date(active.applied_at) : updates + ' selected · ' + exceptions.filter(row => !(row.row in resolutions)).length + ' awaiting review'}</span>{!active.applied_at && admin && <button className="fq-primary" disabled={busy || !complete} onClick={apply}>{updates ? 'Apply costs' : 'Complete review'}</button>}</div>
    </section>
  </div>;
}

type PaperAmounts = Pick<Totals, 'subtotal' | 'discount_amount' | 'vat' | 'total'> & { lines: Customer['lines'] };
type PaperDraft = Pick<Draft, 'customer' | 'job' | 'notes' | 'discount'>;
type Editing = {
  change: (fields: Partial<Draft>) => void;
  line: (index: number, fields: Partial<Line>) => void;
  remove: (index: number) => void;
  busy: boolean;
  picker: ReactNode;
  corrected: { index: number; change: number } | null;
  target: (index: number) => number;
};

function QuotePaper({ draft, totals, reference, issued, until, editing }: {
  draft: PaperDraft; totals: PaperAmounts; reference: string;
  issued?: string; until?: string; editing?: Editing;
}) {
  return <article className="fq-document">
    <header className="fq-letterhead">
      <div className="fq-letterbrand">Hepworth<span>Pool Services Ltd</span></div>
      <div className="fq-docref"><span>Quotation</span><strong>{reference}</strong>{issued && <small>{date(issued)}</small>}</div>
    </header>
    <div className="fq-paper-title">
      <label><span className="fq-kicker">Prepared for</span>
        {editing ? <input aria-label="Customer" maxLength={100} placeholder="Customer name" value={draft.customer} disabled={editing.busy} onChange={e => editing.change({ customer: e.target.value })}/> : <strong>{draft.customer || 'Customer name'}</strong>}
      </label>
      {editing ? <textarea className="fq-title-input" aria-label="Job description" maxLength={160} rows={1} value={draft.job} placeholder="Name this estimate" disabled={editing.busy} onChange={e => editing.change({ job: e.target.value })}/> : <h1>{draft.job || 'Untitled estimate'}</h1>}
    </div>
    <div className="fq-doc-table"><table><thead><tr><th>Parts &amp; labour</th><th>Qty</th><th>Unit price</th><th>Amount</th>{editing && <th aria-label="Remove line"/>}</tr></thead>
      <tbody>{totals.lines.map((item, i) => <tr key={item.sku + '-' + i} className={editing && 'below_floor' in item && item.below_floor ? 'fq-paper-shortfall' : undefined}>
        <td><strong>{item.name}</strong><small>{item.sku}{item.unit === 'hour' ? ' · per hour' : ''}</small>
          {editing && 'below_floor' in item && item.below_floor === true && <a className="fq-line-target" href="#pricing-review">Below minimum · Target {money(editing.target(i))}</a>}
        </td>
        <td data-label="Qty">{editing ? <NumberField value={item.quarters / 4} disabled={editing.busy} aria={'Quantity for ' + item.name} min={item.unit === 'hour' ? .25 : 1} max={999} step={item.unit === 'hour' ? .25 : 1} onChange={value => editing.line(i, { quarters: value * 4 })}/> : (item.quarters / 4) + (item.unit === 'hour' ? ' h' : '')}</td>
        <td data-label="Unit price" className={editing?.corrected?.index === i ? 'fq-price-updated' : undefined} key={editing?.corrected?.index === i ? editing.corrected.change : 0}>{editing ? <NumberField value={item.price / 100} disabled={editing.busy} aria={'Unit price for ' + item.name} min={.01} max={100000} step={.01} currency onChange={value => editing.line(i, { price: Math.round(value * 100) })}/> : money(item.price)}</td>
        <td data-label="Amount"><strong>{money(item.gross)}</strong></td>
        {editing && <td className="fq-remove-cell"><button type="button" className="fq-remove" disabled={editing.busy} aria-label={'Remove ' + item.name} onClick={() => editing.remove(i)}><Icon name="remove" size={14}/></button></td>}
      </tr>)}</tbody>
    </table></div>
    {editing?.picker}
    <div className="fq-paper-bottom">
      <section className="fq-scope"><h2>Scope of work</h2>{editing ? <textarea aria-label="Customer scope" rows={3} maxLength={1000} value={draft.notes} disabled={editing.busy} placeholder="Describe what’s included" onChange={e => editing.change({ notes: e.target.value })}/> : <p>{draft.notes || '—'}</p>}</section>
      <dl className="fq-totals fq-doc-totals">
        <div><dt>Subtotal</dt><dd>{money(totals.subtotal)}</dd></div>
        {(editing || draft.discount > 0) && <div><dt>Discount {editing ? <><NumberField aria="Quote discount percent" min={0} max={40} step={1} value={draft.discount} disabled={editing.busy} onChange={value => editing.change({ discount: value })}/>%</> : '(' + draft.discount + '%)'}</dt><dd>{totals.discount_amount ? '−' : ''}{money(totals.discount_amount)}</dd></div>}
        <div><dt>VAT (20%)</dt><dd>{money(totals.vat)}</dd></div>
        <div className="fq-total"><dt>Total incl. VAT</dt><dd>{money(totals.total)}</dd></div>
      </dl>
    </div>
    <footer className="fq-paper-foot"><span>Hepworth Pool Services Ltd</span><span>{until ? 'Valid until ' + date(until) : 'GBP · ' + (issued ? 'Issued quotation' : 'Estimate')}</span></footer>
  </article>;
}

function PricingReview({ totals, discount, onFix, emphasizeMargin, children }: {
  totals: Totals; discount: number; onFix?: (i: number) => void; emphasizeMargin?: boolean; children?: ReactNode;
}) {
  const below = totals.lines.filter(line => line.below_floor).length;
  const acceptable = totals.lines.filter(line => !line.below_floor);
  return <aside className="fq-review" id="pricing-review" aria-label="Internal pricing review">
    <h2>Pricing review</h2><span className="fq-private">Estimator only</span>
    {below > 0 && <section className="fq-priority">
      <p className="fq-warning" role="status">{below} {below === 1 ? 'line is' : 'lines are'} below the 25% minimum.</p>
      <ul className="fq-check-list">{totals.lines.map((line, i) => line.below_floor && <li key={line.sku + '-' + i} className="fq-shortfall">
        <div><span>{line.name}</span><strong>{pct(line.margin)}</strong></div>
        {onFix && <button className="fq-fix" onClick={() => onFix(i)}>
          Use target price {money(Math.min(10000000, targetPrice(line.unit_cost, discount)))}<span className="fq-sr-only"> for {line.name}</span>
        </button>}
      </li>)}</ul>
    </section>}
    <div className="fq-margin-hero"><span>Quote gross margin</span><strong key={pct(totals.margin)} className={emphasizeMargin ? 'fq-margin-changed' : undefined}>{pct(totals.margin)}</strong></div>
    <dl className="fq-totals"><div><dt>Direct costs</dt><dd>{money(totals.cost)}</dd></div><div><dt>Gross profit</dt><dd>{money(totals.profit)}</dd></div></dl>
    {acceptable.length > 0 && <><h3>{below ? 'Margin on other items' : 'Margin by item'}</h3>
      <ul className="fq-check-list">{acceptable.map((line, i) => <li key={line.sku + '-' + i}>
        <div><span>{line.name}</span><strong>{pct(line.margin)}</strong></div>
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
  const fixLine = admin && !busy ? (index: number) => {
    const line = totals.lines[index];
    const price = Math.min(10000000, targetPrice(line.unit_cost, draft.discount));
    if (price === line.price) return;
    const next = setLine(index, { price });
    setCorrected(previous => ({ index, change: (previous?.change ?? 0) + 1 }));
    setConfirmation(line.name + ' updated to ' + money(price) + ' per unit. Item margin ' + pct(estimate(next, catalog).lines[index].margin) + '.');
  } : undefined;
  const append = () => {
    const product = catalog.find(item => item.sku === addSku)!;
    setDraft({ ...draft, lines: [...draft.lines, { sku: addSku, quarters: 4, price: product.price }] });
  };
  const ready = draft.customer.trim() && draft.job.trim() && draft.lines.length;
  const picker = <div className="fq-item-toolbar"><select aria-label="Price book item" disabled={busy} value={addSku} onChange={e => setAddSku(e.target.value)}>{catalog.map(product => <option key={product.sku} value={product.sku}>{product.name}</option>)}</select><button className="fq-link" disabled={busy || draft.lines.length >= 50} onClick={append}><Icon name="add" size={14}/> Add item</button></div>;
  const editing: Editing | undefined = admin && !preview ? {
    change: fields => setDraft({ ...draft, ...fields }), line: setLine,
    remove: index => { setCorrected(null); setDraft({ ...draft, lines: draft.lines.filter((_, i) => i !== index) }); }, busy, picker, corrected,
    target: index => Math.min(10000000, targetPrice(totals.lines[index].unit_cost, draft.discount)),
  } : undefined;
  return <div className={preview ? 'fq-preview' : 'fq-quote-layout'}>
    <form id="fq-draft-form" hidden onSubmit={e => e.preventDefault()}/>
    {!preview && <div className="fq-mobile-jump">
      <a href="#pricing-review">Pricing review · {money(totals.total)} ↓</a>
      {firstBelow >= 0 && <div className="fq-mobile-warning">
        <strong>{pct(totals.lines[firstBelow].margin)} · Below 25% minimum</strong>
        <span>{totals.lines[firstBelow].name}</span>
        {fixLine && <button className="fq-fix" onClick={() => fixLine(firstBelow)}>
          Use target price {money(Math.min(10000000, targetPrice(totals.lines[firstBelow].unit_cost, draft.discount)))}<span className="fq-sr-only"> for {totals.lines[firstBelow].name}</span>
        </button>}
      </div>}
    </div>}
    {!preview && <div className="fq-price-feedback" role="status" aria-atomic="true" tabIndex={-1} ref={feedback}>{confirmation && <p key={corrected?.change}>{confirmation}</p>}</div>}
    <QuotePaper draft={draft} totals={totals} reference={reference} editing={editing}/>
    {!preview && <PricingReview totals={totals} discount={draft.discount} onFix={fixLine} emphasizeMargin={emphasizeMargin}>
      {sampleAccess ? <div className="fq-demo-save">
        {sampleAccess === 'guest' ? <><button className="fq-primary fq-issue" disabled={busy} onClick={onIssue}>Save draft to demo <span aria-hidden="true">↗</span></button>
          <p className="fq-help">Saving opens the shared estimator demo. Use fictional details.</p></> : <p className="fq-help">Sign out of the client portal to save a demo quote.</p>}
      </div> : admin && <><button className="fq-primary fq-issue" disabled={busy || !ready || totals.lines.some(l => l.below_floor)} onClick={onIssue}>Issue quote <span aria-hidden="true">↗</span></button>
        {!ready && <p className="fq-help">Add a customer, a job title and at least one item to issue.</p>}</>}
    </PricingReview>}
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
      document.title = record.reference + ' r' + record.revision + ' · Hepworth Pool Services';
    }, reason => setError(reason instanceof Error ? reason.message : 'Quotation unavailable.'));
  }, [url]);

  return <main className="fq-document-page">
    <header className="fq-doc-controls"><a className="fq-back" href="/quoting"><Icon name="arrow" size={15}/>Quote register</a>
      {quote && <div className="fq-actions"><a className="fq-secondary" href={'/api' + url + '.csv'}>Download CSV</a><button className="fq-primary" onClick={() => window.print()}>Print / save PDF</button></div>}
    </header>
    {!quote ? <p className="fq-doc-message" role="status">{error || 'Loading quotation…'}</p> : <QuotePaper draft={quote} totals={quote} reference={quote.reference + ' / Rev ' + quote.revision} issued={quote.issued_at} until={quote.valid_until}/>}
  </main>;
}
