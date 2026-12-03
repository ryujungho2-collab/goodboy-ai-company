#!/usr/bin/env node
// 배경 다시 만들기: node tools/sprites/bg-build.mjs
// bg-gen.html 을 헤드리스 Chrome/Edge 로 열어 office/office/floor.webp · chairs.webp 를 쓴다.
// 처음 한 번은 원래 그림을 _orig-*.webp 로 남겨 둔다 (되돌리기: 그 파일을 원래 이름으로 복사). _orig 는 화면에서 쓰지 않으니 확인 후 지워도 된다.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.resolve(HERE, '..', '..', 'office', 'office');
const bin = [process.env.CHROME, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome']
  .filter(Boolean).find((b) => fs.existsSync(b));
if (!bin) { console.error('Chrome/Edge 를 찾지 못했습니다'); process.exit(1); }

for (const n of ['floor', 'chairs']) {
  const orig = path.join(OUT, `_orig-${n}.webp`);
  if (!fs.existsSync(orig) && fs.existsSync(path.join(OUT, `${n}.webp`))) fs.copyFileSync(path.join(OUT, `${n}.webp`), orig);
}
const html = execFileSync(bin, ['--headless=new', '--disable-gpu', '--no-first-run', `--user-data-dir=${path.join(HERE, '.chrome')}`,
  '--allow-file-access-from-files', '--virtual-time-budget=15000', '--dump-dom', pathToFileURL(path.join(HERE, 'bg-gen.html')).href],
  { maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] }).toString();
const m = html.match(/<pre id="out">([\s\S]*?)<\/pre>/);
if (!m || !m[1].trim()) { console.error('생성 결과가 비었습니다'); process.exit(1); }
const data = JSON.parse(m[1].replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&'));
for (const n of ['floor', 'chairs']) fs.writeFileSync(path.join(OUT, `${n}.webp`), Buffer.from(data[n].split(',')[1], 'base64'));
console.log('배경 완료: floor.webp, chairs.webp');
