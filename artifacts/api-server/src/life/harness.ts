import {z} from 'zod';
import {ulid, v2, type AnyRecord} from '@workspace/life-contract';
import {buildWorkspace, itemView, preview, type Workspace} from '@workspace/lit-core';
import {q, json} from '../moons/lib/server/db.ts';
import {WorkspaceError} from '../moons/lib/server/v5/types.ts';
import {deleteRecord, restoreRecord} from './store.ts';
import {ctxOf, getScreen, localId, putScreen, saveV2, v2Records} from './v2.ts';

// The harness for changing a user's lit structure (docs/lit/HARNESS.md). Any agent sends one change — records and
// pages written with names, not ids — and lit resolves, checks, simulates and keeps it as a proposal. Only a proposal
// that passed the checks can be applied, as one step that remembers what it replaced, so it can be undone.
// lit decides nothing about what the structure is for; it only makes sure the change holds together.

const STRUCT = ['property', 'database', 'lens', 'signal', 'rule'] as const;
type StructKind = typeof STRUCT[number];
const ORDER: StructKind[] = ['property', 'database', 'lens', 'signal', 'rule'];
const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const NAME_REF = /^#(prop|db|lens|signal|rule|page|opt):(.+)$/;
const KIND_OF = {prop: 'property', db: 'database', lens: 'lens', signal: 'signal', rule: 'rule'} as const;
const KO: Record<string, string> = {property: '속성', database: 'DB', lens: '모아보기', signal: '상황', rule: '규칙', item: '항목'};

export const ChangeInput = z.object({
  summary: z.string().trim().min(1).max(300),
  records: z.array(z.discriminatedUnion('op', [
    z.object({op: z.literal('create'), kind: z.enum(STRUCT), ref: z.string().regex(/^\$[a-zA-Z0-9_]{1,30}$/).optional(), body: z.record(z.unknown())}),
    z.object({op: z.literal('update'), id: z.string().min(1).max(200), patch: z.record(z.unknown())}),
    z.object({op: z.literal('delete'), id: z.string().min(1).max(200)}),
  ])).max(80).default([]),
  pages: z.array(z.record(z.unknown())).max(20).optional(),
  removePages: z.array(z.string().max(200)).max(20).default([]),
  skin: z.record(z.unknown()).optional(),
});
export type ChangeInput = z.infer<typeof ChangeInput>;

type Op = {op: 'create'; kind: StructKind; id: string; body: unknown} | {op: 'update'; kind: StructKind; id: string; body: unknown} | {op: 'delete'; kind: StructKind; id: string};
type Resolved = {ops: Op[]; screen: v2.ScreenBody | null};
export type Report = {ok: boolean; errors: string[]; warnings: string[]; diff: string[]; simulation: {rule: string; items: number; examples: string[]}[]};

let ready: Promise<unknown> | null = null;
const init = () => ready ??= q(`create table if not exists lit_changes(id text primary key, owner_id text not null, status text not null, agent text not null default '',
  summary text not null, change jsonb not null, base jsonb not null, report jsonb not null, before jsonb, after jsonb,
  created_at timestamptz not null default now(), applied_at timestamptz, undone_at timestamptz)`).then(() => q('create index if not exists lit_changes_owner on lit_changes(owner_id, created_at desc)')).catch(e => { ready = null; throw e; });

