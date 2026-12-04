import {Availability, WriteInput, parseBody, ulid, type AnyRecord, type Kind, type Settings} from '@workspace/life-contract';
import {PlannerSpec, dedupeWidgetIds} from '@workspace/planner-spec';
import {q, transaction, json, type Driver} from '../moons/lib/server/db.ts';
import {WorkspaceError} from '../moons/lib/server/v5/types.ts';

// Life data hub (docs/LIFE_DATA_CONTRACT_v0.md). Separate tables from MOONS notes; the planner's only store.
// Each write takes the account's next revision, so consumers can order, dedupe and resume by it.
const SCHEMA = `
create table if not exists life_accounts (
  owner_id text primary key,
  tz text not null,
  day_boundary text not null,
  revision integer not null default 0,
  updated_at timestamptz not null default now()
);
create table if not exists life_records (
  owner_id text not null,
  id text not null,
  kind text not null,
  revision integer not null,
  logical_day text,
  deleted boolean not null default false,
  data jsonb not null,
  primary key (owner_id, id)
);
alter table life_accounts add column if not exists availability jsonb;
create index if not exists life_records_rev on life_records(owner_id, revision);
create index if not exists life_records_day on life_records(owner_id, logical_day);
create table if not exists life_revisions (
  owner_id text not null,
  revision integer not null,
  record_id text not null,
  data jsonb not null,
  at timestamptz not null default now(),
  primary key (owner_id, revision)
);
create table if not exists planner_specs (
  owner_id text not null,
  version integer not null,
  spec jsonb not null,
  created_at timestamptz not null default now(),
  primary key (owner_id, version)
)`;
let ready: Promise<void> | undefined;
export function initLife() {
  ready ??= (async () => { for (const s of SCHEMA.split(';').map(x => x.trim()).filter(Boolean)) await q(s); })().catch(e => { ready = undefined; throw e; });
  return ready;
}

const DEFAULT: Settings = {tz: 'UTC', dayBoundary: '04:00'};
export async function getSettings(owner: string): Promise<Settings & {configured: boolean; revision: number; availability: Availability | null}> {
  await initLife();
  const row = (await q<{tz: string; day_boundary: string; revision: number; availability: unknown}>('select tz,day_boundary,revision,availability from life_accounts where owner_id=$1', [owner]))[0];
  const av = row?.availability ? Availability.safeParse(row.availability) : null;
  return row ? {tz: row.tz, dayBoundary: row.day_boundary, configured: true, revision: row.revision, availability: av?.success ? av.data : null} : {...DEFAULT, configured: false, revision: 0, availability: null};
}
/** Focus minutes by weekday plus dated exceptions; null clears it (plans fall back to recent actual focus). */
export async function putAvailability(owner: string, raw: unknown) {
  await initLife();
  const av = raw === null ? null : Availability.parse(raw);
  await q(`insert into life_accounts(owner_id,tz,day_boundary,availability) values($1,$2,$3,$4) on conflict(owner_id) do update set availability=excluded.availability,updated_at=now()`, [owner, DEFAULT.tz, DEFAULT.dayBoundary, av ? json(av) : null]);
  return (await getSettings(owner)).availability;
}
export async function putSettings(owner: string, s: Settings) {
  await initLife();
  try { new Intl.DateTimeFormat('en', {timeZone: s.tz}); } catch { throw new WorkspaceError(400, 'Unknown time zone.'); }
  await q(`insert into life_accounts(owner_id,tz,day_boundary) values($1,$2,$3) on conflict(owner_id) do update set tz=excluded.tz,day_boundary=excluded.day_boundary,updated_at=now()`, [owner, s.tz, s.dayBoundary]);
  return getSettings(owner);
}

async function nextRevision(db: Driver, owner: string) {
  await db.query(`insert into life_accounts(owner_id,tz,day_boundary) values($1,$2,$3) on conflict(owner_id) do nothing`, [owner, DEFAULT.tz, DEFAULT.dayBoundary]);
  const row = (await db.query('update life_accounts set revision=revision+1 where owner_id=$1 returning revision,tz', [owner])).rows[0] as {revision: number; tz: string};
  return row;
}
async function save(db: Driver, owner: string, record: AnyRecord) {
  await db.query(`insert into life_records(owner_id,id,kind,revision,logical_day,deleted,data) values($1,$2,$3,$4,$5,$6,$7)
    on conflict(owner_id,id) do update set revision=excluded.revision,logical_day=excluded.logical_day,deleted=excluded.deleted,data=excluded.data`,
    [owner, record.id, record.kind, record.revision, record.logicalDay, !!record.deletedAt, json(record)]);
  await db.query('insert into life_revisions(owner_id,revision,record_id,data) values($1,$2,$3,$4)', [owner, record.revision, record.id, json(record)]);
}

