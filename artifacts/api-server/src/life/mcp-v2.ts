import {z} from 'zod';
import {existsSync, readFileSync, readdirSync} from 'node:fs';
import path from 'node:path';
import {v2} from '@workspace/life-contract';
import {evalSignal, itemView, periodRange, query, tidyReport, type SourceLike} from '@workspace/lit-core';
import {WorkspaceError} from '../moons/lib/server/v5/types.ts';
import {deleteRecord, getSettings, putSettings} from './store.ts';
import {acceptSuggestion, ctxOf, getScreen, installTemplate, listSuggestions, loadWorkspace, mergeProperties, previewRule, saveV2} from './v2.ts';
import {applyChange, listChanges, proposeChange, undoChange} from './harness.ts';
import {NOTE_KINDS, forget, noteTopics, recall, remember} from './notes.ts';

// lit v2 for Claude (docs/lit/V2_DESIGN.md §5): the same grammar the screen uses. Claude reads the user's structure,
// proposes, and builds with the user's OK. Nothing here knows any template; templates are data files.

type Tool = <S extends z.ZodRawShape>(name: string, description: string, shape: S, run: (args: z.infer<z.ZodObject<S>>, owner: string) => Promise<unknown>) => unknown;
const litUrl = () => (process.env.PLANNER_PUBLIC_URL ?? (process.env.RAILWAY_PUBLIC_DOMAIN ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}` : 'http://localhost:5175')).replace(/\/$/, '');
function templatesDir() {
  for (const d of [process.env.LIT_TEMPLATES_DIR, path.resolve('artifacts/lit/dist/public/templates'), path.resolve('artifacts/lit/public/templates'), path.resolve('../lit/public/templates')]) if (d && existsSync(path.join(d, 'index.json'))) return d;
  return null;
}
const templateIndex = () => { const d = templatesDir(); return d ? JSON.parse(readFileSync(path.join(d, 'index.json'), 'utf8')) as {file: string; id: string; name: string; desc: string; requires: string[]}[] : []; };

const guide = () => `lit · 사용자가 lit 문법으로 직접 짓는 자동화 생활 관리 앱
어떤 에이전트든 이 커넥터로 lit을 고친다. 일정·기록(항목)은 바로 쓰고, 구조·디자인은 "변경 제안"으로만 바꾼다.

━ 일하는 순서 ━
1. recall 로 사용자가 다른 대화에서 남긴 메모(진행 상황·선호·계획)를 먼저 읽는다. get_workspace 로 지금 구조를 본다.
2. 대화에서 lit에 남길 만한 사실이 생기면 remember 로 남긴다(무엇을 어디까지 했는지, 막힌 곳, 바뀐 계획). 다음 에이전트가 이걸 보고 일정을 짠다.
3. 일정·할 일·기록 = 항목: query_items 로 읽고 save_items / delete_items 로 바로 쓴다.
4. 구조·디자인(속성·DB·모아보기·상황·규칙·페이지·위젯·스킨)을 바꿀 때:
   a. propose_change 에 바꿀 것 전부를 한 번에 보낸다(이름으로 적는다, 아래 형식).
   b. lit이 검사(빠진 연결, 지우면 깨지는 것, 같은 이름, 빈 위젯)하고 규칙은 사용자 실제 항목에 시험해 본 결과를 돌려준다.
      errors 가 있으면 고쳐서 다시 propose_change. warnings 는 사용자에게 알린다.
   c. diff · warnings · simulation 을 사용자에게 짧게 보여 주고 OK를 받는다.
   d. OK면 apply_change(change). 사용자는 lit 메뉴 → 변경 내역에서도 보고 적용·되돌리기를 할 수 있다.
   e. 마음에 안 들면 undo_change(change).
5. 이름·문구는 사용자가 말한 것만 쓴다. 지어내지 않는다. 설명용 예시 항목을 넣지 않는다.

━ propose_change 형식 ━
{summary: "무엇을 왜 (사용자에게 보일 한 줄)",
 records: [
   {op:"create", kind:"property|database|lens|signal|rule", ref:"$이름표", body:{...}},
   {op:"update", id:"#rule:아침 알림", patch:{바꿀 칸만}},
   {op:"delete", id:"#lens:안 쓰는 모아보기"}],
 pages: [ {id:"#page:홈"} 처럼 그대로 둘 페이지는 id만 · 고칠 페이지는 id + 바꿀 칸(name, widgets 전체) · 새 페이지는 id:"$새페이지" ],
 removePages: ["페이지 이름"], skin: {accent:"#..", background:"#..", surface:"#..", ink:"#..", font, radius, card}}
- pages 는 보낸 순서대로 맨 앞에 놓이고, 보내지 않은 페이지는 뒤에 그대로 남는다(removePages 로만 지운다).
- 이름으로 가리키기(id 대신, 어디서든): "#prop:속성이름" "#db:DB이름" "#lens:이름" "#signal:이름" "#rule:이름" "#page:페이지이름" "#opt:속성이름/선택지이름". 같은 변경에서 만드는 것은 "$이름표"로 가리킨다. values 같은 객체의 키에도 쓸 수 있고 expr 안에서는 "{#prop:이름}".
- 새 select 속성의 선택지 id는 비워도 된다(lit이 붙인다).
- 예: 넘어온 횟수 세기
  records:[{op:"create",kind:"property",ref:"$n",body:{name:"넘어온 횟수",kind:"number",unit:"번"}},
   {op:"create",kind:"rule",body:{name:"어제 못 끝낸 일은 오늘로",on:{kind:"dayStart"},mode:"auto",
     source:{dbs:["#db:하루 일과"],where:[{role:"day",op:"is",value:"@yesterday"},{role:"done",op:"is",value:"@open"}]},
     do:[{do:"set",values:{"#prop:날짜":{today:true},"$n":{add:1}}}]}}]

━ 문법 (English canonical · 한국어) ━
- Property(속성): lit 전체에 하나뿐인 속성 사전. 종류 ${v2.PROPERTY_KINDS.join('·')}. 역할(role) ${v2.ROLES.join('·')}을 붙이면 lit이 뜻을 안다(day=어느 날, start/end=시간, done=달성, fixed=고정 일정). done 역할 select는 선택지마다 meaning done|open|skip.
- Database(DB) = 태그: "이 태그 항목이 보통 가지는 칸". body {name, icon, desc, properties:[속성], focus}. 항목은 DB 없이도, 여러 DB로도 있을 수 있다.
- Item(항목): values는 속성 id → 값. select 값은 선택지 id. relation 값은 항목 id 배열.
- Formula(계산 속성): diff(a−b, 시각이면 분) · rollup(via 연결, back=반대쪽, agg ${v2.AGGREGATES.join('|')}) · sameDay(같은 날 항목 모아 계산) · latest(지난번 값) · ifThen · expr("{속성} - {속성}").
- Lens(모아보기): 저장한 필터(dbs + where + sort). Cond: {prop|role, on:"value"|"db"|"text"|"id", op ${v2.OPS.join('|')}, value}. 특수 값 @today @yesterday @thisWeek @weekday @day @done @open @skip @none @carried.
  on:"id"는 항목 자체를 본다: value "@carried"=들고 온 그 항목, "@carried:<relation 속성 id>"=들고 온 항목이 그 연결에 담은 항목들(들고 온 게 없으면 보이는 날의 항목들이 담은 것). 예: 일정 항목의 연결 칸에 담은 것들만 다른 페이지에 보여 주기.
  agg ago = 마지막 항목 이후 며칠(0=오늘).
- Signal(상황): measure(dbs/lens/where + of + agg + period ${v2.PERIODS.join('|')}) op(lt|lte|gt|gte|is|isNot) compare({n} 또는 {signal}).
- Rule(규칙): on enter|change|signal|dayStart|time|open (signal이면 on.signal, time이면 on.at "HH:MM") → source/if → do set|create|createEach(하루 한 번 반복)|archive|notify|effect|openForm|goTo. mode auto|suggest. enabled.
  set/create 값: {set:값} {copy:속성} {now:true} {today:true} {link:true} {add:n}(그 항목의 지금 숫자 + n).
  effect 이름: confetti·celebrate(화면 전체 꽃가루) · sparkle·pop(항목에서 반짝) · glow·pulse·bounce·shake(항목 움직임).
  dayStart·time 규칙은 lit 서버 시계가 사용자 시간대에서 하루 한 번 돌린다(앱을 안 열어도). 그 notify는 알림을 켠 기기로 푸시된다.
  알림을 누르면 lit이 열리고 그 규칙의 openForm·goTo가 바로 실행된다 → "알림 → 누르면 기록지" = 같은 규칙에 notify + openForm.
  openForm {dbs, props, link, title, values:{속성: 값식}(저장할 때 함께 적음, now=저장한 순간), into:"new"|"open"}. into "open"은 그 DB에서 시작만 있고 끝이 빈 최근 항목(2일 안)을 채운다(없으면 새 항목). 칸이 점수/선택 하나뿐이면 누르는 순간 저장된다.
- 하위 항목: 같은 DB를 가리키는 relation 칸(many:false)에 상위 항목 id. 상위 진행률은 rollup(via 그 칸, back:true, agg doneRatio). 상위와 하위는 따로 체크하고 따로 미룬다. 하위 찾기: query_items({source:{where:[{prop:"<상위 칸 id>", op:"contains", value:"<상위 id>"}]}}).
- Screen: pages → widgets({title, w 1~4칸, style card|line|plain|filled, accent, folded, parts}) → parts(${v2.PART_KINDS.join('·')}).
  part: {kind, label, view:{source{lens,dbs,where}, period(''=모든 날|day=보이는 날|${v2.PERIODS.join('|')}), show[속성], edit[속성], chips, group, nest, sort, styles[{when, look ${v2.LOOKS.join('|')}, color}], limit}, write:{dbs, prop, values, into new|open}, props, agg, of, signal, show number|bar|ring|light|moon|heat, target, green, red, steps, text}.
  breakdown: view.group = select/multi, 또는 연결 너머의 select를 읽는 formula(rollup/latest의 of) — 그 선택지별로 나눔. show "heat"=타일(진할수록 많음; agg ago면 최근일수록 진함).
  tracker: view의 항목마다 한 줄, 최근 7일(period last30/month면 14일) 칸. of = 기록 항목이 그 줄을 가리키는 relation(예: createEach의 link). 그날 연결된 기록이 있으면 칠하고(달성 단계로 색), 연속 일수를 보인다.
  skin: {accent, background, surface, ink, font pretendard|plex|serif|hand, radius 0~24, card line|shadow|flat}. 위젯마다 style·accent.
  지금 페이지 내용 전체는 get_page 로 읽는다.
- Template: 예시로 조립해 둔 데이터. list_templates → install_template(사용자 OK 후).
주소: ${litUrl()}`;

const cell = v2.CellValue;
export function registerLitV2Tools(tool: Tool) {
  tool('lit_guide', 'lit 사용 순서·변경 제안 형식·문법. lit 도구를 쓰기 전에 꼭 한 번 읽는다.', {}, async () => guide());

  tool('get_workspace', '사용자가 정의한 구조 전체: 속성 사전·DB(태그)·모아보기·상황·규칙·페이지 요약, 오늘 날짜, 항목 수, 최근 메모, 적용 기다리는 변경 제안.', {}, async (_a, owner) => {
    const ws = await loadWorkspace(owner), ctx = await ctxOf(owner), screen = await getScreen(owner);
    const b = screen.body as v2.ScreenBody;
    return {url: litUrl(), today: ctx.today, items: ws.items.size,
      properties: [...ws.properties.values()].map(p => ({id: p.id, ...p.body})),
      databases: [...ws.databases.values()].map(d => ({id: d.id, ...d.body, count: [...ws.items.values()].filter(x => x.body.dbs.includes(d.id)).length})),
      lenses: [...ws.lenses.values()].map(l => ({id: l.id, ...l.body})), signals: [...ws.signals.values()].map(s => ({id: s.id, ...s.body, now: evalSignal(ws, s.id, ctx)})),
      rules: [...ws.rules.values()].map(r => ({id: r.id, ...r.body})),
      pages: b.pages.map(p => ({id: p.id, name: p.name, widgets: p.widgets.map(w => ({id: w.id, title: w.title, w: w.w, parts: w.parts.map(x => x.kind)}))})), installed: Object.keys(b.installed),
      recentNotes: await recall(owner, {limit: 8}), pendingChanges: (await listChanges(owner, 10)).filter(c => c.status === 'proposed').map(c => ({id: c.id, summary: c.summary}))};
  });

  tool('get_page', '페이지 하나의 전체 내용(위젯·부품·보기 설정). 페이지를 고치는 제안을 쓰기 전에 읽는다. page: 페이지 id 또는 이름.', {page: z.string()}, async ({page}, owner) => {
    const b = (await getScreen(owner)).body as v2.ScreenBody, ws = await loadWorkspace(owner);
    const p = b.pages.find(x => x.id === page) ?? b.pages.find(x => x.name === page);
    if (!p) throw new WorkspaceError(404, `없는 페이지: ${page}`);
    const names: Record<string, string> = {};
    for (const r of [...ws.properties.values(), ...ws.databases.values(), ...ws.lenses.values(), ...ws.signals.values()]) if (JSON.stringify(p).includes(r.id)) names[r.id] = `${r.kind}:${(r.body as {name: string}).name}`;
    return {page: p, names, skin: b.skin};
  });

  tool('propose_change', '구조·디자인 변경을 제안한다(속성·DB·모아보기·상황·규칙·페이지·스킨). 이름으로 적은 변경 전부를 한 번에 보내면 lit이 검사하고 규칙을 실제 항목에 시험한 결과(diff·errors·warnings·simulation)와 change id를 돌려준다. 형식은 lit_guide. errors 가 없을 때만 apply_change 할 수 있다.',
    {summary: z.string(), records: z.array(z.record(z.unknown())).max(80).optional(), pages: z.array(z.record(z.unknown())).max(20).optional(), removePages: z.array(z.string()).max(20).optional(), skin: z.record(z.unknown()).optional(), agent: z.string().max(60).optional()},
    async ({agent, ...change}, owner) => {
      const out = await proposeChange(owner, change, agent ?? '');
      return {...out, next: out.ok ? '사용자에게 diff·warnings·simulation 을 보여 주고 OK를 받으면 apply_change({change}).' : 'errors 를 고쳐서 propose_change 를 다시 부른다.'};
    });
  tool('apply_change', '검사를 통과한 변경 제안을 적용한다. 반드시 사용자가 그 제안을 보고 OK한 뒤에 부른다. 한 번에 적용되고, 바꾸기 전 상태를 기억한다.', {change: z.string()}, async ({change}, owner) => applyChange(owner, change));
  tool('undo_change', '적용한 변경을 되돌린다. 그 뒤에 같은 것을 또 고쳤으면 거절하고, force:true 면 그 수정까지 되돌린다(사용자 확인 후).', {change: z.string(), force: z.boolean().optional()}, async ({change, force}, owner) => undoChange(owner, change, force ?? false));
  tool('list_changes', '최근 변경 제안과 적용·되돌림 내역.', {limit: z.number().int().min(1).max(100).optional()}, async ({limit}, owner) => ({changes: await listChanges(owner, limit ?? 20)}));

  tool('remember', '다른 대화에서 알게 된 사용자의 상황을 lit에 메모로 남긴다: 무엇을 어디까지 했는지(progress), 사실(fact), 선호(preference), 계획(plan). 다음에 lit을 고치는 에이전트가 recall 로 읽고 일정·구조를 맞춘다. 사용자가 한 말에 근거한 것만 남긴다.',
    {text: z.string(), topic: z.string().max(60).optional(), kind: z.enum(NOTE_KINDS).optional(), source: z.string().max(60).optional()},
    async (n, owner) => remember(owner, n));
  tool('recall', '사용자 메모 읽기(최근 것부터). topic·kind·search 로 좁힌다. lit을 고치기 전에 읽는다.',
    {topic: z.string().optional(), kind: z.enum(NOTE_KINDS).optional(), search: z.string().optional(), limit: z.number().int().min(1).max(200).optional()},
    async (o, owner) => ({notes: await recall(owner, o), topics: await noteTopics(owner)}));
  tool('forget', '메모 하나를 지운다(사용자가 원할 때).', {id: z.string()}, async ({id}, owner) => forget(owner, id));

  tool('query_items', '항목 읽기(계산 속성 포함). source: {lens?, dbs?, where?}; period(today|yesterday|week|last7|month|last30|all) 또는 from/to(YYYY-MM-DD).',
    {source: z.record(z.unknown()).optional(), period: z.enum(v2.PERIODS).optional(), from: z.string().optional(), to: z.string().optional(), limit: z.number().int().min(1).max(500).optional()},
    async ({source, period, from, to, limit}, owner) => {
      const ws = await loadWorkspace(owner), ctx = await ctxOf(owner);
      const [a, b] = period ? periodRange(period, ctx.today) : [from ?? '0000-01-01', to ?? '9999-12-31'];
      const all = query(ws, v2.Source.parse(source ?? {}) as SourceLike, ctx).map(x => itemView(ws, x, ctx)).filter(v => v.day >= a && v.day <= b);
      return {total: all.length, items: all.slice(0, limit ?? 100)};
    });
  tool('save_items', '항목 여러 개를 만들거나 고친다. items: [{id?, dbs?, text?, values?: {속성id: 값}, archived?}]. 고칠 때 values는 합쳐진다(null이면 지움). 규칙이 서버에서 돈다.',
    {items: z.array(z.object({id: z.string().optional(), dbs: z.array(z.string()).optional(), text: z.string().optional(), values: z.record(cell).optional(), archived: z.boolean().optional()})).min(1).max(100)},
    async ({items}, owner) => {
      const out = [];
      for (const it of items) {
        const ws = await loadWorkspace(owner), prior = it.id ? ws.items.get(it.id) : undefined;
        if (it.id && !prior) throw new WorkspaceError(404, `No item ${it.id}`);
        const values = {...(prior?.body.values ?? {})};
        for (const [k, val] of Object.entries(it.values ?? {})) { if (val === null) delete values[k]; else values[k] = val; }
        const body = {...(prior?.body ?? {}), ...(it.dbs ? {dbs: it.dbs} : {}), ...(it.text !== undefined ? {text: it.text} : {}), ...(it.archived !== undefined ? {archived: it.archived} : {}), values};
        const r = await saveV2(owner, it.id ?? null, {kind: 'item', body}, {ws});
        out.push({id: r.record.id, effects: r.effects, rulesRan: r.ran});
      }
      return {saved: out};
    });
  tool('delete_items', '항목(일정·할 일·기록)을 지운다(이력은 남는다). 지우기 전에 사용자에게 확인한다. 구조는 propose_change 의 delete 로.', {ids: z.array(z.string()).min(1).max(100)}, async ({ids}, owner) => {
    const ws = await loadWorkspace(owner);
    const bad = ids.filter(id => !ws.items.has(id));
    if (bad.length) throw new WorkspaceError(400, `항목이 아니거나 없어요: ${bad.join(', ')} (구조는 propose_change 로 지운다)`);
    for (const id of ids) await deleteRecord(owner, id);
    return {deleted: ids.length};
  });
  tool('preview_rule', '저장한 규칙이 지금 어떤 항목을 어떻게 바꿀지 (켜기 전에 보여 준다).', {id: z.string()}, async ({id}, owner) => ({plans: await previewRule(owner, id)}));
  tool('suggestions', '"제안만" 규칙들이 지금 바꾸고 싶은 것. accept 로 하나씩 적용.', {accept: z.object({rule: z.string(), item: z.string()}).optional()}, async ({accept}, owner) => accept ? acceptSuggestion(owner, accept.rule, accept.item) : {plans: await listSuggestions(owner)});
  tool('tidy', '정리 도우미: 비슷한 이름의 속성, 안 쓰는 속성, 태그 없는 항목, 항목 없는 DB. merge 를 주면 속성을 합친다(값·필터·규칙·계산이 따라감).',
    {merge: z.object({from: z.string(), into: z.string()}).optional()}, async ({merge}, owner) => merge ? mergeProperties(owner, merge.from, merge.into) : tidyReport(await loadWorkspace(owner)));
  tool('list_templates', '설치할 수 있는 예시 템플릿(데이터)과 설치 여부.', {}, async (_a, owner) => {
    const installed = ((await getScreen(owner)).body as v2.ScreenBody).installed;
    return templateIndex().map(t => ({...t, installed: !!installed[t.id]}));
  });
  tool('install_template', '템플릿을 설치한다(필요한 템플릿을 먼저 설치). id 는 list_templates 의 id. 설치하면 사용자 것으로 복사된다. 사용자의 OK를 받고 부른다.', {id: z.string()}, async ({id}, owner) => {
    const index = templateIndex(), d = templatesDir();
    if (!d) throw new WorkspaceError(503, 'Templates are not available on this server.');
    const done: string[] = [];
    const run = async (tid: string, chain: string[]): Promise<void> => {
      const t = index.find(x => x.id === tid);
      if (!t) throw new WorkspaceError(404, `Unknown template ${tid}`);
      const installed = ((await getScreen(owner)).body as v2.ScreenBody).installed;
      if (installed[tid]) return;
      for (const r of t.requires) if (!chain.includes(r)) await run(r, [...chain, tid]);
      await installTemplate(owner, JSON.parse(readFileSync(path.join(d, t.file), 'utf8')));
      done.push(t.name);
    };
    await run(id, []);
    return {installed: done, url: litUrl()};
  });
  tool('set_timezone', '시간대와 하루 경계(기본 04:00)를 정한다.', {tz: z.string(), dayBoundary: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).optional()}, async ({tz, dayBoundary}, owner) => putSettings(owner, {tz, dayBoundary: dayBoundary ?? (await getSettings(owner)).dayBoundary}));
}
export const _templatesForTest = () => readdirSync(templatesDir() ?? '.');
