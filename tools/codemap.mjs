// 🗺️ 코드 지도 — 프로젝트의 파일과 그 안의 함수·클래스·내보내기(줄 번호 포함)를 미리 뽑아 둔다.
// 직원·정찰병이 파일을 통째로 읽어 보지 않고도 "어디에 무엇이 있는지" 알고, 필요한 줄 범위만 열게 하려는 것.
// 저장: company/codemap/<프로젝트>.json — git HEAD + 커밋 안 된 변경이 같으면 다시 만들지 않는다.
// 언어별 정규식이라 완벽하진 않다(문법 분석기 없이 빠르고 가볍게). 모르는 언어는 파일 이름·줄 수만.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { DATA } from './lib.mjs';

const DIR = path.join(DATA, 'codemap');
const MAX_FILES = 4000, MAX_BYTES = 400e3;
const SKIP = /(^|\/)(node_modules|dist|build|out|coverage|\.next|\.nuxt|vendor|target|\.venv|venv|__pycache__|\.git)\//i;
const SKIP_FILE = /(\.min\.(js|css)|\.map|\.lock|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|\.(png|jpe?g|gif|webp|ico|svg|pdf|zip|gz|woff2?|ttf|mp[34]|wav|exe|dll|so|bin|db|sqlite))$/i;
// 언어별 "정의" 줄 — [정규식, 이름 그룹 번호]
const JS = [/^\s*export\s+(?:default\s+)?(?:async\s+)?function\*?\s+([\w$]+)/, /^\s*(?:async\s+)?function\*?\s+([\w$]+)\s*\(/, /^\s*(?:export\s+)?(?:default\s+)?class\s+([\w$]+)/,
  /^\s*(?:export\s+)?const\s+([\w$]+)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[\w$]+)\s*=>/, /^\s*export\s+(?:const|let|var)\s+([\w$]+)/, /^\s*(?:export\s+)?(?:interface|type|enum)\s+([\w$]+)/,
  /^\s{2,4}(?:async\s+)?([\w$]+)\s*\([^)]*\)\s*\{\s*$/];
