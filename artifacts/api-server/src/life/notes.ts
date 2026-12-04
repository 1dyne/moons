import {ulid} from '@workspace/life-contract';
import {q} from '../moons/lib/server/db.ts';
import {WorkspaceError} from '../moons/lib/server/v5/types.ts';

// Notes agents leave for each other in lit: what the user is working on, how far they got, what they prefer.
// Any agent that changes lit reads them first, so a conversation elsewhere can shape the schedule. The shape follows
// a MOONS record (kind · topic · text · source · time), so they can move there once MOONS takes this role.

export const NOTE_KINDS = ['progress', 'fact', 'preference', 'plan', 'other'] as const;
export type NoteKind = typeof NOTE_KINDS[number];
export type Note = {id: string; kind: NoteKind; topic: string; text: string; source: string; at: string};

let ready: Promise<unknown> | null = null;
const init = () => ready ??= q(`create table if not exists lit_notes(id text primary key, owner_id text not null, kind text not null, topic text not null default '',
  text text not null, source text not null default '', deleted boolean not null default false, created_at timestamptz not null default now())`)
  .then(() => q('create index if not exists lit_notes_owner on lit_notes(owner_id, created_at desc)')).catch(e => { ready = null; throw e; });

const view = (r: {id: string; kind: string; topic: string; text: string; source: string; created_at: string | Date}): Note =>
  ({id: r.id, kind: r.kind as NoteKind, topic: r.topic, text: r.text, source: r.source, at: new Date(r.created_at).toISOString()});

export async function remember(owner: string, n: {text: string; topic?: string; kind?: NoteKind; source?: string}) {
  await init();
  const text = n.text.trim();
  if (!text) throw new WorkspaceError(400, '남길 내용이 비어 있어요.');
  if (text.length > 2000) throw new WorkspaceError(400, '메모는 2000자까지예요. 나눠서 남기세요.');
  const count = (await q<{n: string}>('select count(*)::text as n from lit_notes where owner_id=$1 and not deleted', [owner]))[0]?.n ?? '0';
  if (Number(count) >= 2000) throw new WorkspaceError(409, '메모가 너무 많아요. 오래된 메모를 지워 주세요.');
  const id = ulid();
  await q('insert into lit_notes(id,owner_id,kind,topic,text,source) values($1,$2,$3,$4,$5,$6)', [id, owner, n.kind ?? 'other', (n.topic ?? '').trim().slice(0, 60), text, (n.source ?? '').slice(0, 60)]);
  return {id};
}

export async function recall(owner: string, o: {topic?: string; search?: string; kind?: NoteKind; limit?: number} = {}) {
  await init();
  const where = ['owner_id=$1', 'not deleted'], params: unknown[] = [owner];
  if (o.topic) { params.push(o.topic.trim()); where.push(`topic=$${params.length}`); }
  if (o.kind) { params.push(o.kind); where.push(`kind=$${params.length}`); }
  if (o.search) { params.push(`%${o.search.trim().replace(/[%_\\]/g, m => `\\${m}`)}%`); where.push(`(text ilike $${params.length} or topic ilike $${params.length})`); }
  params.push(Math.min(200, Math.max(1, o.limit ?? 30)));
  const rows = await q<Parameters<typeof view>[0]>(`select id,kind,topic,text,source,created_at from lit_notes where ${where.join(' and ')} order by created_at desc limit $${params.length}`, params);
  return rows.map(view);
}

export async function noteTopics(owner: string) {
  await init();
  return (await q<{topic: string; n: number; last: string | Date}>(`select topic, count(*)::int as n, max(created_at) as last from lit_notes where owner_id=$1 and not deleted and topic<>'' group by topic order by max(created_at) desc limit 30`, [owner]))
    .map(r => ({topic: r.topic, notes: r.n, last: new Date(r.last).toISOString()}));
}

export async function forget(owner: string, id: string) {
  await init();
  const done = await q('update lit_notes set deleted=true where id=$1 and owner_id=$2 and not deleted returning id', [id, owner]);
  if (!done.length) throw new WorkspaceError(404, '그런 메모가 없어요.');
  return {forgotten: id};
}
