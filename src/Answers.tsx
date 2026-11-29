import { useState } from 'react';
import type { FormEvent } from 'react';

type Source = { id: string; title: string; version: string; section: string; body: string };
type Claim = { text: string; quote: string; source: Source };
export type Answer = { status: 'answered' | 'insufficient' | 'unverified'; claims: Claim[] };

export function Answers({ client, ask, initialQuestion = '', onDraft }: { client: string; ask: (question: string) => Promise<Answer>; initialQuestion?: string; onDraft?: () => void }) {
  const [question, setQuestion] = useState(initialQuestion);
  const [submitted, setSubmitted] = useState('');
  const [result, setResult] = useState<Answer | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy || question.trim().length < 3) return;
    setSubmitted(question.trim()); setResult(null); setError(''); setBusy(true);
    try { setResult(await ask(question.trim())); }
    catch (e) { setError(e instanceof Error ? e.message : 'Could not retrieve an answer. Try again.'); }
    finally { setBusy(false); }
  }
  return <div className="answers-panel">
    <form onSubmit={submit}>
      <label htmlFor="scope-question">Ask about {client}</label>
      <textarea id="scope-question" value={question} rows={3} maxLength={600} minLength={3} required
        onChange={e => setQuestion(e.target.value)} placeholder="Is a third round of homepage revisions included?" />
      <button type="submit" className="primary" disabled={busy || question.trim().length < 3}>{busy ? 'Checking sources…' : 'Ask question'}</button>
    </form>
    <section aria-live="polite" aria-busy={busy}>
      {error && <p role="alert" className="error">{error}</p>}
      {result && <><h2>{submitted}</h2>
        {result.status === 'insufficient' && <p>The approved documents do not specify an answer. Check with the project owner.</p>}
        {result.status === 'unverified' && <p>The source check failed. Try a narrower question or review the agreement with the project owner.</p>}
        {result.claims.map((c, i) => <article key={i}><p>{c.text}</p>
          <details><summary>{c.source.title} · {c.source.section} · v{c.source.version}</summary>
            <blockquote>{c.source.body.slice(0,c.source.body.indexOf(c.quote))}<mark>{c.quote}</mark>{c.source.body.slice(c.source.body.indexOf(c.quote) + c.quote.length)}</blockquote>
          </details></article>)}</>}
      {result?.status === 'answered' && onDraft && <div className="answer-draft-action">
        <button type="button" className="secondary" onClick={onDraft}>Write a public reply</button>
        <p>Use the cited sources to write a customer-facing response.</p>
      </div>}
    </section>
  </div>;
}
