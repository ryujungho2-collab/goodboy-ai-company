// 사내 메신저 — 일하는 도중에 직원끼리 메시지를 주고받고, 동료에게 물어 바로 답을 받는다.
// 저장: company/team.db (SQLite). MCP 도구(tools/office-mcp.mjs)와 서버(/api/team)가 같이 쓴다.
//   team_send  : 동료(또는 전체)에게 메시지 — 받는 쪽은 team_inbox 로 확인 (다음 업무 시작 때도 지시에 붙는다)
//   team_ask   : 동료에게 질문 → 그 동료의 엔진으로 짧은 읽기 전용 세션을 띄워 답을 받아 돌려준다 (기다림)
//   team_status: 지금 누가 무슨 일을 하는지
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { ROOT, DATA, ROSTER, nameOf, getAgents, getTasks, getTask, updateTask, logEvent, getConfig } from './lib.mjs';

const SECRET_RE = /(sk-[a-z0-9_-]{16,}|gh[pousr]_[a-z0-9]{20,}|AIza[0-9a-z_-]{30,}|-----BEGIN [A-Z ]*PRIVATE KEY|(password|passwd|비밀번호|api[_-]?key|secret|token)\s*[:=]\s*\S{6,})/i;
let db = null;
function open() {
  if (db) return db;
  fs.mkdirSync(DATA, { recursive: true });
  db = new DatabaseSync(path.join(DATA, 'team.db'));
  db.exec(`PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY, at TEXT NOT NULL, sender TEXT NOT NULL, recipient TEXT NOT NULL,
      kind TEXT NOT NULL, text TEXT NOT NULL, task TEXT, reply_to INTEGER);
    CREATE TABLE IF NOT EXISTS reads (agent TEXT NOT NULL, msg INTEGER NOT NULL, PRIMARY KEY (agent, msg));`);
  return db;
}
const row = (r) => ({ id: r.id, at: r.at, from: r.sender, to: r.recipient, kind: r.kind, text: r.text, task: r.task || null, replyTo: r.reply_to || null });
const who = (id) => (id === 'boss' ? '사장님' : id === 'all' ? '모두' : nameOf(id));
const valid = (id) => id === 'boss' || id === 'all' || !!ROSTER[id];

// ---------- 보내기 · 받기 ----------
export function sendMessage({ from, to, text, task = null, kind = 'dm', replyTo = null }) {
  text = String(text || '').trim();
  if (!valid(from) || from === 'all') throw new Error(`보내는 사람이 이상해요: ${from}`);
  if (!valid(to)) throw new Error(`받는 사람은 직원 id 또는 all 이에요 (가능: ${Object.keys(ROSTER).join(', ')}, all)`);
  if (to === from) throw new Error('자기 자신에게는 보낼 수 없어요');
  if (!text) throw new Error('메시지가 비었어요');
  if (SECRET_RE.test(text)) throw new Error('키·토큰·비밀번호로 보이는 내용은 보낼 수 없어요');
  text = text.slice(0, 2000);
  const r = open().prepare('INSERT INTO messages (at, sender, recipient, kind, text, task, reply_to) VALUES (?,?,?,?,?,?,?)')
    .run(new Date().toISOString(), from, to, kind, text, task, replyTo);
  const id = Number(r.lastInsertRowid);
  // 사무실 화면 연출용 사건 (dm: 종이비행기 · ask: 질문 · answer: 답)
  logEvent(from, kind, text.slice(0, 300), { to, task, msg: id });
  return id;
}
// 나(또는 전체)에게 온 안 읽은 메시지 — 읽음 표시까지
export function inbox(agent, { markRead = true, limit = 20 } = {}) {
  const d = open();
  const rows = d.prepare(`SELECT * FROM messages m WHERE (m.recipient = ? OR (m.recipient = 'all' AND m.sender != ?))
    AND m.kind IN ('dm', 'answer') AND NOT EXISTS (SELECT 1 FROM reads r WHERE r.agent = ? AND r.msg = m.id) ORDER BY m.id LIMIT ?`).all(agent, agent, agent, limit);
  if (markRead) { const ins = d.prepare('INSERT OR IGNORE INTO reads (agent, msg) VALUES (?, ?)'); for (const r of rows) ins.run(agent, r.id); }
  return rows.map(row);
}
export function recentMessages({ limit = 100, agent = null } = {}) {
  const d = open();
  const rows = agent ? d.prepare('SELECT * FROM messages WHERE sender = ? OR recipient = ? OR recipient = \'all\' ORDER BY id DESC LIMIT ?').all(agent, agent, limit)
    : d.prepare('SELECT * FROM messages ORDER BY id DESC LIMIT ?').all(limit);
  return rows.map(row).reverse();
}
export const getMessage = (id) => { const r = open().prepare('SELECT * FROM messages WHERE id = ?').get(Number(id)); return r ? row(r) : null; };
export const fmtMessages = (rows) => rows.map((m) => `#${m.id} [${m.at.slice(11, 16)}] ${who(m.from)} → ${who(m.to)}${m.kind === 'answer' ? ' (답)' : ''}: ${m.text}`).join('\n');

