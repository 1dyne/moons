import {useEffect, useState} from 'react';
import {useLit} from './store.tsx';

// 알림: one card on 홈. Turn on → the browser asks once → morning and evening reminders at the times chosen here.
const post = async <T,>(path: string, body: unknown) => {
  const r = await fetch(path, {method: 'POST', credentials: 'include', headers: {'content-type': 'application/json'}, body: JSON.stringify(body)});
  const out = await r.json().catch(() => null);
  if (!r.ok) throw new Error(out?.error?.message ?? `요청이 실패했어요 (${r.status})`);
  return out as T;
};
const b64 = (s: string) => { const p = '='.repeat((4 - s.length % 4) % 4), raw = atob((s + p).replace(/-/g, '+').replace(/_/g, '/')); return Uint8Array.from(raw, c => c.charCodeAt(0)); };
const supported = () => typeof window !== 'undefined' && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

export function Reminders() {
  const {toast} = useLit();
  const [state, setState] = useState<{on: boolean; morning: string; evening: string} | null>(null), [edit, setEdit] = useState(false), [busy, setBusy] = useState(false);
  const [m, setM] = useState('08:00'), [e, setE] = useState('21:30');
  const sub = async () => (await navigator.serviceWorker.getRegistration())?.pushManager.getSubscription() ?? null;
  useEffect(() => { if (!supported()) return; void (async () => {
    const s = await sub().catch(() => null);
    if (!s) { setState({on: false, morning: '08:00', evening: '21:30'}); return; }
    const st = await post<{on: boolean; morning?: string; evening?: string}>('/api/life/v2/push/status', {endpoint: s.endpoint}).catch(() => ({on: false} as {on: boolean; morning?: string; evening?: string}));
    setState({on: st.on, morning: st.morning ?? '08:00', evening: st.evening ?? '21:30'}); setM(st.morning ?? '08:00'); setE(st.evening ?? '21:30');
  })(); }, []);
  if (!supported() || !state) return null;
  const turnOn = async () => {
    setBusy(true);
    try {
      if (await Notification.requestPermission() !== 'granted') { toast('알림이 막혀 있어요. 브라우저 설정 → 사이트 설정에서 알림을 허용해 주세요', 'error'); return; }
      const reg = await navigator.serviceWorker.ready;
      const {key} = await (await fetch('/api/life/v2/push/key', {credentials: 'include'})).json() as {key: string};
      const s = (await reg.pushManager.getSubscription()) ?? await reg.pushManager.subscribe({userVisibleOnly: true, applicationServerKey: b64(key)});
      const out = await post<{morning: string; evening: string}>('/api/life/v2/push/subscribe', {subscription: s.toJSON(), morning: m, evening: e});
      setState({on: true, ...out}); setEdit(false);
      await post('/api/life/v2/push/test', {endpoint: s.endpoint}).catch(() => null);
      toast(`🔔 아침 ${out.morning} · 저녁 ${out.evening}에 알려 드릴게요`);
    } catch (err) { toast((err as Error).message, 'error'); } finally { setBusy(false); }
  };
  const turnOff = async () => { const s = await sub(); if (s) { await post('/api/life/v2/push/unsubscribe', {endpoint: s.endpoint}).catch(() => null); await s.unsubscribe().catch(() => false); } setState({...state, on: false}); toast('알림을 껐어요'); };
  if (state.on && !edit) return <p className="remind-line small muted">🔔 아침 {state.morning} · 저녁 {state.evening} 알림 켜짐 <button className="link small" onClick={() => setEdit(true)}>바꾸기</button></p>;
  return <section className="card remind">
    <h3>🔔 {state.on ? '알림 시간 바꾸기' : '아침마다 알려 드릴까요?'}</h3>
    {!state.on && <p className="muted small">아침엔 오늘 할 일을, 밤엔 오늘 끝낸 걸 알려 드려요. 앱을 안 열어도 하루가 시작돼요.</p>}
    <div className="row wrap">
      <label className="small">아침 <input type="time" value={m} onChange={x => setM(x.target.value)} /></label>
      <label className="small">저녁 <input type="time" value={e} onChange={x => setE(x.target.value)} /></label>
      <button className="primary small" disabled={busy} onClick={() => void turnOn()}>{state.on ? '저장' : '알림 켜기'}</button>
      {state.on && <button className="small ghost" onClick={() => void turnOff()}>끄기</button>}
      {state.on && <button className="small ghost" onClick={() => setEdit(false)}>닫기</button>}
    </div>
  </section>;
}
