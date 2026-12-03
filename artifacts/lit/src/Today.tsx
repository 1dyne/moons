import {useEffect, useMemo, useRef, useState} from 'react';
import {addDays, v2} from '@workspace/life-contract';
import {doneMeaning, evalSignal, itemDay, title, type Item, type Prop, type Workspace} from '@workspace/lit-core';
import {useLit} from './store.tsx';
import {newItemBody, roleProp} from './model.ts';
import {ItemSheet} from './Item.tsx';
import {clock} from './ui.tsx';
import {Reminders} from './Reminders.tsx';

// 홈 (Today): the planner's own front page. Whatever pages the user builds, the app opens here, on today's date —
// today's list, what came over from yesterday, how the day is going. A new day resets by itself: unfinished items
// from the last couple of days move to today (counted, so a task that keeps sliding gets noticed); older ones wait
// in one card to be let go or brought back in a tap.

const CARRY_NAME = '넘어온 횟수';
const AUTO_DAYS = 2; // yesterday and the day before come over by themselves; older ones wait in the tidy card
const TOO_MANY = 7;
const DOW = '일월화수목금토';

type Day = {db: string; dayP: Prop; doneP: Prop; fixedP?: Prop; startP?: Prop; carryP?: Prop; routineP?: Prop};

/** The database the day is planned in: the focus one, else the first with a day and a done property. */
export function dayModel(ws: Workspace): Day | null {
  const dbs = [...ws.databases.values()];
  const pick = dbs.find(d => d.body.focus && roleProp(ws, 'day', [d.id]) && roleProp(ws, 'done', [d.id])) ?? dbs.find(d => roleProp(ws, 'day', [d.id]) && roleProp(ws, 'done', [d.id]));
  if (!pick) return null;
  const props = [...ws.properties.values()];
  const routineDb = dbs.find(d => d.body.from?.ref === '$routines')?.id;
  return {
    db: pick.id, dayP: roleProp(ws, 'day', [pick.id])!, doneP: roleProp(ws, 'done', [pick.id])!,
    fixedP: roleProp(ws, 'fixed', [pick.id]), startP: roleProp(ws, 'start', [pick.id]),
    carryP: props.find(p => p.body.name === CARRY_NAME && p.body.kind === 'number'),
    routineP: routineDb ? props.find(p => p.body.kind === 'relation' && p.body.relation?.db === routineDb) : undefined,
  };
}
const optionWith = (p: Prop, meaning: v2.Meaning) => p.body.kind === 'checkbox' ? (meaning === 'done') : p.body.options.find(o => o.meaning === meaning)?.id ?? null;
const skipOption = (p: Prop) => p.body.kind === 'checkbox' ? null : (p.body.options.find(o => o.meaning === 'skip' && /미룸|later/i.test(o.name + o.id)) ?? p.body.options.find(o => o.meaning === 'skip'))?.id ?? null;
const isRoutine = (m: Day, it: Item) => !!m.routineP && Array.isArray(it.body.values[m.routineP.id]) && (it.body.values[m.routineP.id] as unknown[]).length > 0;
const carried = (m: Day, it: Item) => m.carryP ? Number(it.body.values[m.carryP.id] ?? 0) || 0 : 0;
const dayItems = (ws: Workspace, m: Day) => [...ws.items.values()].filter(x => !x.body.archived && x.body.dbs.includes(m.db));