// ---------- 지금 누가 뭘 하나 ----------
export function teamStatus() {
  const agents = getAgents(), tasks = getTasks();
  return Object.values(agents).map((a) => {
    const t = a.task ? tasks.find((x) => x.id === a.task) : null;
    const st = { working: '일하는 중', thinking: '생각 중', meeting: '회의 중', idle: '쉬는 중' }[a.status] || a.status;
    return `- ${a.id} (${a.name}, ${a.role}, ${a.engine}): ${st}${t ? ` — [${t.id}] ${t.title}${t.project ? ` · 프로젝트 ${t.project}` : ''}` : ''}`;
  }).join('\n');
}

// ---------- 동료에게 묻기 ----------
// 묻는 사람의 업무 안에서 동료 엔진으로 짧은 상담 세션을 띄운다 (읽기 전용, 상담 세션은 다시 묻지 못함 → 꼬리 물기 없음).
// 업무 하나당 config.teamAskMax(기본 3)번까지. 기다리는 시간은 config.teamAskTimeoutMin(기본 6분).
export async function ask({ from, to, question, task }) {
  question = String(question || '').trim();
  if (!ROSTER[to]) throw new Error(`물어볼 동료 id 가 이상해요 (가능: ${Object.keys(ROSTER).join(', ')})`);
  if (to === from) throw new Error('자기 자신에게는 물을 수 없어요');
  if (!question) throw new Error('질문이 비었어요');
  if (!task || !getTask(task)) throw new Error('업무 안에서만 물을 수 있어요');
  const max = Number(getConfig().teamAskMax ?? 3);
  const n = getTask(task).asks || 0;
  if (n >= max) throw new Error(`이 업무에서는 이미 ${n}번 물어봤어요 (최대 ${max}번). 스스로 판단해서 진행해.`);
  updateTask(task, { asks: n + 1 });
  const qid = sendMessage({ from, to, text: question, task, kind: 'ask' });
  const out = path.join(DATA, 'logs', `${task}.consult-${qid}.txt`);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const log = fs.openSync(path.join(DATA, 'logs', `${task}.consult.log`), 'a');
  const answer = await new Promise((resolve) => {
    const child = spawn(process.execPath, ['--no-warnings', path.join(ROOT, 'tools', 'worker.mjs'), task, '--as', to, '--consult', String(qid), '--out', out],
      { cwd: ROOT, stdio: ['ignore', log, log], windowsHide: true, env: process.env });
    const timer = setTimeout(() => { try { child.kill(); } catch {} }, Number(getConfig().teamAskTimeoutMin || 6) * 60000);
    child.on('close', () => { clearTimeout(timer); let t = ''; try { t = fs.readFileSync(out, 'utf8').trim(); } catch {} resolve(t); });
  });
  if (!answer) return `${nameOf(to)}에게서 답을 못 받았어요 (시간 초과나 한도). 스스로 판단해서 진행해.`;
  sendMessage({ from: to, to: from, text: answer, task, kind: 'answer', replyTo: qid });
  return answer;
}
export function closeTeam() { try { db?.close(); } catch {} db = null; }
