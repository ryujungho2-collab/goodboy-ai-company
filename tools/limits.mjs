// 남은 사용 한도 읽기 — 네트워크 없이 내 컴퓨터에 남은 기록만 본다.
//  · Codex  : ~/.codex/sessions/**/rollout-*.jsonl 의 token_count 이벤트에 들어 있는 rate_limits
//  · Claude : Claude Code 상태줄(statusline.mjs)이 받아 저장한 company/claude-limits.json
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DATA } from './lib.mjs';

const CODEX_HOME = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
export const CLAUDE_LIMITS_FILE = path.join(DATA, 'claude-limits.json');

// 창 하나 → { used, left, resetsAt(ISO), windowMin }. 리셋 시각이 지났으면 다 찬 것으로 본다.
function win(usedPct, resetsAt, windowMin) {
  if (usedPct == null) return null;
  let reset = resetsAt == null ? null : typeof resetsAt === 'number' ? new Date(resetsAt < 1e12 ? resetsAt * 1000 : resetsAt) : new Date(resetsAt);
  if (reset && isNaN(reset)) reset = null;
  let used = Math.max(0, Math.min(100, Number(usedPct)));
  if (reset && reset.getTime() < Date.now()) used = 0;
  return { used: Math.round(used), left: Math.round(100 - used), resetsAt: reset ? reset.toISOString() : null, windowMin: windowMin ?? null };
}

// ---------- Codex ----------
let codexMemo = { at: 0, val: null };
function recentRollouts(days = 8) {
  const out = [];
  const base = path.join(CODEX_HOME, 'sessions');
  for (let d = 0; d < days; d++) {
    const t = new Date(Date.now() - d * 86400000);
    const dir = path.join(base, String(t.getFullYear()), String(t.getMonth() + 1).padStart(2, '0'), String(t.getDate()).padStart(2, '0'));
    try { for (const f of fs.readdirSync(dir)) if (f.endsWith('.jsonl')) out.push(path.join(dir, f)); } catch {}
  }
  return out.map((f) => { try { return [f, fs.statSync(f).mtimeMs]; } catch { return null; } }).filter(Boolean)
    .sort((a, b) => b[1] - a[1]).slice(0, 6).map(([f]) => f);
}
function tail(file, bytes = 2_000_000) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size, start = Math.max(0, size - bytes);
    const buf = Buffer.alloc(size - start); fs.readSync(fd, buf, 0, buf.length, start);
    return buf.toString('utf8');
  } finally { fs.closeSync(fd); }
}
export function codexLimits() {
  if (Date.now() - codexMemo.at < 15000) return codexMemo.val;
  let best = null;
  for (const f of recentRollouts()) {
    let text; try { text = tail(f); } catch { continue; }
    const lines = text.split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      const l = lines[i];
      if (!l.includes('"rate_limits"') || !l.includes('"primary":{')) continue;
      try {
        const j = JSON.parse(l);
        const rl = j.payload?.rate_limits || j.rate_limits || j.payload?.info?.rate_limits;
        if (!rl?.primary) continue;
        const ts = j.timestamp || null;
        if (!best || (ts && ts > best.ts)) best = { ts, rl };
        break;
      } catch {}
    }
  }
  const val = best ? {
    engine: 'codex', plan: best.rl.plan_type || null, updatedAt: best.ts,
    fiveHour: win(best.rl.primary?.used_percent, best.rl.primary?.resets_at, best.rl.primary?.window_minutes),
    weekly: win(best.rl.secondary?.used_percent, best.rl.secondary?.resets_at, best.rl.secondary?.window_minutes),
  } : { engine: 'codex', updatedAt: null, fiveHour: null, weekly: null };
  codexMemo = { at: Date.now(), val };
  return val;
}

// ---------- Claude ----------
export function claudeLimits() {
  let j = null;
  try { j = JSON.parse(fs.readFileSync(CLAUDE_LIMITS_FILE, 'utf8')); } catch {}
  const rl = j?.rate_limits || {};
  const pick = (o) => o && win(o.used_percentage ?? o.utilization ?? o.used_percent, o.resets_at ?? o.resetsAt, null);
  return { engine: 'claude', updatedAt: j?.updatedAt || null, fiveHour: pick(rl.five_hour), weekly: pick(rl.seven_day) };
}

