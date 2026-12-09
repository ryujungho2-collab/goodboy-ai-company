// 휴대폰 알림 — 보고서 제출 · 막힘 · 팀장 질문 · 회의록을 바로 알려 준다.
// 서버가 활동 로그(events.jsonl)를 3초마다 보고 새 사건만 보낸다. 받을 곳은 config.notify (전부 선택):
//   ntfy     : "https://ntfy.sh/<아무도 모를 주제 이름>" — 오픈소스 푸시. 휴대폰 ntfy 앱에서 그 주제를 구독 (가입 없음)
//   discord  : 디스코드 채널 웹훅 주소
//   telegram : { token: 봇 토큰, chat: 채팅 id }
//   events   : 보낼 사건 종류 (기본 ["report", "blocked", "clarify"])
//   url      : 알림에 붙일 사무실 주소 (휴대폰에서 열 주소)
// 알림 주소·토큰은 company/config.json 에만 (Git 에 올라가지 않음).
import { getConfig, getEvents, nameOf } from './lib.mjs';

const kindOf = (e) => e.type === 'report' && /질문:/.test(e.text) ? 'clarify'
  : e.type === 'report' && /회의록/.test(e.text) ? 'minutes'
  : e.type === 'report' ? 'report'
  : e.type === 'error' && /막힘|멈췄|충돌/.test(e.text) ? 'blocked'
  : e.type === 'ask' ? 'ask' : null;
const EMOJI = { report: '📄', blocked: '⛔', clarify: '❓', minutes: '📋', ask: '💬' };

export async function sendNotify(text, n = getConfig().notify || {}) {
  const jobs = [];
  const post = (url, body, headers = {}) => fetch(url, { method: 'POST', headers, body, signal: AbortSignal.timeout(8000) }).then((r) => { if (!r.ok) throw new Error(`${new URL(url).host} HTTP ${r.status}`); });
  if (n.ntfy) jobs.push(post(n.ntfy, text, { Title: 'Good Boy', Tags: 'dog', ...(n.url ? { Click: n.url } : {}) }));
  if (n.discord) jobs.push(post(n.discord, JSON.stringify({ content: text.slice(0, 1900), username: 'Good Boy' }), { 'Content-Type': 'application/json' }));
  if (n.telegram?.token && n.telegram?.chat) jobs.push(post(`https://api.telegram.org/bot${n.telegram.token}/sendMessage`, JSON.stringify({ chat_id: n.telegram.chat, text: text.slice(0, 3900) }), { 'Content-Type': 'application/json' }));
  if (!jobs.length) throw new Error('알림 받을 곳이 없어요 (ntfy · 디스코드 · 텔레그램 중 하나를 설정하세요)');
  const res = await Promise.allSettled(jobs);
  const bad = res.filter((r) => r.status === 'rejected').map((r) => r.reason.message);
  if (bad.length === jobs.length) throw new Error(bad.join(', '));
  return { sent: jobs.length - bad.length, failed: bad };
}

// 서버에서 한 번 부르면 3초마다 새 사건을 확인한다. 시작할 때까지의 사건은 보내지 않는다.
export function startNotifier() {
  let seen = new Set(getEvents(400).map((e) => e.id));
  setInterval(async () => {
    const n = getConfig().notify;
    const evs = getEvents(200);
    const fresh = evs.filter((e) => !seen.has(e.id));
    seen = new Set(evs.map((e) => e.id));
    if (!n || n.enabled === false || !fresh.length) return;
    const want = new Set(n.events || ['report', 'blocked', 'clarify']);
    for (const e of fresh) {
      const k = kindOf(e); if (!k || !want.has(k)) continue;
      const line = `${EMOJI[k]} ${e.agent === 'boss' ? '사장님' : nameOf(e.agent)}: ${e.text}${n.url ? `\n${n.url}` : ''}`;
      try { await sendNotify(line, n); } catch {}
    }
  }, 3000);
}
