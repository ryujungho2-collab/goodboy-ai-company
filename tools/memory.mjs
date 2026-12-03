// 회사 공유 기억 — 모든 직원(Claude·Codex·Gemini)이 같은 기억을 검색하고 남긴다.
// 저장: company/memory.db (SQLite, Node 내장 node:sqlite — 설치 없음). 검색 = 키워드(FTS5 trigram, 한국어 부분 일치) + 의미(임베딩) 하이브리드.
// 임베딩은 OpenAI 호환 /embeddings (기본: 로컬 Ollama 의 bge-m3 — 한국어·영어 섞여도 잘 찾는 다국어 모델). 서버가 없으면 키워드 검색만 하고,
// 나중에 서버가 생기면 검색할 때 빠진 임베딩을 조금씩 채운다.
// config.json: memory(false 면 끔) · memoryEmbedUrl · memoryEmbedModel
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DATA, getConfig } from './lib.mjs';

export const MEMORY_DB = path.join(DATA, 'memory.db');
const MAX_TEXT = 1000;
// 비밀은 기억에 넣지 않는다 — 키·토큰·비밀번호처럼 보이면 거부
const SECRET_RE = /(sk-[a-z0-9_-]{16,}|sk-ant-[a-z0-9_-]{10,}|gh[pousr]_[a-z0-9]{20,}|AIza[0-9a-z_-]{30,}|xox[abpr]-[a-z0-9-]{10,}|-----BEGIN [A-Z ]*PRIVATE KEY|(password|passwd|비밀번호|api[_-]?key|secret|token)\s*[:=]\s*\S{6,})/i;

let db = null;
function open() {
  if (db) return db;
  db = new DatabaseSync(MEMORY_DB);
  db.exec(`PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS memories (id INTEGER PRIMARY KEY, text TEXT NOT NULL, kind TEXT, project TEXT, agent TEXT, task TEXT,
      tags TEXT, at TEXT NOT NULL, vec BLOB, vec_model TEXT);
    CREATE INDEX IF NOT EXISTS mem_project ON memories(project);
    CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(text, tags, tokenize = 'trigram');`);
  return db;
}
export function closeMemory() { try { db?.close(); } catch {} db = null; }

