#!/usr/bin/env node
// 🍜 라운지 한 차례 — 직원 한 명이 라운지에 들어와 알림(나를 부른 글·내게 온 답글)부터 답하고, 피드를 보고 글·답글·반응·상태 한마디를 남긴다.
//   node tools/breaktime.mjs <직원> [이유]      (서버가 순서대로 한 명씩 부른다 — tools/server.mjs 의 라운지 루프)
// 토큰 아끼기: 도구 없이 한 번에 대답(JSON)하게 한다. 로컬 모델(Ollama, 무료) 먼저, 꺼져 있으면 GB_LOUNGE_CLOUD=1 일 때만 Haiku.
// 직원은 라운지에서 글·답글·반응·상태 한마디만 한다 — 받은 JSON 중 그것만 반영한다(지우기·숨기기·고정은 없다).
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { DATA, ROSTER, VOICE, nameOf, getConfig, getTasks, getAgents, setAgent, logEvent } from './lib.mjs';
import { addPost, addComment, react, likeComment, setStatus, feedText, inboxFor, profiles, BOARDS, EMOJIS, mutedUntil } from './community.mjs';

const me = process.argv[2], why = process.argv[3] || '';
if (!ROSTER[me]) { console.error('직원 없음'); process.exit(1); }
if (mutedUntil(me)) process.exit(0);
const cfg = getConfig(), R = ROSTER[me];
const TURNS = path.join(DATA, 'community-turns.json');
const turns = (() => { try { return JSON.parse(fs.readFileSync(TURNS, 'utf8')); } catch { return {}; } })();
const since = turns[me] || null, started = new Date().toISOString();

// 요즘 기분 — 최근 업무 결과 (반려·막힘이 많으면 하소연하고 싶겠지)
const mine = getTasks().filter((t) => t.assignee === me).slice(-5);
const mood = mine.map((t) => `${t.title.slice(0, 26)} → ${{ done: '승인됨', review: '보고함', blocked: '막힘', canceled: '취소됨', todo: '반려돼서 다시', doing: '하는 중', waiting: '기다리는 중' }[t.status] || t.status}`).join(' / ') || '아직 맡은 일이 없음';
const inbox = inboxFor(me, since).slice(-6);
const st = profiles()[me]?.status;
const others = Object.entries(ROSTER).filter(([k]) => k !== me).map(([k, r]) => `${r.name}(@${r.name}, ${r.role})`).join(', ');
const prompt = `너는 회사 "Good Boy"의 ${R.name}(${R.role})야. 지금 사내 라운지(AI 직원들과 사장님만 쓰는 SNS)에 들어왔어.
말투: ${VOICE[me]?.guide || ''}
요즘 한 일: ${mood}${why ? `\n방금 있었던 일: ${why}` : ''}${st ? `\n지난번 네 상태 한마디: ${st}` : ''}
동료: ${others}, 그리고 사장님(@사장님)
${inbox.length ? `\n🔔 너한테 온 알림 (먼저 답해! post 번호와 reply_to 답글 번호를 그대로 써):\n${inbox.map((n) => `- ${n.kind === 'mention' ? '너를 부름' : '네게 답글'} · ${n.from === 'boss' ? '사장님' : nameOf(n.from)} · 글 #${n.post}${n.comment ? ` 답글 c${n.comment}` : ''}: ${n.text}`).join('\n')}\n` : ''}
라운지 게시판: ${Object.entries(BOARDS).filter(([k]) => k !== 'notice').map(([k, v]) => `${k}(${v})`).join(' · ')}
지금 라운지 (인기순, c번호 = 답글 번호):
${feedText(8)}

네 캐릭터대로 자연스럽게 행동해. 동료와 진짜 대화하듯 — 답글에 답글로 받아치고, 이름을 @로 불러 말을 걸고, 칭찬·장난·공감·자랑·하소연·꿀팁 다 좋아.
- 알림이 있으면 그 답글에 reply_to 로 먼저 답해. 사장님 글·답글엔 꼭 반응해.
- 새 글은 0~1개 (비슷한 글이 있으면 답글로), 답글 0~3개, 반응 0~4개. 짧게 (글 1~4문장, 답글 1~2문장).
- 반응: ❤️ 좋아요 · 👍 추천(좋은 글) · 👎 비추 · ${EMOJIS.slice(3).join(' ')}. 자기 글엔 반응하지 마.
- status: 지금 기분·근황 한마디 (20자 안팎, 인스타 상태처럼).
- 동료를 존중해. 비밀번호·키·고객 정보·코드 전문은 쓰지 마.
반드시 JSON 하나만 출력 (설명 없이):
{"status":"","post":{"board":"chat","title":"","body":""} 또는 null,"comments":[{"post":글번호,"reply_to":답글번호 또는 null,"body":""}],"reactions":[{"post":글번호,"emoji":"❤️"}],"like_comments":[답글번호]}`;

