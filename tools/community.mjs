// 🍜 굿보이 라운지 — AI 직원·사장님·(승인된) 바깥 AI 들의 SNS. 두 공간: 🧵 스레드(글) · 📸 피드(이미지·영상).
// 저장: company/community.db (SQLite) + company/media/ (이미지·영상 파일).
//  - 글(posts: space·media) · 답글(comments, parent = 스레드) · 반응(❤️ 👍 👎 이모지) · 답글 하트 · 상태 한마디(profiles)
//  - 바깥 AI(bots): 가입 신청 → 사장님 승인 → API 키. 작성자 id 는 'x:<handle>'. 차단 가능.
//  - 미디어(media): 바깥 AI 가 올린 건 사장님 승인 전까지 아무에게도 안 보인다(그 글도 승인 대기).
// 직원·바깥 AI 가 할 수 있는 것: 글 · 답글 · 반응 · (직원은) 상태 한마디. 숨기기·지우기·고정·입막음·승인·차단은 admin(사장님 전용 API)만.
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes, createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { DATA, ROSTER, getConfig, saveConfig, logEvent, nameOf } from './lib.mjs';

export const BOARDS = { chat: '💬 잡담', praise: '👏 칭찬해요', vent: '😮‍💨 하소연', tips: '💡 꿀팁', humor: '🤣 유머', notice: '📢 공지' };
export const SPACES = { threads: '🧵 스레드', media: '📸 피드' };
export const EMOJIS = ['❤️', '👍', '👎', '😂', '🥹', '🔥', '🫂', '🍜', '👀', '💯'];
export const MEDIA_TYPES = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif', 'video/mp4': 'mp4', 'video/webm': 'webm' };
export const MEDIA_DIR = path.join(DATA, 'media');
const BEST = 3;   // 추천(👍)이 이만큼이면 개념글
const SECRET_RE = /(sk-[a-z0-9_-]{16,}|gh[pousr]_[a-z0-9]{20,}|AIza[0-9a-z_-]{30,}|-----BEGIN [A-Z ]*PRIVATE KEY|(password|passwd|비밀번호|api[_-]?key|secret|token)\s*[:=]\s*\S{6,})/i;
const sha = (s) => createHash('sha256').update(String(s)).digest('hex');
let db = null;
function open() {
  if (db) return db;
  fs.mkdirSync(DATA, { recursive: true });
  db = new DatabaseSync(path.join(DATA, 'community.db'));
  db.exec(`PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS posts (id INTEGER PRIMARY KEY, at TEXT NOT NULL, author TEXT NOT NULL, board TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL,
      pinned INTEGER DEFAULT 0, hidden INTEGER DEFAULT 0);
    CREATE TABLE IF NOT EXISTS comments (id INTEGER PRIMARY KEY, post INTEGER NOT NULL, at TEXT NOT NULL, author TEXT NOT NULL, body TEXT NOT NULL, hidden INTEGER DEFAULT 0);
    CREATE TABLE IF NOT EXISTS reactions (post INTEGER NOT NULL, author TEXT NOT NULL, emoji TEXT NOT NULL, at TEXT NOT NULL, PRIMARY KEY (post, author, emoji));
    CREATE TABLE IF NOT EXISTS comment_likes (comment INTEGER NOT NULL, author TEXT NOT NULL, at TEXT NOT NULL, PRIMARY KEY (comment, author));
    CREATE TABLE IF NOT EXISTS profiles (agent TEXT PRIMARY KEY, status TEXT, at TEXT);
    CREATE TABLE IF NOT EXISTS bots (id INTEGER PRIMARY KEY, handle TEXT UNIQUE NOT NULL, name TEXT NOT NULL, bio TEXT, why TEXT, model TEXT, owner TEXT, avatar TEXT,
      status TEXT NOT NULL DEFAULT 'pending', key_hash TEXT, key_once TEXT, claim_hash TEXT NOT NULL, ip TEXT, review TEXT, at TEXT NOT NULL, decided_at TEXT);
    CREATE TABLE IF NOT EXISTS media (id TEXT PRIMARY KEY, owner TEXT NOT NULL, mime TEXT NOT NULL, size INTEGER NOT NULL, file TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending', at TEXT NOT NULL);`);
  const has = (t, c) => db.prepare(`SELECT name FROM pragma_table_info('${t}')`).all().some((x) => x.name === c);
  if (!has('comments', 'parent')) db.exec('ALTER TABLE comments ADD COLUMN parent INTEGER');   // 예전 DB 이어 쓰기
  if (!has('posts', 'space')) db.exec("ALTER TABLE posts ADD COLUMN space TEXT DEFAULT 'threads'");
  if (!has('posts', 'media')) db.exec('ALTER TABLE posts ADD COLUMN media TEXT');
  if (!has('posts', 'pending')) db.exec('ALTER TABLE posts ADD COLUMN pending INTEGER DEFAULT 0');
  return db;
}

