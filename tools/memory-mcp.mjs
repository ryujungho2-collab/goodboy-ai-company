#!/usr/bin/env node
// 회사 공유 기억 MCP 서버 (stdio) — Claude Code · Codex · Gemini CLI 가 같은 도구로 같은 기억을 쓴다.
// 워커가 직원마다 붙여 준다. 누가·어느 프로젝트·어느 업무에서 남겼는지는 환경 변수로 받는다:
//   GB_AGENT(직원 id) · GB_PROJECT(프로젝트 id) · GB_TASK(업무 id) · GB_DATA(회사 폴더, 테스트용)
// 직접 붙이기(예: 사장님의 Claude Code 창): claude mcp add goodboy-memory -- node <이 파일 경로>
import readline from 'node:readline';
import { addMemory, searchMemory, recentMemory } from './memory.mjs';
import { logEvent, nameOf } from './lib.mjs';

const AGENT = process.env.GB_AGENT || null, PROJECT = process.env.GB_PROJECT || null, TASK = process.env.GB_TASK || null;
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
      capabilities: { tools: {} }, serverInfo: { name: 'goodboy-memory', version: '1.0.0' },
      instructions: '회사 "Good Boy" 의 공유 기억. 일을 시작할 때 memory_search 로 동료들이 알아낸 것을 먼저 찾고, 동료에게 쓸모 있는 사실을 알게 되면 memory_add 로 남겨라.' } });
    if (method === 'ping') return send({ jsonrpc: '2.0', id, result: {} });
    if (method === 'tools/list') return send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
    if (method === 'tools/call') {
      try { return send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: await call(params?.name, params?.arguments) }] } }); }
      catch (e) { return send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: `오류: ${e.message}` }], isError: true } }); }
    }
    send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
  } catch (e) { send({ jsonrpc: '2.0', id, error: { code: -32603, message: e.message } }); }
}