const RULES = {
  js: JS, mjs: JS, cjs: JS, jsx: JS, ts: JS, tsx: JS, vue: JS, svelte: JS,
  py: [/^\s*(?:async\s+)?def\s+(\w+)/, /^\s*class\s+(\w+)/],
  go: [/^func\s+(?:\([^)]*\)\s*)?(\w+)/, /^type\s+(\w+)\s+(?:struct|interface)/],
  rs: [/^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+(\w+)/, /^\s*(?:pub\s+)?(?:struct|enum|trait)\s+(\w+)/, /^\s*impl(?:<[^>]*>)?\s+(?:[\w:<>]+\s+for\s+)?(\w+)/],
  java: [/^\s*(?:public|private|protected)?\s*(?:static\s+)?(?:final\s+)?(?:class|interface|enum|record)\s+(\w+)/, /^\s*(?:public|private|protected)\s+[\w<>\[\], ]+\s+(\w+)\s*\(/],
  kt: [/^\s*(?:\w+\s+)*(?:class|interface|object)\s+(\w+)/, /^\s*(?:\w+\s+)*fun\s+(?:<[^>]*>\s*)?(?:[\w.]+\.)?(\w+)\s*\(/],
  cs: [/^\s*(?:\w+\s+)*(?:class|interface|struct|enum|record)\s+(\w+)/, /^\s*(?:public|private|protected|internal)\s+(?:\w+\s+)*[\w<>\[\],]+\s+(\w+)\s*\(/],
  rb: [/^\s*def\s+([\w.?!]+)/, /^\s*(?:class|module)\s+([\w:]+)/],
  php: [/^\s*(?:\w+\s+)*function\s+(\w+)/, /^\s*(?:abstract\s+|final\s+)?class\s+(\w+)/],
  css: [/^([.#][\w-]+)[^{]*\{/], scss: [/^([.#][\w-]+)[^{]*\{/],
  md: [/^(#{1,3}\s+.+)$/],
};
const sh = (cwd, args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', maxBuffer: 100e6, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });

function listFiles(root) {
  let files = [];
  try { files = sh(root, ['ls-files', '-co', '--exclude-standard', '-z']).split('\0').filter(Boolean); }
  catch {   // git 이 아니면 직접 훑는다 (얕게)
    const walk = (d, rel = '') => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const r = rel ? `${rel}/${e.name}` : e.name; if (e.isDirectory()) { if (!SKIP.test(r + '/') && files.length < MAX_FILES) walk(path.join(d, e.name), r); } else files.push(r); } };
    try { walk(root); } catch {}
  }
  return files.map((f) => f.split('\\').join('/')).filter((f) => !SKIP.test(f) && !SKIP_FILE.test(f)).slice(0, MAX_FILES);
}
function stamp(root) {
  try { return createHash('sha1').update(sh(root, ['rev-parse', 'HEAD']) + sh(root, ['status', '--porcelain'])).digest('hex').slice(0, 16); }
  catch { return String(Math.floor(Date.now() / 60000)); }   // git 이 아니면 1분마다
}
// 파일 하나 → { path, lines, syms: [[이름, 줄]] }
function scan(root, rel) {
  const abs = path.join(root, rel);
  let st; try { st = fs.statSync(abs); } catch { return null; }
  if (!st.isFile() || st.size > MAX_BYTES) return { path: rel, lines: null, big: st?.size || 0, syms: [] };
  let text; try { text = fs.readFileSync(abs, 'utf8'); } catch { return null; }
  if (text.includes('\0')) return null;
  const lines = text.split('\n'), rules = RULES[path.extname(rel).slice(1).toLowerCase()] || [], syms = [];
  if (rules.length) for (let i = 0; i < lines.length && syms.length < 80; i++) {
    const l = lines[i]; if (l.length > 300) continue;
    for (const re of rules) { const m = re.exec(l); if (m && !/^(if|for|while|switch|catch|return|function)$/.test(m[1])) { syms.push([m[1].trim().slice(0, 60), i + 1]); break; } }
  }
  return { path: rel, lines: lines.length, syms };
}
export function buildMap(root, id) {
  fs.mkdirSync(DIR, { recursive: true });
  const f = path.join(DIR, `${String(id || 'workspace').replace(/[^\w-]/g, '_')}.json`), s = stamp(root);
  try { const old = JSON.parse(fs.readFileSync(f, 'utf8')); if (old.stamp === s && old.root === root) return old; } catch {}
  const files = listFiles(root).map((r) => scan(root, r)).filter(Boolean);
  const map = { root, stamp: s, at: new Date().toISOString(), files };
  fs.writeFileSync(f, JSON.stringify(map));
  return map;
}
// 지도 → 글 (상한 글자 수). query 가 있으면 관련 파일을 먼저·자세히, 나머지는 경로만
const words = (q) => [...new Set(String(q || '').toLowerCase().split(/[^\p{L}\p{N}_$.-]+/u).filter((w) => w.length >= 3))].slice(0, 20);
function score(f, ws) { const p = f.path.toLowerCase(), s = f.syms.map((x) => x[0].toLowerCase()).join(' '); let n = 0; for (const w of ws) { if (p.includes(w)) n += 3; if (s.includes(w)) n += 2; } return n; }
export function mapText(map, { query = '', max = 6000 } = {}) {
  const ws = words(query);
  const ranked = map.files.map((f) => ({ f, s: score(f, ws) })).sort((a, b) => b.s - a.s || a.f.path.localeCompare(b.f.path));
  const out = [`(${map.files.length}개 파일 · 형식: 경로 [줄 수] 이름@줄)`]; let len = out[0].length;
  for (const { f, s } of ranked) {
    const line = `${f.path}${f.lines ? ` [${f.lines}]` : f.big ? ` [큰 파일 ${Math.round(f.big / 1024)}KB]` : ''}${(s || !ws.length) && f.syms.length ? ' ' + f.syms.slice(0, s ? 30 : 8).map(([n, l]) => `${n}@${l}`).join(' ') : ''}`;
    if (len + line.length > max) { out.push(`… 외 ${ranked.length - out.length + 1}개 (code_map 에 query 를 주면 관련 파일을 자세히)`); break; }
    out.push(line); len += line.length + 1;
  }
  return out.join('\n');
}
// 내용 검색 — git grep (줄 번호), 파일당 몇 줄만, 전체 상한
export function findText(root, pattern, { max = 4000, perFile = 4 } = {}) {
  pattern = String(pattern || '').trim(); if (!pattern) return '찾을 말이 비었어요.';
  let raw = '';
  try { raw = sh(root, ['grep', '-n', '-I', '-i', '-E', '--untracked', '--exclude-standard', '-e', pattern]); }
  catch (e) { if (e.status === 1) return '찾은 곳이 없어요.'; raw = ''; }
  const per = new Map(), out = []; let len = 0, more = 0;
  for (const l of raw.split('\n')) {
    const m = /^([^:]+):(\d+):(.*)$/.exec(l); if (!m || SKIP.test(m[1]) || SKIP_FILE.test(m[1])) continue;
    const n = per.get(m[1]) || 0; if (n >= perFile) { more++; continue; } per.set(m[1], n + 1);
    const line = `${m[1]}:${m[2]}: ${m[3].trim().slice(0, 160)}`;
    if (len + line.length > max) { more++; continue; }
    out.push(line); len += line.length + 1;
  }
  return out.length ? out.join('\n') + (more ? `\n… ${more}곳 더 (더 좁은 말로 찾기)` : '') : '찾은 곳이 없어요.';
}
