// 논문 도구 — arXiv 검색·서지 정보·PDF 내려받기·텍스트 추출 (외부 패키지 없음, 텍스트 추출만 python pypdf 가 있으면 사용)
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { PAPERS_DIR } from './lib.mjs';

const UA = { 'User-Agent': 'GoodBoy-ResearchTeam/1.0 (local research assistant)' };
const unxml = (s) => String(s || '').replace(/<!\[CDATA\[|\]\]>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();

// 입력이 무엇인지: arXiv 번호/주소, DOI, PDF 주소, 그 밖엔 제목·주제
export function parseQuery(q) {
  const s = String(q || '').trim();
  const ax = s.match(/(?:arxiv\.org\/(?:abs|pdf)\/|arxiv:\s*)?(\d{4}\.\d{4,5})(v\d+)?/i);
  if (ax && (/arxiv/i.test(s) || /^\d{4}\.\d{4,5}(v\d+)?$/.test(s))) return { kind: 'arxiv', id: ax[1] + (ax[2] || '') };
  const doi = s.match(/10\.\d{4,9}\/[^\s"<>]+/);
  if (doi) return { kind: 'doi', doi: doi[0].replace(/[.,)]+$/, '') };
  if (/^https?:\/\/\S+\.pdf(\?\S*)?$/i.test(s)) return { kind: 'pdf', url: s };
  if (/^https?:\/\//i.test(s)) return { kind: 'url', url: s };
  return { kind: 'search', q: s };
}

function parseFeed(xml) {
  return [...xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)].map(([, e]) => {
    const id = (e.match(/<id>https?:\/\/arxiv\.org\/abs\/([^<]+)<\/id>/) || [])[1] || '';
    return {
      arxiv: id, title: unxml((e.match(/<title>([\s\S]*?)<\/title>/) || [])[1]),
      abstract: unxml((e.match(/<summary>([\s\S]*?)<\/summary>/) || [])[1]),
      authors: [...e.matchAll(/<name>([\s\S]*?)<\/name>/g)].map((m) => unxml(m[1])).slice(0, 12),
      year: ((e.match(/<published>(\d{4})/) || [])[1]) || '',
      url: `https://arxiv.org/abs/${id}`, pdfUrl: `https://arxiv.org/pdf/${id}`,
    };
  }).filter((x) => x.arxiv);
}
export async function arxivById(id) {
  const r = await fetch(`https://export.arxiv.org/api/query?id_list=${encodeURIComponent(id)}`, { headers: UA, signal: AbortSignal.timeout(30000) });
  return parseFeed(await r.text())[0] || null;
}
export async function arxivSearch(q, n = 5) {
  const phrase = `ti:"${q.replace(/"/g, '')}"`;
  const go = async (sq) => parseFeed(await (await fetch(`https://export.arxiv.org/api/query?search_query=${encodeURIComponent(sq)}&max_results=${n}&sortBy=relevance`, { headers: UA, signal: AbortSignal.timeout(30000) })).text());
  let list = await go(phrase);
  if (list.length < 2) { const more = await go(q.split(/\s+/).filter(Boolean).map((w) => `all:${w}`).join(' AND ')); list = [...list, ...more.filter((m) => !list.some((x) => x.arxiv === m.arxiv))]; }
  return list.slice(0, n);
}
// DOI → 서지 정보 (Crossref)
export async function doiMeta(doi) {
  try {
    const j = await (await fetch(`https://api.crossref.org/works/${encodeURIComponent(doi)}`, { headers: UA, signal: AbortSignal.timeout(30000) })).json();
    const m = j.message || {};
    return { title: (m.title || [])[0] || doi, authors: (m.author || []).map((a) => `${a.given || ''} ${a.family || ''}`.trim()).slice(0, 12),
      year: String(m.issued?.['date-parts']?.[0]?.[0] || ''), url: m.URL || `https://doi.org/${doi}`, doi,
      pdfUrl: (m.link || []).find((l) => /pdf/i.test(l['content-type'] || ''))?.URL || '' };
  } catch { return { title: doi, authors: [], year: '', url: `https://doi.org/${doi}`, doi, pdfUrl: '' }; }
}

// PDF 내려받기 → papers/<id>/paper.pdf (+ paper.txt)
export async function downloadPdf(url, paperId) {
  const dir = path.join(PAPERS_DIR, paperId);
  fs.mkdirSync(dir, { recursive: true });
  const r = await fetch(url, { headers: UA, redirect: 'follow', signal: AbortSignal.timeout(120000) });
  const buf = Buffer.from(await r.arrayBuffer());
  if (!r.ok || buf.slice(0, 5).toString() !== '%PDF-') throw new Error(`PDF 를 받지 못했어요 (${r.status}) — 직접 PDF 파일을 올려 주세요`);
  const pdf = path.join(dir, 'paper.pdf');
  fs.writeFileSync(pdf, buf);
  return pdf;
}
export function savePdf(paperId, srcPath) {
  const dir = path.join(PAPERS_DIR, paperId);
  fs.mkdirSync(dir, { recursive: true });
  const pdf = path.join(dir, 'paper.pdf');
  fs.copyFileSync(srcPath, pdf);
  return pdf;
}
// 텍스트 추출 (Codex·Gemini 직원도 읽을 수 있게). pypdf 가 없으면 건너뛴다 — Claude 는 PDF 를 직접 읽는다
export function extractText(pdf) {
  const txt = pdf.replace(/\.pdf$/i, '.txt');
  const py = `import sys\nfrom pypdf import PdfReader\nr=PdfReader(sys.argv[1])\nout=[]\nfor i,p in enumerate(r.pages):\n  out.append(f"\\n\\n===== page {i+1} =====\\n"+(p.extract_text() or ""))\nopen(sys.argv[2],"w",encoding="utf-8").write("".join(out))\nprint(len(r.pages))`;
  return new Promise((ok) => execFile('python', ['-c', py, pdf, txt], { timeout: 120000, windowsHide: true }, (e, out) =>
    ok(e ? { txt: null, pages: null } : { txt, pages: Number(String(out).trim()) || null })));
}
