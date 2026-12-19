// 🧬 직원 교배 — 유전 알고리즘으로 더 나은 직원을 낳는다
//
//  게놈(유전자)        brain  = 엔진·모델·추론 강도 (한 덩어리로 한쪽 부모에게서 — 섞으면 돌아가지 않는 조합이 생긴다)
//                     skills = 할 줄 아는 일(문장 단위), habits = 일하는 습관(아래 HABITS 풀), look = 생김새·색, voice = 말투
//  적합도(fitness)     성적표(승인율·검증 통과율·완료율·토큰 효율)를 라플라스 평활해서 0~100. 기록이 적으면 50 근처에 머문다.
//  선택(selection)     토너먼트 선택 — 무작위 3명 중 적합도 1등이 부모. (사장님이 부모를 직접 골라도 된다)
//  교차(crossover)     brain 은 적합도 비례로 한 부모 것, skills·habits 는 균등 교차, 말투는 상황별로 반반, 색은 섞는다.
//  변이(mutation)      습관 하나가 새로 생기거나 사라지고, 추론 강도가 한 칸 오르내리고, 색이 조금 바뀐다.
//  수습·도태           갓 태어난 직원은 아기(작게 보임). 수습 업무(기본 5건)를 마치면 적합도를 부모 평균과 비교 —
//                     넘으면 어른이 되고, 크게 못 미치면 '도태 후보'. 퇴사는 사장님이 정한다 (자동 진화를 켜면 자동).
//  창업 멤버 9명은 부모가 될 수만 있고 퇴사·변경되지 않는다. 치이카와(팀장)는 사장님과 대화하는 창이라 부모에서 뺀다.
import fs from 'node:fs';
import { ROSTER, VOICE, FOUNDERS, OFFSPRING_FILE, adoptOffspring, agentStats, agentModel, agentEffort, engineOf, EFFORTS,
  getConfig, getTasks, updateTask, logEvent, withLock, nameOf, now } from './lib.mjs';

export const HABITS = {
  tests_first: '고치기 전에 실패를 재현하는 테스트·예시부터 만든다',
  read_first: '고치기 전에 관련 코드를 끝까지 읽고 흐름을 파악한다',
  minimal_diff: '변경은 최소한으로 — 관련 없는 파일·줄은 건드리지 않는다',
  verify: '끝내기 전에 run_check 로 직접 돌려 확인한다',
  edge_cases: '경계값·빈 값·에러 경로를 따로 챙긴다',
  ask_peer: '막히면 혼자 버티지 말고 team_ask 로 동료에게 묻는다',
  memo: '새로 안 사실은 memory 에 짧게 남겨 팀이 다시 찾지 않게 한다',
  concise_report: '보고서는 결론부터, 짧고 또렷하게',
  ux_eye: '사용자 눈으로 화면·문구를 한 번 더 본다',
  sources: '주장에는 출처·근거(파일:줄, 링크)를 붙인다',
  token_saver: '큰 파일은 code_find 로 필요한 곳만 읽어 토큰을 아낀다',
  small_steps: '큰 일은 작은 단계로 나눠 단계마다 확인한다',
};
// 창업 멤버의 습관 유전자 — 지금 일하는 모습을 유전자로 옮긴 것
const FOUNDER_HABITS = {
  chiikawa: ['concise_report', 'ask_peer', 'read_first'],
  hachiware: ['tests_first', 'edge_cases', 'verify'],
  usagi: ['ux_eye', 'verify', 'small_steps'],
  shisa: ['ux_eye', 'concise_report'],
  momonga: ['sources', 'memo'],
  kurimanju: ['sources', 'read_first', 'edge_cases'],
  rakko: ['read_first', 'edge_cases', 'minimal_diff'],
  kongi: ['minimal_diff', 'token_saver', 'concise_report'],
  pago: ['token_saver', 'read_first', 'small_steps'],
};
const ID_OF = { chiikawa: 'chii', hachiware: 'hachi', usagi: 'usa', shisa: 'shi', momonga: 'momo', kurimanju: 'kuri', rakko: 'rak', kongi: 'kon', pago: 'pa' };
const MAX_HABITS = 4, MAX_SKILLS = 3;

