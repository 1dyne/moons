import webpush from 'web-push';
import {logicalDay} from '@workspace/life-contract';
import {v2} from '@workspace/life-contract';
import {q, json} from '../moons/lib/server/db.ts';
import {WorkspaceError} from '../moons/lib/server/v5/types.ts';
import {getSettings} from './store.ts';
import {runMoment} from './v2.ts';

// The clock of lit, on the server. Day-start and clock-time rules run here at the user's time, whether or not a
// screen is open; what those rules say (notify) reaches the user's devices as Web Push. lit itself decides nothing:
// which rules run and what they say is what the user (or Claude, through the connector) built.
// The VAPID key pair is made once and kept in the database. Every service that mounts this may tick; each moment is
// claimed once per account and day (store.ts claimMoment), so it runs once.

const SCHEMA = [
  `create table if not exists lit_push_keys(id int primary key, public_key text not null, private_key text not null)`,
  `create table if not exists lit_push(endpoint text primary key, owner_id text not null, sub jsonb not null, morning text not null default '08:00', evening text not null default '21:30', last_morning text, last_evening text, created_at timestamptz not null default now())`,
];
let ready: Promise<{publicKey: string}> | null = null;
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
    return {publicKey: row.public_key};
  })().catch(e => { ready = null; throw e; });
  return ready;
}
type Sub = {endpoint: string; keys: {p256dh: string; auth: string}};

export async function pushKey() { return (await init()).publicKey; }
export async function subscribe(owner: string, raw: {subscription?: unknown}) {
  await init();
  const sub = raw.subscription as Sub | undefined;
  if (!sub || typeof sub.endpoint !== 'string' || !/^https:\/\//.test(sub.endpoint) || typeof sub.keys?.p256dh !== 'string' || typeof sub.keys?.auth !== 'string') throw new WorkspaceError(400, 'Invalid subscription.');
  await q(`insert into lit_push(endpoint,owner_id,sub) values($1,$2,$3) on conflict(endpoint) do update set owner_id=excluded.owner_id,sub=excluded.sub`, [sub.endpoint, owner, json({endpoint: sub.endpoint, keys: sub.keys})]);
  return {on: true};
}
export async function unsubscribe(owner: string, endpoint: string) {
  await init();
  await q('delete from lit_push where endpoint=$1 and owner_id=$2', [endpoint, owner]);
  return {on: false};
}
export async function pushStatus(owner: string, endpoint: string) {
  await init();
  return {on: (await q('select 1 from lit_push where endpoint=$1 and owner_id=$2', [endpoint, owner])).length > 0};
}
async function send(endpoint: string, sub: Sub, payload: object) {
  try { await webpush.sendNotification(sub, JSON.stringify(payload), {TTL: 3 * 3600, urgency: 'normal'}); return true; }
  catch (e) {
    const code = (e as {statusCode?: number}).statusCode;
    if (code === 404 || code === 410) await q('delete from lit_push where endpoint=$1', [endpoint]); // the browser dropped it
    return false;
  }
}
/** Send to every device of an account. */
export async function pushTo(owner: string, payload: {title: string; body: string; tag?: string; url?: string}) {
  await init();
  const subs = await q<{endpoint: string; sub: Sub}>('select endpoint,sub from lit_push where owner_id=$1', [owner]);
  let n = 0; for (const s of subs) if (await send(s.endpoint, s.sub, {url: '/', ...payload})) n++;
  return n;
}
export async function sendTest(owner: string, endpoint: string) {
  await init();
  const row = (await q<{sub: Sub}>('select sub from lit_push where endpoint=$1 and owner_id=$2', [endpoint, owner]))[0];
  if (!row) throw new WorkspaceError(404, 'Not subscribed.');
  return {sent: await send(endpoint, row.sub, {title: 'lit', body: '이 기기에 알림이 켜졌어요.', tag: 'lit-test', url: '/'})};
}

const localHM = (now: Date, tz: string) => new Intl.DateTimeFormat('en-GB', {timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23'}).format(now);
const minutes = (hm: string) => Number(hm.slice(0, 2)) * 60 + Number(hm.slice(3, 5));
/** Due once the clock has passed the time, for an hour after (a late tick still runs it; a stale one does not). */
const due = (hm: string, at: string) => (minutes(hm) - minutes(at) + 1440) % 1440 < 60;

/** One minute of lit's clock: for each account with day-start or clock-time rules, run what is due. */
export async function tick(now = new Date()) {
  await init();
  const rows = await q<{owner_id: string; data: {body?: unknown}}>(`select owner_id,data from life_records where kind='rule' and not deleted`);
  const byOwner = new Map<string, v2.RuleBody[]>();
  for (const r of rows) { const b = v2.RuleBody.safeParse((typeof r.data === 'string' ? JSON.parse(r.data) : r.data)?.body); if (b.success && b.data.enabled && (b.data.on.kind === 'dayStart' || b.data.on.kind === 'time')) byOwner.set(r.owner_id, [...(byOwner.get(r.owner_id) ?? []), b.data]); }
  for (const [owner, rules] of byOwner) {
    try {
      const s = await getSettings(owner);
      if (!s.configured) continue;
      // One notification per rule: tapping it opens lit with that rule's screen actions (its form, its page).
      const hm = localHM(now, s.tz), byRule = new Map<string, string[]>();
      const moments: ({kind: 'dayStart'} | {kind: 'time'; at: string})[] = [];
      if (rules.some(r => r.on.kind === 'dayStart')) moments.push({kind: 'dayStart'});
      for (const at of new Set(rules.filter(r => r.on.kind === 'time').map(r => r.on.at))) if (due(hm, at)) moments.push({kind: 'time', at});
      for (const m of moments) {
        const out = await runMoment(owner, m, now); // claimed: runs at most once per day, here or on a screen
        for (const e of out.effects) if (e.kind === 'notify' && e.text.trim()) byRule.set(e.rule, [...(byRule.get(e.rule) ?? []), e.text.trim()]);
      }
      for (const [rule, texts] of [...byRule].slice(0, 4))
        await pushTo(owner, {title: 'lit', body: [...new Set(texts)].slice(0, 4).join('\n'), tag: `lit-${logicalDay(now, s)}-${hm}-${rule.slice(-6)}`, url: `/?rule=${rule}`});
    } catch { /* one account's trouble never stops the others */ }
  }
}
let started = false;
export function startLitClock(log: (m: string) => void = () => {}) {
  if (started || process.env.LIT_CLOCK === 'off') return;
  started = true;
  const run = () => { void tick().catch(e => log(`lit clock tick failed: ${(e as Error).message}`)); };
  const t = setInterval(run, 60_000); t.unref(); setTimeout(run, 5_000).unref();
}
