// 휴대폰·다른 PC 에서 사무실 열기 — config.remote=true 일 때만 이 PC 밖에서 접속을 받는다.
// 이 PC 밖에서 온 요청은 접속 키(config.remoteKey)가 있어야 한다: 처음 한 번 ?key=… 로 열면 쿠키로 기억한다.
// 이 PC 안(127.0.0.1)에서 온 요청은 지금처럼 주소(Host)만 확인한다 (DNS 리바인딩 방어).
// 같은 와이파이 주소와 Tailscale(100.x) 주소를 알려 준다 — 밖에서 쓸 땐 Tailscale 같은 VPN 을 권한다 (포트를 인터넷에 열지 말 것).
import os from 'node:os';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { getConfig, saveConfig } from './lib.mjs';

const LOOP = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
export const isLocalReq = (req) => LOOP.has(req.socket.remoteAddress);
const cookieOf = (req, name) => (String(req.headers.cookie || '').split(/;\s*/).find((c) => c.startsWith(name + '=')) || '').slice(name.length + 1);
const same = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && x.length > 0 && timingSafeEqual(x, y); };

// 요청을 받아도 되는지. 막을 땐 응답까지 보내고 false.
export function gate(req, res, url, send) {
  const cfg = getConfig(), host = String(req.headers.host || '').replace(/:\d+$/, '');
  if (isLocalReq(req)) {
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(host)) { send(res, 403, { error: 'forbidden host' }); return false; }
    return true;
  }
  if (!cfg.remote || !cfg.remoteKey) { send(res, 403, { error: '원격 접속이 꺼져 있어요' }); return false; }
  const q = url.searchParams.get('key');
  if (q && same(q, cfg.remoteKey)) {           // 처음 열 때 — 쿠키로 기억하고 주소에서 키를 지운다
    url.searchParams.delete('key');
    res.writeHead(302, { Location: url.pathname + (url.search || ''), 'Set-Cookie': `gb_key=${cfg.remoteKey}; Path=/; HttpOnly; SameSite=Strict; Max-Age=31536000` });
    res.end(); return false;
  }
  if (!same(cookieOf(req, 'gb_key'), cfg.remoteKey)) { send(res, 401, '<!doctype html><meta charset="utf-8"><title>Good Boy</title><p style="font:16px sans-serif;padding:2em">🔒 접속 키가 필요해요. 사무실 PC 화면의 QR 코드로 열어 주세요.</p>', 'text/html; charset=utf-8'); return false; }
  return true;
}
// POST 출처 확인 — 같은 주소(Host)에서 연 화면만
export function originOk(req) {
  const origin = req.headers.origin; if (!origin) return true;
  if (/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(origin)) return isLocalReq(req);
  return !isLocalReq(req) && origin === `http://${req.headers.host}`;
}

// 휴대폰으로 열 주소들 (같은 와이파이 · Tailscale)
export function addresses(port) {
  const out = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family !== 'IPv4' || a.internal) continue;
      const ts = /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(a.address) || /tailscale/i.test(name);
      if (!ts && !/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a.address)) continue;   // 공인 IP 는 알려 주지 않는다
      out.push({ label: ts ? `Tailscale (${name})` : `같은 와이파이 (${name})`, address: a.address, url: `http://${a.address}:${port}/` });
    }
  }
  return out.sort((a, b) => (a.label.startsWith('Tailscale') ? -1 : 1) - (b.label.startsWith('Tailscale') ? -1 : 1));
}
export function setRemote({ enabled, regenerate = false }) {
  const cfg = getConfig();
  const key = !cfg.remoteKey || regenerate ? randomBytes(18).toString('base64url') : cfg.remoteKey;
  saveConfig({ ...cfg, remote: !!enabled, remoteKey: key });
  return { enabled: !!enabled, key };
}
