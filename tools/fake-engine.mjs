#!/usr/bin/env node
// 가짜 엔진 — 하네스 테스트용. 실제 CLI(claude / codex / gemini) 대신 같은 모양의 출력(stream-json)을 낸다. 토큰 0.
// worker.mjs 가 GB_FAKE_ENGINE=1 일 때 `node fake-engine.mjs <engine> <CLI 인자...>` 로 띄운다. 지시문은 stdin.
//
// 지시문 안의 표시로 행동을 바꾼다 (사장님 지시 문장에 넣으면 분배·작업 지시까지 따라간다):
//   [[slow:밀리초]]          응답 전에 기다린다 (취소·시간 초과 시험)
//   [[fail]]                  실패로 끝난다
//   [[write:파일이름]]        작업 폴더에 파일을 만든다 (읽기 전용이면 만들지 않는다)
//   [[plan:usagi,rakko]]      팀장 분배 결과를 이 직원들로 (기본: kongi)
//   [[badjson]]               보고서 JSON 대신 엉망인 글을 낸다
//   [[badonce]]               처음 한 번만 엉망, 이어서(resume) 다시 쓰면 정상
//   [[after:1:0]]             팀장 분배에서 1번 업무를 0번 다음으로 (순서)
//   [[subslow:밀리초]]        팀장 분배로 나간 업무들을 느리게 (순서·동시 작업 시험)
// GB_FAKE_LOG 가 있으면 호출마다 한 줄(JSON)을 남긴다: 엔진·종류·세션·이어가기·읽기 전용·모델·강도·지시문
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const [engine, ...args] = process.argv.slice(2);
// prospero 는 지시를 마지막 인자로 받는다 (나머지는 stdin)
const stdinText = fs.readFileSync(0, 'utf8');
const prompt = engine === 'prospero' ? String(process.argv.at(-1)) : stdinText;
const val = (f) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : null; };
const marks = {};
// '최근 사장님 지시와 결과' 맥락 안의 표시는 무시한다 (예전 지시의 표시가 다시 실행되지 않게)
const scan = prompt.replace(/최근 사장님 지시와 결과[\s\S]*?(?:맥락으로 이해해\.|놓치지 마\.)/g, '');
for (const m of scan.matchAll(/\[\[(\w+)(?::([^\]]*))?\]\]/g)) (marks[m[1]] ||= []).push(m[2] ?? true);

let resumeId = null;
if (engine === 'claude' || engine === 'prospero') resumeId = val('--resume');
if (engine === 'codex' && args[1] === 'resume') resumeId = args[args.length - 2];
const sessionId = resumeId || (engine === 'claude' && val('--session-id')) || (engine === 'prospero' ? `20261101-000000-${randomUUID().slice(0, 4)}` : randomUUID());
const readOnly = engine === 'claude' ? val('--permission-mode') === 'default'
  : engine === 'codex' ? val('-s') === 'read-only' || args.includes('sandbox_mode=read-only')
  : engine === 'prospero' ? val('-r') === 'readonly'
  : val('--approval-mode') === 'plan';
const model = val('--model') || val('-m');
const schema = !!(val('--json-schema') || val('--output-schema'));
const effort = val('--effort') || (args.find((a) => /^model_reasoning_effort=/.test(a)) || '').split('=')[1] || null;

const kind = /회사 "Good Boy"의 정찰병이야/.test(prompt) ? 'scout'
  : /팀원에게 나눠 맡겨야/.test(prompt) ? 'plan'
  : /'회의 평상'에서 팀 회의 중/.test(prompt) ? 'meeting'
  : /보고서만 피드백대로 다시 써/.test(prompt) ? 'rewrite'
  : /네 전문성이 필요해서 물었어/.test(prompt) ? 'consult'
  : /질문했어 \(반려 아님\)|사장님 질문:/.test(prompt) ? 'answer'
  : 'work';

