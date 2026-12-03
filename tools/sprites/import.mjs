#!/usr/bin/env node
// 직접 고른 그림으로 캐릭터 바꾸기: node tools/sprites/import.mjs
//   office/custom/<캐릭터id>/front.png  (필수)  — 정면 전신, 배경이 투명하거나 단색이면 자동으로 지운다
//                            back · sit · backSit · happy · phone · walk1 · walk2 (선택, 없으면 front 로 대신)
//   확장자는 png · jpg · jpeg · webp. 캐릭터 id 는 office/office-atlas.js 의 OFFICE_SPECIES (chiikawa, usagi …)
// 그림이 있는 캐릭터만 office/office/*.webp 와 office-atlas.js 의 heights 를 바꾼다.
// 되돌리기: git checkout -- office/office office/office-atlas.js   (또는 node tools/sprites/build.mjs 로 기본 그림 재생성)
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const CUSTOM = path.join(ROOT, 'office', 'custom');
const OUT = path.join(ROOT, 'office', 'office');
const ATLAS = path.join(ROOT, 'office', 'office-atlas.js');
const SLOTS = ['front', 'back', 'sit', 'backSit', 'happy', 'phone', 'walk1', 'walk2'];

const atlas = fs.readFileSync(ATLAS, 'utf8');
const SPECIES = JSON.parse(atlas.match(/OFFICE_SPECIES = (\[.*?\]);/)[1]);
const stand = Number(atlas.match(/stand: (\d+)/)[1]);
const heights = JSON.parse(atlas.match(/heights: (\{.*?\}),\n/)[1]);

const species = {};
for (const sp of fs.existsSync(CUSTOM) ? fs.readdirSync(CUSTOM) : []) {
  if (!SPECIES.includes(sp)) { console.warn(`모르는 캐릭터 폴더 건너뜀: ${sp} (가능: ${SPECIES.join(', ')})`); continue; }
  const files = {};
  for (const f of fs.readdirSync(path.join(CUSTOM, sp))) {
    const m = /^([a-zA-Z0-9]+)\.(png|jpe?g|webp)$/i.exec(f);
    const slot = m && SLOTS.find((s) => s.toLowerCase() === m[1].toLowerCase());
    if (slot) files[slot] = pathToFileURL(path.join(CUSTOM, sp, f)).href;
  }
  if (Object.keys(files).length) species[sp] = files;
}
if (!Object.keys(species).length) { console.error(`그림이 없습니다. ${CUSTOM}\\<캐릭터id>\\front.png 를 넣어 주세요.`); process.exit(1); }

const base = Object.fromEntries(SPECIES.map((s) => [s, heights[s]?.[0] || 1]));
fs.writeFileSync(path.join(HERE, 'import-manifest.js'), `const IMPORT_MANIFEST = ${JSON.stringify({ stand, base, species })};\n`);

const bin = [process.env.CHROME, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome']
  .filter(Boolean).find((b) => fs.existsSync(b));
if (!bin) { console.error('Chrome/Edge 를 찾지 못했습니다 (CHROME 환경변수로 지정)'); process.exit(1); }
const prof = path.join(HERE, '.chrome');
let html;
try {
  html = execFileSync(bin, ['--headless=new', '--disable-gpu', '--no-first-run', `--user-data-dir=${prof}`, '--allow-file-access-from-files',
    '--virtual-time-budget=30000', '--dump-dom', pathToFileURL(path.join(HERE, 'import.html')).href],
  { maxBuffer: 512 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] }).toString();
} finally { fs.rmSync(path.join(HERE, 'import-manifest.js'), { force: true }); fs.rmSync(prof, { recursive: true, force: true }); }
const m = html.match(/<pre id="out">([\s\S]*?)<\/pre>/);
if (!m || !m[1].trim()) { console.error('변환 결과가 비었습니다'); process.exit(1); }
const data = JSON.parse(m[1].replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&'));
for (const e of data.errors) console.warn('!', e);
for (const [name, url] of Object.entries(data.sheets)) fs.writeFileSync(path.join(OUT, `${name}.webp`), Buffer.from(url.split(',')[1], 'base64'));
Object.assign(heights, data.heights);
fs.writeFileSync(ATLAS, atlas.replace(/heights: \{.*?\},\n/, `heights: ${JSON.stringify(heights)},\n`));
const done = Object.keys(species).filter((sp) => data.sheets[sp]);
console.log(`바꾼 캐릭터: ${done.join(', ') || '없음'} · 시트 ${Object.keys(data.sheets).length}장. 브라우저에서 Ctrl+F5`);
for (const [sp, f] of Object.entries(species)) console.log(`  ${sp}: ${Object.keys(f).join(', ')}${f.back ? '' : '  (back 없음 → 뒷모습도 정면 그림)'}`);
