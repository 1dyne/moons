# lit 하네스 — 어떤 에이전트든 lit 구조를 고치는 길 (2026-12-04)

## 왜
lit은 사용자가 lit 문법으로 구조·디자인까지 바꾸는 자동화 생활 관리 앱이다. 바꾸는 손은 사용자가 대화하는 에이전트(Claude, GPT, CLI …)다.
예전 커넥터는 속성·규칙·페이지를 하나씩 저장하는 잘게 쪼갠 도구뿐이라, 에이전트가 id를 엮고 순서를 지키고 영향을 확인하는 일을 스스로 해야 했다.
그래서 일정 추가는 했지만 구조 변경은 자주 실패했다. 하네스는 그 일을 lit 서버가 맡는다. 에이전트는 "무엇을 바꿀지"만 보낸다.

## 흐름
1. `recall` · `get_workspace` — 다른 대화에서 남긴 메모와 지금 구조를 읽는다.
2. `propose_change` — 바꿀 것 전부를 한 번에, **이름으로** 적어 보낸다(`#prop:이름` `#db:` `#lens:` `#signal:` `#rule:` `#page:` `#opt:속성/선택지`, 같은 변경에서 만드는 것은 `$ref`).
3. lit이 이름을 id로 풀고 검사한다.
   - errors(적용 불가): 없는 이름, 이름이 같은 것 여럿, 스키마 위반, 지우려는 것을 다른 규칙·화면이 쓰고 있음, 없는 기록을 가리킴, 규칙의 빠진 상황·시간
   - warnings: 이미 있는 이름으로 새로 만들기, 빈 위젯, 대상이 빈 규칙, 30개 넘게 바꾸는 규칙
   - simulation: 새로 만들거나 고친 규칙을 사용자의 **실제 항목**에 시험해 본 결과
   - diff: 사용자에게 보여 줄 바뀌는 것 목록
4. 사용자가 OK → `apply_change`. 검사를 통과한 제안만, 제안 뒤에 대상이 바뀌지 않았을 때만, 하루 안에만 적용된다. 한 번에 적용하고 바꾸기 전 상태를 기억한다(중간에 실패하면 되돌린다).
5. `undo_change` — 바꾸기 전으로. 그 뒤에 같은 것을 또 고쳤으면 `force` 없이는 거절한다.

사용자는 lit 메뉴 → **변경 내역**에서 기다리는 제안을 적용·버리고, 적용된 것을 되돌리고, AI 메모를 본다.

## 강제되는 것
- 커넥터에는 구조를 직접 저장하는 도구가 없다(`save_property` · `save_database` · `save_lens` · `save_signal` · `save_rule` · `save_pages` 없앰). 구조는 제안 → 검사 → 적용으로만 바뀐다.
- `delete_items`는 항목만 지운다.
- 항목(일정·할 일·기록)은 지금처럼 바로 쓴다.

## 중립
하네스는 문법만 검사한다. 무엇을 위한 구조인지 모른다(V2_DESIGN 원칙). 이름·문구는 에이전트가 사용자에게서 받은 것이다.

## AI 메모 (moons 대신, 임시)
`lit_notes`: kind(progress·fact·preference·plan·other) · topic · text · source · 시각. MOONS 기록과 같은 모양이라 MOONS가 이 역할을 다시 맡으면 옮긴다.

## 나중에
lit 안의 에이전트(API 키 또는 CLI)를 둘 때도 이 하네스를 쓴다. 매일 아침 자동 조정 같은 일은 그 에이전트가 같은 `propose_change`로 제안하고, 사용자가 변경 내역에서 확인한다.

## 코드
- `artifacts/api-server/src/life/harness.ts` — 풀기·검사·시험·제안·적용·되돌리기 (`lit_changes`)
- `artifacts/api-server/src/life/notes.ts` — AI 메모 (`lit_notes`)
- `artifacts/api-server/src/life/mcp-v2.ts` — 커넥터 도구와 안내
- `artifacts/api-server/src/life/v2router.ts` — `/changes` · `/notes`
- `artifacts/lit/src/Changes.tsx` — 변경 내역 화면
- 시험: `src/life/mcp-v2.integration.ts`