// ---------- Gemini ----------
// Gemini CLI 는 남은 한도를 파일로 남기지 않는다 → Good Boy 가 보낸 요청 수를 직접 센다.
// 무료(Google 계정 로그인) 한도는 하루 1,000 요청 · 분당 60 요청 (config.json 의 geminiDailyLimit 로 바꿀 수 있음).
// 하루 한도는 미국 태평양 시간 자정에 리셋된다.
export const GEMINI_USAGE_FILE = path.join(DATA, 'gemini-usage.json');
const ptDate = (d = new Date()) => d.toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });
function nextPtMidnight() {
  const now = new Date();
  for (let h = 1; h <= 25; h++) { const t = new Date(Math.ceil(now / 3600000) * 3600000 + (h - 1) * 3600000); if (ptDate(t) !== ptDate(now)) return t; }
  return new Date(now.getTime() + 86400000);
}
function readGemini() {
  let u = {}; try { u = JSON.parse(fs.readFileSync(GEMINI_USAGE_FILE, 'utf8')); } catch {}
  return u.date === ptDate() ? u : { date: ptDate(), requests: 0, tokens: 0, runs: 0 };
}
export function addGeminiUsage(requests, tokens) {
  const u = readGemini();
  u.requests += requests || 1; u.tokens += tokens || 0; u.runs += 1; u.updatedAt = new Date().toISOString();
  fs.mkdirSync(DATA, { recursive: true });
  fs.writeFileSync(GEMINI_USAGE_FILE, JSON.stringify(u));
}
// 오늘 하루 한도가 바닥난 모델 기록 (태평양 시간 자정에 초기화)
export function markGeminiExhausted(model) {
  const u = readGemini();
  u.exhausted = [...new Set([...(u.exhausted || []), model])]; u.updatedAt = new Date().toISOString();
  fs.mkdirSync(DATA, { recursive: true });
  fs.writeFileSync(GEMINI_USAGE_FILE, JSON.stringify(u));
}
export const geminiExhausted = () => readGemini().exhausted || [];
export function geminiLimits() {
  // AI Studio 무료 등급 한도는 모델마다 달라 정확히 알 수 없다 → config.json 의 geminiDailyLimit 를 넣었을 때만 % 로 보여 준다
  let limit = null;
  try { limit = JSON.parse(fs.readFileSync(path.join(DATA, 'config.json'), 'utf8')).geminiDailyLimit || null; } catch {}
  const u = readGemini();
  const used = limit ? Math.min(100, (u.requests / limit) * 100) : null;
  return { engine: 'gemini', updatedAt: u.updatedAt || null, counted: true, requests: u.requests, limit,
    daily: { used: used == null ? null : Math.round(used), left: used == null ? null : Math.max(0, Math.round(100 - used)),
             resetsAt: nextPtMidnight().toISOString(),
             count: (limit ? `${u.requests}/${limit} 요청` : `오늘 ${u.requests}회 사용`) + ((u.exhausted || []).length ? ` · 소진: ${u.exhausted.map((m) => m.replace(/^gemini-/, '')).join(', ')}` : '') },
    exhausted: u.exhausted || [] };
}

export function allLimits() {
  // 테스트용: GB_LIMITS_FILE 에 적힌 한도를 그대로 쓴다
  if (process.env.GB_LIMITS_FILE) { try { return JSON.parse(fs.readFileSync(process.env.GB_LIMITS_FILE, 'utf8')); } catch { return {}; } }
  return { claude: claudeLimits(), codex: codexLimits(), gemini: geminiLimits() };
}
// 한도가 바닥난 엔진 — 5시간·주간·하루 중 하나라도 floor% 이하면 바닥 (config.limitFloor, 기본 5)
// 돌려주는 값: { codex: '주간 1%' } 처럼 엔진 → 이유
export function exhaustedEngines(floor = 5) {
  const out = {};
  for (const [k, l] of Object.entries(allLimits())) {
    const hit = [['5시간', l?.fiveHour?.left], ['주간', l?.weekly?.left], ['하루', l?.daily?.left]].find(([, v]) => v != null && v <= floor);
    if (hit) out[k] = `${hit[0]} ${hit[1]}%`;
  }
  return out;
}
// prospero(로컬 모델)는 사용 한도가 없다 → 'local' (한도 목록에 없으니 바닥나는 일도 없다)
export const engineKey = (engine) => (engine === 'codex' ? 'codex' : engine === 'gemini' ? 'gemini' : engine === 'prospero' ? 'local' : 'claude');
// 배터리에 쓸 값 = 남은 게 가장 적은 창
export function leftOf(l) {
  const v = [l?.fiveHour?.left, l?.weekly?.left, l?.daily?.left].filter((x) => x != null);
  return v.length ? Math.min(...v) : null;
}
