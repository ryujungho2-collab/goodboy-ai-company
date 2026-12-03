#!/usr/bin/env node
// 워커를 서버·부모와 완전히 떼어서 띄우는 발사대.
// 서버가 워커를 바로 띄우면 서버를 끌 때(창 닫기·재시작) 워커도 같이 죽는다(Windows 프로세스 트리).
// 그래서 서버 → launch.mjs → worker.mjs 로 띄우고, launch.mjs 는 곧바로 끝난다 → 워커는 고아가 되어 혼자 산다.
// 사용법: node tools/launch.mjs <로그파일> <worker 인자...>
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const [log, ...args] = process.argv.slice(2);
const out = fs.openSync(log, 'a');
const worker = path.join(path.dirname(fileURLToPath(import.meta.url)), 'worker.mjs');
spawn(process.execPath, [worker, ...args], { cwd: path.dirname(path.dirname(worker)), detached: true, stdio: ['ignore', out, out], windowsHide: true }).unref();
process.exit(0);