// Follow-up work after a write (autolog.ts: focus sessions and goal retros into the user's log tables).
type AfterWrite = (owner: string, record: AnyRecord) => Promise<void>;
const afterWrite: AfterWrite[] = [];
export const onAfterWrite = (fn: AfterWrite) => { afterWrite.push(fn); };

/** Create (id absent) or update a record. A stale baseRevision is refused instead of overwriting. */
export async function writeRecord(owner: string, id: string | null, raw: unknown) {
  const record = await writeRecordOnly(owner, id, raw);
  for (const fn of afterWrite) await fn(owner, record).catch(() => { /* a log table never blocks the write itself */ });
  return record;
}
/** The write without follow-ups (used by the follow-ups themselves). */
export async function writeRecordOnly(owner: string, id: string | null, raw: unknown) {
  await initLife();
  const input = WriteInput.parse(raw);
  let body;
  try { body = parseBody(input.kind, input.body); } catch { throw new WorkspaceError(400, `Invalid ${input.kind} record.`); }
  if (id !== null && !/^[0-9A-HJKMNP-TV-Z]{26}$/.test(id)) throw new WorkspaceError(400, 'Invalid record id.');
  return transaction(async db => {
    // Offline creates carry their own id: the first arrival creates it, a replay returns what is stored.
    if (!id && input.id) {
      const stored = (await db.query('select data from life_records where owner_id=$1 and id=$2', [owner, input.id])).rows[0]?.data as AnyRecord | undefined;
      if (stored) return stored;
    }
    const prior = id ? (await db.query('select data from life_records where owner_id=$1 and id=$2 for update', [owner, id])).rows[0]?.data as AnyRecord | undefined : undefined;
    if (id && !prior) throw new WorkspaceError(404, 'Record not found.');
    if (prior && prior.kind !== input.kind) throw new WorkspaceError(400, 'A record cannot change its kind.');
    if (prior && input.baseRevision !== undefined && input.baseRevision !== prior.revision) throw new WorkspaceError(409, 'This record changed elsewhere. Reload to see the latest.');
    if (prior?.deletedAt) throw new WorkspaceError(409, 'This record was deleted.');
    const {revision, tz} = await nextRevision(db, owner);
    const at = new Date().toISOString();
    const record = {
      id: prior?.id ?? input.id ?? ulid(), kind: input.kind, revision, createdAt: prior?.createdAt ?? at, updatedAt: at, deletedAt: null,
      logicalDay: input.logicalDay, tz: prior?.tz ?? tz,
      source: input.source ?? prior?.source ?? {type: 'planner', confirmed: true},
      ...(input.privateFields ? {privateFields: input.privateFields} : prior?.privateFields ? {privateFields: prior.privateFields} : {}),
      body, ...(input.ext ? {ext: input.ext} : prior?.ext ? {ext: prior.ext} : {}),
    } as AnyRecord;
    await save(db, owner, record);
    return record;
  });
}

/** Deleting leaves a tombstone so consumers learn about it; history stays. */
export async function deleteRecord(owner: string, id: string) {
  await initLife();
  return transaction(async db => {
    const prior = (await db.query('select data from life_records where owner_id=$1 and id=$2 for update', [owner, id])).rows[0]?.data as AnyRecord | undefined;
    if (!prior) throw new WorkspaceError(404, 'Record not found.');
    if (prior.deletedAt) return prior;
    const {revision} = await nextRevision(db, owner);
    const at = new Date().toISOString();
    const record = {...prior, revision, updatedAt: at, deletedAt: at} as AnyRecord;
    await save(db, owner, record);
    return record;
  });
}

/** Bring a deleted record back (undoing a change), with the body it had. */
export async function restoreRecord(owner: string, id: string, body: unknown) {
  await initLife();
  return transaction(async db => {
    const prior = (await db.query('select data from life_records where owner_id=$1 and id=$2 for update', [owner, id])).rows[0]?.data as AnyRecord | undefined;
    if (!prior) throw new WorkspaceError(404, 'Record not found.');
    const {revision} = await nextRevision(db, owner);
    const record = {...prior, body: parseBody(prior.kind, body), revision, updatedAt: new Date().toISOString(), deletedAt: null} as AnyRecord;
    await save(db, owner, record);
    return record;
  });
}

