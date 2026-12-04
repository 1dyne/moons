import {useCallback, useEffect, useState} from 'react';
import {useLit} from './store.tsx';

// 변경 내역 (Changes): what agents proposed or changed in this lit through the connector, and the notes they left.
// The user applies, discards or undoes a change here as well as in the conversation.
type Change = {id: string; status: 'proposed' | 'applying' | 'applied' | 'undone' | 'discarded' | 'rejected'; agent: string; summary: string; diff: string[]; errors: string[]; warnings: string[];
  simulation: {rule: string; items: number; examples: string[]}[]; createdAt: string; appliedAt: string | null; undoneAt: string | null};
type Note = {id: string; kind: string; topic: string; text: string; source: string; at: string};

const call = async <T,>(path: string, method = 'GET', body?: unknown) => {
  const r = await fetch(path, {method, credentials: 'include', headers: {'content-type': 'application/json'}, body: body === undefined ? undefined : JSON.stringify(body)});
  const out = await r.json().catch(() => null);
  if (!r.ok) throw new Error(out?.error?.message ?? `요청이 실패했어요 (${r.status})`);
  return out as T;
};
const STATUS: Record<Change['status'], string> = {proposed: '확인 기다림', applying: '적용 중', applied: '적용됨', undone: '되돌림', discarded: '버림', rejected: '검사 실패'};
const KIND: Record<string, string> = {progress: '진행', fact: '사실', preference: '선호', plan: '계획', other: '메모'};
const when = (iso: string) => new Date(iso).toLocaleString('ko-KR', {month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit'});

export function ChangesScreen() {
  const {toast, reload} = useLit();
  const [changes, setChanges] = useState<Change[] | null>(null), [notes, setNotes] = useState<Note[]>([]), [busy, setBusy] = useState('');
  const load = useCallback(async () => {
    try {
      const [c, n] = await Promise.all([call<{changes: Change[]}>('/api/life/v2/changes'), call<{notes: Note[]}>('/api/life/v2/notes')]);
      setChanges(c.changes); setNotes(n.notes);
      window.dispatchEvent(new Event('lit:changes'));
    } catch (e) { toast((e as Error).message, 'error'); setChanges([]); }
  }, [toast]);
  useEffect(() => { void load(); }, [load]);
  const act = async (c: Change, what: 'apply' | 'discard' | 'undo', force = false) => {
    setBusy(c.id);
    try {
      await call(`/api/life/v2/changes/${c.id}/${what}`, 'POST', {force});
      toast(what === 'apply' ? '적용했어요' : what === 'undo' ? '되돌렸어요' : '버렸어요');
      if (what !== 'discard') await reload();
    } catch (e) {
      const msg = (e as Error).message;
      if (what === 'undo' && !force && /force/.test(msg)) { if (confirm('적용한 뒤에 같은 것을 또 고쳤어요. 그 수정까지 함께 되돌릴까요?')) { setBusy(''); return act(c, 'undo', true); } }
      else toast(msg, 'error');
    } finally { setBusy(''); await load(); }
  };
  const forget = async (n: Note) => { try { await call(`/api/life/v2/notes/${n.id}`, 'DELETE'); setNotes(ns => ns.filter(x => x.id !== n.id)); } catch (e) { toast((e as Error).message, 'error'); } };
  if (!changes) return <p className="muted">불러오는 중…</p>;
  const pending = changes.filter(c => c.status === 'proposed');
  return <div className="changes">
    {pending.length > 0 && <section><h3>확인 기다림</h3>{pending.map(c => <Card key={c.id} c={c} busy={busy === c.id}
      actions={<><button className="primary" disabled={!!busy} onClick={() => void act(c, 'apply')}>적용</button><button disabled={!!busy} onClick={() => void act(c, 'discard')}>버리기</button></>} />)}</section>}
    <section><h3>내역</h3>
      {changes.filter(c => c.status !== 'proposed').length === 0 ? <p className="muted">아직 커넥터로 바꾼 게 없어요.</p> :
        changes.filter(c => c.status !== 'proposed').map(c => <Card key={c.id} c={c} busy={busy === c.id}
          actions={c.status === 'applied' ? <button disabled={!!busy} onClick={() => void act(c, 'undo')}>되돌리기</button> : null} />)}
    </section>
    <section><h3>AI 메모</h3>
      {notes.length === 0 ? <p className="muted">다른 대화에서 남긴 메모가 여기 모여요.</p> :
        <ul className="notes">{notes.map(n => <li key={n.id}>
          <div className="note-head"><span className="pill">{KIND[n.kind] ?? n.kind}</span>{n.topic && <b>{n.topic}</b>}<span className="muted small">{n.source ? `${n.source} · ` : ''}{when(n.at)}</span>
            <button className="small ghost" aria-label="메모 지우기" onClick={() => void forget(n)}>×</button></div>
          <p>{n.text}</p></li>)}</ul>}
    </section>
  </div>;
}

function Card({c, actions, busy}: {c: Change; actions: React.ReactNode; busy: boolean}) {
  return <article className={`change change-${c.status}`} aria-busy={busy}>
    <header><b>{c.summary}</b><span className={`pill st-${c.status}`}>{STATUS[c.status]}</span></header>
    <p className="muted small">{c.agent ? `${c.agent} · ` : ''}{when(c.appliedAt ?? c.createdAt)}</p>
    {c.diff.length > 0 && <ul className="diff">{c.diff.map((d, i) => <li key={i}>{d}</li>)}</ul>}
    {c.simulation.filter(s => s.items > 0).map((s, i) => <p key={i} className="small sim">규칙 “{s.rule}” → 지금 항목 {s.items}개에 적용{s.examples.length ? `: ${s.examples.join(', ')}` : ''}</p>)}
    {c.warnings.map((w, i) => <p key={i} className="small warn">{w}</p>)}
    {c.status === 'rejected' && c.errors.map((w, i) => <p key={i} className="small err">{w}</p>)}
    {actions && <div className="row">{actions}</div>}
  </article>;
}