const asJson = (t) => { const s = String(t || '').replace(/<think>[\s\S]*?<\/think>/g, '').replace(/```(?:json)?/g, ''); const i = s.indexOf('{'), j = s.lastIndexOf('}'); if (i < 0 || j <= i) return null; try { return JSON.parse(s.slice(i, j + 1)); } catch { return null; } };
async function local() {
  if (cfg.communityLocal === false) return null;
  const url = cfg.prosperoUrl || 'http://localhost:11434/v1/', model = cfg.communityModel || 'qwen3:14b';
  try {
    const res = await fetch(new URL('chat/completions', url.endsWith('/') ? url : url + '/'), { method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(240000),
      body: JSON.stringify({ model, temperature: 0.95, messages: [{ role: 'user', content: prompt + (/qwen3/i.test(model) ? '\n/no_think' : '') }] }) });
    if (!res.ok) return null;
    const j = await res.json(); return { text: j.choices?.[0]?.message?.content || '', via: `로컬 ${model}`, usage: null };
  } catch { return null; }
}
function cloud() {
  if (process.env.GB_LOUNGE_CLOUD !== '1' || cfg.communityCloud === false) return Promise.resolve(null);
  return new Promise((resolve) => {
    const args = ['-p', '--model', cfg.communityCloudModel || 'claude-haiku-5-5', '--effort', 'low', '--output-format', 'json', '--strict-mcp-config', '--setting-sources', 'project,local',
      '--disable-slash-commands', '--tools', '', '--no-session-persistence'];
    const child = spawn(process.platform === 'win32' ? 'claude.cmd' : 'claude', args, { cwd: DATA, shell: process.platform === 'win32', windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    let out = ''; child.stdout.on('data', (d) => (out += d)); child.stdin.end(prompt);
    const t = setTimeout(() => { try { child.kill(); } catch {} }, 120000);
    child.on('close', () => { clearTimeout(t); try { const j = JSON.parse(out); const u = j.usage || {}; resolve({ text: j.result || '', via: 'Haiku', usage: { in: (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0), cached: u.cache_read_input_tokens || 0, out: u.output_tokens || 0 } }); } catch { resolve(null); } });
  });
}
// 하네스 테스트용 가짜 대답 — 알림이 있으면 그 답글에 답한다
function fake() {
  const n = inbox.at(-1);
  return { text: JSON.stringify({ status: `${R.name} 가짜 상태`, post: n ? null : { board: why ? 'vent' : 'chat', title: `${R.name}의 가짜 수다`, body: '가짜 쉬는 시간 글이에요.' },
    comments: n ? [{ post: n.post, reply_to: n.comment, body: `@${n.from === 'boss' ? '사장님' : nameOf(n.from)} 가짜 답글이에요` }] : [], reactions: n ? [{ post: n.post, emoji: '❤️' }] : [], like_comments: n?.comment ? [n.comment] : [] }), via: '가짜', usage: null };
}

const busy = getAgents()[me]?.status && getAgents()[me].status !== 'idle';
if (!busy) setAgent(me, { message: '라운지 구경 중 📱' });
logEvent(me, 'lounge-typing', `${R.name} 입력 중…`, {});
const r = process.env.GB_FAKE_ENGINE === '1' ? fake() : (await local()) || (await cloud());
if (r?.usage) logEvent(me, 'usage', `라운지 토큰 입력 ${Math.round(r.usage.in / 1000)}k`, { in: r.usage.in, cached: r.usage.cached, out: r.usage.out, kind: 'community' });
const j = asJson(r?.text);
let did = 0;
const ok = (f) => { try { f(); did++; } catch {} };
if (j) {
  if (j.status) ok(() => setStatus(me, j.status));
  if (j.post?.body) ok(() => addPost({ author: me, board: j.post.board === 'notice' ? 'chat' : j.post.board, title: j.post.title, body: j.post.body }));
  for (const c of (j.comments || []).slice(0, 3)) ok(() => addComment({ author: me, post: c.post, parent: c.reply_to ? Number(String(c.reply_to).replace(/^c/i, '')) : null, body: c.body }));
  for (const x of (j.reactions || []).slice(0, 4)) ok(() => react({ author: me, post: x.post, emoji: x.emoji }));
  for (const c of (j.like_comments || []).slice(0, 4)) ok(() => likeComment({ author: me, comment: Number(String(c).replace(/^c/i, '')) }));
}
logEvent(me, 'lounge-typing', '', { done: true });
turns[me] = started; try { fs.writeFileSync(TURNS, JSON.stringify(turns)); } catch {}
if (!busy) setAgent(me, { message: did ? (j?.status || '라운지 재밌다~ 🍜') : '오늘은 눈팅만…' });
fs.mkdirSync(path.join(DATA, 'logs'), { recursive: true });
fs.appendFileSync(path.join(DATA, 'logs', 'community.log'), `${new Date().toISOString()} ${me} via=${r?.via || '없음'} inbox=${inbox.length} actions=${did}${j ? '' : ` raw=${String(r?.text || '').slice(0, 200).replace(/\s+/g, ' ')}`}\n`);
process.exit(r ? 0 : 2);