export type ListQuery = {from?: string; to?: string; basis?: 'logical_day' | 'due' | 'occurred'; kinds?: Kind[]; includeDeleted?: boolean; cursor?: string; limit?: number};
/** Range reads. Undated kinds (goals, projects, routines) are always included unless kinds narrows them out. */
export async function listRecords(owner: string, o: ListQuery = {}) {
  await initLife();
  const limit = Math.min(1000, Math.max(1, o.limit ?? 500));
  const params: unknown[] = [owner];
  const where = ['owner_id=$1'];
  if (!o.includeDeleted) where.push('not deleted');
  if (o.kinds?.length) { params.push(o.kinds); where.push(`kind = any($${params.length})`); }
  if (o.from || o.to) {
    const expr = o.basis === 'due' ? `substr(data->'body'->'plan'->'due'->>'value',1,10)` : o.basis === 'occurred' ? `substr(data->'body'->'outcome'->>'completedAt',1,10)` : 'logical_day';
    params.push(o.from ?? '0000-00-00', o.to ?? '9999-99-99');
    where.push(`((${expr} between $${params.length - 1} and $${params.length}) or (logical_day is null and kind in ('goal','project','routine')))`);
  }
  if (o.cursor) { params.push(o.cursor); where.push(`id > $${params.length}`); }
  params.push(limit + 1);
  const rows = (await q<{data: AnyRecord}>(`select data from life_records where ${where.join(' and ')} order by id limit $${params.length}`, params)).map(r => r.data);
  const more = rows.length > limit;
  return {items: rows.slice(0, limit), nextCursor: more ? rows[limit - 1]!.id : null};
}

/** Changes after a revision, oldest first: the latest state of each changed record, tombstones included. */
export async function changesSince(owner: string, since: number, limit = 500) {
  await initLife();
  const n = Math.min(1000, Math.max(1, limit));
  const rows = (await q<{data: AnyRecord}>('select data from life_records where owner_id=$1 and revision>$2 order by revision limit $3', [owner, since, n + 1])).map(r => r.data);
  const page = rows.slice(0, n);
  return {items: page, nextSince: page.at(-1)?.revision ?? since, hasMore: rows.length > n};
}

export async function recordHistory(owner: string, id: string) {
  await initLife();
  return (await q<{data: AnyRecord}>('select data from life_revisions where owner_id=$1 and record_id=$2 order by revision', [owner, id])).map(r => r.data);
}
export async function allRecords(owner: string) { return (await listRecords(owner, {limit: 1000})).items; }
export async function lastActivity(owner: string) {
  await initLife();
  return (await q<{at: string | null}>(`select max(data->>'updatedAt') at from life_records where owner_id=$1`, [owner]))[0]?.at ?? null;
}

export async function getSpec(owner: string): Promise<{version: number; spec: PlannerSpec; savedAt: string} | null> {
  await initLife();
  const row = (await q<{version: number; spec: PlannerSpec; created_at: string}>('select version,spec,created_at::text from planner_specs where owner_id=$1 order by version desc limit 1', [owner]))[0];
  if (!row) return null;
  // Repair: pages built before ids were unique could share a table id, mixing their rows. Rename the later widget
  // and move each row to the table whose columns it actually fills.
  const {spec, renamed} = dedupeWidgetIds(row.spec);
  if (renamed.length) {
    const firstOf = (id: string) => [...(row.spec.canvas?.day ?? []), ...(row.spec.tabs ?? []).flatMap(t => t.widgets ?? [])].find(w => w.id === id);
    const cols = (w: {options: Record<string, unknown>} | undefined) => new Set(((w?.options.columns as {id: string}[] | undefined) ?? []).map(c => c.id));
    const rows = (await listRecords(owner, {kinds: ['note'], limit: 1000})).items.filter(r => r.kind === 'note' && (r.body as {signifier?: string}).signifier === 'row');
    for (const rn of renamed) {
      const a = cols(firstOf(rn.from)), b = cols(rn.widget);
      for (const r of rows) {
        const body = r.body as {table: string | null; cells: Record<string, unknown>};
        if (body.table !== rn.from) continue;
        const keys = Object.keys(body.cells).filter(k => k !== '__src');
        const inB = keys.filter(k => b.has(k)).length, inA = keys.filter(k => a.has(k)).length;
        if (inB > inA) await writeRecordOnly(owner, r.id, {kind: 'note', logicalDay: r.logicalDay, body: {...body, table: rn.to}});
      }
    }
    return saveSpec(owner, spec).then(s2 => ({...s2, savedAt: new Date().toISOString()}));
  }
  return {version: row.version, spec: row.spec, savedAt: row.created_at};
}
/** Each save is a new version; records never move when the spec changes. */
export async function saveSpec(owner: string, raw: unknown) {
  await initLife();
  const parsed = PlannerSpec.safeParse(raw);
  if (!parsed.success) throw new WorkspaceError(400, `Invalid planner spec: ${parsed.error.issues[0]?.message ?? 'unknown'}`);
  // A duplicated tab or a copied widget must not share an id with another widget (its rows would be shared).
  parsed.data = dedupeWidgetIds(parsed.data).spec as typeof parsed.data;
  return transaction(async db => {
    const v = ((await db.query('select coalesce(max(version),0)::int v from planner_specs where owner_id=$1', [owner])).rows[0] as {v: number}).v + 1;
    await db.query('insert into planner_specs(owner_id,version,spec) values($1,$2,$3)', [owner, v, json(parsed.data)]);
    return {version: v, spec: parsed.data};
  });
}
