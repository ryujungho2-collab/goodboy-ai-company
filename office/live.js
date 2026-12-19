"use strict";
// 🖥 라이브 — 서버 실시간 스트림(/api/stream, SSE)을 받아
//  ① 사무실 오른쪽 아래 터미널 창에 직원들의 명령·파일·생각·메시지를 바로 흘려 보여 주고
//  ② window 에 "gb:event" 를 쏴서 다른 화면(company-panel)이 3초를 기다리지 않고 바로 새로 읽게 한다.
// 사무실에서 직원을 누르면(gb:pick) 그 직원 것만, ✕ 를 누르면 다시 전체. 끊기면 브라우저가 알아서 다시 붙는다.
(function () {
  const $ = (id) => document.getElementById(id);
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  const NAMES = { boss: "사장님", chiikawa: "치이카와", hachiware: "하치와레", usagi: "우사기", shisa: "시사", momonga: "모몽가", kurimanju: "쿠리만쥬", rakko: "랏코", kongi: "콩이", pago: "파고" };
  const COLORS = { boss: "#C2506C", chiikawa: "#f0849c", hachiware: "#5b8def", usagi: "#f2a93b", shisa: "#e8973a", momonga: "#a77bd8", kurimanju: "#a8673a", rakko: "#2fa58a", kongi: "#7cb342", pago: "#8d6e52" };
  // 교배로 태어난 직원은 서버 명단에서 이름·색을 받아 온다
  const learn = () => fetch("/api/office").then((r) => r.json()).then((o) => { let n = 0; for (const p of o.people || []) if (NAMES[p.id] !== p.name) { NAMES[p.id] = p.name; COLORS[p.id] = p.color; n++; } if (n && typeof redraw === "function") redraw(); }).catch(() => {});
  setTimeout(learn, 500); setInterval(learn, 60000);
  const ICON = { tool: "⚙️", cmd: "🔧", file: "✏️", say: "💬", start: "🚀", report: "📄", error: "⛔", assign: "📌", meet: "🗣️", meeting: "🛋️",
    dm: "✉️", ask: "❓", answer: "💡", handoff: "📦", community: "🍜", request: "📣", usage: "🪙", cancel: "✋", project: "📁" };
  const KICON = { read: "📖", edit: "✏️", write: "📝", bash: "🔧", grep: "🔍", glob: "🔍", search: "🌐", fetch: "🌐" };
  // 좁은 화면(휴대폰·세로 태블릿)에서는 로그 창이 사무실 지도 절반을 덮으니, 직접 펴 둔 적이 없으면 접어서 시작한다
  const saved = localStorage.getItem("gb.live");
  const st = { who: null, open: saved == null ? !window.matchMedia("(max-width: 899px)").matches : saved !== "0", lines: [], max: 300 };

  // ---------- 창 ----------
  const box = $("office-stage"); if (!box) return;
  const win = el("section", "live-win"); win.setAttribute("aria-label", "실시간 작업 로그");
  const head = el("div", "live-head"), title = el("b", "", "🖥 라이브"), who = el("span", "live-who"), dot = el("i", "live-dot");
  const clear = el("button", "live-x", "✕"); clear.type = "button"; clear.title = "전체 보기"; clear.hidden = true;
  const fold = el("button", "live-fold", "–"); fold.type = "button"; fold.title = "접기/펴기";
  const list = el("ol", "live-list"); list.setAttribute("aria-live", "off");
  head.append(dot, title, who, clear, fold); win.append(head, list); box.append(win);
  fold.setAttribute("aria-label", "로그 창 접기/펴기"); clear.setAttribute("aria-label", "전체 보기");
  const setOpen = (v, save) => { st.open = v; win.classList.toggle("closed", !v); fold.textContent = v ? "–" : "▢"; fold.setAttribute("aria-expanded", v ? "true" : "false"); if (save !== false) localStorage.setItem("gb.live", v ? "1" : "0"); };
  fold.onclick = () => setOpen(!st.open); head.ondblclick = () => setOpen(!st.open);
  setOpen(st.open, false);
  const setWho = (id) => { st.who = id; who.textContent = id ? `· ${NAMES[id] || id}` : "· 모두"; clear.hidden = !id; redraw(); };
  clear.onclick = () => setWho(null);
  window.addEventListener("gb:pick", (e) => setWho(e.detail?.id || null));

  const line = (e) => {
    const li = el("li", `live-l t-${e.type}`), t = new Date(e.ts);
    const ic = e.type === "tool" ? KICON[e.k] || ICON.tool : ICON[e.type] || "·";
    const name = el("b", "", NAMES[e.agent] || e.agent); name.style.color = COLORS[e.agent] || "#888";
    li.append(el("time", "", `${String(t.getHours()).padStart(2, "0")}:${String(t.getMinutes()).padStart(2, "0")}:${String(t.getSeconds()).padStart(2, "0")}`), el("span", "ic", ic), name);
    if (e.to && e.to !== "boss" && NAMES[e.to] && ["dm", "ask", "answer", "handoff", "assign"].includes(e.type)) { const to = el("b", "", `→ ${NAMES[e.to]}`); to.style.color = COLORS[e.to] || "#888"; li.append(to); }
    let tx = String(e.text || "").replace(/\s+/g, " ");
    const hl = /^\s*\{\s*"headline"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(tx);   // 보고서 JSON 을 그대로 말한 줄 → 제목만
    if (hl) tx = `📝 보고서 정리: ${hl[1].replace(/\\"/g, '"')}`;
    li.append(el("span", "tx", tx.slice(0, 220)));
    return li;
  };
  const mine = (e) => !st.who || e.agent === st.who || e.to === st.who;
  function redraw() { list.replaceChildren(...st.lines.filter(mine).slice(-120).map(line)); list.scrollTop = list.scrollHeight; }
  function add(e) {
    if (e.type === "usage") return;
    st.lines.push(e); if (st.lines.length > st.max) st.lines.splice(0, st.lines.length - st.max);
    if (!mine(e)) return;
    const stick = list.scrollTop + list.clientHeight >= list.scrollHeight - 30;
    list.append(line(e)); while (list.children.length > 120) list.firstChild.remove();
    if (stick) list.scrollTop = list.scrollHeight;
    win.classList.remove("pulse"); void win.offsetWidth; win.classList.add("pulse");
  }

  // ---------- 처음엔 최근 로그로 채우고, 그다음은 스트림 ----------
  fetch("/api/company", { cache: "no-store" }).then((r) => r.json()).then((d) => { for (const e of (d.events || []).slice(-60)) if (e.type !== "usage") st.lines.push(e); redraw(); }).catch(() => {});
  let es = null;
  function connect() {
    if (!window.EventSource) return;
    es = new EventSource("/api/stream");
    es.addEventListener("ev", (m) => { let e; try { e = JSON.parse(m.data); } catch { return; } add(e); window.dispatchEvent(new CustomEvent("gb:event", { detail: e })); });
    es.onopen = () => dot.classList.add("on");
    es.onerror = () => dot.classList.remove("on");
  }
  connect();
  document.addEventListener("visibilitychange", () => { if (document.hidden) { es?.close(); es = null; dot.classList.remove("on"); } else if (!es) connect(); });
})();
