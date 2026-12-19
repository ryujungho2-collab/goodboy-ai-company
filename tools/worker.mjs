#!/usr/bin/env node
// 직원에게 업무를 실제로 맡기는 워커 — 담당자의 엔진(Claude/Codex)으로 프로젝트 폴더에서 일하고 보고서를 낸다.
// 사용법: node tools/worker.mjs <업무ID>
// 치이카와(팀장)가 받은 사장님 지시는 '분배 모드': 팀원에게 업무를 나눠 주고 각자의 워커를 띄운다.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, execSync, execFileSync } from 'node:child_process';
import { randomUUID, createHash } from 'node:crypto';
import { ROOT, DATA, ROSTER, VOICE, voiceMsg, nameOf, getAgents, withLock, getTask, getTasks, updateTask, addTask, setAgent, logEvent, addReport, getReports, updateReport, launchWorker, getProject, getPaper, updatePaper, PAPERS_DIR,
         getConfig, saveConfig, agentModel, agentEffort, validModel, validEffort, addProjectBrief, launchReady } from './lib.mjs';
import { snapshot, changesSince, projectInfo } from './projects.mjs';
import { ATTACH } from './files.mjs';
import { parseQuery, arxivById, arxivSearch, doiMeta, downloadPdf, savePdf, extractText } from './papers.mjs';
import { addMemory } from './memory.mjs';
import { buildMap, mapText } from './codemap.mjs';
import { extServers } from './extmcp.mjs';
import { inbox, fmtMessages, getMessage, sendMessage } from './team.mjs';
import { addGeminiUsage, markGeminiExhausted, geminiExhausted, allLimits, engineKey, exhaustedEngines } from './limits.mjs';