/** A new planner day: bring over what is unfinished from the last days. Once a day per device; moving is idempotent. */
export function useRollover() {
  const {ws, today, save, toast} = useLit();
  const busy = useRef(false);
  useEffect(() => {
    const m = dayModel(ws);
    if (!m || busy.current) return;
    let last = ''; try { last = localStorage.getItem('lit.rollover') ?? ''; } catch { /* */ }
    if (last === today) return;
    busy.current = true;
    void (async () => {
      try {
        const from = addDays(today, -AUTO_DAYS);
        const moving = dayItems(ws, m).filter(x => { const d = itemDay(ws, x); return d >= from && d < today && doneMeaning(ws, x) === 'open' && !isRoutine(m, x) && !(m.fixedP && x.body.values[m.fixedP.id] === true); });
        let carryId = m.carryP?.id;
        if (moving.length && !carryId) carryId = (await save('property', {name: CARRY_NAME, kind: 'number', unit: '번', desc: '하루가 지나 오늘로 넘어온 횟수 (홈이 셉니다)'}))?.id;
        for (const it of moving) {
          const n = carryId ? Number(it.body.values[carryId] ?? 0) || 0 : 0;
          await save('item', {...it.body, values: {...it.body.values, [m.dayP.id]: today, ...(carryId ? {[carryId]: n + 1} : {})}}, it.id);
        }
        try { localStorage.setItem('lit.rollover', today); } catch { /* */ }
        if (moving.length) toast(`🌙 새 하루 · 못 끝낸 ${moving.length}개를 오늘로 가져왔어요`);
      } finally { busy.current = false; }
    })();
  }, [today, ws.databases.size > 0]); // eslint-disable-line react-hooks/exhaustive-deps
}

/** The moon fills as the day gets done. */
function DayMoon({pct, size = 108}: {pct: number; size?: number}) {
  const full = pct >= 100;
  return <svg className={`day-moon ${full ? 'full' : ''}`} width={size} height={size} viewBox="0 0 100 100" aria-label={`오늘 ${Math.round(pct)}%`}>
    <defs><clipPath id="dm-clip"><circle cx="50" cy="50" r="44" /></clipPath></defs>
    <circle cx="50" cy="50" r="44" fill="var(--moon-dark)" stroke="none" />
    <g clipPath="url(#dm-clip)"><rect className="dm-fill" x="0" y={100 - pct} width="100" height="100" fill="#f2c230" /></g>
    <circle cx="50" cy="50" r="44" fill="none" stroke="#d6a412" strokeOpacity=".35" strokeWidth="2" />
    <g fill="#111" className="dm-eyes">{full ? <><path d="M36 48q5-6 10 0" stroke="#111" strokeWidth="2.6" fill="none" strokeLinecap="round" /><path d="M56 45q5-6 10 0" stroke="#111" strokeWidth="2.6" fill="none" strokeLinecap="round" /></> : <><circle cx="41" cy="48" r="3" /><circle cx="61" cy="45" r="3" /></>}</g>
  </svg>;
}

function Burst({at}: {at: number}) {
  // A small spray of moon dust from the check (one per tap; CSS does the motion).
  return <span className="burst" key={at} aria-hidden="true">{Array.from({length: 8}, (_, i) => <i key={i} style={{'--a': `${i * 45}deg`} as React.CSSProperties} />)}</span>;
}
function Confetti() {
  const bits = useMemo(() => Array.from({length: 40}, (_, i) => ({l: Math.random() * 100, d: Math.random() * .6, c: ['#f2c230', '#3a66b8', '#4f9d5d', '#c4689a', '#e8833a'][i % 5], r: Math.random() * 360})), []);
  return <div className="confetti" aria-hidden="true">{bits.map((b, i) => <i key={i} style={{left: `${b.l}%`, animationDelay: `${b.d}s`, background: b.c, transform: `rotate(${b.r}deg)`}} />)}</div>;
}

const greet = (h: number) => h < 5 ? '아직 깨어 있네요' : h < 11 ? '좋은 아침이에요' : h < 17 ? '오후도 힘내요' : h < 21 ? '저녁이에요' : '오늘 하루 수고했어요';
const ratioOf = (ws: Workspace, list: Item[]) => { const counted = list.filter(x => doneMeaning(ws, x) !== 'skip'); return counted.length ? counted.filter(x => doneMeaning(ws, x) === 'done').length / counted.length : null; };

