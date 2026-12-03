import {useEffect, useState} from 'react';
import {useLit} from './store.tsx';

// 알림 (Notifications): whether this device receives lit's notifications. What they say and when is the user's
// rules (notify on a clock time, on a new day, when something happens); lit's clock runs them on the server.
const post = async <T,>(path: string, body: unknown) => {
  const r = await fetch(path, {method: 'POST', credentials: 'include', headers: {'content-type': 'application/json'}, body: JSON.stringify(body)});
  const out = await r.json().catch(() => null);
  if (!r.ok) throw new Error(out?.error?.message ?? `요청이 실패했어요 (${r.status})`);
  return out as T;
};
const b64 = (s: string) => { const p = '='.repeat((4 - s.length % 4) % 4), raw = atob((s + p).replace(/-/g, '+').replace(/_/g, '/')); return Uint8Array.from(raw, c => c.charCodeAt(0)); };
const supported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

export function Reminders() {
  const {toast, ws} = useLit();
  const [on, setOn] = useState<boolean | null>(null), [busy, setBusy] = useState(false);
  const sub = async () => (await navigator.serviceWorker.getRegistration())?.pushManager.getSubscription() ?? null;
  useEffect(() => { if (!supported()) return; void (async () => {
    const s = await sub().catch(() => null);
    setOn(s ? (await post<{on: boolean}>('/api/life/v2/push/status', {endpoint: s.endpoint}).catch(() => ({on: false}))).on : false);
  })(); }, []);
  const timed = [...ws.rules.values()].filter(r => r.body.enabled && r.body.do.some(a => a.do === 'notify') && (r.body.on.kind === 'time' || r.body.on.kind === 'dayStart'));
  if (!supported()) return <p className="muted">이 브라우저는 알림을 받을 수 없어요. 크롬에서 열거나 홈 화면에 추가해 주세요.</p>;
  const turnOn = async () => {
    setBusy(true);
    try {
      if (await Notification.requestPermission() !== 'granted') { toast('알림이 막혀 있어요. 브라우저 설정 → 사이트 설정에서 알림을 허용해 주세요', 'error'); return; }
      const reg = await navigator.serviceWorker.ready;
      const {key} = await (await fetch('/api/life/v2/push/key', {credentials: 'include'})).json() as {key: string};
      const s = (await reg.pushManager.getSubscription()) ?? await reg.pushManager.subscribe({userVisibleOnly: true, applicationServerKey: b64(key)});
      await post('/api/life/v2/push/subscribe', {subscription: s.toJSON()});
      setOn(true);
      await post('/api/life/v2/push/test', {endpoint: s.endpoint}).catch(() => null);
    } catch (err) { toast((err as Error).message, 'error'); } finally { setBusy(false); }
  };
  const turnOff = async () => { const s = await sub(); if (s) { await post('/api/life/v2/push/unsubscribe', {endpoint: s.endpoint}).catch(() => null); await s.unsubscribe().catch(() => false); } setOn(false); };
  return <div className="alerts">
    <div className="alerts-row">
      <div><b>이 기기에서 알림 받기</b><p className="muted small">앱을 닫아 둬도, 규칙의 ‘알림’이 이 기기로 와요.</p></div>
      {on === null ? null : <button className={`switch ${on ? 'on' : ''}`} role="switch" aria-checked={on} disabled={busy} onClick={() => void (on ? turnOff() : turnOn())}><i /></button>}
    </div>
    <h4 className="section-h">시간이 되면 알려 주는 규칙</h4>
    {timed.length ? <ul className="alerts-list">{timed.map(r => <li key={r.id}><span className="mono small">{r.body.on.kind === 'time' ? r.body.on.at : '새 하루'}</span> {r.body.name || '(이름 없음)'}</li>)}</ul>
      : <p className="muted small">아직 없어요. 데이터 → 규칙에서 ‘시각’이나 ‘하루 시작’에 ‘알림’을 하도록 만들어 보세요.</p>}
  </div>;
}
