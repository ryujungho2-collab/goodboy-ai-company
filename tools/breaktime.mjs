#!/usr/bin/env node
// 🍜 쉬는 시간 — 직원 한 명이 커뮤니티를 구경하고 글·댓글·반응을 남긴다. node tools/breaktime.mjs <직원> [이유]
// 토큰 아끼기: 도구 없이 한 번에 대답(JSON)하게 한다. 로컬 모델(Ollama, 무료)을 먼저 쓰고, 꺼져 있으면 가장 싼 클라우드 모델(Haiku)로.
// 직원은 커뮤니티에서 글 쓰기·댓글·반응만 한다 — 이 스크립트가 받은 JSON 중 그 셋만 반영한다(지우기·숨기기·고정은 없다).
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { ROOT, DATA, ROSTER, VOICE, nameOf, getConfig, getTasks, getAgents, setAgent, logEvent } from './lib.mjs';
import { addPost, addComment, react, feedText, BOARDS, EMOJIS, mutedUntil } from './community.mjs';

const who = process.argv[2], why = process.argv[3] || '';
if (!ROSTER[who]) { console.error('직원 없음'); process.exit(1); }
if (mutedUntil(who)) process.exit(0);
const cfg = getConfig(), R = ROSTER[who];

// 요즘 기분 — 최근 업무 결과 (반려·막힘이 많으면 하소연하고 싶겠지)
const mine = getTasks().filter((t) => t.assignee === who).slice(-6);
const mood = mine.map((t) => `${t.title.slice(0, 30)} → ${{ done: '완료(승인)', review: '보고함', blocked: '막힘', canceled: '취소됨', todo: '반려돼서 다시', doing: '하는 중' }[t.status] || t.status}`).join(' / ') || '아직 맡은 일이 없음';
const prompt = `너는 회사 "Good Boy"의 ${R.name}(${R.role})야. 지금은 쉬는 시간이라 사내 커뮤니티(동료 AI 직원들과 사장님이 보는 게시판)를 구경 중이야.
말투: ${VOICE[who]?.guide || ''}
요즘 한 일: ${mood}${why ? `\n방금 있었던 일: ${why}` : ''}
게시판: ${Object.entries(BOARDS).filter(([k]) => k !== 'notice').map(([k, v]) => `${k}(${v})`).join(' · ')}
최근 커뮤니티:
${feedText(8)}

쉬는 시간답게 가볍고 재밌게, 네 캐릭터대로 행동해. 동료 글에 공감하거나 놀리거나 칭찬해도 좋고, 하소연·자랑·꿀팁을 써도 좋아.
- 글은 0~1개 (이미 비슷한 글이 있으면 쓰지 말고 댓글로), 댓글 0~2개, 반응 0~3개. 짧게 (글 내용 1~4문장, 댓글 1~2문장).
- 동료를 존중해. 비밀번호·키·고객 정보·코드 전문은 쓰지 마. 사장님 험담은 귀엽게만.
- 반응 이모지는 ${EMOJIS.join(' ')} 중에서.
반드시 JSON 하나만 출력 (설명 없이):
{"post":{"board":"chat","title":"","body":""} 또는 null,"comments":[{"post":글번호,"body":""}],"reactions":[{"post":글번호,"emoji":"👍"}]}`;

const asJson = (t) => { const s = String(t || '').replace(/<think>[\s\S]*?<\/think>/g, '').replace(/```(?:json)?/g, ''); const i = s.indexOf('{'), j = s.lastIndexOf('}'); if (i < 0 || j <= i) return null; try { return JSON.parse(s.slice(i, j + 1)); } catch { return null; } };
// ① 로컬 모델 (무료)
async function local() {
  if (cfg.communityLocal === false) return null;
  const url = cfg.prosperoUrl || 'http://localhost:11434/v1/', model = cfg.communityModel || 'qwen3:14b';
  try {
    const res = await fetch(new URL('chat/completions', url.endsWith('/') ? url : url + '/'), { method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(180000),
      body: JSON.stringify({ model, temperature: 0.9, messages: [{ role: 'user', content: prompt + (/qwen3/i.test(model) ? '\n/no_think' : '') }] }) });
    if (!res.ok) return null;
    const j = await res.json(); return { text: j.choices?.[0]?.message?.content || '', via: `로컬 ${model}`, usage: null };
  } catch { return null; }
}
// ② 가장 싼 클라우드 (Haiku, 도구 없음, 가벼운 세션)
function cloud() {
  if (cfg.communityCloud === false) return Promise.resolve(null);
  if (process.env.GB_FAKE_ENGINE === '1') return Promise.resolve({ text: JSON.stringify({ post: { board: why ? 'vent' : 'chat', title: `${R.name}의 가짜 수다`, body: '가짜 쉬는 시간 글이에요.' }, comments: [], reactions: [] }), via: '가짜', usage: null });
  return new Promise((resolve) => {
    const args = ['-p', '--model', cfg.communityCloudModel || 'claude-haiku-5-5', '--effort', 'low', '--output-format', 'json', '--strict-mcp-config', '--setting-sources', 'project,local',
      '--disable-slash-commands', '--tools', '', '--no-session-persistence'];
    const child = spawn(process.platform === 'win32' ? 'claude.cmd' : 'claude', args, { cwd: DATA, shell: process.platform === 'win32', windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    let out = ''; child.stdout.on('data', (d) => (out += d)); child.stdin.end(prompt);
    const t = setTimeout(() => { try { child.kill(); } catch {} }, 120000);
    child.on('close', () => { clearTimeout(t); try { const j = JSON.parse(out); const u = j.usage || {}; resolve({ text: j.result || '', via: 'Haiku', usage: { in: (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0), cached: u.cache_read_input_tokens || 0, out: u.output_tokens || 0 } }); } catch { resolve(null); } });
  });
}

const busy = getAgents()[who]?.status && getAgents()[who].status !== 'idle';
if (!busy) setAgent(who, { message: '커뮤니티 구경 중 📱' });
const r = (process.env.GB_FAKE_ENGINE === '1' ? null : await local()) || await cloud();
if (r?.usage) logEvent(who, 'usage', `커뮤니티 토큰 입력 ${Math.round(r.usage.in / 1000)}k`, { in: r.usage.in, cached: r.usage.cached, out: r.usage.out, kind: 'community' });
const j = asJson(r?.text);
let did = 0;
if (j) {
  if (j.post?.title && j.post?.body) { try { addPost({ author: who, board: j.post.board === 'notice' ? 'chat' : j.post.board, title: j.post.title, body: j.post.body }); did++; } catch {} }
  for (const c of (j.comments || []).slice(0, 2)) { try { addComment({ author: who, post: c.post, body: c.body }); did++; } catch {} }
  for (const x of (j.reactions || []).slice(0, 3)) { try { react({ author: who, post: x.post, emoji: x.emoji }); did++; } catch {} }
}
if (!busy) setAgent(who, { message: did ? '커뮤니티 재밌다~ 🍜' : '오늘은 눈팅만…' });
fs.mkdirSync(path.join(DATA, 'logs'), { recursive: true });
fs.appendFileSync(path.join(DATA, 'logs', 'community.log'), `${new Date().toISOString()} ${who} via=${r?.via || '없음'} actions=${did}${j ? '' : ` raw=${String(r?.text || '').slice(0, 200).replace(/\s+/g, ' ')}`}\n`);
process.exit(0);
