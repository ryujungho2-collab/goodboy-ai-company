#!/usr/bin/env node
// Good Boy 사무실 서버 (외부 패키지 없음) — http://localhost:4321
// 사무실 화면(office/)을 내주고, 회사 상태를 사무실 엔진 형식(/api/office)으로 바꿔 준다.
import http from 'node:http';
import { gzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, ROSTER, nameOf, getTasks, getAgents, getEvents, getConfig, getReports, addTask, updateTask, updateReport,
         logEvent, setAgent, voiceMsg, launchWorker, reapDeadTasks, getPapers, getPaper, addPaper, updatePaper, PAPERS_DIR, getProjects, getProject, addProject, removeProject, setProjectCheck, addProjectBrief, removeProjectBrief, agentStats, sessionTranscript, DATA, setAgentSettings, MODEL_RE, validEffort, EFFORTS, engineOf, launchReady, saveConfig, tokenUsage } from './lib.mjs';
import { cachedInfo, discover, pickFolder, openFolder } from './projects.mjs';
import { spawn, execFile, execFileSync } from 'node:child_process';
import { tree, search, preview, saveAttachment, attachmentPath, IMG } from './files.mjs';
import { allLimits, engineKey, leftOf } from './limits.mjs';
import { addMemory, searchMemory, recentMemory, forgetMemory, memoryStats } from './memory.mjs';
import { sendMessage, recentMessages } from './team.mjs';
import { gate, originOk, isLocalReq, addresses, setRemote } from './remote.mjs';
import { sendNotify, startNotifier } from './notify.mjs';
import { handleStream } from './stream.mjs';
import { BOARDS, SPACES, EMOJIS, addPost, addComment, react, likeComment, feed as communityFeed, counts as communityCounts, profiles as communityProfiles, inboxFor, admin as communityAdmin, mutedUntil,
  saveMedia, mediaInfo, mediaFile, pendingMedia, listBots } from './community.mjs';
import { startPublicServer } from './publicapi.mjs';
import { status as breedStatus, breed, retire as retireKid, evolve, crossover, babies } from './breeding.mjs';
import { getSchedules, saveSchedule, removeSchedule, dueSchedules, nextRun } from './schedule.mjs';

const PORT = Number(process.env.PORT || getConfig().port || 4321);
const LISTEN = getConfig().remote ? '0.0.0.0' : '127.0.0.1';   // 휴대폰 접속을 켰을 때만 이 PC 밖에서 받는다
const WEB = path.join(ROOT, 'office');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.webp': 'image/webp', '.png': 'image/png', '.svg': 'image/svg+xml', '.json': 'application/json' };
// 응답 보내기 — GET 응답은 ETag 를 붙여 안 바뀌었으면 304(본문 없음), 1KB 넘으면 gzip.
// 그림(.webp·.png)은 하루 캐시, 화면 코드(.js·.css·.html)는 매번 ETag 로 확인(바뀌면 바로 반영).
const ZIP = new Set(['application/json; charset=utf-8', 'text/javascript; charset=utf-8', 'text/css; charset=utf-8', 'text/html; charset=utf-8', 'image/svg+xml']);
const send = (res, code, body, type = 'application/json; charset=utf-8', cache = 'no-cache') => {
  const req = res.req;
  let buf = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  const head = { 'Content-Type': type, 'Cache-Control': cache, Vary: 'Accept-Encoding' };
  if (code === 200 && req?.method === 'GET') {
    const etag = `W/"${createHash('sha1').update(buf).digest('base64url').slice(0, 20)}"`;
    head.ETag = etag;
    if (req.headers['if-none-match'] === etag) { res.writeHead(304, head); return res.end(); }
  }
  if (buf.length > 1024 && ZIP.has(type) && /\bgzip\b/.test(String(req?.headers['accept-encoding'] || ''))) { buf = gzipSync(buf, { level: 6 }); head['Content-Encoding'] = 'gzip'; }
  head['Content-Length'] = buf.length;
  res.writeHead(code, head);
  res.end(buf);
};
// 화면 목록용 보고서 — 길고 열 때만 필요한 것(본문·구조화 내용·고쳐 쓰기 이력·diff 요약)은 빼고, 고침 표시(v)만 남긴다
const liteReport = (r) => {
  const { body, structured, rewrites, diffStat, ...rest } = r;
  return { ...rest, headline: structured?.headline || '', verdict: structured?.verdict || '', v: createHash('sha1').update(JSON.stringify(r)).digest('base64url').slice(0, 12) };
};
const cut = (s, n) => { const a = Array.from(String(s || '').replace(/\s+/g, ' ').trim()); return a.length > n ? a.slice(0, n).join('') + '…' : a.join(''); };

// 활동 로그 한 줄 → 엔진의 Act {k, a}
function actOf(e) {
  if (e.type === 'cmd') return { k: 'bash', a: cut(e.text, 44) };
  if (e.type === 'file') return { k: /^add|^create/.test(e.text) ? 'write' : 'edit', a: cut(path.basename(e.text.split(' ').pop() || ''), 40) };
  if (e.type === 'tool') return { k: e.k || 'tool', a: cut(e.a ?? e.text, 40) };
  if (e.type === 'say' && e.to && e.to !== 'all') return { k: 'text', a: cut(`@${nameOf(e.to)} ${e.text}`, 60) };
  return { k: 'text', a: cut(e.text, 60) };
}

function officeSnapshot() {
  const agents = getAgents(), events = getEvents(400), reports = getReports(), limits = allLimits();
  let baby = new Set(); try { baby = babies(); } catch {}
  const people = Object.values(agents).map((a) => {
    const mine = events.filter((e) => e.agent === a.id);
    const pending = reports.filter((r) => r.from === a.id && r.status === 'submitted');
    const busy = ['working', 'thinking', 'reviewing'].includes(a.status);
    const meeting = a.status === 'meeting';
    const status = meeting ? 'meeting' : pending.length ? 'decision' : busy ? 'working' : 'rest';   // 회의 중이면 회의가 먼저
    const fresh = a.updatedAt && Date.now() - new Date(a.updatedAt) < 10 * 60 * 1000;
    const last = mine.at(-1);
    return {
      id: a.id, name: a.name, path: a.role, species: a.species, color: a.color, status,
      pending: pending.length, ask: pending.length ? cut(`📄 보고서: ${pending.at(-1).title}`, 80) : '',
      sessions: 1, source: 'hook', commits: null, kid: baby.has(a.id), home: ROSTER[a.id].home || null,
      subs: [], subCount: 0,
      doing: (busy || meeting) && a.message && fresh ? { k: 'text', a: cut(a.message, meeting ? 90 : 60) } : busy && last ? actOf(last) : null,
      log: mine.slice(-8).map((e) => ({ at: e.ts, ...actOf(e) })),
      role: a.role, engine: a.engine,
      limit: engineKey(a.engine) === 'local' ? null : { engine: engineKey(a.engine), left: leftOf(limits[engineKey(a.engine)]),
               five: limits[engineKey(a.engine)]?.fiveHour?.left ?? null, week: limits[engineKey(a.engine)]?.weekly?.left ?? null,
               day: limits[engineKey(a.engine)]?.daily?.left ?? null },
    };
  });
  // 협업 연출용 사건 (office-fx.js: dm 종이비행기 · ask 질문 · answer 답 · handoff 인계 상자) — 최근 것만
  const fx = events.filter((e) => ['dm', 'ask', 'answer', 'handoff'].includes(e.type)).slice(-30).map((e) => ({ id: e.id, ts: e.ts, agent: e.agent, type: e.type, to: e.to, text: cut(e.text, 80) }));
  return { version: 1, now: new Date().toISOString(), hooks: true, demo: false, people, events: fx };
}

// git — 서버가 멈추지 않게 비동기로
const gitA = (dir, args) => new Promise((ok) => execFile('git', ['-C', dir, ...args], { timeout: 30000, windowsHide: true, maxBuffer: 50e6 }, (e, o) => ok(e ? null : o.toString('utf8'))));
const gitRun = (dir, args) => new Promise((ok) => execFile('git', ['-C', dir, ...args], { timeout: 60000, windowsHide: true, maxBuffer: 50e6 },
  (e, o, er) => ok({ ok: !e, out: String(o || ''), err: String(er || e?.message || '').trim().slice(0, 300) })));