if (process.env.GB_FAKE_LOG) fs.appendFileSync(process.env.GB_FAKE_LOG, JSON.stringify({ at: Date.now(), pid: process.pid, engine, kind, schema, sessionId, resumeId, readOnly, model, effort, cwd: process.cwd(), prompt,
  // 도구 출력 상한을 받았는지 — Claude 환경 변수 · Codex -c tool_output_token_limit · Gemini 홈 settings.json
  // 붙은 MCP 서버 이름들 (회사 office + 역할별 바깥 도구)
  mcp: engine === 'claude' ? (() => { try { return Object.keys(JSON.parse(fs.readFileSync(val('--mcp-config'), 'utf8')).mcpServers); } catch { return []; } })()
    : engine === 'codex' ? args.map((x) => /^mcp_servers\.([\w-]+)\.command=/.exec(x)?.[1]).filter(Boolean)
    : engine === 'gemini' ? (() => { try { return Object.keys(JSON.parse(fs.readFileSync(path.join(process.env.GEMINI_CLI_HOME || '', '.gemini', 'settings.json'), 'utf8')).mcpServers || {}); } catch { return []; } })() : [],
  // 이른 압축 · Claude 하위 정찰 에이전트
  compact: engine === 'claude' ? val('--autocompact') : engine === 'codex' ? (args.find((x) => x.startsWith('model_auto_compact_token_limit=')) || '').split('=')[1] || null : null,
  subagent: engine === 'claude' ? !!val('--agents') && (val('--allowedTools') || '').split(',').includes('Agent') : false,
  cap: engine === 'claude' ? process.env.BASH_MAX_OUTPUT_LENGTH || null : engine === 'codex' ? (args.find((x) => x.startsWith('tool_output_token_limit=')) || '').split('=')[1] || null
    : engine === 'gemini' ? (() => { try { return JSON.parse(fs.readFileSync(path.join(process.env.GEMINI_CLI_HOME || '', '.gemini', 'settings.json'), 'utf8')).tools?.truncateToolOutputThreshold ?? null; } catch { return null; } })() : null,
  // 공유 기억(MCP)을 받았는지 — Claude --mcp-config · Codex -c mcp_servers.memory.* · Gemini 직원 전용 홈(GEMINI_CLI_HOME)
  memory: engine === 'claude' ? !!val('--mcp-config') && (val('--allowedTools') || '').includes('mcp__office__team_inbox') && (val('--allowedTools') || '').includes('mcp__office__memory_search')
    && (val('--allowedTools') || '').includes('mcp__office__team_ask') === !/네 전문성이 필요해서 물었어/.test(prompt)
    : engine === 'codex' ? args.some((a) => a.startsWith('mcp_servers.office.command='))
    : engine === 'gemini' ? (() => { try { return /"office"/.test(fs.readFileSync(path.join(process.env.GEMINI_CLI_HOME || '', '.gemini', 'settings.json'), 'utf8')); } catch { return false; } })(): false }) + '\n');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
if (marks.slow) await sleep(Number(marks.slow[0]) || 60000);