// ---------- 설정·저장 ----------
export function settings() {
  const b = getConfig().breeding || {};
  const num = (v, d, lo, hi) => (Number.isFinite(Number(v)) ? Math.min(hi, Math.max(lo, Number(v))) : d);
  return { auto: !!b.auto, maxKids: num(b.maxKids, 3, 0, 12), mutation: num(b.mutation, 0.25, 0, 1), probation: num(b.probation, 5, 1, 50),
    every: num(b.every, 15, 1, 500), cullGap: num(b.cullGap, 8, 0, 50) };
}
const load = () => { try { const d = JSON.parse(fs.readFileSync(OFFSPRING_FILE, 'utf8')); return { kids: d.kids || [], lastDone: d.lastDone || 0 }; } catch { return { kids: [], lastDone: 0 }; } };
const save = (d) => { fs.writeFileSync(OFFSPRING_FILE + '.tmp', JSON.stringify(d, null, 2)); fs.renameSync(OFFSPRING_FILE + '.tmp', OFFSPRING_FILE); adoptOffspring(); };

// 시드가 있으면 결정적인 난수 (테스트·미리보기용)
export function rngOf(seed) {
  if (seed == null) return Math.random;
  let a = typeof seed === 'number' ? seed >>> 0 : [...String(seed)].reduce((h, c) => Math.imul(h ^ c.charCodeAt(0), 2654435761) >>> 0, 2166136261);
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const pick = (rng, arr) => arr[Math.floor(rng() * arr.length)];

// ---------- 적합도 ----------
// 각 항목은 (성공+1)/(전체+2) — 기록이 없으면 0.5. 토큰 효율은 팀 중앙값 대비 (중앙값이면 0.5, 적게 쓸수록 1에 가깝다).
export function fitness(stats = agentStats()) {
  const ins = Object.values(stats).filter((s) => s.tokTasks).map((s) => s.avgIn).sort((x, y) => x - y);
  const med = ins.length ? ins[Math.floor(ins.length / 2)] : 0;
  const out = {};
  for (const [id, s] of Object.entries(stats)) {
    const approve = (s.approved + 1) / (s.approved + s.rejected + 2);
    const check = (s.checksOk + 1) / (s.checks + 2);
    const finish = (s.done + 1) / (s.done + s.blocked + 2);
    const eff = med && s.avgIn ? med / (med + s.avgIn) : 0.5;
    const n = s.approved + s.rejected + s.checks + s.done + s.blocked;
    out[id] = { score: Math.round(100 * (0.4 * approve + 0.25 * check + 0.2 * finish + 0.15 * eff)), n, conf: Math.round((100 * n) / (n + 5)),
      parts: { approve: Math.round(approve * 100), check: Math.round(check * 100), finish: Math.round(finish * 100), eff: Math.round(eff * 100) } };
  }
  return out;
}

// ---------- 유전자 읽기 ----------
const firstSentence = (s) => (String(s || '').match(/^[^.!?…]+[.!?…]*/) || [''])[0].trim();
function skillsOf(id) {
  const r = ROSTER[id];
  if (r.skills?.length) return r.skills;
  // 창업 멤버 brief "역할. 할 일 문장들." → 첫 문장(역할 이름)을 떼고 나머지를 문장 단위로
  return String(r.brief || '').split(/(?<=[.다])\s+/).slice(1).map((x) => x.trim()).filter(Boolean).slice(0, 2);
}
export function genome(id) {
  const r = ROSTER[id]; if (!r) return null;
  const engine = r.engine === 'claude-main' ? 'claude' : r.engine;
  return { id, name: r.name, gen: r.gen || 0, engine, model: agentModel(id) || r.model || null, effort: agentEffort(id) || r.effort || null,
    habits: r.habits || FOUNDER_HABITS[id] || [], skills: skillsOf(id), roleCore: r.role.split(/\s*[·×]\s*/)[0],
    species: r.species, color: r.color, home: r.home || null, web: !!r.web, readOnly: !!r.readOnly,
    voice: VOICE[id] || { guide: '', msg: {} }, traits: r.born ? (VOICE[id]?.traits || []) : [firstSentence(VOICE[id]?.guide)] };
}

// ---------- 선택 ----------
export const breedable = () => Object.keys(ROSTER).filter((id) => id !== 'chiikawa');
export function tournament(fit, rng = Math.random, k = 3, exclude = []) {
  const pool = breedable().filter((id) => !exclude.includes(id));
  if (!pool.length) return null;
  const draw = Array.from({ length: Math.min(k, pool.length) }, () => pool[Math.floor(rng() * pool.length)]);
  return draw.sort((a, b) => (fit[b]?.score ?? 50) - (fit[a]?.score ?? 50))[0];
}

// ---------- 교차 + 변이 ----------
const hex = (c) => (/^#[0-9a-f]{6}$/i.test(c || '') ? [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16)) : [136, 136, 136]);
const toHex = (rgb) => '#' + rgb.map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('');
function blendName(a, b) {
  const A = Array.from(a), B = Array.from(b);
  return A.slice(0, Math.ceil(A.length / 2)).join('') + B.slice(Math.floor(B.length / 2)).join('');
}
function uniqueName(n) {
  const taken = new Set(Object.values(ROSTER).map((r) => r.name).concat(load().kids.map((k) => k.name)));
  if (!taken.has(n)) return n;
  for (const s of ['주니어', '2세', '3세', '4세', '5세']) if (!taken.has(`${n} ${s}`)) return `${n} ${s}`;
  return `${n} ${Date.now() % 1000}`;
}
function uniqueId(a, b) {
  const base = `${ID_OF[a] || a.slice(0, 4)}${ID_OF[b] || b.slice(0, 4)}`.replace(/[^a-z]/g, '').slice(0, 20) || 'kid';
  const taken = new Set([...Object.keys(ROSTER), ...load().kids.map((k) => k.id)]);
  if (!taken.has(base)) return base;
  for (const c of 'bcdefghijklmnopqrstuvwxyz') if (!taken.has(base + c)) return base + c;
  return base + Date.now().toString(36).replace(/[^a-z]/g, '');
}

// 자식 게놈 한 개 — 저장하지 않는다 (미리보기에도 쓴다)
export function crossover(aId, bId, { rng = Math.random, fit = fitness(), mutation = settings().mutation } = {}) {
  const A = genome(aId), B = genome(bId);
  if (!A || !B || aId === bId) throw new Error('서로 다른 두 직원을 골라 주세요');
  const fa = fit[aId]?.score ?? 50, fb = fit[bId]?.score ?? 50;
  const mut = [];
  // 뇌 — 적합도 비례로 한쪽
  const brainP = rng() < fa / (fa + fb) ? A : B;
  let effort = brainP.effort;
  const steps = EFFORTS[brainP.engine] || [];
  if (steps.length && effort && rng() < mutation) {
    const i = steps.indexOf(effort), j = Math.max(0, Math.min(steps.length - 2, i + (rng() < 0.5 ? -1 : 1)));   // 맨 위(max/ultra)로는 안 튄다
    if (steps[j] !== effort) { mut.push(`추론 강도 ${effort} → ${steps[j]}`); effort = steps[j]; }
  }
  // 습관 — 두 부모 습관의 합집합에서 하나씩 동전 던지기, 최소 2개
  const union = [...new Set([...A.habits, ...B.habits])].filter((h) => HABITS[h]);
  let habits = union.filter(() => rng() < 0.5);
  for (const h of union) if (habits.length < 2 && !habits.includes(h)) habits.push(h);
  if (rng() < mutation) {
    const fresh = Object.keys(HABITS).filter((h) => !habits.includes(h));
    if (fresh.length) { const h = pick(rng, fresh); habits.push(h); mut.push(`새 습관: ${HABITS[h]}`); }
  }
  if (habits.length > 2 && rng() < mutation / 2) { const h = habits.splice(Math.floor(rng() * habits.length), 1)[0]; mut.push(`습관 잃음: ${HABITS[h]}`); }
  habits = habits.slice(0, MAX_HABITS);
  // 할 줄 아는 일 — 양쪽에서 문장을 하나 이상씩
  const skills = [...new Set([A.skills[0], B.skills[0], pick(rng, [...A.skills.slice(1), ...B.skills.slice(1), A.skills[0]])].filter(Boolean))].slice(0, MAX_SKILLS);
  // 생김새 — 한쪽 종, 색은 섞고 가끔 변이
  const look = rng() < 0.5 ? A : B;
  let rgb = hex(A.color).map((v, i) => (v + hex(B.color)[i]) / 2);
  if (rng() < mutation) { rgb = rgb.map((v) => v + (rng() - 0.5) * 70); mut.push('털 색이 조금 다르게 태어남'); }
  // 말투 — 상황별 대사는 반반, 성격은 양쪽에서 하나씩
  const keys = [...new Set([...Object.keys(A.voice.msg || {}), ...Object.keys(B.voice.msg || {})])];
  const msg = Object.fromEntries(keys.map((k) => [k, (rng() < 0.5 ? A : B).voice.msg?.[k] || A.voice.msg?.[k] || B.voice.msg?.[k] || '']));
  const traits = [pick(rng, A.traits.filter(Boolean)) || '', pick(rng, B.traits.filter(Boolean)) || ''].filter(Boolean);
  const name = uniqueName(blendName(A.name, B.name));
  const role = A.roleCore === B.roleCore ? A.roleCore : `${A.roleCore}×${B.roleCore}`;
  const habitText = habits.map((h) => HABITS[h]).join(' / ');
  const gen = Math.max(A.gen, B.gen) + 1;
  return {
    id: uniqueId(aId, bId), name, gen, parents: [aId, bId], parentFit: Math.round((fa + fb) / 2),
    engine: brainP.engine, model: brainP.model, effort, brainFrom: brainP.name,
    species: look.species, home: look.home, color: toHex(rgb), role,
    skills, habits, web: A.web || B.web, readOnly: A.readOnly && B.readOnly,
    brief: `${role} (${A.name}×${B.name}의 ${gen}세대 아이). ${skills.join(' ')} 일하는 습관: ${habitText}.`,
    voice: { guide: `${A.name}와 ${B.name}를 반반 닮은 말투. ${traits.join(' 그러면서도 ')} 사장님께는 존댓말.`, traits, msg },
    subs: [aId, bId].filter((x) => !ROSTER[x]?.readOnly), mutations: mut,
  };
}

// ---------- 낳기·퇴사 ----------
export function breed({ a = null, b = null, seed = null, by = 'boss' } = {}) {
  const cfg = settings(), rng = rngOf(seed), fit = fitness();
  for (const x of [a, b]) if (x && (!ROSTER[x] || x === 'chiikawa')) throw new Error(`부모가 될 수 없어요: ${x}`);
  const pa = a || tournament(fit, rng, 3, [b].filter(Boolean));
  const pb = b || tournament(fit, rng, 3, [pa]);
  if (!pa || !pb || pa === pb) throw new Error('부모 둘을 고를 수 없어요');
  const kid = withLock(() => {
    const d = load();
    if (d.kids.filter((k) => !k.retired).length >= cfg.maxKids) throw new Error(`아기 직원은 ${cfg.maxKids}명까지예요 — 먼저 한 명을 독립시키거나 config.breeding.maxKids 를 올려 주세요`);
    const k = { ...crossover(pa, pb, { rng, fit, mutation: cfg.mutation }), born: now(), by };
    d.kids.push(k); d.lastDone = doneCount();
    save(d);
    return k;
  });
  logEvent(kid.id, 'say', `응애… ${nameOf(pa)}×${nameOf(pb)}의 ${kid.gen}세대 ${kid.name} 태어났어요! (뇌: ${kid.brainFrom} · 습관 ${kid.habits.length}개${kid.mutations.length ? ` · 변이 ${kid.mutations.length}` : ''})`, { kind: 'birth' });
  return kid;
}
export function retire(id, why = '사장님 결정') {
  if (FOUNDERS.includes(id)) throw new Error('창업 멤버는 퇴사시킬 수 없어요');
  const k0 = load().kids.find((x) => x.id === id && !x.retired);
  if (!k0) throw new Error('그런 아기 직원이 없어요');
  const busy = getTasks().filter((t) => t.assignee === id && ['doing', 'working', 'thinking', 'planning', 'meeting'].includes(t.status));
  if (busy.length) throw new Error(`${k0.name}는 지금 일하는 중이에요 (${busy.map((t) => t.id).join(', ')})`);
  for (const t of getTasks()) if (t.assignee === id && t.status === 'todo') updateTask(t.id, { assignee: k0.subs?.[0] || k0.parents[0] });
  const k = withLock(() => {
    const d = load(), x = d.kids.find((y) => y.id === id);
    Object.assign(x, { retired: true, retiredAt: now(), why });
    save(d);
    return x;
  });
  logEvent(k.parents[0], 'say', `${k.name}… 독립해서 떠났어요 (${why})`, { kind: 'retire' });
  return k;
}

// ---------- 수습 평가 · 상태 ----------
const doneCount = () => getTasks().filter((t) => t.status === 'done').length;
export function stageOf(k, stats = agentStats(), fit = fitness(stats)) {
  if (k.retired) return 'retired';
  const s = stats[k.id] || {}, cfg = settings();
  if ((s.done || 0) + (s.blocked || 0) < cfg.probation) return 'baby';
  return (fit[k.id]?.score ?? 50) + cfg.cullGap < k.parentFit ? 'cull' : 'adult';
}
export function status() {
  const stats = agentStats(), fit = fitness(stats), d = load(), cfg = settings();
  const pool = breedable().map((id) => ({ id, name: nameOf(id), color: ROSTER[id].color, species: ROSTER[id].species, gen: ROSTER[id].gen || 0, founder: FOUNDERS.includes(id),
    ...fit[id], habits: (ROSTER[id].habits || FOUNDER_HABITS[id] || []).map((h) => HABITS[h]), engine: genome(id).engine }))
    .sort((x, y) => y.score - x.score || y.n - x.n);
  const kids = d.kids.map((k) => ({ ...k, stage: stageOf(k, stats, fit), fitness: fit[k.id] || null, progress: (stats[k.id]?.done || 0) + (stats[k.id]?.blocked || 0),
    habitText: k.habits.map((h) => HABITS[h]), parentNames: k.parents.map(nameOf) }));
  return { settings: cfg, pool, kids, living: kids.filter((k) => !k.retired).length, habits: HABITS, sinceBirth: doneCount() - d.lastDone };
}
export const isBaby = (id) => { const k = load().kids.find((x) => x.id === id); return !!k && stageOf(k) === 'baby'; };

// ---------- 자동 진화 (config.breeding.auto) ----------
// 서버가 몇 분마다 부른다: ① 수습을 마쳤는데 부모보다 크게 못한 아기는 독립(퇴사) ② 회사 전체로 업무가 every 건 끝날 때마다 토너먼트로 한 명 낳는다.
export function evolve() {
  const cfg = settings(); if (!cfg.auto) return { born: null, retired: [] };
  const stats = agentStats(), fit = fitness(stats), d = load(), retired = [];
  for (const k of d.kids) if (stageOf(k, stats, fit) === 'cull') { try { retired.push(retire(k.id, `수습 평가 ${fit[k.id]?.score}점 < 부모 평균 ${k.parentFit}점`).id); } catch {} }
  let born = null;
  if (doneCount() - d.lastDone >= cfg.every) { try { born = breed({ by: 'auto' }); } catch {} }
  return { born, retired };
}
// 아직 수습 중(아기)인 직원 — 사무실에서 작게 그린다
export function babies() {
  const d = load(); if (!d.kids.some((k) => !k.retired)) return new Set();
  const stats = agentStats(), fit = fitness(stats);
  return new Set(d.kids.filter((k) => stageOf(k, stats, fit) === 'baby').map((k) => k.id));
}