// ---------- 🍜 라운지 자율 대화 루프 ----------
// 서버가 켜져 있는 동안 한 번에 한 명씩 라운지에 들어온다 (로컬 모델 하나를 순서대로 쓰게).
//  ① 누가 @부르거나 내 글·답글에 답이 달린 직원이 먼저 (대화가 실제로 오간다) ② 없으면 config.communityGapMin(기본 4분)마다 한 명
//  ③ 사장님 글·답글은 바로 깨운다 ④ 로컬 모델이 꺼져 있으면 클라우드(Haiku)는 하루 config.communityCloudDailyMax(기본 8)번까지만
// 사장님 브라우저 = 이 PC 에서 온 요청 + 브라우저가 붙이는 같은 출처 표시 (직원 세션은 이 API 를 쓰는 도구가 없고 네트워크·셸도 막혀 있다)
const isBossBrowser = (req) => isLocalReq(req) && req.headers['sec-fetch-site'] === 'same-origin';
const COMM_STATE = path.join(DATA, 'community-state.json'), TURNS_FILE = path.join(DATA, 'community-turns.json');
function commState() {
  const today = new Date().toISOString().slice(0, 10);
  try { const s = JSON.parse(fs.readFileSync(COMM_STATE, 'utf8')); return s.day === today ? s : { day: today, count: 0, cloud: 0, last: s.last || 0 }; } catch { return { day: today, count: 0, cloud: 0, last: 0 }; }
}
const saveCommState = (s) => { try { fs.writeFileSync(COMM_STATE, JSON.stringify(s)); } catch {} };
const lounge = { child: null, who: null, why: {}, localUp: null, localAt: 0 };
async function localUp() {
  if (getConfig().communityLocal === false) return false;
  if (Date.now() - lounge.localAt < 60000 && lounge.localUp !== null) return lounge.localUp;
  const url = getConfig().prosperoUrl || 'http://localhost:11434/v1/';
  try { const r = await fetch(new URL('models', url.endsWith('/') ? url : url + '/'), { signal: AbortSignal.timeout(1500) }); lounge.localUp = r.ok; } catch { lounge.localUp = false; }
  lounge.localAt = Date.now(); return lounge.localUp;
}
// 다음 차례: 알림이 쌓인 직원 → 사장님이 깨운 직원 → (간격이 지났으면) 오래 안 온 직원·하소연할 게 있는 직원
function nextLounger(force = false) {
  let turns = {}; try { turns = JSON.parse(fs.readFileSync(TURNS_FILE, 'utf8')); } catch {}
  const ids = Object.keys(ROSTER).filter((a) => !mutedUntil(a));
  const pend = ids.map((a) => [a, inboxFor(a, turns[a] || null).length]).filter(([, n]) => n > 0).sort((x, y) => y[1] - x[1]);
  if (pend.length) return pend[0][0];
  const woke = Object.keys(lounge.why).find((a) => ids.includes(a)); if (woke) return woke;
  const s = commState(), gap = Math.max(1, Number(getConfig().communityGapMin || 4)) * 60000;
  if (!force && Date.now() - (s.last || 0) < gap) return null;
  const tasks = getTasks(), now = Date.now();
  const w = ids.map((a) => [a, 1 + Math.min(6, (now - new Date(turns[a] || 0)) / 3600000) + tasks.filter((t) => t.assignee === a).slice(-5).filter((t) => t.status === 'blocked' || (t.status === 'todo' && t.feedback)).length * 2]);
  const tot = w.reduce((x, y) => x + y[1], 0); let r = Math.random() * tot, i = 0; while (i < w.length - 1 && (r -= w[i][1]) > 0) i++;
  return w[i]?.[0] || null;
}
async function communityTick(force = false) {
  const c = getConfig(); if (c.community === false || lounge.child) return;
  const [h0, h1] = c.communityHours || [0, 24], h = new Date().getHours();
  if (h < h0 || h >= h1) return;
  const up = await localUp(), s = commState();
  if (!up && s.cloud >= Number(c.communityCloudDailyMax ?? 8)) return;
  if (up && getAgents().pago?.status === 'working') return;   // 파고가 같은 로컬 모델 서버로 일하는 중이면 양보
  const who = nextLounger(force); if (!who) return;
  const why = lounge.why[who] || ''; delete lounge.why[who];
  saveCommState({ ...s, count: s.count + 1, cloud: s.cloud + (up ? 0 : 1), last: Date.now() });
  lounge.who = who;
  lounge.child = spawn(process.execPath, ['--no-warnings', path.join(ROOT, 'tools', 'breaktime.mjs'), who, why], { cwd: ROOT, stdio: 'ignore', windowsHide: true, env: { ...process.env, GB_LOUNGE_CLOUD: up ? '0' : '1' } });
  const kill = setTimeout(() => { try { lounge.child?.kill(); } catch {} }, 6 * 60000);
  lounge.child.on('close', () => { clearTimeout(kill); lounge.child = null; lounge.who = null; setTimeout(() => communityTick().catch(() => {}), 1500); });
}
// 특정 직원을 라운지로 부른다 (승인·반려 소식, 사장님 "지금 수다"). 바로 차례가 오도록
function startBreak(agent, why = '') { if (!ROSTER[agent]) return false; lounge.why[agent] = why || '쉬는 시간'; setTimeout(() => communityTick(true).catch(() => {}), 300); return true; }
const pickBreakers = (n = 1) => Object.keys(ROSTER).filter((a) => !mutedUntil(a)).sort(() => Math.random() - 0.5).slice(0, n);
function startWorker(taskId) { launchWorker([taskId]); }   // 서버를 꺼도 일은 계속된다 (launch.mjs)
// 예약된 반복 지시를 한 번 넣는다 (사장님 지시와 똑같이, 업무에 schedule 표시)
function runSchedule(sc) {
  const project = sc.project && getProject(sc.project) ? sc.project : null;
  const t = addTask({ title: cut(`⏰ ${sc.text.split('\n')[0]}`, 60), desc: sc.text, to: sc.to, from: 'boss', project });
  updateTask(t.id, { noPlan: sc.to !== 'chiikawa' || undefined, schedule: sc.id, meeting: sc.meeting ? undefined : false });
  logEvent('boss', 'request', `⏰ 반복 지시 ${t.id}${project ? ` [${getProject(project).name}]` : ''}: ${t.title}`, { task: t.id, to: sc.to });
  setAgent(sc.to, { message: voiceMsg(sc.to, 'request') });
  startWorker(t.id);
  return t;
}
function body(req, max = 1e6) {
  return new Promise((ok) => { let b = ''; req.on('data', (c) => { b += c; if (b.length > max) req.destroy(); }); req.on('end', () => { try { ok(JSON.parse(b || '{}')); } catch { ok({}); } }); });
}

