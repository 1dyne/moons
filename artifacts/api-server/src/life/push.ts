import webpush from 'web-push';
import {addDays, logicalDay} from '@workspace/life-contract';
import {doneMeaning, itemDay, type Workspace} from '@workspace/lit-core';
import {q, json} from '../moons/lib/server/db.ts';
import {WorkspaceError} from '../moons/lib/server/v5/types.ts';
import {getSettings} from './store.ts';
import {loadWorkspace} from './v2.ts';

// lit reminders (Web Push): a morning nudge with today's list and an evening wrap-up, at the times the user picks,
// in the user's time zone. The VAPID key pair is made once and kept in the database, so no setup is needed.
// Every service that mounts this may run the tick; each send is claimed with one conditional update, so it goes once.

const SCHEMA = [
  `create table if not exists lit_push_keys(id int primary key, public_key text not null, private_key text not null)`,
  `create table if not exists lit_push(endpoint text primary key, owner_id text not null, sub jsonb not null, morning text not null default '08:00', evening text not null default '21:30', last_morning text, last_evening text, created_at timestamptz not null default now())`,
];
let ready: Promise<{publicKey: string; privateKey: string}> | null = null;
function init() {
  ready ??= (async () => {
    for (const s of SCHEMA) await q(s);
    let row = (await q<{public_key: string; private_key: string}>('select public_key,private_key from lit_push_keys where id=1'))[0];
    if (!row) {
      const k = webpush.generateVAPIDKeys();
      await q('insert into lit_push_keys(id,public_key,private_key) values(1,$1,$2) on conflict(id) do nothing', [k.publicKey, k.privateKey]);
      row = (await q<{public_key: string; private_key: string}>('select public_key,private_key from lit_push_keys where id=1'))[0]!;
    }
    webpush.setVapidDetails('https://github.com/1dyne/moons', row.public_key, row.private_key);
    return {publicKey: row.public_key, privateKey: row.private_key};
  })().catch(e => { ready = null; throw e; });
  return ready;
}
const HM = /^([01]\d|2[0-3]):[0-5]\d$/;
type Sub = {endpoint: string; keys: {p256dh: string; auth: string}};