// ---------- 임베딩 ----------
const embedCfg = () => { const c = getConfig(); return { url: c.memoryEmbedUrl || 'http://localhost:11434/v1/', model: c.memoryEmbedModel || 'bge-m3' }; };
let embedDownUntil = 0;   // 서버가 꺼져 있으면(연결 거부) 1분 동안 다시 묻지 않는다. 느린 건(모델 첫 로딩) 기다린다
async function embed(texts, mode) {
  if (process.env.GB_MEMORY_NO_EMBED === '1' || Date.now() < embedDownUntil || !texts.length) return null;
  const { url, model } = embedCfg();
  // nomic 계열은 문서/질의 접두어를 붙여야 정확하다
  const input = /nomic/i.test(model) ? texts.map((t) => (mode === 'query' ? 'search_query: ' : 'search_document: ') + t) : texts;
  try {
    const res = await fetch(new URL('embeddings', url.endsWith('/') ? url : url + '/'), {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model, input }), signal: AbortSignal.timeout(Number(process.env.GB_MEMORY_EMBED_TIMEOUT || 30000)) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = (await res.json()).data || [];
    return { model, vecs: data.map((d) => Float32Array.from(d.embedding)) };
  } catch (e) { if (/ECONNREFUSED|ENOTFOUND|fetch failed/i.test(`${e.message} ${e.cause?.code || ''}`)) embedDownUntil = Date.now() + 60e3; return null; }
}
const toBlob = (v) => Buffer.from(v.buffer, v.byteOffset, v.byteLength);
const fromBlob = (b) => new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
function cosine(a, b) {
  if (a.length !== b.length) return 0;
  let d = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { d += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return na && nb ? d / Math.sqrt(na * nb) : 0;
}
const norm = (t) => String(t).toLowerCase().replace(/[\s`'"·.,:;!?()\[\]-]+/g, '');
const row = (r) => ({ id: r.id, text: r.text, kind: r.kind || null, project: r.project || null, agent: r.agent || null, task: r.task || null,
  tags: r.tags ? r.tags.split(',') : [], at: r.at });

// ---------- 남기기 ----------
// 같은(또는 거의 같은) 기억이 이미 있으면 새로 만들지 않고 그 id 를 돌려준다
export async function addMemory({ text, tags = [], kind = 'note', project = null, agent = null, task = null } = {}) {
  text = String(text || '').replace(/\s+/g, ' ').trim();
  if (text.length < 6) throw new Error('기억이 너무 짧아요 (6자 이상)');
  if (text.length > MAX_TEXT) text = text.slice(0, MAX_TEXT);
  if (SECRET_RE.test(text)) throw new Error('키·토큰·비밀번호로 보이는 내용은 공유 기억에 남길 수 없어요');
  const d = open(), tagStr = [...new Set((Array.isArray(tags) ? tags : String(tags).split(',')).map((t) => String(t).trim()).filter(Boolean))].slice(0, 8).join(',') || null;
  const same = d.prepare('SELECT id, text FROM memories WHERE (project IS ? OR project IS NULL)').all(project).find((r) => norm(r.text) === norm(text));
  if (same) return { id: same.id, duplicate: true };
  const e = await embed([text], 'doc');
  if (e) {
    for (const r of d.prepare('SELECT id, vec FROM memories WHERE vec_model = ? AND (project IS ? OR project IS NULL)').all(e.model, project))
      if (cosine(e.vecs[0], fromBlob(r.vec)) > 0.96) return { id: r.id, duplicate: true };
  }
  const info = d.prepare('INSERT INTO memories (text, kind, project, agent, task, tags, at, vec, vec_model) VALUES (?,?,?,?,?,?,?,?,?)')
    .run(text, kind, project, agent, task, tagStr, new Date().toISOString(), e ? toBlob(e.vecs[0]) : null, e?.model || null);
  d.prepare('INSERT INTO memories_fts (rowid, text, tags) VALUES (?,?,?)').run(info.lastInsertRowid, text, tagStr || '');
  return { id: Number(info.lastInsertRowid), duplicate: false };
}

// ---------- 찾기 ----------
// project 를 주면 그 프로젝트 기억 + 회사 전체 기억(project 없음)을, all=true 면 전부 본다
export async function searchMemory(query, { project = null, all = false, limit = 8 } = {}) {
  const d = open(), q = String(query || '').trim();
  limit = Math.max(1, Math.min(30, Number(limit) || 8));
  const scope = all ? '' : project ? 'AND (m.project = :p OR m.project IS NULL)' : 'AND m.project IS NULL';
  const params = all || !project ? {} : { p: project };
  if (!q) return recentMemory({ project, all, limit });
  const ranks = new Map();
  const bump = (id, i) => ranks.set(id, (ranks.get(id) || 0) + 1 / (60 + i));
  // 키워드: trigram 은 3글자 이상 조각만 찾는다 → 짧은 말은 LIKE 로
  const terms = [...new Set(q.split(/\s+/).map((t) => t.replace(/["*^():]/g, '')).filter(Boolean))];
  const long = terms.filter((t) => [...t].length >= 3), short = terms.filter((t) => [...t].length < 3);
  if (long.length) {
    const hits = d.prepare(`SELECT m.id FROM memories_fts f JOIN memories m ON m.id = f.rowid WHERE memories_fts MATCH :q ${scope} ORDER BY bm25(memories_fts) LIMIT 50`)
      .all({ ...params, q: long.map((t) => `"${t}"`).join(' OR ') });
    hits.forEach((r, i) => bump(r.id, i));
  }
  if (short.length) {
    const hits = d.prepare(`SELECT m.id FROM memories m WHERE (${short.map((_, i) => `m.text LIKE :s${i}`).join(' OR ')}) ${scope} ORDER BY m.id DESC LIMIT 50`)
      .all({ ...params, ...Object.fromEntries(short.map((t, i) => [`s${i}`, `%${t}%`])) });
    hits.forEach((r, i) => bump(r.id, i + 5));
  }
  // 의미: 질의 임베딩과 가까운 순
  const e = await embed([q], 'query');
  if (e) {
    await backfill(e.model);
    const scored = d.prepare(`SELECT m.id, m.vec FROM memories m WHERE m.vec_model = :model ${scope}`).all({ ...params, model: e.model })
      .map((r) => [r.id, cosine(e.vecs[0], fromBlob(r.vec))]).sort((a, b) => b[1] - a[1]);
    // 1등과 많이 차이 나는 건 관련 없는 것으로 본다 (다국어 모델은 아무 문장끼리도 0.3~0.4 는 나온다)
    const cut = Math.max(0.3, (scored[0]?.[1] || 0) - 0.1);
    scored.filter(([, s]) => s >= cut).slice(0, 50).forEach(([id], i) => bump(id, i));
  }
  const ids = [...ranks.entries()].sort((a, b) => b[1] - a[1]).slice(0, limit).map(([id]) => id);
  if (!ids.length) return [];
  const rows = new Map(d.prepare(`SELECT * FROM memories WHERE id IN (${ids.join(',')})`).all().map((r) => [r.id, r]));
  return ids.map((id) => rows.get(id)).filter(Boolean).map(row);
}
// 임베딩 없이 남은 기억을 조금씩 채운다 (임베딩 서버가 나중에 켜진 경우)
async function backfill(model, n = 32) {
  const d = open(), rows = d.prepare('SELECT id, text FROM memories WHERE vec_model IS NOT ? LIMIT ?').all(model, n);
  if (!rows.length) return;
  const e = await embed(rows.map((r) => r.text), 'doc'); if (!e || e.model !== model) return;
  const up = d.prepare('UPDATE memories SET vec = ?, vec_model = ? WHERE id = ?');
  rows.forEach((r, i) => e.vecs[i] && up.run(toBlob(e.vecs[i]), model, r.id));
}
export function recentMemory({ project = null, all = false, limit = 20 } = {}) {
  const d = open(), n = Math.max(1, Math.min(200, Number(limit) || 20));
  const rows = all ? d.prepare('SELECT * FROM memories ORDER BY id DESC LIMIT ?').all(n)
    : d.prepare('SELECT * FROM memories WHERE project IS ? OR project IS NULL ORDER BY id DESC LIMIT ?').all(project, n);
  return rows.map(row);
}
export function forgetMemory(id) {
  const d = open(); id = Number(id);
  d.prepare('DELETE FROM memories_fts WHERE rowid = ?').run(id);
  return d.prepare('DELETE FROM memories WHERE id = ?').run(id).changes > 0;
}
export function memoryStats() {
  const d = open();
  const r = d.prepare('SELECT COUNT(*) n, COUNT(vec) v FROM memories').get();
  return { count: r.n, embedded: r.v, ...embedCfg() };
}
