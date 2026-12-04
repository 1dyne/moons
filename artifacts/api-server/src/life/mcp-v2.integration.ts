import {getScreen} from './v2.ts';
import {test, before} from 'node:test';
import assert from 'node:assert/strict';
import {PGlite} from '@electric-sql/pglite';
import {SCHEMA, newId, type Driver} from '../moons/lib/server/db.ts';
import {registerLitV2Tools} from './mcp-v2.ts';
import {putSettings, writeRecord} from './store.ts';
import {clearLegacy, legacyCount} from './v2.ts';

const memory = new PGlite(); let owner: string;
const tools = new Map<string, (args: unknown, owner: string) => Promise<unknown>>();
before(async () => {
  await memory.exec(SCHEMA);
  const driver: Driver = {query: (s, p) => memory.query(s, p) as ReturnType<Driver['query']>, transaction: fn => memory.transaction(tx => fn({query: (s, p) => tx.query(s, p) as ReturnType<Driver['query']>}))};
  (globalThis as unknown as {__moonsDb: Promise<Driver>}).__moonsDb = Promise.resolve(driver);
  owner = newId();
  await putSettings(owner, {tz: 'Asia/Seoul', dayBoundary: '04:00'});
  registerLitV2Tools(((name: string, _d: string, _s: unknown, run: (a: unknown, o: string) => Promise<unknown>) => { tools.set(name, run); }) as never);
});
const call = <T>(name: string, args: unknown = {}) => tools.get(name)!(args, owner) as Promise<T>;

test('Claude can read the grammar, install a template with its requirements, write and read items', async () => {
  assert.match(await call<string>('lit_guide'), /propose_change/);
  const list = await call<{id: string; installed: boolean}[]>('list_templates');
  assert.ok(list.some(t => t.id === 'lit.workout'));
  const r = await call<{installed: string[]}>('install_template', {id: 'lit.workout'});
  assert.deepEqual(r.installed, ['하루 일과 + 목표', '운동 기록']);
  const ws = await call<{databases: {id: string; name: string}[]; properties: {id: string; name: string; role: string | null}[]}>('get_workspace');
  const daily = ws.databases.find(d => d.name === '하루 일과')!, title = ws.properties.find(p => p.role === 'title')!;
  const saved = await call<{saved: {id: string}[]}>('save_items', {items: [{dbs: [daily.id], values: {[title.id]: '산책'}}]});
  const q = await call<{items: {id: string; title: string}[]}>('query_items', {source: {dbs: [daily.id]}, period: 'today'});
  assert.deepEqual(q.items.map(i => i.title), ['산책']);
  await call('save_items', {items: [{id: saved.saved[0]!.id, values: {[title.id]: '저녁 산책'}}]});
  assert.equal((await call<{items: {title: string}[]}>('query_items', {source: {dbs: [daily.id]}})).items[0]!.title, '저녁 산책');
});