export async function pushKey() { return (await init()).publicKey; }
export async function subscribe(owner: string, raw: {subscription?: unknown; morning?: unknown; evening?: unknown}) {
  await init();
  const sub = raw.subscription as Sub | undefined;
  if (!sub || typeof sub.endpoint !== 'string' || !/^https:\/\//.test(sub.endpoint) || typeof sub.keys?.p256dh !== 'string' || typeof sub.keys?.auth !== 'string') throw new WorkspaceError(400, 'Invalid subscription.');
  const morning = typeof raw.morning === 'string' && HM.test(raw.morning) ? raw.morning : '08:00';
  const evening = typeof raw.evening === 'string' && HM.test(raw.evening) ? raw.evening : '21:30';
  await q(`insert into lit_push(endpoint,owner_id,sub,morning,evening) values($1,$2,$3,$4,$5)
    on conflict(endpoint) do update set owner_id=excluded.owner_id,sub=excluded.sub,morning=excluded.morning,evening=excluded.evening`, [sub.endpoint, owner, json({endpoint: sub.endpoint, keys: sub.keys}), morning, evening]);
  return {morning, evening};
}
export async function unsubscribe(owner: string, endpoint: string) {
  await init();
  await q('delete from lit_push where endpoint=$1 and owner_id=$2', [endpoint, owner]);
  return {ok: true};
}
export async function pushStatus(owner: string, endpoint: string) {
  await init();
  const row = (await q<{morning: string; evening: string}>('select morning,evening from lit_push where endpoint=$1 and owner_id=$2', [endpoint, owner]))[0];
  return row ? {on: true, morning: row.morning, evening: row.evening} : {on: false};
}

const roleProp = (ws: Workspace, role: string, dbs: string[]) => dbs.flatMap(d => ws.databases.get(d)?.body.properties ?? []).map(id => ws.properties.get(id)).find(p => p?.body.role === role);
/** What the day looks like, in words, for a reminder. */
function dayLine(ws: Workspace, today: string, kind: 'morning' | 'evening' | 'test') {
  const db = [...ws.databases.values()].find(d => d.body.focus && roleProp(ws, 'day', [d.id])) ?? [...ws.databases.values()].find(d => roleProp(ws, 'day', [d.id]) && roleProp(ws, 'done', [d.id]));
  const items = db ? [...ws.items.values()].filter(x => !x.body.archived && x.body.dbs.includes(db.id)) : [];
  const on = (d: string) => items.filter(x => itemDay(ws, x) === d);
  const open = (l: typeof items) => l.filter(x => doneMeaning(ws, x) === 'open'), done = (l: typeof items) => l.filter(x => doneMeaning(ws, x) === 'done');
  if (kind === 'evening') {
    const t = on(today), d = done(t).length, o = open(t).length;
    if (!t.length) return {title: '🌙 오늘 하루 어땠어요?', body: '내일 할 일을 딱 세 개만 적어 두면 아침이 가벼워요.'};
    return {title: d && !o ? '🌕 오늘의 달을 다 채웠어요!' : `🌙 오늘 ${d}개 끝냈어요`, body: o ? `남은 ${o}개는 내일 아침 저절로 넘어가요. 끝낸 게 더 있으면 체크해 두세요.` : '푹 쉬어요. 내일 또 만나요.'};
  }
  const t = open(on(today)).length, carry = open(on(addDays(today, -1))).length + open(on(addDays(today, -2))).length;
  const n = t + carry;
  return {title: kind === 'test' ? '🔔 lit 알림이 켜졌어요' : '☀️ 좋은 아침이에요', body: n ? `오늘 할 일 ${n}개${carry ? ` (어제에서 넘어온 ${carry}개 포함)` : ''}. 달을 채우러 가볼까요?` : '오늘 할 일을 세 개만 적어 볼까요?'};
}
async function send(endpoint: string, sub: Sub, payload: object) {
  try { await webpush.sendNotification(sub, JSON.stringify(payload), {TTL: 3 * 3600, urgency: 'normal'}); return true; }
  catch (e) {
    const code = (e as {statusCode?: number}).statusCode;
    if (code === 404 || code === 410) await q('delete from lit_push where endpoint=$1', [endpoint]); // the browser dropped it
    return false;
  }
}
export async function sendTest(owner: string, endpoint: string) {
  await init();
  const row = (await q<{sub: Sub}>('select sub from lit_push where endpoint=$1 and owner_id=$2', [endpoint, owner]))[0];
  if (!row) throw new WorkspaceError(404, 'Not subscribed.');
  const s = await getSettings(owner), ws = await loadWorkspace(owner);
  return {sent: await send(endpoint, row.sub, {...dayLine(ws, logicalDay(new Date(), s), 'test'), tag: 'lit-test', url: '/'})};
}

const localHM = (now: Date, tz: string) => new Intl.DateTimeFormat('en-GB', {timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23'}).format(now);
const minutes = (hm: string) => Number(hm.slice(0, 2)) * 60 + Number(hm.slice(3, 5));
/** Due when the clock has passed the time, within three hours of it (a late tick still sends; a stale one does not). */
const due = (hm: string, at: string) => { const d = (minutes(hm) - minutes(at) + 1440) % 1440; return d < 180; };

export async function tick(now = new Date()) {
  await init();
  const rows = await q<{endpoint: string; owner_id: string; sub: Sub; morning: string; evening: string; last_morning: string | null; last_evening: string | null}>('select endpoint,owner_id,sub,morning,evening,last_morning,last_evening from lit_push');
  for (const r of rows) {
    try {
      const s = await getSettings(r.owner_id), hm = localHM(now, s.tz), day = logicalDay(now, s);
      for (const kind of ['morning', 'evening'] as const) {
        const at = kind === 'morning' ? r.morning : r.evening, last = kind === 'morning' ? r.last_morning : r.last_evening;
        if (last === day || !due(hm, at)) continue;
        const col = kind === 'morning' ? 'last_morning' : 'last_evening';
        const claimed = await q(`update lit_push set ${col}=$2 where endpoint=$1 and (${col} is null or ${col}<>$2) returning endpoint`, [r.endpoint, day]);
        if (!claimed.length) continue;
        const ws = await loadWorkspace(r.owner_id);
        await send(r.endpoint, r.sub, {...dayLine(ws, day, kind), tag: `lit-${kind}`, url: '/'});
      }
    } catch { /* one account's trouble never stops the others */ }
  }
}
let started = false;
export function startPushTicker(log: (m: string) => void = () => {}) {
  if (started || process.env.LIT_PUSH === 'off') return;
  started = true;
  const run = () => { void tick().catch(e => log(`lit push tick failed: ${(e as Error).message}`)); };
  const t = setInterval(run, 60_000); t.unref(); setTimeout(run, 5_000).unref();
}