export function TodayHome({openPages}: {openPages: () => void}) {
  const {ws, ctx, today, save, setValues, toast} = useLit();
  const m = dayModel(ws);
  const [text, setText] = useState(''), [opened, setOpened] = useState<string | null>(null), [menu, setMenu] = useState<string | null>(null);
  const [bursts, setBursts] = useState<Record<string, number>>({}), [party, setParty] = useState(false), [showAllOld, setShowAllOld] = useState(false);
  const all = m ? dayItems(ws, m) : [];
  const todays = all.filter(x => itemDay(ws, x) === today);
  const open = todays.filter(x => doneMeaning(ws, x) === 'open'), done = todays.filter(x => doneMeaning(ws, x) === 'done');
  const counted = open.length + done.length, pct = counted ? done.length / counted * 100 : 0;
  const old = m ? all.filter(x => itemDay(ws, x) < today && doneMeaning(ws, x) === 'open').sort((a, b) => itemDay(ws, b).localeCompare(itemDay(ws, a))) : [];
  // Feedback: how the last two weeks went, and the run of days with at least one thing done.
  const byDay = useMemo(() => { const g = new Map<string, Item[]>(); for (const x of all) { const d = itemDay(ws, x); g.set(d, [...(g.get(d) ?? []), x]); } return g; }, [all, ws]);
  const strip = Array.from({length: 14}, (_, i) => addDays(today, i - 13)).map(d => ({d, r: ratioOf(ws, byDay.get(d) ?? []), n: (byDay.get(d) ?? []).filter(x => doneMeaning(ws, x) === 'done').length}));
  let streak = 0; for (let d = done.length ? today : addDays(today, -1); (byDay.get(d) ?? []).some(x => doneMeaning(ws, x) === 'done'); d = addDays(d, -1)) streak++;
  const prevAll = useRef<number | null>(null);
  useEffect(() => {
    if (prevAll.current !== null && prevAll.current < 100 && pct >= 100 && counted > 0) { setParty(true); navigator.vibrate?.([20, 60, 20, 60, 40]); setTimeout(() => setParty(false), 3200); }
    prevAll.current = pct;
  }, [pct, counted]);

  if (!m) return <div className="today"><p className="muted">하루 일과를 적을 DB가 아직 없어요. 메뉴 → 템플릿에서 ‘하루 일과’를 받아 주세요.</p></div>;
  const now = ctx.now, [, mo, da] = today.split('-').map(Number), dow = DOW[new Date(`${today}T00:00:00Z`).getUTCDay()];
  const isFixed = (x: Item) => !!m.fixedP && x.body.values[m.fixedP.id] === true;
  const startOf = (x: Item) => { const v = m.startP ? x.body.values[m.startP.id] : null; return typeof v === 'string' ? v : ''; };
  const sorted = [...todays].sort((a, b) => {
    const da = doneMeaning(ws, a) === 'open' ? 0 : 1, db = doneMeaning(ws, b) === 'open' ? 0 : 1; if (da !== db) return da - db;
    const sa = startOf(a), sb = startOf(b); if (sa && sb) return sa.localeCompare(sb); if (sa !== sb) return sa ? -1 : 1;
    return (a.body.order ?? 1e9) - (b.body.order ?? 1e9) || a.createdAt.localeCompare(b.createdAt);
  });
  const toggle = (x: Item) => {
    const wasDone = doneMeaning(ws, x) === 'done';
    const v = optionWith(m.doneP, wasDone ? 'open' : 'done');
    if (v === null) return;
    if (!wasDone) { setBursts(b => ({...b, [x.id]: Date.now()})); navigator.vibrate?.(12); }
    void setValues(x, {[m.doneP.id]: v});
  };
  const moveTo = (x: Item, day: string, carry = false) => void setValues(x, {[m.dayP.id]: day, ...(carry && m.carryP ? {[m.carryP.id]: carried(m, x) + 1} : {})});
  const letGo = (x: Item) => { const s = skipOption(m.doneP); if (s) void setValues(x, {[m.doneP.id]: s}); else void save('item', {...x.body, archived: true}, x.id); };
  const add = async () => { const t = text.trim(); if (!t) return; setText(''); await save('item', newItemBody(ws, [m.db], t, today)); };
  const extra = open.filter(x => !isFixed(x)).slice(5);
  const rewards = [...ws.databases.values()].find(d => /보상/.test(d.body.name));
  const rewardItems = rewards ? [...ws.items.values()].filter(x => !x.body.archived && x.body.dbs.includes(rewards.id)) : [];
  const rewardState = rewards ? [...ws.properties.values()].find(p => p.body.kind === 'select' && rewards.body.properties.includes(p.id) && p.body.role === 'done') : undefined;
  const pickP = rewards ? [...ws.properties.values()].find(p => p.body.kind === 'checkbox' && rewards.body.properties.includes(p.id)) : undefined;
  const unlockSig = [...ws.signals.values()].find(s => /해금/.test(s.body.name));
  const unlock = unlockSig ? evalSignal(ws, unlockSig.id, ctx) : null;
  const pickedToday = rewardState ? rewardItems.find(x => x.body.values[rewardState.id] === 'pick') : undefined;
  const h = now.getHours();

  return <div className="today">
    {party && <Confetti />}
    <section className={`hero ${pct >= 100 && counted ? 'all-done' : ''}`}>
      <div className="hero-text">
        <p className="hero-greet">{greet(h)}</p>
        <h1 className="hero-date">{mo}월 {da}일 <span>{dow}요일</span></h1>
        <p className="hero-line">{!counted ? '오늘 할 일을 적어 볼까요?' : pct >= 100 ? '오늘의 달이 꽉 찼어요 🌕' : `${counted}개 중 ${done.length}개 끝 · 달이 ${Math.round(pct)}% 찼어요`}</p>
        <div className="hero-stats">
          <span className={`stat ${streak >= 3 ? 'hot' : ''}`}>🔥 {streak}일 연속</span>
          {old.length > 0 && <button className="stat warn" onClick={() => document.getElementById('old-card')?.scrollIntoView({behavior: 'smooth'})}>지난 일 {old.length}</button>}
        </div>
      </div>
      <DayMoon pct={pct} />
    </section>

    <section className="strip" aria-label="최근 14일">
      {strip.map(s => <span key={s.d} className={`strip-day ${s.d === today ? 'is-today' : ''}`} title={`${s.d} · ${s.n}개 끝${s.r !== null ? ` · ${Math.round(s.r * 100)}%` : ''}`}>
        <i style={{'--r': s.r ?? 0, opacity: s.r === null ? .25 : 1} as React.CSSProperties} /><small>{s.d === today ? '오늘' : DOW[new Date(`${s.d}T00:00:00Z`).getUTCDay()]}</small>
      </span>)}
    </section>

    <section className="card today-list">
      <form className="today-add" onSubmit={e => { e.preventDefault(); void add(); }}><input value={text} onChange={e => setText(e.target.value)} placeholder="+ 오늘 할 일" aria-label="오늘 할 일 추가" /></form>
      <ul>{sorted.map(x => {
        const meaning = doneMeaning(ws, x), c = carried(m, x), st = startOf(x);
        return <li key={x.id} className={`t-row ${meaning === 'done' ? 'done' : ''} ${meaning === 'skip' ? 'skip' : ''} ${isFixed(x) ? 'fixed' : ''}`}>
          <button className={`t-check ${meaning === 'done' ? 'on' : ''}`} onClick={() => toggle(x)} aria-label={meaning === 'done' ? '끝낸 걸 되돌리기' : '끝냈어요'}>
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5" /></svg>
            {bursts[x.id] && <Burst at={bursts[x.id]!} />}
          </button>
          <button className="t-title" onClick={() => setOpened(x.id)}>
            {st && <span className="t-time">{clock(st)}</span>}{title(ws, x) || '(이름 없음)'}
            {c > 0 && meaning === 'open' && <span className={`t-carry ${c >= 3 ? 'stale' : ''}`}>{c >= 3 ? `${c}번째 미룸` : `↪ ${c}일째`}</span>}
          </button>
          <button className="t-more" onClick={() => setMenu(menu === x.id ? null : x.id)} aria-label="더 보기">⋯</button>
          {menu === x.id && <div className="t-menu">
            {c >= 3 && <p className="small">벌써 {c}번 넘어왔어요. 더 작게 쪼개거나, 오늘은 놓아줘도 괜찮아요.</p>}
            <div className="row wrap">
              <button className="small" onClick={() => { moveTo(x, addDays(today, 1)); setMenu(null); }}>내일로</button>
              <button className="small" onClick={() => { letGo(x); setMenu(null); }}>놓아주기</button>
              {m.doneP.body.kind === 'select' && m.doneP.body.options.map(o => <button key={o.id} className={`small chip c-${o.color} ${x.body.values[m.doneP.id] === o.id ? 'on' : ''}`} onClick={() => { void setValues(x, {[m.doneP.id]: o.id}); setMenu(null); }}>{o.name}</button>)}
            </div>
          </div>}
        </li>;
      })}</ul>
      {!todays.length && <p className="muted small empty">아직 비어 있어요. 딱 세 개만 적어 보세요.</p>}
    </section>

    {extra.length > 0 && open.filter(x => !isFixed(x)).length > TOO_MANY && <section className="card nudge">
      <p><b>오늘 할 일이 {open.length}개예요.</b> 다 못 해도 괜찮아요 — 위에서 5개만 남기고 나머지 {extra.length}개는 내일로 보낼까요?</p>
      <button className="primary small" onClick={() => { for (const x of extra) moveTo(x, addDays(today, 1)); toast(`${extra.length}개를 내일로 보냈어요`); }}>나머지 {extra.length}개 내일로</button>
    </section>}

    {rewards && rewardItems.length > 0 && rewardState && <section className={`card reward ${unlock?.met && !pickedToday ? 'open' : ''}`}>
      <h3>🎁 {rewards.body.name}</h3>
      {pickedToday ? <p>오늘의 보상: <b>{title(ws, pickedToday)}</b> ✨</p>
        : unlock?.met && counted > 0 ? <><p>필수를 다 끝냈어요! 하나 골라서 꺼내요.</p>
          <div className="row wrap">{rewardItems.filter(x => x.body.values[rewardState.id] !== 'clear').map(x => <button key={x.id} className="small" onClick={() => { if (pickP) void setValues(x, {[rewardState.id]: 'open', [pickP.id]: true}); }}>{title(ws, x)}</button>)}</div></>
        : <p className="muted">{typeof unlock?.value === 'number' && unlock.value > 0 ? `필수 ${unlock.value}개만 더 끝내면 상자가 열려요` : '오늘 필수 일을 정하고 다 끝내면 상자가 열려요'} · 🔒 {rewardItems.length}개 대기 중</p>}
    </section>}

    {old.length > 0 && <section className="card old" id="old-card">
      <h3>지난 일 {old.length}개가 남아 있어요</h3>
      <p className="muted small">오래된 건 붙잡지 않아도 돼요. 필요한 것만 오늘로 가져오고 나머지는 놓아주세요.</p>
      <ul>{(showAllOld ? old : old.slice(0, 6)).map(x => <li key={x.id} className="old-row">
        <span className="old-day">{itemDay(ws, x).slice(5).replace('-', '/')}</span><span className="old-title">{title(ws, x)}</span>
        <button className="small" onClick={() => moveTo(x, today, true)}>오늘로</button>
        <button className="small ghost" onClick={() => letGo(x)}>놓아주기</button>
      </li>)}</ul>
      <div className="row wrap">
        {old.length > 6 && <button className="small ghost" onClick={() => setShowAllOld(!showAllOld)}>{showAllOld ? '접기' : `${old.length - 6}개 더 보기`}</button>}
        <button className="small" onClick={() => { if (confirm(`지난 일 ${old.length}개를 모두 놓아줄까요? 기록은 남아요.`)) { for (const x of old) letGo(x); toast('지난 일을 정리했어요. 가벼워졌죠?'); } }}>전부 놓아주기</button>
      </div>
    </section>}

    {(h >= 20 || h < 4) && counted > 0 && <section className="card wrapup">
      <h3>🌙 오늘 마무리</h3>
      <p>{done.length}개를 끝냈어요{done.length ? ` — ${done.slice(0, 3).map(x => title(ws, x)).join(', ')}${done.length > 3 ? ' 외' : ''}` : ''}.</p>
      {open.length > 0 && <p className="muted small">남은 {open.length}개는 내일 아침 저절로 넘어가요. 지금 할 일은 없어요.</p>}
    </section>}

    <Reminders />

    <p className="center-link"><button className="link small muted" onClick={openPages}>내가 만든 페이지 보기 →</button></p>
    {opened && <ItemSheet id={opened} onClose={() => setOpened(null)} />}
  </div>;
}