type Proposed = {change: string; ok: boolean; errors: string[]; warnings: string[]; diff: string[]; simulation: {rule: string; items: number; examples: string[]}[]};
test('structure changes go through the harness: names resolve, checks block broken changes, rules are tried on real items, apply and undo', async () => {
  // Names, not ids: a new property and a rule that uses it and an existing database and property.
  const p = await call<Proposed>('propose_change', {summary: '못 끝낸 일 세기', agent: 'test', records: [
    {op: 'create', kind: 'property', ref: '$n', body: {name: '넘어온 횟수', kind: 'number'}},
    {op: 'create', kind: 'rule', body: {name: '오늘 남은 일 세기', on: {kind: 'dayStart'}, source: {dbs: ['#db:하루 일과'], where: [{role: 'day', op: 'is', value: '@today'}]},
      do: [{do: 'set', values: {$n: {add: 1}}}]}}]});
  assert.equal(p.ok, true, p.errors.join(' / '));
  assert.deepEqual(p.diff, ['만들기: 속성 "넘어온 횟수"', '만들기: 규칙 "오늘 남은 일 세기"']);
  assert.deepEqual(p.simulation, [{rule: '오늘 남은 일 세기', items: 1, examples: ['저녁 산책']}], 'tried on the real item');
  let ws = await call<{properties: {name: string}[]; rules: {name: string}[]; pendingChanges: {id: string}[]}>('get_workspace');
  assert.ok(!ws.properties.some(x => x.name === '넘어온 횟수'), 'nothing written before apply');
  assert.deepEqual(ws.pendingChanges.map(c => c.id), [p.change]);
  await call('apply_change', {change: p.change});
  ws = await call('get_workspace');
  assert.ok(ws.properties.some(x => x.name === '넘어온 횟수') && ws.rules.some(x => x.name === '오늘 남은 일 세기'));
  await assert.rejects(call('apply_change', {change: p.change}), /이미/);

  // Broken changes are refused: unknown names, deleting what something still uses.
  const bad = await call<Proposed>('propose_change', {summary: 'x', records: [{op: 'delete', id: '#prop:넘어온 횟수'}, {op: 'update', id: '#rule:없는 규칙', patch: {enabled: false}}]});
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.some(e => /없는 규칙/.test(e)) && bad.errors.some(e => /지우려는 속성 "넘어온 횟수"/.test(e)), bad.errors.join(' / '));
  await assert.rejects(call('apply_change', {change: bad.change}), /검사를 통과하지/);

  // A proposal goes stale when what it was checked against moves.
  const off = await call<Proposed>('propose_change', {summary: '끄기', records: [{op: 'update', id: '#rule:오늘 남은 일 세기', patch: {enabled: false}}]});
  const on = await call<Proposed>('propose_change', {summary: '이름 바꾸기', records: [{op: 'update', id: '#rule:오늘 남은 일 세기', patch: {name: '남은 일 세기'}}]});
  await call('apply_change', {change: on.change});
  await assert.rejects(call('apply_change', {change: off.change}), /다시 제안/);

  // Pages: new page in front, the others stay; a page the change does not mention is untouched.
  const before = ((await getScreen(owner)).body as {pages: {id: string; name: string}[]}).pages.map(x => x.name);
  const pg = await call<Proposed>('propose_change', {summary: '홈 만들기', pages: [{id: '$home', name: '홈', widgets: [{title: '오늘', parts: [{kind: 'checklist', view: {source: {dbs: ['#db:하루 일과']}, period: 'day', show: ['#prop:넘어온 횟수']}}]}]}], skin: {accent: '#2b3a67'}});
  assert.equal(pg.ok, true, pg.errors.join(' / '));
  assert.ok(pg.diff.includes('페이지 만들기: "홈" (위젯 1)') && pg.diff.some(d => d.startsWith('디자인: accent')), pg.diff.join(' / '));
  await call('apply_change', {change: pg.change});
  let screen = (await getScreen(owner)).body as {pages: {name: string; widgets: {parts: {view: {show: string[]}}[]}[]}[]; skin: {accent: string}};
  assert.deepEqual(screen.pages.map(x => x.name), ['홈', ...before]);
  assert.equal(screen.skin.accent, '#2b3a67');
  assert.match(screen.pages[0]!.widgets[0]!.parts[0]!.view.show[0]!, /^[0-9A-Z]{26}$/, 'the name became the id');
  const page = await call<{page: {name: string}; names: Record<string, string>}>('get_page', {page: '홈'});
  assert.ok(Object.values(page.names).includes('property:넘어온 횟수'));

  // Undo puts back what the change replaced.
  await call('undo_change', {change: pg.change});
  screen = (await getScreen(owner)).body as typeof screen;
  assert.deepEqual(screen.pages.map(x => x.name), before);
  await assert.rejects(call('undo_change', {change: p.change}), /force/, 'the rule was renamed after it: undoing would lose that');
  await call('undo_change', {change: p.change, force: true});
  ws = await call('get_workspace');
  assert.ok(!ws.properties.some(x => x.name === '넘어온 횟수') && !ws.rules.some(x => /세기/.test(x.name)), 'created records gone again');
  const log = await call<{changes: {status: string; summary: string}[]}>('list_changes');
  assert.deepEqual(log.changes.map(c => c.status), ['undone', 'applied', 'proposed', 'rejected', 'undone']);
});

