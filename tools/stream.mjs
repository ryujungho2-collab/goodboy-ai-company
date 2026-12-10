// 실시간 스트림 (SSE) — 활동 로그(events.jsonl)에 새 줄이 생기면 열려 있는 화면들에 바로 밀어 준다.
// 화면은 3초마다 묻지 않아도 즉시 바뀌고, 🖥 라이브 창에 직원의 명령·파일·생각이 흐른다.
// 파일 크기를 짧게 확인해 늘어난 부분만 읽는다 (fs.watch 는 OneDrive·Windows 에서 들쭉날쭉해서).
import fs from 'node:fs';
import path from 'node:path';
import { DATA } from './lib.mjs';

const FILE = path.join(DATA, 'events.jsonl');
const clients = new Set();
let pos = 0, rest = '', timer = null;

function tick() {
  let size = 0; try { size = fs.statSync(FILE).size; } catch { return; }
  if (size < pos) { pos = 0; rest = ''; }                      // 파일이 새로 만들어짐
  if (size === pos) return;
  const fd = fs.openSync(FILE, 'r'), buf = Buffer.alloc(Math.min(size - pos, 4e6));
  try { fs.readSync(fd, buf, 0, buf.length, pos); } finally { fs.closeSync(fd); }
  pos += buf.length;
  const text = rest + buf.toString('utf8'), lines = text.split('\n');
  rest = lines.pop();
  for (const l of lines) {
    if (!l.trim()) continue;
    let e; try { e = JSON.parse(l); } catch { continue; }
    const msg = `id: ${e.id}\nevent: ev\ndata: ${JSON.stringify(e)}\n\n`;
    for (const res of clients) { try { res.write(msg); } catch {} }
  }
}
export function handleStream(req, res) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.write('retry: 3000\n\n');
  clients.add(res);
  const ping = setInterval(() => { try { res.write(': ping\n\n'); } catch {} }, 20000);
  req.on('close', () => { clearInterval(ping); clients.delete(res); });
  if (!timer) {
    try { pos = fs.statSync(FILE).size; } catch { pos = 0; }   // 지금부터 생기는 것만
    timer = setInterval(tick, 350);
  }
}