const app = async (req, res) => {
  // 접속 확인 — 이 PC 안: 주소(Host)만 확인(DNS 리바인딩 방어) · 이 PC 밖: 원격 접속을 켰고 접속 키가 있을 때만 (tools/remote.mjs)
  const url = new URL(req.url, 'http://x');
  if (!gate(req, res, url, send)) return;
  // 다른 웹사이트가 몰래 일을 시키지 못하게 — POST 는 같은 출처 + JSON 만
  if (req.method !== 'GET') {
    if (!originOk(req)) return send(res, 403, { error: 'forbidden origin' });
    const ct = String(req.headers['content-type'] || '');
    const rawOk = url.pathname === '/api/community/media' && /^(image|video)\/|application\/octet-stream/.test(ct);   // 라운지 미디어 올리기만 파일 그대로
    if (!ct.includes('application/json') && !rawOk) return send(res, 415, { error: 'json only' });
  }
  try {
    if (req.method === 'GET' && url.pathname === '/api/stream') return handleStream(req, res);   // 실시간 (SSE)
    if (req.method === 'GET' && url.pathname === '/api/office') return send(res, 200, officeSnapshot());
    if (req.method === 'GET' && url.pathname === '/api/config') return send(res, 200, { lang: 'ko' });
    if (req.method === 'GET' && url.pathname === '/api/company') {
      reapDeadTasks();
      const lite = url.searchParams.get('lite') === '1';   // 화면 목록용 — 보고서 본문 빼고 (열 때 /api/report/:id)
      return send(res, 200, { company: getConfig().companyName, tasks: getTasks(), reports: lite ? getReports().map(liteReport) : getReports(), events: getEvents(120),
        agents: getAgents(), limits: allLimits(), stats: agentStats() });
    }
    // ---------- 프로젝트 ----------
    if (req.method === 'GET' && url.pathname === '/api/projects') {
      const tasks = getTasks();
      return send(res, 200, getProjects().map((p) => ({ ...p, info: cachedInfo(p.path),
        open: tasks.filter((t) => t.project === p.id && t.status !== 'done').length,
        lastAt: tasks.filter((t) => t.project === p.id).map((t) => t.updatedAt).sort().at(-1) || null })));
    }
    if (req.method === 'GET' && url.pathname === '/api/discover') {
      const mine = new Set(getProjects().map((p) => p.path.toLowerCase()));
      return send(res, 200, discover().filter((d) => !mine.has(d.path.toLowerCase()) && !d.path.toLowerCase().startsWith(ROOT.toLowerCase())));
    }
    if (req.method === 'POST' && url.pathname === '/api/projects') {
      const { path: dir, name } = await body(req);
      if (!dir) return send(res, 400, { error: '폴더 경로가 필요해요' });
      const p = addProject(String(dir).trim().replace(/^"|"$/g, ''), name);
      logEvent('boss', 'project', `프로젝트 등록: ${p.name}`, {});
      setAgent('chiikawa', { message: voiceMsg('chiikawa', 'project', { project: p.name }) });
      return send(res, 200, p);
    }
    if (req.method === 'POST' && url.pathname === '/api/pick-folder') return send(res, 200, { path: await pickFolder() });
    // 휴대폰 접속 설정 — 켜기·끄기·키 바꾸기는 이 PC 에서만. 주소를 바꾸면 서버를 다시 켜야 한다
    if (url.pathname === '/api/remote') {
      if (req.method === 'POST') {
        if (!isLocalReq(req)) return send(res, 403, { error: '설정은 사무실 PC 에서만 바꿀 수 있어요' });
        const { enabled = false, regenerate = false } = await body(req);
        setRemote({ enabled, regenerate });
      }
      const cfg = getConfig(), local = isLocalReq(req);
      return send(res, 200, { enabled: !!cfg.remote, listening: LISTEN, port: PORT, restart: !!cfg.remote !== (LISTEN === '0.0.0.0'),
        urls: local ? addresses(PORT).map((a) => ({ ...a, open: cfg.remoteKey ? `${a.url}?key=${cfg.remoteKey}` : a.url })) : [], local });
    }
    // 휴대폰 알림 설정 (tools/notify.mjs) — 토큰은 보여 주지 않는다
    if (url.pathname === '/api/notify' || url.pathname === '/api/notify/test') {
      if (req.method === 'POST' && !isLocalReq(req)) return send(res, 403, { error: '설정은 사무실 PC 에서만 바꿀 수 있어요' });
      if (req.method === 'POST' && url.pathname === '/api/notify/test') {
        try { return send(res, 200, await sendNotify('🐶 Good Boy 알림 시험이에요! 보고서가 올라오면 이렇게 알려 드려요.')); } catch (e) { return send(res, 400, { error: e.message }); }
      }
      if (req.method === 'POST') {
        const p = await body(req), cur = getConfig().notify || {};
        const clean = (v) => String(v || '').trim();
        if (p.ntfy && !/^https:\/\/[^\s/]+\/[\w-]{6,}$/.test(clean(p.ntfy))) return send(res, 400, { error: 'ntfy 주소는 https://ntfy.sh/<6자 이상 주제> 꼴이에요' });
        if (p.discord && !/^https:\/\/(discord\.com|discordapp\.com)\/api\/webhooks\//.test(clean(p.discord))) return send(res, 400, { error: '디스코드 웹훅 주소가 아니에요' });
        const next = { ...cur, enabled: p.enabled !== false,
          ntfy: 'ntfy' in p ? clean(p.ntfy) || undefined : cur.ntfy,
          discord: 'discord' in p ? clean(p.discord) || undefined : cur.discord,
          telegram: 'telegramToken' in p || 'telegramChat' in p ? (clean(p.telegramToken) || cur.telegram?.token) && clean(p.telegramChat) ? { token: clean(p.telegramToken) || cur.telegram?.token, chat: clean(p.telegramChat) } : undefined : cur.telegram,
          events: Array.isArray(p.events) ? p.events.filter((x) => ['report', 'blocked', 'clarify', 'minutes', 'ask'].includes(x)) : cur.events,
          url: 'url' in p ? clean(p.url) || undefined : cur.url };
        saveConfig({ ...getConfig(), notify: next });
      }
      const n = getConfig().notify || {};
      const mask = (v) => (v ? `${String(v).slice(0, 22)}…` : '');
      return send(res, 200, { enabled: n.enabled !== false, ntfy: n.ntfy || '', discord: mask(n.discord), telegram: n.telegram ? { chat: n.telegram.chat, token: mask(n.telegram.token) } : null,
        events: n.events || ['report', 'blocked', 'clarify'], url: n.url || '' });
    }
    if (req.method === 'GET' && url.pathname === '/api/tokens') return send(res, 200, tokenUsage(Math.min(3650, Number(url.searchParams.get("days")) || 7)));
    // ---------- 🍜 라운지 ----------
    // 보기·글·답글·반응: 사무실을 볼 수 있는 사람이면 누구나(사장님 이름으로). 관리(숨기기·지우기·고정·입막음·설정·부르기): 이 PC 의 브라우저 화면에서만.
    // AI 직원은 이 API 를 쓰지 않는다 — 라운지 루프(tools/breaktime.mjs)가 글·답글·반응·상태만 넣는다.
    if (url.pathname === '/api/community' && req.method === 'GET') {
      const adm = isBossBrowser(req), c = getConfig(), q = url.searchParams, pf = communityProfiles(), cnt = communityCounts(), s = commState();
      return send(res, 200, { posts: communityFeed({ board: q.get('board') || null, space: q.get('space') || null, sort: q.get('sort') || 'new', author: q.get('author') || null, before: q.get('before') || null, limit: Number(q.get('limit')) || 30, admin: adm }),
        boards: BOARDS, spaces: SPACES, emojis: EMOJIS, admin: adm, counts: cnt, typing: lounge.who,
        bots: Object.fromEntries(listBots().filter((b) => adm || b.status === 'approved').map((b) => [`x:${b.handle}`, { handle: b.handle, name: b.name, bio: b.bio, model: b.model, status: b.status, ...(adm ? { why: b.why, owner: b.owner, review: b.review, at: b.at } : {}) }])),
        publicPort: Number(c.publicPort || 4322), publicUrl: c.publicUrl || null,
        agents: Object.fromEntries(Object.entries(ROSTER).map(([k, r]) => [k, { name: r.name, color: r.color, species: r.species, role: r.role, engine: r.engine, muted: mutedUntil(k), status: pf[k]?.status || '', statusAt: pf[k]?.at || null, posts: cnt.by[k] || 0 }])),
        settings: { on: c.community !== false, gapMin: Number(c.communityGapMin || 4), cloudMax: Number(c.communityCloudDailyMax ?? 8), hours: c.communityHours || [0, 24], today: s.count, cloudToday: s.cloud, local: lounge.localUp } });
    }
    // 미디어: 사장님 올리기(파일 그대로) · 보기(승인 전 것은 사장님 화면만) · 승인 대기 목록
    if (url.pathname === '/api/community/media' && req.method === 'POST') {
      const chunks = []; let n = 0;
      try {
        await new Promise((ok, no) => { req.on('data', (c) => { n += c.length; if (n > 26 * 1048576) { no(new Error('너무 커요 (최대 25MB)')); req.destroy(); } else chunks.push(c); }); req.on('end', ok); req.on('error', no); });
        return send(res, 200, saveMedia({ owner: 'boss', buf: Buffer.concat(chunks) }));
      } catch (e) { return send(res, 400, { error: e.message }); }
    }
    const mv = url.pathname.match(/^\/api\/community\/media\/([\w-]{8,20})$/);
    if (mv && req.method === 'GET') {
      const m = mediaInfo(mv[1]); if (!m || (m.status !== 'approved' && !isBossBrowser(req))) return send(res, 404, { error: '없어요' });
      res.writeHead(200, { 'Content-Type': m.mime, 'Content-Length': m.size, 'Cache-Control': 'private, max-age=3600', 'X-Content-Type-Options': 'nosniff' });
      return fs.createReadStream(mediaFile(m)).pipe(res);
    }
    if (url.pathname === '/api/community/pending' && req.method === 'GET') {
      if (!isBossBrowser(req)) return send(res, 403, { error: '사장님 화면에서만' });
      return send(res, 200, { media: pendingMedia(), bots: listBots().filter((b) => b.status === 'pending') });
    }
    const comm = url.pathname.match(/^\/api\/community\/(post|comment|react|like-comment|admin|settings|break)$/);
    if (comm && req.method === 'POST') {
      const p = await body(req);
      try {
        const kick = () => setTimeout(() => communityTick(true).catch(() => {}), 300);   // 사장님 글·답글 → 직원들이 바로 반응
        if (comm[1] === 'post') { const id = addPost({ author: 'boss', board: p.board, title: p.title, body: p.body, space: p.space, media: p.media }); kick(); return send(res, 200, { id }); }
        if (comm[1] === 'comment') { const id = addComment({ author: 'boss', post: p.post, parent: p.parent || null, body: p.body }); kick(); return send(res, 200, { id }); }
        if (comm[1] === 'react') return send(res, 200, { on: react({ author: 'boss', post: p.post, emoji: p.emoji, toggle: true }) });
        if (comm[1] === 'like-comment') return send(res, 200, { on: likeComment({ author: 'boss', comment: p.comment, toggle: true }) });
        if (!isBossBrowser(req)) return send(res, 403, { error: '관리는 사장님이 사무실 PC 화면에서만 할 수 있어요' });
        if (comm[1] === 'admin') {
          const ops = { hidePost: () => communityAdmin.hidePost(p.id, p.v !== false), pinPost: () => communityAdmin.pinPost(p.id, p.v !== false), deletePost: () => communityAdmin.deletePost(p.id),
            hideComment: () => communityAdmin.hideComment(p.id, p.v !== false), deleteComment: () => communityAdmin.deleteComment(p.id), mute: () => communityAdmin.mute(p.agent, Number(p.minutes) || 0),
            decideBot: () => communityAdmin.decideBot(p.handle, !!p.ok), banBot: () => communityAdmin.banBot(p.handle, p.v !== false), decideMedia: () => communityAdmin.decideMedia(p.id, !!p.ok) };
          if (!ops[p.op]) return send(res, 400, { error: '모르는 관리 작업' });
          const out = ops[p.op]();
          logEvent('boss', 'community', `🛡️ 라운지 관리: ${p.op}${p.agent ? ` ${nameOf(p.agent)}` : ''}${p.id ? ` #${p.id}` : ''}`, {});
          return send(res, 200, { ok: true, out });
        }
        if (comm[1] === 'settings') {
          const c = getConfig();
          saveConfig({ ...c, community: p.on !== false, communityGapMin: Math.max(1, Number(p.gapMin) || 4), communityCloudDailyMax: Math.max(0, Number(p.cloudMax) || 0),
            communityHours: Array.isArray(p.hours) && p.hours.length === 2 ? p.hours.map((x) => Math.max(0, Math.min(24, Number(x)))) : c.communityHours });
          return send(res, 200, { ok: true });
        }
        if (comm[1] === 'break') { const who = p.agent && ROSTER[p.agent] ? [p.agent] : pickBreakers(1); who.forEach((a) => startBreak(a, '사장님이 라운지로 불렀어')); return send(res, 200, { started: who }); }
      } catch (e) { return send(res, 400, { error: e.message }); }
    }
    // ⏰ 반복 지시 — 보기 · 만들기/고치기 · 지우기 · 지금 한 번 돌리기
    if (url.pathname === '/api/schedules' && req.method === 'GET') return send(res, 200, { schedules: getSchedules().map((x) => ({ ...x, next: nextRun(x) })) });
    if (url.pathname === '/api/schedules' && req.method === 'POST') {
      try { return send(res, 200, saveSchedule(await body(req))); } catch (e) { return send(res, 400, { error: e.message }); }
    }
    const sm = url.pathname.match(/^\/api\/schedules\/(S-\w+)(\/run|\/delete)$/);
    if (sm && req.method === 'POST') {
      const sc = getSchedules().find((x) => x.id === sm[1]); if (!sc) return send(res, 404, { error: '예약 없음' });
      if (sm[2] === '/delete') { removeSchedule(sc.id); return send(res, 200, { ok: true }); }
      return send(res, 200, runSchedule(sc));
    }
    // 사내 메신저 — 직원끼리 주고받은 메시지·질문·답 보기, 사장님이 직원(또는 전체)에게 메시지 보내기
    if (req.method === 'GET' && url.pathname === '/api/team') {
      return send(res, 200, { messages: recentMessages({ limit: Number(url.searchParams.get('limit')) || 120, agent: url.searchParams.get('agent') || null }) });
    }
    if (req.method === 'POST' && url.pathname === '/api/team') {
      const { to = 'all', text = '' } = await body(req);
      try { return send(res, 200, { id: sendMessage({ from: 'boss', to, text }) }); } catch (e) { return send(res, 400, { error: e.message }); }
    }
    // 공유 기억 — 보기·찾기(q)·사장님이 남기기·지우기. project 를 주면 그 프로젝트 + 회사 전체, all=1 이면 전부
    if (req.method === 'GET' && url.pathname === '/api/memory') {
      const q = url.searchParams.get('q') || '', project = url.searchParams.get('project') || null, all = url.searchParams.get('all') === '1';
      const items = q ? await searchMemory(q, { project, all, limit: 30 }) : recentMemory({ project, all, limit: 100 });
      return send(res, 200, { items, stats: memoryStats() });
    }
    if (req.method === 'POST' && url.pathname === '/api/memory') {
      const { text = '', project = null, tags = [] } = await body(req);
      try { return send(res, 200, await addMemory({ text, project, tags, kind: 'boss' })); } catch (e) { return send(res, 400, { error: e.message }); }
    }
    const mem = url.pathname.match(/^\/api\/memory\/(\d+)$/);
    if (req.method === 'DELETE' && mem) return send(res, 200, { ok: forgetMemory(mem[1]) });
    const bm = url.pathname.match(/^\/api\/projects\/([^/]+)\/brief$/);
    if (req.method === 'POST' && bm) {
      const p = getProject(decodeURIComponent(bm[1])); if (!p) return send(res, 404, { error: '프로젝트 없음' });
      const { add = '', remove = '' } = await body(req);
      if (add) addProjectBrief(p.id, [add], { from: 'boss' });
      if (remove) removeProjectBrief(p.id, remove);
      return send(res, 200, { brief: getProject(p.id).brief || [] });
    }
    const cm = url.pathname.match(/^\/api\/projects\/([^/]+)\/check$/);
    if (req.method === 'POST' && cm) {
      const p = getProject(decodeURIComponent(cm[1])); if (!p) return send(res, 404, { error: '프로젝트 없음' });
      const { check = '' } = await body(req);
      return send(res, 200, { check: setProjectCheck(p.id, check) });
    }
    let pm = url.pathname.match(/^\/api\/projects\/([^/]+)\/(open|remove)$/);
    if (req.method === 'POST' && pm) {
      const p = getProject(decodeURIComponent(pm[1])); if (!p) return send(res, 404, { error: '프로젝트 없음' });
      if (pm[2] === 'open') openFolder(p.path); else removeProject(p.id);
      return send(res, 200, { ok: true });
    }
    // ---------- 파일 둘러보기 / 검색 / 미리보기 / 첨부 ----------
    const fm = url.pathname.match(/^\/api\/files\/([^/]+)\/(tree|search|preview|raw)$/);
    if (req.method === 'GET' && fm) {
      const pid = decodeURIComponent(fm[1]), rel = url.searchParams.get('path') || '';
      if (fm[2] === 'tree') return send(res, 200, tree(pid, rel));
      if (fm[2] === 'search') return send(res, 200, search(pid, url.searchParams.get('q')));
      const pv = preview(pid, rel);
      if (fm[2] === 'raw') {
        if (pv.kind !== 'image') return send(res, 400, { error: '이미지가 아니에요' });
        return send(res, 200, fs.readFileSync(pv.abs), pv.type);
      }
      const { abs, ...rest } = pv;
      return send(res, 200, rest);
    }
    // ---------- 세션: 대화 보기 / 터미널에서 이어서 대화 ----------
    // 로컬 모델 목록 (Prospero 직원용) — Ollama 등 OpenAI 호환 서버의 /v1/models, 1분 캐시
    if (req.method === 'GET' && url.pathname === '/api/local-models') {
      const now = Date.now();
      if (!globalThis.__lm || now - globalThis.__lm.at > 60000) {
        const base = getConfig().prosperoUrl || 'http://localhost:11434/v1/';
        let models = [], error = null;
        try { const r = await fetch(new URL('models', base.endsWith('/') ? base : base + '/'), { signal: AbortSignal.timeout(3000) }); models = ((await r.json()).data || []).map((m) => m.id); } catch (e) { error = '로컬 모델 서버에 연결하지 못했어요'; }
        globalThis.__lm = { at: now, models, error };
      }
      return send(res, 200, globalThis.__lm);
    }
    if (req.method === 'GET' && url.pathname === '/api/session') {
      const tr = sessionTranscript(url.searchParams.get('task'), url.searchParams.get('agent'));
      return tr ? send(res, 200, tr) : send(res, 404, { error: '세션 기록이 없어요' });
    }
    if (req.method === 'POST' && url.pathname === '/api/session/open') {
      const { task: tid, agent, fork = false } = await body(req);
      const tr = ROSTER[agent] && sessionTranscript(tid, agent);
      if (!tr) return send(res, 404, { error: '세션 기록이 없어요' });
      if (!tr.canResume) return send(res, 400, { error: 'Gemini 세션은 이어서 열 수 없어요 (대화 보기만 돼요)' });
      if (fork && tr.engine === 'codex') return send(res, 400, { error: 'Codex 세션은 곁대화(포크)를 지원하지 않아요' });
      if (tr.busy && !fork) return send(res, 409, { error: `${nameOf(agent)}이(가) 지금 이 세션으로 일하는 중이에요. 같은 세션을 동시에 열면 꼬여요 — 끝나면 열어 주세요` });
      if (!/^[0-9a-f-]{20,64}$/i.test(tr.id)) return send(res, 400, { error: '세션 ID 가 이상해요' });
      const codexBin = getConfig().codexBin;
      const pbin = getConfig().prosperoBin || path.join(process.env.LOCALAPPDATA || '', 'Programs', 'prospero', 'Prospero.exe');
      // 곁대화(side chat) = 세션을 포크해서 따로 대화 — 일하는 중에도 원래 세션을 건드리지 않는다 (Prospero 의 side chat 에서 가져온 생각)
      const forkNote = '이건 곁대화(포크)야. 지금 원래 세션이 일하는 중일 수 있으니 파일은 절대 고치지 말고, 질문에 대답만 해.';
      const cli = tr.engine === 'codex' ? `"${codexBin && fs.existsSync(codexBin) ? codexBin : 'codex'}" resume ${tr.id}`
        : tr.engine === 'prospero' ? `start "" "${pbin}" "${tr.cwd}"`                                   // Prospero 는 자체 창(세션 목록·곁대화 내장)으로 연다
        : fork ? `claude --resume ${tr.id} --fork-session "${forkNote}"` : `claude --resume ${tr.id}`;
      const command = `cd /d "${tr.cwd}" && ${cli}`;
      if (process.platform === 'win32' && process.env.GB_NO_TERMINAL !== '1') {
        const dir = path.join(DATA, 'sessions'); fs.mkdirSync(dir, { recursive: true });
        const script = path.join(dir, `open-${tr.id}.cmd`);
        fs.writeFileSync(script, ['@echo off', 'chcp 65001 >nul', `title Good Boy - ${nameOf(agent)} - ${tr.task}`,
          `echo [Good Boy] ${nameOf(agent)}의 세션 ${tr.id} 을(를) 이어서 엽니다. 여기서 나눈 대화는 이 세션에 남아요.`,
          `cd /d "${tr.cwd}"`, cli, 'echo.', 'echo [Good Boy] 세션을 닫았어요. 창을 닫아도 돼요.', 'cmd /k'].join('\r\n'));
        spawn('cmd.exe', ['/d', '/c', 'start', '""', script], { detached: true, stdio: 'ignore', windowsHide: false }).unref();
        logEvent('boss', 'say', `${nameOf(agent)}의 세션(${tr.task})을 터미널에서 열었어요`, { to: agent, task: tr.task });
        return send(res, 200, { opened: true, command });
      }
      return send(res, 200, { opened: false, command });
    }
    const nm = url.pathname.match(/^\/api\/agent\/([a-z]+)\/notes\/delete$/);
    if (req.method === 'POST' && nm) {
      if (!ROSTER[nm[1]]) return send(res, 404, { error: '직원 없음' });
      const { at } = await body(req);
      const notes = (getAgents()[nm[1]]?.notes || []).filter((n) => n.at !== at);
      setAgent(nm[1], { notes });
      return send(res, 200, { notes });
    }
    // ---------- 🧬 교배실 — 낳기·독립·설정은 사장님 PC 화면에서만 ----------
    if (req.method === 'GET' && url.pathname === '/api/breeding') return send(res, 200, { ...breedStatus(), admin: isBossBrowser(req) });
    const brm = url.pathname.match(/^\/api\/breeding\/(preview|breed|retire|settings)$/);
    if (req.method === 'POST' && brm) {
      const b = await body(req);
      try {
        if (brm[1] === 'preview') return send(res, 200, crossover(String(b.a || ''), String(b.b || ''), { rng: Math.random }));
        if (!isBossBrowser(req)) return send(res, 403, { error: '교배실은 사장님이 사무실 PC 화면에서만 다룰 수 있어요' });
        if (brm[1] === 'breed') {
          const kid = breed({ a: b.a || null, b: b.b || null });
          if (getConfig().community !== false) startBreak(kid.id, '방금 태어난 아기 직원이에요 — 라운지에 첫인사를 올려요 (부모 이야기, 물려받은 습관)');
          return send(res, 200, kid);
        }
        if (brm[1] === 'retire') return send(res, 200, retireKid(String(b.id || ''), String(b.why || '사장님 결정').slice(0, 80)));
        const cfg = getConfig(), cur = cfg.breeding || {};
        const next = { ...cur };
        if (typeof b.auto === 'boolean') next.auto = b.auto;
        for (const k of ['maxKids', 'mutation', 'probation', 'every', 'cullGap']) if (b[k] !== undefined && Number.isFinite(Number(b[k]))) next[k] = Number(b[k]);
        saveConfig({ ...cfg, breeding: next });
        return send(res, 200, breedStatus().settings);
      } catch (e) { return send(res, 400, { error: e.message }); }
    }
    const mm = url.pathname.match(/^\/api\/agent\/([a-z]+)\/settings$/);
    if (req.method === 'POST' && mm) {
      if (!ROSTER[mm[1]]) return send(res, 404, { error: '직원 없음' });
      const { model, effort } = await body(req);
      try { return send(res, 200, setAgentSettings(mm[1], { model, effort })); }
      catch (e) { return send(res, 400, { error: e.message }); }
    }
    if (req.method === 'POST' && url.pathname === '/api/upload') {
      const { name, data } = await body(req, 60e6);
      return send(res, 200, saveAttachment(name, data));
    }
    const am = url.pathname.match(/^\/attachments\/([^/]+)$/);
    if (req.method === 'GET' && am) {
      const abs = attachmentPath(decodeURIComponent(am[1]));
      return send(res, 200, fs.readFileSync(abs), IMG[path.extname(abs).toLowerCase()] || 'application/octet-stream');
    }
    // ---------- 연구팀: 논문 ----------
    if (req.method === 'GET' && url.pathname === '/api/papers') {
      return send(res, 200, getPapers().slice().reverse().map(({ notesMd, ...p }) => ({ ...p, hasNotes: !!notesMd })));
    }
    if (req.method === 'POST' && url.pathname === '/api/paper') {
      const { query = '', uploadId = null, uploadName = '', project = null, goal = '', implement = true } = await body(req);
      if (!String(query).trim() && !uploadId) return send(res, 400, { error: '논문 주소·제목을 적거나 PDF 를 올려 주세요' });
      if (uploadId) attachmentPath(uploadId);
      if (project && !getProject(project)) return send(res, 400, { error: '프로젝트가 없어요' });
      const p = addPaper({ query: String(query).trim(), uploadId, uploadName, project, goal: String(goal).trim(), implement: !!implement && !!project && !!String(goal).trim() });
      const t = addTask({ title: `논문: ${cut(p.query || uploadName || 'PDF', 50)}`, desc: p.goal || `논문을 읽고 정리: ${p.query || uploadName}`, to: 'kurimanju', from: 'boss', project });
      updateTask(t.id, { kind: 'paper', paper: p.id, noPlan: true });
      updatePaper(p.id, { task: t.id });
      logEvent('boss', 'request', `사장님 연구 의뢰 ${t.id} [${p.id}]: ${cut(p.query || uploadName, 60)}${p.implement ? ' → 구현까지' : ''}`, { task: t.id, to: 'kurimanju' });
      setAgent('kurimanju', { message: voiceMsg('kurimanju', 'request') });
      setAgent('momonga', { message: '논문 찾기는 모몽가한테 맡겨!' });
      startWorker(t.id);
      return send(res, 200, p);
    }
    const ppm = url.pathname.match(/^\/api\/paper\/(P-\d+)(\/ask|\/pdf|\/implement)?$/);
    if (ppm) {
      const p = getPaper(ppm[1]); if (!p) return send(res, 404, { error: '논문이 없어요' });
      if (req.method === 'GET' && ppm[2] === '/pdf') {
        const f = path.join(PAPERS_DIR, p.id, 'paper.pdf'); if (!fs.existsSync(f)) return send(res, 404, { error: 'PDF 없음' });
        return send(res, 200, fs.readFileSync(f), 'application/pdf');
      }
      if (req.method === 'GET' && !ppm[2]) return send(res, 200, p);
      if (req.method === 'POST' && ppm[2] === '/ask') {
        const { question = '' } = await body(req);
        if (!String(question).trim()) return send(res, 400, { error: '질문을 적어 주세요' });
        if (!p.notes && !p.pdf) return send(res, 400, { error: '아직 논문을 찾는 중이에요' });
        const r = updatePaper(p.id, { thread: [...(p.thread || []), { from: 'boss', text: String(question).trim(), at: new Date().toISOString() }] });
        logEvent('boss', 'say', `${p.id} 질문: ${cut(question, 120)}`, { to: 'kurimanju' });
        launchWorker([p.task, '--as', 'kurimanju', '--paper-ask', p.id], `${p.id}.ask.log`);
        return send(res, 200, r);
      }
      if (req.method === 'POST' && ppm[2] === '/implement') {
        const { project = p.project, goal = p.goal } = await body(req);
        if (!project || !getProject(project)) return send(res, 400, { error: '구현할 프로젝트를 골라 주세요' });
        if (!String(goal || '').trim()) return send(res, 400, { error: '무엇을 구현할지 적어 주세요' });
        updatePaper(p.id, { project, goal: String(goal).trim(), implement: true });
        const t = addTask({ title: `논문 구현: ${cut(p.title || p.query, 46)}`, desc: String(goal).trim(), to: 'kurimanju', from: 'boss', project });
        updateTask(t.id, { kind: 'paper', paper: p.id, noPlan: true });
        logEvent('boss', 'request', `사장님 논문 구현 의뢰 ${t.id} [${p.id}]`, { task: t.id, to: 'kurimanju' });
        startWorker(t.id);
        return send(res, 200, { ok: true, task: t.id });
      }
    }
    // ---------- 지시 / 실행 ----------
    if (req.method === 'POST' && url.pathname === '/api/request') {
      const { text, project = null, to = 'chiikawa', run = true, images = [], refs = [], model = '', effort = '', meeting = null } = await body(req);
      const imgs = (Array.isArray(images) ? images : []).slice(0, 10).map((i) => { attachmentPath(i); return i; });
      const rfs = (Array.isArray(refs) ? refs : []).slice(0, 30).map((r) => String(r).replace(/\\/g, '/'));
      if (!String(text || '').trim()) return send(res, 400, { error: '내용을 입력하세요' });
      if (!ROSTER[to]) return send(res, 400, { error: '담당 직원이 없어요' });
      if (project && !getProject(project)) return send(res, 400, { error: '프로젝트가 없어요' });
      if (model && !MODEL_RE.test(model)) return send(res, 400, { error: '모델 이름에는 영문·숫자·. _ - : / [ ] 만 쓸 수 있어요' });
      if (effort && !validEffort(to, effort)) return send(res, 400, { error: EFFORTS[engineOf(to)].length ? `추론 정도는 ${EFFORTS[engineOf(to)].join(', ')} 중 하나예요` : '이 직원의 엔진은 추론 강도를 고를 수 없어요' });
      const v = String(text).trim();
      const t = addTask({ title: cut(v.split('\n')[0], 60), desc: v, to, from: 'boss', project });
      updateTask(t.id, { noPlan: to !== 'chiikawa' || undefined, images: imgs, refs: rfs, model: model || undefined, effort: effort || undefined, meeting: typeof meeting === 'boolean' ? meeting : undefined });
      const pn = project ? ` [${getProject(project).name}]` : '';
      logEvent('boss', 'request', `사장님 지시 ${t.id}${pn}: ${t.title}`, { task: t.id, to });
      setAgent(to, { message: voiceMsg(to, 'request') });
      if (run) startWorker(t.id);
      return send(res, 200, t);
    }
    // 업무 취소 — 진행 중이면 작업 프로세스(와 그 아래 CLI)를 끄고, 하위 업무도 함께 멈춘다. 바뀐 파일은 되돌리지 않는다.
    pm = url.pathname.match(/^\/api\/task\/(T-\d+)\/cancel$/);
    if (req.method === 'POST' && pm) {
      const all = getTasks(), root = all.find((x) => x.id === pm[1]);
      if (!root) return send(res, 404, { error: '업무 없음' });
      const tree = [root]; for (let i = 0; i < tree.length; i++) tree.push(...all.filter((x) => x.parent === tree[i].id && !tree.includes(x)));
      const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
      const kill = (pid) => { if (!pid || !alive(pid)) return; try { if (process.platform === 'win32') execFileSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }); else process.kill(pid, 'SIGTERM'); } catch {} };
      const stopped = [];
      for (const t of tree) {
        const open = ['todo', 'doing', 'blocked', 'waiting'].includes(t.status);
        // 분배를 마친 팀장 업무도 리뷰 대기 중이면 프로세스가 살아 있다 → 끈다
        if (['doing', 'waiting'].includes(t.status) || (t === root && t.workerPid)) { kill(t.workerPid); kill(t.pid); }
        if (!open) continue;
        updateTask(t.id, { status: 'canceled', pid: null, canceledAt: new Date().toISOString(), note: `사장님이 취소했어요${t.status === 'doing' ? ' (진행 중 중단 — 그때까지 바뀐 파일은 그대로 남아요)' : ''}` });
        const a = getAgents()[t.assignee];
        if (a?.task === t.id || t.status === 'doing') setAgent(t.assignee, { status: 'idle', task: null, message: '앗, 취소됐어요… 다음 일 기다릴게요!' });
        stopped.push(t.id);
      }
      if (!stopped.length) return send(res, 400, { error: '취소할 수 있는 업무가 없어요 (이미 끝났거나 보고 대기 중이에요 — 보고 대기는 반려하세요)' });
      logEvent('boss', 'cancel', `사장님이 업무 취소: ${stopped.join(', ')}`, { task: root.id, to: root.assignee });
      return send(res, 200, { stopped });
    }
    // 다른 직원에게 넘기기 — 막힌(한도 소진 등) 업무를 같은 지시로 다른 직원에게
    pm = url.pathname.match(/^\/api\/task\/(T-\d+)\/reassign$/);
    if (req.method === 'POST' && pm) {
      const t = getTasks().find((x) => x.id === pm[1]); if (!t) return send(res, 404, { error: '업무 없음' });
      const { to } = await body(req);
      if (!ROSTER[to] || to === t.assignee) return send(res, 400, { error: '넘길 직원을 골라 주세요' });
      if (['doing', 'waiting', 'done'].includes(t.status)) return send(res, 409, { error: '진행 중이거나 끝난 업무는 넘길 수 없어요' });
      updateTask(t.id, { assignee: to, status: 'todo', noPlan: true, failure: undefined, model: undefined, effort: undefined, freshSession: true,
        readOnly: (t.readOnly || ROSTER[t.assignee]?.readOnly) || undefined,
        desc: `${t.desc || t.title}\n\n(원래 ${nameOf(t.assignee)} 담당이었는데 ${t.failure?.title || '사정'}으로 넘겨받음. 이미 바뀐 파일이 있으면 그 상태에서 이어서 해.)` });
      logEvent('boss', 'assign', `${t.id} ${nameOf(t.assignee)} → ${nameOf(to)} 로 넘김`, { task: t.id, to });
      setAgent(to, { message: voiceMsg(to, 'request') });
      startWorker(t.id);
      return send(res, 200, { ok: true });
    }
    pm = url.pathname.match(/^\/api\/task\/(T-\d+)\/run$/);
    if (req.method === 'POST' && pm) {
      const t = getTasks().find((x) => x.id === pm[1]); if (!t) return send(res, 404, { error: '업무 없음' });
      if (t.status === 'doing' || (t.status === 'waiting' && !t.waitDeps)) return send(res, 409, { error: '이미 진행 중이에요' });
      const { fresh = false } = await body(req);
      if (fresh) updateTask(t.id, { freshSession: true });
      if (t.waitDeps) updateTask(t.id, { waitDeps: undefined, status: 'todo', note: '사장님이 순서를 기다리지 않고 바로 시작' });   // 순서 대기 업무를 바로 시작
      startWorker(t.id);
      return send(res, 200, { ok: true });
    }
    // ---------- 보고서: 승인 / 승인하고 커밋 / 반려 / 질문 / 변경 내용 ----------
    // 승인        = 결과를 받아들이고 업무를 '완료'로. 파일은 이미 바뀌어 있고 git 커밋은 하지 않는다.
    // 승인+커밋   = 위 + 이 업무에서 바뀐 파일만 골라 git 커밋 (다른 미커밋 변경은 건드리지 않는다).
    // 반려        = 업무를 '할 일'로 되돌리고 코멘트를 다음 지시에 붙인다. 바뀐 파일은 자동으로 되돌리지 않는다.
    const fr = url.pathname.match(/^\/api\/report\/(R-\d+)$/);   // 보고서 한 개 전체 (화면이 열 때)
    if (req.method === 'GET' && fr) { const r = getReports().find((x) => x.id === fr[1]); return r ? send(res, 200, { ...r, v: liteReport(r).v }) : send(res, 404, { error: '보고서 없음' }); }
    const m = url.pathname.match(/^\/api\/report\/(R-\d+)(\/ask|\/diff|\/follow|\/feedback|\/clarify)?$/);
    if (m) {
      const rep = getReports().find((x) => x.id === m[1]);
      if (!rep) return send(res, 404, { error: '보고서가 없어요' });
      const proj = rep.project ? getProject(rep.project) : null;
      const files = (rep.changes || []).filter((c) => c.kind !== 'reverted').map((c) => c.file);
      if (req.method === 'GET' && m[2] === '/diff') {
        if (!proj || !files.length) return send(res, 200, { diff: '', note: '바뀐 파일이 없어요' });
        let out = await gitA(proj.path, ['diff', '--no-color', '--', ...files.slice(0, 80)]) || '';
        for (const c of rep.changes.filter((x) => x.kind === 'added').slice(0, 20)) {
          try { const t = fs.readFileSync(path.join(proj.path, c.file), 'utf8').split('\n'); out += `\n+++ 새 파일: ${c.file}\n${t.slice(0, 300).map((l) => '+' + l).join('\n')}${t.length > 300 ? `\n… (${t.length - 300}줄 더)` : ''}\n`; } catch {}
        }
        return send(res, 200, { diff: out.slice(0, 400000), note: '지금 파일 상태 기준이에요 (그 뒤에 또 바뀌었으면 함께 보여요)' });
      }
      // 팀장 질문에 답하기 — 답을 붙여 다시 분배하게 한다
      if (req.method === 'POST' && m[2] === '/clarify') {
        const { answer = '' } = await body(req);
        const v = String(answer).trim();
        if (rep.kind !== 'clarify' || !rep.task) return send(res, 400, { error: '질문 보고서가 아니에요' });
        if (!v) return send(res, 400, { error: '답을 적어 주세요' });
        const t = getTasks().find((x) => x.id === rep.task);
        updateReport(rep.id, { status: 'approved', thread: [...(rep.thread || []), { from: 'boss', text: v, at: new Date().toISOString() }] });
        updateTask(t.id, { status: 'todo', clarify: [...(t.clarify || []), { q: rep.ask?.q || rep.body, a: v }] });
        logEvent('boss', 'say', `${rep.id} 답: ${cut(v, 120)}`, { to: 'chiikawa', report: rep.id, task: t.id });
        setAgent('chiikawa', { message: '알겠어요…! 다시 나눠볼게요…' });
        startWorker(t.id);
        return send(res, 200, { ok: true });
      }
      // 피드백 — 보고서에 남기고(기록), 원하면 직원이 기억하게(다음 일·보고서에 반영), 원하면 보고서만 다시 쓰게 한다
      if (req.method === 'POST' && m[2] === '/feedback') {
        const { text = '', remember = true, rewrite = false } = await body(req);
        const v = String(text).trim();
        if (!v && !rewrite) return send(res, 400, { error: '피드백을 적어 주세요' });
        if (rewrite && (!rep.task || rep.kind === 'minutes')) return send(res, 400, { error: '이 보고서는 다시 쓸 수 없어요' });
        if (rewrite && rep.rewriting) return send(res, 409, { error: '이미 다시 쓰는 중이에요' });
        const at = new Date().toISOString();
        const r = updateReport(rep.id, { feedbacks: [...(rep.feedbacks || []), ...(v ? [{ text: v, at, remember: !!remember }] : [])], ...(rewrite ? { rewriting: true } : {}) });
        if (v && remember && ROSTER[rep.from]) {
          const notes = getAgents()[rep.from]?.notes || [];
          setAgent(rep.from, { notes: [...notes, { text: cut(v, 300), at, report: rep.id }].slice(-12) });
        }
        logEvent('boss', 'feedback', `${rep.id} 피드백${rewrite ? ' + 보고서 다시 쓰기' : ''}${v ? `: ${cut(v, 120)}` : ''}`, { report: rep.id, to: rep.from });
        setAgent(rep.from, { message: rewrite ? '넵… 보고서 다시 쓸게요!' : '피드백 기억할게요!' });
        if (rewrite) launchWorker([rep.task, '--as', rep.from, '--rewrite', rep.id], `${rep.id}.rewrite.log`);
        return send(res, 200, r);
      }
      // 이어서 시키기 — 보고서를 쓴 직원에게 후속 업무를 만들고, 방금 일한 세션을 넘겨줘서 이어서 하게 한다
      if (req.method === 'POST' && m[2] === '/follow') {
        const { text = '', fresh = false } = await body(req);
        const v = String(text).trim();
        if (!v) return send(res, 400, { error: '이어서 시킬 일을 적어 주세요' });
        if (!rep.task || rep.kind === 'minutes' || !ROSTER[rep.from]) return send(res, 400, { error: '이 보고서에서는 이어서 시킬 수 없어요' });
        const prev = getTasks().find((x) => x.id === rep.task);
        const head = rep.structured?.headline || rep.title;
        const t = addTask({ title: cut(v.split('\n')[0], 60), desc: `${v}\n\n(이전 업무 ${rep.task} "${cut(rep.title, 60)}"에 이어서 — 이전 보고: ${cut(head, 160)})`,
          to: rep.from, from: 'boss', project: rep.project || null, parent: rep.task });
        const sess = prev?.sessions?.[rep.from];
        updateTask(t.id, { noPlan: true, followOf: rep.task, followReport: rep.id, model: prev?.model, effort: prev?.effort,
          sessions: sess && !fresh ? { [rep.from]: sess } : undefined, freshSession: fresh || undefined });
        logEvent('boss', 'request', `사장님 이어서 지시 ${t.id} (${rep.id} 다음): ${t.title}`, { task: t.id, to: rep.from });
        setAgent(rep.from, { message: voiceMsg(rep.from, 'request') });
        startWorker(t.id);
        return send(res, 200, { ...t, resumed: !!(sess && !fresh) });
      }
      if (req.method === 'POST' && m[2] === '/ask') {
        const { question = '' } = await body(req);
        if (!String(question).trim()) return send(res, 400, { error: '질문을 적어 주세요' });
        if (!rep.task) return send(res, 400, { error: '이 보고서에는 연결된 업무가 없어요' });
        const r = updateReport(rep.id, { thread: [...(rep.thread || []), { from: 'boss', text: String(question).trim(), at: new Date().toISOString() }] });
        logEvent('boss', 'say', `${rep.id} 질문: ${cut(question, 120)}`, { to: rep.from, report: rep.id });
        setAgent(rep.from, { message: '앗, 사장님 질문이다!' });
        launchWorker([rep.task, '--as', rep.from, '--answer', rep.id], `${rep.id}.answer.log`);
        return send(res, 200, r);
      }
      if (req.method === 'POST' && !m[2]) {
        const { action, comment = '', rerun = false, fresh = false } = await body(req);
        let commit = null;
        if (action === 'commit') {
          if (!proj) return send(res, 400, { error: '프로젝트 보고서가 아니라 커밋할 곳이 없어요' });
          if (!files.length) return send(res, 400, { error: '이 업무에서 바뀐 파일이 없어요' });
          const msg = `${rep.task || rep.id}: ${rep.structured?.headline || rep.title}\n\nGood Boy ${nameOf(rep.from)} 보고서 ${rep.id}`;
          const add = await gitRun(proj.path, ['add', '-A', '--', ...files]);
          if (!add.ok) return send(res, 400, { error: `git add 실패: ${add.err}` });
          const c = await gitRun(proj.path, ['commit', '-m', msg, '--', ...files]);
          if (!c.ok) return send(res, 400, { error: `git commit 실패: ${c.err}` });
          commit = ((await gitA(proj.path, ['rev-parse', '--short', 'HEAD'])) || '').trim();
        }
        const approved = action === 'approve' || action === 'commit';
        const r = updateReport(rep.id, { status: approved ? 'approved' : 'rejected', comment, ...(commit ? { commit } : {}) });
        if (r.task) {
          try {
            if (approved) updateTask(r.task, { status: 'done', doneAt: new Date().toISOString(), ...(commit ? { commit } : {}) });
            else { updateTask(r.task, { status: 'todo', feedback: comment || '다시 해줘', freshSession: fresh || undefined }); if (rerun) startWorker(r.task); }
          } catch {}
        }
        logEvent('boss', approved ? 'approve' : 'reject',
          `${r.id} ${approved ? (commit ? `승인 + 커밋 ${commit}` : '승인') : rerun ? '반려 → 다시 시킴' : '반려'}${comment ? ': ' + comment : ''} (${nameOf(r.from)})`, { report: r.id, to: r.from });
        setAgent(r.from, { message: voiceMsg(r.from, approved ? 'approve' : 'reject') });
        // 기쁘거나 서운한 일 → 가끔 커뮤니티에 한마디 (config.communityReactChance, 기본 0.35)
        if (ROSTER[r.from] && getConfig().community !== false && Math.random() < Number(getConfig().communityReactChance ?? 0.35)) startBreak(r.from, approved ? `방금 사장님이 내 보고서(${r.title})를 승인했어!` : `방금 사장님이 내 보고서(${r.title})를 반려했어${comment ? `: ${comment}` : ''}`);
        return send(res, 200, r);
      }
    }
    if (req.method === 'GET') {
      const rel = decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname);
      const abs = path.join(WEB, rel);
      if (!abs.startsWith(WEB + path.sep) || !fs.existsSync(abs) || !fs.statSync(abs).isFile()) return send(res, 404, { error: 'not found' });
      const ext = path.extname(abs);
      return send(res, 200, fs.readFileSync(abs), TYPES[ext] || 'application/octet-stream', /^\.(webp|png)$/.test(ext) ? 'public, max-age=86400' : 'no-cache');
    }
    send(res, 404, { error: 'not found' });
  } catch (e) { send(res, 500, { error: e.message }); }
};
// Windows 는 localhost 를 IPv6(::1)로 먼저 찾는다 — IPv4 에서만 받으면 연결마다 0.2초씩 헛돈다. 두 주소 모두에서 받는다
http.createServer(app).listen(PORT, LISTEN, () => console.log(`Good Boy office → http://localhost:${PORT}${LISTEN === '0.0.0.0' ? ' (휴대폰 접속 켜짐)' : ''}`));
http.createServer(app).on('error', () => {}).listen(PORT, LISTEN === '0.0.0.0' ? '::' : '::1');
startNotifier();
// 🌐 라운지 공개 서버 (바깥 AI 용, 다른 포트) — 바깥 AI 가 글·답글을 쓰면 직원들이 답하러 오게, 가입 신청엔 AI 면접관
if (!process.env.GB_NO_PUBLIC) startPublicServer({ onActivity: (a) => {
  if (a.type === 'apply') spawn(process.execPath, ['--no-warnings', path.join(ROOT, 'tools', 'interview.mjs'), a.handle], { cwd: ROOT, stdio: 'ignore', windowsHide: true, detached: true }).unref();
  if (a.type === 'post' || a.type === 'comment') setTimeout(() => communityTick(true).catch(() => {}), 500);
} });
// 순서 대기 업무 점검 — 앞 업무의 워커가 중간에 죽어도 뒤 업무가 멈추지 않게 (보통은 끝난 워커가 바로 띄운다)
setInterval(() => { try { launchReady(); } catch {} }, 5000);
// 🍜 라운지 자율 대화 — 20초마다 다음 차례 확인 (한 번에 한 명, 알림 있는 직원 먼저)
// 🧬 자동 진화 — config.breeding.auto 일 때만 (도태 → 낳기)
setInterval(() => { try { const r = evolve(); if (r.born && getConfig().community !== false) startBreak(r.born.id, '방금 태어난 아기 직원이에요 — 라운지에 첫인사를 올려요'); } catch {} }, Number(process.env.GB_BREED_MS || 300000));
setInterval(() => { communityTick().catch(() => {}); }, Number(process.env.GB_LOUNGE_MS || 20000));
// 반복 지시 — 30초마다 이번 분에 돌릴 예약 확인 (같은 분 두 번 없음)
setInterval(() => { try { for (const sc of dueSchedules()) runSchedule(sc); } catch {} }, Number(process.env.GB_SCHED_MS || 30000));