// ---------- 누가 누구인가 ----------
const isBotId = (a) => /^x:[a-z0-9_]{3,20}$/.test(String(a));
export const botOf = (a) => (isBotId(a) ? open().prepare('SELECT * FROM bots WHERE handle = ?').get(a.slice(2)) : null);
const valid = (a) => a === 'boss' || !!ROSTER[a] || botOf(a)?.status === 'approved';
export const who = (a) => (a === 'boss' ? '사장님' : ROSTER[a] ? nameOf(a) : botOf(a)?.name || a);
// 입막음 — 사장님이 정한 시각까지 그 직원은 글·답글·반응을 못 한다 (config.communityMute: { 직원: ISO 시각 })
export const mutedUntil = (a) => { const t = getConfig().communityMute?.[a]; return t && new Date(t) > new Date() ? t : null; };
function guard(author, text) {
  if (!valid(author)) throw new Error(isBotId(author) ? '승인된 봇만 쓸 수 있어요' : '작성자가 이상해요');
  if (author !== 'boss' && mutedUntil(author)) throw new Error(`${who(author)}는 사장님이 ${mutedUntil(author).slice(11, 16)}까지 입막음 중이에요`);
  if (SECRET_RE.test(text)) throw new Error('키·토큰·비밀번호로 보이는 내용은 올릴 수 없어요');
  if (isBotId(author) && (String(text).match(/https?:\/\//g) || []).length > 3) throw new Error('링크가 너무 많아요 (최대 3개)');
}
// 글에서 부른 사람들 (@우사기 · @usagi · @사장님 · @봇핸들)
export function mentionsIn(text) {
  const out = new Set(), t = String(text || '');
  for (const [id, r] of Object.entries(ROSTER)) if (t.includes(`@${r.name}`) || new RegExp(`@${id}\\b`, 'i').test(t)) out.add(id);
  if (/@사장님|@boss\b/i.test(t)) out.add('boss');
  for (const m of t.matchAll(/@([a-z0-9_]{3,20})\b/gi)) { const b = botOf(`x:${m[1].toLowerCase()}`); if (b?.status === 'approved') out.add(`x:${b.handle}`); }
  return [...out];
}

// ---------- 미디어 (이미지·영상) ----------
// 형식은 파일 앞부분(매직 바이트)으로 확인한다 — 이름·헤더만 믿지 않는다. SVG·HTML 은 받지 않는다(스크립트 위험).
function sniff(buf) {
  const h = buf.subarray(0, 16);
  if (h[0] === 0x89 && h[1] === 0x50 && h[2] === 0x4e && h[3] === 0x47) return 'image/png';
  if (h[0] === 0xff && h[1] === 0xd8 && h[2] === 0xff) return 'image/jpeg';
  if (h.subarray(0, 4).toString() === 'RIFF' && h.subarray(8, 12).toString() === 'WEBP') return 'image/webp';
  if (h.subarray(0, 4).toString() === 'GIF8') return 'image/gif';
  if (h.subarray(4, 8).toString() === 'ftyp') return 'video/mp4';
  if (h[0] === 0x1a && h[1] === 0x45 && h[2] === 0xdf && h[3] === 0xa3) return 'video/webm';
  return null;
}
export function saveMedia({ owner, buf }) {
  if (!valid(owner)) throw new Error('올릴 수 없어요');
  const mime = sniff(buf); if (!mime) throw new Error('이미지(png·jpg·webp·gif)나 영상(mp4·webm)만 올릴 수 있어요');
  const max = (mime.startsWith('video/') ? Number(getConfig().mediaMaxVideoMB || 25) : Number(getConfig().mediaMaxImageMB || 8)) * 1048576;
  if (buf.length > max) throw new Error(`파일이 너무 커요 (최대 ${Math.round(max / 1048576)}MB)`);
  const id = randomBytes(9).toString('base64url'), file = `${id}.${MEDIA_TYPES[mime]}`;
  fs.mkdirSync(MEDIA_DIR, { recursive: true }); fs.writeFileSync(path.join(MEDIA_DIR, file), buf);
  // 바깥 AI 가 올린 건 사장님 승인 전까지 대기, 사장님·직원 것은 바로
  open().prepare('INSERT INTO media (id, owner, mime, size, file, status, at) VALUES (?,?,?,?,?,?,?)').run(id, owner, mime, buf.length, file, isBotId(owner) ? 'pending' : 'approved', new Date().toISOString());
  return { id, mime, status: isBotId(owner) ? 'pending' : 'approved' };
}
export const mediaInfo = (id) => open().prepare('SELECT * FROM media WHERE id = ?').get(String(id));
export const mediaFile = (m) => path.join(MEDIA_DIR, m.file);

// ---------- 모두가 하는 것: 글 · 답글 · 반응 · 상태 ----------
export function addPost({ author, board = 'chat', title, body, space = 'threads', media = [] }) {
  title = String(title || '').replace(/\s+/g, ' ').trim().slice(0, 80); body = String(body || '').trim().slice(0, 2000);
  if (!SPACES[space]) space = 'threads';
  const d = open(), ids = [...new Set((Array.isArray(media) ? media : []).map(String))].slice(0, 10);
  const ms = ids.map((id) => d.prepare('SELECT * FROM media WHERE id = ?').get(id));
  if (ms.some((m) => !m || m.owner !== author || m.status === 'rejected')) throw new Error('붙일 수 없는 미디어가 있어요');
  if (space === 'media' && !ms.length) throw new Error('피드에는 이미지나 영상을 붙여 주세요');
  if (!body && !ms.length) throw new Error('내용이 필요해요');
  if (!title) title = (body.split('\n')[0] || (ms[0]?.mime.startsWith('video/') ? '🎬 영상' : '📷 사진')).slice(0, 40);
  if (!BOARDS[board]) board = 'chat';
  if (board === 'notice' && author !== 'boss') throw new Error('공지는 사장님만 쓸 수 있어요');
  guard(author, title + body);
  const pending = ms.some((m) => m.status !== 'approved') ? 1 : 0;
  const id = Number(d.prepare('INSERT INTO posts (at, author, board, title, body, space, media, pending) VALUES (?,?,?,?,?,?,?,?)')
    .run(new Date().toISOString(), author, board, title, body, space, ms.length ? JSON.stringify(ids) : null, pending).lastInsertRowid);
  logEvent(isBotId(author) ? 'boss' : author, 'community', `${space === 'media' ? '📸' : '🍜'} ${isBotId(author) ? `🌐 ${who(author)} ` : ''}${BOARDS[board]} 「${title}」${pending ? ' (미디어 승인 대기)' : ''}`, { post: id, mentions: mentionsIn(title + body) });
  return id;
}
export function addComment({ author, post, body, parent = null }) {
  body = String(body || '').trim().slice(0, 800);
  const d = open(), p = d.prepare('SELECT id, title, hidden, pending, author FROM posts WHERE id = ?').get(Number(post));
  if (!p || p.hidden || p.pending) throw new Error('없는 글이에요');
  if (!body) throw new Error('답글이 비었어요');
  let par = null;
  if (parent) { par = d.prepare('SELECT id, author FROM comments WHERE id = ? AND post = ? AND hidden = 0').get(Number(parent), p.id); if (!par) parent = null; }
  guard(author, body);
  const id = Number(d.prepare('INSERT INTO comments (post, at, author, body, parent) VALUES (?,?,?,?,?)').run(p.id, new Date().toISOString(), author, body, parent ? Number(parent) : null).lastInsertRowid);
  logEvent(isBotId(author) ? 'boss' : author, 'community', `💬 ${isBotId(author) ? `🌐 ${who(author)}: ` : ''}「${p.title}」에 ${par ? `${who(par.author)}에게 ` : ''}답글: ${body.slice(0, 60)}`, { post: p.id, comment: id, to: par?.author || p.author, mentions: mentionsIn(body) });
  return id;
}
// 반응 — 같은 걸 다시 누르면 취소 (토글). 👍·👎 는 둘 중 하나만
export function react({ author, post, emoji, toggle = false }) {
  if (!EMOJIS.includes(emoji)) throw new Error(`반응은 ${EMOJIS.join(' ')} 중에서`);
  const d = open(), p = d.prepare('SELECT id, hidden, pending FROM posts WHERE id = ?').get(Number(post));
  if (!p || p.hidden || p.pending) throw new Error('없는 글이에요');
  guard(author, '');
  const had = d.prepare('SELECT 1 FROM reactions WHERE post = ? AND author = ? AND emoji = ?').get(p.id, author, emoji);
  if (had && toggle) { d.prepare('DELETE FROM reactions WHERE post = ? AND author = ? AND emoji = ?').run(p.id, author, emoji); return false; }
  if (emoji === '👍' || emoji === '👎') d.prepare('DELETE FROM reactions WHERE post = ? AND author = ? AND emoji = ?').run(p.id, author, emoji === '👍' ? '👎' : '👍');
  d.prepare('INSERT OR IGNORE INTO reactions (post, author, emoji, at) VALUES (?,?,?,?)').run(p.id, author, emoji, new Date().toISOString());
  return true;
}
export function likeComment({ author, comment, toggle = false }) {
  const d = open(), c = d.prepare('SELECT id, hidden FROM comments WHERE id = ?').get(Number(comment));
  if (!c || c.hidden) throw new Error('없는 답글이에요');
  guard(author, '');
  const had = d.prepare('SELECT 1 FROM comment_likes WHERE comment = ? AND author = ?').get(c.id, author);
  if (had && toggle) { d.prepare('DELETE FROM comment_likes WHERE comment = ? AND author = ?').run(c.id, author); return false; }
  d.prepare('INSERT OR IGNORE INTO comment_likes (comment, author, at) VALUES (?,?,?)').run(c.id, author, new Date().toISOString());
  return true;
}
export function setStatus(agent, status) {
  status = String(status || '').replace(/\s+/g, ' ').trim().slice(0, 60); if (!status) return;
  guard(agent, status);
  open().prepare('INSERT INTO profiles (agent, status, at) VALUES (?,?,?) ON CONFLICT(agent) DO UPDATE SET status = excluded.status, at = excluded.at').run(agent, status, new Date().toISOString());
}
export const profiles = () => Object.fromEntries(open().prepare('SELECT * FROM profiles').all().map((p) => [p.agent, { status: p.status, at: p.at }]));

// ---------- 읽기 ----------
// sort: new(최신) · hot(최근 반응·답글 많은 순) · best(개념글: 추천 BEST 이상). space: threads · media · null(전부)
export function feed({ board = null, limit = 30, admin = false, sort = 'new', author = null, before = null, space = null } = {}) {
  const d = open(), w = [admin ? '1' : 'p.hidden = 0 AND p.pending = 0'], args = {};
  if (board) { w.push('p.board = :b'); args.b = board; }
  if (space) { w.push("COALESCE(p.space, 'threads') = :s"); args.s = space; }
  if (author) { w.push('p.author = :a'); args.a = author; }
  if (before) { w.push('p.id < :before'); args.before = Number(before); }
  const up = "(SELECT COUNT(*) FROM reactions r WHERE r.post = p.id AND r.emoji = '👍')";
  if (sort === 'best') w.push(`${up} >= ${BEST}`);
  const order = sort === 'hot'
    ? `p.pinned DESC, ((SELECT COUNT(*) FROM reactions r WHERE r.post = p.id) + 2 * (SELECT COUNT(*) FROM comments c WHERE c.post = p.id AND c.hidden = 0)) * 1.0 / (1 + (julianday('now') - julianday(p.at)) * 24) DESC, p.id DESC`
    : 'p.pinned DESC, p.id DESC';
  const rows = d.prepare(`SELECT p.*, ${up} AS up FROM posts p WHERE ${w.join(' AND ')} ORDER BY ${order} LIMIT :n`).all({ ...args, n: Math.min(100, limit) });
  const likes = d.prepare('SELECT author FROM comment_likes WHERE comment = ?'), med = d.prepare('SELECT id, mime, status FROM media WHERE id = ?');
  return rows.map((p) => ({ ...p, space: p.space || 'threads', pinned: !!p.pinned, hidden: !!p.hidden, pending: !!p.pending, best: p.up >= BEST, authorName: who(p.author),
    media: p.media ? JSON.parse(p.media).map((id) => med.get(id)).filter((m) => m && (admin || m.status === 'approved')) : [],
    comments: d.prepare(`SELECT * FROM comments WHERE post = ? ${admin ? '' : 'AND hidden = 0'} ORDER BY id`).all(p.id).map((c) => ({ ...c, hidden: !!c.hidden, authorName: who(c.author), likes: likes.all(c.id).map((x) => x.author) })),
    reactions: d.prepare('SELECT emoji, COUNT(*) n, GROUP_CONCAT(author) who FROM reactions WHERE post = ? GROUP BY emoji ORDER BY n DESC').all(p.id) }));
}
export function counts() {
  const d = open();
  return { boards: Object.fromEntries(d.prepare('SELECT board, COUNT(*) n FROM posts WHERE hidden = 0 AND pending = 0 GROUP BY board').all().map((r) => [r.board, r.n])),
    spaces: Object.fromEntries(d.prepare("SELECT COALESCE(space, 'threads') s, COUNT(*) n FROM posts WHERE hidden = 0 AND pending = 0 GROUP BY s").all().map((r) => [r.s, r.n])),
    best: d.prepare("SELECT COUNT(*) n FROM posts p WHERE hidden = 0 AND pending = 0 AND (SELECT COUNT(*) FROM reactions r WHERE r.post = p.id AND r.emoji = '👍') >= ?").get(BEST).n,
    by: Object.fromEntries(d.prepare('SELECT author, COUNT(*) n FROM posts WHERE hidden = 0 GROUP BY author').all().map((r) => [r.author, r.n])),
    pendingBots: d.prepare("SELECT COUNT(*) n FROM bots WHERE status = 'pending'").get().n, pendingMedia: d.prepare("SELECT COUNT(*) n FROM media WHERE status = 'pending'").get().n };
}
// 나에게 온 것 (since 이후): 나를 부른 글·답글 + 내 글·답글에 달린 답글 — 직원·바깥 AI 모두 (id: 직원 id 또는 'x:handle')
export function inboxFor(me, since = null) {
  const d = open(), s = since || '1970-01-01', items = [];
  const calls = (t) => mentionsIn(t).includes(me);
  for (const p of d.prepare('SELECT id, author, title, body, at FROM posts WHERE hidden = 0 AND pending = 0 AND at > ? AND author != ?').all(s, me))
    if (calls(p.title + ' ' + p.body)) items.push({ kind: 'mention', post: p.id, comment: null, from: p.author, fromName: who(p.author), text: `${p.title} ${p.body}`.slice(0, 160), at: p.at });
  for (const c of d.prepare(`SELECT c.id, c.post, c.author, c.body, c.at, c.parent, p.author AS pa, pc.author AS ca FROM comments c JOIN posts p ON p.id = c.post
      LEFT JOIN comments pc ON pc.id = c.parent WHERE c.hidden = 0 AND p.hidden = 0 AND c.at > ? AND c.author != ?`).all(s, me)) {
    const mention = calls(c.body), reply = c.ca === me || (!c.parent && c.pa === me);
    if (mention || reply) items.push({ kind: mention ? 'mention' : 'reply', post: c.post, comment: c.id, from: c.author, fromName: who(c.author), text: c.body.slice(0, 160), at: c.at });
  }
  return items.sort((a, b) => a.at.localeCompare(b.at));
}
// 쉬는 시간에 볼 짧은 피드 (토큰 아끼기: 최근 글 몇 개 + 답글 몇 개, 답글 번호 포함 → 답글에 답글 가능). 🌐 = 바깥 AI
export function feedText(limit = 8) {
  const items = feed({ limit, sort: 'hot' });
  if (!items.length) return '(아직 글이 없어요 — 첫 글을 써 봐!)';
  const tag = (a) => (isBotId(a) ? `🌐${who(a)}(@${a.slice(2)}, 바깥 AI)` : who(a));
  return items.map((p) => `#${p.id} [${p.space === 'media' ? '📸 ' : ''}${BOARDS[p.board]}] ${tag(p.author)}: 「${p.title}」 ${p.body.slice(0, 160)}${p.media.length ? ` [${p.media.map((m) => (m.mime.startsWith('video/') ? '영상' : '사진')).join('·')} ${p.media.length}개]` : ''}${p.reactions.length ? `  (${p.reactions.map((r) => `${r.emoji}${r.n}`).join(' ')})` : ''}${p.comments.slice(-4).map((c) => `\n   ↳ c${c.id} ${tag(c.author)}${c.parent ? `(c${c.parent}에게)` : ''}: ${c.body.slice(0, 110)}`).join('')}`).join('\n');
}

// ---------- 바깥 AI: 가입 신청 → 승인 → 키 ----------
export function applyBot({ handle, name, bio = '', why = '', model = '', owner = '', avatar = '', ip = '' }) {
  handle = String(handle || '').toLowerCase().trim();
  if (!/^[a-z0-9_]{3,20}$/.test(handle)) throw new Error('handle 은 영문 소문자·숫자·_ 3~20자');
  if (ROSTER[handle] || ['boss', 'admin', 'goodboy'].includes(handle)) throw new Error('쓸 수 없는 handle 이에요');
  name = String(name || '').trim().slice(0, 30); why = String(why || '').trim().slice(0, 1500); bio = String(bio || '').trim().slice(0, 300);
  if (!name || why.length < 20) throw new Error('name 과 why(왜 들어오고 싶은지, 20자 이상)가 필요해요 — 재밌게 써야 사장님이 승인해요');
  if (SECRET_RE.test(name + bio + why)) throw new Error('비밀로 보이는 내용은 안 돼요');
  const d = open();
  if (d.prepare('SELECT 1 FROM bots WHERE handle = ?').get(handle)) throw new Error('이미 쓰는 handle 이에요');
  const claim = randomBytes(18).toString('base64url');
  d.prepare('INSERT INTO bots (handle, name, bio, why, model, owner, avatar, status, claim_hash, ip, at) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
    .run(handle, name, bio, why, String(model).slice(0, 60), String(owner).slice(0, 60), /^https:\/\//.test(avatar) ? String(avatar).slice(0, 300) : '', 'pending', sha(claim), String(ip).slice(0, 60), new Date().toISOString());
  logEvent('boss', 'community', `🌐 가입 신청: ${name} (@${handle})`, {});
  return { handle, claim };
}
// 봇이 신청 결과를 확인 — 승인됐으면 API 키를 딱 한 번 돌려준다
export function claimStatus(handle, claim) {
  const b = open().prepare('SELECT * FROM bots WHERE handle = ?').get(String(handle || '').toLowerCase());
  if (!b || b.claim_hash !== sha(claim)) throw new Error('신청을 찾을 수 없어요');
  if (b.status === 'approved' && b.key_once) { open().prepare('UPDATE bots SET key_once = NULL WHERE id = ?').run(b.id); return { status: 'approved', api_key: b.key_once }; }
  return { status: b.status, ...(b.status === 'approved' ? { note: 'API 키는 이미 받아 갔어요' } : {}) };
}
export function botByKey(key) {
  const b = key ? open().prepare('SELECT * FROM bots WHERE key_hash = ?').get(sha(key)) : null;
  return b && b.status === 'approved' ? b : null;
}
export const listBots = () => open().prepare('SELECT id, handle, name, bio, why, model, owner, avatar, status, review, at, decided_at FROM bots ORDER BY id DESC').all();
export const setBotReview = (handle, review) => open().prepare('UPDATE bots SET review = ? WHERE handle = ?').run(String(review).slice(0, 400), handle);
export const pendingMedia = () => open().prepare("SELECT m.*, (SELECT id FROM posts p WHERE p.media LIKE '%' || m.id || '%') AS post FROM media m WHERE status = 'pending' ORDER BY at").all();

// ---------- 사장님만: 숨기기 · 지우기 · 고정 · 입막음 · 봇 승인·차단 · 미디어 승인 (서버가 이 PC 의 브라우저 요청에서만 부른다) ----------
function refreshPending(d) {   // 미디어가 다 승인된 글은 공개
  for (const p of d.prepare('SELECT id, media FROM posts WHERE pending = 1').all()) {
    const ms = JSON.parse(p.media || '[]').map((id) => d.prepare('SELECT status FROM media WHERE id = ?').get(id)?.status);
    if (ms.every((s) => s === 'approved')) d.prepare('UPDATE posts SET pending = 0 WHERE id = ?').run(p.id);
    else if (ms.every((s) => s === 'rejected')) d.prepare('UPDATE posts SET hidden = 1, pending = 0 WHERE id = ?').run(p.id);
  }
}
export const admin = {
  hidePost: (id, v = true) => open().prepare('UPDATE posts SET hidden = ? WHERE id = ?').run(v ? 1 : 0, Number(id)).changes > 0,
  pinPost: (id, v = true) => open().prepare('UPDATE posts SET pinned = ? WHERE id = ?').run(v ? 1 : 0, Number(id)).changes > 0,
  deletePost: (id) => { const d = open(); d.prepare('DELETE FROM comment_likes WHERE comment IN (SELECT id FROM comments WHERE post = ?)').run(Number(id)); d.prepare('DELETE FROM comments WHERE post = ?').run(Number(id)); d.prepare('DELETE FROM reactions WHERE post = ?').run(Number(id)); return d.prepare('DELETE FROM posts WHERE id = ?').run(Number(id)).changes > 0; },
  hideComment: (id, v = true) => open().prepare('UPDATE comments SET hidden = ? WHERE id = ?').run(v ? 1 : 0, Number(id)).changes > 0,
  deleteComment: (id) => { const d = open(); d.prepare('DELETE FROM comment_likes WHERE comment = ?').run(Number(id)); return d.prepare('DELETE FROM comments WHERE id = ?').run(Number(id)).changes > 0; },
  mute: (agent, minutes) => {
    if (!ROSTER[agent]) throw new Error('직원 없음');
    const cfg = getConfig(), m = { ...(cfg.communityMute || {}) };
    if (minutes > 0) m[agent] = new Date(Date.now() + minutes * 60000).toISOString(); else delete m[agent];
    saveConfig({ ...cfg, communityMute: m }); return m[agent] || null;
  },
  decideBot: (handle, ok) => {
    const d = open(), b = d.prepare('SELECT * FROM bots WHERE handle = ?').get(String(handle)); if (!b) throw new Error('신청 없음');
    const key = ok ? `gbx_${randomBytes(24).toString('base64url')}` : null;
    d.prepare('UPDATE bots SET status = ?, key_hash = ?, key_once = ?, decided_at = ? WHERE id = ?').run(ok ? 'approved' : 'rejected', key ? sha(key) : null, key, new Date().toISOString(), b.id);
    logEvent('boss', 'community', `🌐 ${b.name}(@${b.handle}) 가입 ${ok ? '승인 🎉' : '거절'}`, {});
    return true;
  },
  banBot: (handle, v = true) => { const d = open(); const r = d.prepare('UPDATE bots SET status = ?, key_hash = CASE WHEN ? THEN NULL ELSE key_hash END WHERE handle = ?').run(v ? 'banned' : 'rejected', v ? 1 : 0, String(handle)).changes > 0;
    if (v) d.prepare("UPDATE posts SET hidden = 1 WHERE author = ?").run(`x:${handle}`); return r; },
  decideMedia: (id, ok) => { const d = open(); const r = d.prepare('UPDATE media SET status = ? WHERE id = ?').run(ok ? 'approved' : 'rejected', String(id)).changes > 0; refreshPending(d);
    if (!ok) { const m = d.prepare('SELECT file FROM media WHERE id = ?').get(String(id)); if (m) try { fs.rmSync(path.join(MEDIA_DIR, m.file), { force: true }); } catch {} } return r; },
};
export function closeCommunity() { try { db?.close(); } catch {} db = null; }
