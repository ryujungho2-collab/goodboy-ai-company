#!/usr/bin/env node
// 스프라이트 다시 만들기: node tools/sprites/build.mjs
// gen.html 을 헤드리스 Chrome/Edge 로 열어 그림을 받고, office/office/*.webp 와 office/office-atlas.js 를 쓴다.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const OUT = path.join(ROOT, 'office', 'office');
const ATLAS = path.join(ROOT, 'office', 'office-atlas.js');

const browsers = [
  process.env.CHROME,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].filter(Boolean);
const bin = browsers.find((b) => fs.existsSync(b));
if (!bin) { console.error('Chrome/Edge 를 찾지 못했습니다 (CHROME 환경변수로 지정)'); process.exit(1); }

const html = execFileSync(bin, ['--headless=new', '--disable-gpu', '--no-first-run', `--user-data-dir=${path.join(HERE, '.chrome')}`,
  '--virtual-time-budget=10000', '--dump-dom', pathToFileURL(path.join(HERE, 'gen.html')).href], { maxBuffer: 256 * 1024 * 1024 }).toString();
const m = html.match(/<pre id="out">([\s\S]*?)<\/pre>/);
if (!m || !m[1].trim()) { console.error('생성 결과가 비었습니다'); process.exit(1); }
const data = JSON.parse(m[1].replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&'));

fs.mkdirSync(OUT, { recursive: true });
for (const [name, url] of Object.entries(data.sheets)) {
  fs.writeFileSync(path.join(OUT, `${name}.webp`), Buffer.from(url.split(',')[1], 'base64'));
}
// 의자 자리(사무실 배경과 짝)는 기존 아틀라스에서 그대로 가져온다
const old = fs.readFileSync(ATLAS, 'utf8');
const chairs = old.match(/chairs: (\[[\s\S]*?\])\s*\};/)[1];
const strides = Object.fromEntries(data.species.map((s) => [s, 5.0]));
fs.writeFileSync(ATLAS, `"use strict";
// 자동 생성(tools/sprites/build.mjs) — 손으로 고치지 말 것.
const OFFICE_SPECIES = ${JSON.stringify(data.species)};
const OFFICE_ATLAS = { cellW: 220, cellH: 280, stand: ${data.stand}, heights: ${JSON.stringify(data.heights)},
  strides: ${JSON.stringify(strides)},
  chairs: ${chairs} };
`);
console.log(`스프라이트 ${Object.keys(data.sheets).length}장 · 종 ${data.species.join(', ')} · 기준 키 ${data.stand}px`);
