// 🧪 run_check — 직원이 프로젝트의 검증·빌드 명령을 안전하게 돌리고, 결과를 짧게 받는 회사 도구.
// 직원 세션의 셸은 git 조회·npm test 정도로 막혀 있어서 pnpm·pytest 같은 검증을 못 돌리고 "직접 확인해 주세요"로 끝나곤 했다.
// 아무 명령이나 받지 않는다: 프로젝트에 등록된 검증 명령 + 프로젝트 파일로 알아낸 표준 명령(test·build·lint·typecheck)만.
// 결과는 통째로 주지 않고 실패한 부분(오류 줄 ±2줄) + 끝부분만 4천 자 안에서 — 긴 로그가 매 왕복 다시 읽히지 않게.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { getConfig, getProject } from './lib.mjs';

const has = (root, f) => fs.existsSync(path.join(root, f));
// 쓸 수 있는 명령: { 이름: { cmd, from } }
export function detectChecks(root, projectId = null) {
  const out = {};
  const p = projectId ? getProject(projectId) : null;
  if (p?.check) out.check = { cmd: p.check, from: '프로젝트에 등록된 검증 명령' };
  if (has(root, 'package.json')) {
    let pkg = {}; try { pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')); } catch {}
    const pm = has(root, 'pnpm-lock.yaml') ? 'pnpm' : has(root, 'yarn.lock') ? 'yarn' : has(root, 'bun.lockb') || has(root, 'bun.lock') ? 'bun' : 'npm';
    for (const s of ['test', 'build', 'lint', 'typecheck', 'type-check', 'check', 'test:unit', 'e2e']) {
      if (!pkg.scripts?.[s]) continue;
      const name = s === 'type-check' ? 'typecheck' : s.replace(':', '-');
      if (!out[name]) out[name] = { cmd: pm === 'npm' ? (s === 'test' ? 'npm test --silent' : `npm run ${s} --silent`) : `${pm} ${s === 'test' && pm !== 'yarn' ? 'test' : `run ${s}`}`, from: `package.json scripts.${s}` };
    }
  }
  if (has(root, 'pyproject.toml') || has(root, 'pytest.ini') || has(root, 'tests') && fs.readdirSync(path.join(root, 'tests')).some((f) => /^test_.*\.py$/.test(f)))
    out.test ||= { cmd: 'python -m pytest -q -x --no-header', from: 'Python (pytest)' };
  if (has(root, 'Cargo.toml')) { out.test ||= { cmd: 'cargo test --quiet', from: 'Cargo.toml' }; out.build ||= { cmd: 'cargo build --quiet', from: 'Cargo.toml' }; }
  if (has(root, 'go.mod')) { out.test ||= { cmd: 'go test ./...', from: 'go.mod' }; out.build ||= { cmd: 'go build ./...', from: 'go.mod' }; }
  return out;
}
// 긴 출력 → 실패한 곳 위주로 짧게
const BAD = /\b(error|errors|failed|failure|fail|panic|exception|traceback|assert(ion)?|expected|cannot|not found|undefined|TS\d{4})\b|✖|✗|×|FAIL|ERR!/i;
export function summarize(text, max = 4000) {
  const lines = String(text || '').replace(/\x1b\[[0-9;]*m/g, '').split(/\r?\n/);
  if (lines.join('\n').length <= max) return lines.join('\n').trim();
  const keep = new Set();
  lines.forEach((l, i) => { if (BAD.test(l)) for (let k = Math.max(0, i - 2); k <= Math.min(lines.length - 1, i + 2); k++) keep.add(k); });
  for (let i = Math.max(0, lines.length - 30); i < lines.length; i++) keep.add(i);
  const out = []; let last = -1, len = 0;
  for (const i of [...keep].sort((a, b) => a - b)) {
    const l = (i !== last + 1 ? `… (${i - last - 1}줄 생략)\n` : '') + lines[i].slice(0, 300);
    if (len + l.length > max) { out.push('… (더 있음 — 범위를 좁혀 다시 돌려)'); break; }
    out.push(l); len += l.length + 1; last = i;
  }
  return out.join('\n').trim();
}
export function runCheck(root, name, projectId = null) {
  const all = detectChecks(root, projectId), c = all[name];
  if (!c) return Promise.resolve({ ok: false, text: `'${name}' 명령이 없어요. 쓸 수 있는 것: ${Object.keys(all).join(', ') || '(없음 — 프로젝트 탭에서 검증 명령을 등록하세요)'}` });
  const limitMin = Math.max(1, Number(getConfig().checkTimeoutMin || 10));
  return new Promise((resolve) => {
    const t0 = Date.now(); let buf = '';
    const child = spawn(c.cmd, { cwd: root, shell: true, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, CI: '1', FORCE_COLOR: '0', NO_COLOR: '1' } });
    const add = (d) => { buf += d.toString(); if (buf.length > 2e6) buf = buf.slice(-1e6); };
    child.stdout.on('data', add); child.stderr.on('data', add);
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; try { if (process.platform === 'win32') spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }); else child.kill(); } catch {} }, limitMin * 60000);
    child.on('close', (code) => {
      clearTimeout(timer);
      const ok = code === 0 && !timedOut, secs = ((Date.now() - t0) / 1000).toFixed(1);
      resolve({ ok, code, text: `${ok ? '✅ 통과' : timedOut ? `⏱️ 시간 초과 (${limitMin}분)` : `❌ 실패 (exit ${code})`} · ${c.cmd} · ${secs}초\n${summarize(buf)}` });
    });
  });
}
