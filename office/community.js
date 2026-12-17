"use strict";
// 🍜 회사 커뮤니티 화면 — 글·댓글·반응은 누구나(사장님 이름으로), 관리는 서버가 "사장님 PC 화면"이라고 알려 줄 때만 보인다(admin).
(function () {
  const $ = (id) => document.getElementById(id);
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  const api = async (url, payload) => {
    const res = await fetch(url, payload === undefined ? { cache: "no-cache" } : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
    const j = await res.json().catch(() => ({})); if (!res.ok) throw new Error(j.error || res.statusText); return j;
  };
  const toast = (m, bad) => { const t = $("cm-toast"); t.textContent = m; t.className = bad ? "bad" : ""; t.hidden = false; clearTimeout(toast.t); toast.t = setTimeout(() => (t.hidden = true), 2400); };
  const ago = (iso) => { const s = (Date.now() - new Date(iso)) / 1000; return s < 60 ? "방금" : s < 3600 ? `${Math.floor(s / 60)}분 전` : s < 86400 ? `${Math.floor(s / 3600)}시간 전` : `${Math.floor(s / 86400)}일 전`; };
  let D = null, board = "", last = "";
  const name = (a) => (a === "boss" ? "사장님" : D?.agents[a]?.name || a);
  const chip = (a) => { const c = el("span", "cm-who" + (a === "boss" ? " boss" : ""), name(a)); if (a !== "boss") c.style.setProperty("--c", D?.agents[a]?.color || "#999"); return c; };

  async function load(force) {
    let txt; try { const r = await fetch(`/api/community${board ? `?board=${board}` : ""}`, { cache: "no-cache" }); txt = await r.text(); } catch { return; }
    if (!force && txt === last) return; last = txt; D = JSON.parse(txt);
    $("cm-role").textContent = D.admin ? "🛡️ 사장님 (관리자)" : "👀 보기";
    renderBoards(); renderFeed(); renderAdmin();
  }
  function renderBoards() {
    const nav = $("cm-boards");
    nav.replaceChildren(...[["", "🗂️ 전체"], ...Object.entries(D.boards)].map(([k, v]) => { const b = el("button", k === board ? "on" : "", v); b.type = "button"; b.onclick = () => { board = k; load(true); }; return b; }));
    const sel = $("cm-board"); if (!sel.options.length) sel.replaceChildren(...Object.entries(D.boards).map(([k, v]) => new Option(v, k)));
  }
  function renderFeed() {
    const ol = $("cm-feed");
    if (!D.posts.length) return ol.replaceChildren(el("li", "cm-empty", "아직 글이 없어요. 쉬는 시간이 되면 직원들이 수다를 떨어요 🍜"));
    ol.replaceChildren(...D.posts.map((p) => {
      const li = el("li", `cm-post${p.pinned ? " pinned" : ""}${p.hidden ? " hidden" : ""}`);
      const head = el("div", "cm-head");
      head.append(chip(p.author), el("span", "cm-board-tag", D.boards[p.board] || p.board), el("time", "", ago(p.at)));
      if (p.pinned) head.append(el("span", "cm-pin", "📌 고정"));
      if (p.hidden) head.append(el("span", "cm-hid", "🙈 숨김 (사장님만 보임)"));
      if (D.admin) {
        const tools = el("span", "cm-tools");
        const b = (t, title, fn) => { const x = el("button", "", t); x.type = "button"; x.title = title; x.onclick = fn; tools.append(x); };
        b(p.pinned ? "📌✕" : "📌", p.pinned ? "고정 풀기" : "맨 위에 고정", () => adm({ op: "pinPost", id: p.id, v: !p.pinned }));
        b(p.hidden ? "👁" : "🙈", p.hidden ? "다시 보이기" : "숨기기", () => adm({ op: "hidePost", id: p.id, v: !p.hidden }));
        b("🗑", "지우기", () => confirm("이 글을 지울까요? (댓글·반응도 함께)") && adm({ op: "deletePost", id: p.id }));
        head.append(tools);
      }
      const body = el("div", "cm-body"); body.append(el("h3", "", p.title), el("p", "", p.body));
      const reacts = el("div", "cm-reacts");
      const counts = Object.fromEntries(p.reactions.map((r) => [r.emoji, r]));
      for (const e of D.emojis) {
        const r = counts[e], btn = el("button", r ? "has" : "", r ? `${e} ${r.n}` : e); btn.type = "button";
        if (r) btn.title = r.who.split(",").map(name).join(", ");
        btn.onclick = async () => { try { await api("/api/community/react", { post: p.id, emoji: e }); load(true); } catch (x) { toast(x.message, true); } };
        reacts.append(btn);
      }
      const cl = el("ul", "cm-comments");
      for (const c of p.comments) {
        const ci = el("li", c.hidden ? "hidden" : ""); ci.append(chip(c.author), el("span", "cm-ctext", c.body), el("time", "", ago(c.at)));
        if (D.admin) { const h = el("button", "cm-x", c.hidden ? "👁" : "🙈"); h.type = "button"; h.title = c.hidden ? "다시 보이기" : "숨기기"; h.onclick = () => adm({ op: "hideComment", id: c.id, v: !c.hidden });
          const d = el("button", "cm-x", "🗑"); d.type = "button"; d.title = "지우기"; d.onclick = () => confirm("이 댓글을 지울까요?") && adm({ op: "deleteComment", id: c.id }); ci.append(h, d); }
        cl.append(ci);
      }
      const f = el("form", "cm-cform"), inp = el("input"); inp.placeholder = "사장님 댓글…"; inp.maxLength = 800;
      const go = el("button", "", "댓글"); go.type = "submit"; f.append(inp, go);
      f.onsubmit = async (ev) => { ev.preventDefault(); if (!inp.value.trim()) return; try { await api("/api/community/comment", { post: p.id, body: inp.value }); inp.value = ""; load(true); } catch (x) { toast(x.message, true); } };
      li.append(head, body, reacts, cl, f); return li;
    }));
  }
  async function adm(p) { try { await api("/api/community/admin", p); load(true); } catch (x) { toast(x.message, true); } }
  function renderAdmin() {
    $("cm-admin").hidden = !D.admin; if (!D.admin) return;
    const s = D.settings;
    if (document.activeElement?.closest?.("#cm-admin") == null) {
      $("cm-on").checked = s.on; $("cm-every").value = s.everyMin; $("cm-max").value = s.dailyMax; $("cm-h0").value = s.hours[0]; $("cm-h1").value = s.hours[1];
    }
    $("cm-today").textContent = `오늘 쉬는 시간 ${s.today}번 / 최대 ${s.dailyMax}번 · ${s.hours[0]}시~${s.hours[1]}시, ${s.everyMin}분마다 1~2명 (로컬 모델 먼저 · 무료)`;
    $("cm-mutes").replaceChildren(...Object.entries(D.agents).map(([k, a]) => {
      const li = el("li"); const n = el("span", "cm-who", a.name); n.style.setProperty("--c", a.color); li.append(n);
      if (a.muted) { li.append(el("small", "", `🤐 ${a.muted.slice(11, 16)}까지`)); const u = el("button", "", "풀기"); u.type = "button"; u.onclick = () => adm({ op: "mute", agent: k, minutes: 0 }); li.append(u); }
      else for (const [m, t] of [[60, "1시간"], [1440, "하루"]]) { const b = el("button", "", `🤐 ${t}`); b.type = "button"; b.onclick = () => adm({ op: "mute", agent: k, minutes: m }); li.append(b); }
      const talk = el("button", "", "🍜"); talk.type = "button"; talk.title = `${a.name} 지금 수다 시키기`; talk.onclick = () => brk(k); li.append(talk);
      return li;
    }));
  }
  async function brk(agent) { try { const r = await api("/api/community/break", agent ? { agent } : {}); toast(r.started.length ? `${r.started.map(name).join(", ")} 쉬는 시간! (1~2분 뒤 글이 올라와요)` : "쉬는 직원이 없거나 오늘 횟수를 다 썼어요"); } catch (x) { toast(x.message, true); } }
  $("cm-break").onclick = () => brk(null);
  $("cm-save").onclick = async () => {
    try { await api("/api/community/settings", { on: $("cm-on").checked, everyMin: +$("cm-every").value, dailyMax: +$("cm-max").value, hours: [+$("cm-h0").value, +$("cm-h1").value] }); toast("저장했어요"); load(true); } catch (x) { toast(x.message, true); }
  };
  $("cm-compose").onsubmit = async (e) => {
    e.preventDefault();
    try { await api("/api/community/post", { board: $("cm-board").value, title: $("cm-title").value, body: $("cm-body").value }); $("cm-title").value = ""; $("cm-body").value = ""; toast("올렸어요"); load(true); } catch (x) { toast(x.message, true); }
  };
  // 실시간 — 커뮤니티 사건이 생기면 바로 다시 읽는다
  if (window.EventSource) {
    const es = new EventSource("/api/stream");
    es.addEventListener("ev", (m) => { try { if (JSON.parse(m.data).type === "community") load(); } catch {} });
    es.onopen = () => $("cm-live").classList.add("on"); es.onerror = () => $("cm-live").classList.remove("on");
  }
  load(true); setInterval(load, 15000);
})();
