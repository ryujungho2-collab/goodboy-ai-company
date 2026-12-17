// 🧰 바깥 MCP 도구 (오픈소스) — 역할에 맞는 직원에게만 붙인다. 도구 설명도 매 왕복 다시 읽히므로 모두에게 붙이지 않는다.
//   playwright : 실제 브라우저로 화면 열기·누르기·확인 (Microsoft @playwright/mcp, Apache-2.0) — 설치된 크롬, 창 없이, 스크린샷은 파일로
//   context7   : 라이브러리 최신 공식 문서 찾기 (Upstash @upstash/context7-mcp, MIT) — 예전 API 를 지어내는 실수 줄이기
//   serena     : 언어 서버(LSP)로 정의·참조·심볼을 정확히 (Oraios serena, MIT) — uv 와 Python 3.12(uv 가 따로 받음) 필요
// 직원별 목록은 config.agentMcp({ 직원: [이름…] })로 바꾸고, config.extMcp=false 면 모두 끈다.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { getConfig } from './lib.mjs';

// serena 는 기본에서 뺐다 — 실측: 설치·첫 실행이 무겁고(1분+), 이 회사 프로젝트(.mjs, package.json 없음)에선 심볼을 못 찾았다.
// 위치 찾기는 회사 도구 code_map·code_find 로 충분했다. 쓰려면 config.agentMcp 에 넣는다 (예: { "hachiware": ["context7", "serena"] }).
export const ROLE_MCP = { hachiware: ['context7'], usagi: ['playwright', 'context7'], shisa: ['playwright'], momonga: ['context7'] };
const WIN = process.platform === 'win32';
const npx = (pkg, ...args) => (WIN ? { command: 'cmd', args: ['/c', 'npx', '-y', pkg, ...args] } : { command: 'npx', args: ['-y', pkg, ...args] });   // .cmd 는 셸로만 뜬다
let uvxPath;
function uvx() {
  if (uvxPath !== undefined) return uvxPath;
  const cands = [];
  try { cands.push(...execFileSync(WIN ? 'where' : 'which', ['uvx'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).split(/\r?\n/).filter(Boolean)); } catch {}
  if (WIN) {
    const pk = path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'WinGet', 'Packages');
    try { for (const d of fs.readdirSync(pk)) if (/^astral-sh\.uv/i.test(d)) cands.push(path.join(pk, d, 'uvx.exe')); } catch {}
  }
  cands.push(path.join(os.homedir(), '.local', 'bin', WIN ? 'uvx.exe' : 'uvx'));
  return (uvxPath = cands.find((p) => fs.existsSync(p)) || null);
}
// 직원 · 작업 폴더 · 엔진 → { 이름: { command, args, env? } } (없거나 못 쓰면 빼고, 왜 뺐는지 notes 에)
export function extServers(agent, cwd, engine, outDir) {
  const cfg = getConfig(), out = {}, notes = [];
  if (cfg.extMcp === false) return { servers: out, notes };
  const want = (cfg.agentMcp && cfg.agentMcp[agent]) || ROLE_MCP[agent] || [];
  for (const name of want) {
    if (name === 'playwright') out.playwright = npx('@playwright/mcp@latest', '--headless', '--isolated', '--browser', 'chrome', '--image-responses', 'omit', '--output-dir', outDir);
    else if (name === 'context7') out.context7 = { ...npx('@upstash/context7-mcp@latest'), ...(cfg.context7Key ? { env: { CONTEXT7_API_KEY: cfg.context7Key } } : {}) };
    else if (name === 'serena') {
      const u = uvx(); if (!u) { notes.push('serena: uv 가 없어 뺐어요 (winget install astral-sh.uv)'); continue; }
      out.serena = { command: u, args: ['--python', '3.12', '--from', 'git+https://github.com/oraios/serena', 'serena', 'start-mcp-server', '--project', cwd,
        '--context', engine === 'codex' ? 'codex' : 'ide-assistant', '--headless', '--enable-web-dashboard', 'false', '--open-web-dashboard', 'false', '--log-level', 'WARNING'] };
    }
  }
  return { servers: out, notes };
}