test('a deleted record comes back on undo, and notes carry context between agents', async () => {
  const add = await call<Proposed>('propose_change', {summary: '모아보기', records: [{op: 'create', kind: 'lens', body: {name: '남은 일', dbs: ['#db:하루 일과'], where: [{role: 'done', op: 'is', value: '@open'}]}}]});
  await call('apply_change', {change: add.change});
  const del = await call<Proposed>('propose_change', {summary: '지우기', records: [{op: 'delete', id: '#lens:남은 일'}]});
  assert.deepEqual(del.diff, ['지우기: 모아보기 "남은 일"']);
  await call('apply_change', {change: del.change});
  assert.ok(!(await call<{lenses: {name: string}[]}>('get_workspace')).lenses.some(l => l.name === '남은 일'));
  await call('undo_change', {change: del.change});
  assert.ok((await call<{lenses: {name: string}[]}>('get_workspace')).lenses.some(l => l.name === '남은 일'));

  await call('remember', {text: '추리 3단원까지 끝, 조건추론이 약함', topic: 'LEET', kind: 'progress', source: 'Claude'});
  await call('remember', {text: '아침엔 언어이해부터', topic: 'LEET', kind: 'preference'});
  const r = await call<{notes: {text: string; kind: string}[]; topics: {topic: string; notes: number}[]}>('recall', {topic: 'LEET'});
  assert.deepEqual(r.notes.map(n => n.text), ['아침엔 언어이해부터', '추리 3단원까지 끝, 조건추론이 약함']);
  assert.deepEqual(r.topics.map(t => [t.topic, t.notes]), [['LEET', 2]]);
  assert.equal((await call<{notes: unknown[]}>('recall', {search: '조건추론'})).notes.length, 1);
  assert.equal((await call<{recentNotes: unknown[]}>('get_workspace')).recentNotes.length, 2);
});

test('the old planner\'s records can be cleared on request', async () => {
  await writeRecord(owner, null, {kind: 'task', logicalDay: '2026-11-01', body: {title: '옛 할 일'}});
  assert.equal(await legacyCount(owner), 1);
  assert.deepEqual(await clearLegacy(owner), {cleared: 1});
  assert.equal(await legacyCount(owner), 0);
});

test('a relation named in a carried token resolves, and an update shows only what it changes', async () => {
  const p = await call<Proposed>('propose_change', {summary: '담은 것만 보기', records: [
    {op: 'create', kind: 'property', ref: '$uses', body: {name: '담은 것', kind: 'relation'}},
    {op: 'create', kind: 'lens', body: {name: '들고 온 일정이 담은 것', where: [{on: 'id', op: 'is', value: '@carried:$uses'}]}},
    {op: 'update', id: '#db:하루 일과', patch: {icon: '🗓'}}]});
  assert.equal(p.ok, true, p.errors.join(' / '));
  assert.ok(p.diff.includes('고치기: DB "하루 일과" — icon'), p.diff.join(' / '));
  await call('apply_change', {change: p.change});
  const ws = await call<{properties: {id: string; name: string}[]; lenses: {name: string; where: {value: unknown}[]}[]}>('get_workspace');
  const uses = ws.properties.find(x => x.name === '담은 것')!.id;
  assert.equal(ws.lenses.find(x => x.name === '들고 온 일정이 담은 것')!.where[0]!.value, `@carried:${uses}`);
});
