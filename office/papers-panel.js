"use strict";
// 📚 연구 탭 — 논문 찾기(모몽가) → 읽고 정리(쿠리만쥬) → 구현 회의 → 구현(하치와레)·재현 검증(랏코)
(function () {
  const $ = (id) => document.getElementById(id);
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  const api = async (url, payload) => {
    const res = await fetch(url, payload === undefined ? { cache: "no-store" } : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
    const j = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(j.error || res.statusText);
    return j;
  };
  const toast = (msg, bad) => { const t = $("toast"); t.textContent = msg; t.className = bad ? "bad" : ""; t.hidden = false; clearTimeout(toast.t); toast.t = setTimeout(() => (t.hidden = true), 2800); };
  const ago = (ts) => { if (!ts) return ""; const s = (Date.now() - new Date(ts)) / 1000; return s < 60 ? "방금" : s < 3600 ? `${Math.floor(s / 60)}분 전` : s < 86400 ? `${Math.floor(s / 3600)}시간 전` : new Date(ts).toLocaleDateString("ko"); };
  const STATUS = {
    new: ["🔍 모몽가가 찾는 중", "#a77bd8"], fetched: ["📖 쿠리만쥬가 읽는 중", "#a8673a"], read: ["✅ 정리 완료", "#2f9e5b"],
    planning: ["🌳 구현 회의·진행 중", "#e0a12b"], failed: ["⚠ 막힘", "#e5484d"],
  };
  let papers = [], projects = [], upload = null, openId = null;

  // ---------- 폼 ----------
  function fillProjects(sel, cur) {
    sel.replaceChildren(el("option", null, "— 읽고 정리만 (구현 안 함) —"), ...projects.map((p) => { const o = el("option", null, `📁 ${p.name}`); o.value = p.id; return o; }));
    sel.firstChild.value = ""; if (cur) sel.value = cur;
  }
  $("paper-pdf-btn").onclick = () => $("paper-pdf").click();
  $("paper-pdf").onchange = async (e) => {
    const f = e.target.files[0]; e.target.value = ""; if (!f) return;
    $("paper-file").textContent = `📄 ${f.name} 올리는 중…`;
    try {
      const data = await new Promise((ok) => { const r = new FileReader(); r.onload = () => ok(r.result); r.readAsDataURL(f); });
      upload = await api("/api/upload", { name: f.name, data: String(data).replace(/^data:[^;]*;/, "data:application/pdf;") });
      upload.name = f.name;
      $("paper-file").textContent = `📄 ${f.name} — 올림 (아래 '연구 시작'을 누르세요)`;
    } catch (er) { upload = null; $("paper-file").textContent = ""; toast(er.message, true); }
  };
  $("paper-form").onsubmit = async (e) => {
    e.preventDefault();
    const query = $("paper-q").value.trim(), project = $("paper-proj").value || null, goal = $("paper-goal").value.trim();
    if (!query && !upload) { $("paper-q").focus(); return toast("논문 주소·제목을 적거나 PDF 를 올려 주세요", true); }
    if (project && !goal && !confirm("구현할 내용을 비워 두면 읽고 정리만 해요. 계속할까요?")) return;
    $("paper-go").disabled = true;
    try {
      const p = await api("/api/paper", { query, uploadId: upload?.id || null, uploadName: upload?.name || "", project, goal });
      toast(`${p.id} 시작! 모몽가가 논문을 찾으러 가요 🔍`);
      $("paper-q").value = ""; $("paper-goal").value = ""; upload = null; $("paper-file").textContent = "";
      load();
    } catch (er) { toast(er.message, true); }
    $("paper-go").disabled = false;
  };

  // ---------- 논문함 ----------
  function render() {
    $("papers").replaceChildren(...(papers.length ? papers.map((p) => {
      const li = el("li"); const c = el("div", "pcard paper-card");
      const [label, color] = STATUS[p.status] || [p.status, "#888"];
      const top = el("div", "pc-top"); top.append(el("b", null, p.title || p.query || p.uploadName || p.id));
      c.append(top);
      const st = el("span", "pill", label); st.style.color = color; st.style.borderColor = color;
      const meta = el("div", "pc-sub"); meta.append(st, document.createTextNode(`  ${p.id}${p.year ? ` · ${p.year}` : ""}${p.authors?.length ? ` · ${p.authors.slice(0, 2).join(", ")}${p.authors.length > 2 ? " 외" : ""}` : ""} · ${ago(p.updatedAt)}`));
      c.append(meta);
      if (p.notes?.tldr) c.append(el("div", "pc-sub tldr", `💡 ${p.notes.tldr}`));
      if (p.goal) c.append(el("div", "pc-sub", `🛠️ ${p.goal}${p.project ? ` → 📁 ${projects.find((x) => x.id === p.project)?.name || p.project}` : ""}`));
      if (p.error) c.append(el("div", "pc-sub bad", p.error));
      const act = el("div", "pc-act");
      if (p.hasNotes) { const b = el("button", "primary sm", "📖 노트 보기"); b.onclick = () => openPaper(p.id); act.append(b); }
      if (p.pdf) { const a = el("a", "ghost sm", "📄 PDF"); a.href = `/api/paper/${p.id}/pdf`; a.target = "_blank"; act.append(a); }
      if (p.url) { const a = el("a", "ghost sm", "🔗 원문"); a.href = p.url; a.target = "_blank"; a.rel = "noopener"; act.append(a); }
      c.append(act); li.append(c); return li;
    }) : [el("li", "empty", "아직 논문이 없어요. 위에 논문 주소나 제목을 넣어 보세요!")]));
  }

  // ---------- 노트 보기 (간단한 마크다운) ----------
  function renderMd(md) {
    const box = document.createDocumentFragment(); let list = null, code = null;
    const inline = (txt) => { const span = el("span"); txt.split(/(`[^`]+`|\*\*[^*]+\*\*)/).forEach((part) => {
      if (/^`[^`]+`$/.test(part)) span.append(el("code", null, part.slice(1, -1)));
      else if (/^\*\*[^*]+\*\*$/.test(part)) span.append(el("b", null, part.slice(2, -2)));
      else span.append(document.createTextNode(part)); }); return span; };
    for (const line of String(md || "").split("\n")) {
      if (line.startsWith("```")) { if (code) { box.append(code); code = null; } else code = el("pre", "md-code"); continue; }
      if (code) { code.textContent += line + "\n"; continue; }
      const m = line.match(/^(- \[ \] |- |\d+\. )(.*)$/);
      if (m) { if (!list) { list = el(/^\d/.test(m[1]) ? "ol" : "ul", m[1].includes("[") ? "md-check" : ""); box.append(list); } const li = el("li"); li.append(inline(m[2])); list.append(li); continue; }
      list = null;
      if (line.startsWith("# ")) box.append(el("h3", "md-h1", line.slice(2)));
      else if (line.startsWith("## ")) box.append(el("h4", "md-h2", line.slice(3)));
      else if (line.trim()) { const p = el("p"); p.append(inline(line)); box.append(p); }
    }
    if (code) box.append(code);
    return box;
  }
  async function openPaper(id) {
    try {
      const p = await api(`/api/paper/${id}`);
      openId = id;
      $("pd-title").textContent = p.title || p.query;
      const [label, color] = STATUS[p.status] || [p.status, "#888"];
      $("pd-status").textContent = label; $("pd-status").style.cssText = `color:${color};border-color:${color}`;
      $("pd-meta").textContent = [p.id, p.authors?.slice(0, 4).join(", "), p.year, p.pages && `${p.pages}쪽`, p.pickWhy && `모몽가가 고른 이유: ${p.pickWhy}`].filter(Boolean).join(" · ");
      const notes = $("pd-notes"); notes.replaceChildren(renderMd((p.notesMd || "").replace(/^# .*\n.*\n.*\n/, "")));
      if (p.notes?.greeting) notes.prepend(el("p", "voice", p.notes.greeting));
      if (p.notes?.closing) notes.append(el("p", "voice", p.notes.closing));
      renderThread(p);
      fillProjects($("pd-proj"), p.project);
      $("pd-goal").value = p.goal || "";
      $("pd-impl").hidden = p.status === "planning";
      if (!$("paper-dlg").open) $("paper-dlg").showModal();
    } catch (er) { toast(er.message, true); }
  }
  function renderThread(p) {
    const box = $("pd-thread"); box.replaceChildren();
    if (!p.thread?.length) return;
    box.append(el("h4", null, "💬 질문과 답변"));
    for (const m of p.thread) { const b = el("div", `msg ${m.from === "boss" ? "me" : "them"}`); if (m.from !== "boss") b.style.borderColor = "#a8673a"; b.append(el("b", null, m.from === "boss" ? "사장님" : "쿠리만쥬"), el("p", null, m.text)); box.append(b); }
    if (p.thread.at(-1).from === "boss") box.append(el("p", "hint typing", "쿠리만쥬가 논문을 다시 펼쳐 보는 중… (1~2분)"));
  }
  $("pd-x").onclick = () => $("paper-dlg").close();
  $("paper-dlg").addEventListener("close", () => { openId = null; });
  $("pd-ask").onsubmit = async (e) => {
    e.preventDefault(); const q = $("pd-q").value.trim(); if (!q || !openId) return;
    try { const p = await api(`/api/paper/${openId}/ask`, { question: q }); $("pd-q").value = ""; renderThread(p); toast("쿠리만쥬에게 물어봤어요"); } catch (er) { toast(er.message, true); }
  };
  $("pd-go").onclick = async () => {
    if (!openId) return;
    const project = $("pd-proj").value, goal = $("pd-goal").value.trim();
    if (!project) return toast("구현할 프로젝트를 골라 주세요", true);
    if (!goal) return toast("무엇을 구현할지 적어 주세요", true);
    try { await api(`/api/paper/${openId}/implement`, { project, goal }); toast("구현 회의를 시작해요 🌳"); $("paper-dlg").close(); load(); } catch (er) { toast(er.message, true); }
  };

  async function load() {
    if (document.hidden) return;
    try { [papers, projects] = await Promise.all([api("/api/papers"), api("/api/projects")]); } catch { return; }
    const cur = $("paper-proj").value; fillProjects($("paper-proj"), cur);
    render();
    if (openId && $("paper-dlg").open) { try { renderThread(await api(`/api/paper/${openId}`)); } catch {} }
  }
  load(); setInterval(load, 4000);
})();
