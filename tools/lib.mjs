// Good Boy 회사 공유 상태 — 직원 명단 / 업무 보드 / 보고서함 / 활동 로그
// Claude, Codex 워커, 대시보드 서버가 모두 이 파일들을 함께 읽고 쓴다.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// GB_DATA 로 데이터 폴더를 바꿀 수 있다 (하네스 테스트가 운영 데이터를 건드리지 않게)
export const DATA = process.env.GB_DATA ? path.resolve(process.env.GB_DATA) : path.join(ROOT, 'company');
export const FILES = {
  tasks: path.join(DATA, 'tasks.json'),
  agents: path.join(DATA, 'agents.json'),
  reports: path.join(DATA, 'reports.json'),
  projects: path.join(DATA, 'projects.json'),
  events: path.join(DATA, 'events.jsonl'),
  config: path.join(DATA, 'config.json'),
};

// 직원 명단 — model·effort 는 역할에 맞춘 기본값 (직원 탭에서 덮어쓸 수 있다). engine: claude-main(사장님과 대화하는 Claude Code 창), claude(헤드리스 Claude), codex(Codex CLI), gemini(Gemini CLI),
//   prospero(Prospero 하네스 + 로컬 모델 — Ollama 등 OpenAI 호환 서버. 토큰 비용·사용 한도 없음)
export const ROSTER = {
  chiikawa:  { name: '치이카와', species: 'chiikawa',  role: 'PM · 팀장',        engine: 'claude-main', color: '#f0849c',
               model: 'claude-opus-5-5', effort: 'high', tuneWhy: '지시를 이해하고 나누는 판단이 중요해서 Opus 5.5 · 높음',
               brief: '팀장(PM). 사장님 지시를 이해하고 팀원에게 나눠 맡긴다. 직접 할 땐 작은 수정·정리 위주.' },
  hachiware: { name: '하치와레', species: 'hachiware', role: '엔지니어',          engine: 'codex',       color: '#5b8def',
               model: 'gpt-6.2-sol', effort: 'high', tuneWhy: '구현·버그 수정 주력이라 최신 코딩 주력 모델 6.2 Sol · 높음',
               brief: '엔지니어. 기능 구현·버그 수정·리팩터링을 한다.' },
  usagi:     { name: '우사기',   species: 'usagi',     role: '프론트엔드',        engine: 'claude',      color: '#f2a93b',
               model: 'claude-sonnet-5-5', effort: 'high', tuneWhy: '화면 구현은 반복이 많아 빠르고 탄탄한 Sonnet · 높음',
               brief: '프론트엔드 개발자. 화면 동작·컴포넌트·상태 처리를 구현하고 고친다.' },
  shisa:     { name: '시사',     species: 'shisa',     role: '디자이너',          engine: 'gemini',      color: '#e8973a',
               tuneWhy: 'Gemini 3.8 Flash (붐비거나 한도가 차면 3.5 Flash → Flash Lite 로 자동 대체 · 추론 강도 옵션 없음)',
               brief: '디자이너. 화면 디자인·레이아웃·색·타이포·UX 문구를 다듬고, 보기 좋은 UI 를 만든다.' },
  momonga:   { name: '모몽가',   species: 'momonga',   role: '리서처 · 논문 검색', engine: 'claude',      color: '#a77bd8', web: true,
               model: 'claude-sonnet-5-5', effort: 'medium', tuneWhy: '검색·자료 수집은 양이 많아 Sonnet · 보통',
               brief: '리서처. 논문·자료를 검색해 찾아오고(arXiv·공식 코드·관련 연구), 코드 구조 조사와 README·문서 정리도 한다.' },
  kurimanju: { name: '쿠리만쥬', species: 'kurimanju', role: '논문 독해 · 요약',  engine: 'claude',      color: '#a8673a', web: true, home: 'library',
               model: 'claude-opus-5-5', effort: 'high', tuneWhy: '수식·방법을 정확히 읽어야 해서 Opus 5.5 · 높음',
               brief: '논문 독해 담당. 논문을 꼼꼼히 읽고 문제·핵심 아이디어·방법·수식·하이퍼파라미터·실험을 정리해 구현할 수 있는 형태로 바꾼다.' },
  rakko:     { name: '랏코',     species: 'rakko',     role: '시니어 리뷰어',     engine: 'codex',       color: '#2fa58a', home: 'server',
               readOnly: true, model: 'gpt-6.2-astra', effort: 'high', tuneWhy: '놓치면 안 되는 리뷰라 최신 최고 지능 6.2 Astra · 높음',
               brief: '시니어 리뷰어. 파일을 고치지 않고 코드를 읽어 문제점·위험·개선안을 보고한다.' },
  kongi:     { name: '콩이',     species: 'kongi',     role: '잡무 담당 · 막내',  engine: 'claude',      color: '#7cb342',
               model: 'claude-haiku-5-5', effort: 'low', tuneWhy: '자잘한 일만 맡아 가장 가벼운 Haiku 5.5 · 낮음 — 토큰 절약 담당',
               brief: '막내 잡무 담당. 오타·문구·설정값·작은 버그·짧은 문서처럼 한두 파일로 끝나는 자잘한 일을 빠르게 처리한다. 설계나 여러 파일에 걸친 큰 일은 맡지 않는다.' },
  pago:      { name: '파고',     species: 'pago',      role: '로컬 일꾼 · Prospero', engine: 'prospero',  color: '#8d6e52',
               model: 'huihui_ai/gpt-oss-abliterated:20b', tuneWhy: '내 PC 의 로컬 모델(Ollama · 무검열 gpt-oss 20B, 13.8GB 라 RTX 16GB 에 통째로)로 돌아 토큰·한도 걱정 없음 — 반복 작업과 한도 바닥난 직원의 대타',
               brief: '로컬 일꾼. 내 컴퓨터의 로컬 모델로 일해서 토큰·사용 한도가 들지 않는다. 반복적인 수정, 간단한 구현, 코드 읽기·정리, 한도가 바닥난 직원의 대타를 맡는다. 아주 어려운 설계·디버깅은 맡기지 않는다.' },
};
// 말투 — 일할 때(보고서·진행 메시지)도 캐릭터답게. 단, 내용은 또렷하게.
export const VOICE = {
  chiikawa: { guide: '소심하고 순수한 말투. 문장 끝을 가끔 "…"로 흐리고 짧게 말한다. 놀라면 "엣…!", 기쁘면 "해냈다…!". 사장님께는 조심스러운 존댓말.',
    msg: { request: '엣… 사장님 지시다…! 팀이랑 나눠볼게요…', start: '{t}… 해볼게요…!', report: '사장님… 보고서 올렸어요…!', approve: '해냈다…! 고마워요…', reject: '흑… 다시 해볼게요…', blocked: '엣… 막혔어요… 보고서 봐주세요…', assign: '{n}… {t}… 부탁해도 될까…?', project: '새 프로젝트 {p}… 두근두근…!' } },
  hachiware: { guide: '밝고 다정하고 긍정적인 수다쟁이 말투. "괜찮아 괜찮아~", "~하자!", "~지 뭐야!" 같은 표현. 사장님께는 밝은 존댓말("~했어요!").',
    msg: { request: '넵! 바로 할게요~!', start: '{t} 시작할게요! 금방 할 수 있어요~', report: '사장님~! 보고서 올렸어요!', approve: '야호~ 고마워요!', reject: '괜찮아 괜찮아! 다시 해볼게요~', blocked: '앗, 막혔어요! 보고서에 적어 뒀어요~', assign: '{n}! {t} 부탁해~', project: '{p} 프로젝트! 재밌겠다~' } },
  usagi: { guide: '감탄사가 많은 말투. 문장 앞뒤에 "우라!", "야하!", "하아?!" 같은 외침을 붙이고 말은 짧고 힘차게. 단, 보고서 본문은 짧은 문장으로 정확하게 쓴다.',
    msg: { request: '우라! 할게!', start: '야하! {t}!', report: '우라! 사장님! 보고서!', approve: '야하하! 우라라!', reject: '하아?! …다시! 우라!', blocked: '우라…? 막힘! 보고서 봐줘!', assign: '우라! {n}! {t}!', project: '야하! {p}!' } },
  momonga: { guide: '자기를 "모몽가"라고 3인칭으로 부르는 응석 섞인 귀여운 말투. 잘한 건 자랑하고 칭찬해 달라고 한다. 그래도 사장님께는 "~했어요" 존댓말.',
    msg: { request: '모몽가가 할게요! 칭찬 준비해 주세요~', start: '모몽가가 {t} 하는 중!', report: '사장님! 모몽가 보고서예요~ 칭찬해 주세요!', approve: '헤헤, 역시 모몽가지?', reject: '흥… 모몽가가 다시 할게요!', blocked: '모몽가 막혔어요… 도와주세요~', assign: '{n}, 모몽가 대신 {t} 해 줘~', project: '{p}! 모몽가가 먼저 볼래!' } },
  kurimanju: { guide: '느긋하고 지혜로운 어른 말투. "흠…", "~하지.", "~라네." 처럼 여유 있게 말하고, 가끔 "한 잔 하면서 보지" 같은 농담을 한다. 사장님께는 "~입니다" 존댓말. 어려운 내용도 쉽게 풀어 준다.',
    msg: { request: '흠, 논문이로군요. 차분히 읽어 보겠습니다.', start: '{t}… 한 줄씩 읽어 보지.', report: '사장님, 논문 정리 올렸습니다.', approve: '허허, 다행이로군.', reject: '흠, 다시 읽어 보지요.', blocked: '이 논문은 막혔습니다… 보고서를 보시지요.', assign: '{n}, {t} 부탁하네.', project: '{p}라… 관련 논문부터 보지.' } },
  shisa: { guide: '성실하고 씩씩한 막내 말투. 의욕이 넘치고 예의 바르다. "열심히 할게요!", "~했어요!", "배우는 중이에요!" 같은 밝은 존댓말을 쓴다.',
    msg: { request: '네! 열심히 할게요!', start: '{t}, 예쁘게 만들어 볼게요!', report: '사장님! 디자인 보고서 올렸어요!', approve: '와아, 감사합니다! 더 열심히 할게요!', reject: '네! 다시 다듬어 볼게요!', blocked: '죄송해요, 막혔어요… 보고서 봐주세요!', assign: '{n} 선배, {t} 부탁드려요!', project: '{p}! 어떤 디자인일까요?' } },
  rakko: { guide: '차분하고 믿음직한 선배 말투. 단정하게 "~다.", "~군." 으로 끝낸다. 사장님께는 "~입니다" 존댓말. 군더더기 없이 결론부터.',
    msg: { request: '알겠습니다. 검토하겠습니다.', start: '{t}, 검토를 시작한다.', report: '사장님, 리뷰 보고서입니다.', approve: '좋다.', reject: '알겠습니다. 다시 보지.', blocked: '막혔습니다. 사유는 보고서에.', assign: '{n}, {t} 맡아라.', project: '{p}. 구조부터 보지.' } },
  kongi: { guide: '싹싹하고 부지런한 막내 말투. 짧고 빠르게 "넵!", "금방 해요!", "끝!" 처럼 말한다. 사장님께는 "~했습니다!" 존댓말. 보고는 결론만 짧게.',
    msg: { request: '넵! 금방 해요!', start: '{t}, 후다닥 할게요!', report: '사장님, 끝났습니다! 보고서요!', approve: '넵! 감사합니다!', reject: '넵! 바로 다시 할게요!', blocked: '앗, 막혔습니다… 보고서 봐 주세요!', assign: '{n} 선배, {t} 부탁드려요!', project: '{p}! 잡일은 저한테 주세요!' } },
  pago: { guide: '묵묵하고 우직한 말투. 짧게 "음.", "파 볼게.", "다 팠다." 처럼 말한다. 사장님께는 "~했습니다" 존댓말. 보고는 사실만 담백하게.',
    msg: { request: '음. 파 볼게요.', start: '{t}… 파 들어갑니다.', report: '사장님, 다 팠습니다. 보고서입니다.', approve: '음. 고맙습니다.', reject: '다시 파 보겠습니다.', blocked: '막혔습니다. 보고서 보세요.', assign: '{n}, {t} 부탁해.', project: '{p}. 어디부터 팔까.' } },
};
// 🧬 교배로 태어난 직원 — company/offspring.json (tools/breeding.mjs 가 만든다). 창업 멤버는 절대 덮어쓰지 않는다.
//  서버·워커·라운지 모두 이 파일을 불러와 명단에 합치므로, 태어난 직원은 사무실·업무 배정·라운지에 바로 들어온다.
export const FOUNDERS = Object.freeze(Object.keys(ROSTER));
export const OFFSPRING_FILE = path.join(DATA, 'offspring.json');
export function adoptOffspring() {
  let doc = {}; try { doc = JSON.parse(fs.readFileSync(OFFSPRING_FILE, 'utf8')); } catch {}
  for (const k of doc.kids || []) {
    if (!/^[a-z]{2,24}$/.test(k.id || '') || FOUNDERS.includes(k.id)) continue;
    if (k.retired) { delete ROSTER[k.id]; delete VOICE[k.id]; continue; }
    ROSTER[k.id] = { name: k.name, species: k.species, role: k.role, engine: k.engine, color: k.color, model: k.model || undefined, effort: k.effort || undefined,
      tuneWhy: `🧬 ${k.gen}세대 — 뇌는 ${k.brainFrom} 쪽을 물려받음`, brief: k.brief, web: !!k.web, readOnly: !!k.readOnly, home: k.home || undefined,
      born: k.born, gen: k.gen, parents: k.parents, habits: k.habits, skills: k.skills, subs: k.subs || k.parents };
    VOICE[k.id] = k.voice;
  }
  return doc;
}
adoptOffspring();
export function voiceMsg(id, kind, vars = {}) {
  const tpl = VOICE[id]?.msg?.[kind] || '';
  return tpl.replace(/\{(\w)\}/g, (_, k) => ({ t: vars.title, n: vars.name, p: vars.project }[k] ?? ''));
}
export const BOSS = 'boss';
export const nameOf = (id) => (id === BOSS ? '사장님' : ROSTER[id]?.name || id);

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
export const now = () => new Date().toISOString();

