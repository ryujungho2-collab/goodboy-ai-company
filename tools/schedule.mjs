// ⏰ 반복 지시 — "평일 09:00 마다 의존성 보안 점검"처럼 요일·시각을 정해 두면 그때마다 지시를 넣는다.
// 저장: company/schedules.json. 서버가 30초마다 확인하고, 같은 분에 두 번 넣지 않는다(lastRun).
// PC·서버가 꺼져 있던 시각의 예약은 건너뛴다 (밀린 일을 한꺼번에 돌리지 않게).
import fs from 'node:fs';
import path from 'node:path';
import { DATA, ROSTER, getProject, withLock } from './lib.mjs';

const FILE = path.join(DATA, 'schedules.json');
const read = () => { try { return JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch { return []; } };
const write = (v) => { fs.mkdirSync(DATA, { recursive: true }); fs.writeFileSync(FILE, JSON.stringify(v, null, 2)); };
const pad = (n) => String(n).padStart(2, '0');
const minuteKey = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;

export const getSchedules = () => read();
export function saveSchedule({ id = null, text, to = 'chiikawa', project = null, days = [1, 2, 3, 4, 5], time = '09:00', enabled = true, meeting = false }) {
  text = String(text || '').trim();
  if (!text) throw new Error('무엇을 할지 적어 주세요');
  if (!ROSTER[to]) throw new Error('담당 직원이 없어요');
  if (project && !getProject(project)) throw new Error('프로젝트가 없어요');
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(String(time))) throw new Error('시각은 HH:MM (예: 09:00)');
  days = [...new Set((Array.isArray(days) ? days : []).map(Number).filter((d) => d >= 0 && d <= 6))].sort();
  if (!days.length) throw new Error('요일을 하나 이상 골라 주세요');
  return withLock(() => {
    const all = read();
    const cur = id ? all.find((s) => s.id === id) : null;
    const s = { ...(cur || {}), id: cur?.id || `S-${Date.now().toString(36)}`, text: text.slice(0, 2000), to, project, days, time, enabled: !!enabled, meeting: !!meeting };
    write(cur ? all.map((x) => (x.id === s.id ? s : x)) : [...all, s]);
    return s;
  });
}
export function removeSchedule(id) { return withLock(() => { const all = read(); write(all.filter((s) => s.id !== id)); return all.length; }); }
// 지금(분 단위) 돌릴 예약들 — 돌린다고 표시까지
export function dueSchedules(now = new Date()) {
  const key = minuteKey(now), hm = `${pad(now.getHours())}:${pad(now.getMinutes())}`;
  return withLock(() => {
    const all = read(), due = all.filter((s) => s.enabled && s.time === hm && s.days.includes(now.getDay()) && s.lastRun !== key);
    if (due.length) write(all.map((s) => (due.includes(s) ? { ...s, lastRun: key } : s)));
    return due;
  });
}
// 다음에 돌 시각 (화면 표시용)
export function nextRun(s, from = new Date()) {
  if (!s.enabled) return null;
  const [h, m] = s.time.split(':').map(Number);
  for (let i = 0; i < 8; i++) {
    const d = new Date(from); d.setDate(d.getDate() + i); d.setHours(h, m, 0, 0);
    if (d > from && s.days.includes(d.getDay())) return d.toISOString();
  }
  return null;
}
