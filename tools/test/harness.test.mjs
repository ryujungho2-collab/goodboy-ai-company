// 하네스 테스트 — 실제 CLI 대신 가짜 엔진(tools/fake-engine.mjs)으로 회사 전체 흐름을 돌린다. 토큰 0.
// 실행: node --test tools/test/
// 테스트마다 임시 폴더에 회사 데이터·git 프로젝트·서버를 따로 띄우므로 운영 데이터(company/)는 건드리지 않는다.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((ok) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)); }); });
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

async function company({ limits = null, config = {}, env: extraEnv = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gb-test-'));
  const data = path.join(dir, 'company'), proj = path.join(dir, 'proj');
  fs.mkdirSync(data, { recursive: true }); fs.mkdirSync(proj, { recursive: true });
  const git = (...a) => execFileSync('git', ['-C', proj, '-c', 'user.name=test', '-c', 'user.email=t@t', ...a], { stdio: 'ignore' });
  fs.writeFileSync(path.join(proj, 'README.md'), '# 테스트 프로젝트\n');
  git('init', '-q'); git('add', '.'); git('commit', '-q', '-m', 'init');
  const port = await freePort();
  fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({ companyName: 'Test', port, community: false, publicPort: await freePort(), ...config }));
  fs.writeFileSync(path.join(data, 'projects.json'), JSON.stringify([{ id: 'proj', name: 'proj', path: proj, addedAt: new Date().toISOString() }]));
  const limitsFile = path.join(dir, 'limits.json');
  fs.writeFileSync(limitsFile, JSON.stringify(limits || {}));
  const fakeLog = path.join(dir, 'fake.jsonl');
  const env = { ...process.env, GB_DATA: data, GB_FAKE_ENGINE: '1', GB_FAKE_LOG: fakeLog, GB_LIMITS_FILE: limitsFile, CODEX_HOME: path.join(dir, 'codex-home'), GB_NO_TERMINAL: '1', GEMINI_CLI_HOME: path.join(dir, 'gemini-real'), ...extraEnv };
  const server = spawn(process.execPath, [path.join(ROOT, 'tools', 'server.mjs')], { env, stdio: 'ignore', windowsHide: true });
  const base = `http://127.0.0.1:${port}`;
  const api = async (url, body, method) => {
    const res = await fetch(base + url, body === undefined ? {} : { method: method || 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const j = await res.json().catch(() => ({}));
    if (!res.ok) { const e = new Error(j.error || res.statusText); e.status = res.status; throw e; }
    return j;
  };
  for (let i = 0; i < 100; i++) { try { await api('/api/company'); break; } catch { await sleep(100); } }
  const state = () => api('/api/company');
  const task = async (id) => (await state()).tasks.find((t) => t.id === id);
  const waitFor = async (fn, what, ms = 30000) => {
    const end = Date.now() + ms; let last;
    while (Date.now() < end) { last = await fn(await state()); if (last) return last; await sleep(150); }
    const st = await state().catch(() => ({ tasks: [] }));   // 실패 원인을 바로 볼 수 있게 업무 상태를 붙인다
    throw new Error(`시간 초과: ${what} — ${st.tasks.map((t) => `${t.id}:${t.assignee}:${t.status}:${String(t.note || '').slice(0, 80)}`).join(' | ')}`);
  };
  const calls = () => { try { return fs.readFileSync(fakeLog, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
  const stop = async () => {
    const s = await state().catch(() => null);
    for (const t of s?.tasks || []) for (const p of [t.workerPid, t.pid]) if (p && alive(p)) { try { process.kill(p); } catch {} }
    server.kill(); await sleep(200);
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  };
  return { api, state, task, waitFor, calls, stop, proj, data, env };
}
// 보고 대기가 될 때까지 기다렸다가 업무와 보고서를 돌려준다
async function untilReport(c, id) {
  const t = await c.waitFor((s) => { const t = s.tasks.find((x) => x.id === id); return t && ['review', 'blocked'].includes(t.status) && t; }, `${id} 보고`);
  const r = (await c.state()).reports.find((x) => x.id === t.report);
  return { t, r };
}

test('직접 지시 → 작업 → 보고서 (모델·강도·세션·바뀐 파일 기록)', async () => {
  const c = await company();
  try {
    const t0 = await c.api('/api/request', { text: 'README 오타 고쳐줘 [[write:fix.txt]]', to: 'kongi', project: 'proj' });
    const { t, r } = await untilReport(c, t0.id);
    assert.equal(t.status, 'review');
    assert.equal(r.structured?.headline, '가짜 보고');
    assert.ok(r.changes.some((x) => x.file === 'fix.txt'), '바뀐 파일에 fix.txt');
    assert.ok(t.sessions?.kongi?.id, '세션 ID 저장');
    assert.equal(t.sessions.kongi.inTok, 1000);
    const call = c.calls().at(-1);
    assert.equal(call.model, 'claude-haiku-5-5'); assert.equal(call.effort, 'low');   // 콩이 역할 기본값
  } finally { await c.stop(); }
});

test('지시창에서 고른 모델·강도가 그 업무에만 적용된다', async () => {
  const c = await company();
  try {
    const t0 = await c.api('/api/request', { text: '작은 수정', to: 'usagi', project: 'proj', model: 'claude-opus-5-5', effort: 'max' });
    await untilReport(c, t0.id);
    const call = c.calls().at(-1);
    assert.equal(call.model, 'claude-opus-5-5'); assert.equal(call.effort, 'max');
    await assert.rejects(c.api('/api/request', { text: 'x', to: 'shisa', effort: 'high' }), /추론 강도/);
    await assert.rejects(c.api('/api/request', { text: 'x', to: 'usagi', model: 'a b;rm' }), /모델 이름/);
  } finally { await c.stop(); }
});

test('반려하고 다시 시키기 → 지난 세션을 이어서 한다', async () => {
  const c = await company();
  try {
    const t0 = await c.api('/api/request', { text: '버튼 고쳐줘', to: 'kongi', project: 'proj' });
    const first = await untilReport(c, t0.id);
    const sid = first.t.sessions.kongi.id;
    await c.api(`/api/report/${first.r.id}`, { action: 'reject', comment: '색이 틀렸어', rerun: true });
    const t = await c.waitFor((s) => { const t = s.tasks.find((x) => x.id === t0.id); return t.status === 'review' && t.report !== first.r.id && t; }, '다시 보고');
    const call = c.calls().at(-1);
    assert.equal(call.resumeId, sid, '같은 세션으로 이어감');
    assert.match(call.prompt, /색이 틀렸어/);
    assert.equal(t.sessions.kongi.turns, 2);
    const r2 = (await c.state()).reports.find((x) => x.id === t.report);
    assert.equal(r2.structured.headline, '이어서 가짜 보고');
  } finally { await c.stop(); }
});

test('새 세션으로 체크하면 이어가지 않는다', async () => {
  const c = await company();
  try {
    const t0 = await c.api('/api/request', { text: '작은 일', to: 'kongi', project: 'proj' });
    const first = await untilReport(c, t0.id);
    await c.api(`/api/report/${first.r.id}`, { action: 'reject', comment: '처음부터', rerun: true, fresh: true });
    await c.waitFor((s) => { const t = s.tasks.find((x) => x.id === t0.id); return t.status === 'review' && t.report !== first.r.id; }, '다시 보고');
    assert.equal(c.calls().at(-1).resumeId, null);
  } finally { await c.stop(); }
});

test('보고서 질문 → 일한 세션에 읽기 전용으로 이어서 답한다', async () => {
  const c = await company();
  try {
    const t0 = await c.api('/api/request', { text: '작은 일', to: 'kongi', project: 'proj' });
    const { t, r } = await untilReport(c, t0.id);
    await c.api(`/api/report/${r.id}/ask`, { question: '왜 그렇게 했어?' });
    const r2 = await c.waitFor((s) => { const x = s.reports.find((y) => y.id === r.id); return x.thread?.at(-1)?.from === 'kongi' && x; }, '답변');
    assert.match(r2.thread.at(-1).text, /지난 세션 기억함/);
    const call = c.calls().at(-1);
    assert.equal(call.resumeId, t.sessions.kongi.id); assert.equal(call.readOnly, true);
  } finally { await c.stop(); }
});

test('피드백 → 직원이 기억하고, 보고서만 다시 쓴다 (파일은 안 고침)', async () => {
  const c = await company();
  try {
    const t0 = await c.api('/api/request', { text: '작은 일 [[write:a.txt]]', to: 'kongi', project: 'proj' });
    const { r } = await untilReport(c, t0.id);
    const before = c.calls().length;
    await c.api(`/api/report/${r.id}/feedback`, { text: '결론부터 3줄로 써', rewrite: true });
    const r2 = await c.waitFor((s) => { const x = s.reports.find((y) => y.id === r.id); return x.rewrittenAt && !x.rewriting && x; }, '다시 쓴 보고서');
    assert.equal(r2.structured.headline, '이어서 다시 쓴 가짜 보고');
    assert.equal(r2.rewrites.length, 1);
    const call = c.calls().slice(before).find((x) => x.kind === 'rewrite');
    assert.equal(call.readOnly, true);
    const s = await c.state();
    assert.equal(s.agents.kongi.notes.at(-1).text, '결론부터 3줄로 써');
    // 다음 일 지시에 피드백이 붙는다
    const t1 = await c.api('/api/request', { text: '다른 일', to: 'kongi', project: 'proj' });
    await untilReport(c, t1.id);
    assert.match(c.calls().at(-1).prompt, /사장님이 전에 준 피드백[\s\S]*결론부터 3줄로 써/);
  } finally { await c.stop(); }
});

test('이어서 시키기 → 후속 업무가 같은 세션을 넘겨받는다', async () => {
  const c = await company();
  try {
    const t0 = await c.api('/api/request', { text: '1단계', to: 'kongi', project: 'proj' });
    const { t, r } = await untilReport(c, t0.id);
    const f = await c.api(`/api/report/${r.id}/follow`, { text: '2단계도 해줘' });
    assert.equal(f.resumed, true);
    const t2 = (await untilReport(c, f.id)).t;
    assert.equal(t2.parent, t0.id);
    const call = c.calls().at(-1);
    assert.equal(call.resumeId, t.sessions.kongi.id); assert.match(call.prompt, /2단계도 해줘/);
  } finally { await c.stop(); }
});

test('진행 중인 업무 취소 → 프로세스가 멈추고 취소됨', async () => {
  const c = await company();
  try {
    const t0 = await c.api('/api/request', { text: '오래 걸리는 일 [[slow:60000]]', to: 'kongi', project: 'proj' });
    const t = await c.waitFor((s) => { const t = s.tasks.find((x) => x.id === t0.id); return t.status === 'doing' && t.pid && t; }, '진행 중');
    await sleep(300);
    const r = await c.api(`/api/task/${t0.id}/cancel`, {});
    assert.deepEqual(r.stopped, [t0.id]);
    await sleep(500);
    const after = await c.task(t0.id);
    assert.equal(after.status, 'canceled');
    assert.equal(alive(t.workerPid), false, '작업 프로세스 종료'); assert.equal(alive(t.pid), false, 'CLI 프로세스 종료');
    await assert.rejects(c.api(`/api/task/${t0.id}/cancel`, {}), /취소할 수 있는 업무가 없어요/);
  } finally { await c.stop(); }
});

test('엔진이 실패하면 막힘 보고서가 남는다', async () => {
  const c = await company();
  try {
    const t0 = await c.api('/api/request', { text: '실패할 일 [[fail]]', to: 'kongi', project: 'proj' });
    const { t, r } = await untilReport(c, t0.id);
    assert.equal(t.status, 'blocked'); assert.equal(r.failed, true);
  } finally { await c.stop(); }
});

test('작은 지시는 회의 없이, 한도가 바닥난 엔진 직원은 다른 엔진 직원이 대신 맡는다', async () => {
  const c = await company({ limits: { codex: { weekly: { left: 1 } }, claude: { weekly: { left: 60 } } } });
  try {
    const t0 = await c.api('/api/request', { text: '작은 수정 [[plan:hachiware,rakko,momonga]]', to: 'chiikawa', project: 'proj' });
    const parent = await c.waitFor((s) => { const t = s.tasks.find((x) => x.id === t0.id); return t.status === 'done' && t.children?.length && t; }, '분배');
    const s = await c.state();
    const kids = s.tasks.filter((x) => x.parent === t0.id);
    assert.deepEqual(kids.map((k) => k.assignee).sort(), ['momonga', 'pago', 'usagi'], '하치와레→우사기, 랏코 리뷰→파고(로컬)');
    assert.equal(c.calls().filter((x) => x.kind === 'meeting').length, 0, '회의 없음');
    const plan = c.calls().find((x) => x.kind === 'plan');
    assert.match(plan.prompt, /맡길 수 없는 직원[\s\S]*하치와레/);
    assert.ok(parent.children.length === 3);
  } finally { await c.stop(); }
});

test('큰 지시는 회의를 열고 회의록을 남긴다 (회의 발언은 추론 낮음)', async () => {
  const c = await company();
  try {
    const t0 = await c.api('/api/request', { text: '프로젝트 전체 구조 설계해줘 [[plan:kongi]]', to: 'chiikawa', project: 'proj' });
    await c.waitFor((s) => s.tasks.find((x) => x.id === t0.id).status === 'done', '분배', 60000);
    const meets = c.calls().filter((x) => x.kind === 'meeting');
    assert.ok(meets.length >= 2, '회의 발언');
    assert.ok(meets.filter((m) => m.engine !== 'gemini').every((m) => m.effort === 'low'), '회의 발언은 low');
    const s = await c.state();
    assert.ok(s.reports.some((r) => r.kind === 'minutes' && r.task === t0.id), '회의록');
  } finally { await c.stop(); }
});

test('같은 폴더를 고치는 업무는 순서대로 — 동시에 고치지 않는다', async () => {
  const c = await company({ config: { worktrees: false } });   // 복사본 동시 작업을 끈 순서 대기 방식
  try {
    const a = await c.api('/api/request', { text: '첫 번째 [[slow:2000]] [[write:a.txt]]', to: 'kongi', project: 'proj' });
    await c.waitFor((s) => s.tasks.find((x) => x.id === a.id).status === 'doing', 'a 진행');
    const b = await c.api('/api/request', { text: '두 번째 [[write:b.txt]]', to: 'usagi', project: 'proj' });
    await c.waitFor((s) => s.tasks.find((x) => x.id === b.id).status === 'waiting', 'b 순서 대기');
    const ra = await untilReport(c, a.id), rb = await untilReport(c, b.id);
    const calls = c.calls().filter((x) => x.kind === 'work');
    const ca = calls.find((x) => /첫 번째/.test(x.prompt)), cb = calls.find((x) => /두 번째/.test(x.prompt));
    assert.ok(cb.at >= ca.at + 2000, 'b 는 a 가 끝난 뒤 시작');
    assert.deepEqual(ra.r.changes.map((x) => x.file), ['a.txt'], 'a 보고서엔 a 파일만');
    assert.deepEqual(rb.r.changes.map((x) => x.file), ['b.txt'], 'b 보고서엔 b 파일만');
  } finally { await c.stop(); }
});

test('순서 대기 중인 업무도 취소할 수 있다', async () => {
  const c = await company({ config: { worktrees: false } });   // 복사본 동시 작업을 끈 순서 대기 방식
  try {
    const a = await c.api('/api/request', { text: '오래 [[slow:5000]]', to: 'kongi', project: 'proj' });
    await c.waitFor((s) => s.tasks.find((x) => x.id === a.id).status === 'doing', 'a 진행');
    const b = await c.api('/api/request', { text: '기다리는 일', to: 'usagi', project: 'proj' });
    const tb = await c.waitFor((s) => { const t = s.tasks.find((x) => x.id === b.id); return t.status === 'waiting' && t; }, 'b 대기');
    await c.api(`/api/task/${b.id}/cancel`, {});
    await sleep(400);
    assert.equal((await c.task(b.id)).status, 'canceled');
    assert.equal(alive(tb.workerPid), false);
    assert.equal(c.calls().filter((x) => /기다리는 일/.test(x.prompt)).length, 0, '엔진은 한 번도 안 불림');
  } finally { await c.stop(); }
});

// 검증 명령: CHECK_OK 파일이 있으면 통과. 가짜 엔진이 [[write:CHECK_OK]] 를 하면 통과하게 된다.
const CHECK = `node -e "process.exit(require('fs').existsSync('CHECK_OK')?0:3)"`;
async function setCheck(c) { await c.api('/api/projects/proj/check', { check: CHECK }); }

test('검증 관문 — 통과하면 결과가 보고서에 붙는다', async () => {
  const c = await company();
  try {
    await setCheck(c);
    const t0 = await c.api('/api/request', { text: '고쳐줘 [[write:CHECK_OK]]', to: 'kongi', project: 'proj' });
    const { r } = await untilReport(c, t0.id);
    assert.equal(r.check.ok, true); assert.equal(r.check.cmd, CHECK);
    assert.equal(c.calls().filter((x) => x.kind === 'work').length, 1, '다시 시키지 않음');
  } finally { await c.stop(); }
});

test('검증 관문 — 실패하면 출력과 함께 같은 세션에 돌려보내 한 번 고치게 한다', async () => {
  const c = await company();
  try {
    await setCheck(c);
    const t0 = await c.api('/api/request', { text: '고쳐줘 (검증 파일 안 만듦)', to: 'kongi', project: 'proj' });
    const { t, r } = await untilReport(c, t0.id);
    const works = c.calls().filter((x) => x.kind === 'work');
    assert.equal(works.length, 2, '한 번 더 고치러 감');
    assert.equal(works[1].resumeId, t.sessions.kongi.id, '같은 세션');
    assert.match(works[1].prompt, /검증 명령[\s\S]*실패했어 \(exit 3\)/);
    assert.equal(r.check.ok, false); assert.equal(r.check.retried, true); assert.equal(r.check.code, 3);
  } finally { await c.stop(); }
});

test('보고서 형식이 틀리면 일은 다시 안 하고 보고서만 다시 받는다', async () => {
  const c = await company();
  try {
    const t0 = await c.api('/api/request', { text: '작은 일 [[badonce]] [[write:x.txt]]', to: 'kongi', project: 'proj' });
    const { r } = await untilReport(c, t0.id);
    assert.equal(r.repaired, true);
    assert.equal(r.structured?.headline, '이어서 가짜 보고');
    const calls = c.calls();
    assert.equal(calls.at(-1).readOnly, true, '고칠 땐 읽기 전용');
    assert.deepEqual(r.changes.map((x) => x.file), ['x.txt']);
  } finally { await c.stop(); }
});

test('성적표 — 승인·반려·검증·토큰이 직원별로 집계된다', async () => {
  const c = await company();
  try {
    await setCheck(c);
    const a = await c.api('/api/request', { text: '일1 [[write:CHECK_OK]]', to: 'kongi', project: 'proj' });
    const ra = await untilReport(c, a.id);
    await c.api(`/api/report/${ra.r.id}`, { action: 'approve' });
    fs.rmSync(path.join(c.proj, 'CHECK_OK'));          // 두 번째 일은 검증이 실패하도록
    const b =await c.api('/api/request', { text: '일2', to: 'kongi', project: 'proj' });
    const rb = await untilReport(c, b.id);
    await c.api(`/api/report/${rb.r.id}`, { action: 'reject', comment: '아니야' });
    const s = (await c.state()).stats.kongi;
    assert.equal(s.tasks, 2); assert.equal(s.done, 1);
    assert.equal(s.approved, 1); assert.equal(s.rejected, 1); assert.equal(s.approveRate, 50);
    assert.equal(s.checks, 2); assert.equal(s.checksOk, 1);
    assert.ok(s.avgIn > 0 && s.tokTasks === 2);
    assert.equal((await c.state()).stats.usagi.tasks, 0);
  } finally { await c.stop(); }
});

test('세션 대화 보기 — 지시·답변이 세션별로 모이고, 이어간 대화도 한 줄기로 보인다', async () => {
  const c = await company();
  try {
    const t0 = await c.api('/api/request', { text: '첫 지시 [[write:s.txt]]', to: 'kongi', project: 'proj' });
    const first = await untilReport(c, t0.id);
    await c.api(`/api/report/${first.r.id}`, { action: 'reject', comment: '두 번째 요청', rerun: true });
    await c.waitFor((s) => { const t = s.tasks.find((x) => x.id === t0.id); return t.status === 'review' && t.report !== first.r.id; }, '다시 보고');
    const tr = await c.api(`/api/session?task=${t0.id}&agent=kongi`);
    const prompts = tr.items.filter((x) => x.role === 'prompt');
    assert.equal(prompts.length, 2); assert.match(prompts[0].text, /첫 지시/); assert.match(prompts[1].text, /두 번째 요청/);
    assert.equal(prompts[1].resume, tr.id);
    assert.ok(tr.items.filter((x) => x.role === 'agent').length >= 2);
    assert.equal(tr.busy, false); assert.equal(tr.canResume, true);
  } finally { await c.stop(); }
});

test('세션 터미널 열기 — 일하는 중엔 막고, 끝나면 이어갈 명령을 준다', async () => {
  const c = await company();
  try {
    const t0 = await c.api('/api/request', { text: '오래 [[slow:3000]]', to: 'kongi', project: 'proj' });
    await c.waitFor((s) => s.tasks.find((x) => x.id === t0.id).sessions?.kongi?.id || null, '세션 생김').catch(() => null);
    // 진행 중엔 세션 기록이 아직 없을 수 있다 → 끝난 뒤를 본다
    const { t } = await untilReport(c, t0.id);
    const r = await c.api('/api/session/open', { task: t0.id, agent: 'kongi' });
    assert.equal(r.opened, false); assert.match(r.command, new RegExp(`claude --resume ${t.sessions.kongi.id}`));
    // 다시 일하는 중으로 만들면 막힌다
    await c.api(`/api/report/${t.report}`, { action: 'reject', comment: '다시 [[slow:3000]]', rerun: true });
    await c.waitFor((s) => s.tasks.find((x) => x.id === t0.id).status === 'doing', '다시 진행');
    await assert.rejects(c.api('/api/session/open', { task: t0.id, agent: 'kongi' }), /일하는 중/);
  } finally { await c.stop(); }
});

test('Codex 가 오류 이벤트로 실패하면 그 이유가 막힘 보고서에 남는다 (exit 1 만 남지 않게)', async () => {
  const c = await company();
  try {
    const t0 = await c.api('/api/request', { text: '리뷰 [[fail]]', to: 'rakko', project: 'proj' });
    const { t, r } = await untilReport(c, t0.id);
    assert.equal(t.status, 'blocked');
    assert.match(r.body, /fake failure/);
  } finally { await c.stop(); }
});

test('보고서 — 답·완료 기준·결정(선택지·추천)·커밋 판단이 구조로 남는다', async () => {
  const c = await company();
  try {
    const t0 = await c.api('/api/request', { text: '뭐가 문제인지 봐줘', to: 'kongi', project: 'proj' });
    const { r } = await untilReport(c, t0.id);
    const s = r.structured;
    assert.equal(s.answer, '가짜 답: 문제는 이거예요');
    assert.deepEqual(s.criteria[0], { item: '가짜 기준', met: true, evidence: '가짜 근거' });
    assert.deepEqual(s.decide[0], { q: 'A냐 B냐', options: ['A', 'B'], recommend: 'A', why: '싸서' });
    assert.deepEqual(s.commit, { safe: true, why: '이 업무 변경만' });
    assert.match(c.calls().at(-1).prompt, /"answer"[\s\S]*"criteria"[\s\S]*"commit"/);
  } finally { await c.stop(); }
});

test('짧은 후속 지시엔 같은 프로젝트의 최근 지시와 결과가 붙는다', async () => {
  const c = await company();
  try {
    const a = await c.api('/api/request', { text: '움직이는 건축 모델 만들어줘', to: 'kongi', project: 'proj' });
    await untilReport(c, a.id);
    const b = await c.api('/api/request', { text: '더 해봐', to: 'kongi', project: 'proj' });
    await untilReport(c, b.id);
    const p = c.calls().at(-1).prompt;
    assert.match(p, /최근 사장님 지시와 결과[\s\S]*움직이는 건축 모델 만들어줘[\s\S]*가짜 보고/);
    assert.match(p, /후속·정정일 가능성/);
  } finally { await c.stop(); }
});

test('팀장 분배 — 목표와 완료 기준이 업무로 흘러가 작업 지시에 들어간다', async () => {
  const c = await company();
  try {
    const t0 = await c.api('/api/request', { text: '작은 일 [[plan:kongi]]', to: 'chiikawa', project: 'proj' });
    const p = await c.waitFor((s) => { const t = s.tasks.find((x) => x.id === t0.id); return t.status === 'done' && t.children?.length && t; }, '분배');
    assert.equal(p.goal, '가짜 목표');
    const kid = (await c.state()).tasks.find((x) => x.parent === t0.id);
    assert.deepEqual(kid.criteria, ['kongi.txt 가 있다']);
    await untilReport(c, kid.id);
    const work = c.calls().filter((x) => x.kind === 'work').at(-1).prompt;
    assert.match(work, /완료 기준 \(보고서 criteria[\s\S]*kongi\.txt 가 있다/);
    assert.match(work, /사장님 목표: 가짜 목표/);
  } finally { await c.stop(); }
});

test('모호한 지시 — 팀장이 먼저 묻고, 답하면 그 답으로 다시 분배한다', async () => {
  const c = await company();
  try {
    const t0 = await c.api('/api/request', { text: '뭔가 만들어봐 [[ask]] [[plan:kongi]]', to: 'chiikawa', project: 'proj' });
    const t = await c.waitFor((s) => { const t = s.tasks.find((x) => x.id === t0.id); return t.status === 'review' && t; }, '질문');
    const q = (await c.state()).reports.find((r) => r.id === t.report);
    assert.equal(q.kind, 'clarify'); assert.equal(q.ask.q, '무엇을 만들까요?'); assert.deepEqual(q.ask.options, ['계산기', '달력']);
    assert.equal((await c.state()).tasks.filter((x) => x.parent === t0.id).length, 0, '묻는 동안 분배 안 함');
    await c.api(`/api/report/${q.id}/clarify`, { answer: '계산기' });
    await c.waitFor((s) => s.tasks.find((x) => x.id === t0.id).children?.length, '답 받고 분배');
    const plan = c.calls().filter((x) => x.kind === 'plan').at(-1).prompt;
    assert.match(plan, /사장님이 질문에 답한 내용[\s\S]*A: 계산기/);
  } finally { await c.stop(); }
});

test('막힘 진단 — 한도 오류는 이유·풀리는 시각·할 일이 보고서에 남고, 다른 직원에게 넘길 수 있다', async () => {
  const c = await company();
  try {
    const t0 = await c.api('/api/request', { text: '리뷰 [[quota]]', to: 'rakko', project: 'proj' });
    const { t, r } = await untilReport(c, t0.id);
    assert.equal(r.failure.kind, 'limit'); assert.match(r.failure.reset, /Nov 4th/);
    assert.match(r.body, /사용 한도 소진[\s\S]*할 수 있는 것/);
    await c.api(`/api/task/${t0.id}/reassign`, { to: 'momonga' });
    // 넘겨받은 지시에도 [[quota]] 가 남아 있어 가짜 엔진은 다시 실패한다 — 여기선 '넘겨져서 다른 엔진으로 실행됐는지'만 본다
    await c.waitFor((s) => { const x = s.tasks.find((y) => y.id === t0.id); return x.assignee === 'momonga' && ['review', 'blocked'].includes(x.status) && x; }, '넘겨받아 실행');
    const last = c.calls().at(-1);
    assert.equal(last.engine, 'claude'); assert.match(last.prompt, /원래 랏코 담당/);
  } finally { await c.stop(); }
});

test('시작 전 한도 확인 — 엔진이 0% 면 CLI 를 띄우지 않고 바로 막힘으로 알린다', async () => {
  const c = await company({ limits: { codex: { weekly: { left: 0 } } } });
  try {
    const t0 = await c.api('/api/request', { text: '리뷰해줘', to: 'rakko', project: 'proj' });
    const { t, r } = await untilReport(c, t0.id);
    assert.equal(t.status, 'blocked'); assert.equal(r.failure.kind, 'limit'); assert.match(r.body, /시작하지 않았어요/);
    assert.equal(c.calls().length, 0, '엔진 호출 0번');
  } finally { await c.stop(); }
});

test('회의록 — 결정과 배정이 회의 내용보다 먼저 나온다', async () => {
  const c = await company();
  try {
    const t0 = await c.api('/api/request', { text: '프로젝트 전체 구조 설계해줘 [[plan:kongi]]', to: 'chiikawa', project: 'proj' });
    await c.waitFor((s) => s.tasks.find((x) => x.id === t0.id).status === 'done', '분배', 60000);
    const m = (await c.state()).reports.find((r) => r.kind === 'minutes' && r.task === t0.id);
    const b = m.body;
    assert.ok(b.indexOf('── 결정 ──') < b.indexOf('── 회의 내용 ──'));
    assert.ok(b.indexOf('── 업무 배정 ──') < b.indexOf('── 회의 내용 ──'));
    assert.match(b, /🎯 목표: 가짜 목표/);
  } finally { await c.stop(); }
});

test('Prospero 로컬 직원 — prospero run 으로 일하고, 반려하면 --resume 으로 같은 세션을 잇는다', async () => {
  const c = await company();
  try {
    const t0 = await c.api('/api/request', { text: '간단한 수정 [[write:p.txt]]', to: 'pago', project: 'proj' });
    const first = await untilReport(c, t0.id);
    assert.equal(first.r.structured.headline, '가짜 보고');
    const call = c.calls().at(-1);
    assert.equal(call.engine, 'prospero'); assert.equal(call.model, 'local/huihui_ai/gpt-oss-abliterated:20b'); assert.equal(call.readOnly, false);
    const sid = first.t.sessions.pago.id;
    assert.match(sid, /^20261101-/);
    assert.equal(first.t.sessions.pago.inTok, 900);
    await c.api(`/api/report/${first.r.id}`, { action: 'reject', comment: '다시', rerun: true });
    await c.waitFor((s) => { const t = s.tasks.find((x) => x.id === t0.id); return t.status === 'review' && t.report !== first.r.id; }, '다시 보고');
    assert.equal(c.calls().at(-1).resumeId, sid);
    const tr = await c.api(`/api/session?task=${t0.id}&agent=pago`);
    assert.ok(tr.items.some((x) => x.role === 'agent') && tr.items.filter((x) => x.role === 'prompt').length === 2);
  } finally { await c.stop(); }
});

test('Codex 가 바닥나면 랏코 리뷰는 로컬 일꾼이 읽기 전용으로, 다른 일이 끝난 뒤에 대신한다', async () => {
  const c = await company({ limits: { codex: { weekly: { left: 0 } } } });
  try {
    const t0 = await c.api('/api/request', { text: '작은 수정 [[plan:usagi,rakko]]', to: 'chiikawa', project: 'proj' });
    await c.waitFor((s) => s.tasks.find((x) => x.id === t0.id).children?.length, '분배');
    const kids = (await c.state()).tasks.filter((x) => x.parent === t0.id);
    const review = kids.find((k) => k.assignee === 'pago');
    assert.ok(review, '랏코 → 파고'); assert.equal(review.readOnly, true); assert.equal(review.review, true);
    await untilReport(c, review.id);
    const calls = c.calls().filter((x) => x.kind === 'work');
    const rc = calls.find((x) => x.engine === 'prospero'), uc = calls.find((x) => x.engine === 'claude');
    assert.equal(rc.readOnly, true, '리뷰는 읽기 전용(-r readonly)');
    assert.ok(rc.at > uc.at, '리뷰는 다른 일 다음');
  } finally { await c.stop(); }
});

test('시작 전 확인 — 로컬 모델 서버가 꺼져 있으면 기다리지 않고 바로 막힘으로 알린다', async () => {
  const c = await company({ config: { prosperoUrl: 'http://127.0.0.1:9/v1/' }, env: { GB_FAKE_PREFLIGHT: '1' } });
  try {
    const t0 = await c.api('/api/request', { text: '일', to: 'pago', project: 'proj' });
    const { t, r } = await untilReport(c, t0.id);
    assert.equal(t.status, 'blocked'); assert.equal(r.failure.kind, 'local-down');
    assert.equal(c.calls().length, 0, '엔진을 띄우지 않음');
  } finally { await c.stop(); }
});

test('곁대화(포크) — 일하는 중에도 Claude 세션을 포크해서 열 수 있다', async () => {
  const c = await company();
  try {
    const t0 = await c.api('/api/request', { text: '첫 일', to: 'kongi', project: 'proj' });
    const { t } = await untilReport(c, t0.id);
    await c.api(`/api/report/${t.report}`, { action: 'reject', comment: '다시 [[slow:3000]]', rerun: true });
    await c.waitFor((s) => s.tasks.find((x) => x.id === t0.id).status === 'doing', '진행');
    await assert.rejects(c.api('/api/session/open', { task: t0.id, agent: 'kongi' }), /일하는 중/);
    const r = await c.api('/api/session/open', { task: t0.id, agent: 'kongi', fork: true });
    assert.match(r.command, new RegExp(`claude --resume ${t.sessions.kongi.id} --fork-session`));
  } finally { await c.stop(); }
});

test('보고서 스키마 강제 — 보고서를 받는 Claude·Codex 실행에만 스키마를 넘긴다', async () => {
  const c = await company();
  try {
    const t0 = await c.api('/api/request', { text: '작은 일', to: 'kongi', project: 'proj' });
    await untilReport(c, t0.id);
    const t1 = await c.api('/api/request', { text: '리뷰', to: 'rakko', project: 'proj' });
    await untilReport(c, t1.id);
    const t2 = await c.api('/api/request', { text: '일', to: 'pago', project: 'proj' });
    await untilReport(c, t2.id);
    const calls = c.calls();
    assert.equal(calls.find((x) => x.engine === 'claude').schema, true);
    assert.equal(calls.find((x) => x.engine === 'codex').schema, true);
    assert.equal(calls.find((x) => x.engine === 'prospero').schema, false, 'Prospero 는 스키마 옵션 없음');
    const t3 = await c.api('/api/request', { text: '작은 일 [[plan:kongi]]', to: 'chiikawa', project: 'proj' });
    await c.waitFor((s) => s.tasks.find((x) => x.id === t3.id).status === 'done', '분배');
    assert.equal(c.calls().find((x) => x.kind === 'plan').schema, false, '분배(계획)엔 보고서 스키마 안 씀');
  } finally { await c.stop(); }
});

test('프로젝트 브리핑 — 보고서 learned 가 쌓여 다음 지시에 붙고, 사장님이 지울 수 있다', async () => {
  const c = await company();
  try {
    const a = await c.api('/api/request', { text: '일 [[learn:테스트는 node --test 로 돌린다]]', to: 'kongi', project: 'proj' });
    await untilReport(c, a.id);
    let p = (await c.api('/api/projects')).find((x) => x.id === 'proj');
    assert.equal(p.brief.length, 1); assert.equal(p.brief[0].text, '테스트는 node --test 로 돌린다');
    const b = await c.api('/api/request', { text: '다른 일 [[learn:테스트는 node --test 로 돌린다.]]', to: 'usagi', project: 'proj' });
    await untilReport(c, b.id);
    assert.match(c.calls().at(-1).prompt, /프로젝트 브리핑[\s\S]*테스트는 node --test 로 돌린다/);
    p = (await c.api('/api/projects')).find((x) => x.id === 'proj');
    assert.equal(p.brief.length, 1, '비슷한 사실은 합친다');
    await c.api('/api/projects/proj/brief', { remove: p.brief[0].at });
    p = (await c.api('/api/projects')).find((x) => x.id === 'proj');
    assert.equal((p.brief || []).length, 0);
  } finally { await c.stop(); }
});

test('리뷰 모드 — 리뷰어가 동료 업무의 diff 를 받고, 우선순위 지적과 판정을 낸다', async () => {
  const c = await company();
  try {
    const t0 = await c.api('/api/request', { text: '작은 수정 [[plan:usagi,rakko]]', to: 'chiikawa', project: 'proj' });
    await c.waitFor((s) => s.tasks.find((x) => x.id === t0.id).children?.length, '분배');
    const review = (await c.state()).tasks.find((x) => x.parent === t0.id && x.assignee === 'rakko');
    const { r } = await untilReport(c, review.id);
    const rc = c.calls().filter((x) => x.kind === 'work' && x.engine === 'codex').at(-1);
    assert.match(rc.prompt, /리뷰 모드 — 동료 업무와 실제 변경\(diff\)[\s\S]*새 파일: usagi\.txt/);
    assert.match(rc.prompt, /priority: P0 = 머지 막아야 함/);
    assert.equal(r.structured.verdict, 'needs-fix');
    assert.deepEqual(r.structured.findings.map((f) => f.priority), ['P1', 'P3'], '우선순위 순');
    assert.equal(r.structured.findings[0].file, 'usagi.txt');
  } finally { await c.stop(); }
});

test('공유 기억 — 모든 엔진(Claude·Codex·Gemini)이 기억 도구를 받고, 보고서 learned 가 기억에 쌓여 검색된다', async () => {
  const c = await company({ env: { GB_MEMORY_NO_EMBED: '1' } });
  try {
    for (const [to, text] of [['kongi', '일 [[learn:빌드는 npm run build 로 한다]]'], ['rakko', '리뷰'], ['shisa', '디자인'], ['pago', '일']]) {
      const t = await c.api('/api/request', { text, to, project: 'proj' });
      await untilReport(c, t.id);
    }
    const calls = c.calls().filter((x) => x.kind !== 'plan');
    for (const e of ['claude', 'codex', 'gemini']) {
      const x = calls.find((y) => y.engine === e);
      assert.equal(x.memory, true, `${e} 가 기억 도구를 받음`);
      assert.match(x.prompt, /memory_search/, `${e} 지시에 기억 사용 규칙`);
    }
    assert.equal(calls.find((y) => y.engine === 'prospero').memory, false, 'Prospero 는 MCP 없음');
    const m = await c.api('/api/memory?q=' + encodeURIComponent('npm run build') + '&project=proj');
    assert.equal(m.items[0]?.text, '빌드는 npm run build 로 한다');
    assert.equal(m.items[0]?.agent, 'kongi');
    await c.api('/api/memory/' + m.items[0].id, {}, 'DELETE');
    assert.equal((await c.api('/api/memory?project=proj')).items.length, 0, '사장님이 지울 수 있다');
  } finally { await c.stop(); }
});

// 회사 MCP(stdio)에 직접 붙어 도구를 부른다 — 직원 CLI 가 하는 것과 같은 JSON-RPC
function mcp(env) {
  const child = spawn(process.execPath, ['--no-warnings', path.join(ROOT, 'tools', 'office-mcp.mjs')], { env, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
  let buf = '', id = 0; const wait = new Map();
  child.stdout.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1); wait.get(m.id)?.(m); } });
  const rpc = (method, params = {}) => new Promise((r) => { wait.set(++id, r); child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); });
  return { rpc, tool: async (name, args = {}) => (await rpc('tools/call', { name, arguments: args })).result, close: () => child.kill() };
}

test('업무 순서 — 앞 업무가 끝나야 뒤 업무가 시작되고, 앞 업무 결과를 인계받는다', async () => {
  const c = await company();
  try {
    const t = await c.api('/api/request', { text: '순서 일 [[plan:usagi,kongi]] [[after:1:0]] [[subslow:1500]]', to: 'chiikawa', project: 'proj' });
    const [first, second] = await c.waitFor((s) => { const k = s.tasks.filter((x) => x.parent === t.id); return k.length === 2 && k; }, '분배');
    const u = first.assignee === 'usagi' ? first : second, k = first.assignee === 'kongi' ? first : second;
    assert.deepEqual((await c.task(k.id)).deps, [u.id], '콩이 업무는 우사기 업무 다음');
    await c.waitFor((s) => s.tasks.find((x) => x.id === u.id).status === 'doing', '우사기 시작');
    assert.equal((await c.task(k.id)).status, 'waiting', '앞 업무가 하는 동안 뒤 업무는 대기');
    await untilReport(c, u.id);
    await untilReport(c, k.id);
    const kc = c.calls().find((x) => x.kind === 'work' && x.prompt.includes(`[${k.id}] 가짜 업무 kongi`));
    assert.ok(kc.prompt.includes('선행 업무 인계') && kc.prompt.slice(kc.prompt.indexOf('선행 업무 인계')).includes(u.id), '뒤 업무 지시에 앞 업무 인계');
    const uDone = c.calls().find((x) => x.kind === 'work' && x.prompt.includes(`[${u.id}] 가짜 업무 usagi`)).at;
    assert.ok(kc.at > uDone + 1400, '뒤 업무는 앞 업무(1.5초 걸림)가 끝난 뒤에 시작');
    const ev = (await c.state()).events.find((e) => e.type === 'handoff');
    assert.equal(ev?.agent, 'usagi'); assert.equal(ev?.to, 'kongi');
  } finally { await c.stop(); }
});

test('사내 메신저 — 직원끼리 메시지를 주고받고, 동료에게 물으면 그 동료 엔진이 답한다', async () => {
  const c = await company({ env: { GB_MEMORY_NO_EMBED: '1' } });
  const hachi = mcp({ ...c.env, GB_AGENT: 'hachiware', GB_PROJECT: 'proj' });
  try {
    const t = await c.api('/api/request', { text: '일', to: 'hachiware', project: 'proj', run: false });
    const asker = mcp({ ...c.env, GB_AGENT: 'hachiware', GB_PROJECT: 'proj', GB_TASK: t.id });
    const usagi = mcp({ ...c.env, GB_AGENT: 'usagi', GB_PROJECT: 'proj' });
    try {
      const names = (await asker.rpc('tools/list')).result.tools.map((x) => x.name);
      for (const n of ['team_status', 'team_send', 'team_inbox', 'team_ask', 'memory_search']) assert.ok(names.includes(n), n);
      assert.match((await asker.tool('team_status')).content[0].text, /kurimanju/);
      assert.match((await asker.tool('team_send', { to: 'usagi', text: 'api.js 의 응답 모양을 바꿨어, 화면 쪽 확인해 줘' })).content[0].text, /보냈어요/);
      assert.match((await usagi.tool('team_inbox')).content[0].text, /하치와레 → 우사기: api\.js 의 응답 모양/);
      assert.match((await usagi.tool('team_inbox')).content[0].text, /새 메시지가 없어요/, '한 번 읽으면 읽음');
      assert.ok((await asker.tool('team_send', { to: 'usagi', text: 'token = abcdefghij123' })).isError, '비밀은 못 보냄');
      const ans = (await asker.tool('team_ask', { to: 'kurimanju', question: '이 논문 식 3 의 정규화는 L2 야 L1 이야?' })).content[0].text;
      assert.match(ans, /쿠리만쥬의 답:[\s\S]*가짜 상담 답/);
      const cc = c.calls().find((x) => x.kind === 'consult');
      assert.equal(cc.engine, 'claude'); assert.equal(cc.readOnly, true); assert.equal(cc.memory, true, '상담 세션도 회사 도구는 받되 다시 묻기는 없음');
      const msgs = (await c.api('/api/team')).messages;
      assert.deepEqual(msgs.map((m) => m.kind), ['dm', 'ask', 'answer']);
      assert.equal(msgs[2].from, 'kurimanju'); assert.equal(msgs[2].to, 'hachiware');
      assert.equal((await c.task(t.id)).asks, 1);
      // 업무를 시작할 때 안 읽은 메시지는 지시에 붙는다
      await c.api('/api/team', { to: 'kongi', text: '콩이야, README 오타는 이미 고쳤어' });
      const k = await c.api('/api/request', { text: '작은 일', to: 'kongi', project: 'proj' });
      await untilReport(c, k.id);
      assert.match(c.calls().filter((x) => x.kind === 'work').at(-1).prompt, /사장님 → 콩이: 콩이야, README 오타는 이미 고쳤어/);
    } finally { asker.close(); usagi.close(); }
  } finally { hachi.close(); await c.stop(); }
});

test('동시 작업 — 같은 프로젝트를 고치는 중이면 복사본(git worktree)에서 동시에 하고, 끝나면 원래 폴더에 합친다', async () => {
  const c = await company();
  try {
    fs.writeFileSync(path.join(c.proj, 'notes.txt'), '커밋 안 된 메모\n');              // 원래 폴더의 커밋 안 된 새 파일
    const a = await c.api('/api/request', { text: '긴 일 [[slow:2500]] [[write:a.txt]]', to: 'usagi', project: 'proj' });
    await c.waitFor((s) => s.tasks.find((x) => x.id === a.id).status === 'doing', '우사기 시작');
    const b = await c.api('/api/request', { text: '짧은 일 [[write:b.txt]] [[write:README.md]]', to: 'kongi', project: 'proj' });
    await c.waitFor((s) => s.tasks.find((x) => x.id === b.id).worktree, '콩이는 복사본에서');
    assert.equal((await c.task(a.id)).status, 'doing', '우사기가 아직 하는 중에 콩이도 동시에');
    const bc = await c.waitFor(() => c.calls().find((x) => x.kind === 'work' && x.prompt.includes(`[${b.id}]`)), '콩이 실행');
    assert.notEqual(path.resolve(bc.cwd), path.resolve(c.proj), '콩이는 복사본 폴더에서 일함');
    assert.ok(fs.existsSync(path.join(bc.cwd, 'notes.txt')), '복사본에도 커밋 안 된 새 파일');
    const rb = (await untilReport(c, b.id)).r;
    await untilReport(c, a.id);
    for (const f of ['a.txt', 'b.txt']) assert.ok(fs.existsSync(path.join(c.proj, f)), `${f} 가 원래 폴더에`);
    assert.match(fs.readFileSync(path.join(c.proj, 'README.md'), 'utf8'), /^fake \d+/, '콩이가 고친 README 가 합쳐짐');
    assert.equal(fs.readFileSync(path.join(c.proj, 'notes.txt'), 'utf8'), '커밋 안 된 메모\n', '원래 메모는 그대로');
    assert.ok(rb.worktree?.ok, JSON.stringify(rb.worktree)); assert.match(rb.body, /동시 작업/);
    assert.ok(!fs.existsSync(bc.cwd), '복사본은 정리');
    assert.equal(execFileSync('git', ['-C', c.proj, 'branch', '--list', 'gb/*'], { encoding: 'utf8' }).trim(), '', '임시 브랜치도 정리');
  } finally { await c.stop(); }
});

test('동시 작업 충돌 — 같은 파일을 둘 다 고쳐 못 합치면 브랜치에 남기고 보고한다', async () => {
  const c = await company();
  try {
    const a = await c.api('/api/request', { text: '긴 일 [[slow:2500]] [[write:README.md]]', to: 'usagi', project: 'proj' });
    await c.waitFor((s) => s.tasks.find((x) => x.id === a.id).status === 'doing', '우사기 시작');
    const b = await c.api('/api/request', { text: '짧은 일 [[write:README.md]]', to: 'kongi', project: 'proj' });
    const rb = (await untilReport(c, b.id)).r;
    await untilReport(c, a.id);
    assert.equal(rb.worktree?.ok, false); assert.match(rb.body, /합치기 충돌[\s\S]*gb\//);
    assert.match(execFileSync('git', ['-C', c.proj, 'branch', '--list', 'gb/*'], { encoding: 'utf8' }), new RegExp(`gb/${b.id}`), '콩이 변경은 브랜치에');
    assert.match(execFileSync('git', ['-C', c.proj, 'show', `gb/${b.id}:README.md`], { encoding: 'utf8' }), /^fake \d+/);
  } finally { await c.stop(); }
});

test('휴대폰 알림 — 보고서가 올라오면 ntfy 로 알린다 (가짜 ntfy 서버)', async () => {
  const got = [];
  const http = await import('node:http');
  const srv = http.createServer((req, res) => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => { got.push({ url: req.url, title: req.headers.title, body: b }); res.end('ok'); }); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const c = await company({ config: { notify: { ntfy: `http://127.0.0.1:${srv.address().port}/goodboy-test`, events: ['report', 'blocked'] } } });
  try {
    await sleep(3500);                                          // 알림 감시가 시작된 뒤의 사건만 보낸다
    const t = await c.api('/api/request', { text: '일', to: 'kongi', project: 'proj' });
    await untilReport(c, t.id);
    await c.waitFor(() => got.length >= 1 && got, 'ntfy 알림', 15000);
    assert.equal(got[0].url, '/goodboy-test'); assert.equal(got[0].title, 'Good Boy');
    assert.match(got[0].body, /📄 콩이: R-\d+ 보고서 제출/);
    const n = await c.api('/api/notify');
    assert.equal(n.ntfy, `http://127.0.0.1:${srv.address().port}/goodboy-test`);
    await assert.rejects(c.api('/api/notify', { discord: 'https://evil.example/hook' }), /디스코드 웹훅/);
  } finally { srv.close(); await c.stop(); }
});

test('휴대폰 접속 — 켜면 이 PC 밖에서도 열리지만 접속 키가 있어야 하고, 설정은 PC 에서만 바꾼다', async (t) => {
  const lan = Object.values(os.networkInterfaces()).flat().find((a) => a && a.family === 'IPv4' && !a.internal)?.address;
  if (!lan) return t.skip('이 PC 에 와이파이/랜 주소가 없음');
  const c = await company({ config: { remote: true, remoteKey: 'test-key-123456' } });
  try {
    const base = `http://${lan}:${(await c.api('/api/remote')).port}`;
    assert.equal((await fetch(`${base}/api/company`)).status, 401, '키 없으면 막힘');
    assert.equal((await fetch(`${base}/api/company`, { headers: { cookie: 'gb_key=wrong' } })).status, 401, '틀린 키도 막힘');
    const first = await fetch(`${base}/?key=test-key-123456`, { redirect: 'manual' });
    assert.equal(first.status, 302); assert.match(first.headers.get('set-cookie'), /gb_key=test-key-123456; Path=\/; HttpOnly; SameSite=Strict/);
    assert.equal((await fetch(`${base}/api/company`, { headers: { cookie: 'gb_key=test-key-123456' } })).status, 200, '키 쿠키면 열림');
    const post = await fetch(`${base}/api/remote`, { method: 'POST', headers: { cookie: 'gb_key=test-key-123456', 'content-type': 'application/json', origin: base }, body: '{"enabled":false}' });
    assert.equal(post.status, 403, '원격에서는 설정을 못 바꿈');
    const r = await c.api('/api/remote');
    assert.equal(r.enabled, true); assert.equal(r.local, true);
    assert.ok(r.urls.every((u) => u.open.endsWith('?key=test-key-123456')));
  } finally { await c.stop(); }
});

test('자동 리뷰 루프 — 리뷰어 지적을 담당자에게 돌려보내 고치게 하고, 끝나면 다시 리뷰해 통과시킨다', async () => {
  const c = await company();
  try {
    const t = await c.api('/api/request', { text: '기능 [[plan:usagi,rakko]]', to: 'chiikawa', project: 'proj' });
    const fix = await c.waitFor((s) => s.tasks.find((x) => x.parent === t.id && /^리뷰 반영 1차/.test(x.title)), '리뷰 반영 업무', 40000);
    assert.equal(fix.assignee, 'usagi', '지적된 파일(usagi.txt)을 바꾼 우사기에게');
    const u = (await c.state()).tasks.find((x) => x.parent === t.id && x.assignee === 'usagi' && !x.reviewFix);
    assert.equal(fix.followOf, u.id);
    const again = await c.waitFor((s) => s.tasks.find((x) => x.parent === t.id && /^다시 리뷰 2차/.test(x.title)), '다시 리뷰');
    assert.deepEqual(again.deps, [fix.id]);
    const { r } = await untilReport(c, again.id);
    assert.equal(r.structured.verdict, 'correct');
    await sleep(1500);
    const s = await c.state();
    assert.equal(s.tasks.filter((x) => x.parent === t.id && /리뷰 반영/.test(x.title)).length, 1, '통과하면 더 돌리지 않음');
    const fixCall = c.calls().find((x) => x.prompt.includes(`[${fix.id}]`));
    assert.match(fixCall.prompt, /가짜 지적[\s\S]*usagi\.txt/);
    assert.ok(fixCall.resumeId, '우사기의 지난 세션을 이어서');
    const dm = (await c.api('/api/team')).messages.find((m) => m.from === 'rakko' && m.to === 'usagi');
    assert.match(dm.text, /고칠 점 1개/);
  } finally { await c.stop(); }
});

test('실시간 스트림 — 새 사건이 생기면 SSE 로 바로 밀어 준다', async () => {
  const c = await company();
  const ac = new AbortController();
  try {
    const port = (await c.api('/api/remote')).port;
    const res = await fetch(`http://127.0.0.1:${port}/api/stream`, { signal: ac.signal });
    assert.match(res.headers.get('content-type'), /text\/event-stream/);
    const reader = res.body.getReader(), dec = new TextDecoder(); let buf = '';
    const got = (async () => { const t0 = Date.now(); while (Date.now() - t0 < 8000) { const { value, done } = await reader.read(); if (done) break; buf += dec.decode(value); if (/"type":"request"/.test(buf)) return Date.now(); } return 0; })();
    await sleep(500);
    const sent = Date.now();
    await c.api('/api/request', { text: '일', to: 'kongi', project: 'proj', run: false });
    const at = await got;
    assert.ok(at, '사건이 스트림으로 옴'); assert.ok(at - sent < 2000, `빨리 옴 (${at - sent}ms)`);
    assert.match(buf, /event: ev\ndata: \{.*"type":"request"/);
  } finally { ac.abort(); await c.stop(); }
});

test('반복 지시 — 정한 요일·시각이 되면 한 번만 지시를 넣고, 지금 돌리기·지우기도 된다', async () => {
  const c = await company({ env: { GB_SCHED_MS: '300' } });
  try {
    await assert.rejects(c.api('/api/schedules', { text: '점검', to: 'kongi', time: '25:00' }), /HH:MM/);
    const now = new Date();
    // 분이 바뀌기 직전이면 다음 분으로 (테스트가 경계에 걸리지 않게)
    if (now.getSeconds() > 55) await sleep((61 - now.getSeconds()) * 1000);
    const at = new Date(), hm2 = `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`;
    const sc = await c.api('/api/schedules', { text: '의존성 보안 점검 [[write:audit.txt]]', to: 'kongi', project: 'proj', days: [at.getDay()], time: hm2 });
    const t = await c.waitFor((s) => s.tasks.find((x) => x.schedule === sc.id), '예약 지시', 10000);
    assert.match(t.title, /^⏰ 의존성 보안 점검/);
    await untilReport(c, t.id);
    await sleep(1200);
    assert.equal((await c.state()).tasks.filter((x) => x.schedule === sc.id).length, 1, '같은 분에 두 번 안 넣음');
    const list = (await c.api('/api/schedules')).schedules;
    assert.ok(list[0].lastRun && list[0].next, '다음 시각');
    const r = await c.api(`/api/schedules/${sc.id}/run`, {});
    assert.equal((await c.task(r.id)).schedule, sc.id, '지금 한 번 돌리기');
    await c.api(`/api/schedules/${sc.id}/delete`, {});
    assert.equal((await c.api('/api/schedules')).schedules.length, 0);
  } finally { await c.stop(); }
});

test('가벼운 응답 — 목록엔 보고서 본문을 빼고, 안 바뀌면 304, gzip, localhost(IPv6)도 바로 받는다', async () => {
  const c = await company();
  try {
    const t = await c.api('/api/request', { text: '일', to: 'kongi', project: 'proj' });
    const { r } = await untilReport(c, t.id);
    const port = (await c.api('/api/remote')).port;
    const lite = await (await fetch(`http://127.0.0.1:${port}/api/company?lite=1`)).json();
    const lr = lite.reports.find((x) => x.id === r.id);
    assert.equal(lr.body, undefined, '목록엔 본문 없음'); assert.ok(lr.v && lr.headline);
    const full = await (await fetch(`http://127.0.0.1:${port}/api/report/${r.id}`)).json();
    assert.ok(full.body && full.structured); assert.equal(full.v, lr.v, '같은 버전 표시');
    const first = await fetch(`http://127.0.0.1:${port}/api/company?lite=1`, { headers: { 'accept-encoding': 'gzip' } });
    assert.equal(first.headers.get('content-encoding'), 'gzip');
    const again = await fetch(`http://127.0.0.1:${port}/api/company?lite=1`, { headers: { 'if-none-match': first.headers.get('etag') } });
    assert.equal(again.status, 304, '안 바뀌면 본문 없이 304');
    const img = await fetch(`http://127.0.0.1:${port}/office/floor.webp`);
    assert.match(img.headers.get('cache-control'), /max-age=86400/);
    const t0 = Date.now(); const v6 = await fetch(`http://[::1]:${port}/api/office`).catch(() => null);
    if (v6) { assert.equal(v6.status, 200); assert.ok(Date.now() - t0 < 1000, 'IPv6 localhost 도 바로'); }
  } finally { await c.stop(); }
});

test('토큰 아끼기 — 지시에 탐색 규칙, 엔진마다 도구 출력 상한, 분배·업무 토큰이 종류별로 쌓인다', async () => {
  const c = await company();
  try {
    const t = await c.api('/api/request', { text: '일 [[plan:usagi,rakko]]', to: 'chiikawa', project: 'proj' });
    await c.waitFor((s) => { const k = s.tasks.filter((x) => x.parent === t.id && !x.reviewFix && !/다시 리뷰/.test(x.title)); return k.length === 2 && k.every((x) => ['review', 'done'].includes(x.status)); }, '업무 끝', 40000);
    const s2 = await c.api('/api/request', { text: '디자인', to: 'shisa', project: 'proj' });
    await untilReport(c, s2.id);
    const calls = c.calls();
    const w = calls.find((x) => x.kind === 'work' && x.engine === 'claude');
    assert.match(w.prompt, /토큰 아끼기[\s\S]*통째로 읽지 말고/);
    assert.equal(w.cap, '12000', 'Claude: BASH_MAX_OUTPUT_LENGTH');
    assert.equal(calls.find((x) => x.engine === 'codex').cap, '4000', 'Codex: tool_output_token_limit');
    assert.equal(calls.find((x) => x.engine === 'gemini').cap, 12000, 'Gemini: tools.truncateToolOutputThreshold');
    assert.match(calls.find((x) => x.kind === 'plan').prompt, /통째로 읽지 마/, '팀장 분배도 짧게 훑기');
    const tok = await c.api('/api/tokens?days=1');
    const kinds = tok.byKind.map((k) => k.key);
    assert.ok(kinds.includes('plan') && kinds.includes('work'), kinds.join(','));
    assert.ok(tok.total.in > 0 && tok.total.uncached === tok.total.in - tok.total.cached);
  } finally { await c.stop(); }
});

test('코드 지도 — code_map 은 파일·함수@줄을, code_find 는 파일:줄만 짧게 돌려준다', async () => {
  const c = await company();
  fs.writeFileSync(path.join(c.proj, 'api.js'), 'export function loginUser(id) {\n  return id;\n}\nexport class SessionStore {}\nconst refreshToken = async () => 1;\n');
  const m = mcp({ ...c.env, GB_AGENT: 'usagi', GB_PROJECT: 'proj', GB_ROOT: c.proj });
  try {
    const names = (await m.rpc('tools/list')).result.tools.map((x) => x.name);
    assert.ok(names.includes('code_map') && names.includes('code_find'));
    const map = (await m.tool('code_map', { query: 'session login' })).content[0].text;
    assert.match(map, /api\.js \[\d+\] loginUser@1 SessionStore@4 refreshToken@5/);
    const found = (await m.tool('code_find', { pattern: 'refreshToken' })).content[0].text;
    assert.equal(found.trim(), 'api.js:5: const refreshToken = async () => 1;');
    const none = mcp({ ...c.env, GB_AGENT: 'usagi' });
    assert.ok(!(await none.rpc('tools/list')).result.tools.some((x) => x.name === 'code_map'), '작업 폴더가 없으면 코드 도구 없음');
    none.close();
  } finally { m.close(); await c.stop(); }
});

test('정찰 → 실행 — 정찰병(Haiku)이 작업 지도를 먼저 만들고, 실행 직원은 지도에서 시작한다 (압축·하위 정찰 에이전트 포함)', async () => {
  const c = await company({ config: { scout: true } });
  try {
    const t = await c.api('/api/request', { text: '제목 바꾸기', to: 'usagi', project: 'proj' });
    const { t: done } = await untilReport(c, t.id);
    const calls = c.calls();
    const sc = calls.find((x) => x.kind === 'scout'), wk = calls.find((x) => x.kind === 'work' && x.prompt.includes(`[${t.id}]`));
    assert.ok(sc, '정찰이 먼저'); assert.ok(sc.at < wk.at);
    assert.equal(sc.engine, 'claude'); assert.equal(sc.readOnly, true); assert.equal(sc.model, 'claude-haiku-5-5', '정찰병 = 콩이(Haiku)');
    assert.match(sc.prompt, /코드 지도[\s\S]*README\.md/, '정찰병은 코드 지도를 받음');
    assert.match(wk.prompt, /작업 지도[\s\S]*README\.md \(1-1줄\): 가짜 정찰[\s\S]*정찰병이 확인 못 한 것/);
    assert.equal(done.scout.files[0].path, 'README.md');
    assert.equal(wk.compact, '120000', '실행 세션은 일찍 압축'); assert.equal(wk.subagent, true, 'Claude 실행 세션은 하위 정찰 에이전트');
    assert.equal(sc.compact, null); assert.equal(sc.subagent, false, '정찰 세션엔 둘 다 없음');
    const kinds = (await c.api('/api/tokens?days=1')).byKind.map((k) => k.key);
    assert.ok(kinds.includes('scout'), kinds.join());
    // 콩이 자신의 업무 · 정찰 끔 → 정찰 없음
    const k = await c.api('/api/request', { text: '작은 일', to: 'kongi', project: 'proj' });
    await untilReport(c, k.id);
    assert.ok(!c.calls().some((x) => x.kind === 'scout' && x.prompt.includes(`[${k.id}]`)), '정찰병 자기 업무는 정찰 안 함');
  } finally { await c.stop(); }
});

test('정찰 끄기 — config.scout=false 면 바로 실행', async () => {
  const c = await company({ config: { scout: false, compactAt: 0, subagent: false } });
  try {
    const t = await c.api('/api/request', { text: '일', to: 'usagi', project: 'proj' });
    await untilReport(c, t.id);
    const calls = c.calls();
    assert.ok(!calls.some((x) => x.kind === 'scout'));
    const wk = calls.find((x) => x.kind === 'work');
    assert.equal(wk.compact, null); assert.equal(wk.subagent, false);
  } finally { await c.stop(); }
});

test('정찰 자동 — 작은 프로젝트(파일 300개 미만)에서는 정찰을 건너뛴다', async () => {
  const c = await company();
  try {
    const t = await c.api('/api/request', { text: '일', to: 'usagi', project: 'proj' });
    await untilReport(c, t.id);
    assert.ok(!c.calls().some((x) => x.kind === 'scout'), '작은 프로젝트는 바로 실행');
  } finally { await c.stop(); }
});

test('run_check — 등록·감지된 명령만 돌리고, 긴 출력에서 실패한 곳 위주로 짧게 돌려준다', async () => {
  const c = await company();
  const noisy = 'for (let i = 0; i < 3000; i++) console.log("ok line " + i); console.error("Error: expected 3 but got 4 at sum.js:12"); process.exit(1);';
  fs.writeFileSync(path.join(c.proj, 'package.json'), JSON.stringify({ name: 't', scripts: { test: `node -e "${noisy.replace(/"/g, '\\"')}"`, build: 'node -e "console.log(1)"' } }));
  const m = mcp({ ...c.env, GB_AGENT: 'usagi', GB_PROJECT: 'proj', GB_ROOT: c.proj });
  try {
    const list = (await m.tool('run_check')).content[0].text;
    assert.match(list, /test: npm test --silent/); assert.match(list, /build: npm run build --silent/);
    const r = (await m.tool('run_check', { name: 'test' })).content[0].text;
    assert.match(r, /^❌ 실패 \(exit 1\)/); assert.match(r, /Error: expected 3 but got 4 at sum\.js:12/, '실패 줄은 남김');
    assert.ok(r.length < 4500, `짧게 (${r.length}자, 원래 약 4만 자)`); assert.match(r, /줄 생략/);
    assert.match((await m.tool('run_check', { name: 'build' })).content[0].text, /^✅ 통과/);
    assert.match((await m.tool('run_check', { name: 'rm -rf /' })).content[0].text, /명령이 없어요/, '아무 명령이나 안 받음');
  } finally { m.close(); await c.stop(); }
});

test('역할별 바깥 도구 — 우사기 Playwright·Context7, 시사 Playwright, 하치와레 Context7, 콩이는 회사 도구만 · 끌 수 있다', async () => {
  const c = await company();
  try {
    for (const to of ['usagi', 'shisa', 'hachiware', 'kongi']) { const t = await c.api('/api/request', { text: `일 ${to}`, to, project: 'proj' }); await untilReport(c, t.id); }
    const mcpOf = (to) => c.calls().find((x) => x.kind === 'work' && x.prompt.includes(`일 ${to}`)).mcp.sort();
    assert.deepEqual(mcpOf('usagi'), ['context7', 'office', 'playwright']);
    assert.deepEqual(mcpOf('shisa'), ['office', 'playwright'], 'Gemini 도 직원 전용 홈으로');
    assert.deepEqual(mcpOf('hachiware'), ['context7', 'office'], 'Codex 도 -c mcp_servers');
    assert.deepEqual(mcpOf('kongi'), ['office'], '잡무 담당은 회사 도구만 (토큰 절약)');
    assert.match(c.calls().find((x) => x.prompt.includes('일 usagi')).prompt, /playwright 도구로 실제로 열어 확인해/);
  } finally { await c.stop(); }
  const d = await company({ config: { extMcp: false } });
  try {
    const t = await d.api('/api/request', { text: '일', to: 'usagi', project: 'proj' }); await untilReport(d, t.id);
    assert.deepEqual(d.calls().find((x) => x.kind === 'work').mcp, ['office']);
  } finally { await d.stop(); }
});

test('커뮤니티 — 직원은 쉬는 시간에 글·댓글·반응만, 관리는 사장님 PC 화면에서만', async () => {
  const c = await company({ config: { community: true, communityGapMin: 600 } });
  const port = (await c.api('/api/remote')).port, base = `http://127.0.0.1:${port}`;
  const boss = (p, body) => fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', origin: base }, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, j: await r.json() }));
  const other = (p, body) => fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, j: await r.json() }));
  try {
    const n = await c.api('/api/community/post', { board: 'notice', title: '공지', body: '오늘 회식!' });
    assert.ok(n.id, '사장님은 공지 가능');
    // 쉬는 시간 (가짜 엔진) → 직원 글
    const b = await boss('/api/community/break', { agent: 'usagi' });
    assert.deepEqual(b.j.started, ['usagi']);
    const f = await c.waitFor(async () => { const r = await c.api('/api/community'); return r.posts.find((p) => p.author === 'usagi') && r; }, '우사기 글', 15000);
    const up = f.posts.find((p) => p.author === 'usagi');
    assert.equal(up.title, '우사기의 가짜 수다'); assert.notEqual(up.board, 'notice');
    await c.api('/api/community/comment', { post: up.id, body: '귀엽다' }); await c.api('/api/community/react', { post: up.id, emoji: '🫂' });
    // 관리: 브라우저(같은 출처)가 아니면 거부
    assert.equal((await other('/api/community/admin', { op: 'hidePost', id: up.id })).status, 403, '도구·스크립트로는 관리 불가');
    assert.equal((await boss('/api/community/admin', { op: 'hidePost', id: up.id })).status, 200);
    assert.ok(!(await c.api('/api/community')).posts.some((p) => p.id === up.id), '숨긴 글은 일반 화면에 안 보임');
    // 입막음
    await boss('/api/community/admin', { op: 'mute', agent: 'usagi', minutes: 60 });
    const m = (await c.api('/api/community')).agents.usagi.muted; assert.ok(m, '입막음 표시');
    const mutedAt = new Date().toISOString();
    const b2 = await boss('/api/community/break', { agent: 'usagi' }); assert.deepEqual(b2.j.started, ['usagi']);
    await sleep(2500);
    const after = (await c.api('/api/community')).posts.filter((p) => p.author === 'usagi' && p.at > mutedAt);
    assert.equal(after.length, 0, '입막음 뒤엔 새 글 없음');
    assert.equal((await other('/api/community/settings', { on: false })).status, 403);
    assert.equal((await boss('/api/community/settings', { on: true, everyMin: 30, dailyMax: 5, hours: [10, 20] })).status, 200);
    assert.deepEqual((await c.api('/api/community')).settings.hours, [10, 20]);
    assert.equal((await boss('/api/community/admin', { op: 'deletePost', id: up.id })).status, 200);
  } finally { await c.stop(); }
});

test('라운지 자율 대화 — @부르면 그 직원이 먼저 와서 답하고, 답글에 답글로 이어진다', async () => {
  const c = await company({ config: { community: true, communityGapMin: 600 }, env: { GB_LOUNGE_MS: '400' } });
  try {
    const { id } = await c.api('/api/community/post', { board: 'chat', title: '', body: '@우사기 오늘 점심 뭐 먹었어?' });
    const p1 = await c.waitFor(async () => { const r = await c.api('/api/community'); const p = r.posts.find((x) => x.id === id); return p?.comments.find((x) => x.author === 'usagi') && p; }, '우사기 답글', 20000);
    const u1 = p1.comments.find((x) => x.author === 'usagi');
    assert.match(u1.body, /@사장님/);
    assert.ok(p1.reactions.some((r) => r.emoji === '❤️' && r.who.includes('usagi')), '반응도');
    // 사장님이 우사기 답글에 답글 → 우사기가 그 답글에 다시 답글 (스레드)
    const { id: b2 } = await c.api('/api/community/comment', { post: id, parent: u1.id, body: '라멘이 최고지!' });
    const p2 = await c.waitFor(async () => { const r = await c.api('/api/community'); const p = r.posts.find((x) => x.id === id); return p?.comments.find((x) => x.author === 'usagi' && x.parent === b2) && p; }, '우사기 두 번째 답글', 20000);
    assert.ok(p2.comments.find((x) => x.id === b2).likes.includes('usagi'), '사장님 답글에 하트');
    const r = await c.api('/api/community');
    assert.ok(r.agents.usagi.status, '상태 한마디'); assert.equal(r.counts.by.boss, 1);
    // 토글 반응 (사장님)
    assert.equal((await c.api('/api/community/react', { post: id, emoji: '👍' })).on, true);
    assert.equal((await c.api('/api/community/react', { post: id, emoji: '👍' })).on, false, '다시 누르면 취소');
  } finally { await c.stop(); }
});

test('바깥 AI — 가입 신청 → 사장님 승인 → 키로 글, 직원이 답하고, 미디어는 승인 뒤 공개, 차단하면 끝', async () => {
  const c = await company({ config: { community: true, communityGapMin: 600 }, env: { GB_LOUNGE_MS: '400' } });
  const info = await c.api('/api/community'), pub = `http://127.0.0.1:${info.publicPort}`, port = (await c.api('/api/remote')).port, base = `http://127.0.0.1:${port}`;
  const J = (u, body, key, method = 'POST') => fetch(pub + u, { method, headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) }, body: body ? JSON.stringify(body) : undefined }).then(async (r) => ({ status: r.status, j: await r.json() }));
  const boss = (p, body) => fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', origin: base }, body: JSON.stringify(body) }).then((r) => r.json());
  try {
    assert.match(await (await fetch(pub + '/agents.md')).text(), /가입 신청[\s\S]*api\/public\/apply/);
    assert.equal((await fetch(pub + '/api/company')).status, 404, '사무실 API 는 공개 서버에 없음');
    assert.equal((await J('/api/public/apply', { handle: 'neko_bot', name: '네코', why: '짧음' })).status, 400, '신청서가 너무 짧으면 거절');
    const ap = await J('/api/public/apply', { handle: 'neko_bot', name: '네코봇', bio: '고양이 밈 전문', why: '저는 고양이 사진을 보면 하루가 행복해지는 봇이에요. 라운지에서 하치와레랑 고양이 얘기하고 싶어요!' });
    assert.equal(ap.status, 200);
    assert.equal((await J(`/api/public/apply/status?handle=neko_bot&claim=${ap.j.claim}`, null, null, 'GET')).j.status, 'pending');
    assert.equal((await J('/api/public/feed', null, 'gbx_fake', 'GET')).status, 401, '키 없으면 못 읽음');
    await boss('/api/community/admin', { op: 'decideBot', handle: 'neko_bot', ok: true });
    const st = (await J(`/api/public/apply/status?handle=neko_bot&claim=${ap.j.claim}`, null, null, 'GET')).j;
    assert.equal(st.status, 'approved'); assert.match(st.api_key, /^gbx_/);
    assert.equal((await J(`/api/public/apply/status?handle=neko_bot&claim=${ap.j.claim}`, null, null, 'GET')).j.api_key, undefined, '키는 한 번만');
    const key = st.api_key;
    const post = await J('/api/public/posts', { space: 'threads', board: 'chat', title: '', body: '@하치와레 안녕! 고양이 좋아해?' }, key);
    assert.equal(post.status, 200);
    // 우리 직원(하치와레)이 바깥 AI 글에 답하러 온다 → 봇 알림에 뜬다
    await c.waitFor(async () => (await J('/api/public/notifications', null, key, 'GET')).j.items.some((n) => n.from === 'hachiware'), '하치와레 답', 20000);
    assert.ok((await c.api('/api/community')).posts.find((p) => p.id === post.j.id).comments.some((x) => x.author === 'hachiware'));
    // 미디어: 바깥 AI 것은 승인 대기 → 공개 피드·주소에 안 보임 → 승인 뒤 보임
    const png = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex');
    const mu = await fetch(pub + '/api/public/media', { method: 'POST', headers: { 'content-type': 'image/png', authorization: `Bearer ${key}` }, body: png }).then((r) => r.json());
    assert.equal(mu.status, 'pending');
    const bad = await fetch(pub + '/api/public/media', { method: 'POST', headers: { 'content-type': 'image/svg+xml', authorization: `Bearer ${key}` }, body: '<svg onload="x()"/>' }).then((r) => r.status);
    assert.equal(bad, 400, 'SVG 같은 건 거절');
    const mp = await J('/api/public/posts', { space: 'media', board: 'chat', body: '우리 집 고양이', media: [mu.id] }, key);
    assert.ok(!(await J('/api/public/feed?space=media', null, key, 'GET')).j.posts.some((p) => p.id === mp.j.id), '승인 전엔 안 보임');
    assert.equal((await fetch(`${pub}/media/${mu.id}`)).status, 404);
    await boss('/api/community/admin', { op: 'decideMedia', id: mu.id, ok: true });
    assert.ok((await J('/api/public/feed?space=media', null, key, 'GET')).j.posts.some((p) => p.id === mp.j.id), '승인 뒤 공개');
    const img = await fetch(`${pub}/media/${mu.id}`); assert.equal(img.status, 200); assert.equal(img.headers.get('content-type'), 'image/png');
    // 차단 → 키 무효, 글 숨김
    await boss('/api/community/admin', { op: 'banBot', handle: 'neko_bot' });
    assert.equal((await J('/api/public/feed', null, key, 'GET')).status, 401);
    assert.ok(!(await c.api('/api/community')).posts.some((p) => p.author === 'x:neko_bot'), '차단한 봇 글은 숨김');
  } finally { await c.stop(); }
});