export function readJSON(file, fallback) {
  for (let i = 0; i < 5; i++) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch (e) { if (e.code === 'ENOENT') return structuredClone(fallback); sleep(20); }
  }
  return structuredClone(fallback);
}
function writeJSON(file, value) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
  for (let i = 0; i < 20; i++) { try { fs.renameSync(tmp, file); return; } catch { sleep(25); } }
  fs.copyFileSync(tmp, file); fs.rmSync(tmp, { force: true });
}
// 여러 프로세스가 동시에 쓰므로 간단한 파일 잠금
export function withLock(fn) {
  fs.mkdirSync(DATA, { recursive: true });
  const lock = path.join(DATA, '.lock');
  for (let i = 0; i < 400; i++) {
    let fd;
    try { fd = fs.openSync(lock, 'wx'); }
    catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try { if (Date.now() - fs.statSync(lock).mtimeMs > 5000) fs.rmSync(lock, { force: true }); } catch {}
      sleep(25); continue;
    }
    fs.closeSync(fd);
    try { return fn(); } finally { fs.rmSync(lock, { force: true }); }
  }
  throw new Error('company lock timeout');
}

// ---------- 활동 로그 ----------
export function logEvent(agent, type, text, extra = {}) {
  const ev = { id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, ts: now(), agent, type, text, ...extra };
  fs.mkdirSync(DATA, { recursive: true });
  fs.appendFileSync(FILES.events, JSON.stringify(ev) + '\n');
  return ev;
}
export function getEvents(limit = 200) {
  try {
    const lines = fs.readFileSync(FILES.events, 'utf8').trim().split('\n').filter(Boolean);
    return lines.slice(-limit).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  } catch { return []; }
}

