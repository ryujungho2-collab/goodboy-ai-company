// 프로젝트 폴더 도우미 — git 상태, 기술 스택 추측, 내 컴퓨터의 프로젝트 찾기, 폴더 선택 창, 탐색기 열기
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, execFile, spawn } from 'node:child_process';

export function git(dir, args, max = 200000) {
  try {
    return execFileSync('git', ['-C', dir, ...args], { stdio: ['ignore', 'pipe', 'ignore'], timeout: 8000, maxBuffer: max * 10, windowsHide: true })
      .toString('utf8');
  } catch { return null; }
}
export const isRepo = (dir) => git(dir, ['rev-parse', '--is-inside-work-tree'])?.trim() === 'true';

const STACKS = [
  ['package.json', 'Node.js'], ['tsconfig.json', 'TypeScript'], ['next.config.js', 'Next.js'], ['next.config.mjs', 'Next.js'],
  ['vite.config.ts', 'Vite'], ['vite.config.js', 'Vite'], ['pyproject.toml', 'Python'], ['requirements.txt', 'Python'],
  ['Cargo.toml', 'Rust'], ['go.mod', 'Go'], ['pom.xml', 'Java'], ['build.gradle', 'Gradle'], ['pubspec.yaml', 'Flutter'],
  ['Gemfile', 'Ruby'], ['composer.json', 'PHP'], ['index.html', 'HTML'], ['Dockerfile', 'Docker'],
];