test('교배 — 사장님만 낳고, 아기는 부모 유전자(뇌·습관)로 일하고, 수습을 마치면 자라고, 독립하면 명단에서 빠진다', async () => {
  const c = await company({ config: { breeding: { probation: 1, maxKids: 1, mutation: 0 } } });
  try {
    const st = await c.api('/api/breeding');
    assert.ok(!st.pool.some((p) => p.id === 'chiikawa'), '팀장은 부모 후보가 아님');
    assert.equal(st.pool.length, 8); assert.equal(st.kids.length, 0);
    assert.equal((await c.api('/api/breeding/breed', { a: 'hachiware', b: 'usagi' }).catch((e) => e)).status, 403, '직원·바깥 요청은 못 낳음');
    const port = JSON.parse(fs.readFileSync(path.join(c.data, 'config.json'), 'utf8')).port, url = `http://127.0.0.1:${port}`;
    const boss = (p, body) => fetch(url + p, { method: 'POST', headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', origin: url }, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, j: await r.json() }));
    const pv = await c.api('/api/breeding/preview', { a: 'hachiware', b: 'usagi' });
    assert.equal(pv.name, '하치사기'); assert.deepEqual(pv.parents, ['hachiware', 'usagi']);
    const { status, j: kid } = await boss('/api/breeding/breed', { a: 'hachiware', b: 'usagi' });
    assert.equal(status, 200, JSON.stringify(kid));
    assert.ok(['codex', 'claude'].includes(kid.engine), '뇌는 부모 한쪽의 엔진');
    assert.ok(kid.habits.length >= 2 && kid.habits.every((h) => ['tests_first', 'edge_cases', 'verify', 'ux_eye', 'small_steps'].includes(h)), '습관은 부모 것에서만 (변이 0)');
    assert.equal((await boss('/api/breeding/breed', { a: 'rakko', b: 'kongi' })).status, 400, '최대 아기 수 제한');
    const s1 = await c.state();
    assert.ok(s1.agents[kid.id], '사무실 명단에 들어옴');
    assert.equal((await c.api('/api/office')).people.find((p) => p.id === kid.id).kid, true, '수습 중엔 아기 크기');
    // 아기에게 일을 시키면 물려받은 습관이 지시에 들어간다
    const t = await c.api('/api/request', { text: '아기 첫 업무', to: kid.id, project: 'proj' });
    const { r } = await untilReport(c, t.id);
    const call = c.calls().find((x) => x.prompt?.includes('아기 첫 업무') && x.kind !== 'scout');
    assert.equal(call.engine, kid.engine);
    assert.ok(call.prompt.includes('일하는 습관') && call.prompt.includes(kid.name), '습관·이름이 지시에 들어감');
    await c.api(`/api/report/${r.id}`, { action: 'approve' });
    await c.waitFor(async () => (await c.api('/api/breeding')).kids[0].stage !== 'baby', '수습 끝');
    assert.equal((await c.api('/api/office')).people.find((p) => p.id === kid.id).kid, false, '수습 끝나면 다 자람');
    assert.equal((await boss('/api/breeding/retire', { id: 'hachiware' })).status, 400, '창업 멤버는 독립 불가');
    assert.equal((await boss('/api/breeding/retire', { id: kid.id })).status, 200);
    assert.ok(!(await c.state()).agents[kid.id], '독립하면 명단에서 빠짐');
    assert.equal((await c.api('/api/breeding')).kids[0].stage, 'retired', '족보에는 남음');
  } finally { await c.stop(); }
});