// node tools/worker.mjs <업무ID>                                  — 담당자가 일한다
// node tools/worker.mjs <업무ID> --as <직원> --round <n> --ctx <json> --out <txt>  — 회의 발언 한 번 (회의 평상)
const argv = process.argv.slice(2);
const flag = (k) => { const i = argv.indexOf(k); return i > 0 ? argv[i + 1] : null; };
const id = argv[0];
const task = id && getTask(id);
if (!task) { console.error(`업무를 찾을 수 없음: ${id}`); process.exit(1); }
const asAgent = flag('--as'), meetRound = Number(flag('--round') || 0);
const who = asAgent || task.assignee, R = ROSTER[who];
if (!R) { console.error(`담당 직원 없음: ${who}`); process.exit(1); }
const project = task.project ? getProject(task.project) : null;
let cwd = project?.path || path.join(ROOT, 'workspace');   // 동시 작업이면 아래에서 git worktree(복사본)로 바뀐다
const MAIN = cwd;
let WT = null;                                              // 동시 작업 중이면 { wt, base, branch, links }
fs.mkdirSync(cwd, { recursive: true });
const LOGS = path.join(DATA, 'logs'); fs.mkdirSync(LOGS, { recursive: true });
const short = (s, n = 140) => { s = String(s ?? '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n) + '…' : s; };
// "C:\...\powershell.exe" -Command 'Get-Content x' → Get-Content x
const prettyCmd = (c) => String(c || '')
  .replace(/^"?[^"\s]*?(powershell|pwsh|bash|cmd|sh)(\.exe)?"?\s+((-NoProfile|-NoLogo|-NonInteractive|-lc?)\s+)*(-Command|-c|\/c)?\s*/i, '')
  .replace(/^['"](.*)['"]$/s, '$1');
const planMode = !asAgent && who === 'chiikawa' && task.from === 'boss' && !task.noPlan;
const paperMode = !asAgent && task.kind === 'paper';
const engine = ['codex', 'gemini', 'prospero'].includes(R.engine) ? R.engine : 'claude';
// 읽기 전용: 직원이 원래 읽기 전용(랏코)이거나, 읽기 전용 업무(리뷰)를 대신 맡은 경우
const RO = !!(R.readOnly || task.readOnly);
// 모델·추론 정도: 지시창에서 이 업무에 고른 값 → 직원 탭 기본값 → CLI 기본 (회의 발언 등 다른 직원 차례엔 업무 지정값을 쓰지 않는다)
const own = !asAgent || asAgent === task.assignee;
const myModel = (own && validModel(task.model)) || agentModel(who);
// 회의 발언은 의견만 내면 되니 추론을 가장 낮게 (토큰 절약)
const myEffort = meetRound ? (validEffort(who, 'low') || agentEffort(who)) : ((own && validEffort(who, task.effort)) || agentEffort(who));
// 사장님이 붙인 이미지 · 지목한 파일/폴더
const images = (task.images || []).map((i) => path.join(ATTACH, i)).filter((p) => fs.existsSync(p));
const refs = task.refs || [];
function attachments() {
  const out = [];
  if (refs.length) out.push(`사장님이 지목한 파일/폴더 (먼저 열어 봐):\n${refs.map((r) => `- ${r}`).join('\n')}`);
  if (images.length) out.push(engine === 'codex'
    ? `사장님이 이미지 ${images.length}장을 첨부했어 (함께 전달됨). 이미지를 꼭 보고 판단해.`
    : `사장님이 첨부한 이미지 (${engine === 'gemini' ? 'read_file' : 'Read'} 도구로 열어서 꼭 봐):\n${images.map((p) => `- ${p}`).join('\n')}`);
  return out.join('\n\n');
}

// ---------- 논문 (연구팀) ----------
// 논문 업무(task.paper)면 그 논문의 PDF·텍스트·독해 노트를 모든 직원이 함께 본다
let paperRec = task.paper ? getPaper(task.paper) : null;
const paperDir = paperRec ? path.join(PAPERS_DIR, paperRec.id) : null;
function paperContext() {
  paperRec = task.paper ? getPaper(task.paper) : null;
  if (!paperRec) return '';
  const p = paperRec, L = [`\n참고 논문 [${p.id}] ${p.title || p.query}${p.year ? ` (${p.year})` : ''}${p.authors?.length ? ` — ${p.authors.slice(0, 3).join(', ')}` : ''}`];
  if (p.pdf) L.push(`PDF: ${path.join(PAPERS_DIR, p.id, 'paper.pdf')}`);
  if (p.txt) L.push(`본문 텍스트: ${path.join(PAPERS_DIR, p.id, 'paper.txt')}  (PDF 를 못 읽으면 이걸 읽어)`);
  if (p.notesMd) L.push(`쿠리만쥬의 독해 노트:\n${p.notesMd.slice(0, 9000)}`);
  else if (p.abstract) L.push(`초록: ${p.abstract}`);
  return L.join('\n');
}

// ---------- 프롬프트 ----------
function context() {
  const info = project ? projectInfo(cwd) : null;
  return [
    project ? `프로젝트: ${project.name} (${cwd})` : `작업 폴더: ${cwd}`,
    WT ? `(동시 작업: 다른 동료가 원래 폴더 ${MAIN} 를 고치는 중이라, 너는 그 복사본(git worktree)인 위 폴더에서 일해. 원래 폴더는 절대 건드리지 마 — 끝나면 하네스가 네 변경을 원래 폴더에 합친다)` : '',
    info?.stack?.length ? `기술 스택: ${info.stack.join(', ')}` : '',
    info?.repo ? `git 브랜치: ${info.branch}, 미커밋 변경 ${info.dirty}개` : '',
    info?.readme ? `README 요약: ${info.readme}` : '',
    paperContext(),
  ].filter(Boolean).join('\n');
}
const RULES = `규칙:
- 기존 프로젝트다. 요청 범위만 최소한으로 고치고, 관련 없는 파일은 건드리지 마.
- git commit / push / reset / checkout, 파일 대량 삭제 같은 되돌리기 어려운 작업은 하지 마. 변경은 작업 폴더 안에서만.
- 모호하면 합리적으로 판단해서 진행하고 판단 근거를 보고서에 적어.
- 한 세션에 못 끝낼 만큼 크면 끝까지 밀어붙이지 말고, 확실히 끝낸 데까지를 status "partial" 로 보고하고 남은 일을 next 에 적어.
- 마지막 답변은 바쁜 사장님께 드리는 보고서다. 결론 → 사장님이 판단할 것 순서로, 짧게. 반드시 아래 JSON 하나만 출력해 (앞뒤 글·코드블록 없이):
{"headline":"지시에 대한 결과 한 문장 (40자 안팎). 못 했으면 왜 못 했는지",
 "status":"done | partial | blocked",
 "answer":"지시가 질문(왜·뭐가 문제·어떻게·되나?)이면 그 질문에 대한 직접 답 1~3문장. 질문이 아니면 빈 문자열",
 "criteria":[{"item":"완료 기준","met":true,"evidence":"직접 확인한 근거 (실행한 명령과 결과). 확인 못 했으면 met=false 와 이유"}],
 "did":["한 일 2~5개, 각각 한 줄"],
 "files":[{"path":"바꾼 파일","what":"무엇을 왜 바꿨는지 한 줄"}],
 "verify":["사장님이 직접 확인하는 방법 1~3개 (열 파일·실행할 명령)"],
 "decide":[{"q":"사장님만 정할 수 있는 것 (질문 형태)","options":["선택지 A","선택지 B"],"recommend":"추천 선택지","why":"추천 이유 한 줄"}],
 "commit":{"safe":true,"why":"이 업무의 변경만 지금 커밋해도 되는지와 이유 (검증 안 됐거나 다른 변경과 섞였으면 false)"},
 "risks":["남은 위험·한계 0~3개"],
 "next":["다음에 하면 좋을 일 0~2개 — 그대로 지시로 보낼 수 있게 구체적으로"],
 "learned":["다음에 이 프로젝트에서 일할 동료가 알면 탐색 시간을 아낄 사실 0~3개 (빌드·테스트 명령, 핵심 폴더·파일, 함정). 프로젝트 브리핑에 이미 있는 건 빼"],
 "findings":[{"priority":"P0|P1|P2|P3","title":"지적 한 줄","file":"경로","line":0,"why":"왜 문제인지","fix":"어떻게 고칠지"}],
 "verdict":"리뷰 업무일 때만: correct(머지해도 됨) | needs-fix(고쳐야 함) | unsure. 리뷰가 아니면 빈 문자열 (findings 도 [])",
 "greeting":"내 말투로 된 짧은 첫인사","closing":"내 말투로 된 짧은 마무리 한마디"}
- 확인 안 한 걸 했다고 쓰지 마. 추측은 "추정:" 으로 시작해.
- decide 는 정말 사장님만 정할 수 있는 것만 (없으면 []). "확인해 주세요" 같은 막연한 부탁·인사·과장·같은 말 반복 금지.`;
// 보고서 JSON 스키마 — 지원하는 CLI 에는 최종 답 모양을 강제한다 (Codex --output-schema, Claude --json-schema).
// OpenAI 엄격 모드 규칙에 맞춰 모든 필드 required · additionalProperties false.
const strObj = (props) => ({ type: 'object', properties: props, required: Object.keys(props), additionalProperties: false });
const S = { type: 'string' }, SA = { type: 'array', items: { type: 'string' } };
const REPORT_SCHEMA = strObj({
  headline: S, status: { type: 'string', enum: ['done', 'partial', 'blocked'] }, answer: S,
  criteria: { type: 'array', items: strObj({ item: S, met: { type: 'boolean' }, evidence: S }) },
  did: SA, files: { type: 'array', items: strObj({ path: S, what: S }) }, verify: SA,
  decide: { type: 'array', items: strObj({ q: S, options: SA, recommend: S, why: S }) },
  commit: strObj({ safe: { type: 'boolean' }, why: S }), risks: SA, next: SA, learned: SA,
  findings: { type: 'array', items: strObj({ priority: { type: 'string', enum: ['P0', 'P1', 'P2', 'P3'] }, title: S, file: S, line: { type: 'integer' }, why: S, fix: S }) },
  verdict: { type: 'string', enum: ['', 'correct', 'needs-fix', 'unsure'] }, greeting: S, closing: S,
});
function schemaFile() {
  const f = path.join(DATA, 'report.schema.json'), text = JSON.stringify(REPORT_SCHEMA);
  try { if (fs.readFileSync(f, 'utf8') === text) return f; } catch {}
  fs.writeFileSync(f, text); return f;
}
const useSchema = () => getConfig().outputSchema !== false;

const voiceRule = (id) => `말투: ${VOICE[id]?.guide || ''}
- 말투는 greeting·closing 과 문장 어미에만 살려. headline·did·files·verify·decide 는 누구나 바로 이해하게 정확하고 또렷하게 써.
- 코드·파일 이름·에러 메시지는 원문 그대로 적어.${notesRule(id)}`;
// 사장님이 보고서에 남긴 피드백 — 이 직원의 다음 일·보고서에 계속 반영된다 (직원 탭에서 지울 수 있다)
function notesRule(id) {
  let notes = []; try { notes = (getAgents()[id]?.notes || []).slice(-8); } catch {}
  return notes.length ? `\n사장님이 전에 준 피드백 (꼭 지켜):\n${notes.map((n) => `- ${n.text}`).join('\n')}` : '';
}

// 보고서 JSON 읽기 — 실패하면 null (그때는 원문을 그대로 쓴다)
function parseReport(text) {
  const s = String(text || '').replace(/```(?:json)?/g, '');
  const i = s.indexOf('{'), j = s.lastIndexOf('}');
  if (i < 0 || j <= i) return null;
  try {
    const o = JSON.parse(s.slice(i, j + 1));
    if (!o || typeof o !== 'object' || !o.headline) return null;
    const arr = (v) => (Array.isArray(v) ? v.map((x) => (typeof x === 'string' ? x : x?.text || JSON.stringify(x))).filter(Boolean).slice(0, 8) : []);
    const decide = (Array.isArray(o.decide) ? o.decide : []).slice(0, 5).map((x) => (typeof x === 'string' ? { q: x } : x && typeof x === 'object'
      ? { q: String(x.q || x.question || x.text || ''), options: Array.isArray(x.options) ? x.options.map(String).slice(0, 4) : [], recommend: String(x.recommend || ''), why: String(x.why || '') } : null)).filter((x) => x?.q);
    const criteria = (Array.isArray(o.criteria) ? o.criteria : []).slice(0, 8).map((x) => (typeof x === 'string' ? { item: x, met: null, evidence: '' }
      : x && typeof x === 'object' ? { item: String(x.item || x.text || ''), met: x.met === true ? true : x.met === false ? false : null, evidence: String(x.evidence || '') } : null)).filter((x) => x?.item);
    const commit = o.commit && typeof o.commit === 'object' ? { safe: o.commit.safe === true, why: String(o.commit.why || '') } : null;
    return { headline: String(o.headline).slice(0, 120), status: ['done', 'partial', 'blocked'].includes(o.status) ? o.status : 'done',
      answer: String(o.answer || '').slice(0, 600), criteria, commit, risks: arr(o.risks), learned: arr(o.learned).slice(0, 3),
      findings: (Array.isArray(o.findings) ? o.findings : []).filter((f) => f?.title).slice(0, 20).map((f) => ({ priority: ['P0', 'P1', 'P2', 'P3'].includes(f.priority) ? f.priority : 'P2',
        title: String(f.title), file: String(f.file || ''), line: Number(f.line) || 0, why: String(f.why || ''), fix: String(f.fix || '') })).sort((a, b) => a.priority.localeCompare(b.priority)),
      verdict: ['correct', 'needs-fix', 'unsure'].includes(o.verdict) ? o.verdict : '',
      did: arr(o.did), verify: arr(o.verify), decide, next: arr(o.next),
      files: Array.isArray(o.files) ? o.files.filter((f) => f?.path).slice(0, 30).map((f) => ({ path: String(f.path), what: String(f.what || '') })) : [],
      greeting: String(o.greeting || ''), closing: String(o.closing || '') };
  } catch { return null; }
}
// 구조화된 보고서 → 글 (CLI·이전 화면용)
function renderReport(s) {
  const L = [];
  if (s.greeting) L.push(s.greeting, '');
  L.push(`■ ${s.headline}`, '');
  if (s.answer) L.push(`답: ${s.answer}`, '');
  if (s.criteria?.length) L.push('완료 기준', ...s.criteria.map((c) => `${c.met === true ? '✅' : c.met === false ? '❌' : '•'} ${c.item}${c.evidence ? ` — ${c.evidence}` : ''}`), '');
  if (s.did.length) L.push('한 일', ...s.did.map((x) => `• ${x}`), '');
  if (s.files.length) L.push('바꾼 파일', ...s.files.map((f) => `• ${f.path} — ${f.what}`), '');
  if (s.verify.length) L.push('확인 방법', ...s.verify.map((x) => `• ${x}`), '');
  if (s.decide.length) L.push('사장님이 정할 것', ...s.decide.map((x) => `• ${x.q}${x.options?.length ? ` (${x.options.join(' / ')})` : ''}${x.recommend ? ` → 추천: ${x.recommend}${x.why ? ` — ${x.why}` : ''}` : ''}`), '');
  if (s.commit) L.push(`커밋: ${s.commit.safe ? '해도 됨' : '보류'}${s.commit.why ? ` — ${s.commit.why}` : ''}`, '');
  if (s.risks?.length) L.push('남은 위험', ...s.risks.map((x) => `• ${x}`), '');
  if (s.findings?.length || s.verdict) L.push(`리뷰 판정: ${s.verdict || '-'}`, ...(s.findings || []).map((f) => `• [${f.priority}] ${f.title}${f.file ? ` (${f.file}${f.line ? `:${f.line}` : ''})` : ''} — ${f.why}${f.fix ? ` → ${f.fix}` : ''}`), '');
  if (s.next.length) L.push('다음 제안', ...s.next.map((x) => `• ${x}`), '');
  if (s.closing) L.push(s.closing);
  return L.join('\n').trim();
}

// ---------- 프로젝트 브리핑 (Codex 의 AGENTS.md 처럼) ----------
// 동료들이 보고서 learned 에 남긴 사실(빌드·테스트 명령, 핵심 폴더, 함정)을 모아 다음 지시에 붙인다 → 매번 처음부터 탐색하지 않게.
// 사장님 저장소에 파일을 쓰지 않고 company/projects.json 에만 둔다. 엔진과 상관없이 똑같이 들어간다.
function briefText() {
  const items = (project && getProject(project.id)?.brief) || [];
  return items.length ? `\n프로젝트 브리핑 (동료들이 이 프로젝트에서 알아낸 것 — 다시 찾아보지 말고 활용해. 틀린 게 보이면 보고서 learned 에 바로잡아 적어):\n${items.map((b) => `- ${b.text}`).join('\n')}\n` : '';
}
// ---------- 리뷰 모드 (Codex 의 /review 처럼) ----------
// 리뷰 업무면 같이 분배된 업무들이 실제로 바꾼 내용(diff)을 지시에 넣는다 → 리뷰어가 프로젝트를 다시 훑지 않고 변경만 본다.
const isReviewTask = () => who === 'rakko' || !!task.review;
function reviewDiff(maxBytes = 40000) {
  if (!isReviewTask() || !task.parent || !project) return '';
  const sibs = getTasks().filter((t) => t.parent === task.parent && t.id !== task.id && !t.review && t.assignee !== 'rakko');
  const reps = getReports();
  const rows = [], files = new Set();
  for (const t of sibs) {
    const r = reps.filter((x) => x.task === t.id && !x.failed).at(-1);
    rows.push(`- [${t.id} · ${nameOf(t.assignee)} · ${t.status}] ${t.title}${r?.structured?.headline ? ` → ${r.structured.headline}` : ''}`);
    for (const c of r?.changes || []) if (c.kind !== 'reverted') files.add(c.file);
  }
  if (!files.size) return rows.length ? `\n리뷰 모드: 리뷰할 동료 업무\n${rows.join('\n')}\n(바뀐 파일 기록이 없어 직접 확인해야 해)\n` : '';
  let diff = '';
  try { diff = execFileSync('git', ['-C', cwd, 'diff', '--no-color', '--', ...[...files].slice(0, 80)], { encoding: 'utf8', maxBuffer: 50e6, windowsHide: true }); } catch {}
  for (const f of files) {           // 새 파일은 git diff 에 안 나온다 → 앞부분을 붙인다
    if (diff.includes(`b/${f}`)) continue;
    try { const t = fs.readFileSync(path.join(cwd, f), 'utf8').split('\n'); diff += `\n+++ 새 파일: ${f}\n${t.slice(0, 200).map((l) => '+' + l).join('\n')}${t.length > 200 ? `\n… (${t.length - 200}줄 더)` : ''}\n`; } catch {}
  }
  const cut = diff.length > maxBytes ? `${diff.slice(0, maxBytes)}\n… (diff ${diff.length - maxBytes}자 생략 — 필요한 부분만 직접 열어 봐)` : diff;
  return `\n리뷰 모드 — 동료 업무와 실제 변경(diff). 이 변경을 리뷰해:\n${rows.join('\n')}\n\`\`\`diff\n${cut}\n\`\`\`\n`;
}
const REVIEW_RULES = `
리뷰 규칙 (이번 일은 리뷰야):
- 파일은 고치지 마. 위 diff(변경)를 중심으로 보고, 필요한 주변 코드만 열어 봐.
- 고칠 가치가 있는 문제만 findings 에 적어. 각각 file·line·why·fix 를 구체적으로. 취향·스타일 지적은 사장님이 원할 때만.
- priority: P0 = 머지 막아야 함(버그·데이터 손실·보안), P1 = 곧 고쳐야 할 버그, P2 = 개선하면 좋음, P3 = 사소함.
- verdict: correct(머지해도 됨) / needs-fix(P0·P1 이 있음) / unsure(확인 못 한 게 커서 판단 보류). headline 에 판정과 가장 큰 문제를 한 줄로.
`;

// ---------- 지시 맥락 ----------
// 사장님의 짧은 후속 지시("하라니까", "뭐가 문제인데", "더 해봐")는 앞의 일을 가리킨다. 같은 프로젝트의 최근 지시와 결과를 붙여 준다.
function recentContext(limit = 4) {
  const all = getTasks(), me = getTask(task.id) || task;
  const roots = all.filter((t) => t.id !== me.id && t.from === 'boss' && (t.project || '') === (me.project || '') && String(t.createdAt) < String(me.createdAt)).slice(-limit);
  if (!roots.length) return '';
  const reps = getReports();
  const line = (t) => {
    const r = reps.filter((x) => x.task === t.id && x.kind !== 'minutes').at(-1);
    const kids = all.filter((k) => k.parent === t.id);
    const res = r?.structured?.headline || (r ? short(r.body, 120) : kids.length ? `분배 → ${kids.map((k) => `${k.id} ${nameOf(k.assignee)} "${short(k.title, 30)}"(${k.status})`).join(', ')}` : t.note ? short(t.note, 120) : '(결과 없음)');
    const st = { done: '완료', review: '보고 대기', blocked: '막힘', canceled: '취소', todo: '할 일', doing: '진행 중', waiting: '순서 대기' }[t.status] || t.status;
    return `- [${t.id} · ${nameOf(t.assignee)} · ${st}${r?.status === 'rejected' ? ' · 반려' : ''}] 지시: "${short(t.desc || t.title, 140)}" → 결과: ${res}${t.feedback ? ` / 반려 코멘트: ${short(t.feedback, 80)}` : ''}`;
  };
  const shortReq = String(me.desc || me.title).split('\n\n(이전 업무')[0].trim().length < 30;
  return `\n최근 사장님 지시와 결과 (같은 프로젝트, 오래된 → 최근):\n${roots.map(line).join('\n')}\n${shortReq ? `이번 지시는 짧아서 앞의 일([${roots.at(-1).id}] 등)에 대한 후속·정정일 가능성이 커. 맥락으로 이해하고, 앞에서 사장님이 원한 목표를 놓치지 마.\n` : '이번 지시가 앞의 일을 가리키면 이 맥락으로 이해해.\n'}`;
}
const criteriaText = () => (task.criteria?.length
  ? `\n완료 기준 (보고서 criteria 에 하나씩 충족 여부와 근거를 적어):\n${task.criteria.map((c) => `- ${c}`).join('\n')}\n`
  : '\n완료 기준이 따로 없으면 지시에서 확인 가능한 완료 기준 1~3개를 스스로 정해서 보고서 criteria 에 적어.\n');

// 일을 시작할 때 나에게 와 있던 메시지 (읽음 처리) — 도구 없는 엔진(Prospero)도 지시로는 받는다
function inboxText() {
  let rows = []; try { rows = inbox(who); } catch {}
  return rows.length ? `
동료·사장님이 보낸 메시지 (참고해서 일해):
${fmtMessages(rows)}
` : '';
}
// 선행 업무 인계 — 이 업무가 기다린 업무들의 결과 (한 일·바뀐 파일·남은 일)
function handoffText() {
  const deps = (task.deps || []).map(getTask).filter(Boolean);
  if (!deps.length) return '';
  const reps = getReports();
  const rows = deps.map((d) => {
    const r = reps.find((x) => x.id === d.report), sr = r?.structured;
    const files = (r?.changes || []).filter((c) => c.kind !== 'reverted').slice(0, 15).map((c) => c.file).join(', ');
    return `- [${d.id}] ${nameOf(d.assignee)}: ${d.title} → ${sr?.headline || d.note || d.status}${sr?.did?.length ? `
  한 일: ${sr.did.join(' / ')}` : ''}${files ? `
  바뀐 파일: ${files}` : ''}${sr?.next?.length ? `
  남긴 다음 일: ${sr.next.join(' / ')}` : ''}`;
  });
  return `
선행 업무 인계 (이 업무는 아래 업무가 끝난 뒤 이어서 하는 거야. 결과 위에서 이어가고, 다시 하지 마):
${rows.join('\n')}
`;
}
function workPrompt() {
  return `너는 회사 "Good Boy"의 ${R.name}(${R.role})야. ${R.brief}
${RO ? '이번 일은 읽기 전용이야. 파일을 고치지 말고 읽고 분석만 해.\n' : ''}
${context()}${briefText()}

[${task.id}] ${task.title}
${task.desc && task.desc !== task.title ? task.desc : ''}
${task.feedback ? `\n사장님/팀장의 수정 요청: ${task.feedback}\n` : ''}${criteriaText()}${task.from === 'boss' || task.followOf ? recentContext() : ''}${isReviewTask() ? reviewDiff() + REVIEW_RULES : ''}
${attachments()}
${memoryOn() ? MEMORY_RULES : ''}${inboxText()}${handoffText()}${scoutText()}${extHints()}${getConfig().tokenRules === false ? "" : TOKEN_RULES}${engine === 'claude' && SUBAGENT_ON() ? CLAUDE_SUB_RULE : ''}${RULES}
${voiceRule(who)}`;
}
// 지난 세션에 이어 보낼 짧은 지시 — 프로젝트 설명·첨부는 세션에 이미 있다
function followPrompt() {
  if (task.feedback) return `[${task.id}] 네 보고서가 반려됐어. 지금 파일 상태 그대로에서 이어서 고쳐 줘.
사장님/팀장의 수정 요청: ${task.feedback}
${RULES}
${voiceRule(who)}`;
  if (task.status === 'blocked' || task.status === 'doing') return `[${task.id}] 아까 하던 작업이 중간에 끊겼어(서버 재시작·시간 초과 등). 지금 파일 상태를 확인하고 남은 일을 이어서 마무리해 줘.
${RULES}
${voiceRule(who)}`;
  if (task.reviewFix) return `[${task.id}] 리뷰어 랏코가 네 작업([${task.followOf}])을 리뷰하고 고칠 점을 보냈어. 지금 파일 상태에서 아래 지적을 고쳐 줘. 지적이 틀렸다고 판단하면 고치지 말고 보고서에 근거를 적어.
${(task.desc || '').split('\n\n(이전 업무')[0]}
${RULES}
${voiceRule(who)}`;
  if (task.followOf) return `[${task.id}] 방금 한 일([${task.followOf}])에 이어서 사장님이 다음 일을 맡겼어. 지금 파일 상태에서 진행해 줘.
사장님 지시: ${(task.desc || task.title).split('\n\n(이전 업무')[0]}
${attachments()}
${RULES}
${voiceRule(who)}`;
  return null;
}
// 회의 발언 — 1라운드: 내 의견 / 2라운드: 다른 사람 의견에 답하기
const transcriptText = (tr) => tr.map((m) => `[${nameOf(m.who)} · ${ROSTER[m.who]?.role || ''}] ${m.text}`).join('\n\n');
function meetingPrompt(round, tr) {
  const head = `너는 회사 "Good Boy"의 ${R.name}(${R.role})야. ${R.brief}
지금 '회의 평상'에서 팀 회의 중이야. 회의 참석자: ${(tr.participants || []).map(nameOf).join(', ')}. 진행: 치이카와(팀장).
${context()}

안건 — 사장님 지시 [${task.id}]:
${task.desc || task.title}
${attachments()}`;
  const voice = `말투: ${VOICE[who]?.guide || ''}
- 회의 발언이니 보고서 형식·인사말 없이 바로 본론. 말투는 살리되 내용은 또렷하게.
- 파일은 고치지 마(읽기만). ${round <= 1 ? '프로젝트는 파일 3~5개 안에서 필요한 부분만 짧게 봐 (통째로 읽지 마).' : '이번엔 파일을 열지 마 — 앞 라운드 의견에만 답해.'}`;
  if (round <= 1) return `${head}

네 의견을 4~7줄로 말해:
① 어떻게 접근하면 좋을지 (구체적으로, 파일/폴더 이름을 들어서)
② 네 역할로 맡고 싶은 부분
③ 걱정되는 점이나 확인할 것
${voice}`;
  return `${head}

지금까지 회의 내용:
${transcriptText(tr.messages || [])}

다른 사람 의견에 2~4줄로 답해. 동의하면 왜 좋은지, 반대하거나 빠진 게 있으면 무엇인지, 누가 무엇을 맡으면 좋을지 이름을 불러서 말해.
${voice}`;
}

// ---------- 한도 인식 ----------
// 엔진 한도가 바닥난 직원은 회의·분배에서 빼고, 역할이 비슷한 다른 엔진 직원에게 넘긴다
const outEngines = () => exhaustedEngines(Number(getConfig().limitFloor ?? 5));
const outWhy = (id, out = outEngines()) => out[engineKey(ROSTER[id]?.engine)] || null;
const SUBSTITUTE = { hachiware: ['usagi', 'kongi', 'pago'], usagi: ['hachiware', 'kongi', 'pago'], shisa: ['usagi', 'pago'], momonga: ['kurimanju', 'kongi', 'pago'],
  kurimanju: ['momonga', 'pago'], kongi: ['pago', 'usagi'], rakko: ['pago'], pago: ['kongi'], chiikawa: [] };
const substituteFor = (id, out = outEngines()) => (SUBSTITUTE[id] || ROSTER[id]?.subs || []).find((x) => ROSTER[x] && !outWhy(x, out)) || null;

function planPrompt(tr = null) {
  const out = outEngines();
  const team = Object.entries(ROSTER).filter(([k]) => k !== 'chiikawa' && !outWhy(k, out)).map(([k, r]) => `- ${k}: ${r.name} — ${r.brief}`).join('\n');
  const off = Object.keys(ROSTER).filter((k) => k !== 'chiikawa' && outWhy(k, out)).map((k) => `${nameOf(k)}(${ROSTER[k].engine} ${outWhy(k, out)})`);
  return `너는 회사 "Good Boy"의 팀장 치이카와야. 사장님 지시를 팀원에게 나눠 맡겨야 해.
${context()}${briefText()}

사장님 지시:
${task.desc || task.title}
${(task.clarify || []).length ? `\n사장님이 질문에 답한 내용 (이걸 따라):\n${task.clarify.map((c) => `- Q: ${c.q}\n  A: ${c.a}`).join('\n')}\n` : ''}${task.feedback ? `\n사장님 수정 요청: ${task.feedback}\n` : ''}${recentContext()}
${attachments()}

팀원:
${team}
- chiikawa: 치이카와(너) — 아주 작은 일이면 직접
${off.length ? `\n지금 사용 한도가 바닥나서 맡길 수 없는 직원 (절대 배정하지 마): ${off.join(', ')}\n` : ''}${tr ? `\n방금 회의 평상에서 한 회의 내용 (이걸 바탕으로 결정해):\n${transcriptText(tr)}\n` : ''}
${tr ? '회의에서 나온 의견을 반영해서' : '프로젝트는 브리핑·README 를 먼저 보고, 필요하면 파일 몇 개의 필요한 부분만 짧게 훑어보고(파일 수정 금지 · 통째로 읽지 마 · 실제 조사는 맡을 직원이 한다),'} 업무를 1~4개로 나눠.
토큰을 아껴야 해: 직원 한 명이 움직일 때마다 비용이 크게 들어. 꼭 필요한 만큼만 나눠.
- 한두 파일로 끝나는 자잘한 일(오타·문구·설정값·작은 버그·짧은 문서)은 쪼개지 말고 kongi 한 명에게 1개로 맡겨.
- 일이 작으면 업무는 1개. 여러 명이 필요한 건 서로 다른 전문성이 정말 필요할 때만.
- 같은 파일을 두 명이 동시에 고치지 않게 나눠.
- 순서가 있으면 after 에 먼저 끝나야 하는 업무의 번호(tasks 배열의 0부터 세는 위치)를 적어. 예) 디자인(0) → 구현(1): 구현의 after = [0]. 뒤 업무는 앞 업무의 결과(한 일·바뀐 파일)를 인계받아 시작해. 서로 상관없는 업무는 after 없이 동시에.
- rakko 리뷰는 여러 파일을 바꾸거나 보안·데이터처럼 위험한 변경일 때만 마지막에 넣어. 작은 수정엔 넣지 마.
- 업무 하나는 한 사람이 한 세션(20~30분)에 끝낼 크기로. 목표가 크면 이번엔 첫 단계만 맡기고, 남은 단계는 summary 에 적어.
- 업무마다 done_when (확인 가능한 완료 기준 1~3개: 무엇을 실행하면 무엇이 보여야 하는지)을 꼭 적어.
- 먼저 goal 에 사장님이 진짜 원하는 결과를 한 문장으로 다시 적어. 앞 지시를 정정하는 말이면 그 정정을 반영해.
- 지시가 모호해서 잘못 짚으면 일이 크게 낭비될 때만, 분배하지 말고 질문해: {"goal":"…","ask":"사장님께 물을 질문 하나","options":["선택지 A","선택지 B"]}. 작은 모호함은 합리적으로 정하고 진행해.
반드시 아래 JSON 만 출력해 (설명 문장 없이):
{"goal":"사장님이 원하는 결과 한 문장","summary":"사장님께 드릴 한두 문장 계획 (치이카와 말투: 소심하고 말끝을 …로 흐림, 내용은 또렷하게)",${tr ? '"decisions":["회의에서 정한 것 2~5개"],' : ''}"tasks":[{"to":"hachiware","title":"짧은 제목","desc":"구체적인 할 일","done_when":["완료 기준"],"after":[]}]}`;
}

// ---------- 엔진 실행 ----------
// ---------- Prospero (로컬 모델) ----------
// skeeto/prospero 의 `prospero run` — 한 턴을 창 없이 돌고 JSON 줄로 출력한다. 세션은 --resume SID 로 이어간다.
// 설정은 회사 전용 ini(company/prospero.ini)를 매번 만들어 넘긴다 (사장님의 전역 prospero.ini 는 건드리지 않는다).
const PROSPERO_URL = () => getConfig().prosperoUrl || 'http://localhost:11434/v1/';
function prosperoBin() {
  const cfg = getConfig();
  if (cfg.prosperoBin && fs.existsSync(cfg.prosperoBin)) return cfg.prosperoBin;
  const p = path.join(process.env.LOCALAPPDATA || '', 'Programs', 'prospero', 'Prospero.exe');
  return fs.existsSync(p) ? p : 'prospero';
}
function prosperoIni() {
  const cfg = getConfig(), f = path.join(DATA, 'prospero.ini');
  const text = [`; Good Boy 가 자동으로 만드는 파일 — 고치려면 company/config.json 의 prospero* 값을 바꾸세요`,
    `model = local/${ROSTER.pago?.model || 'huihui_ai/gpt-oss-abliterated:20b'}`,
    '[endpoint local]', `url = ${PROSPERO_URL()}`,
    '[role readonly]', 'prompt = 이번 일은 읽기 전용이다. 파일을 고치지 말고 읽고 분석만 해.', 'tools = read grep glob',
    '[tools]', `turn_budget = ${Number(cfg.prosperoTurnBudget || 300)}`,       // never wait forever — 한 턴의 도구 호출 수 상한 (넘으면 exit 3)
    '[memory]', 'enabled = false',                                            // 기억은 회사(하네스)가 관리한다
  ].join('\n') + '\n';
  try { if (fs.readFileSync(f, 'utf8') === text) return f; } catch {}
  fs.writeFileSync(f, text);
  return f;
}
// Windows 명령줄은 3만 2천 자까지 — 넘으면 가운데(맥락)를 줄인다. 규칙·보고서 형식이 있는 끝부분은 남긴다
const capArg = (p, max = 28000) => (p.length <= max ? p : `${p.slice(0, 14000)}\n…(중간 ${p.length - max}자 생략)…\n${p.slice(-(max - 14100))}`);
// 시작 전 확인 — 로컬 모델 서버가 꺼져 있거나 모델이 없으면 기다리지 않고 바로 알린다
async function preflightLocal() {
  if (engine !== 'prospero' || (FAKE && process.env.GB_FAKE_PREFLIGHT !== '1')) return null;
  const url = PROSPERO_URL(), model = myModel || ROSTER[who].model;
  try {
    const res = await fetch(new URL('models', url.endsWith('/') ? url : url + '/'), { signal: AbortSignal.timeout(3000) });
    const ids = ((await res.json()).data || []).map((m) => m.id);
    if (model && ids.length && !ids.includes(model)) return { kind: 'model-missing', title: `로컬 모델 ${model} 이(가) 없어요`, detail: `있는 모델: ${ids.join(', ')}`, action: `ollama pull ${model} 로 받거나, 직원 탭에서 있는 모델로 바꾼 뒤 ↻ 다시` };
    return null;
  } catch (e) {
    return { kind: 'local-down', title: '로컬 모델 서버가 꺼져 있어요', detail: `${url} 에 연결하지 못했어요 (${short(e.message, 80)}).`, action: 'Ollama 를 켠 뒤 ↻ 다시, 또는 다른 직원에게 넘기기' };
  }
}

// GB_FAKE_ENGINE=1 이면 실제 CLI 대신 가짜 엔진(tools/fake-engine.mjs)을 띄운다 — 하네스 테스트용, 토큰 0
const FAKE = process.env.GB_FAKE_ENGINE === '1';
const launch = (bin, args, opts) => FAKE
  ? spawn(process.execPath, [path.join(ROOT, 'tools', 'fake-engine.mjs'), engine, ...args], { cwd: opts.cwd, stdio: opts.stdio, windowsHide: true, env: opts.env })
  : spawn(bin, args, opts);
// ---------- 토큰 아끼기 ----------
// 에이전트는 도구를 한 번 쓸 때마다 그때까지의 대화 전체를 다시 읽는다 → 한 번 크게 읽은 파일·출력은 이후 모든 단계의 비용이 된다.
// 실제 기록: 업무 하나에 34~84번 왕복, 한 번에 2~3만 자짜리 파일을 통째로 읽는 일이 많았다.
const TOKEN_RULES = `
토큰 아끼기 (읽은 내용은 이후 모든 단계에 다시 실려 비용이 계속 든다):
- 파일은 통째로 읽지 말고, 검색(grep -n 등)으로 위치를 찾은 뒤 필요한 범위만 읽어 (offset·limit, 한 번에 200줄 이내). 같은 파일을 다시 처음부터 읽지 마.
- 명령 출력은 head·tail·필터로 줄여서 봐. 빌드·테스트 로그는 실패한 부분만.
- node_modules·dist·build·.git·잠금 파일(package-lock 등)·로그·이미지, ~/.claude·~/.codex·~/.gemini 같은 도구 설정 폴더는 열지 마.
- 프로젝트 브리핑·공유 기억에 있는 사실은 다시 찾아보지 마. 할 일에 필요한 만큼만 보고 바로 고쳐.
- 여러 파일을 볼 땐 도구를 한꺼번에 불러 한 단계에 끝내.
- 고친 뒤 확인은 run_check(test·build·lint·typecheck) 로 — 결과가 실패한 곳 위주로 짧게 온다. 긴 로그를 셸로 직접 보지 마.
`;
// 도구 출력 상한 (글자 수, config.toolOutputLimit · 기본 12000 · 0 이면 끔) — 엔진마다 공식 설정으로 넘긴다
const OUT_LIMIT = () => Math.max(0, Number(getConfig().toolOutputLimit ?? 12000));
// 이른 압축 — 실행 세션 대화가 config.compactAt(기본 12만 토큰)을 넘으면 엔진이 앞부분을 요약해 오래된 도구 결과를 잘라 낸다
const COMPACT_AT = () => { const n = Number(getConfig().compactAt ?? 120000); return n >= 100000 ? n : 0; };   // Claude 는 10만 이상만 받는다
// Claude 하위 정찰 에이전트 — 실행 중 넓은 탐색은 하위 에이전트(Haiku)가 하고 요약만 돌려준다 (큰 읽기가 실행 세션에 안 쌓임)
const SUBAGENT_ON = () => getConfig().subagent !== false;
const CLAUDE_SUB_RULE = '- 지도 밖을 넓게 찾아야 하면 직접 여러 파일을 읽지 말고 scout 하위 에이전트(Agent 도구)에게 맡겨 위치·요약만 받아.\n';
function claudeAgentsFile() {
  const f = path.join(LOGS, `${task.id}.${who}.agents.json`);
  fs.writeFileSync(f, JSON.stringify({ scout: { description: '코드 탐색 전담 (읽기 전용). 넓은 검색·큰 파일 확인이 필요할 때 맡기면 관련 위치(파일:줄 범위)와 짧은 요약만 돌려준다.',
    prompt: '너는 코드 탐색 전담이야. 파일을 고치지 마. code_map·code_find·Grep 으로 위치를 찾고 필요한 줄 근처만 읽어. 결과는 "파일:줄범위 — 무엇" 목록과 3~6줄 요약으로만 돌려줘.',
    tools: ['Read', 'Grep', 'Glob', 'mcp__office__code_map', 'mcp__office__code_find'], model: 'haiku' } }));
  return f;
}
// 가벼운 세션 (config.lean, 기본 켬) — 실측: Claude 세션은 시작부터 약 4.5만 토큰(시스템 프롬프트·내장 도구 정의·사용자 플러그인·스킬·
// claude.ai 커넥터)을 깔고, 그걸 왕복마다 다시 읽는다. 직원 세션엔 필요 없는 것을 빼면 약 0.9만 (5배↓):
//   --strict-mcp-config(회사 MCP만) · --setting-sources project,local(사용자 전역 플러그인·훅 제외) · --disable-slash-commands(스킬 목록 제외)
//   · --tools(실제로 쓰는 내장 도구만) · --exclude-dynamic-system-prompt-sections(세션마다 바뀌는 부분을 뒤로 → 세션끼리 캐시 공유)
// Codex 는 원래 가벼워서(약 1.5만) 사용자 config·규칙 파일만 뺀다 (약 12%↓). 모델·강도·샌드박스는 워커가 직접 넘긴다.
const LEAN = () => getConfig().lean !== false;
function leanClaudeArgs(builtins) {
  if (!LEAN()) return [];
  return ['--strict-mcp-config', '--setting-sources', 'project,local', '--disable-slash-commands', '--exclude-dynamic-system-prompt-sections', '--tools', builtins.join(',')];
}
const leanCodexArgs = () => (LEAN() ? ['--ignore-user-config', '--ignore-rules'] : []);
function outputCapArgs() {
  const n = OUT_LIMIT(); if (!n) return { args: [], env: {} };
  if (engine === 'claude') return { args: [], env: { BASH_MAX_OUTPUT_LENGTH: String(n), MAX_MCP_OUTPUT_TOKENS: String(Math.ceil(n / 3)) } };
  if (engine === 'codex') return { args: ['-c', `tool_output_token_limit=${Math.ceil(n / 3)}`, ...(COMPACT_AT() ? ['-c', `model_auto_compact_token_limit=${COMPACT_AT()}`] : [])], env: {} };   // 토큰 ≈ 글자/3 (한글 섞임)
  return { args: [], env: {} };   // Gemini 는 직원 전용 홈 settings.json 의 tools.truncateToolOutputThreshold
}

// ---------- 회사 MCP (공유 기억 + 사내 메신저) ----------
// 모든 엔진(Claude·Codex·Gemini)에 같은 회사 도구(tools/office-mcp.mjs)를 붙인다. Prospero 는 MCP 를 못 써서 빠진다.
// 누가·어느 프로젝트·어느 업무인지는 환경 변수로 넘긴다. config.json 의 memory: false 면 끈다.
// team_ask 는 동료 세션이 답할 때까지 몇 분 기다리므로 도구 시간 제한을 넉넉히 준다 (기본 60~100초라 모자람).
const memoryOn = () => engine !== 'prospero' && getConfig().memory !== false;
const CONSULT_MODE = !!flag('--consult');
const OFFICE_TOOLS = ['code_map', 'code_find', 'run_check', 'memory_search', 'memory_add', 'memory_recent', 'team_status', 'team_send', 'team_inbox', ...(CONSULT_MODE ? [] : ['team_ask'])];
const TOOL_TIMEOUT_SEC = () => (Number(getConfig().teamAskTimeoutMin || 6) + 1) * 60;
function memoryServer() {
  return { command: process.execPath, args: ['--no-warnings', path.join(ROOT, 'tools', 'office-mcp.mjs')],
    env: { GB_AGENT: who, GB_PROJECT: project?.id || '', GB_TASK: task.id, GB_DATA: DATA, GB_ROOT: cwd, ...(CONSULT_MODE ? { GB_CONSULT: '1' } : {}),
      ...(FAKE ? { GB_FAKE_ENGINE: '1', ...(process.env.GB_FAKE_LOG ? { GB_FAKE_LOG: process.env.GB_FAKE_LOG } : {}) } : {}) } };
}
function memoryArgs() {
  if (!memoryOn()) return { args: [], env: null, tools: [] };
  const m = memoryServer(), base = path.join(LOGS, `${task.id}.${who}${CONSULT_MODE ? '.consult' : ''}`);
  // 바깥 오픈소스 도구(Playwright·Context7·Serena)는 역할에 맞는 직원의 본 업무 세션에만 (회의·상담·정찰·분배엔 안 붙임)
  const ext = asAgent || planMode ? { servers: {}, notes: [] } : extServers(who, cwd, engine, path.join(LOGS, `${task.id}.shots`));
  for (const n of ext.notes) logEvent(who, 'say', n, { task: task.id });
  const extNames = Object.keys(ext.servers);
  if (extNames.length && !extLogged) { extLogged = true; logEvent(who, 'say', `🧰 도구: ${extNames.join(', ')}`, { task: task.id }); }
  if (engine === 'claude') {
    fs.writeFileSync(`${base}.mcp.json`, JSON.stringify({ mcpServers: { office: m, ...ext.servers } }));
    // MCP_TIMEOUT = 서버 시작 대기 (npx·uvx 첫 실행은 받느라 느리다)
    return { args: ['--mcp-config', `${base}.mcp.json`], env: { MCP_TOOL_TIMEOUT: String(TOOL_TIMEOUT_SEC() * 1000), MCP_TIMEOUT: '90000' },
      tools: [...OFFICE_TOOLS.map((t) => `mcp__office__${t}`), ...extNames.map((n) => `mcp__${n}`)] };
  }
  if (engine === 'codex') {   // -c 값은 TOML — JSON 문자열은 TOML 기본 문자열과 같은 꼴이라 그대로 쓴다
    const toml = (name, s, timeout) => {
      const env = s.env ? Object.entries(s.env).map(([k, v]) => `${k} = ${JSON.stringify(v)}`).join(', ') : '';
      return ['-c', `mcp_servers.${name}.command=${JSON.stringify(s.command)}`, '-c', `mcp_servers.${name}.args=${JSON.stringify(s.args)}`,
        ...(env ? ['-c', `mcp_servers.${name}.env={ ${env} }`] : []), '-c', `mcp_servers.${name}.default_tools_approval_mode="approve"`,   // exec 는 승인창이 없어서 미리 허용
        '-c', `mcp_servers.${name}.tool_timeout_sec=${timeout}`, '-c', `mcp_servers.${name}.startup_timeout_sec=90`];
    };
    return { args: [...toml('office', m, TOOL_TIMEOUT_SEC()), ...extNames.flatMap((n) => toml(n, ext.servers[n], 180))], env: null, tools: [] };
  }
  if (engine === 'gemini') return geminiHome({ ...m, timeout: TOOL_TIMEOUT_SEC() * 1000 }, ext.servers);
  return { args: [], env: null, tools: [] };
}
let extLogged = false;
// 붙은 바깥 도구를 언제 쓰면 좋은지 — 본 업무 지시에만 짧게
const EXT_HINTS = {
  playwright: '- 화면을 고쳤으면 playwright 도구로 실제로 열어 확인해 (browser_navigate → browser_snapshot 으로 요소 확인, 필요할 때만 스크린샷 — 파일로 저장된다).',
  context7: '- 라이브러리·프레임워크 API 가 확실하지 않으면 지어내지 말고 context7 도구로 그 버전의 공식 문서를 찾아봐 (resolve-library-id → 문서 조회).',
  serena: '- 함수·클래스의 정의와 그걸 쓰는 곳은 serena 도구(find_symbol · find_referencing_symbols · get_symbols_overview)로 정확히 찾아 — 파일을 통째로 읽지 말고.',
};
function extHints() {
  if (asAgent || planMode || !memoryOn()) return '';
  const names = Object.keys(extServers(who, cwd, engine, '').servers);
  return names.length ? `\n쓸 수 있는 전문 도구:\n${names.map((n) => EXT_HINTS[n]).filter(Boolean).join('\n')}\n` : '';
}
// Gemini CLI 는 실행마다 MCP 를 붙이는 옵션이 없다 → 직원 전용 홈(GEMINI_CLI_HOME, OS 임시 폴더)을 만들어
// 사장님 설정 + 신뢰 폴더 + 기억 서버를 넣는다. 사장님의 ~/.gemini 는 건드리지 않는다.
// 인증: API 키는 ~/.gemini/.env 에서 읽어 환경 변수로만 넘기고(파일 복사 안 함), Google 로그인은 자격 파일을 링크한다.
function geminiHome(m, extra = {}) {
  const real = path.join(process.env.GEMINI_CLI_HOME || os.homedir(), '.gemini');
  // 회사 폴더마다 따로 (테스트용 임시 회사와 섞이지 않게) — 자격 파일이 프로젝트 폴더 안에 생기지 않도록 OS 임시 폴더에
  const tag = createHash('sha1').update(DATA).digest('hex').slice(0, 8);
  const home = path.join(os.tmpdir(), 'goodboy-gemini', tag, who), dir = path.join(home, '.gemini');
  fs.mkdirSync(dir, { recursive: true });
  const readJ = (f) => { try { return JSON.parse(fs.readFileSync(path.join(real, f), 'utf8')); } catch { return {}; } };
  const user = readJ('settings.json');
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ ...user, mcpServers: { ...(user.mcpServers || {}), office: { ...m, trust: true }, ...Object.fromEntries(Object.entries(extra).map(([k, v]) => [k, { ...v, trust: true, timeout: 180000 }])) },
    ...(OUT_LIMIT() ? { tools: { ...(user.tools || {}), truncateToolOutputThreshold: OUT_LIMIT() } } : {}) }, null, 2));
  const trust = { ...readJ('trustedFolders.json') };
  // 신뢰 안 된 폴더에선 Gemini 가 MCP 를 끈다 → 이번 작업 폴더만 신뢰로 추가
  for (const d of [cwd, ...(images.length ? [ATTACH] : []), ...(paperDir ? [paperDir] : [])]) trust[path.resolve(d)] = 'TRUST_FOLDER';
  fs.writeFileSync(path.join(dir, 'trustedFolders.json'), JSON.stringify(trust, null, 2));
  for (const f of ['oauth_creds.json', 'google_accounts.json']) {
    const src = path.join(real, f), dst = path.join(dir, f);
    if (!fs.existsSync(src)) continue;
    try { fs.rmSync(dst, { force: true }); fs.linkSync(src, dst); } catch { try { fs.copyFileSync(src, dst); } catch {} }
  }
  const env = { GEMINI_CLI_HOME: home };
  try {
    for (const line of fs.readFileSync(path.join(real, '.env'), 'utf8').split(/\r?\n/)) {
      const kv = /^\s*(?:export\s+)?([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
      if (kv && !process.env[kv[1]]) env[kv[1]] = kv[2].replace(/^(['"])(.*)\1$/, '$2');
    }
  } catch {}
  return { args: [], env, tools: [] };
}
const MEMORY_RULES = `
회사 도구: 너는 혼자가 아니야. 다른 AI 직원(Claude·Codex·Gemini)들과 같은 회사에서 일하고, 회사 도구로 연결돼 있어.
- 공유 기억: 일을 시작할 때 memory_search 로 동료들이 알아낸 것을 먼저 찾아봐 (막혔을 때도). 동료에게 쓸모 있는 사실(빌드·테스트 방법, 핵심 파일, 결정과 이유, 함정과 해결)을 알게 되면 memory_add 로 한 가지씩 남겨.
- 사내 메신저: team_status 로 누가 무슨 일을 하는지 보고, 네 변경이 동료 일에 영향을 주면 team_send 로 짧게 알려. 큰 단계를 끝낼 때마다 team_inbox 를 확인해.
- 동료 상담: 네 전문 밖이라 틀리면 일이 크게 낭비될 질문만 team_ask 로 그 분야 동료에게 물어 (몇 분 걸리고 비용이 들어 — 업무당 최대 3번).
- 키·토큰·비밀번호는 기억에도 메시지에도 절대 넣지 마.
`;

function findCodex() {
  if (process.env.CODEX_BIN) return process.env.CODEX_BIN;
  const cfg = getConfig();
  if (cfg.codexBin && fs.existsSync(cfg.codexBin)) return cfg.codexBin;
  let bin = null;
  try { bin = execSync('where codex.exe', { stdio: ['ignore', 'pipe', 'ignore'] }).toString().split(/\r?\n/)[0].trim(); } catch {}
  if (!bin) {
    try {
      const loc = execSync('powershell -NoProfile -Command "(Get-AppxPackage OpenAI.Codex).InstallLocation"').toString().trim();
      const p = path.join(loc, 'app', 'resources', 'codex.exe');
      if (fs.existsSync(p)) bin = p;
    } catch {}
  }
  if (!bin) throw new Error('codex.exe 를 찾지 못했습니다');
  saveConfig({ ...cfg, codexBin: bin });
  return bin;
}

// 스키마를 넘겼는데 그것 때문에 실패하면(엔진·버전이 스키마를 거부) 스키마 없이 한 번 더 — 스키마는 품질 장치지 필수가 아니다
async function runSchemaSafe(prompt, opts = {}) {
  const r = await run(prompt, opts);
  if (r.ok || !r.schema || r.produced && !/schema/i.test(r.stderr)) return r;
  if (!/schema|structured|json/i.test(r.stderr)) return r;
  logEvent(who, 'say', `보고서 형식 강제(스키마)가 거부돼서 없이 다시 할게요: ${short(r.stderr, 80)}`, { task: task.id });
  return run(prompt, { ...opts, noSchema: true });
}
// Gemini 무료 등급은 상위 모델이 자주 붐빈다 → 첫 응답이 75초 안에 없으면 다음 모델로 넘어간다
async function runAny(prompt, opts = {}) {
  if (engine !== 'gemini') return runSchemaSafe(prompt, opts);
  const cfg = getConfig();
  const all = [...new Set([...(myModel ? [myModel] : []), cfg.geminiModel || 'gemini-3.8-flash', ...(cfg.geminiFallback || ['gemini-3.5-flash', 'gemini-flash-lite-latest'])])];
  const spent = geminiExhausted();                       // 오늘 한도가 바닥난 모델은 건너뛴다
  const models = all.filter((m) => !spent.includes(m)).length ? all.filter((m) => !spent.includes(m)) : all;
  let r;
  for (const [i, model] of models.entries()) {
    r = await run(prompt, { ...opts, model });
    if (r.ok) return r;
    const quota = /exhausted your daily quota|quota|RESOURCE_EXHAUSTED/i.test(r.stderr);
    if (quota) { try { markGeminiExhausted(model); } catch {} }
    // 한도 소진·과부하·무응답이면 (일을 하던 중이라도) 다음 모델로 이어서
    if (r.produced && !quota && !/503|UNAVAILABLE|high demand|응답 없음|fetch failed/i.test(r.stderr)) return r;
    if (i < models.length - 1) {
      logEvent(who, 'say', `${model} ${quota ? '오늘 한도가 다 됐어요' : '이 붐벼요'}… ${models[i + 1]} 로 이어서 해볼게요!`, { task: task.id });
      setAgent(who, { status: 'working', message: '모델이 붐벼요… 다른 모델로 다시 할게요!' });
    }
  }
  return r;
}

// ---------- 세션 관리 ----------
// 업무마다 직원별 CLI 세션 ID 를 기억해 두었다가, 반려 후 다시 하기 · 멈춘 일 이어 하기 · 보고서 질문은
// 같은 세션을 이어서 쓴다 → 프로젝트를 처음부터 다시 훑지 않아 토큰이 크게 준다.
// 이어갈 수 없으면(엔진·모델이 바뀜, 너무 오래됨, '새 세션' 요청, 세션을 못 염) 새로 시작한다. Gemini 는 새로 시작만.
function reusableSession(agent = who) {
  const cfg = getConfig();
  if (engine === 'gemini' || cfg.sessionReuse === false) return null;
  const t = getTask(task.id);
  if (t?.freshSession) return null;
  const s = t?.sessions?.[agent];
  if (!s?.id || s.engine !== engine || (s.model || '') !== (myModel || '')) return null;
  if (Date.now() - new Date(s.at) > Number(cfg.sessionReuseHours ?? 12) * 3600e3) return null;
  return s;
}
function saveSession(r, agent = who) {
  if (!r?.sessionId) return;
  const t = getTask(task.id), prev = t?.sessions?.[agent];
  const cont = prev && (prev.id === r.sessionId || r.resumed);
  const u = r.usage || {};
  const s = { engine, id: r.sessionId, model: myModel || '', effort: myEffort || '', at: new Date().toISOString(),
    turns: (cont ? prev.turns || 1 : 0) + 1, inTok: (cont ? prev.inTok || 0 : 0) + (u.in || 0),
    cachedTok: (cont ? prev.cachedTok || 0 : 0) + (u.cached || 0), outTok: (cont ? prev.outTok || 0 : 0) + (u.out || 0) };
  updateTask(task.id, { sessions: { ...(t?.sessions || {}), [agent]: s }, freshSession: undefined });
}
const kTok = (n) => (n >= 1000 ? `${Math.round(n / 1000)}k` : String(n || 0));
// full = 처음부터 할 때의 지시, follow = 지난 세션에 이어서 보낼 짧은 지시 (없으면 항상 새로)
async function runSession(full, follow, opts = {}) {
  const s = follow ? reusableSession() : null;
  if (s) {
    setMe({ status: 'working', message: '지난 대화 이어서 하는 중…' });
    logEvent(who, 'say', `💬 지난 세션 이어서 할게요 (${s.turns}번째 이어가기 · 다시 탐색 안 함)`, { task: task.id });
    const r = await runSchemaSafe(follow, { ...opts, resume: s.id });
    if (r.ok || r.produced) { saveSession(r); logUsage(r); return r; }
    logEvent(who, 'say', `지난 세션을 열지 못해서 새로 시작할게요${r.stderr ? ` (${short(r.stderr, 80)})` : ''}`, { task: task.id });
  }
  const r = await runAny(full, opts);
  saveSession(r); logUsage(r);
  return r;
}
// kind: work(업무) · plan(분배) · meeting(회의) · consult(동료 상담) · paper(논문) — 어디에 썼는지 나눠 본다
function logUsage(r, kind = 'work') {
  const u = r?.usage; if (!u || !(u.in || u.out)) return;
  logEvent(who, 'usage', `토큰 입력 ${kTok(u.in)}(캐시 ${kTok(u.cached)}) · 출력 ${kTok(u.out)}${r.resumed ? ' · 세션 이어감' : ''}`, { task: task.id, in: u.in, cached: u.cached, out: u.out, resumed: r.resumed, kind });
}

// 회의 발언 중에는 파일을 읽어도 '회의 중' 상태를 유지한다 (평상을 떠나지 않게)
const setMe = (patch) => setAgent(who, meetRound ? { ...patch, status: 'meeting' } : patch);
// Claude 실행 파일 — npm 의 claude.cmd 는 claude.exe 를 부르는 껍데기라, 찾을 수 있으면 셸 없이 claude.exe 를 바로 띄운다
// (셸을 거치면 JSON 스키마처럼 따옴표가 많은 인자가 깨진다)
function claudeBin() {
  const cfg = getConfig();
  if (cfg.claudeBin && fs.existsSync(cfg.claudeBin)) return cfg.claudeBin;
  if (process.platform !== 'win32') return 'claude';
  const p = path.join(process.env.APPDATA || '', 'npm', 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe');
  return fs.existsSync(p) ? p : null;
}
function run(prompt, { readOnly = false, model = null, resume = null, report = false, noSchema = false } = {}) {
  return new Promise((resolve) => {
    const raw = fs.createWriteStream(path.join(LOGS, `${task.id}.${engine}.jsonl`), { flags: 'a' });
    let child, lastMsg = '', stderr = '', buf = '';
    let sessionId = null; const usage = { in: 0, cached: 0, out: 0 };
    const preId = resume || null;   // 이어갈 땐 세션 ID 를 미리 안다 (claude 새 세션은 아래에서 정한다)
    const outFile = path.join(LOGS, `${task.id}.last.md`);
    // 보고서를 받는 실행이면 최종 답 모양을 스키마로 강제 (지원하는 엔진만)
    const cbin = engine === 'claude' && !FAKE ? claudeBin() : null, direct = FAKE || !!cbin || process.platform !== 'win32';
    const schema = report && !noSchema && useSchema() && (engine === 'codex' || (engine === 'claude' && direct));
    const mem = memoryArgs(), cap = outputCapArgs();
    const env = mem.env || Object.keys(cap.env).length ? { ...process.env, ...(mem.env || {}), ...cap.env } : undefined;
    if (engine === 'prospero') {
      const args = ['run', '-C', cwd, '-c', prosperoIni(), '-m', `local/${myModel || model || ROSTER[who].model}`, ...(readOnly ? ['-r', 'readonly'] : []),
        ...(getConfig().prosperoState ? ['--state', getConfig().prosperoState] : []), ...(resume ? ['--resume', resume] : []), capArg(String(prompt))];
      child = launch(FAKE ? 'prospero' : prosperoBin(), args, { cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    } else if (engine === 'codex' && resume) {
      // 지난 세션 이어가기 — exec resume 에는 -s/-C 가 없어서 샌드박스는 설정값으로, 폴더는 cwd 로 준다
      const args = ['exec', 'resume', ...leanCodexArgs(), ...images.flatMap((p) => ['-i', p]), '--json', '--skip-git-repo-check', '-c', `sandbox_mode=${readOnly ? 'read-only' : 'workspace-write'}`, ...(schema ? ['--output-schema', schemaFile()] : []),
        '-o', outFile, ...(myModel ? ['-m', myModel] : []), ...(myEffort ? ['-c', `model_reasoning_effort=${myEffort}`] : []), ...mem.args, ...cap.args, resume, '-'];
      child = launch(FAKE ? 'codex' : findCodex(), args, { cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env });
    } else if (engine === 'codex') {
      const args = ['exec', ...leanCodexArgs(), ...images.flatMap((p) => ['-i', p]), '--json', '--skip-git-repo-check', '-s', readOnly ? 'read-only' : 'workspace-write', '-C', cwd, '-o', outFile, ...(schema ? ['--output-schema', schemaFile()] : []), ...(myModel ? ['-m', myModel] : []), ...(myEffort ? ['-c', `model_reasoning_effort=${myEffort}`] : []), ...mem.args, ...cap.args, '-'];
      child = launch(FAKE ? 'codex' : findCodex(), args, { cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env });
    } else if (engine === 'gemini') {
      // 지시는 stdin 으로, -p 는 짧은 안내만 (Gemini CLI 는 -p 내용을 stdin 뒤에 붙인다)
      const gModel = model || getConfig().geminiModel || 'gemini-3.8-flash';
      const args = ['-p', '"Follow the instructions above."', '-m', gModel, '--output-format', 'stream-json', '--approval-mode', readOnly ? 'plan' : 'auto_edit',
        ...[...(images.length ? [ATTACH] : []), ...(paperDir ? [paperDir] : [])].flatMap((d) => ['--include-directories', `"${d}"`])];
      child = launch(process.platform === 'win32' ? 'gemini.cmd' : 'gemini', args, { cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, shell: process.platform === 'win32', env });
    } else {
      const q = (x) => (direct ? x : `"${x}"`);                         // 셸을 거칠 때만 따옴표로 감싼다
      const sub = !readOnly && SUBAGENT_ON() && !CONSULT_MODE && !flag('--scout') && !asAgent;   // 실행 세션에만 하위 정찰 에이전트
      const tools = [...(readOnly ? ['Read', 'Glob', 'Grep'] : ['Read', 'Edit', 'Write', 'Glob', 'Grep', 'WebSearch', 'WebFetch']),
        ...['Bash(git status:*)', 'Bash(git log:*)', 'Bash(git diff:*)', ...(readOnly ? [] : ['Bash(npm test:*)', 'Bash(npm run:*)'])].map(q),
        ...(readOnly && R.web ? ['WebSearch', 'WebFetch'] : []), ...mem.tools, ...(sub ? ['Agent'] : [])].join(',');   // 연구팀(모몽가·쿠리만쥬)은 읽기 전용이어도 웹 검색 가능
      const dirs = [...(images.length ? [ATTACH] : []), ...(paperDir ? [paperDir] : [])];
      const builtins = [...new Set(tools.split(',').map((x) => x.replace(/^"|"$/g, '').replace(/\(.*$/, '')).filter((x) => /^[A-Z]\w+$/.test(x)))];   // Bash(git …) → Bash, mcp__… 는 빼고
      const args = ['-p', ...leanClaudeArgs(builtins), ...dirs.flatMap((d) => ['--add-dir', q(d)]), ...(schema ? ['--json-schema', JSON.stringify(REPORT_SCHEMA)] : []), ...mem.args.map((a, i) => (i % 2 ? q(a) : a)), ...(sub ? ['--agents', q(claudeAgentsFile())] : []), ...(COMPACT_AT() && !readOnly ? ['--autocompact', String(COMPACT_AT())] : []), '--output-format', 'stream-json', '--verbose', '--permission-mode', readOnly ? 'default' : 'acceptEdits', '--allowedTools', tools, ...(myModel ? ['--model', myModel] : []), ...(myEffort ? ['--effort', myEffort] : []),
        ...(resume ? ['--resume', resume] : ['--session-id', (sessionId = randomUUID())])];   // 세션 ID 를 미리 정해 두고, 이어갈 땐 --resume
      child = cbin && !FAKE ? launch(cbin, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env })
        : launch(process.platform === 'win32' ? 'claude.cmd' : 'claude', args, { cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, shell: process.platform === 'win32' && !FAKE, env });
    }
    // 대화 보기용 — 이번에 보낸 지시문을 같은 로그에 먼저 적어 둔다 (세션 ID 는 아는 경우만, 나머지는 다음 세션 표시에 붙는다)
    raw.write(JSON.stringify({ type: 'gb.prompt', who, at: new Date().toISOString(), session: sessionId || preId, resume: resume || null, text: String(prompt).slice(0, 20000) }) + '\n');
    child.stdin.end(engine === 'prospero' ? '' : prompt);   // prospero 는 지시를 인자로 받는다
    // Gemini: 75초 동안 첫 응답(글·도구)이 없으면 포기하고 다음 모델로
    let produced = false, watchdog = null;
    if (engine === 'gemini') watchdog = setTimeout(() => { if (!produced) { stderr += '\n모델 응답 없음 (75초)'; try { child.kill(); } catch {} if (process.platform === 'win32') { try { execSync(`taskkill /pid ${child.pid} /T /F`, { stdio: 'ignore' }); } catch {} } } }, 75000);
    // 멈춘 세션 정리 — 너무 오래 걸리면 프로세스 트리째 끈다 (config.sessionTimeoutMin, 기본 40분)
    const limitMin = Math.max(5, Number(getConfig().sessionTimeoutMin || 40));
    const hard = setTimeout(() => { stderr += `\n세션 시간 초과 (${limitMin}분) — 멈춘 것 같아 정리했어요`; try { child.kill(); } catch {}
      if (process.platform === 'win32') { try { execSync(`taskkill /pid ${child.pid} /T /F`, { stdio: 'ignore' }); } catch {} } }, limitMin * 60000);
    updateTask(task.id, { pid: child.pid });

    const onCodex = (ev) => {
      const it = ev.item || {};
      if (ev.type === 'thread.started' && ev.thread_id) sessionId = ev.thread_id;
      if (ev.type === 'turn.completed' && ev.usage) { usage.in += ev.usage.input_tokens || 0; usage.cached += ev.usage.cached_input_tokens || 0; usage.out += ev.usage.output_tokens || 0; }
      if (ev.type === 'item.started' || ev.type === 'item.completed') produced = true;
      if (ev.type === 'item.started' && it.type === 'mcp_tool_call') {   // 회사·바깥 MCP 도구 사용도 활동 로그에
        setMe({ status: 'working', message: `⚙️ ${it.server}.${it.tool}` });
        logEvent(who, 'tool', `${it.server}.${it.tool}`, { task: task.id, k: 'tool', a: short(`${it.server}.${it.tool}`, 40) });
      }
      if (ev.type === 'item.started' && it.type === 'command_execution') {
        setMe({ status: 'working', message: `🔧 ${short(prettyCmd(it.command), 60)}` });
        logEvent(who, 'cmd', short(prettyCmd(it.command), 160), { task: task.id });
      } else if (ev.type === 'item.completed') {
        if (it.type === 'agent_message') { lastMsg = it.text || ''; setMe({ message: short(lastMsg, 80) }); logEvent(who, 'say', short(lastMsg, 300), { task: task.id }); }
        else if (it.type === 'reasoning') setMe({ status: 'thinking', message: short(it.text || '생각 중…', 80) });
        else if (it.type === 'file_change') for (const c of it.changes || []) {
          logEvent(who, 'file', `${c.kind || 'edit'} ${path.relative(cwd, c.path || '') || c.path}`, { task: task.id });
          setMe({ status: 'working', message: `✏️ ${path.basename(c.path || '')} 고치는 중` });
        }
      } else if (ev.type === 'error' || ev.type === 'turn.failed') {
        const msg = ev.message || ev.error?.message || JSON.stringify(ev);
        if (!stderr.includes(msg)) stderr += `
${/usage limit/i.test(msg) ? `Codex 사용 한도 초과 — ${msg}` : msg}`;   // 막힘 보고서에 진짜 이유가 남게
        logEvent(who, 'error', short(msg, 300), { task: task.id });
      }
    };
    const TOOLK = { Read: 'read', Edit: 'edit', MultiEdit: 'edit', Write: 'write', Grep: 'grep', Glob: 'glob', Bash: 'bash', WebSearch: 'search', WebFetch: 'fetch' };
    const onClaude = (ev) => {
      if (ev.session_id) sessionId = ev.session_id;
      if (ev.type === 'assistant') produced = true;
      if (ev.type === 'result' && ev.usage) { const u = ev.usage; usage.cached += u.cache_read_input_tokens || 0; usage.in += (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0); usage.out += u.output_tokens || 0; }
      if (ev.type === 'assistant') {
        for (const b of ev.message?.content || []) {
          if (b.type === 'text' && b.text?.trim()) { lastMsg = b.text; setMe({ status: 'working', message: short(b.text, 80) }); logEvent(who, 'say', short(b.text, 300), { task: task.id }); }
          if (b.type === 'tool_use') {
            const inp = b.input || {};
            const a = inp.file_path ? path.basename(inp.file_path) : inp.description || inp.pattern || inp.query || inp.command || '';
            const k = TOOLK[b.name] || 'tool';
            setMe({ status: 'working', message: `${{ read: '📖', edit: '✏️', write: '📝', bash: '🔧', grep: '🔍', glob: '🔍' }[k] || '⚙️'} ${short(a || b.name, 50)}` });
            logEvent(who, 'tool', short(a || b.name, 120), { task: task.id, k, a: short(a || b.name, 40) });
          }
        }
      } else if (ev.type === 'result') {
        if (ev.result) lastMsg = ev.result;
        if (ev.is_error) stderr += `\n${ev.result || ev.subtype || 'error'}`;
      }
    };
    // Prospero JSONL: session(sid) / assistant(blocks: text·call, usage) / tool.start / tool.end / turn.end(why)
    const onProspero = (ev) => {
      if (ev.ev === 'session' && ev.sid) sessionId = ev.sid;
      if (ev.ev === 'assistant') {
        produced = true;
        if (ev.usage) { usage.in += ev.usage.in || 0; usage.cached += ev.usage.cached || 0; usage.out += ev.usage.out || 0; }
        for (const b of ev.blocks || []) if (b.t === 'text' && b.text?.trim()) { lastMsg = b.text; setMe({ status: 'working', message: short(b.text, 80) }); logEvent(who, 'say', short(b.text, 300), { task: task.id }); }
      }
      if (ev.ev === 'tool.start') {
        let a = {}; try { a = JSON.parse(ev.args || '{}'); } catch {}
        const k = { read: 'read', write: 'write', edit: 'edit', shell: 'bash', grep: 'grep', glob: 'glob' }[ev.name] || 'tool';
        const what = a.path ? path.basename(String(a.path)) : a.command || a.pattern || ev.name;
        setMe({ status: 'working', message: `${{ read: '📖', edit: '✏️', write: '📝', bash: '🔧', grep: '🔍', glob: '🔍' }[k] || '⚙️'} ${short(what, 50)}` });
        logEvent(who, k === 'write' || k === 'edit' ? 'file' : 'tool', short(k === 'write' || k === 'edit' ? `${ev.name} ${a.path || ''}` : what, 120), { task: task.id, k, a: short(what, 40) });
      }
      if (ev.ev === 'turn.end' && ev.why && ev.why !== 'done') stderr += `\nProspero 턴 종료: ${ev.why}`;
      if (ev.ev === 'error') stderr += `\n${ev.text || ev.message || JSON.stringify(ev)}`;
    };
    // Gemini stream-json: init / message(assistant, delta 조각) / tool_use / tool_result / error / result(stats)
    let gText = '', gAll = '', gLast = '', gRequests = 0, gTokens = 0;
    const GTOOLK = { read_file: 'read', read_many_files: 'read', write_file: 'write', replace: 'edit', edit: 'edit', glob: 'glob', search_file_content: 'grep',
      grep: 'grep', run_shell_command: 'bash', google_web_search: 'search', web_fetch: 'fetch', list_directory: 'glob' };
    const flushG = () => {
      if (gText.trim()) { setMe({ status: 'working', message: short(gText, 80) }); logEvent(who, 'say', short(gText, 300), { task: task.id }); gAll += (gAll ? '\n\n' : '') + gText.trim(); gLast = gText.trim(); }
      gText = '';
    };
    const onGemini = (ev) => {
      if ((ev.type === 'message' && ev.role === 'assistant') || ev.type === 'tool_use') produced = true;
      if (ev.type === 'message' && ev.role === 'assistant') {
        const c = typeof ev.content === 'string' ? ev.content : Array.isArray(ev.content) ? ev.content.map((x) => x.text || '').join('') : '';
        if (ev.delta) gText += c; else { gText += c; flushG(); }
      } else if (ev.type === 'tool_use') {
        flushG(); gRequests++;
        const p = ev.parameters || ev.args || {};
        const fp = p.file_path || p.absolute_path || p.path;
        const a = fp ? path.basename(String(fp)) : p.description || p.pattern || p.query || p.command || '';
        const k = GTOOLK[ev.tool_name] || 'tool';
        setMe({ status: 'working', message: `${{ read: '📖', edit: '✏️', write: '📝', bash: '🔧', grep: '🔍', glob: '🔍' }[k] || '⚙️'} ${short(a || ev.tool_name, 50)}` });
        logEvent(who, 'tool', short(a || ev.tool_name, 120), { task: task.id, k, a: short(a || ev.tool_name, 40) });
      } else if (ev.type === 'error') {
        stderr += `\n${ev.message || JSON.stringify(ev)}`;
      } else if (ev.type === 'result') {
        flushG();
        const st = ev.stats || {};
        gTokens = st.total_tokens || st.totalTokens || 0;
        // 모델 호출 수 ≈ 도구 호출 수 + 1 (stats 에 요청 수가 따로 없다)
        if (typeof st.tool_calls === 'number') gRequests = st.tool_calls;
        if (ev.status && ev.status !== 'success') stderr += `\n${ev.error?.message || ev.status}`;
        if (ev.response) gLast = ev.response;
      }
      if (gLast) lastMsg = gLast;
    };
    child.stdout.on('data', (d) => {
      raw.write(d); buf += d.toString();
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
        if (!line) continue;
        try { (engine === 'codex' ? onCodex : engine === 'gemini' ? onGemini : engine === 'prospero' ? onProspero : onClaude)(JSON.parse(line)); } catch {}
      }
    });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('error', (e) => { stderr += e.message; });
    child.on('close', (code) => {
      raw.end();
      let summary = lastMsg;
      if (engine === 'codex') { try { summary = fs.readFileSync(outFile, 'utf8').trim() || lastMsg; } catch {} }
      if (engine === 'prospero' && code === 3) stderr += '\nProspero 단계 예산(turn_budget) 초과 — 한 턴에 도구를 너무 많이 썼어요';
      if (engine === 'gemini') {
        flushG();
        // 보고서는 마지막 답변(가장 마지막 문단 묶음)을 쓴다
        summary = gLast || gAll;
        try { addGeminiUsage(Math.max(1, gRequests + 1), gTokens); } catch {}
        if (/Auth method|IneligibleTier|API key not valid|GEMINI_API_KEY/i.test(stderr) && !summary) stderr =`Gemini 로그인이 필요해요. 터미널에서 gemini 를 한 번 실행해 Google 계정으로 로그인하세요.\n${stderr}`;
      }
      if (watchdog) clearTimeout(watchdog);
      clearTimeout(hard);
      resolve({ ok: code === 0 && !/is_error/.test(stderr) && !!summary, code, summary: summary.trim(), stderr: stderr.trim(), produced, sessionId, usage, resumed: !!resume, schema });
    });
  });
}

// ---------- 회의 평상 — 서로 다른 LLM 직원들이 모여 의견을 주고받는다 ----------
// 참석자: 지시 내용에 맞는 직원 최대 3명 (엔진이 겹치지 않게, 한도가 바닥난 엔진은 뺀다)
function pickParticipants() {
  const text = `${task.title} ${task.desc || ''}`.toLowerCase();
  const offNow = outEngines();
  const low = (id) => !!outWhy(id, offNow);
  const want = ['hachiware'];
  if (/디자인|ui|ux|화면|색|레이아웃|페이지|예쁘|스타일|로고|랜딩/.test(text)) want.push('shisa');
  if (/프론트|컴포넌트|react|vue|css|버튼|화면 동작/.test(text)) want.push('usagi');
  if (/문서|readme|조사|분석|정리|리서치|구조/.test(text)) want.push('momonga');
  if (/리뷰|검토|버그|위험|보안|테스트|커밋/.test(text)) want.push('rakko');
  for (const id of ['shisa', 'momonga', 'rakko', 'usagi']) if (!want.includes(id)) want.push(id);
  const out = [], engines = new Set();
  for (const id of want) if (!low(id) && !engines.has(ROSTER[id].engine) && out.length < 3) { out.push(id); engines.add(ROSTER[id].engine); }
  for (const id of want) if (!low(id) && !out.includes(id) && out.length < 3) out.push(id);
  return out;
}
function speak(agent, round, ctx) {
  return new Promise((resolve) => {
    const ctxFile = path.join(LOGS, `${task.id}.meet-ctx.json`), outFile = path.join(LOGS, `${task.id}.meet-${round}-${agent}.txt`);
    fs.writeFileSync(ctxFile, JSON.stringify(ctx));
    try { fs.rmSync(outFile, { force: true }); } catch {}
    const log = fs.openSync(path.join(LOGS, `${task.id}.meet.log`), 'a');
    const child = spawn(process.execPath, [path.join(ROOT, 'tools', 'worker.mjs'), task.id, '--as', agent, '--round', String(round), '--ctx', ctxFile, '--out', outFile],
      { cwd: ROOT, stdio: ['ignore', log, log], windowsHide: true });
    const timer = setTimeout(() => { try { child.kill(); } catch {} }, 6 * 60 * 1000);
    child.on('close', () => { clearTimeout(timer); let t = ''; try { t = fs.readFileSync(outFile, 'utf8').trim(); } catch {} resolve(t); });
  });
}
async function meeting(fixed = null) {
  const people = fixed || pickParticipants();
  if (!people.length) return null;
  const all = ['chiikawa', ...people];
  for (const a of all) setAgent(a, { status: 'meeting', task: task.id, message: a === 'chiikawa' ? '회의 평상으로 모여 줘…!' : '회의 평상으로 갈게요!' });
  logEvent('chiikawa', 'meeting', `${task.id} 회의 소집: ${people.map(nameOf).join(', ')} — ${short(task.title, 60)}`, { task: task.id, to: 'all' });
  await new Promise((r) => setTimeout(r, 4000));          // 평상까지 걸어오는 시간
  const opening = `오늘 안건은… "${short(task.title, 50)}"… 다들 어떻게 생각해…?`;
  setAgent('chiikawa', { message: opening }); logEvent('chiikawa', 'meet', opening, { task: task.id, round: 0 });
  const messages = [];
  const rounds = Math.max(1, Math.min(3, Number(getConfig().meetingRounds || 2)));
  for (let round = 1; round <= rounds; round++) {
    const said = await Promise.all(people.map((a) => speak(a, round, { participants: all, messages })));
    people.forEach((a, i) => { if (said[i]) messages.push({ who: a, round, text: said[i] }); });
    if (!messages.length) break;
    if (round < rounds) { const mid = '음음… 좋은 의견이야… 서로 의견 더 들어볼까…?'; setAgent('chiikawa', { message: mid }); logEvent('chiikawa', 'meet', mid, { task: task.id, round }); }
  }
  setAgent('chiikawa', { status: 'thinking', message: '회의 내용… 정리하는 중…' });
  return { people, messages };
}

// 회의 여부 — config.meeting: true(항상) / false(안 함) / 'auto'(기본: 큰 지시만).
// 회의 한 번이면 참석자 3명 × 2라운드 = CLI 세션 6개가 더 든다. 작은 지시는 건너뛴다.
function needMeeting(opts = {}) {
  if (opts.people) return true;
  if (task.meeting === true || task.meeting === false) return task.meeting;
  const m = getConfig().meeting ?? 'auto';
  if (m === true || m === false) return m;
  const text = `${task.title}\n${task.desc || ''}`;
  return text.length >= 160 || /설계|기획|아키텍처|전체|프로젝트|리팩터|구조 개편|마이그레이션|대규모|여러 (화면|기능|파일)|회의|의견|토론/.test(text);
}

// ---------- 분배 모드 (치이카와) ----------
async function plan(opts = {}) {
  updateTask(task.id, { status: 'doing', startedAt: new Date().toISOString(), workerPid: process.pid });
  setAgent('chiikawa', { status: 'thinking', task: task.id, message: '사장님 지시… 읽어보는 중… 누구한테 부탁하지…?' });
  logEvent('chiikawa', 'start', `${task.id} 사장님 지시 검토: ${task.title}`, { task: task.id });
  const meet = needMeeting(opts) ? await meeting(opts.people || null) : null;
  if (!meet && !opts.people) logEvent('chiikawa', 'say', '작은 일이니까… 회의 없이 바로 나눌게…!', { task: task.id });
  const tr = meet?.messages?.length ? meet.messages : null;
  const r = await runAny(planPrompt(tr), { readOnly: true });
  logUsage(r, 'plan');
  for (const a of meet?.people || []) setAgent(a, { status: 'idle', task: null, message: '회의 끝! 이제 일하러 가자~' });
  let parsed = null;
  try { parsed = JSON.parse((r.summary.match(/\{[\s\S]*\}/) || [''])[0]); } catch {}
  if (r.ok && parsed?.ask && !(task.clarify || []).some((c) => c.q === parsed.ask)) {
    const body = [`❓ ${parsed.ask}`, ...(parsed.options?.length ? ['', ...parsed.options.map((o, i) => `${i + 1}. ${o}`)] : []), '', parsed.goal ? `(제가 이해한 목표: ${parsed.goal})` : ''].join('\n').trim();
    const rep = addReport({ from: 'chiikawa', title: `질문: ${short(task.title, 50)}`, body, task: task.id, project: task.project, kind: 'clarify' });
    updateReport(rep.id, { ask: { q: String(parsed.ask), options: (parsed.options || []).map(String).slice(0, 4), goal: String(parsed.goal || '') } });
    updateTask(task.id, { status: 'review', note: `사장님 답 기다리는 중: ${short(parsed.ask, 80)}`, report: rep.id, goal: parsed.goal || undefined, pid: null });
    setAgent('chiikawa', { status: 'idle', task: null, message: '사장님… 하나만 여쭤봐도 될까요…?' });
    logEvent('chiikawa', 'report', `${rep.id} 질문: ${short(parsed.ask, 120)}`, { report: rep.id, to: 'boss', task: task.id });
    process.exit(0);
  }
  const out = outEngines();
  const subs = (parsed?.tasks || []).map((t, i) => ({ ...t, _i: i })).filter((t) => ROSTER[t.to] && t.title).slice(0, 4).flatMap((t) => {
    const why = outWhy(t.to, out);
    if (!why) return [t];
    const sub = substituteFor(t.to, out);
    logEvent('chiikawa', 'say', sub ? `${nameOf(t.to)}는 ${ROSTER[t.to].engine} 한도가 바닥이라(${why})… ${nameOf(sub)}한테 맡길게…`
      : `${nameOf(t.to)}는 ${ROSTER[t.to].engine} 한도가 바닥이라(${why})… "${short(t.title, 30)}"는 이번엔 뺄게…`, { task: task.id });
    return sub ? [{ ...t, to: sub, readOnly: !!ROSTER[t.to].readOnly, review: t.to === 'rakko', desc: `${t.desc || t.title}\n\n(원래 ${nameOf(t.to)} 담당이었지만 한도 때문에 대신 맡음${ROSTER[t.to].readOnly ? ' — 리뷰라서 파일은 고치지 마' : ''})` }] : [];
  });
  if (!r.ok || !subs.length) {
    // 계획을 못 세웠으면 치이카와가 직접 한다
    logEvent('chiikawa', 'say', '음… 이건… 내가 직접 해볼게…!', { task: task.id });
    updateTask(task.id, { noPlan: true, status: 'todo' });
    return spawnWorker(task.id);
  }
  setAgent('chiikawa', { status: 'working', message: `${parsed.summary || '업무 나눴어!'}` });
  logEvent('chiikawa', tr ? 'meet' : 'say', `${tr ? '정리할게… ' : '계획: '}${short(parsed.summary, 200)}`, { task: task.id, to: 'all' });
  const made = [];
  for (const s of subs) {
    const t = addTask({ title: s.title, desc: `${s.desc || s.title}${parsed.goal ? `\n\n(사장님 목표: ${parsed.goal})` : ''}`, to: s.to, from: 'chiikawa', project: task.project, parent: task.id });
    const crit = (Array.isArray(s.done_when) ? s.done_when : []).map(String).filter(Boolean).slice(0, 4);
    updateTask(t.id, { noPlan: s.to === 'chiikawa' || undefined, images: task.images || [], refs: task.refs || [], paper: task.paper || undefined, criteria: crit.length ? crit : undefined,
      readOnly: s.readOnly || undefined, review: (s.review || s.to === 'rakko') || undefined });
    logEvent('chiikawa', 'assign', `${t.id} ${voiceMsg('chiikawa', 'assign', { name: nameOf(t.assignee), title: t.title })}`, { task: t.id, to: t.assignee });
    made.push({ ...t, _i: s._i, _after: Array.isArray(s.after) ? s.after.map(Number).filter((n) => Number.isInteger(n)) : [] });
  }
  // 회의록 → 사장님 보고함
  if (tr) {
    const body = [`📋 안건: ${task.title}`, parsed.goal ? `🎯 목표: ${parsed.goal}` : '', `👥 참석: ${['chiikawa', ...meet.people].map(nameOf).join(', ')}`, '',
      '── 결정 ──', ...(parsed.decisions || []).map((d) => `• ${d}`), parsed.summary ? `\n${parsed.summary}` : '',
      '', '── 업무 배정 ──', ...made.map((t) => `${t.id} ${nameOf(t.assignee)}: ${t.title}${t.criteria?.length ? ` (완료 기준: ${t.criteria.join(' / ')})` : ''}`), '',
      '── 회의 내용 ──',
      ...[1, 2, 3].filter((n) => tr.some((m) => m.round === n)).flatMap((n) => [`── ${n}라운드 ${n === 1 ? '(의견)' : '(토론)'} ──`,
        ...tr.filter((m) => m.round === n).map((m) => `【${nameOf(m.who)} · ${ROSTER[m.who].engine === 'codex' ? 'Codex' : ROSTER[m.who].engine === 'gemini' ? 'Gemini' : 'Claude'}】\n${m.text}\n`)])].filter((x, i, a) => x !== '' || a[i - 1] !== '').join('\n');
    const rep = addReport({ from: 'chiikawa', title: `회의록: ${short(task.title, 50)}`, body, task: task.id, project: task.project, kind: 'minutes' });
    logEvent('chiikawa', 'report', `${rep.id} 회의록 제출`, { report: rep.id, to: 'boss', task: task.id });
  }
  updateTask(task.id, { status: 'done', goal: parsed.goal || undefined, note: `${parsed.goal ? `목표: ${parsed.goal}\n` : ''}분배: ${made.map((t) => `${t.id}(${nameOf(t.assignee)})`).join(', ')}\n${parsed.summary || ''}`, children: made.map((t) => t.id) });
  setAgent('chiikawa', { status: 'idle', task: null, message: `${made.map((t) => nameOf(t.assignee)).join(', ')}… 부탁해…!` });
  // 순서: 계획의 after(앞 업무 번호) → 업무 id. 리뷰어(랏코) 업무는 따로 정하지 않았으면 나머지가 다 끝난 뒤에.
  // 앞 업무가 끝나면 끝난 워커(또는 서버 점검)가 launchReady 로 뒤 업무를 띄운다 — 팀장은 기다리지 않고 바로 끝난다.
  const isReview = (t) => t.assignee === 'rakko' || getTask(t.id)?.review;
  const byIdx = new Map(made.map((t) => [t._i, t.id]));
  for (const t of made) {
    let deps = t._after.map((i) => byIdx.get(i)).filter((id) => id && id !== t.id);
    if (!deps.length && isReview(t)) deps = made.filter((x) => !isReview(x)).map((x) => x.id);
    if (deps.length) updateTask(t.id, { deps, waitDeps: true, status: 'waiting', note: `선행 업무 ${deps.join(', ')} 끝나면 시작해요` });
  }
  const free = made.filter((t) => !getTask(t.id).waitDeps);
  if (!free.length && made.length) updateTask(made[0].id, { deps: undefined, waitDeps: undefined, status: 'todo', note: '' });   // 순서가 꼬였으면(서로 기다림) 첫 업무부터
  for (const t of made.filter((x) => !getTask(x.id).waitDeps)) spawnWorker(t.id);
  if (made.some((t) => getTask(t.id).deps?.length)) logEvent('chiikawa', 'say', `순서대로 할게… ${made.filter((t) => getTask(t.id).deps?.length).map((t) => `${t.id}는 ${getTask(t.id).deps.join('·')} 다음`).join(', ')}…`, { task: task.id });
  process.exit(0);
}
function spawnWorker(taskId) { launchWorker([taskId]); }   // 팀장이 끝나도·서버를 꺼도 팀원 일은 계속된다
function waitThen(ids, fn) {
  const t = setInterval(() => {
    const ts = getTasks().filter((x) => ids.includes(x.id));
    if (ts.every((x) => ['review', 'done', 'blocked'].includes(x.status))) { clearInterval(t); fn(); setTimeout(() => process.exit(0), 500); }
  }, 3000);
}

// ---------- 일반 업무 ----------
// ---------- 검증 관문 ----------
// 직원의 "확인했어요"만 믿지 않는다. 프로젝트에 검증 명령(check)이 있으면 하네스가 직접 돌리고,
// 실패하면 출력과 함께 같은 세션에 돌려보내 고치게 한다 (config.checkRetry, 기본 1번). 결과는 보고서에 붙는다.
function runCheck() {
  const cmd = project?.check;
  if (!cmd) return Promise.resolve(null);
  const limitMin = Math.max(1, Number(getConfig().checkTimeoutMin || 10));
  return new Promise((resolve) => {
    const t0 = Date.now(); let out = '';
    setMe({ status: 'working', message: `🧪 검증: ${short(cmd, 40)}` });
    logEvent(who, 'cmd', `🧪 하네스 검증: ${cmd}`, { task: task.id });
    const child = spawn(cmd, { cwd, shell: true, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const add = (d) => { out += d.toString(); if (out.length > 200000) out = out.slice(-100000); };
    child.stdout.on('data', add); child.stderr.on('data', add);
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; try { if (process.platform === 'win32') execSync(`taskkill /pid ${child.pid} /T /F`, { stdio: 'ignore' }); else child.kill(); } catch {} }, limitMin * 60000);
    const done = (code) => {
      clearTimeout(timer);
      const r = { cmd, ok: code === 0 && !timedOut, code, ms: Date.now() - t0, tail: (timedOut ? `(시간 초과 ${limitMin}분)\n` : '') + out.slice(-3000).trim(), at: new Date().toISOString() };
      logEvent(who, r.ok ? 'say' : 'error', `🧪 검증 ${r.ok ? '통과' : `실패 (exit ${code})`}: ${cmd} · ${(r.ms / 1000).toFixed(1)}초`, { task: task.id });
      resolve(r);
    };
    child.on('error', (e) => { out += e.message; done(-1); });
    child.on('close', done);
  });
}
// 보고서가 정해진 JSON 이 아니면 — 일은 다시 시키지 않고, 같은 세션에서 보고서만 다시 받는다 (이어갈 수 없는 엔진이면 원문 그대로)
async function ensureReport(r) {
  if (!r?.ok || parseReport(r.summary)) return r;
  const s = reusableSession();
  if (!s) return r;
  logEvent(who, 'say', '보고서 형식이 틀려서 다시 정리할게요 (일은 다시 안 해요)', { task: task.id });
  const fix = await run(`방금 네 마지막 답변이 정해진 보고서 JSON 형식이 아니었어. 일은 다시 하지 말고 파일도 고치지 마.
방금 한 일을 아래 형식의 JSON 하나로만 다시 보고해.
${RULES}
${voiceRule(who)}`, { readOnly: true, resume: s.id, report: true });
  saveSession(fix); logUsage(fix);
  return fix.ok && parseReport(fix.summary) ? { ...r, summary: fix.summary, repaired: true } : r;
}

// ---------- 실패 진단 ----------
// "exit 1" 대신 사장님이 읽고 바로 행동할 수 있게: 무슨 일인지 · 언제 풀리는지 · 무엇을 하면 되는지
function diagnose(stderr = '', code = null) {
  const s = String(stderr);
  const reset = (s.match(/try again (?:at|in) ([^.\n]+?)(?:\.|$)/i) || [])[1] || null;
  if (/usage limit|quota|RESOURCE_EXHAUSTED|rate.?limit|한도 (초과|소진)/i.test(s))
    return { kind: 'limit', title: `${ROSTER[who].engine} 사용 한도 소진`, detail: reset ? `${reset} 이후 다시 쓸 수 있어요.` : '한도가 풀릴 때까지 이 엔진은 못 써요.', action: '다른 엔진의 직원에게 넘기거나, 한도가 풀린 뒤 ↻ 다시', reset };
  if (/단계 예산/.test(s)) return { kind: 'budget', title: '단계 예산 초과 — 한 턴에 도구를 너무 많이 썼어요', detail: '빙빙 돌았을 가능성이 커요. 그때까지 바뀐 파일은 남아 있어요.', action: '지시를 더 작게·구체적으로 나눠서 다시, 또는 더 큰 모델의 직원에게 넘기기' };
  if (/ECONNREFUSED|fetch failed|connect ECONN/i.test(s) && engine === 'prospero') return { kind: 'local-down', title: '로컬 모델 서버에 연결하지 못했어요', detail: short(s, 200), action: 'Ollama 를 켠 뒤 ↻ 다시' };
  if (/세션 시간 초과/.test(s)) return { kind: 'timeout', title: '시간 초과 — 한 세션에 하기엔 일이 커요', detail: `${getConfig().sessionTimeoutMin || 40}분 안에 끝나지 않아 멈췄어요. 그때까지 바뀐 파일은 남아 있어요.`, action: '↻ 다시 (지난 세션 이어서 마무리) 또는 더 작게 나눠서 다시 지시' };
  if (/로그인이 필요|login|auth|API key|unauthori[sz]ed|401/i.test(s)) return { kind: 'auth', title: 'CLI 로그인 필요', detail: '이 직원이 쓰는 CLI 에 로그인이 안 돼 있어요.', action: '터미널에서 해당 CLI 를 한 번 실행해 로그인한 뒤 ↻ 다시' };
  if (/ENOENT|not recognized|찾지 못했|command not found/i.test(s)) return { kind: 'missing', title: 'CLI 를 찾지 못함', detail: '이 직원이 쓰는 CLI 가 설치돼 있지 않거나 경로를 못 찾았어요.', action: 'CLI 설치를 확인한 뒤 ↻ 다시' };
  return { kind: 'unknown', title: '작업 중 오류', detail: short(s, 400) || `exit ${code}`, action: '세션 창에서 마지막 대화를 확인하고 ↻ 다시' };
}
function blockedReport(r, { changes = [], diffStat = '', failure }) {
  const f = failure || diagnose(r.stderr, r.code);
  const progress = r.summary && !/^\s*\{/.test(r.summary) ? short(r.summary, 500) : '';
  const body = [`⛔ ${f.title}`, f.detail, '', `할 수 있는 것: ${f.action}`, progress ? `\n멈추기 전까지: ${progress}` : '',
    changes.length ? `\n— 바뀐 파일 ${changes.length}개 (그대로 남아 있어요) —\n${changes.slice(0, 20).map((c) => `• ${c.file}`).join('\n')}` : ''].filter((x) => x !== '').join('\n');
  const rep = addReport({ from: who, title: `[막힘] ${task.title}`, body, task: task.id, project: task.project, changes, diffStat, failed: true });
  updateReport(rep.id, { failure: f });
  updateTask(task.id, { status: 'blocked', note: `${f.title} — ${f.detail}`, report: rep.id, pid: null, failure: f });
  setAgent(who, { status: 'idle', task: null, message: voiceMsg(who, 'blocked') });
  logEvent(who, 'error', `${task.id} 막힘: ${f.title}${f.reset ? ` (${f.reset})` : ''}`, { task: task.id });
  return rep;
}
// 시작 전에 이 직원 엔진이 완전히 바닥났으면(0%) CLI 를 띄우지 않고 바로 알린다 — 실패할 게 뻔한 세션에 시간·토큰을 쓰지 않게
function preflightLimit() {
  const why = exhaustedEngines(0)[engineKey(R.engine)];
  return why ? { kind: 'limit', title: `${R.engine} 사용 한도 소진 (${why})`, detail: '시작하지 않았어요. 이 엔진은 한도가 풀릴 때까지 못 써요.', action: '다른 엔진의 직원에게 넘기거나, 한도가 풀린 뒤 ↻ 다시' } : null;
}

// ---------- 작업 폴더 잠금 (순서 대기) ----------
// 같은 폴더를 고치는 업무는 한 번에 하나만 — 동시에 고치면 서로 덮어쓰고, '바뀐 파일'이 섞인다.
// 읽기 전용 일(리뷰·질문·보고서 다시 쓰기)은 잠그지 않는다. config.projectLock=false 면 끈다.
const LOCKS = path.join(DATA, 'locks');
const lockFile = () => path.join(LOCKS, `${Buffer.from(path.resolve(MAIN).toLowerCase()).toString('base64url').slice(-80)}.json`);
const pidAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
function tryLock() {      // 읽고-쓰기를 회사 공용 잠금 안에서 → 두 업무가 동시에 잡는 일이 없다
  fs.mkdirSync(LOCKS, { recursive: true });
  const f = lockFile();
  return withLock(() => {
    try { const cur = JSON.parse(fs.readFileSync(f, 'utf8')); if (cur.pid !== process.pid && pidAlive(cur.pid)) return cur; } catch {}
    fs.writeFileSync(f, JSON.stringify({ task: task.id, who, pid: process.pid, at: new Date().toISOString() }));
    return null;
  });
}
function releaseLock() { try { const f = lockFile(); if (JSON.parse(fs.readFileSync(f, 'utf8')).pid === process.pid) fs.rmSync(f, { force: true }); } catch {} }
async function waitForFolder() {
  if (RO || getConfig().projectLock === false) return;
  let holder = tryLock(), told = false;
  while (holder) {
    if (!told) {
      updateTask(task.id, { status: 'waiting', workerPid: process.pid, note: `${holder.task} 이(가) 같은 폴더를 고치는 중이라 순서를 기다려요` });
      setAgent(who, { status: 'idle', task: task.id, message: `${holder.task} 끝나면 할게요! (순서 대기)` });
      logEvent(who, 'say', `${task.id} 순서 대기 — ${holder.task}${holder.who ? `(${nameOf(holder.who)})` : ''}가 같은 폴더를 고치는 중`, { task: task.id });
      told = true;
    }
    await new Promise((r) => setTimeout(r, 1500));
    holder = tryLock();
  }
  process.on('exit', releaseLock);
}

// ---------- 동시 작업 (git worktree) ----------
// 같은 폴더를 이미 누가 고치고 있으면 기다리지 않고, 원래 폴더의 지금 상태(커밋 안 된 변경·새 파일 포함) 그대로의
// 복사본(git worktree, company/worktrees/<업무>)을 만들어 거기서 일한다. 끝나면 원래 폴더 차례를 기다렸다가 변경을 합친다.
// 같은 곳을 고쳐 자동으로 못 합치면 브랜치 gb/<업무> 에 커밋해 두고 보고서에 알린다. config.worktrees=false 면 끄고 순서 대기만.
const gitIn = (dir, args, input) => execFileSync('git', ['-C', dir, '-c', 'user.name=Good Boy', '-c', 'user.email=goodboy@localhost', ...args],
  { encoding: 'utf8', input, maxBuffer: 200e6, windowsHide: true, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
const LINK_DIRS = ['node_modules', '.venv', 'venv', 'vendor', '.gradle', 'target'];   // 크고 git 에 없는 폴더 — 복사 대신 링크
function worktreeOk() {
  if (RO || !project || getConfig().worktrees === false) return false;
  try { return gitIn(MAIN, ['rev-parse', '--is-inside-work-tree']).trim() === 'true' && !!gitIn(MAIN, ['rev-parse', '--verify', 'HEAD']).trim(); } catch { return false; }
}
function makeWorktree() {
  const wt = path.join(DATA, 'worktrees', task.id), branch = `gb/${task.id}`;
  dropWorktree({ wt, branch, links: [] }, true);
  fs.mkdirSync(path.dirname(wt), { recursive: true });
  let base = ''; try { base = gitIn(MAIN, ['stash', 'create']).trim(); } catch {}   // 커밋 안 된 변경까지 담은 커밋 (원래 폴더는 그대로)
  if (!base) base = gitIn(MAIN, ['rev-parse', 'HEAD']).trim();
  gitIn(MAIN, ['worktree', 'add', '-q', '-b', branch, wt, base]);
  // git 에 없는 새 파일(무시 목록 제외)도 그대로 옮긴다 → 원래 폴더와 똑같은 상태에서 시작
  for (const f of gitIn(MAIN, ['ls-files', '--others', '--exclude-standard', '-z']).split('\0').filter(Boolean)) {
    try { fs.mkdirSync(path.dirname(path.join(wt, f)), { recursive: true }); fs.copyFileSync(path.join(MAIN, f), path.join(wt, f)); } catch {}
  }
  const links = [];
  for (const d of LINK_DIRS) {
    const src = path.join(MAIN, d), dst = path.join(wt, d);
    if (fs.existsSync(src) && !fs.existsSync(dst)) { try { fs.symlinkSync(src, dst, 'junction'); links.push(d); } catch {} }
  }
  const ex = links.map((d) => `:(exclude)${d}`);
  gitIn(wt, ['add', '-A', '--', '.', ...ex]);
  gitIn(wt, ['commit', '-q', '--allow-empty', '--no-verify', '-m', `Good Boy ${task.id} 시작 상태`]);
  return { wt, branch, links, base: gitIn(wt, ['rev-parse', 'HEAD']).trim() };
}
function dropWorktree(w, quiet = false) {
  for (const d of w.links || []) { const p = path.join(w.wt, d); try { fs.unlinkSync(p); } catch { try { fs.rmdirSync(p); } catch {} } }   // 링크만 끊는다 (원래 폴더 내용은 그대로)
  try { gitIn(MAIN, ['worktree', 'remove', '--force', w.wt]); } catch {}
  try { fs.rmSync(w.wt, { recursive: true, force: true }); } catch {}
  try { gitIn(MAIN, ['worktree', 'prune']); } catch {}
  if (!w.keepBranch) { try { gitIn(MAIN, ['branch', '-D', w.branch]); } catch {} }
  if (!quiet) logEvent(who, 'say', '🌿 복사본 정리했어요', { task: task.id });
}
// 원래 폴더 잠금을 기다린다 — 동시 작업이 가능하면 기다리지 않고 복사본으로
async function takeFolder() {
  if (RO || getConfig().projectLock === false) return;
  const holder = tryLock();
  if (!holder) { process.on('exit', releaseLock); return; }
  if (worktreeOk()) {
    try {
      WT = makeWorktree(); cwd = WT.wt;
      logEvent(who, 'say', `🌿 ${holder.task}${holder.who ? `(${nameOf(holder.who)})` : ''}가 같은 폴더를 고치는 중이라, 복사본에서 동시에 할게요!`, { task: task.id, to: holder.who || undefined });
      process.on('exit', () => { if (WT && !WT.done) dropWorktree({ ...WT, keepBranch: true }, true); });
      return;
    } catch (e) { WT = null; cwd = MAIN; logEvent(who, 'say', `복사본을 못 만들어서 순서를 기다릴게요 (${short(e.message, 80)})`, { task: task.id }); }
  }
  await waitForFolder();
}
// 복사본의 변경을 원래 폴더에 합친다 — 원래 폴더 차례를 기다렸다가 git apply (안 되면 3-way)
async function mergeWorktree() {
  const w = WT; let files = 0;
  const ex = w.links.map((d) => `:(exclude)${d}`);
  gitIn(w.wt, ['add', '-A', '--', '.', ...ex]);
  const patch = gitIn(w.wt, ['diff', '--cached', '--binary', '--no-color', w.base]);
  files = gitIn(w.wt, ['diff', '--cached', '--name-only', w.base]).split('\n').filter(Boolean).length;
  if (!patch.trim()) { w.done = true; dropWorktree(w); return { ok: true, files: 0, branch: w.branch }; }
  setMe({ status: 'working', message: '🌿 원래 폴더에 합치려고 순서 기다리는 중…' });
  let holder = tryLock();
  while (holder && holder.task !== task.id) { await new Promise((r) => setTimeout(r, 1500)); holder = tryLock(); }
  const pf = path.join(LOGS, `${task.id}.worktree.patch`); fs.writeFileSync(pf, patch);
  let error = '';
  for (const extra of [[], ['--3way']]) {
    try { gitIn(MAIN, ['apply', '--whitespace=nowarn', ...extra, pf]); error = ''; break; } catch (e) { error = String(e.stderr || e.message).trim().slice(0, 600); }
  }
  if (!error) {
    w.done = true; dropWorktree(w);
    logEvent(who, 'say', `🌿 원래 폴더에 합쳤어요 (파일 ${files}개)`, { task: task.id });
    return { ok: true, files, branch: w.branch };
  }
  try { gitIn(w.wt, ['commit', '-q', '--no-verify', '-m', `Good Boy ${task.id}: ${task.title}`]); } catch {}
  w.done = true; dropWorktree({ ...w, keepBranch: true });
  logEvent(who, 'error', `${task.id} 동시 작업 합치기 충돌 — 브랜치 ${w.branch} 에 남겨 뒀어요`, { task: task.id });
  return { ok: false, files, branch: w.branch, error };
}

// ---------- 자동 리뷰 → 수정 루프 ----------
// 리뷰어가 needs-fix 와 P0~P2 지적을 내면, 지적된 파일을 고친 동료에게 '리뷰 반영' 업무를 자동으로 만들고(지난 세션 이어서),
// 반영이 끝나면 다시 리뷰한다. correct 가 나오거나 config.reviewRounds(기본 2)번 돌면 멈춘다. 0 이면 끈다.
function reviewLoop(sr) {
  const round = Number(task.reviewRound || 1), max = Number(getConfig().reviewRounds ?? 2);
  const must = (sr.findings || []).filter((f) => ['P0', 'P1', 'P2'].includes(f.priority));
  if (sr.verdict !== 'needs-fix' || !must.length || !task.parent || round > max || max <= 0) {
    if (sr.verdict === 'correct' && round > 1) logEvent(who, 'say', `✅ ${round}차 리뷰 통과 — 머지해도 좋아요`, { task: task.id });
    if (sr.verdict === 'needs-fix' && round > max && max > 0) logEvent(who, 'say', `리뷰를 ${max}번 돌렸는데도 고칠 게 남았어요 — 사장님이 보고서를 보고 정해 주세요`, { task: task.id });
    return;
  }
  const all = getTasks(), reps = getReports();
  const sibs = all.filter((t) => t.parent === task.parent && t.id !== task.id && !t.review && t.assignee !== 'rakko' && ['review', 'done'].includes(t.status));
  if (!sibs.length) return;
  // 지적 → 그 파일을 바꾼 업무의 담당자 (못 찾으면 가장 많이 바꾼 업무)
  const slash = (p) => String(p || '').split('\\').join('/');
  const filesOf = (t) => (reps.find((r) => r.id === t.report)?.changes || []).map((c) => slash(c.file));
  const byMost = [...sibs].sort((a, b) => filesOf(b).length - filesOf(a).length)[0];
  const groups = new Map();
  for (const f of must) {
    const fp = slash(f.file);
    const owner = (fp && [...sibs].reverse().find((t) => filesOf(t).some((x) => x === fp || x.endsWith('/' + fp) || fp.endsWith('/' + x)))) || byMost;
    if (!groups.has(owner.id)) groups.set(owner.id, { owner, items: [] });
    groups.get(owner.id).items.push(f);
  }
  const fixes = [];
  for (const { owner, items } of groups.values()) {
    const list = items.map((f) => `- [${f.priority}] ${f.title}${f.file ? ` (${f.file}${f.line ? ':' + f.line : ''})` : ''}\n  왜: ${f.why}\n  고치는 법: ${f.fix}`).join('\n');
    const t = addTask({ title: `리뷰 반영 ${round}차: ${short(owner.title, 40)}`, to: owner.assignee, from: 'rakko', project: task.project, parent: task.parent,
      desc: `랏코 리뷰([${task.id}])에서 나온 지적을 반영해:\n${list}\n\n(이전 업무 ${owner.id} "${short(owner.title, 60)}" 에 이어서)` });
    const prev = getTask(owner.id), sess = prev?.sessions?.[owner.assignee];
    updateTask(t.id, { noPlan: true, reviewFix: true, followOf: owner.id, reviewRound: round, criteria: items.slice(0, 4).map((f) => `${f.title} 해결 (또는 지적이 틀린 근거)`),
      sessions: sess ? { [owner.assignee]: sess } : undefined, model: prev?.model, effort: prev?.effort });
    try { sendMessage({ from: 'rakko', to: owner.assignee, text: `${owner.id} 리뷰했어. 고칠 점 ${items.length}개 — ${items.map((f) => f.title).join(' / ')}. ${t.id} 로 맡겼어.`, task: t.id }); } catch {}
    logEvent('rakko', 'assign', `${t.id} 리뷰 반영 → ${nameOf(owner.assignee)} (${items.length}개)`, { task: t.id, to: owner.assignee });
    fixes.push(t.id);
  }
  // 반영이 끝나면 다시 리뷰
  const again = addTask({ title: `다시 리뷰 ${round + 1}차: ${short(getTask(task.parent)?.title || task.title, 40)}`, to: 'rakko', from: 'rakko', project: task.project, parent: task.parent,
    desc: `${round}차 리뷰([${task.id}]) 지적이 반영됐는지 확인하고, 반영하면서 새로 생긴 문제가 없는지 리뷰해. 지난 지적:\n${must.map((f) => `- [${f.priority}] ${f.title}`).join('\n')}` });
  updateTask(again.id, { noPlan: true, review: true, readOnly: true, reviewRound: round + 1, deps: fixes, waitDeps: true, status: 'waiting', note: `반영 업무 ${fixes.join(', ')} 끝나면 다시 리뷰해요` });
  logEvent(who, 'say', `🔁 ${round}차 리뷰: 고칠 점 ${must.length}개를 담당자에게 돌려보냈어요 → 끝나면 ${again.id} 로 다시 볼게요`, { task: task.id });
  for (const id of fixes) launchWorker([id]);
}

// ---------- 🗺️ 정찰 → 실행 (컨텍스트 가지치기) ----------
// 에이전트는 매 단계 그때까지 읽은 것 전부를 다시 읽는다. 그래서 탐색(큰 읽기)과 실행(수정)을 다른 세션으로 나눈다:
//   ① 정찰병(config.scoutAgent, 기본 콩이 = Haiku · 추론 낮음)이 코드 지도·검색으로 관련 파일·줄 범위만 추려 '작업 지도'(짧은 JSON)를 만든다
//   ② 정찰 세션은 버린다 → 큰 읽기가 실행 세션으로 넘어가지 않는다
//   ③ 실행 직원은 작업 지도에서 시작해 필요한 줄만 열어 고친다
// 지난 세션을 이어갈 때(이미 맥락이 있음)·리뷰·읽기 전용·정찰병 자신의 업무에는 하지 않는다.
// config.scout: 'auto'(기본 — 파일이 config.scoutMinFiles(300)개 이상인 큰 프로젝트만) · true(항상) · false(끔)
const SCOUT = () => getConfig().scoutAgent || 'kongi';
function wantScout() {
  const cfg = getConfig(), sa = SCOUT();
  if (cfg.scout === false || !project || RO || task.scout || task.reviewFix || who === sa || !ROSTER[sa]) return false;
  if (reusableSession()) return false;
  try { if (exhaustedEngines(0)[engineKey(ROSTER[sa].engine)]) return false; } catch {}
  // 기본 'auto': 큰 프로젝트에서만. 실측(파일 50개 저장소): 정찰 세션 하나를 더 띄우는 고정비가 아끼는 양보다 커서 손해였다
  if (cfg.scout === true) return true;
  try { return buildMap(cwd, project.id).files.length >= Number(cfg.scoutMinFiles || 300); } catch { return false; }
}
async function scout() {
  const sa = SCOUT(), out = path.join(LOGS, `${task.id}.scout.json`);
  setMe({ status: 'thinking', message: `🗺️ ${nameOf(sa)}가 관련 코드 찾는 중…` });
  logEvent(who, 'say', `🗺️ ${nameOf(sa)}에게 관련 코드 위치를 먼저 찾아 달라고 했어요`, { task: task.id, to: sa });
  try { fs.rmSync(out, { force: true }); } catch {}
  const log = fs.openSync(path.join(LOGS, `${task.id}.scout.log`), 'a');
  const text = await new Promise((resolve) => {
    const child = spawn(process.execPath, ['--no-warnings', path.join(ROOT, 'tools', 'worker.mjs'), task.id, '--as', sa, '--scout', '1', '--out', out],
      { cwd: ROOT, stdio: ['ignore', log, log], windowsHide: true, env: process.env });
    const timer = setTimeout(() => { try { child.kill(); } catch {} }, Number(getConfig().scoutTimeoutMin || 6) * 60000);
    child.on('close', () => { clearTimeout(timer); let t = ''; try { t = fs.readFileSync(out, 'utf8'); } catch {} resolve(t); });
  });
  const j = asJson(text);
  if (!j || !Array.isArray(j.files)) { logEvent(who, 'say', '정찰 결과가 없어서 직접 찾아볼게요', { task: task.id }); return null; }
  const map = { by: sa, at: new Date().toISOString(),
    files: j.files.filter((f) => f?.path).slice(0, 12).map((f) => ({ path: String(f.path), lines: String(f.lines || ''), why: String(f.why || '').slice(0, 200) })),
    facts: (j.facts || []).map(String).slice(0, 6), plan: (j.plan || []).map(String).slice(0, 6), unsure: (j.unsure || []).map(String).slice(0, 4) };
  updateTask(task.id, { scout: map });
  task.scout = map;
  logEvent(who, 'say', `🗺️ 작업 지도 받았어요 — 파일 ${map.files.length}개: ${map.files.slice(0, 4).map((f) => path.basename(f.path)).join(', ')}`, { task: task.id });
  return map;
}
function scoutText() {
  const m = task.scout; if (!m?.files?.length) return '';
  return `
🗺️ 작업 지도 — 정찰병(${nameOf(m.by)})이 미리 찾아 둔 관련 위치야. 여기서 시작하고, 지도 밖은 꼭 필요할 때만 code_find·code_map 으로 찾아 (통째로 읽지 마):
${m.files.map((f) => `- ${f.path}${f.lines ? ` (${f.lines}줄)` : ''}: ${f.why}`).join('\n')}${m.facts.length ? `\n알아 둘 것:\n${m.facts.map((x) => `- ${x}`).join('\n')}` : ''}${m.plan.length ? `\n제안 순서:\n${m.plan.map((x, i) => `${i + 1}. ${x}`).join('\n')}` : ''}${m.unsure.length ? `\n정찰병이 확인 못 한 것 (직접 확인해):\n${m.unsure.map((x) => `- ${x}`).join('\n')}` : ''}
`;
}
// 정찰병 쪽 (worker.mjs <업무> --as <정찰병> --scout 1 --out <파일>) — 읽기 전용, 짧게
async function scoutJob() {
  const owner = task.assignee;
  let mapTxt = ''; try { mapTxt = mapText(buildMap(cwd, project?.id), { query: `${task.title} ${task.desc || ''}`, max: 6000 }); } catch {}
  const prompt = `너는 회사 "Good Boy"의 정찰병이야. 동료 ${nameOf(owner)}(${ROSTER[owner]?.role || ''})가 아래 업무를 바로 고칠 수 있게, 관련 코드의 위치만 찾아 '작업 지도'를 만들어. 파일은 절대 고치지 마.
${context()}

[${task.id}] ${task.title}
${task.desc && task.desc !== task.title ? short(task.desc, 2000) : ''}
${criteriaText()}
코드 지도 (경로 [줄 수] 이름@줄 — 업무와 관련된 파일이 위에):
${mapTxt}

규칙:
- 코드 지도와 code_find(정규식 검색)로 위치를 찾고, 꼭 필요한 곳만 그 줄 근처를 읽어 (통째로 읽지 마). 도구는 10번 이내로.
- 고칠 곳과, 고칠 때 같이 봐야 하는 곳(호출하는 쪽·테스트·설정)을 줄 범위로. 관련 없는 파일은 넣지 마.
- 동료가 헤매지 않게 사실만: 빌드·테스트 명령, 지켜야 할 규칙, 함정. 추측은 unsure 에.
반드시 JSON 하나만 출력 (앞뒤 글 없이):
{"files":[{"path":"프로젝트 기준 경로","lines":"120-180","why":"여기에 무엇이 있고 왜 관련 있는지 한 줄"}],"facts":["동료가 알아야 할 사실"],"plan":["고칠 순서 1~5개"],"unsure":["확인 못 한 것"]}`;
  const r = await runAny(prompt, { readOnly: true });
  logUsage(r, 'scout');
  fs.writeFileSync(flag('--out'), r.summary || '');
  process.exit(0);
}

async function work() {
  const pre = preflightLimit() || await preflightLocal();
  if (pre) { blockedReport({ summary: '', stderr: '' }, { failure: pre }); process.exit(0); }
  await takeFolder();
  updateTask(task.id, { status: 'doing', startedAt: new Date().toISOString(), feedback: task.feedback, workerPid: process.pid, worktree: WT ? WT.branch : undefined });
  setAgent(who, { status: 'working', task: task.id, message: voiceMsg(who, 'start', { title: short(task.title, 30) }) });
  logEvent(who, 'start', `${task.id} 착수${project ? ` [${project.name}]` : ''}: ${task.title}`, { task: task.id });
  if (wantScout()) { try { await scout(); } catch (e) { logEvent(who, 'say', `정찰을 못 해서 직접 찾을게요 (${short(e.message, 60)})`, { task: task.id }); } }
  setMe({ status: 'working', message: voiceMsg(who, 'start', { title: short(task.title, 30) }) });
  const before = snapshot(cwd);
  let r = await ensureReport(await runSession(workPrompt(), followPrompt(), { readOnly: RO, report: true }));
  let check = null;
  if (r.ok && !RO && project?.check) {
    check = await runCheck();
    for (let left = Number(getConfig().checkRetry ?? 1); check && !check.ok && left > 0; left--) {
      const fail = `하네스가 검증 명령 \`${check.cmd}\` 을 돌렸는데 실패했어 (exit ${check.code}). 출력 끝부분:\n${check.tail.slice(-1500)}`;
      logEvent(who, 'say', '검증이 실패해서 고쳐 볼게요!', { task: task.id });
      const again = await ensureReport(await runSession(`${workPrompt()}\n\n${fail}\n원인을 찾아 고친 뒤 다시 보고해.`,
        `[${task.id}] ${fail}\n원인을 찾아 고친 뒤 다시 보고해.\n${RULES}\n${voiceRule(who)}`, { readOnly: false, report: true }));
      if (again.ok) r = again;
      check = { ...(await runCheck()), retried: true };
    }
  }
  const { changes, diffStat } = changesSince(cwd, before);
  const merged = WT ? await mergeWorktree() : null;   // 동시 작업이면 원래 폴더에 합친다 (원래 폴더 차례를 기다렸다가)
  releaseLock();
  const files = changes.length ? `\n\n— 바뀐 파일 ${changes.length}개 —\n${changes.slice(0, 40).map((c) => `${{ added: '＋', deleted: '－', modified: '✎', reverted: '↺' }[c.kind]} ${c.file}`).join('\n')}` : '';
  if (r.ok) {
    const sr = parseReport(r.summary);
    const body = sr ? renderReport(sr) : r.summary + files;
    const rep = addReport({ from: who, title: task.title, body, task: task.id, project: task.project, changes, diffStat, structured: sr });
    if (check || r.repaired) updateReport(rep.id, { ...(check ? { check } : {}), ...(r.repaired ? { repaired: true } : {}) });
    if (merged) updateReport(rep.id, { worktree: merged, body: `${body}\n\n${merged.ok ? `🌿 동시 작업: 다른 동료와 겹쳐서 복사본(git worktree)에서 일하고, 원래 폴더에 합쳤어요 (파일 ${merged.files}개).` : `⚠️ 동시 작업 합치기 충돌: 같은 곳을 동료도 고쳐서 자동으로 못 합쳤어요. 변경은 브랜치 ${merged.branch} 에 커밋해 뒀어요 — git merge ${merged.branch} 로 직접 합치거나 이 업무를 다시 시키세요.\n${merged.error || ''}`}` });
    if (project && sr?.learned?.length) { try { const added = addProjectBrief(project.id, sr.learned, { from: who, task: task.id }); if (added) logEvent(who, 'say', `📘 프로젝트 브리핑에 ${added}개 남겼어요`, { task: task.id }); } catch {} }
    // 보고서 learned 는 공유 기억에도 (다른 프로젝트·다른 엔진의 동료도 찾을 수 있게)
    if (getConfig().memory !== false && sr?.learned?.length) for (const t of sr.learned) { try { await addMemory({ text: t, kind: 'learned', project: project?.id || null, agent: who, task: task.id }); } catch {} }
    updateTask(task.id, { status: 'review', note: sr ? sr.headline : r.summary, report: rep.id, pid: null });
    if (sr && isReviewTask()) { try { reviewLoop(sr); } catch (e) { logEvent(who, 'error', `리뷰 반영 업무를 못 만들었어요: ${e.message}`, { task: task.id }); } }
    setAgent(who, { status: 'idle', task: null, message: `${voiceMsg(who, 'report')} 📄` });
    logEvent(who, 'report', `${rep.id} 보고서 제출: ${task.title}${changes.length ? ` (파일 ${changes.length}개 변경)` : ''}`, { report: rep.id, to: 'boss', task: task.id });
  } else {
    blockedReport(r, { changes, diffStat });
  }
  try { launchReady(); } catch {}   // 이 업무를 기다리던 뒤 업무 띄우기
  process.exit(0);
}

// ---------- 연구팀: 논문 찾기(모몽가) → 읽고 정리(쿠리만쥬) → 구현 계획 회의 → 구현(하치와레)·검증(랏코) ----------
const asJson = (t) => { const s = String(t || '').replace(/```(?:json)?/g, ''); const i = s.indexOf('{'), j = s.lastIndexOf('}'); if (i < 0 || j <= i) return null; try { return JSON.parse(s.slice(i, j + 1)); } catch { return null; } };
// 다른 직원으로 잠깐 일하기 (모몽가 검색 등) — 회의 발언처럼 별도 프로세스로
function runAs(agent, kind, extra = {}) {
  return new Promise((resolve) => {
    const out = path.join(LOGS, `${task.id}.${kind}-${agent}.txt`), ctx = path.join(LOGS, `${task.id}.${kind}-ctx.json`);
    fs.writeFileSync(ctx, JSON.stringify(extra)); try { fs.rmSync(out, { force: true }); } catch {}
    const log = fs.openSync(path.join(LOGS, `${task.id}.paper.log`), 'a');
    const child = spawn(process.execPath, [path.join(ROOT, 'tools', 'worker.mjs'), task.id, '--as', agent, '--job', kind, '--ctx', ctx, '--out', out],
      { cwd: ROOT, stdio: ['ignore', log, log], windowsHide: true });
    const timer = setTimeout(() => { try { child.kill(); } catch {} }, 10 * 60 * 1000);
    child.on('close', () => { clearTimeout(timer); let t = ''; try { t = fs.readFileSync(out, 'utf8'); } catch {} resolve(t); });
  });
}

async function findPaper(p) {
  setAgent('momonga', { status: 'working', task: task.id, message: '모몽가가 논문 찾는 중! 🔍' });
  logEvent('momonga', 'start', `${task.id} 논문 찾기: ${short(p.query || p.uploadName || '', 80)}`, { task: task.id });
  let meta = null, pdfUrl = '';
  const q = parseQuery(p.query || '');
  if (p.uploadId) {
    savePdf(p.id, path.join(ATTACH, p.uploadId));
    meta = { title: p.query || p.uploadName || '올린 PDF' };
  } else if (q.kind === 'arxiv') { meta = await arxivById(q.id); pdfUrl = meta?.pdfUrl; }
  else if (q.kind === 'doi') {
    meta = await doiMeta(q.doi); pdfUrl = meta.pdfUrl;
    if (!pdfUrl) { const alt = (await arxivSearch(meta.title, 3))[0]; if (alt && alt.title.toLowerCase().slice(0, 30) === meta.title.toLowerCase().slice(0, 30)) { pdfUrl = alt.pdfUrl; meta = { ...meta, arxiv: alt.arxiv, abstract: alt.abstract }; } }
  } else if (q.kind === 'pdf') { pdfUrl = q.url; meta = { title: p.query }; }
  else {
    // 제목·주제 검색 — 후보가 여럿이면 모몽가(LLM)가 목표에 맞는 걸 고른다
    const cands = q.kind === 'search' ? await arxivSearch(q.q, 6) : [];
    if (cands.length === 1) meta = cands[0];
    else if (cands.length > 1) {
      setAgent('momonga', { message: `후보 ${cands.length}개 찾았어! 고르는 중~` });
      const picked = asJson(await runAs('momonga', 'pick', { query: q.q, goal: p.goal || '', cands: cands.map((c, i) => ({ i, title: c.title, year: c.year, authors: c.authors.slice(0, 3), abstract: c.abstract.slice(0, 600) })) }));
      const i = Number.isInteger(picked?.pick) && cands[picked.pick] ? picked.pick : 0;
      meta = { ...cands[i], pickWhy: picked?.why || '' };
      updatePaper(p.id, { candidates: cands.map((c) => ({ arxiv: c.arxiv, title: c.title, year: c.year })) });
    } else {
      // arXiv 에 없으면 모몽가가 웹에서 찾는다
      setAgent('momonga', { message: 'arXiv 엔 없어… 웹에서 찾아볼게!' });
      const found = asJson(await runAs('momonga', 'websearch', { query: p.query, goal: p.goal || '' }));
      if (found?.pdf) { pdfUrl = found.pdf; meta = { title: found.title || p.query, url: found.url || found.pdf, year: found.year || '', authors: found.authors || [] }; }
    }
    pdfUrl = pdfUrl || meta?.pdfUrl;
  }
  if (!meta) throw new Error('논문을 찾지 못했어요. arXiv 주소나 PDF 파일을 직접 주시면 바로 읽을게요.');
  if (pdfUrl) await downloadPdf(pdfUrl, p.id);
  const pdf = path.join(PAPERS_DIR, p.id, 'paper.pdf');
  if (!fs.existsSync(pdf)) throw new Error('PDF 를 받지 못했어요. PDF 파일을 직접 올려 주세요.');
  const tx = await extractText(pdf);
  const rec = updatePaper(p.id, { title: meta.title, authors: meta.authors || [], year: meta.year || '', arxiv: meta.arxiv || '', url: meta.url || pdfUrl || '',
    abstract: meta.abstract || '', pickWhy: meta.pickWhy || '', pdf: true, txt: !!tx.txt, pages: tx.pages, status: 'fetched' });
  const msg = `쿠리만쥬, "${short(rec.title, 40)}" 찾아왔어! 읽어 줘~`;
  setAgent('momonga', { status: 'idle', task: null, message: msg });
  logEvent('momonga', 'say', `${msg}${rec.pickWhy ? ` (고른 이유: ${short(rec.pickWhy, 100)})` : ''}`, { task: task.id, to: 'kurimanju' });
  return rec;
}

async function readPaper(p) {
  setAgent('kurimanju', { status: 'working', task: task.id, message: `흠… "${short(p.title, 24)}" 읽는 중이라네` });
  logEvent('kurimanju', 'start', `${task.id} 논문 독해: ${short(p.title, 80)}`, { task: task.id });
  const notes = asJson(await runAs('kurimanju', 'read', {}));
  if (!notes?.tldr) throw new Error('논문을 끝까지 정리하지 못했어요. 다시 시도해 주세요.');
  const arr = (v) => (Array.isArray(v) ? v : []);
  const md = [
    `# ${p.title}`, p.authors?.length ? `${p.authors.join(', ')}${p.year ? ` · ${p.year}` : ''}` : '', p.url || '', '',
    `## 한 줄 요약\n${notes.tldr}`, notes.problem ? `## 문제\n${notes.problem}` : '', notes.idea ? `## 핵심 아이디어\n${notes.idea}` : '',
    arr(notes.method).length ? `## 방법\n${arr(notes.method).map((x, i) => `${i + 1}. ${x}`).join('\n')}` : '',
    notes.algorithm ? `## 알고리즘 (의사코드)\n\`\`\`\n${notes.algorithm}\n\`\`\`` : '',
    arr(notes.equations).length ? `## 핵심 수식\n${arr(notes.equations).map((e) => `- **${e.name || ''}**: \`${e.formula || ''}\` — ${e.meaning || ''}`).join('\n')}` : '',
    arr(notes.hyper).length ? `## 하이퍼파라미터·설정\n${arr(notes.hyper).map((h) => `- ${h.name}: ${h.value}`).join('\n')}` : '',
    arr(notes.results).length ? `## 실험 결과 (재현 목표)\n${arr(notes.results).map((r) => `- ${r.setting || ''} · ${r.metric || ''} = ${r.value || ''}`).join('\n')}` : '',
    arr(notes.implement).length ? `## 구현 체크리스트\n${arr(notes.implement).map((x) => `- [ ] ${x}`).join('\n')}` : '',
    arr(notes.unclear).length ? `## 논문에 명확하지 않은 점\n${arr(notes.unclear).map((x) => `- ${x}`).join('\n')}` : '',
    arr(notes.glossary).length ? `## 용어\n${arr(notes.glossary).map((g) => `- **${g.term}**: ${g.meaning}`).join('\n')}` : '',
  ].filter(Boolean).join('\n\n');
  fs.writeFileSync(path.join(PAPERS_DIR, p.id, 'notes.md'), md);
  fs.writeFileSync(path.join(PAPERS_DIR, p.id, 'notes.json'), JSON.stringify(notes, null, 2));
  const rec = updatePaper(p.id, { notes, notesMd: md, status: 'read' });
  const rep = addReport({ from: 'kurimanju', title: `논문 정리: ${short(p.title, 50)}`, body: md, task: task.id, project: task.project, kind: 'paper',
    structured: { headline: notes.tldr, status: 'done', did: arr(notes.method).slice(0, 5), files: [], verify: [`company/papers/${p.id}/notes.md 에 전체 노트가 있어요`, '📚 논문 탭에서 질문할 수 있어요'],
      decide: arr(notes.unclear).slice(0, 4), next: arr(notes.implement).slice(0, 3), greeting: notes.greeting || '', closing: notes.closing || '' } });
  updatePaper(p.id, { report: rep.id });
  setAgent('kurimanju', { status: 'idle', task: null, message: '허허, 다 읽었네. 정리 올렸습니다.' });
  logEvent('kurimanju', 'report', `${rep.id} 논문 정리 제출: ${short(p.title, 60)}`, { report: rep.id, to: 'boss', task: task.id });
  return rec;
}

async function paperFlow() {
  updateTask(task.id, { status: 'doing', startedAt: new Date().toISOString(), workerPid: process.pid });
  let p = getPaper(task.paper);
  try {
    if (!p.pdf) p = await findPaper(p);
    if (!p.notes) p = await readPaper(p);
  } catch (e) {
    updatePaper(task.paper, { status: 'failed', error: e.message });
    for (const a of ['momonga', 'kurimanju']) setAgent(a, { status: 'idle', task: null });
    throw e;
  }
  // 구현까지 가는 경우 — 회의 평상에서 연구팀 + 개발팀이 구현 계획을 세운다
  if (task.project && p.implement !== false && p.goal) {
    updatePaper(p.id, { status: 'planning' });
    logEvent('kurimanju', 'say', '자, 다들 평상으로 오게. 이 논문을 어떻게 구현할지 이야기해 보지.', { task: task.id, to: 'all' });
    return plan({ people: ['kurimanju', 'hachiware', 'rakko'] });
  }
  updateTask(task.id, { status: 'done', note: `논문 정리 완료: ${p.title}` });
  process.exit(0);
}

// 다른 직원 몫의 일 한 번 (모몽가 후보 고르기·웹 검색, 쿠리만쥬 독해)
async function job() {
  let ctx = {}; try { ctx = JSON.parse(fs.readFileSync(flag('--ctx'), 'utf8')); } catch {}
  const kind = flag('--job'); const p = getPaper(task.paper);
  const voice = `말투: ${VOICE[who]?.guide || ''} (말투는 why·greeting·closing 같은 글에만. JSON 키와 값의 사실은 정확하게)`;
  let prompt = '';
  if (kind === 'pick') prompt = `너는 리서처 모몽가야. 사장님이 찾는 논문: "${ctx.query}"${ctx.goal ? `\n목표: ${ctx.goal}` : ''}
arXiv 검색 후보:
${ctx.cands.map((c) => `[${c.i}] ${c.title} (${c.year}) — ${c.authors.join(', ')}\n${c.abstract}`).join('\n\n')}
사장님이 찾는 바로 그 논문(또는 목표에 가장 맞는 논문)을 하나 골라. 필요하면 웹 검색으로 확인해도 돼.
JSON 하나만 출력: {"pick": 번호, "why": "고른 이유 한두 문장"}
${voice}`;
  if (kind === 'websearch') prompt = `너는 리서처 모몽가야. 웹 검색으로 이 논문의 PDF 를 찾아: "${ctx.query}"${ctx.goal ? `\n(목표: ${ctx.goal})` : ''}
공개된 PDF 직접 주소(.pdf 또는 arxiv.org/pdf/…)를 찾아야 해. 불법 사본 사이트는 쓰지 마.
JSON 하나만 출력: {"title":"정확한 제목","authors":["…"],"year":"…","url":"논문 페이지","pdf":"PDF 직접 주소 (못 찾으면 빈 문자열)"}
${voice}`;
  if (kind === 'read') prompt = `너는 논문 독해 담당 쿠리만쥬야. 이 논문을 처음부터 끝까지 읽고, 개발자가 바로 구현할 수 있게 정리해.
논문: ${p.title} ${p.year ? `(${p.year})` : ''}
PDF: ${path.join(PAPERS_DIR, p.id, 'paper.pdf')}${p.pages ? ` (${p.pages}쪽)` : ''}
${p.txt ? `본문 텍스트: ${path.join(PAPERS_DIR, p.id, 'paper.txt')} (PDF 가 길면 쪽 범위를 나눠 읽거나 이 텍스트를 함께 봐)` : ''}
${p.goal ? `사장님 목표: ${p.goal}` : ''}${project ? `\n구현할 프로젝트: ${project.name} (${cwd}) — 필요하면 구조를 짧게 훑어봐(수정 금지)` : ''}
한국어로 정리하고, 논문에 없는 내용을 지어내지 마. 숫자·수식·하이퍼파라미터는 논문 그대로.
JSON 하나만 출력:
{"tldr":"한 줄 요약","problem":"푸는 문제","idea":"핵심 아이디어 (쉽게)","method":["방법 단계 3~8개"],
 "algorithm":"핵심 알고리즘 의사코드 (여러 줄)","equations":[{"name":"","formula":"","meaning":""}],
 "hyper":[{"name":"","value":""}],"results":[{"setting":"","metric":"","value":""}],
 "implement":["구현 체크리스트 4~10개 (${project ? '이 프로젝트 기준' : '일반'})"],"unclear":["논문에서 모호하거나 직접 정해야 할 것"],
 "glossary":[{"term":"","meaning":""}],"greeting":"말투 첫인사","closing":"말투 한마디"}
${voice}`;
  const r = await runAny(prompt, { readOnly: true });
  logUsage(r, 'paper');
  fs.writeFileSync(flag('--out'), r.summary || '');
  process.exit(0);
}

// 논문에 대한 사장님 질문 — 쿠리만쥬가 PDF 와 노트를 보고 답한다
async function paperAsk() {
  const pid = flag('--paper-ask'); const p = getPaper(pid);
  if (!p) process.exit(1);
  const q = [...(p.thread || [])].reverse().find((m) => m.from === 'boss')?.text || '';
  setAgent(who, { status: 'thinking', task: task.id, message: '흠, 좋은 질문이로군…' });
  const prompt = `너는 논문 독해 담당 쿠리만쥬야. 사장님이 이 논문에 대해 물었어.
논문: ${p.title}
PDF: ${path.join(PAPERS_DIR, p.id, 'paper.pdf')}${p.txt ? `\n본문 텍스트: ${path.join(PAPERS_DIR, p.id, 'paper.txt')}` : ''}
네 독해 노트:\n${(p.notesMd || p.abstract || '').slice(0, 8000)}
${(p.thread || []).length > 1 ? `지금까지 대화:\n${p.thread.slice(0, -1).map((m) => `${m.from === 'boss' ? '사장님' : nameOf(m.from)}: ${m.text}`).join('\n')}\n` : ''}
사장님 질문: ${q}
필요하면 PDF 를 다시 열어 확인하고 답해. 결론부터, 3~10줄. 논문에 근거가 있으면 어느 부분인지(절·식·표 번호) 적고, 논문에 없는 건 없다고 말해.
말투: ${VOICE.kurimanju.guide} (말투는 어미에만, 내용은 또렷하게. JSON 말고 글로)`;
  const r = await runAny(prompt, { readOnly: true });
  const text = (r.summary || '').trim() || '흠, 답을 만들지 못했네. 다시 물어봐 주시지요.';
  updatePaper(pid, { thread: [...(getPaper(pid).thread || []), { from: who, text, at: new Date().toISOString() }] });
  setAgent(who, { status: 'idle', task: null, message: '허허, 답을 드렸네.' });
  logEvent(who, 'say', `${pid} 답변: ${short(text, 200)}`, { to: 'boss', task: task.id });
  process.exit(0);
}

// ---------- 보고서에 단 사장님 질문에 답하기 (반려 없이) ----------
async function answer() {
  const rid = flag('--answer');
  const rep = getReports().find((x) => x.id === rid);
  if (!rep) process.exit(1);
  const thread = rep.thread || [];
  const q = [...thread].reverse().find((m) => m.from === 'boss')?.text || '';
  setAgent(who, { status: 'thinking', task: task.id, message: '사장님 질문… 확인하는 중!' });
  const prompt = `너는 회사 "Good Boy"의 ${R.name}(${R.role})야. ${R.brief}
${context()}

네가 사장님께 올린 보고서 [${rep.id}] "${rep.title}":
${rep.body}

${thread.length > 1 ? `지금까지 대화:\n${thread.slice(0, -1).map((m) => `${m.from === 'boss' ? '사장님' : nameOf(m.from)}: ${m.text}`).join('\n')}\n` : ''}
사장님 질문: ${q}

질문에 정확하게 답해. 필요하면 프로젝트 파일을 읽어서 확인해(파일 수정·커밋 금지).
- 결론을 첫 문장에. 3~8줄. 확인한 것과 추측을 구분해.
- 사장님이 해야 할 일이 있으면 명령어나 순서를 구체적으로.
말투: ${VOICE[who]?.guide || ''} (말투는 어미에만, 내용은 또렷하게. JSON 말고 그냥 글로)`;
  const follow = `사장님이 네 보고서 [${rep.id}]에 질문했어 (반려 아님). 이번엔 파일 수정·커밋 금지, 읽기만 해.
${thread.length > 1 ? `지금까지 대화:\n${thread.slice(0, -1).map((m) => `${m.from === 'boss' ? '사장님' : nameOf(m.from)}: ${m.text}`).join('\n')}\n` : ''}사장님 질문: ${q}
- 결론을 첫 문장에. 3~8줄. 확인한 것과 추측을 구분해.
- 사장님이 해야 할 일이 있으면 명령어나 순서를 구체적으로.
말투: ${VOICE[who]?.guide || ''} (말투는 어미에만, 내용은 또렷하게. JSON 말고 그냥 글로)`;
  const r = await runSession(prompt, follow, { readOnly: true });
  const text = (r.summary || '').trim() || '죄송해요, 답을 만들지 못했어요. 다시 물어봐 주세요.';
  updateReport(rid, { thread: [...(getReports().find((x) => x.id === rid)?.thread || []), { from: who, text, at: new Date().toISOString() }] });
  setAgent(who, { status: 'idle', task: null, message: `사장님, ${rep.id} 질문에 답했어요!` });
  logEvent(who, 'say', `${rep.id} 답변: ${short(text, 200)}`, { to: 'boss', report: rid, task: task.id });
  process.exit(0);
}

// ---------- 사장님 피드백대로 보고서만 다시 쓰기 (일은 다시 하지 않는다) ----------
async function rewrite() {
  const rid = flag('--rewrite');
  const rep = getReports().find((x) => x.id === rid);
  if (!rep) process.exit(1);
  const fb = (rep.feedbacks || []).at(-1)?.text || '';
  try {
    setAgent(who, { status: 'thinking', task: task.id, message: '보고서 다시 쓰는 중…' });
    logEvent(who, 'start', `${rid} 보고서 다시 쓰기${fb ? `: ${short(fb, 80)}` : ''}`, { task: task.id, report: rid });
    const follow = `사장님이 네 보고서 [${rid}]를 보고 피드백을 줬어. 일은 다시 하지 말고 파일도 고치지 마. 보고서만 피드백대로 다시 써 줘.
사실이 헷갈리면 파일을 읽어서 확인하고, 확인한 것과 확인 못 한 것을 구분해.
사장님 피드백: ${fb || '(내용 없음 — 더 정확하고 읽기 쉽게)'}
${RULES}
${voiceRule(who)}`;
    const full = `너는 회사 "Good Boy"의 ${R.name}(${R.role})야. ${R.brief}
${context()}

[${task.id}] ${task.title}
${task.desc && task.desc !== task.title ? task.desc : ''}

네가 이 일을 하고 올린 보고서:
${rep.body}

이 업무에서 바뀐 파일: ${(rep.changes || []).filter((c) => c.kind !== 'reverted').map((c) => c.file).join(', ') || '(없음)'}

${follow}`;
    const r = await ensureReport(await runSession(full, follow, { readOnly: true, report: true }));
    const cur = getReports().find((x) => x.id === rid) || rep;
    if (r.ok) {
      const sr = parseReport(r.summary);
      updateReport(rid, { body: sr ? renderReport(sr) : r.summary, structured: sr || null, rewriting: false, rewrittenAt: new Date().toISOString(),
        rewrites: [...(cur.rewrites || []), { at: new Date().toISOString(), feedback: fb, prevBody: cur.body }].slice(-3) });
      setAgent(who, { status: 'idle', task: null, message: `사장님, ${rid} 보고서 다시 썼어요!` });
      logEvent(who, 'report', `${rid} 보고서 다시 씀${sr ? `: ${short(sr.headline, 80)}` : ''}`, { report: rid, to: 'boss', task: task.id });
    } else {
      updateReport(rid, { rewriting: false });
      setAgent(who, { status: 'idle', task: null, message: '보고서를 다시 못 썼어요…' });
      logEvent(who, 'error', `${rid} 보고서 다시 쓰기 실패: ${short(r.stderr || r.summary, 160)}`, { report: rid, task: task.id });
    }
  } catch (e) {
    updateReport(rid, { rewriting: false });
    logEvent(who, 'error', `${rid} 보고서 다시 쓰기 실패: ${e.message}`, { report: rid, task: task.id });
  }
  process.exit(0);
}

// ---------- 동료 상담 (team_ask) — 질문받은 동료가 자기 엔진으로 짧게 답한다 ----------
// task = 묻는 사람의 업무, who = 질문받은 동료. 읽기 전용, 다시 묻기 금지(GB_CONSULT). 답은 --out 파일로 돌려준다.
async function consult() {
  const q = getMessage(flag('--consult'));
  if (!q) process.exit(1);
  const was = getAgents()[who];
  const busy = was?.status && was.status !== 'idle';
  if (!busy) setAgent(who, { status: 'thinking', task: task.id, message: `${nameOf(q.from)}의 질문… 생각 중 💭` });
  logEvent(who, 'say', `💭 ${nameOf(q.from)}의 질문에 답하는 중: ${short(q.text, 60)}`, { task: task.id, to: q.from });
  const prompt = `너는 회사 "Good Boy"의 ${R.name}(${R.role})야. ${R.brief}
${context()}

동료 ${nameOf(q.from)}(${ROSTER[q.from]?.role || ''}, ${ROSTER[q.from]?.engine || ''})가 업무 [${task.id}] "${task.title}"를 하다가 네 전문성이 필요해서 물었어.
${task.desc && task.desc !== task.title ? `그 업무 내용: ${short(task.desc, 1200)}\n` : ''}
질문: ${q.text}

필요하면 프로젝트 파일의 필요한 부분만 읽고(수정 금지 · 통째로 읽지 마), 공유 기억(memory_search)도 찾아봐.
- 결론을 첫 문장에. 그다음 근거와 구체적인 방법(파일·함수·명령)을 3~12줄로.
- 확인한 것과 추측을 구분해. 모르면 모른다고 하고, 누가 알 것 같은지 말해.
- 동료가 바로 쓸 수 있게 써. JSON 말고 글로.
말투: ${VOICE[who]?.guide || ''} (말투는 어미에만, 내용은 또렷하게)`;
  const r = await runAny(prompt, { readOnly: true });
  logUsage(r, 'consult');
  const text = (r.summary || '').trim();
  fs.writeFileSync(flag('--out'), text);
  if (!busy) setAgent(who, { status: 'idle', task: null, message: text ? `${nameOf(q.from)}한테 답해 줬어요 💡` : '답을 못 만들었어요…' });
  process.exit(0);
}

// ---------- 회의 발언 한 번 ----------
async function opinion() {
  let ctx = { participants: [], messages: [] };
  try { ctx = JSON.parse(fs.readFileSync(flag('--ctx'), 'utf8')); } catch {}
  setAgent(who, { status: 'meeting', task: task.id, message: meetRound <= 1 ? '음… 생각해 볼게요…' : '다들 의견 들어보니…' });
  const r = await runAny(meetingPrompt(meetRound, ctx), { readOnly: true });
  logUsage(r, 'meeting');
  const text = (r.summary || '').trim();
  if (text) {
    fs.writeFileSync(flag('--out'), text);
    setAgent(who, { status: 'meeting', message: short(text, 90) });
    logEvent(who, 'meet', short(text, 400), { task: task.id, round: meetRound });
  } else {
    setAgent(who, { status: 'meeting', message: '(생각이 잘 안 나요…)' });
  }
  process.exit(0);
}

(flag('--scout') ? scoutJob() : flag('--consult') ? consult() : flag('--paper-ask') ? paperAsk() : flag('--job') ? job() : flag('--answer') ? answer() : flag('--rewrite') ? rewrite() : asAgent ? opinion() : paperMode ? paperFlow() : planMode ? plan() : work()).catch((e) => {
  if (asAgent) { logEvent(who, 'error', `회의 발언 실패: ${e.message}`, { task: task.id }); process.exit(1); }
  updateTask(task.id, { status: 'blocked', note: e.message, pid: null });
  setAgent(who, { status: 'idle', task: null, message: '오류가 났어요…' });
  logEvent(who, 'error', `${task.id} 오류: ${e.message}`, { task: task.id });
  process.exit(1);
});