export function projectInfo(dir) {
  const exists = fs.existsSync(dir);
  if (!exists) return { exists: false };
  let names = [];
  try { names = fs.readdirSync(dir); } catch {}
  const stack = [...new Set(STACKS.filter(([f]) => names.includes(f)).map(([, s]) => s))];
  const info = { exists: true, stack, files: names.filter((n) => !n.startsWith('.')).length, repo: false };
  if (isRepo(dir)) {
    info.repo = true;
    info.branch = git(dir, ['branch', '--show-current'])?.trim() || '(detached)';
    const st = git(dir, ['status', '--porcelain']) || '';
    info.dirty = st.split('\n').filter(Boolean).length;
    const log = git(dir, ['log', '-1', '--format=%h%x09%s%x09%cI']);
    if (log) { const [hash, subject, at] = log.trim().split('\t'); info.last = { hash, subject, at }; }
  }
  const readme = names.find((n) => /^readme(\.md|\.txt)?$/i.test(n));
  if (readme) {
    try { info.readme = fs.readFileSync(path.join(dir, readme), 'utf8').split('\n').map((l) => l.replace(/^[#>*\s-]+/, '').trim()).filter(Boolean).slice(0, 2).join(' · ').slice(0, 140); } catch {}
  }
  return info;
}

// 서버용 — git 이 느린 PC 에서도 서버가 멈추지 않게: 비동기로 읽고 20초 캐시, 그동안은 지난 값을 바로 돌려준다
const gitA = (dir, args) => new Promise((ok) => execFile('git', ['-C', dir, ...args], { timeout: 20000, windowsHide: true, maxBuffer: 20e6 },
  (e, out) => ok(e ? null : out.toString('utf8'))));
async function projectInfoAsync(dir) {
  if (!fs.existsSync(dir)) return { exists: false };
  let names = []; try { names = fs.readdirSync(dir); } catch {}
  const info = { exists: true, stack: [...new Set(STACKS.filter(([f]) => names.includes(f)).map(([, s]) => s))], files: names.filter((n) => !n.startsWith('.')).length, repo: false };
  const readme = names.find((n) => /^readme(\.md|\.txt)?$/i.test(n));
  if (readme) { try { info.readme = fs.readFileSync(path.join(dir, readme), 'utf8').split('\n').map((l) => l.replace(/^[#>*\s-]+/, '').trim()).filter(Boolean).slice(0, 2).join(' · ').slice(0, 140); } catch {} }
  if (!names.includes('.git') && (await gitA(dir, ['rev-parse', '--is-inside-work-tree']))?.trim() !== 'true') return info;
  const [branch, st, log] = await Promise.all([gitA(dir, ['branch', '--show-current']), gitA(dir, ['status', '--porcelain']), gitA(dir, ['log', '-1', '--format=%h%x09%s%x09%cI'])]);
  info.repo = true;
  info.branch = branch?.trim() || '(detached)';
  info.dirty = (st || '').split('\n').filter(Boolean).length;
  if (log) { const [hash, subject, at] = log.trim().split('\t'); info.last = { hash, subject, at }; }
  return info;
}
const infoCache = new Map();
export function cachedInfo(dir) {
  const c = infoCache.get(dir);
  if (!c || (Date.now() - c.at > 20000 && !c.pending)) {
    const base = c || { at: 0, info: { exists: fs.existsSync(dir), stack: [], loading: true } };
    infoCache.set(dir, { ...base, pending: true });
    projectInfoAsync(dir).then((info) => infoCache.set(dir, { at: Date.now(), info, pending: false }))
      .catch(() => infoCache.set(dir, { ...base, at: Date.now(), pending: false }));
  }
  return infoCache.get(dir).info;
}

// 변경 사항 스냅샷 — 일 시작 전/후를 비교해 이번에 바뀐 파일만 보고한다
export function snapshot(dir) {
  if (!isRepo(dir)) return null;
  const map = new Map();
  for (const l of (git(dir, ['status', '--porcelain', '-uall']) || '').split('\n').filter(Boolean)) {
    const file = l.slice(3).trim().replace(/^"|"$/g, '');
    let mt = 0; try { mt = fs.statSync(path.join(dir, file)).mtimeMs; } catch {}
    map.set(file, l.slice(0, 2) + '|' + mt);
  }
  return map;
}
export function changesSince(dir, before) {
  if (!before) return { changes: [], diffStat: '' };
  const after = snapshot(dir) || new Map();
  const changes = [];
  for (const [file, sig] of after) {
    if (before.get(file) === sig) continue;
    const code = sig.split('|')[0];
    // preDirty = 일 시작 전부터 커밋 안 된 변경이 있던 파일 (커밋하면 그 변경도 같이 들어간다)
    changes.push({ file, kind: /\?|A/.test(code) ? 'added' : /D/.test(code) ? 'deleted' : 'modified', preDirty: before.has(file) });
  }
  for (const file of before.keys()) if (!after.has(file)) changes.push({ file, kind: 'reverted' });
  const tracked = changes.filter((c) => c.kind !== 'added').map((c) => c.file).slice(0, 60);
  const diffStat = tracked.length ? (git(dir, ['diff', '--stat', '--', ...tracked]) || '').trim() : '';
  // 파일별 +추가/−삭제 줄 수
  const num = new Map();
  if (tracked.length) for (const l of (git(dir, ['diff', '--numstat', '--', ...tracked]) || '').split('\n').filter(Boolean)) {
    const [a, d, f] = l.split('\t'); num.set(f, [Number(a) || 0, Number(d) || 0]);
  }
  for (const c of changes) {
    if (num.has(c.file)) [c.add, c.del] = num.get(c.file);
    else if (c.kind === 'added') { try { const t = fs.readFileSync(path.join(dir, c.file), 'utf8'); c.add = t.split('\n').length; c.del = 0; } catch {} }
  }
  return { changes: changes.slice(0, 200), diffStat };
}

// 내 컴퓨터에서 프로젝트 후보 찾기 (git 저장소나 프로젝트 파일이 있는 폴더)
let memo = { at: 0, list: [] };
export function discover() {
  if (Date.now() - memo.at < 60000) return memo.list;
  const home = os.homedir();
  const roots = ['Desktop', 'OneDrive/Desktop', 'Documents', 'OneDrive/Documents', 'OneDrive/문서', 'source/repos', 'projects', 'Projects',
    'dev', 'code', 'workspace', 'github', 'GitHub', ''].map((r) => path.join(home, r));
  const SKIP = /^(node_modules|AppData|\..*|Library|Applications|Pictures|Music|Videos|Downloads|OneDrive|Saved Games|Contacts|Favorites|Links|Searches|3D Objects)$/i;
  const found = new Map();
  const isProj = (d) => { try { const n = fs.readdirSync(d); return n.includes('.git') || STACKS.slice(0, 16).some(([f]) => n.includes(f)); } catch { return false; } };
  const walk = (dir, depth) => {
    if (found.size >= 60) return;
    let ents; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      if (!e.isDirectory() || SKIP.test(e.name)) continue;
      const abs = path.join(dir, e.name);
      if (isProj(abs)) { found.set(abs.toLowerCase(), abs); continue; }
      if (depth > 0) walk(abs, depth - 1);
    }
  };
  for (const r of roots) if (fs.existsSync(r)) walk(r, r === home ? 0 : 1);
  memo = { at: Date.now(), list: [...found.values()].map((p) => ({ path: p, name: path.basename(p) })) };
  return memo.list;
}

// Windows 폴더 선택 창 (맨 앞에 뜨게)
export function pickFolder() {
  if (process.platform !== 'win32') return Promise.resolve(null);
  const ps = `[Console]::OutputEncoding=[Text.Encoding]::UTF8; Add-Type -AssemblyName System.Windows.Forms;
$o=New-Object System.Windows.Forms.Form -Property @{TopMost=$true; ShowInTaskbar=$false; WindowState='Minimized'};
$d=New-Object System.Windows.Forms.FolderBrowserDialog; $d.Description='Good Boy 에게 맡길 프로젝트 폴더를 고르세요'; $d.ShowNewFolderButton=$false;
if($d.ShowDialog($o) -eq 'OK'){ $d.SelectedPath }`;
  return new Promise((ok) => {
    const p = spawn('powershell', ['-NoProfile', '-STA', '-Command', ps], { windowsHide: true });
    let out = ''; p.stdout.on('data', (d) => (out += d)); p.on('close', () => ok(out.trim() || null)); p.on('error', () => ok(null));
  });
}
export function openFolder(dir) {
  const cmd = process.platform === 'win32' ? 'explorer.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open';
  spawn(cmd, [dir], { detached: true, stdio: 'ignore' }).unref();
}