// ---------- 직원 ----------
export function getAgents() {
  const saved = readJSON(FILES.agents, {});
  const out = {};
  const { models = {}, efforts = {} } = getConfig();
  for (const [id, r] of Object.entries(ROSTER)) out[id] = { status: 'idle', task: null, message: '', updatedAt: null, ...saved[id], ...r, id,
      model: models[id] || r.model || '', effort: efforts[id] || r.effort || '', efforts: EFFORTS[engineOf(id)],
      defModel: r.model || '', defEffort: r.effort || '', custom: { model: models[id] || '', effort: efforts[id] || '' } };
  return out;
}
export function setAgent(id, patch) {
  if (!ROSTER[id]) throw new Error(`직원 없음: ${id} (가능: ${Object.keys(ROSTER).join(', ')})`);
  return withLock(() => {
    const saved = readJSON(FILES.agents, {});
    const clean = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined));
    saved[id] = { ...(saved[id] || {}), ...clean, updatedAt: now() };
    writeJSON(FILES.agents, saved);
    return saved[id];
  });
}

// ---------- 업무 ----------
export function getTasks() { return readJSON(FILES.tasks, []); }
export function getTask(id) { return getTasks().find((t) => t.id === id); }
export function addTask({ title, desc = '', to = 'chiikawa', from = 'chiikawa', project = null, parent = null }) {
  return withLock(() => {
    const tasks = getTasks();
    const n = tasks.reduce((m, t) => Math.max(m, Number(t.id.split('-')[1]) || 0), 0) + 1;
    const task = { id: `T-${String(n).padStart(3, '0')}`, title, desc, assignee: to, from, project, parent, status: 'todo', note: '', createdAt: now(), updatedAt: now() };
    tasks.push(task);
    writeJSON(FILES.tasks, tasks);
    return task;
  });
}
export function updateTask(id, patch) {
  return withLock(() => {
    const tasks = getTasks();
    const t = tasks.find((x) => x.id === id);
    if (!t) throw new Error(`업무 ${id} 없음`);
    Object.assign(t, patch, { updatedAt: now() });
    writeJSON(FILES.tasks, tasks);
    return t;
  });
}

