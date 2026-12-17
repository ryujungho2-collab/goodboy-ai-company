#!/usr/bin/env node
// 회사 MCP 서버 (stdio) — Claude Code · Codex · Gemini CLI 직원이 같은 도구로 같은 회사를 쓴다.
//   공유 기억: memory_search · memory_add · memory_recent   (tools/memory.mjs)
//   사내 메신저: team_status · team_send · team_inbox · team_ask   (tools/team.mjs)
// 워커가 직원마다 붙여 준다. 누가·어느 프로젝트·어느 업무인지는 환경 변수로 받는다:
//   GB_AGENT(직원 id) · GB_PROJECT(프로젝트 id) · GB_TASK(업무 id) · GB_DATA(회사 폴더) · GB_CONSULT=1(상담 세션 — 다시 묻기 금지)
// 직접 붙이기(예: 사장님의 Claude Code 창): claude mcp add goodboy-office -- node <이 파일 경로>  (GB_AGENT 없이 = 사장님)
import readline from 'node:readline';
import { addMemory, searchMemory, recentMemory } from './memory.mjs';
import { sendMessage, inbox, teamStatus, ask, fmtMessages } from './team.mjs';
import { logEvent, nameOf } from './lib.mjs';
import { buildMap, mapText, findText } from './codemap.mjs';
import { detectChecks, runCheck } from './checks.mjs';

const AGENT = process.env.GB_AGENT || null, PROJECT = process.env.GB_PROJECT || null, TASK = process.env.GB_TASK || null;
const CONSULT = process.env.GB_CONSULT === '1';
const ROOT_DIR = process.env.GB_ROOT || null;   // 작업 폴더 (동시 작업이면 복사본)
const ME = AGENT || 'boss';
const fmt = (rows) => rows.length
  ? rows.map((m) => `#${m.id} ${m.text}  — ${m.agent ? nameOf(m.agent) : '사장님'}${m.project ? ` · ${m.project}` : ' · 회사 전체'} · ${m.at.slice(0, 10)}`).join('\n')
  : '관련 기억이 없어요.';

