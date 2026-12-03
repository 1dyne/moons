import {test, before} from 'node:test';
import assert from 'node:assert/strict';
import {PGlite} from '@electric-sql/pglite';
import webpush from 'web-push';
import {SCHEMA, newId, type Driver} from '../moons/lib/server/db.ts';
import {putSettings} from './store.ts';
import {saveV2} from './v2.ts';
import {pushStatus, subscribe, tick, unsubscribe} from './push.ts';

const memory = new PGlite(); let owner: string;
const sent: {endpoint: string; payload: {title: string; body: string; tag: string}}[] = [];
before(async () => {
  await memory.exec(SCHEMA);
  const driver: Driver = {query: (s, p) => memory.query(s, p) as ReturnType<Driver['query']>, transaction: fn => memory.transaction(tx => fn({query: (s, p) => tx.query(s, p) as ReturnType<Driver['query']>}))};
  (globalThis as unknown as {__moonsDb: Promise<Driver>}).__moonsDb = Promise.resolve(driver);
  owner = newId();
  await putSettings(owner, {tz: 'Asia/Seoul', dayBoundary: '04:00'});
  (webpush as unknown as {sendNotification: unknown}).sendNotification = async (sub: {endpoint: string}, body: string) => { sent.push({endpoint: sub.endpoint, payload: JSON.parse(body)}); return {statusCode: 201}; };
});
const make = async (kind: string, body: unknown) => (await saveV2(owner, null, {kind, body})).record;
const kst = (iso: string) => new Date(`${iso}+09:00`);

test('morning and evening reminders go once a day, at the chosen times, with the day in words', async () => {
  const title = await make('property', {name: '이름', kind: 'title', role: 'title'});
  const day = await make('property', {name: '날짜', kind: 'date', role: 'day'});
  const state = await make('property', {name: '상태', kind: 'select', role: 'done', options: [{id: 'todo', name: '할 일', meaning: 'open'}, {id: 'did', name: '한 일', meaning: 'done'}]});
  const db = await make('database', {name: '하루 일과', focus: true, properties: [title.id, day.id, state.id]});
  for (const [n, d, s] of [['a', '2026-12-04', 'todo'], ['b', '2026-12-04', 'did'], ['c', '2026-12-03', 'todo']] as const) await make('item', {dbs: [db.id], values: {[title.id]: n, [day.id]: d, [state.id]: s}});

  const endpoint = 'https://push.example/abc';
  await assert.rejects(subscribe(owner, {subscription: {endpoint: 'http://x'}}), /Invalid/);
  assert.deepEqual(await subscribe(owner, {subscription: {endpoint, keys: {p256dh: 'k', auth: 'a'}}, morning: '07:30', evening: '22:00'}), {morning: '07:30', evening: '22:00'});
  assert.deepEqual(await pushStatus(owner, endpoint), {on: true, morning: '07:30', evening: '22:00'});

  await tick(kst('2026-12-04T07:00:00')); assert.equal(sent.length, 0, 'not before the time');
  await tick(kst('2026-12-04T07:31:00'));
  assert.equal(sent.length, 1); assert.equal(sent[0]!.payload.tag, 'lit-morning');
  assert.match(sent[0]!.payload.body, /오늘 할 일 2개 \(어제에서 넘어온 1개 포함\)/);
  await tick(kst('2026-12-04T07:32:00')); assert.equal(sent.length, 1, 'once a day');
  await tick(kst('2026-12-04T22:05:00'));
  assert.equal(sent.length, 2); assert.equal(sent[1]!.payload.tag, 'lit-evening'); assert.match(sent[1]!.payload.title, /1개 끝냈어요/);
  await tick(kst('2026-12-05T07:40:00')); assert.equal(sent.length, 3, 'the next morning again');
  await tick(kst('2026-12-06T12:00:00')); assert.equal(sent.length, 3, 'a reminder more than three hours late is skipped');

  await unsubscribe(owner, endpoint);
  assert.deepEqual(await pushStatus(owner, endpoint), {on: false});
});
