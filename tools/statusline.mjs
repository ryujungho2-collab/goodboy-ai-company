#!/usr/bin/env node
// Claude Code 상태줄 — Claude Code 가 넘겨주는 JSON 에서 사용 한도(rate_limits)를 받아
// Good Boy 회사 폴더에 저장하고, 터미널 아래쪽에 남은 한도를 한 줄로 보여 준다.
// 어떤 오류가 나도 조용히 한 줄만 출력한다.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DATA = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'company');
let raw = '';
process.stdin.on('data', (c) => (raw += c));
process.stdin.on('end', () => {
  let line = 'Good Boy';
  try {
    const j = JSON.parse(raw || '{}');
    const rl = j.rate_limits;
    if (rl && (rl.five_hour || rl.seven_day)) {
      const file = path.join(DATA, 'claude-limits.json');
      const tmp = `${file}.${process.pid}.tmp`;
      fs.mkdirSync(DATA, { recursive: true });
      fs.writeFileSync(tmp, JSON.stringify({ updatedAt: new Date().toISOString(), rate_limits: rl }));
      fs.renameSync(tmp, file);
      const left = (o) => (o ? `${Math.max(0, Math.round(100 - (o.used_percentage ?? o.utilization ?? 0)))}%` : '-');
      line = `Good Boy · Claude 남은 한도  5시간 ${left(rl.five_hour)} · 주간 ${left(rl.seven_day)}`;
    }
    if (j.model?.display_name) line += `  ·  ${j.model.display_name}`;
  } catch {}
  process.stdout.write(line);
});