// ── Resolve names and refs ────────────────────────────────────────────────────────────────────────
function nameOf(r: AnyRecord) { return String((r.body as {name?: unknown}).name ?? '').trim(); }
function resolveChange(records: AnyRecord[], screen: v2.ScreenBody, input: ChangeInput, errors: string[]): Resolved {
  const live = records.filter(r => !r.deletedAt), byId = new Map(live.map(r => [r.id, r]));
  const refs: Record<string, string> = {}, pageRefs: Record<string, string> = {};
  const creates = input.records.filter(r => r.op === 'create');
  for (const c of creates) { if (c.ref) { if (refs[c.ref]) errors.push(`같은 ref를 두 번 썼어요: ${c.ref}`); refs[c.ref] = ulid(); } }
  for (const p of input.pages ?? []) if (typeof p.id === 'string' && p.id.startsWith('$')) pageRefs[p.id] = localId();
  // Names resolve against what will exist after the change: records being created count, records being deleted don't.
  const deleting = new Set<string>();
  const index = new Map<string, string[]>();
  const add = (kind: string, name: string, id: string) => { const k = `${kind}:${name}`; index.set(k, [...(index.get(k) ?? []), id]); };
  for (const r of live) if ((STRUCT as readonly string[]).includes(r.kind) && nameOf(r)) add(r.kind, nameOf(r), r.id);
  const createIds = new Map<object, string>();
  for (const c of creates) { const id = c.ref ? refs[c.ref]! : ulid(); createIds.set(c, id); const n = String(c.body.name ?? '').trim(); if (n) add(c.kind, n, id); }
  const pageIndex = new Map<string, string[]>();
  for (const p of screen.pages) pageIndex.set(p.name, [...(pageIndex.get(p.name) ?? []), p.id]);
  for (const p of input.pages ?? []) if (typeof p.name === 'string' && typeof p.id === 'string' && pageRefs[p.id]) pageIndex.set(p.name, [...(pageIndex.get(p.name) ?? []), pageRefs[p.id]!]);
  const optionsOf = (propId: string): v2.Option[] => {
    const c = creates.find(x => createIds.get(x) === propId);
    const body = (c ? c.body : byId.get(propId)?.body) as {options?: v2.Option[]} | undefined;
    const patch = input.records.find(x => x.op === 'update' && lookup(x.id) === propId) as {patch?: {options?: v2.Option[]}} | undefined;
    return patch?.patch?.options ?? body?.options ?? [];
  };
  function lookup(s: string): string | undefined {
    if (refs[s]) return refs[s];
    if (pageRefs[s]) return pageRefs[s];
    if (ULID.test(s) && byId.has(s)) return s;
    const m = NAME_REF.exec(s);
    if (!m) return undefined;
    const [, kind, rest] = m as unknown as [string, string, string];
    if (kind === 'page') { const ids = pageIndex.get(rest.trim()) ?? []; if (ids.length === 1) return ids[0]; errors.push(ids.length ? `이름이 같은 페이지가 여럿이에요: ${rest}` : `없는 페이지: ${rest}`); return s; }
    if (kind === 'opt') {
      const slash = rest.lastIndexOf('/'); const prop = slash > 0 ? lookup(`#prop:${rest.slice(0, slash)}`) : undefined;
      const opt = prop && optionsOf(prop).find(o => o.name === rest.slice(slash + 1).trim() || o.id === rest.slice(slash + 1).trim());
      if (!opt) { errors.push(`없는 선택지: ${rest} (형식 #opt:속성이름/선택지이름)`); return s; }
      return opt.id;
    }
    const ids = index.get(`${KIND_OF[kind as keyof typeof KIND_OF]}:${rest.trim()}`) ?? [];
    if (ids.length === 1) return ids[0];
    errors.push(ids.length ? `이름이 같은 ${KO[KIND_OF[kind as keyof typeof KIND_OF]]}이 여럿이에요: ${rest} (id로 적어 주세요)` : `없는 ${KO[KIND_OF[kind as keyof typeof KIND_OF]]}: ${rest}`);
    return s;
  }
  const swap = (v: unknown): unknown => {
    if (typeof v === 'string') {
      if (v.startsWith('#') || v.startsWith('$')) { const whole = lookup(v); if (whole) return whole; }
      // A token that names a property: @carried:<relation> takes a name ref too.
      if (v.startsWith('@carried:')) { const ref = v.slice('@carried:'.length); if (ref.startsWith('#') || ref.startsWith('$')) return `@carried:${lookup(ref) ?? ref}`; }
      return v.replace(/\{(#(?:prop|db|lens|signal|rule):[^}]+|\$[a-zA-Z0-9_]+)\}/g, (m, ref: string) => `{${lookup(ref) ?? m.slice(1, -1)}}`);
    }
    if (Array.isArray(v)) return v.map(swap);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [(k.startsWith('#') || k.startsWith('$')) ? lookup(k) ?? k : k, swap(x)]));
    return v;
  };

  const ops: Op[] = [];
  for (const r of input.records) {
    if (r.op === 'create') {
      const body = swap(r.body) as Record<string, unknown>;
      if (r.kind === 'property' && Array.isArray(body.options)) body.options = (body.options as Record<string, unknown>[]).map((o, i) => ({...o, id: typeof o.id === 'string' && /^[a-z0-9]{1,12}$/.test(o.id) ? o.id : `o${i + 1}`}));
      ops.push({op: 'create', kind: r.kind, id: createIds.get(r)!, body});
      continue;
    }
    const id = lookup(r.id);
    const cur = id ? byId.get(id) : undefined;
    if (!id || !cur) { errors.push(`없는 기록: ${r.id}`); continue; }
    if (!(STRUCT as readonly string[]).includes(cur.kind)) { errors.push(`${r.id}: 구조가 아닌 기록은 바꿀 수 없어요(항목은 save_items)`); continue; }
    if (r.op === 'delete') { deleting.add(id); ops.push({op: 'delete', kind: cur.kind as StructKind, id}); continue; }
    ops.push({op: 'update', kind: cur.kind as StructKind, id, body: {...(cur.body as object), ...(swap(r.patch) as object)}});
  }

  let next: v2.ScreenBody | null = null;
  if (input.pages || input.removePages.length || input.skin) {
    const remove = new Set(input.removePages.map(p => lookup(p.startsWith('#') ? p : `#page:${p}`) ?? p));
    const sent = (input.pages ?? []).map(p => swap(p) as Record<string, unknown>);
    const keep = (p: Record<string, unknown>) => { const old = screen.pages.find(x => x.id === p.id); return old ? {...old, ...p, widgets: p.widgets ?? old.widgets} : p; };
    const fresh = (x: unknown) => typeof x === 'string' && /^[a-z0-9]{1,16}$/.test(x) ? x : localId();
    const listed = sent.map(keep).map(p => ({...p, id: fresh(p.id), widgets: ((p.widgets as Record<string, unknown>[] | undefined) ?? []).map(w => ({...w, id: fresh(w.id),
      parts: ((w.parts as Record<string, unknown>[] | undefined) ?? []).map(x => ({...x, id: fresh(x.id)}))}))}));
    // Pages the change does not mention stay where they are (after the listed ones); only removePages removes.
    const rest = screen.pages.filter(p => !listed.some(x => x.id === p.id));
    const pages = [...listed, ...rest].filter(p => !remove.has(p.id));
    for (const r of remove) if (!screen.pages.some(p => p.id === r)) errors.push(`지울 페이지를 못 찾았어요: ${r}`);
    const parsed = v2.ScreenBody.safeParse({...screen, pages, skin: {...screen.skin, ...(input.skin ? swap(input.skin) as object : {})}});
    if (!parsed.success) errors.push(`화면: ${parsed.error.issues[0]?.path.join('.')} ${parsed.error.issues[0]?.message}`);
    else next = parsed.data;
  }
  return {ops, screen: next};
}

// ── Check and simulate ────────────────────────────────────────────────────────────────────────────
function idsIn(v: unknown, out = new Set<string>()) {
  if (typeof v === 'string') { if (ULID.test(v)) out.add(v); for (const m of v.matchAll(/\{([0-9A-HJKMNP-TV-Z]{26})\}/g)) out.add(m[1]!); }
  else if (Array.isArray(v)) v.forEach(x => idsIn(x, out));
  else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { if (ULID.test(k)) out.add(k); idsIn(x, out); }
  return out;
}
function leftovers(v: unknown, out: string[] = []) {
  if (typeof v === 'string') { if (NAME_REF.test(v) || /^@carried:[#$]/.test(v)) out.push(v); }
  else if (Array.isArray(v)) v.forEach(x => leftovers(x, out));
  else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { if (NAME_REF.test(k)) out.push(k); leftovers(x, out); }
  return out;
}
const label = (ws: Workspace, id: string) => { const r = ws.properties.get(id) ?? ws.databases.get(id) ?? ws.lenses.get(id) ?? ws.signals.get(id) ?? ws.rules.get(id); return r ? `${KO[r.kind]} "${nameOf(r as AnyRecord)}"` : id; };

function check(records: AnyRecord[], screen: v2.ScreenBody, res: Resolved, errors: string[], today: string, now: Date): Report & {next: AnyRecord[]} {
  const warnings: string[] = [], diff: string[] = [], simulation: Report['simulation'] = [];
  const byId = new Map(records.map(r => [r.id, r]));
  const next = new Map(byId);
  const at = now.toISOString();
  for (const op of res.ops) {
    if (op.op === 'delete') { const cur = next.get(op.id)!; next.set(op.id, {...cur, deletedAt: at} as AnyRecord); diff.push(`지우기: ${KO[op.kind]} "${nameOf(cur)}"`); continue; }
    const parsed = v2.V2_BODIES[op.kind].safeParse(op.body);
    const who = `${KO[op.kind]} "${String((op.body as {name?: unknown}).name ?? '')}"`;
    if (!parsed.success) { errors.push(`${who}: ${parsed.error.issues[0]?.path.join('.')} ${parsed.error.issues[0]?.message}`); continue; }
    op.body = parsed.data;
    const left = leftovers(parsed.data); if (left.length) errors.push(`${who}: 풀리지 않은 이름 ${[...new Set(left)].join(', ')}`);
    const prior = byId.get(op.id);
    next.set(op.id, {...(prior ?? {id: op.id, kind: op.kind, revision: 0, createdAt: at, logicalDay: null, tz: 'UTC', source: {type: 'planner', confirmed: true}}), updatedAt: at, deletedAt: null, body: parsed.data} as AnyRecord);
    if (op.op === 'create') diff.push(`만들기: ${who}`);
    else {
      // Compare with the prior body read the same way (defaults filled), key order ignored: only real changes show.
      const was = v2.V2_BODIES[op.kind].safeParse(prior!.body), before = (was.success ? was.data : prior!.body) as Record<string, unknown>;
      const keys = Object.keys(parsed.data).filter(k => stable(before[k]) !== stable((parsed.data as Record<string, unknown>)[k]));
      if (keys.length) diff.push(`고치기: ${who} — ${keys.join(', ')}`); else warnings.push(`${who}: 바뀐 게 없어요`);
    }
  }
  const after = [...next.values()];
  const ws = buildWorkspace(after);
  const liveIds = new Set(after.filter(r => !r.deletedAt).map(r => r.id));
  // Every id a structure record or page points at must exist after the change.
  for (const r of after) {
    if (r.deletedAt || !(STRUCT as readonly string[]).includes(r.kind)) continue;
    const touched = res.ops.some(o => o.id === r.id);
    for (const id of idsIn(r.body)) if (!liveIds.has(id)) {
      const gone = res.ops.find(o => o.op === 'delete' && o.id === id);
      (touched || gone ? errors : warnings).push(gone ? `${label(ws, r.id)}이(가) 지우려는 ${KO[gone.kind]} "${nameOf(byId.get(id)!)}"을(를) 쓰고 있어요` : `${label(ws, r.id)}이(가) 없는 기록 ${id}을(를) 가리켜요`);
    }
  }
  if (res.screen) {
    for (const id of idsIn(res.screen)) if (!liveIds.has(id)) { const gone = res.ops.find(o => o.op === 'delete' && o.id === id); errors.push(gone ? `화면이 지우려는 ${KO[gone.kind]} "${nameOf(byId.get(id)!)}"을(를) 쓰고 있어요` : `화면이 없는 기록 ${id}을(를) 가리켜요`); }
    const left = leftovers(res.screen); if (left.length) errors.push(`화면: 풀리지 않은 이름 ${[...new Set(left)].join(', ')}`);
    for (const p of res.screen.pages) {
      const old = screen.pages.find(x => x.id === p.id);
      if (!old) diff.push(`페이지 만들기: "${p.name}" (위젯 ${p.widgets.length})`);
      else if (JSON.stringify(old) !== JSON.stringify(p)) diff.push(`페이지 고치기: "${p.name}"`);
      for (const w of p.widgets) if (!w.parts.length) warnings.push(`페이지 "${p.name}"의 위젯 "${w.title || w.id}"이 비어 있어요`);
    }
    for (const p of screen.pages) if (!res.screen.pages.some(x => x.id === p.id)) diff.push(`페이지 지우기: "${p.name}"`);
    if (JSON.stringify(screen.pages.map(p => p.id).filter(id => res.screen!.pages.some(x => x.id === id))) !== JSON.stringify(res.screen.pages.map(p => p.id).filter(id => screen.pages.some(x => x.id === id)))) diff.push('페이지 순서 바꾸기');
    if (JSON.stringify(screen.skin) !== JSON.stringify(res.screen.skin)) diff.push(`디자인: ${Object.keys(res.screen.skin).filter(k => (screen.skin as Record<string, unknown>)[k] !== (res.screen!.skin as Record<string, unknown>)[k]).join(', ')}`);
  } else if (screen) {
    for (const op of res.ops) if (op.op === 'delete' && idsIn(screen).has(op.id)) errors.push(`화면이 지우려는 ${KO[op.kind]} "${nameOf(byId.get(op.id)!)}"을(를) 쓰고 있어요`);
  }
  // Names that already exist make two of the same thing.
  for (const op of res.ops) if (op.op === 'create' && (op.kind === 'property' || op.kind === 'database')) {
    const n = String((op.body as {name?: unknown}).name ?? '');
    if ([...(op.kind === 'property' ? ws.properties : ws.databases).values()].filter(x => nameOf(x as AnyRecord) === n).length > 1) warnings.push(`${KO[op.kind]} "${n}"이(가) 이미 있어요. 새로 만들지 말고 #${op.kind === 'property' ? 'prop' : 'db'}:${n} 로 쓰는 게 맞는지 확인하세요`);
  }
  // Rules: what they would do now, on the user's real items.
  const ctx = {today, now};
  for (const op of res.ops) if (op.kind === 'rule' && op.op !== 'delete' && ws.rules.has(op.id)) {
    const rule = ws.rules.get(op.id)!.body;
    if (rule.on.kind === 'signal' && !rule.on.signal) errors.push(`규칙 "${rule.name}": on signal 인데 상황이 없어요`);
    if (rule.on.kind === 'time' && !rule.on.at) errors.push(`규칙 "${rule.name}": on time 인데 시간이 없어요`);
    const writes = rule.do.some(a => a.do === 'set' || a.do === 'archive');
    if (writes && !rule.source.dbs.length && !rule.source.lens && !rule.source.where.length) warnings.push(`규칙 "${rule.name}": 대상이 비어 있어서 모든 항목에 적용돼요`);
    if (!rule.enabled) continue;
    let plans: ReturnType<typeof preview> = [];
    try { plans = preview(ws, op.id, ctx); } catch (e) { errors.push(`규칙 "${rule.name}"을(를) 시험하다 실패했어요: ${(e as Error).message}`); continue; }
    const items = plans.filter(p => p.item).map(p => ws.items.get(p.item!)).filter(Boolean).map(x => itemView(ws, x!, ctx).title || '(제목 없음)');
    simulation.push({rule: rule.name || op.id, items: plans.length, examples: items.slice(0, 5)});
    if (plans.length > 30) warnings.push(`규칙 "${rule.name}"이(가) 지금 항목 ${plans.length}개를 바꿔요`);
  }
  if (!res.ops.length && !res.screen) errors.push('바꿀 게 없어요');
  return {ok: errors.length === 0, errors, warnings, diff, simulation, next: after};
}

// ── Propose · apply · undo ────────────────────────────────────────────────────────────────────────
type Row = {id: string; owner_id: string; status: string; agent: string; summary: string; change: Resolved; base: Record<string, number>; report: Report;
  before: {records: Record<string, AnyRecord | null>; screen: v2.ScreenBody | null} | null; after: Record<string, number> | null; created_at: string; applied_at: string | null; undone_at: string | null};
const parseJson = <T>(v: unknown): T => (typeof v === 'string' ? JSON.parse(v) : v) as T;
const rowOf = (r: Row): Row => ({...r, change: parseJson(r.change), base: parseJson(r.base), report: parseJson(r.report), before: r.before ? parseJson(r.before) : null, after: r.after ? parseJson(r.after) : null});

export async function proposeChange(owner: string, raw: unknown, agent = '') {
  await init();
  const parsed = ChangeInput.safeParse(raw);
  if (!parsed.success) throw new WorkspaceError(400, `변경 형식이 맞지 않아요: ${parsed.error.issues[0]?.path.join('.')} ${parsed.error.issues[0]?.message}`);
  const records = await v2Records(owner), screenRec = await getScreen(owner), screen = v2.ScreenBody.parse(screenRec.body); // with defaults, so untouched pages compare equal
  const errors: string[] = [], ctx = await ctxOf(owner);
  const res = resolveChange(records, screen, parsed.data, errors);
  const {next: _n, ...checked} = check(records, screen, res, errors, ctx.today, ctx.now);
  const report: Report = {...checked, errors: [...new Set(checked.errors)], warnings: [...new Set(checked.warnings)]};
  // What the change was checked against: if any of these move before it is applied, it must be checked again.
  const base: Record<string, number> = {screen: screenRec.revision};
  for (const op of res.ops) { const r = records.find(x => x.id === op.id); if (r) base[op.id] = r.revision; }
  const id = ulid();
  await q('insert into lit_changes(id,owner_id,status,agent,summary,change,base,report) values($1,$2,$3,$4,$5,$6,$7,$8)',
    [id, owner, report.ok ? 'proposed' : 'rejected', agent.slice(0, 60), parsed.data.summary, json(res), json(base), json(report)]);
  return {change: id, ...report};
}

async function load(owner: string, id: string) {
  await init();
  const row = (await q<Row>('select * from lit_changes where id=$1 and owner_id=$2', [id, owner]))[0];
  if (!row) throw new WorkspaceError(404, '그런 변경 제안이 없어요.');
  return rowOf(row);
}
const fresh = async (owner: string, base: Record<string, number>) => {
  const ids = Object.keys(base).filter(id => id !== 'screen');
  const revs = new Map((await q<{id: string; revision: number}>('select id, revision from life_records where owner_id=$1 and id = any($2)', [owner, ids])).map(r => [r.id, Number(r.revision)]));
  if ('screen' in base && (await getScreen(owner)).revision !== base.screen) return false;
  return ids.every(id => revs.get(id) === base[id]);
};

export async function applyChange(owner: string, id: string) {
  const row = await load(owner, id);
  if (row.status !== 'proposed') throw new WorkspaceError(409, row.status === 'rejected' ? '검사를 통과하지 못한 제안이에요. 고쳐서 다시 제안하세요.' : `이미 ${row.status} 상태예요.`);
  if (Date.now() - Date.parse(row.created_at) > 24 * 3600_000) throw new WorkspaceError(409, '하루가 지난 제안이에요. 다시 제안하세요.');
  if (!await fresh(owner, row.base)) throw new WorkspaceError(409, '제안한 뒤에 그 사이 구조가 바뀌었어요. 지금 구조로 다시 제안하세요.');
  const claimed = await q(`update lit_changes set status='applying' where id=$1 and status='proposed' returning id`, [id]);
  if (!claimed.length) throw new WorkspaceError(409, '다른 곳에서 이미 적용하고 있어요.');
  const records = await v2Records(owner), screenRec = await getScreen(owner);
  const before: NonNullable<Row['before']> = {records: {}, screen: row.change.screen ? screenRec.body as v2.ScreenBody : null};
  const after: Record<string, number> = {};
  const done: (() => Promise<unknown>)[] = [];
  try {
    const ops = [...row.change.ops].sort((a, b) => (a.op === 'delete' ? 1 : 0) - (b.op === 'delete' ? 1 : 0) || ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind));
    for (const op of ops) {
      const prior = records.find(r => r.id === op.id) ?? null;
      before.records[op.id] = prior;
      if (op.op === 'create') { const s = await saveV2(owner, null, {kind: op.kind, id: op.id, body: op.body}); after[op.id] = s.record.revision; done.push(() => deleteRecord(owner, op.id)); }
      else if (op.op === 'update') { const s = await saveV2(owner, op.id, {kind: op.kind, body: op.body}); after[op.id] = s.record.revision; done.push(() => saveV2(owner, op.id, {kind: op.kind, body: prior!.body})); }
      else { const s = await deleteRecord(owner, op.id); after[op.id] = s.revision; done.push(() => restoreRecord(owner, op.id, prior!.body)); }
    }
    if (row.change.screen) { const s = await putScreen(owner, row.change.screen); after.screen = s.revision; }
  } catch (e) {
    for (const undo of done.reverse()) await undo().catch(() => {});
    await q(`update lit_changes set status='proposed' where id=$1`, [id]);
    throw e instanceof WorkspaceError ? e : new WorkspaceError(500, `적용하다 실패해서 되돌렸어요: ${(e as Error).message}`);
  }
  await q(`update lit_changes set status='applied', before=$2, after=$3, applied_at=now() where id=$1`, [id, json(before), json(after)]);
  return {change: id, applied: row.report.diff};
}

export async function undoChange(owner: string, id: string, force = false) {
  const row = await load(owner, id);
  if (row.status !== 'applied' || !row.before) throw new WorkspaceError(409, '적용된 변경만 되돌릴 수 있어요.');
  if (!force && !await fresh(owner, row.after ?? {})) throw new WorkspaceError(409, '적용한 뒤에 같은 것을 또 고쳤어요. 그래도 되돌리려면 force 로 다시 요청하세요(그 뒤의 수정도 사라져요).');
  const ids = row.change.ops.map(o => o.id);
  const deleted = new Map((await q<{id: string; deleted: boolean}>('select id, deleted from life_records where owner_id=$1 and id = any($2)', [owner, ids])).map(r => [r.id, r.deleted]));
  for (const op of [...row.change.ops].reverse()) {
    const prior = row.before.records[op.id];
    if (op.op === 'create') { if (deleted.get(op.id) === false) await deleteRecord(owner, op.id); }
    else if (prior) { if (deleted.get(op.id)) await restoreRecord(owner, op.id, prior.body); else await saveV2(owner, op.id, {kind: op.kind, body: prior.body}); }
  }
  if (row.before.screen) await putScreen(owner, row.before.screen);
  await q(`update lit_changes set status='undone', undone_at=now() where id=$1`, [id]);
  return {change: id, undone: true};
}

export async function discardChange(owner: string, id: string) {
  const row = await load(owner, id);
  if (row.status !== 'proposed' && row.status !== 'rejected') throw new WorkspaceError(409, '제안 상태일 때만 버릴 수 있어요.');
  await q(`update lit_changes set status='discarded' where id=$1`, [id]);
  return {change: id, discarded: true};
}

export async function listChanges(owner: string, limit = 30) {
  await init();
  const rows = await q<Row>('select * from lit_changes where owner_id=$1 order by created_at desc limit $2', [owner, Math.min(100, Math.max(1, limit))]);
  return rows.map(rowOf).map(r => ({id: r.id, status: r.status, agent: r.agent, summary: r.summary, diff: r.report.diff, errors: r.report.errors, warnings: r.report.warnings,
    simulation: r.report.simulation, createdAt: r.created_at, appliedAt: r.applied_at, undoneAt: r.undone_at}));
}

/** JSON with object keys sorted, so two equal values always print the same. */
function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v).sort().map(k => `${JSON.stringify(k)}:${stable((v as Record<string, unknown>)[k])}`).join(',')}}`;
  return JSON.stringify(v) ?? 'null';
}