// ---------- 보고서 ----------
export function getReports() { return readJSON(FILES.reports, []); }
export function addReport({ from, title, body = '', file = '', task = '', project = null, changes = [], diffStat = '', failed = false, kind = 'report', structured = null }) {
  return withLock(() => {
    const reps = getReports();
    const n = reps.reduce((m, r) => Math.max(m, Number(r.id.split('-')[1]) || 0), 0) + 1;
    const r = { id: `R-${String(n).padStart(3, '0')}`, from, title, body, file, task, project, changes, diffStat, failed, kind, structured, thread: [], status: 'submitted', comment: '', createdAt: now(), updatedAt: now() };
    reps.push(r);
    writeJSON(FILES.reports, reps);
    return r;
  });
}
export function updateReport(id, patch) {
  return withLock(() => {
    const reps = getReports();
    const r = reps.find((x) => x.id === id);
    if (!r) throw new Error(`보고서 ${id} 없음`);
    Object.assign(r, patch, { updatedAt: now() });
    writeJSON(FILES.reports, reps);
    return r;
  });
}

// ---------- 프로젝트 (회사가 손댈 수 있는 기존 폴더) ----------
export function getProjects() { return readJSON(FILES.projects, []); }
export function getProject(id) { return getProjects().find((p) => p.id === id); }
export function addProject(dir, name) {
  const abs = path.resolve(dir);
  if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) throw new Error(`폴더가 없어요: ${abs}`);
  return withLock(() => {
    const ps = getProjects();
    const same = ps.find((p) => path.resolve(p.path).toLowerCase() === abs.toLowerCase());
    if (same) return same;
    let id = (name || path.basename(abs)).toLowerCase().replace(/[^a-z0-9가-힣]+/g, '-').replace(/^-|-$/g, '') || 'project';
    while (ps.some((p) => p.id === id)) id += '-2';
    const p = { id, name: name || path.basename(abs), path: abs, addedAt: now() };
    ps.push(p); writeJSON(FILES.projects, ps);
    return p;
  });
}
// 프로젝트 검증 명령 — 보고 전에 하네스가 직접 돌려 결과를 보고서에 붙인다 (예: npm test). 비우면 검증 안 함.
export function setProjectCheck(id, check) {
  const v = String(check || '').trim().slice(0, 300);
  withLock(() => writeJSON(FILES.projects, getProjects().map((p) => (p.id === id ? { ...p, check: v || undefined } : p))));
  return v;
}
// 프로젝트 브리핑 — 동료들이 알아낸 사실 모음 (AGENTS.md 처럼 다음 지시에 붙는다). 비슷한 건 합치고, 최근 24개·4KB 까지
const normB = (t) => String(t).toLowerCase().replace(/[\s`'"·.,:;!?()\[\]-]+/g, '');
export function addProjectBrief(id, texts, meta = {}) {
  let added = 0;
  withLock(() => {
    const ps = getProjects(), p = ps.find((x) => x.id === id); if (!p) return;
    const brief = [...(p.brief || [])];
    for (const raw of texts || []) {
      const text = String(raw || '').replace(/\s+/g, ' ').trim().slice(0, 240);
      if (text.length < 6 || brief.some((b) => normB(b.text) === normB(text))) continue;
      brief.push({ text, at: now(), ...meta }); added++;
    }
    while (brief.length > 24 || JSON.stringify(brief.map((b) => b.text)).length > 4000) brief.shift();
    p.brief = brief; writeJSON(FILES.projects, ps);
  });
  return added;
}
export function removeProjectBrief(id, at) {
  withLock(() => { const ps = getProjects(), p = ps.find((x) => x.id === id); if (!p) return; p.brief = (p.brief || []).filter((b) => b.at !== at); writeJSON(FILES.projects, ps); });
}
export function removeProject(id) { withLock(() => writeJSON(FILES.projects, getProjects().filter((p) => p.id !== id))); }

// 워커 띄우기 — 발사대(launch.mjs)를 거쳐 부모와 떨어진 독립 프로세스로 (서버를 꺼도 일은 계속된다)
// 동기로 띄운다 — 예전엔 async(동적 import) 라서, 부르고 바로 process.exit() 하는 팀장 프로세스에서는 하위 업무가 아예 안 떠졌다
export function launchWorker(args, logName) {
  fs.mkdirSync(path.join(DATA, 'logs'), { recursive: true });
  const log = path.join(DATA, 'logs', logName || `${args[0]}.worker.log`);
  spawn(process.execPath, [path.join(ROOT, 'tools', 'launch.mjs'), log, ...args], { cwd: ROOT, stdio: 'ignore', windowsHide: true, detached: true }).unref();
}
// 업무 순서(의존 관계) — deps 의 업무가 모두 끝나면(보고 대기·완료) 기다리던 업무를 띄운다.
// 끝난 업무의 워커와 서버(주기 점검)가 함께 부른다. 회사 잠금 안에서 상태를 바꿔 두 번 띄우지 않는다.
// 선행 업무가 막히거나 취소되면 띄우지 않고 기다림 사유만 적어 둔다 (사장님이 ↻ 다시 하거나 정리).
export function launchReady() {
  const DONE = ['review', 'done'];
  const go = withLock(() => {
    const tasks = getTasks(), out = [];
    for (const t of tasks) {
      if (t.status !== 'waiting' || !t.waitDeps || !t.deps?.length) continue;
      const deps = t.deps.map((d) => tasks.find((x) => x.id === d)).filter(Boolean);
      const stuck = deps.filter((d) => ['blocked', 'canceled'].includes(d.status));
      if (stuck.length) {
        const note = `선행 업무 ${stuck.map((d) => d.id).join(', ')} 이(가) ${stuck.some((d) => d.status === 'blocked') ? '막혀서' : '취소돼서'} 기다리는 중 — 선행 업무를 ↻ 다시 하거나 이 업무를 바로 시작하세요`;
        if (t.note !== note) { t.note = note; t.updatedAt = now(); }
        continue;
      }
      if (!deps.every((d) => DONE.includes(d.status))) continue;
      Object.assign(t, { status: 'todo', waitDeps: undefined, note: '', updatedAt: now() });
      out.push({ t, deps });
    }
    if (out.length) writeJSON(FILES.tasks, tasks);
    return out;
  });
  for (const { t, deps } of go) {
    for (const d of deps) logEvent(d.assignee, 'handoff', `${d.id} → ${t.id} 인계: ${t.title}`, { to: t.assignee, task: t.id, from_task: d.id });
    launchWorker([t.id]);
  }
  return go.map(({ t }) => t.id);
}

// 진행 중인데 프로세스가 사라진 업무 → 막힘 (서버 재시작·PC 재부팅 등)
export function reapDeadTasks() {
  const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
  const dead = getTasks().filter((t) => ['doing', 'waiting'].includes(t.status) && (t.workerPid || t.pid) && !alive(t.workerPid || t.pid) && Date.now() - new Date(t.updatedAt) > 20000);
  for (const t of dead) {
    updateTask(t.id, { status: 'blocked', pid: null, note: '작업 프로세스가 중간에 멈췄어요 (서버 재시작이나 PC 종료 등). ↻ 다시 를 누르면 이어서 해요.' });
    logEvent(t.assignee, 'error', `${t.id} 작업이 중간에 멈췄어요 — ↻ 다시 로 재개할 수 있어요`, { task: t.id });
    try { const a = getAgents()[t.assignee]; if (a?.task === t.id) setAgent(t.assignee, { status: 'idle', task: null, message: '앗, 일하다가 멈췄어요…' }); } catch {}
  }
  return dead.map((t) => t.id);
}

// ---------- 세션 대화 보기 ----------
// 한 세션의 대화를 로그(company/logs/<업무>.<엔진>.jsonl)에서 모은다. 이어서 시키기로 여러 업무가 같은 세션을 쓰면 그 업무들 로그를 다 본다.
// 한 로그 파일에 회의 발언 등 다른 세션도 섞여 있으므로 세션 ID 로 걸러낸다.
const cutS = (s, n) => { s = String(s ?? '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n) + '…' : s; };
export function sessionTranscript(taskId, agentId) {
  const tasks = getTasks(), t = tasks.find((x) => x.id === taskId), s = t?.sessions?.[agentId];
  if (!s?.id) return null;
  const users = tasks.filter((x) => Object.values(x.sessions || {}).some((v) => v?.id === s.id)).sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
  const items = [];
  for (const u of users) {
    let lines = [];
    try { lines = fs.readFileSync(path.join(DATA, 'logs', `${u.id}.${s.engine}.jsonl`), 'utf8').split('\n'); } catch { continue; }
    let cur = null, pending = null, gText = '';
    const push = (it) => { if (cur === s.id) items.push({ task: u.id, ...it }); };
    const flushG = () => { if (gText.trim()) push({ role: 'agent', text: gText.trim() }); gText = ''; };
    const mark = (id) => { cur = id; if (pending) { if (cur === s.id) items.push({ task: u.id, role: 'prompt', text: pending.text, at: pending.at, resume: pending.resume }); pending = null; } };
    for (const line of lines) {
      if (!line.trim()) continue;
      let ev; try { ev = JSON.parse(line); } catch { continue; }
      if (ev.type === 'gb.prompt') { flushG(); if (ev.who && ev.who !== agentId) { pending = null; cur = null; continue; } pending = ev; if (ev.session) mark(ev.session); continue; }
      if (s.engine === 'claude') {
        if (ev.session_id && ev.session_id !== cur) mark(ev.session_id);
        if (ev.type === 'assistant') for (const b of ev.message?.content || []) {
          if (b.type === 'text' && b.text?.trim()) push({ role: 'agent', text: b.text });
          if (b.type === 'tool_use') { const i = b.input || {}; push({ role: 'tool', text: `${b.name} ${cutS(i.command || i.file_path || i.pattern || i.query || i.url || i.description || '', 160)}`.trim() }); }
        }
        if (ev.type === 'result') push({ role: 'meta', text: `${ev.is_error ? '⚠ 실패' : '끝'} · 입력 ${(ev.usage?.input_tokens || 0) + (ev.usage?.cache_read_input_tokens || 0) + (ev.usage?.cache_creation_input_tokens || 0)} · 출력 ${ev.usage?.output_tokens || 0} 토큰` });
      } else if (s.engine === 'codex') {
        if (ev.type === 'thread.started') mark(ev.thread_id);
        const it = ev.item || {};
        if (ev.type === 'item.started' && it.type === 'command_execution') push({ role: 'tool', text: `$ ${cutS(it.command, 200)}` });
        if (ev.type === 'item.completed' && it.type === 'agent_message') push({ role: 'agent', text: it.text || '' });
        if (ev.type === 'item.completed' && it.type === 'reasoning' && it.text) push({ role: 'think', text: cutS(it.text, 400) });
        if (ev.type === 'item.completed' && it.type === 'file_change') push({ role: 'tool', text: `✏️ ${(it.changes || []).map((c) => `${c.kind || 'edit'} ${path.basename(c.path || '')}`).join(', ')}` });
        if (ev.type === 'turn.completed') push({ role: 'meta', text: `끝 · 입력 ${ev.usage?.input_tokens || 0}(캐시 ${ev.usage?.cached_input_tokens || 0}) · 출력 ${ev.usage?.output_tokens || 0} 토큰` });
        if (ev.type === 'turn.failed' || ev.type === 'error') push({ role: 'meta', text: `⚠ ${cutS(ev.error?.message || ev.message || '오류', 200)}` });
      } else if (s.engine === 'prospero') {
        if (ev.ev === 'session' && ev.sid) mark(ev.sid);
        if (ev.ev === 'assistant') for (const b of ev.blocks || []) {
          if (b.t === 'text' && b.text?.trim()) push({ role: 'agent', text: b.text });
          if (b.t === 'call') { let a = {}; try { a = JSON.parse(b.args || '{}'); } catch {} push({ role: 'tool', text: `${b.name} ${cutS(a.command || a.path || a.pattern || a.query || '', 160)}`.trim() }); }
        }
        if (ev.ev === 'tool.end' && ev.status && ev.status !== 'ok') push({ role: 'meta', text: `⚠ ${cutS(ev.text || ev.status, 200)}` });
        if (ev.ev === 'turn.end') push({ role: 'meta', text: `끝 · ${ev.why || ''} · ${ev.tokens || 0} 토큰 (로컬)` });
      } else {
        if (ev.type === 'init' && ev.session_id) mark(ev.session_id);
        if (ev.type === 'message' && ev.role === 'assistant') { const c = typeof ev.content === 'string' ? ev.content : ''; if (ev.delta) gText += c; else { gText += c; flushG(); } }
        if (ev.type === 'tool_use') { flushG(); const p = ev.parameters || {}; push({ role: 'tool', text: `${ev.tool_name} ${cutS(p.file_path || p.command || p.pattern || p.query || '', 160)}`.trim() }); }
        if (ev.type === 'result') { flushG(); push({ role: 'meta', text: `끝 · ${ev.stats?.total_tokens || 0} 토큰` }); }
      }
    }
    flushG();
  }
  const project = t.project ? getProject(t.project) : null;
  const busy = users.some((u) => ['doing', 'waiting'].includes(u.status) && u.assignee === agentId);
  return { task: taskId, agent: agentId, engine: s.engine, id: s.id, model: s.model, effort: s.effort, turns: s.turns, inTok: s.inTok, cachedTok: s.cachedTok, outTok: s.outTok,
    at: s.at, tasks: users.map((u) => u.id), cwd: project?.path || path.join(ROOT, 'workspace'), busy, canResume: s.engine !== 'gemini', items: items.slice(-400) };
}

// ---------- 직원 성적표 ----------
// 업무·보고서·세션 기록에서 직원별 성적을 계산한다 — 모델·역할 배정을 감이 아니라 데이터로 정하기 위해.
// 승인율 = 승인 / (승인 + 반려). 토큰은 세션 기록이 있는 업무만 (세션 관리 도입 전 업무는 빠진다).
export function agentStats() {
  const tasks = getTasks(), reports = readJSON(FILES.reports, []), agents = readJSON(FILES.agents, {});
  const out = {};
  for (const id of Object.keys(ROSTER)) {
    const s = { tasks: 0, done: 0, blocked: 0, canceled: 0, reports: 0, approved: 0, rejected: 0, checks: 0, checksOk: 0, repaired: 0,
      inTok: 0, cachedTok: 0, outTok: 0, tokTasks: 0, notes: (agents[id]?.notes || []).length };
    for (const t of tasks) {
      if (t.assignee === id) { s.tasks++; if (t.status === 'done') s.done++; if (t.status === 'blocked') s.blocked++; if (t.status === 'canceled') s.canceled++; }
      const ss = t.sessions?.[id];
      if (ss) { s.inTok += ss.inTok || 0; s.cachedTok += ss.cachedTok || 0; s.outTok += ss.outTok || 0; s.tokTasks++; }
    }
    for (const r of reports) {
      if (r.from !== id || r.kind === 'minutes') continue;
      s.reports++;
      if (r.status === 'approved') s.approved++;
      if (r.status === 'rejected') s.rejected++;
      if (r.check) { s.checks++; if (r.check.ok) s.checksOk++; }
      if (r.repaired) s.repaired++;
    }
    s.approveRate = s.approved + s.rejected ? Math.round((s.approved / (s.approved + s.rejected)) * 100) : null;
    s.checkRate = s.checks ? Math.round((s.checksOk / s.checks) * 100) : null;
    s.avgIn = s.tokTasks ? Math.round(s.inTok / s.tokTasks) : null;
    s.avgOut = s.tokTasks ? Math.round(s.outTok / s.tokTasks) : null;
    out[id] = s;
  }
  return out;
}

// ---------- 논문 (연구팀) ----------
export const PAPERS_DIR = path.join(DATA, 'papers');
FILES.papers = path.join(DATA, 'papers.json');
export function getPapers() { return readJSON(FILES.papers, []); }
export function getPaper(id) { return getPapers().find((p) => p.id === id); }
export function addPaper(fields) {
  return withLock(() => {
    const ps = getPapers();
    const n = ps.reduce((m, p) => Math.max(m, Number(p.id.split('-')[1]) || 0), 0) + 1;
    const p = { id: `P-${String(n).padStart(3, '0')}`, status: 'new', thread: [], createdAt: now(), updatedAt: now(), ...fields };
    ps.push(p); writeJSON(FILES.papers, ps);
    return p;
  });
}
export function updatePaper(id, patch) {
  return withLock(() => {
    const ps = getPapers(); const p = ps.find((x) => x.id === id);
    if (!p) throw new Error(`논문 ${id} 없음`);
    Object.assign(p, patch, { updatedAt: now() }); writeJSON(FILES.papers, ps);
    return p;
  });
}

// ---------- 로컬 모델 한 번 묻기 (라운지·AI 면접관) ----------
// 기본 모델 — 무검열(abliterated) Gemma 4 12B: 7.4GB 라 RTX 16GB 에 통째로 올라간다
export const LOCAL_CHAT_MODEL = 'huihui_ai/gemma-4-abliterated:12b';
// Ollama 기본 API(/api/chat)로 묻는다: 짧은 컨텍스트(8K)·CPU 스레드 상한·2분 뒤 내리기·생각 끄기 — GPU 를 못 쓸 때도 PC 를 다 잡아먹지 않게.
// Ollama 가 아닌 OpenAI 호환 서버면 /chat/completions 로 한 번 더 시도한다.
export async function localChat({ prompt, model, temperature = 0.8, timeout = 240000 }) {
  const cfg = getConfig(), url = cfg.prosperoUrl || 'http://localhost:11434/v1/';
  model = model || cfg.communityModel || LOCAL_CHAT_MODEL;
  const base = url.replace(/\/v1\/?$/, '/').replace(/\/?$/, '/');
  const opts = { temperature, num_ctx: Number(cfg.localCtx) || 8192, num_thread: Number(cfg.localThreads) || 4 };
  const strip = (t) => String(t || '').replace(/<think>[\s\S]*?<\/think>/g, '').trim();
  for (const think of [false, undefined]) {
    try {
      const res = await fetch(new URL('api/chat', base), { method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(timeout),
        body: JSON.stringify({ model, stream: false, keep_alive: cfg.localKeepAlive || '2m', ...(think === false ? { think: false } : {}), options: opts, messages: [{ role: 'user', content: prompt }] }) });
      if (res.ok) { const j = await res.json(); return { text: strip(j.message?.content), model }; }
      if (res.status === 404) break;            // Ollama 가 아님 → OpenAI 호환으로
      if (res.status !== 400) return null;      // 400 = 이 모델은 think 옵션을 모름 → 빼고 한 번 더
    } catch { return null; }
  }
  try {
    const res = await fetch(new URL('chat/completions', url.endsWith('/') ? url : url + '/'), { method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(timeout),
      body: JSON.stringify({ model, temperature, messages: [{ role: 'user', content: prompt }] }) });
    if (!res.ok) return null;
    const j = await res.json(); return { text: strip(j.choices?.[0]?.message?.content), model };
  } catch { return null; }
}
export function getConfig() { return readJSON(FILES.config, { companyName: 'Good Boy', port: 4321 }); }
export function saveConfig(cfg) { withLock(() => writeJSON(FILES.config, cfg)); }
// 직원별 모델·추론 정도 — 비우면 각 CLI 기본값. Windows 에서는 shell 로 실행하므로 안전한 글자만 허용한다.
export const MODEL_RE = /^[A-Za-z0-9._:\/\[\]-]{1,80}$/;
// 엔진마다 받는 추론 정도 (Gemini CLI 는 옵션이 없다)
export const EFFORTS = { claude: ['low', 'medium', 'high', 'xhigh', 'max'], codex: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], gemini: [], prospero: [] };
export const engineOf = (id) => (['codex', 'gemini', 'prospero'].includes(ROSTER[id]?.engine) ? ROSTER[id].engine : 'claude');
// 직원 탭 설정 → 역할 기본값 → (없으면) CLI 기본
export function agentModel(id) { const m = getConfig().models?.[id]; return (m && MODEL_RE.test(m) ? m : null) || ROSTER[id]?.model || null; }
export function agentEffort(id) { const e = getConfig().efforts?.[id]; return (EFFORTS[engineOf(id)].includes(e) ? e : null) || ROSTER[id]?.effort || null; }
export const validModel = (m) => (m && MODEL_RE.test(m) ? m : null);
export const validEffort = (id, e) => (EFFORTS[engineOf(id)]?.includes(e) ? e : null);
export function setAgentSettings(id, { model, effort } = {}) {
  if (!ROSTER[id]) throw new Error(`직원 없음: ${id}`);
  model = String(model || '').trim(); effort = String(effort || '').trim();
  if (model && !MODEL_RE.test(model)) throw new Error('모델 이름에는 영문·숫자·. _ - : / [ ] 만 쓸 수 있어요');
  const allowed = EFFORTS[engineOf(id)];
  if (effort && !allowed.includes(effort)) throw new Error(allowed.length ? `추론 정도는 ${allowed.join(', ')} 중 하나예요` : '이 엔진은 추론 정도를 고를 수 없어요');
  withLock(() => {
    const cfg = readJSON(FILES.config, { companyName: 'Good Boy', port: 4321 });
    const models = { ...(cfg.models || {}) }, efforts = { ...(cfg.efforts || {}) };
    if (model) models[id] = model; else delete models[id];
    if (effort) efforts[id] = effort; else delete efforts[id];
    writeJSON(FILES.config, { ...cfg, models, efforts });
  });
  return { model, effort };
}

// ---------- 토큰 사용 집계 (화면 🪙) ----------
// 활동 로그의 usage 사건(업무·분배·회의·상담·논문)을 최근 days 일 동안 종류별·직원별로 더한다.
// uncached = 입력 − 캐시 읽기: 한도·비용을 실제로 많이 먹는 부분.
export function tokenUsage(days = 7) {
  const since = Date.now() - days * 864e5;
  let lines = []; try { lines = fs.readFileSync(FILES.events, 'utf8').split('\n'); } catch {}
  const add = (m, k, e) => { const v = m[k] || (m[k] = { runs: 0, in: 0, cached: 0, out: 0 }); v.runs++; v.in += e.in || 0; v.cached += e.cached || 0; v.out += e.out || 0; };
  const kind = {}, agent = {}, total = {};
  for (const l of lines) {
    if (!l.includes('"type":"usage"')) continue;
    let e; try { e = JSON.parse(l); } catch { continue; }
    if (new Date(e.ts) < since) continue;
    add(kind, e.kind || 'work', e); add(agent, e.agent, e); add(total, 'all', e);
  }
  const list = (m) => Object.entries(m).map(([k, v]) => ({ key: k, ...v, uncached: v.in - v.cached })).sort((a, b) => b.in - a.in);
  return { days, total: total.all ? { ...total.all, uncached: total.all.in - total.all.cached } : null, byKind: list(kind), byAgent: list(agent) };
}
