// 프로젝트 파일 둘러보기 · 검색 · 미리보기, 이미지 첨부 저장
// 모든 경로는 프로젝트 루트 밖으로 나가지 못하게 막는다.
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, DATA, getProject } from './lib.mjs';
import { git, isRepo } from './projects.mjs';

export const ATTACH = path.join(DATA, 'attachments');
const IGNORE = new Set(['.git', 'node_modules', '.next', 'dist', 'build', '.venv', 'venv', '__pycache__', '.cache', '.turbo', 'coverage', '.idea', '.vs']);
export const IMG = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.bmp': 'image/bmp', '.svg': 'image/svg+xml' };

export function rootOf(projectId) {
  if (!projectId || projectId === 'workspace') { const w = path.join(ROOT, 'workspace'); fs.mkdirSync(w, { recursive: true }); return w; }
  const p = getProject(projectId);
  if (!p) throw new Error('프로젝트가 없어요');
  return p.path;
}
// 루트 안의 안전한 절대경로로
export function safe(root, rel = '') {
  const abs = path.resolve(root, String(rel).replace(/^[/\\]+/, ''));
  const r = path.resolve(root);
  if (abs !== r && !abs.toLowerCase().startsWith(r.toLowerCase() + path.sep)) throw new Error('프로젝트 밖은 볼 수 없어요');
  return abs;
}
const relOf = (root, abs) => path.relative(root, abs).split(path.sep).join('/');

export function tree(projectId, rel = '') {
  const root = rootOf(projectId), dir = safe(root, rel);
  let ents = [];
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { throw new Error('폴더를 열 수 없어요'); }
  const out = [];
  for (const e of ents) {
    if (e.name === '.git') continue;
    const abs = path.join(dir, e.name);
    let size = 0; try { if (e.isFile()) size = fs.statSync(abs).size; } catch {}
    out.push({ name: e.name, path: relOf(root, abs), dir: e.isDirectory(), size, heavy: IGNORE.has(e.name), image: !!IMG[path.extname(e.name).toLowerCase()] });
  }
  out.sort((a, b) => (b.dir - a.dir) || a.name.localeCompare(b.name));
  return { root, path: relOf(root, dir), entries: out.slice(0, 500), more: out.length > 500 };
}

// 파일 이름 검색 (@멘션 자동완성)
const listMemo = new Map();
function allFiles(root) {
  const m = listMemo.get(root);
  if (m && Date.now() - m.at < 90000) return m.files;
  let files = [];
  if (fs.existsSync(path.join(root, '.git'))) {
    files = (git(root, ['ls-files', '--cached', '--others', '--exclude-standard'], 2_000_000) || '').split('\n').filter(Boolean);
  } else {
    const walk = (d, depth) => {
      if (files.length > 8000 || depth > 8) return;
      let ents; try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
      for (const e of ents) {
        if (IGNORE.has(e.name)) continue;
        const abs = path.join(d, e.name);
        if (e.isDirectory()) walk(abs, depth + 1); else files.push(relOf(root, abs));
      }
    };
    walk(root, 0);
  }
  // 폴더도 후보로
  const dirs = new Set();
  for (const f of files) { const parts = f.split('/'); for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join('/') + '/'); }
  files = [...dirs, ...files];
  listMemo.set(root, { at: Date.now(), files });
  return files;
}
export function search(projectId, q) {
  const root = rootOf(projectId), s = String(q || '').toLowerCase().trim();
  const files = allFiles(root);
  if (!s) return files.filter((f) => !f.includes('/') || (f.endsWith('/') && f.split('/').length === 2)).slice(0, 30);
  const score = (f) => {
    const l = f.toLowerCase(), base = l.replace(/\/$/, '').split('/').pop();
    if (base === s) return 0; if (base.startsWith(s)) return 1; if (base.includes(s)) return 2; if (l.includes(s)) return 3;
    let i = 0; for (const ch of l) if (ch === s[i]) i++; return i === s.length ? 4 : 99;
  };
  return files.map((f) => [score(f), f]).filter(([sc]) => sc < 99).sort((a, b) => a[0] - b[0] || a[1].length - b[1].length).slice(0, 30).map(([, f]) => f);
}

// 미리보기 — 이미지는 원본, 글은 앞부분
export function preview(projectId, rel) {
  const root = rootOf(projectId), abs = safe(root, rel);
  const st = fs.statSync(abs);
  if (st.isDirectory()) return { kind: 'dir', ...tree(projectId, rel) };
  const ext = path.extname(abs).toLowerCase();
  if (IMG[ext]) return { kind: 'image', abs, type: IMG[ext], size: st.size };
  const fd = fs.openSync(abs, 'r');
  const buf = Buffer.alloc(Math.min(st.size, 80000)); fs.readSync(fd, buf, 0, buf.length, 0); fs.closeSync(fd);
  if (buf.includes(0)) return { kind: 'binary', size: st.size, path: relOf(root, abs) };
  return { kind: 'text', path: relOf(root, abs), size: st.size, text: buf.toString('utf8'), cut: st.size > buf.length };
}

// 이미지 첨부 저장 (data URL)
export function saveAttachment(name, dataUrl) {
  const m = /^data:(image\/[a-z0-9.+-]+|application\/pdf);base64,(.+)$/i.exec(String(dataUrl || ''));
  if (!m) throw new Error('이미지나 PDF 만 올릴 수 있어요');
  const buf = Buffer.from(m[2], 'base64');
  const isPdf = /pdf/i.test(m[1]);
  if (buf.length > (isPdf ? 40 : 15) * 1024 * 1024) throw new Error(isPdf ? 'PDF 는 40MB 까지만 돼요' : '이미지는 15MB 까지만 돼요');
  const ext = isPdf ? '.pdf' : Object.entries(IMG).find(([, t]) => t === m[1].toLowerCase())?.[0] || '.png';
  const base = String(name || 'image').replace(/\.[^.]+$/, '').replace(/[^\w가-힣-]+/g, '_').slice(0, 40) || 'image';
  const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}-${base}${ext}`;
  fs.mkdirSync(ATTACH, { recursive: true });
  fs.writeFileSync(path.join(ATTACH, id), buf);
  return { id, name: base + ext, size: buf.length };
}
export function attachmentPath(id) {
  if (!/^[\w가-힣.-]+$/.test(String(id)) || String(id).includes('..')) throw new Error('잘못된 첨부');
  const abs = path.join(ATTACH, id);
  if (!fs.existsSync(abs)) throw new Error('첨부가 없어요');
  return abs;
}
