#!/usr/bin/env node
// Good Boy 업무 CLI — 모든 직원(Claude·Codex)이 공통으로 쓴다.  node tools/company.mjs help
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, ROSTER, nameOf, addTask, updateTask, getTask, getTasks, setAgent, logEvent, getAgents,
         addReport, getReports } from './lib.mjs';

const [cmd, ...rest] = process.argv.slice(2);
const pos = []; const opt = {};
for (let i = 0; i < rest.length; i++) {
  if (rest[i].startsWith('--')) { const v = rest[i + 1]; opt[rest[i].slice(2)] = v === undefined || v.startsWith('--') ? true : rest[++i]; }
  else pos.push(rest[i]);
}
const by = opt.by || 'chiikawa';
const out = (x) => console.log(typeof x === 'string' ? x : JSON.stringify(x, null, 2));

const HELP = `
Good Boy 업무 명령어   (직원 id: ${Object.keys(ROSTER).join(', ')})
  team                                                       직원 명단과 지금 상태
  add "<제목>" --to <직원> [--desc "설명"] [--by <직원>]       업무 만들고 배정
  start <ID> [--by <직원>]                                    업무 착수
  done <ID> [--by <직원>] [--note "결과"]                      업무 완료
  reject <ID> --note "수정 요청" [--by <직원>]                 반려 → 다시 할 일로
  block <ID> --note "사유"                                    막힘 표시
  say <보내는직원> <받는직원|all> "<말>"                        직원끼리 대화 (말풍선으로 보임)
  status <직원> <idle|thinking|working> ["메시지"]              상태 바꾸기
  report <직원> "<제목>" [--file 경로] [--body "내용"] [--task ID]   사장님께 보고서 제출
  reports [--status submitted|approved|rejected]              보고서 목록
  list [--status todo|doing|review|done|blocked] [--to 직원]   업무 목록
  show <ID>                                                  업무 상세
`;

switch (cmd) {
  case 'team': {
    const a = getAgents();
    out(Object.values(a).map((x) => `${x.id.padEnd(10)} ${x.name}  (${x.role}, ${x.engine})  [${x.status}] ${x.message || ''}`).join('\n')); break;
  }
  case 'add': {
    const t = addTask({ title: pos[0], desc: opt.desc || '', to: opt.to || 'chiikawa', from: by });
    if (t.assignee !== by) {
      logEvent(by, 'assign', `${t.id} "${t.title}" → ${nameOf(t.assignee)}에게 부탁`, { task: t.id, to: t.assignee });
      setAgent(by, { message: `${nameOf(t.assignee)}, ${t.title} 부탁해!` });
    } else logEvent(by, 'task', `${t.id} "${t.title}" 업무 등록`, { task: t.id });
    out(t); break;
  }
  case 'start': {
    const t = updateTask(pos[0], { status: 'doing', assignee: by, startedAt: new Date().toISOString() });
    setAgent(by, { status: 'working', task: t.id, message: `${t.title} 하는 중…` });
    logEvent(by, 'start', `${t.id} 착수: ${t.title}`, { task: t.id });
    out(t); break;
  }
  case 'done': {
    const t = updateTask(pos[0], { status: 'done', note: opt.note || getTask(pos[0])?.note || '', doneAt: new Date().toISOString() });
    if (getAgents()[by]?.task === t.id) setAgent(by, { status: 'idle', task: null, message: `${t.id} 끝!` });
    logEvent(by, 'done', `${t.id} 완료${opt.note ? ': ' + opt.note : ''}`, { task: t.id });
    out(t); break;
  }
  case 'reject': {
    const t = updateTask(pos[0], { status: 'todo', feedback: opt.note || '' });
    logEvent(by, 'reject', `${t.id} 다시 부탁해: ${opt.note || ''}`, { task: t.id, to: t.assignee });
    out(t); break;
  }
  case 'block': {
    const t = updateTask(pos[0], { status: 'blocked', note: opt.note || '' });
    logEvent(by, 'block', `${t.id} 막힘: ${opt.note || ''}`, { task: t.id });
    out(t); break;
  }
  case 'say': {
    const [from, to, ...msg] = pos; const text = msg.join(' ');
    setAgent(from, { message: to === 'all' ? text : `@${nameOf(to)} ${text}` });
    out(logEvent(from, 'say', text, { to })); break;
  }
  case 'status': {
    const [agent, status, ...msg] = pos;
    out(setAgent(agent, { status, message: msg.join(' ') || undefined }));
    if (msg.length) logEvent(agent, 'status', msg.join(' '));
    break;
  }
  case 'log': {   // 옛 명령 호환
    const [agent, ...msg] = pos;
    setAgent(agent, { message: msg.join(' ') });
    out(logEvent(agent, 'say', msg.join(' '))); break;
  }
  case 'report': {
    const [from, title] = pos;
    let body = opt.body || '';
    if (opt.file) {
      const abs = path.resolve(ROOT, opt.file);
      try { if (!body) body = fs.readFileSync(abs, 'utf8'); } catch { console.error(`파일을 못 읽음: ${abs}`); process.exit(1); }
    }
    const r = addReport({ from, title, body, file: opt.file ? path.relative(ROOT, path.resolve(ROOT, opt.file)) : '', task: opt.task || '' });
    if (opt.task) { try { updateTask(opt.task, { status: 'review', report: r.id }); } catch {} }
    setAgent(from, { message: `사장님! 보고서 올렸어요 📄` });
    logEvent(from, 'report', `${r.id} 보고서 제출: ${title}`, { report: r.id, to: 'boss', task: opt.task || undefined });
    out(r); break;
  }
  case 'reports': {
    let rs = getReports(); if (opt.status) rs = rs.filter((r) => r.status === opt.status);
    out(rs.map((r) => `${r.id} [${r.status.padEnd(9)}] ${nameOf(r.from)}: ${r.title}${r.comment ? '  ← 사장님: ' + r.comment : ''}`).join('\n') || '(보고서 없음)'); break;
  }
  case 'list': {
    let ts = getTasks();
    if (opt.status) ts = ts.filter((t) => t.status === opt.status);
    if (opt.to) ts = ts.filter((t) => t.assignee === opt.to);
    out(ts.map((t) => `${t.id}  [${t.status.padEnd(7)}] (${nameOf(t.assignee)}) ${t.title}${t.from === 'boss' ? '  ★사장님 지시' : ''}`).join('\n') || '(업무 없음)'); break;
  }
  case 'show': out(getTask(pos[0]) || '없음'); break;
  default: out(HELP);
}