const TOOLS = [
  { name: 'memory_search', description: '회사 공유 기억에서 찾는다. 동료 AI(Claude·Codex·Gemini 직원)들이 이 프로젝트와 회사 전체에서 알아낸 사실·결정·함정이 들어 있다. 일을 시작할 때, 그리고 막혔을 때 먼저 찾아봐라. 키워드와 의미(비슷한 뜻) 둘 다로 찾는다.',
    inputSchema: { type: 'object', properties: { query: { type: 'string', description: '찾을 내용 (자연어나 키워드)' }, limit: { type: 'number', description: '최대 개수 (기본 8)' },
      all_projects: { type: 'boolean', description: 'true 면 다른 프로젝트 기억까지 전부' } }, required: ['query'] } },
  { name: 'memory_add', description: '회사 공유 기억에 한 가지 사실을 남긴다. 다른 동료가 나중에 쓸모 있을 것만: 빌드·테스트 방법, 핵심 파일 위치, 정한 결정과 이유, 겪은 함정과 해결. 한 번에 한 사실, 한두 문장. 키·토큰·비밀번호 같은 민감 정보는 절대 넣지 마.',
    inputSchema: { type: 'object', properties: { text: { type: 'string', description: '남길 사실 (한두 문장)' }, tags: { type: 'array', items: { type: 'string' }, description: '분류 태그 0~3개' },
      company_wide: { type: 'boolean', description: 'true 면 이 프로젝트가 아니라 회사 전체 기억으로' } }, required: ['text'] } },
  { name: 'memory_recent', description: '최근에 남겨진 공유 기억을 본다 (이 프로젝트 + 회사 전체).',
    inputSchema: { type: 'object', properties: { limit: { type: 'number', description: '최대 개수 (기본 10)' } } } },
  ...(ROOT_DIR ? [
    { name: 'code_map', description: '프로젝트 코드 지도: 파일마다 줄 수와 함수·클래스·내보내기 이름@줄번호. 파일을 열기 전에 먼저 봐서 어디를 읽을지 정해 (통째로 읽지 말고 그 줄 근처만). query 를 주면 관련 파일을 위로 올려 자세히 보여 준다.',
      inputSchema: { type: 'object', properties: { query: { type: 'string', description: '찾는 것 (기능·이름·키워드)' } } } },
    { name: 'run_check', description: '프로젝트의 검증·빌드 명령을 돌리고 결과를 짧게(실패한 곳 위주) 받는다. 고친 뒤 꼭 이걸로 확인해 — 셸로 긴 로그를 직접 보지 마. name 없이 부르면 쓸 수 있는 명령 목록.',
      inputSchema: { type: 'object', properties: { name: { type: 'string', description: 'test · build · lint · typecheck · check(프로젝트 등록 명령) 등 — 목록에 있는 이름' } } } },
    { name: 'code_find', description: '프로젝트 전체에서 정규식으로 찾아 "파일:줄: 내용" 으로 짧게 돌려준다 (파일당 4줄, 대소문자 무시). 위치를 찾을 때 파일을 통째로 읽는 대신 써.',
      inputSchema: { type: 'object', properties: { pattern: { type: 'string', description: '찾을 정규식 (예: recentMessages|sendMessage)' } }, required: ['pattern'] } },
  ] : []),
  { name: 'team_status', description: '지금 회사 동료들이 각각 무슨 일을 하는지 본다 (직원 id·이름·역할·엔진·현재 업무). 누구에게 묻거나 알릴지 정할 때 써.',
    inputSchema: { type: 'object', properties: {} } },
  { name: 'team_send', description: '동료에게(또는 to="all" 로 전체에게) 메시지를 보낸다. 기다리지 않는다. 쓰임: 내가 바꾼 것이 동료 일에 영향을 줄 때 알리기, 인계 메모, 겹치는 일 조율. 답이 꼭 필요하면 team_ask 를 써.',
    inputSchema: { type: 'object', properties: { to: { type: 'string', description: '받는 직원 id (team_status 참고) 또는 all' }, text: { type: 'string', description: '메시지 (짧고 구체적으로)' } }, required: ['to', 'text'] } },
  { name: 'team_inbox', description: '나에게 온 안 읽은 메시지와 동료의 답을 본다. 큰 단계를 끝낼 때마다 한 번씩 확인해.',
    inputSchema: { type: 'object', properties: {} } },
  ...(CONSULT ? [] : [{ name: 'team_ask', description: '동료에게 질문하고 답을 기다린다 (몇 분 걸릴 수 있다). 그 동료의 전문성이 꼭 필요할 때만: 예) 엔지니어가 논문 수식 해석을 쿠리만쥬에게, 프론트엔드가 디자인 의도를 시사에게, 아무나 리뷰 관점을 랏코에게. 업무당 최대 3번. 동료는 읽기만 하고 파일을 고치지 않는다.',
    inputSchema: { type: 'object', properties: { to: { type: 'string', description: '물어볼 직원 id (team_status 참고)' }, question: { type: 'string', description: '질문 — 동료가 맥락 없이도 답할 수 있게 상황·파일·선택지를 포함해서' } }, required: ['to', 'question'] } }]),
];