let text;
const reReview = prompt.includes('차 리뷰([');   // '다시 리뷰'(2차 이후)면 통과로
if (kind === 'plan' && marks.ask && !/사장님이 질문에 답한 내용/.test(prompt)) {
  text = JSON.stringify({ goal: '가짜 목표', ask: '무엇을 만들까요?', options: ['계산기', '달력'] });
} else if (kind === 'plan') {
  const who = String(marks.plan?.[0] || 'kongi').split(',').map((x) => x.trim()).filter(Boolean);
  // [[after:1:0]] = 1번 업무는 0번 다음 (여러 개 가능)
  const after = {}; for (const a of marks.after || []) { const [x, y] = String(a).split(':').map(Number); (after[x] ||= []).push(y); }
  text = JSON.stringify({ goal: '가짜 목표', summary: '가짜 계획이에요…', tasks: who.map((to, i) => ({ to, title: `가짜 업무 ${to}`,
    desc: `${to} 할 일 [[write:${to}.txt]]${marks.subslow ? ` [[slow:${marks.subslow[0]}]]` : ''}`, done_when: [`${to}.txt 가 있다`], after: after[i] || [] })) });
} else if (kind === 'meeting') {
  text = '가짜 의견: 이렇게 하면 될 것 같아요.';
} else if (kind === 'scout') {
  text = JSON.stringify({ files: [{ path: 'README.md', lines: '1-1', why: '가짜 정찰: 제목이 여기 있음' }], facts: ['가짜 사실: 테스트는 없음'], plan: ['README 고치기'], unsure: ['가짜 미확인'] });
} else if (kind === 'consult') {
  text = `가짜 상담 답: 결론은 A 로 하세요. (${engine})`;
} else if (kind === 'answer') {
  text = `가짜 답변: 결론은 괜찮아요.${resumeId ? ' (지난 세션 기억함)' : ''}`;
} else {
  const files = [];
  if (kind === 'work' && !readOnly) for (const f of marks.write || []) {
    const name = String(f); fs.writeFileSync(path.join(process.cwd(), name), `fake ${Date.now()}\n`); files.push({ path: name, what: '가짜 파일 작성' });
  }
  const bad = marks.badjson || (marks.badonce && !resumeId);
  text = bad ? '음 일단 이것저것 했어요 아마 될 거예요' : JSON.stringify({
    headline: `${resumeId ? '이어서 ' : ''}${kind === 'rewrite' ? '다시 쓴 ' : ''}가짜 보고`, status: 'done',
    did: ['가짜로 일했어요'], files, verify: ['가짜 확인'], answer: /뭐가 문제/.test(prompt) ? '가짜 답: 문제는 이거예요' : '',
    criteria: [{ item: '가짜 기준', met: true, evidence: '가짜 근거' }], decide: [{ q: 'A냐 B냐', options: ['A', 'B'], recommend: 'A', why: '싸서' }],
    commit: { safe: true, why: '이 업무 변경만' }, risks: [], next: ['가짜 다음 일'], learned: marks.learn ? [String(marks.learn[0])] : [],
    findings: /리뷰 모드/.test(prompt) && !reReview ? [{ priority: 'P1', title: '가짜 지적', file: 'usagi.txt', line: 1, why: '가짜 이유', fix: '가짜 수정' }, { priority: 'P3', title: '사소', file: '', line: 0, why: '', fix: '' }] : [],
    verdict: /리뷰 모드/.test(prompt) ? (reReview ? 'correct' : 'needs-fix') : '', greeting: '안녕하세요', closing: '끝!' });
}

const quota = !!marks.quota;
const fail = !!marks.fail || quota;
const failMsg = quota ? 'You have hit your usage limit. Upgrade or try again at Nov 4th, 2026 8:02 PM.' : 'fake failure';
const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');
if (engine === 'claude') {
  out({ type: 'system', subtype: 'init', session_id: sessionId });
  out({ type: 'assistant', session_id: sessionId, message: { content: [{ type: 'text', text }] } });
  out({ type: 'result', subtype: fail ? 'error' : 'success', is_error: fail, result: fail ? failMsg : text, session_id: sessionId,
    usage: { input_tokens: 200, cache_read_input_tokens: 800, cache_creation_input_tokens: 0, output_tokens: 100 } });
} else if (engine === 'prospero') {
  out({ sid: sessionId, seq: 1, ev: 'session', model, role: val('-r') || '' });
  out({ sid: sessionId, ev: 'assistant', blocks: [{ t: 'text', text: fail ? '' : text }], finish: 'stop', usage: { in: 900, out: 90, cached: 600 } });
  out({ sid: sessionId, ev: 'turn.end', why: fail ? 'error' : 'done', tokens: 990 });
} else if (engine === 'codex') {
  out({ type: 'thread.started', thread_id: sessionId });
  if (!fail) out({ type: 'item.completed', item: { type: 'agent_message', text } });
  else out({ type: 'turn.failed', error: { message: failMsg } });
  out({ type: 'turn.completed', usage: { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 100 } });
  const o = val('-o'); if (o && !fail) fs.writeFileSync(o, text);
} else {
  out({ type: 'init', session_id: sessionId, model });
  if (!fail) out({ type: 'message', role: 'assistant', content: text });
  out({ type: 'result', status: fail ? 'error' : 'success', stats: { total_tokens: 1100, tool_calls: 0 }, ...(fail ? { error: { message: failMsg } } : {}) });
}
if (fail && engine === 'prospero') process.stderr.write(failMsg + '\n');
process.exit(fail ? 1 : 0);
