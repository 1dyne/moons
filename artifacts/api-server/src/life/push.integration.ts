import {test, before} from 'node:test';
import assert from 'node:assert/strict';
import {PGlite} from '@electric-sql/pglite';
import webpush from 'web-push';
import {SCHEMA, newId, type Driver} from '../moons/lib/server/db.ts';
import type {Item} from '@workspace/lit-core';
import {putSettings} from './store.ts';
import {loadWorkspace, runMoment, saveV2} from './v2.ts';
import {pushStatus, subscribe, tick, unsubscribe} from './push.ts';

// lit's clock: the user's day-start and clock-time rules run on the server at the user's time, once a day, and
// their notify actions reach subscribed devices. Nothing here is lit's own wording; the rules below are the user's.
const memory = new PGlite(); let owner: string;
const sent: {endpoint: string; payload: {title: string; body: string}}[] = [];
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

test('day-start and clock-time rules run on the server once a day; their notify goes to the devices', async () => {
  const title = await make('property', {name: '이름', kind: 'title', role: 'title'});
  const day = await make('property', {name: '날짜', kind: 'date', role: 'day'});
  const state = await make('property', {name: '상태', kind: 'select', role: 'done', options: [{id: 'todo', name: '할 일', meaning: 'open'}, {id: 'did', name: '한 일', meaning: 'done'}]});
  const times = await make('property', {name: '넘어온 횟수', kind: 'number'});
  const db = await make('database', {name: '하루 일과', properties: [title.id, day.id, state.id]});
  const a = await make('item', {dbs: [db.id], values: {[title.id]: 'a', [day.id]: '2026-12-03', [state.id]: 'todo'}});
  await make('item', {dbs: [db.id], values: {[title.id]: 'b', [day.id]: '2026-12-03', [state.id]: 'did'}});
  await make('rule', {name: '어제 못 한 일 오늘로', on: {kind: 'dayStart'}, source: {dbs: [db.id], where: [{role: 'day', op: 'is', value: '@yesterday'}, {role: 'done', op: 'is', value: '@open'}]},
    do: [{do: 'set', values: {[day.id]: {today: true}, [times.id]: {add: 1}}}]});
  await make('rule', {name: '아침', on: {kind: 'time', at: '07:30'}, do: [{do: 'notify', text: '좋은 아침'}]});

  const endpoint = 'https://push.example/abc';
  await assert.rejects(subscribe(owner, {subscription: {endpoint: 'http://x'}}), /Invalid/);
  await subscribe(owner, {subscription: {endpoint, keys: {p256dh: 'k', auth: 'a'}}});
  assert.deepEqual(await pushStatus(owner, endpoint), {on: true});

  await tick(kst('2026-12-04T04:01:00')); // the new planner day opens on the server, nobody has the app open
  let item = (await loadWorkspace(owner)).items.get(a.id) as Item;
  assert.equal(item.body.values[day.id], '2026-12-04'); assert.equal(item.body.values[times.id], 1);
  assert.equal(sent.length, 0, 'nothing said yet');
  assert.deepEqual(await runMoment(owner, {kind: 'dayStart'}, kst('2026-12-04T09:00:00')), {effects: [], ran: []}, 'a screen opening later does not run it again');

  await tick(kst('2026-12-04T07:31:00'));
  assert.equal(sent.length, 1); assert.equal(sent[0]!.payload.body, '좋은 아침');
  await tick(kst('2026-12-04T07:32:00')); assert.equal(sent.length, 1, 'once a day');
  await tick(kst('2026-12-05T04:02:00'));
  item = (await loadWorkspace(owner)).items.get(a.id) as Item;
  assert.equal(item.body.values[times.id], 2, 'still open the next day: it comes over again, counted');
  await tick(kst('2026-12-05T07:30:00')); assert.equal(sent.length, 2);
  await tick(kst('2026-12-06T09:45:00')); assert.equal(sent.length, 2, 'more than an hour late: skipped');

  await unsubscribe(owner, endpoint);
  assert.deepEqual(await pushStatus(owner, endpoint), {on: false});
});