async function call(name, a = {}) {
  if (name === 'memory_search') {
    const rows = await searchMemory(a.query, { project: PROJECT, all: !!a.all_projects, limit: a.limit || 8 });
    if (AGENT) logEvent(AGENT, 'say', `🧠 공유 기억 찾는 중: ${String(a.query).slice(0, 40)} (${rows.length}개)`, { task: TASK });
    return fmt(rows);
  }
  if (name === 'memory_add') {
    const r = await addMemory({ text: a.text, tags: a.tags || [], kind: 'note', project: a.company_wide ? null : PROJECT, agent: AGENT, task: TASK });
    if (AGENT && !r.duplicate) logEvent(AGENT, 'say', `🧠 공유 기억에 남겼어요: ${String(a.text).slice(0, 60)}`, { task: TASK });
    return r.duplicate ? `이미 같은 기억이 있어요 (#${r.id}).` : `남겼어요 (#${r.id}).`;
  }
  if (name === 'memory_recent') return fmt(recentMemory({ project: PROJECT, limit: a.limit || 10 }));
  if (name === 'code_map') return mapText(buildMap(ROOT_DIR, PROJECT || 'workspace'), { query: a.query || '' });
  if (name === 'code_find') return findText(ROOT_DIR, a.pattern);
  if (name === 'run_check') {
    if (!a.name) { const all = detectChecks(ROOT_DIR, PROJECT); return Object.keys(all).length ? Object.entries(all).map(([k, v]) => `${k}: ${v.cmd}  (${v.from})`).join('\n') : '쓸 수 있는 검증 명령이 없어요 (프로젝트 탭에서 등록하세요).'; }
    if (AGENT) logEvent(AGENT, 'cmd', `🧪 run_check ${a.name}`, { task: TASK });
    const r = await runCheck(ROOT_DIR, String(a.name), PROJECT);
    if (AGENT) logEvent(AGENT, 'say', r.text.split('\n')[0], { task: TASK });
    return r.text;
  }
  if (name === 'team_status') return `${teamStatus()}\n(나: ${AGENT || '사장님'})`;
  if (name === 'team_send') { const id = sendMessage({ from: ME, to: String(a.to || ''), text: a.text, task: TASK }); return `보냈어요 (#${id} → ${a.to === 'all' ? '모두' : nameOf(a.to)}).`; }
  if (name === 'team_inbox') { const rows = inbox(ME); return rows.length ? fmtMessages(rows) : '새 메시지가 없어요.'; }
  if (name === 'team_ask' && !CONSULT) {
    if (!AGENT) throw new Error('team_ask 는 직원 업무 안에서만 쓸 수 있어요');
    const ans = await ask({ from: AGENT, to: String(a.to || ''), question: a.question, task: TASK });
    return `${nameOf(a.to)}의 답:\n${ans}`;
  }
  throw new Error(`모르는 도구: ${name}`);
}

const send = (m) => process.stdout.write(JSON.stringify(m) + '\n');
const rl = readline.createInterface({ input: process.stdin });
// 요청은 들어온 순서대로 하나씩 (남기기가 끝나기 전에 찾기가 먼저 돌지 않게)
let chain = Promise.resolve();
rl.on('line', (line) => { chain = chain.then(() => handle(line)); });
async function handle(line) {
  let msg; try { msg = JSON.parse(line); } catch { return; }
  const { id, method, params } = msg;
  if (id === undefined) return;   // 알림(notifications/*)엔 답하지 않는다
  try {
    if (method === 'initialize') return send({ jsonrpc: '2.0', id, result: { protocolVersion: params?.protocolVersion || '2025-06-18',
      capabilities: { tools: {} }, serverInfo: { name: 'goodboy-office', version: '2.0.0' },
      instructions: '회사 "Good Boy" 의 공유 기억과 사내 메신저. 일을 시작할 때 memory_search 로 동료들이 알아낸 것을 찾고, team_inbox 로 온 메시지를 확인해라. 동료 전문성이 꼭 필요하면 team_ask, 동료에게 알릴 일은 team_send.' } });
    if (method === 'ping') return send({ jsonrpc: '2.0', id, result: {} });
    if (method === 'tools/list') return send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
    if (method === 'tools/call') {
      try { return send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: await call(params?.name, params?.arguments) }] } }); }
      catch (e) { return send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: `오류: ${e.message}` }], isError: true } }); }
    }
    send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
  } catch (e) { send({ jsonrpc: '2.0', id, error: { code: -32603, message: e.message } }); }
}
