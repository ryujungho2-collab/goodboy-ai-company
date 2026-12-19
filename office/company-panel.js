"use strict";
// 사장님 패널 — 탭: 지시 / 프로젝트 / 보고서 / 업무 / 직원. 회사 상태는 3초마다, 프로젝트는 10초마다 읽는다.
(function () {
  const $ = (id) => document.getElementById(id);
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  const store = { get: (k, d) => { try { return localStorage.getItem(k) ?? d; } catch { return d; } }, set: (k, v) => { try { localStorage.setItem(k, v); } catch {} } };
  const ago = (ts) => { if (!ts) return ""; const s = (Date.now() - new Date(ts)) / 1000; return s < 60 ? "방금" : s < 3600 ? `${Math.floor(s / 60)}분 전` : s < 86400 ? `${Math.floor(s / 3600)}시간 전` : new Date(ts).toLocaleDateString("ko"); };
  const untilReset = (iso) => { if (!iso) return ""; const ms = new Date(iso) - Date.now(); if (ms <= 0) return "곧 리셋";
    const h = Math.floor(ms / 3600000), m = Math.floor(ms % 3600000 / 60000); return h >= 24 ? `${Math.floor(h / 24)}일 ${h % 24}시간 뒤 리셋` : h ? `${h}시간 ${m}분 뒤 리셋` : `${m}분 뒤 리셋`; };
  const tone = (left) => left == null ? "#c9c4bf" : left > 50 ? "#3BB273" : left > 20 ? "#F2B134" : "#E5484D";
  const ST = { waiting: ["순서 대기", "#5b8def"], canceled: ["취소됨", "#b0a9a3"], todo: ["할 일", "#9a948e"], doing: ["진행 중", "#e0a12b"], review: ["보고 대기", "#8b5cf6"], done: ["완료", "#2f9e5b"], blocked: ["막힘", "#e5484d"] };
  const TEMPLATES = [
    ["🐞 버그 고치기", "다음 버그를 찾아서 고쳐줘: "],
    ["✨ 기능 추가", "이 기능을 추가해줘: "],
    ["🔍 코드 리뷰", "최근 변경과 핵심 코드를 리뷰해서 위험한 부분과 개선점을 알려줘."],
    ["📝 README 정리", "README 를 지금 코드 기준으로 최신화하고 실행 방법을 정리해줘."],
    ["🧪 테스트 추가", "핵심 로직에 테스트를 추가하고 실행 결과를 알려줘."],
    ["🎨 UI 다듬기", "화면 UI/UX 를 점검하고 눈에 띄는 문제를 다듬어줘."],
    ["🗺️ 구조 파악", "이 프로젝트 구조를 파악해서 폴더별 역할과 핵심 흐름을 보고서로 정리해줘."],
  ];

  let data = null, projects = [], discovered = [], openId = null;
  let sel = { project: store.get("gb.project", ""), to: store.get("gb.to", "chiikawa"), repFilter: "submitted" };
  // 목록 필터는 지시 대상 프로젝트와 독립적이며 자동 갱신에도 유지한다.
  const filters = { taskQuery: "", taskStatus: "all", taskProject: "all", taskLimit: 60, projectQuery: "", projectStatus: "all" };
  const matches = (query, values) => values.filter(Boolean).join(" ").toLocaleLowerCase().includes(query.trim().toLocaleLowerCase());
  const setCount = (id, text) => { if ($(id).textContent !== text) $(id).textContent = text; };

  const api = async (url, payload) => {
    const res = await fetch(url, payload === undefined ? { cache: "no-cache" } : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
    const j = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(j.error || res.statusText);
    return j;
  };
  function toast(msg, bad) {
    const t = $("toast"); t.textContent = msg; t.className = bad ? "bad" : ""; t.hidden = false;
    clearTimeout(toast.t); toast.t = setTimeout(() => (t.hidden = true), 2600);
  }
  const agentName = (id) => (id === "boss" ? "사장님" : data?.agents[id]?.name || id);
  const agentColor = (id) => data?.agents[id]?.color || "#888";
  const projName = (id) => projects.find((p) => p.id === id)?.name || "";
  // 세션 요약 — 몇 번 이어서 썼는지 · 누적 토큰
  const kTok = (n) => (n >= 1000 ? `${Math.round(n / 1000)}k` : String(n || 0));
  const sessText = (s) => s ? `💬 세션 ${s.turns}회 · 입력 ${kTok(s.inTok)}(캐시 ${kTok(s.cachedTok)}) · 출력 ${kTok(s.outTok)}` : "";
  const engineOf = (a) => (["codex", "gemini", "prospero"].includes(a.engine) ? a.engine : "claude");
  const ENGINE = { claude: "Claude", codex: "Codex", gemini: "Gemini", prospero: "Prospero·로컬" };
  const EFFORT_KO = { minimal: "최소", low: "낮음", medium: "보통", high: "높음", xhigh: "매우 높음", max: "최대", ultra: "울트라" };
  // 엔진별 한도 창 — Gemini 는 하루 요청 수(Good Boy 에서 센 것)
  const windows = (k, l, short) => k === "prospero" ? [] : k === "gemini" ? [[short ? "일" : "하루", l?.daily]] : [[short ? "5h" : "5시간", l?.fiveHour], [short ? "주" : "주간", l?.weekly]];
  const leftOf = (l) => { const v = [l?.fiveHour?.left, l?.weekly?.left].filter((x) => x != null); return v.length ? Math.min(...v) : null; };

  // ---------- 탭 ----------
  function tab(name) {
    document.querySelectorAll("#tabs button").forEach((b) => { const on = b.dataset.tab === name; b.classList.toggle("on", on); b.setAttribute("aria-selected", on ? "true" : "false"); });
    document.querySelectorAll(".pane").forEach((p) => p.classList.toggle("on", p.dataset.pane === name));
    store.set("gb.tab", name);
    if (name === "projects") loadDiscover();
    if (name === "team") { loadRemote(); loadNotify(); loadTokens(); }
    if (name === "memory") { loadMemory(); loadTeam(); }
  }
  document.querySelectorAll("#tabs button").forEach((b) => (b.onclick = () => tab(b.dataset.tab)));

  // ---------- 한도 (위쪽 작은 막대) ----------
  function renderLimits() {
    const box = $("lim-mini"); if (!data?.limits) return;
    box.replaceChildren(...[["claude", "Claude"], ["codex", "Codex"], ["gemini", "Gemini"]].map(([k, label]) => {
      const l = data.limits[k] || {};
      const card = el("div", "lm-card");
      const head = el("div", "lm-head"); head.append(el("b", null, label));
      if (l.updatedAt) head.append(el("small", null, `${ago(l.updatedAt)} 기준`));
      card.append(head);
      for (const [name, w] of windows(k, l)) {
        const row = el("div", "lm");
        row.append(el("span", "lm-l", name));
        const track = el("span", "lm-track"), fill = el("i"); fill.style.width = (w?.left ?? 0) + "%"; fill.style.background = tone(w?.left); track.append(fill);
        // 남은 %를 모르는 창(예: Gemini 는 쓴 횟수만 셈)은 "?" 대신 "—" 로, 줄이 잘리면 마우스를 올려 전체를 본다
        const lv = el("span", "lm-v", w?.left == null ? (w?.count ? "—" : "?") : `${w.left}%`); if (w?.left == null && w?.count) lv.title = "남은 비율은 알 수 없어요 (쓴 횟수만 셈)";
        row.append(track, lv);
        const rt = w?.resetsAt ? `${w.count ? w.count + " · " : ""}${untilReset(w.resetsAt)}` : "기록 없음";
        const rs = el("small", "lm-r", rt); rs.title = rt; row.append(rs);
        card.append(row);
      }
      return card;
    }));
  }

  // ---------- 지시 탭 ----------
  function renderProjectSelect() {
    const s = $("proj-select"), cur = sel.project;
    s.replaceChildren(el("option", null, "📦 회사 작업 폴더 (새로 만들기)"), ...projects.map((p) => { const o = el("option", null, `📁 ${p.name}`); o.value = p.id; return o; }));
    s.firstChild.value = "";
    s.value = projects.some((p) => p.id === cur) ? cur : "";
    renderProjectCard();
  }
  function projCard(p, compact) {
    const c = el("div", "pcard");
    const i = p.info || {};
    const top = el("div", "pc-top");
    top.append(el("b", null, p.name));
    if (i.repo) top.append(el("span", "tag", `⎇ ${i.branch}`));
    if (i.dirty) top.append(el("span", "tag warn", `변경 ${i.dirty}`));
    for (const s of (i.stack || []).slice(0, 3)) top.append(el("span", "tag soft", s));
    c.append(top, el("div", "pc-path", p.path));
    c.classList.toggle("pc-missing", !i.exists);
    c.classList.toggle("pc-active", !!p.open);
    if (!i.exists) c.append(el("div", "pc-sub bad", "⚠️ 폴더를 찾을 수 없어요"));
    else if (!compact && i.readme) c.append(el("div", "pc-sub", i.readme));
    if (i.last) c.append(el("div", "pc-sub", `마지막 커밋 ${i.last.hash} · ${i.last.subject} · ${ago(i.last.at)}`));
    if (i.exists && !i.repo) c.append(el("div", "pc-sub warn", "git 저장소가 아니에요 — 바뀐 파일 추적이 안 되니 백업을 권해요"));
    return c;
  }
  function renderProjectCard() {
    const box = $("proj-card"), p = projects.find((x) => x.id === sel.project);
    if (!p) { box.replaceChildren(el("div", "pc-empty", "새 결과물은 AI-Company/workspace 에 만들어져요. 기존 프로젝트를 맡기려면 ＋ 로 폴더를 추가하세요.")); return; }
    const c = projCard(p, true);
    const act = el("div", "pc-act");
    const open = el("button", "ghost sm", "📂 폴더 열기"); open.type = "button"; open.onclick = () => api(`/api/projects/${encodeURIComponent(p.id)}/open`, {});
    act.append(open); c.append(act);
    box.replaceChildren(c);
  }
  $("proj-select").onchange = (e) => {
    sel.project = e.target.value; store.set("gb.project", sel.project); renderProjectCard(); renderRecent();
    if (att.refs.length) { att.refs = []; renderAttach(); toast("프로젝트가 바뀌어서 지목한 파일을 비웠어요"); }
  };
  $("proj-add-quick").onclick = () => tab("projects");

  function renderAssignees() {
    const box = $("assignees"); if (!data) return;
    const list = [["chiikawa", "🌳 팀장에게 맡기기", "큰 지시는 회의, 작은 일은 바로 콩이 등에게 분배"], ...Object.values(data.agents).filter((a) => a.id !== "chiikawa").map((a) => [a.id, a.name, a.role])];
    box.replaceChildren(...list.map(([id, label, sub]) => {
      const a = data.agents[id], lim = data.limits?.[engineOf(a)] || {};
      const b = el("button", "who" + (sel.to === id ? " on" : "")); b.type = "button";
      b.style.setProperty("--c", a.color);
      const busy = ["working", "thinking"].includes(a.status);
      const dead = windows(engineOf(a), lim).find(([, w]) => w?.left != null && w.left <= 5);
      if (dead && id !== "chiikawa") b.classList.add("low");
      b.append(el("b", null, label), el("small", null, `${sub} · ${ENGINE[engineOf(a)]}${busy ? " · 일하는 중" : ""}${dead && id !== "chiikawa" ? ` · ⚠ ${dead[0]} ${dead[1].left}%` : ""}`));
      const bats = el("span", "bats");
      for (const [lab, w] of windows(engineOf(a), lim, true)) {
        const r = el("span", "bat-row"); r.append(el("em", null, lab));
        const bat = el("span", "bat"), f = el("i"); f.style.width = (w?.left ?? 0) + "%"; f.style.background = tone(w?.left); bat.append(f);
        r.append(bat, el("em", "bat-v", w?.left == null ? "?" : `${w.left}`)); bats.append(r);
      }
      bats.title = windows(engineOf(a), lim).map(([n, w]) => `${n} ${w?.left ?? "?"}%`).join(" · ") + " 남음";
      b.append(bats);
      b.onclick = () => { sel.to = id; store.set("gb.to", id); renderAssignees(); renderPick(); };
      return b;
    }));
  }
  // ---------- 세션 창 — 캐릭터를 누르면 그 직원이 일한(일하는) 세션의 대화를 본다 ----------
  const sess = { agent: null, task: null, timer: null, last: "" };
  const ROLE_ICON = { prompt: "📨", agent: "💬", tool: "🔧", think: "💭", meta: "·" };
  function agentSessions(id) {
    const seen = new Map();
    for (const t of data?.tasks || []) { const s = t.sessions?.[id]; if (s?.id && (!seen.has(s.id) || seen.get(s.id).s.at < s.at)) seen.set(s.id, { t, s }); }
    return [...seen.values()].sort((a, b) => String(b.s.at).localeCompare(String(a.s.at)));
  }
  function openSessions(id) {
    const a = data?.agents[id]; if (!a) return;
    const list = agentSessions(id);
    const cur = data.tasks.find((t) => t.assignee === id && ["doing", "waiting"].includes(t.status));
    sess.agent = id; sess.task = (cur && list.find((x) => x.t.id === cur.id || x.s.id === cur.sessions?.[id]?.id)?.t.id) || list[0]?.t.id || null; sess.last = "";
    $("sess-who").textContent = a.name; $("sess-who").style.background = a.color;
    $("sess-title").textContent = `${a.role} · ${ENGINE[engineOf(a)]}${a.model ? ` · ${modelLabel(engineOf(a), a.model)}` : ""}`;
    renderSessList(); loadSession();
    if (!$("sess-dlg").open) $("sess-dlg").showModal();
    clearInterval(sess.timer); sess.timer = setInterval(() => { if ($("sess-dlg").open) loadSession(); }, 3000);
  }
  function renderSessList() {
    const list = agentSessions(sess.agent);
    $("sess-list").replaceChildren(...(list.length ? list.slice(0, 8).map(({ t, s }) => {
      const b = el("button", "chip" + (t.id === sess.task ? " on" : ""), `${t.id} ${t.title.slice(0, 18)}${["doing", "waiting"].includes(t.status) ? " ●" : ""}`);
      b.type = "button"; b.title = `${t.title}\n세션 ${s.id} · ${s.turns}번 이어감 · ${ago(s.at)}`;
      b.onclick = () => { sess.task = t.id; sess.last = ""; renderSessList(); loadSession(); };
      return b;
    }) : [el("p", "hint", "아직 세션 기록이 없어요. 일을 맡기면 여기서 대화를 볼 수 있어요.")]));
  }
  async function loadSession() {
    const a = data?.agents[sess.agent];
    if (!sess.task) { $("sess-log").replaceChildren(); $("sess-meta").textContent = ""; $("sess-term").disabled = true; $("sess-copy").hidden = true; $("sess-hint").textContent = ""; $("sess-live").hidden = true; return; }
    let tr; try { tr = await api(`/api/session?task=${sess.task}&agent=${sess.agent}`); } catch (e) { $("sess-meta").textContent = e.message; return; }
    $("sess-live").hidden = !tr.busy;
    $("sess-meta").textContent = `세션 ${tr.id.slice(0, 8)}… · ${tr.engine} ${tr.model || "기본"}${tr.effort ? `·${tr.effort}` : ""} · ${tr.turns}번 이어감 · 입력 ${kTok(tr.inTok)}(캐시 ${kTok(tr.cachedTok)}) · 출력 ${kTok(tr.outTok)}${tr.tasks.length > 1 ? ` · 업무 ${tr.tasks.join("→")}` : ""}`;
    $("sess-term").disabled = !tr.canResume || tr.busy; $("sess-copy").hidden = !tr.canResume || tr.engine === "prospero";
    $("sess-fork").hidden = !(tr.busy && tr.engine === "claude"); $("sess-term").textContent = tr.engine === "prospero" ? "🪟 Prospero 창에서 열기" : "💬 터미널에서 이어서 대화";
    $("sess-hint").textContent = !tr.canResume ? "Gemini 세션은 이어서 열 수 없어요 (보기만)" : tr.busy ? `${a?.name}이(가) 일하는 중이에요 — ${tr.engine === "claude" ? "곁대화(포크)로는 지금도 물어볼 수 있어요" : "끝나면 이어서 대화할 수 있어요"}` : "터미널에서 나눈 대화는 이 세션에 남아서, 다음에 이어서 시킬 때도 기억해요";
    const sig = `${tr.id}|${tr.items.length}`; if (sig === sess.last) return; sess.last = sig;
    const box = $("sess-log"), atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
    box.replaceChildren(...tr.items.map((it) => {
      const d = el("div", `sl ${it.role}`);
      if (it.role === "prompt") { const det = el("details"); det.append(el("summary", null, `📨 ${it.resume ? "이어서 보낸 지시" : "지시"} · ${it.task}${it.at ? ` · ${ago(it.at)}` : ""}`), el("pre", null, it.text)); d.append(det); }
      else d.append(el("span", "sl-i", ROLE_ICON[it.role] || ""), el("span", "sl-t", it.text));
      return d;
    }));
    if (atBottom || !box.dataset.seen) box.scrollTop = box.scrollHeight; box.dataset.seen = "1";
  }
  $("sess-term").onclick = async () => {
    try { const r = await api("/api/session/open", { task: sess.task, agent: sess.agent }); toast(r.opened ? "터미널 창을 열었어요" : `이 명령을 터미널에서 실행하세요: ${r.command}`); }
    catch (e) { toast(e.message, true); }
  };
  $("sess-fork").onclick = async () => {
    try { const r = await api("/api/session/open", { task: sess.task, agent: sess.agent, fork: true }); toast(r.opened ? "곁대화 창을 열었어요 — 원래 세션은 그대로 일해요" : `이 명령을 실행하세요: ${r.command}`); } catch (e) { toast(e.message, true); }
  };
  $("sess-copy").onclick = async () => {
    try { const tr = await api(`/api/session?task=${sess.task}&agent=${sess.agent}`);
      const cmd = tr.engine === "codex" ? `cd /d "${tr.cwd}" && codex resume ${tr.id}` : `cd /d "${tr.cwd}" && claude --resume ${tr.id}`;
      await navigator.clipboard.writeText(cmd); toast("명령을 복사했어요"); } catch (e) { toast(e.message, true); }
  };
  $("sess-x").onclick = () => $("sess-dlg").close();
  $("sess-dlg").addEventListener("close", () => { clearInterval(sess.timer); sess.agent = null; });
  window.addEventListener("gb:pick", (e) => { if (data?.agents[e.detail.id]) openSessions(e.detail.id); });

  // ---------- 직원 성적표 (직원 탭) ----------
  function renderScorecard() {
    const box = $("scorecard"); if (!data?.stats) return;
    const pct = (v) => (v == null ? "–" : `${v}%`);
    const tone2 = (v) => (v == null ? "" : v >= 80 ? "good" : v >= 50 ? "mid" : "bad");
    const head = el("tr"); for (const h of ["직원", "모델", "완료/업무", "승인율", "반려", "막힘", "검증", "업무당 토큰"]) head.append(el("th", null, h));
    const rows = Object.values(data.agents).map((a) => {
      const s = data.stats[a.id] || {}, tr = el("tr");
      const name = el("td", "sc-name"); const dot = el("i", "o-dot"); dot.style.background = a.color; name.append(dot, a.name);
      name.title = "눌러서 세션 보기"; name.style.cursor = "pointer"; name.onclick = () => openSessions(a.id);
      const cell = (v, cls, title) => { const td = el("td", cls || "", v); if (title) td.title = title; return td; };
      tr.append(name,
        cell(a.model ? modelLabel(engineOf(a), a.model) : ENGINE[engineOf(a)], "sc-model", `${a.model || "CLI 기본"} · 추론 ${a.effort ? EFFORT_KO[a.effort] : "기본"}`),
        cell(`${s.done || 0}/${s.tasks || 0}`, "", s.canceled ? `취소 ${s.canceled}` : ""),
        cell(pct(s.approveRate), tone2(s.approveRate), `승인 ${s.approved || 0} · 반려 ${s.rejected || 0}`),
        cell(String(s.rejected || 0), s.rejected ? "bad" : ""),
        cell(String(s.blocked || 0), s.blocked ? "bad" : ""),
        cell(s.checks ? `${pct(s.checkRate)} (${s.checks})` : "–", tone2(s.checkRate), s.repaired ? `보고서 형식 고침 ${s.repaired}번` : ""),
        cell(s.avgIn == null ? "–" : `${kTok(s.avgIn)} / ${kTok(s.avgOut)}`, "", s.tokTasks ? `입력 / 출력 · 세션 기록 업무 ${s.tokTasks}개 · 누적 입력 ${kTok(s.inTok)}(캐시 ${kTok(s.cachedTok)})` : "세션 기록이 아직 없어요"));
      return tr;
    });
    const table = el("table", "scorecard"); table.append(el("thead"), el("tbody")); table.tHead.append(head); table.tBodies[0].append(...rows);
    box.replaceChildren(table, el("p", "o-hint", "승인율이 낮거나 반려·막힘이 잦으면 모델·강도를 올리고, 승인율이 높은데 토큰이 많으면 내려 보세요. 토큰은 세션 기록이 있는 업무만 셉니다."));
  }

  // ---------- 직원별 모델·추론 정도 (직원 탭) ----------
  function renderModels() {
    const box = $("model-cfg"); if (!data) return;
    if (box.contains(document.activeElement)) return;              // 고르는 중에는 3초 갱신으로 덮어쓰지 않는다
    box.replaceChildren(...Object.values(data.agents).map((a) => {
      const k = engineOf(a), row = el("form", "model-row");
      row.style.setProperty("--c", a.color);
      const inp = el("input"); inp.value = a.custom?.model || ""; inp.placeholder = a.defModel ? `기본: ${a.defModel}` : `${ENGINE[k]} 기본 모델`;
      inp.setAttribute("list", `models-${k}`); inp.spellcheck = false; inp.autocomplete = "off"; inp.title = "모델";
      const eff = el("select"), efforts = a.efforts || [];
      eff.append(new Option(!efforts.length ? "추론: 설정 불가" : a.defEffort ? `추론: 기본 (${EFFORT_KO[a.defEffort]})` : "추론: 기본", ""), ...efforts.map((v) => new Option(`추론: ${EFFORT_KO[v] || v} (${v})`, v)));
      eff.value = a.custom?.effort || ""; eff.disabled = !efforts.length;
      eff.title = efforts.length ? "추론 정도" : `${ENGINE[k]} CLI 는 추론 정도 옵션이 없어요`;
      const btn = el("button", "ghost", "저장"); btn.type = "submit";
      const sub = el("small", null, `${a.role} · ${ENGINE[k]}`); if (a.tuneWhy) sub.title = a.tuneWhy;
      row.append(el("b", null, a.name), sub, inp, eff, btn, ...(a.tuneWhy ? [el("em", "model-why", a.tuneWhy)] : []));
      if (a.notes?.length) {
        const ul = el("ul", "notes"); ul.append(el("li", "notes-h", `📝 기억 중인 사장님 피드백 ${a.notes.length}개`));
        for (const n of a.notes) {
          const li = el("li"); li.append(el("span", null, n.text));
          const x = el("button", "x", "×"); x.type = "button"; x.title = "이 피드백 잊게 하기";
          x.onclick = async () => { try { await api(`/api/agent/${a.id}/notes/delete`, { at: n.at }); a.notes = a.notes.filter((m) => m.at !== n.at); toast("지웠어요"); renderModels(); } catch (e) { toast(e.message, true); } };
          li.append(x); ul.append(li);
        }
        row.append(ul);
      }
      row.onsubmit = async (e) => {
        e.preventDefault();
        try {
          const r = await api(`/api/agent/${a.id}/settings`, { model: inp.value, effort: eff.value });
          a.custom = r; a.model = r.model || a.defModel; a.effort = r.effort || a.defEffort; document.activeElement?.blur(); renderPick();
          toast(`${a.name} → ${a.model || `${ENGINE[k]} 기본`} · 추론 ${a.effort ? EFFORT_KO[a.effort] : "기본"}`);
        } catch (err) { toast(err.message, true); }
      };
      return row;
    }));
  }
  // ---------- 지시창 모델 · 추론 강도 고르기 (Codex 식 칩 + 위로 열리는 메뉴) ----------
  // 이번 지시에만 적용. 직원마다 마지막에 고른 값을 기억하고, '기본'은 직원 탭 설정(없으면 CLI 기본)을 따른다.
  const MODEL_MENU = {
    claude: [["claude-fable-5-2", "Fable 5.2", "최상위 지능 · 비싸요 · 아주 어려운 일"], ["claude-opus-5-5", "Opus 5.5", "똑똑하고 경제적 · 설계·분배·논문 독해"], ["claude-sonnet-5-5", "Sonnet 5.5", "빠르고 탄탄해요 · 구현·조사"], ["claude-haiku-5-5", "Haiku 5.5", "가장 빨라요 · 간단한 수정"],
      ["opus", "Opus (최신)", ""], ["sonnet", "Sonnet (최신)", ""], ["haiku", "Haiku (최신)", ""]],
    gemini: [["gemini-3.8-flash", "Gemini 3.8 Flash", "기본 모델 · 최신"], ["gemini-3.5-flash", "Gemini 3.5 Flash", "이전 세대"], ["gemini-flash-lite-latest", "Flash Lite", "가볍고 빨라요"]],
    prospero: [],   // 로컬 모델 목록은 서버(/api/local-models)에서 채운다
    codex: [["gpt-6.2-sol", "GPT-6.2 Sol", "코딩 주력 · 구현·버그 수정"], ["gpt-6.2-astra", "GPT-6.2 Astra", "최고 지능 · 리뷰·어려운 문제"],
      ["gpt-6.1-terra", "GPT-6.1 Terra", "균형"], ["gpt-6-luna", "GPT-6 Luna", "빠르고 저렴 · 쉬운 작업"]],
  };
  const EFFORT_HINT = { minimal: "거의 생각 없이 바로", low: "빠르게", medium: "균형", high: "꼼꼼하게", xhigh: "아주 깊게", max: "끝까지 깊게 · 느려요", ultra: "가장 깊게 · 아주 느려요" };
  // 로컬 모델 목록 — 지시창 메뉴·직원 탭에 쓴다
  (async () => { try { const r = await api("/api/local-models"); MODEL_MENU.prospero = (r.models || []).map((m) => [m, m, /coder/.test(m) ? "코딩용" : "로컬"]);
    const dl = document.getElementById("models-prospero"); if (dl) dl.replaceChildren(...r.models.map((m) => Object.assign(document.createElement("option"), { value: m }))); } catch {} })();
  const pickKey = (id) => `gb.pick.${id}`;
  const getPick = (id) => { try { return JSON.parse(store.get(pickKey(id), "{}")) || {}; } catch { return {}; } };
  const setPick = (id, p) => store.set(pickKey(id), JSON.stringify(p));
  const modelLabel = (k, m) => (MODEL_MENU[k].find(([v]) => v === m)?.[1]) || m;
  function pickNow() {
    const a = data?.agents[sel.to]; if (!a) return null;
    const k = engineOf(a), p = getPick(a.id), efforts = a.efforts || [];
    const effort = efforts.includes(p.effort) ? p.effort : "";
    return { a, k, efforts, model: p.model || "", effort, meeting: a.id === "chiikawa" && typeof p.meeting === "boolean" ? p.meeting : null,
      showModel: p.model || a.model || "", showEffort: effort || a.effort || "" };
  }
  function renderPick() {
    const n = pickNow(), btn = $("pick-btn"); if (!n) return;
    const m = n.showModel ? modelLabel(n.k, n.showModel) : `${ENGINE[n.k]} 기본`;
    const e = n.showEffort ? EFFORT_KO[n.showEffort] : (n.efforts.length ? "기본" : "");
    btn.replaceChildren(el("span", "pick-ico", "✦"), el("span", "pick-m", m), ...(e ? [el("span", "pick-sep", "·"), el("span", "pick-e", e)] : []), el("span", "pick-car", "▾"));
    if (n.meeting !== null) btn.append(el("span", "pick-sep", "·"), el("span", "pick-e", n.meeting ? "회의" : "회의 생략"));
    btn.classList.toggle("custom", !!(n.model || n.effort || n.meeting !== null));
  }
  function drawPickMenu() {
    const n = pickNow(), menu = $("pick-menu"); if (!n) return;
    const item = (on, title, sub, fn) => {
      const b = el("button", "pick-item" + (on ? " on" : "")); b.type = "button"; b.setAttribute("role", "menuitemradio"); b.setAttribute("aria-checked", on);
      const t = el("span", "pi-t"); t.append(el("b", null, title)); if (sub) t.append(el("small", null, sub));
      b.append(t, el("span", "pi-check", on ? "✓" : "")); b.onclick = fn; return b;
    };
    const update = (patch) => { setPick(n.a.id, { model: n.model, effort: n.effort, meeting: n.meeting, ...patch }); renderPick(); drawPickMenu(); $("pick-menu").querySelector(".pick-item.on")?.focus(); };
    const kids = [el("div", "pick-head", `${n.a.name} · ${ENGINE[n.k]}`), el("div", "pick-sec", "모델")];
    kids.push(item(!n.model, "기본", n.a.model ? `직원 설정: ${modelLabel(n.k, n.a.model)}` : `${ENGINE[n.k]} CLI 기본 모델`, () => update({ model: "" })));
    for (const [v, label, sub] of MODEL_MENU[n.k]) kids.push(item(n.model === v, label, sub, () => update({ model: v })));
    const known = MODEL_MENU[n.k].some(([v]) => v === n.model);
    if (n.model && !known) kids.push(item(true, n.model, "직접 입력한 모델", () => {}));
    kids.push(item(false, "직접 입력…", "모델 ID 를 그대로 적어요", () => {
      const v = prompt(`${n.a.name}이(가) 쓸 모델 ID`, n.model || n.a.model || "");
      if (v == null) return;
      if (v.trim() && !/^[A-Za-z0-9._:\/\[\]-]{1,80}$/.test(v.trim())) return toast("모델 이름에는 영문·숫자·. _ - : / [ ] 만 쓸 수 있어요", true);
      update({ model: v.trim() });
    }));
    kids.push(el("div", "pick-sec", "추론 강도"));
    if (!n.efforts.length) kids.push(el("div", "pick-none", `${ENGINE[n.k]} CLI 는 추론 강도를 고를 수 없어요`));
    else {
      kids.push(item(!n.effort, "기본", n.a.effort ? `직원 설정: ${EFFORT_KO[n.a.effort]}` : "CLI 기본", () => update({ effort: "" })));
      for (const v of n.efforts) kids.push(item(n.effort === v, EFFORT_KO[v] || v, `${EFFORT_HINT[v] || ""} · ${v}`, () => update({ effort: v })));
    }
    if (n.a.id === "chiikawa") {
      kids.push(el("div", "pick-sec", "회의"));
      kids.push(item(n.meeting === null, "자동", "큰 지시만 회의 · 작은 일은 바로 분배", () => update({ meeting: null })));
      kids.push(item(n.meeting === true, "회의 열기", "여러 직원 의견 듣기 · 세션 6개 더 들어요", () => update({ meeting: true })));
      kids.push(item(n.meeting === false, "회의 생략", "치이카와가 바로 나눠요 · 토큰 절약", () => update({ meeting: false })));
    }
    kids.push(el("div", "pick-foot", "이번 지시에만 적용 · 기본값은 🐾 직원 탭에서"));
    menu.replaceChildren(...kids);
  }
  function togglePick(open) {
    const menu = $("pick-menu"); open = open ?? menu.hidden;
    menu.hidden = !open; $("pick-btn").setAttribute("aria-expanded", open);
    if (open) { drawPickMenu(); menu.querySelector(".pick-item.on")?.focus(); }
  }
  $("pick-btn").onclick = (e) => { e.stopPropagation(); togglePick(); };
  $("pick-menu").onclick = (e) => e.stopPropagation();
  document.addEventListener("click", () => { if (!$("pick-menu").hidden) togglePick(false); });
  $("pick-menu").onkeydown = (e) => {
    const items = [...$("pick-menu").querySelectorAll(".pick-item")], i = items.indexOf(document.activeElement);
    if (e.key === "Escape") { e.preventDefault(); togglePick(false); $("pick-btn").focus(); }
    else if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); items[(i + (e.key === "ArrowDown" ? 1 : items.length - 1)) % items.length]?.focus(); }
  };
  $("templates").replaceChildren(...TEMPLATES.map(([label, text]) => {
    const b = el("button", "chip", label); b.type = "button";
    b.onclick = () => { const t = $("boss-text"); t.value = text; t.focus(); t.setSelectionRange(t.value.length, t.value.length); };
    return b;
  }));
  // ---------- 첨부: 이미지(붙여넣기·끌어놓기·버튼) + 파일/폴더 지목(@) ----------
  const att = { images: [], refs: [] };
  const pid = () => sel.project || "workspace";
  function renderAttach() {
    const box = $("attach-strip");
    box.replaceChildren(
      ...att.images.map((im, i) => {
        const c = el("span", "att-img"); const img = el("img"); img.src = `/attachments/${encodeURIComponent(im.id)}`; img.alt = im.name;
        const x = el("button", "att-x", "×"); x.type = "button"; x.onclick = () => { att.images.splice(i, 1); renderAttach(); };
        c.append(img, x); c.title = im.name; return c;
      }),
      ...att.refs.map((r, i) => {
        const c = el("span", "att-ref", `${r.endsWith("/") ? "📁" : "📄"} ${r}`);
        const x = el("button", "att-x", "×"); x.type = "button"; x.onclick = () => { att.refs.splice(i, 1); renderAttach(); };
        c.append(x); return c;
      }));
    box.hidden = !att.images.length && !att.refs.length;
  }
  const addRef = (r) => { if (r && !att.refs.includes(r)) att.refs.push(r); renderAttach(); };
  async function uploadFiles(files) {
    for (const f of files) {
      if (!f.type.startsWith("image/")) { toast(`${f.name}: 이미지만 첨부할 수 있어요`, true); continue; }
      if (att.images.length >= 10) { toast("이미지는 10장까지예요", true); break; }
      const data = await new Promise((ok) => { const r = new FileReader(); r.onload = () => ok(r.result); r.readAsDataURL(f); });
      try { att.images.push(await api("/api/upload", { name: f.name || "screenshot.png", data })); renderAttach(); }
      catch (e) { toast(e.message, true); }
    }
  }
  $("btn-image").onclick = () => $("file-input").click();
  $("file-input").onchange = (e) => { uploadFiles([...e.target.files]); e.target.value = ""; };
  $("boss-text").addEventListener("paste", (e) => {
    const files = [...(e.clipboardData?.files || [])].filter((f) => f.type.startsWith("image/"));
    if (files.length) { e.preventDefault(); uploadFiles(files); toast("이미지를 붙였어요 🖼️"); }
  });
  const compose = $("compose");
  compose.addEventListener("dragover", (e) => { e.preventDefault(); compose.classList.add("drag"); });
  compose.addEventListener("dragleave", () => compose.classList.remove("drag"));
  compose.addEventListener("drop", (e) => { e.preventDefault(); compose.classList.remove("drag"); uploadFiles([...e.dataTransfer.files]); });

  // @멘션 자동완성
  const men = { list: [], i: 0, start: -1 };
  function mentionToken() {
    const t = $("boss-text"), upto = t.value.slice(0, t.selectionStart);
    const m = /(^|\s)@([^\s@]*)$/.exec(upto);
    return m ? { q: m[2], start: upto.length - m[2].length - 1 } : null;
  }
  async function updateMention() {
    const tok = mentionToken(), box = $("mention");
    if (!tok) { box.hidden = true; men.start = -1; return; }
    men.start = tok.start;
    try { men.list = await api(`/api/files/${encodeURIComponent(pid())}/search?q=${encodeURIComponent(tok.q)}`); } catch { men.list = []; }
    if (mentionToken()?.start !== tok.start) return;
    men.i = 0; drawMention();
  }
  function drawMention() {
    const box = $("mention");
    box.replaceChildren(...men.list.slice(0, 10).map((f, i) => {
      const li = el("li", i === men.i ? "on" : "", `${f.endsWith("/") ? "📁" : "📄"} ${f}`);
      li.onmousedown = (e) => { e.preventDefault(); pickMention(f); };
      return li;
    }));
    box.hidden = !men.list.length;
  }
  function pickMention(f) {
    const t = $("boss-text"), pos = t.selectionStart;
    t.value = t.value.slice(0, men.start) + "@" + f + " " + t.value.slice(pos);
    const np = men.start + f.length + 2; t.setSelectionRange(np, np); t.focus();
    addRef(f); $("mention").hidden = true; men.start = -1;
  }
  $("boss-text").addEventListener("input", updateMention);
  $("boss-text").addEventListener("blur", () => setTimeout(() => ($("mention").hidden = true), 150));

  // 파일 탐색기
  const fb = { path: "", picked: new Set() };
  async function fbOpen(rel = "") {
    try {
      const t = await api(`/api/files/${encodeURIComponent(pid())}/tree?path=${encodeURIComponent(rel)}`);
      fb.path = t.path === "" ? "" : t.path;
      $("fb-proj").textContent = projName(sel.project) || "회사 작업 폴더";
      const parts = fb.path ? fb.path.split("/") : [];
      $("fb-crumbs").replaceChildren(...[["🏠", ""], ...parts.map((p, i) => [p, parts.slice(0, i + 1).join("/")])].map(([n, p], i, a) => {
        const b = el("button", "crumb", n); b.onclick = () => fbOpen(p);
        return i < a.length - 1 ? [b, el("span", "crumb-sep", "/")] : [b];
      }).flat());
      $("fb-list").replaceChildren(...(t.entries.length ? t.entries.map((e) => {
        const li = el("li", "fb-row" + (e.heavy ? " heavy" : ""));
        const key = e.dir ? e.path + "/" : e.path;
        const cb = el("input"); cb.type = "checkbox"; cb.checked = fb.picked.has(key);
        cb.onclick = (ev) => { ev.stopPropagation(); cb.checked ? fb.picked.add(key) : fb.picked.delete(key); fbCount(); };
        const name = el("span", "fb-name", `${e.dir ? "📁" : e.image ? "🖼️" : "📄"} ${e.name}`);
        li.append(cb, name);
        if (!e.dir) li.append(el("small", null, e.size > 1024 ? `${Math.round(e.size / 1024)}KB` : `${e.size}B`));
        li.onclick = () => (e.dir ? fbOpen(e.path) : fbPreview(e));
        return li;
      }) : [el("li", "empty", "빈 폴더예요")]));
      $("fb-preview").replaceChildren(el("p", "empty", "파일을 누르면 미리 볼 수 있어요"));
      fbCount();
      if (!$("fb-dlg").open) $("fb-dlg").showModal();
    } catch (e) { toast(e.message, true); }
  }
  async function fbPreview(e) {
    const box = $("fb-preview");
    box.replaceChildren(el("p", "empty", "불러오는 중…"));
    const head = el("div", "fb-ph"); head.append(el("b", null, e.path));
    const pick = el("button", "ghost sm", "이 파일 지목"); pick.onclick = () => { fb.picked.add(e.path); fbCount(); fbOpen(fb.path); };
    head.append(pick);
    if (e.image) {
      const img = el("img"); img.src = `/api/files/${encodeURIComponent(pid())}/raw?path=${encodeURIComponent(e.path)}`;
      box.replaceChildren(head, img); return;
    }
    try {
      const p = await api(`/api/files/${encodeURIComponent(pid())}/preview?path=${encodeURIComponent(e.path)}`);
      if (p.kind === "text") box.replaceChildren(head, el("pre", null, p.text + (p.cut ? "\n\n… (앞부분만 보여요)" : "")));
      else box.replaceChildren(head, el("p", "empty", "미리 볼 수 없는 파일이에요"));
    } catch (er) { box.replaceChildren(head, el("p", "empty", er.message)); }
  }
  const fbCount = () => { $("fb-count").textContent = fb.picked.size ? `${fb.picked.size}개 선택됨` : "체크한 파일·폴더를 직원에게 보여 줘요"; };
  $("btn-files").onclick = () => { fb.picked = new Set(att.refs); fbOpen(""); };
  $("fb-close").onclick = () => $("fb-dlg").close();
  $("fb-here").onclick = () => { addRef(fb.path ? fb.path + "/" : "./"); $("fb-dlg").close(); toast("폴더를 지목했어요"); };
  $("fb-add").onclick = () => { att.refs = [...fb.picked]; renderAttach(); $("fb-dlg").close(); if (fb.picked.size) toast(`${fb.picked.size}개 지목했어요`); };

  async function send() {
    const text = $("boss-text").value.trim();
    if (!text) { $("boss-text").focus(); return; }
    const a = data?.agents[sel.to], lim = a ? data.limits?.[engineOf(a)] : null;
    const low = windows(engineOf(a), lim).map(([n, w]) => [n, w?.left]).filter(([, v]) => v != null && v <= 5);
    if (low.length && !confirm(`${a.name}이(가) 쓰는 ${ENGINE[engineOf(a)]} 한도가 ${low.map(([n, v]) => `${n} ${v}%`).join(", ")} 남았어요. 그래도 보낼까요?`)) return;
    $("boss-send").disabled = true;
    try {
      const pk = pickNow() || {};
      const t = await api("/api/request", { text, project: sel.project || null, to: sel.to, run: true, images: att.images.map((i) => i.id), refs: att.refs, model: pk.model || "", effort: pk.effort || "", ...(typeof pk.meeting === "boolean" ? { meeting: pk.meeting } : {}) });
      $("boss-text").value = ""; att.images = []; att.refs = []; renderAttach();
      toast(`${t.id} 전달! ${agentName(sel.to)}${sel.to === "chiikawa" ? "가 팀에 나눠줄게요" : "가 시작해요"}`);
      load();
    } catch (e) { toast(e.message, true); }
    $("boss-send").disabled = false;
  }
  $("boss-form").onsubmit = (e) => { e.preventDefault(); send(); };
  $("boss-text").onkeydown = (e) => {
    if (!$("mention").hidden && men.list.length) {
      if (e.key === "ArrowDown") { e.preventDefault(); men.i = (men.i + 1) % Math.min(10, men.list.length); return drawMention(); }
      if (e.key === "ArrowUp") { e.preventDefault(); men.i = (men.i + Math.min(10, men.list.length) - 1) % Math.min(10, men.list.length); return drawMention(); }
      if ((e.key === "Enter" && !e.ctrlKey) || e.key === "Tab") { e.preventDefault(); return pickMention(men.list[men.i]); }
      if (e.key === "Escape") { $("mention").hidden = true; return; }
    }
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); send(); }
  };
  renderAttach();

  function taskRow(t, withRun) {
    const li = el("li", "trow");
    li.dataset.id = t.id;
    const [label, color] = ST[t.status] || [t.status, "#999"];
    const dot = el("i", "o-dot"); dot.style.background = agentColor(t.assignee);
    const main = el("div", "t-main");
    main.append(el("span", "t-title", `${t.id} ${t.title}`));
    const tune = [t.model, t.effort && (EFFORT_KO[t.effort] || t.effort)].filter(Boolean).join(" · ");
    const ss = t.sessions?.[t.assignee];
    const meta = el("small", null, `${agentName(t.assignee)}${tune ? ` · ✦ ${tune}` : ""}${ss ? ` · 💬${ss.turns}` : ""}${t.project ? ` · 📁 ${projName(t.project)}` : ""} · ${ago(t.updatedAt)}`);
    main.append(meta);
    const pill = el("span", "pill", label); pill.style.color = color; pill.style.borderColor = color;
    li.append(dot, main, pill);
    if (withRun && ["todo", "blocked"].includes(t.status)) {
      const b = el("button", "ghost sm", t.status === "blocked" ? "↻ 다시" : "▶ 실행"); b.type = "button";
      b.onclick = async (e) => { e.stopPropagation(); try { await api(`/api/task/${t.id}/run`, {}); toast(`${t.id} 시작!`); load(); } catch (er) { toast(er.message, true); } };
      li.append(b);
    }
    if (["todo", "doing", "blocked", "waiting"].includes(t.status) || (t.status === "done" && data.tasks.some((k) => k.parent === t.id && ["todo", "doing"].includes(k.status)))) {
      const c = el("button", "ghost sm cancel", "■ 취소"); c.type = "button";
      c.title = t.status === "doing" ? "진행 중인 작업을 멈춰요 (하위 업무도 함께). 그때까지 바뀐 파일은 그대로 남아요" : "이 업무(와 하위 업무)를 취소해요";
      c.onclick = (e) => { e.stopPropagation(); cancelTask(t); };
      li.append(c);
    }
    li.title = t.note ? `${t.desc || t.title}\n\n결과: ${t.note}` : t.desc || t.title;
    if (t.report) {
      const link = el("button", "task-report", `${t.id} ${t.title}`); link.type = "button";
      link.title = "보고서 열기"; link.onclick = (e) => { e.stopPropagation(); openReport(t.report); };
      main.firstChild.replaceWith(link);
      li.classList.add("click"); li.onclick = () => openReport(t.report);
    }
    return li;
  }
  async function cancelTask(t) {
    const kids = data.tasks.filter((k) => k.parent === t.id && ["todo", "doing", "blocked", "waiting"].includes(k.status));
    const msg = `${t.id} "${t.title}"\n${t.status === "doing" ? `${agentName(t.assignee)}이(가) 하고 있는 작업을 멈출까요?` : "이 업무를 취소할까요?"}${kids.length ? `\n하위 업무 ${kids.map((k) => k.id).join(", ")}도 함께 취소돼요.` : ""}\n\n그때까지 바뀐 파일은 되돌리지 않아요.`;
    if (!confirm(msg)) return;
    try { const r = await api(`/api/task/${t.id}/cancel`, {}); toast(`취소했어요: ${r.stopped.join(", ")}`); load(); } catch (e) { toast(e.message, true); }
  }
  function renderRecent() {
    if (!data) return;
    const ts = data.tasks.filter((t) => t.from === "boss" && (t.project || "") === (sel.project || "")).slice(-6).reverse();
    const kids = (t) => data.tasks.filter((x) => x.parent === t.id);
    $("recent").replaceChildren(...(ts.length ? ts.flatMap((t) => [taskRow(t), ...kids(t).map((k) => { const r = taskRow(k); r.classList.add("child"); return r; })])
      : [el("li", "empty", "이 프로젝트에 내린 지시가 아직 없어요")]));
  }

  // ---------- 프로젝트 탭 ----------
  const briefOpen = new Set();
  function renderProjects() {
    const focused = document.activeElement.closest?.("#projects li[data-id]");
    const focusedId = focused?.dataset.id, focusedIndex = focused ? [...focused.querySelectorAll("button")].indexOf(document.activeElement) : -1;
    const list = projects.filter((p) => matches(filters.projectQuery, [p.name, p.path]) &&
      (filters.projectStatus === "all" || (filters.projectStatus === "active" && p.open > 0) ||
       (filters.projectStatus === "dirty" && p.info?.dirty > 0) || (filters.projectStatus === "missing" && p.info?.exists === false)));
    setCount("project-count", `등록 프로젝트 ${list.length} / ${projects.length}개`);
    $("projects").replaceChildren(...(list.length ? list.map((p) => {
      const li = el("li");
      li.dataset.id = p.id;
      const c = projCard(p, false);
      const act = el("div", "pc-act");
      const order = el("button", "primary sm", "💬 지시하기"); order.onclick = () => { sel.project = p.id; store.set("gb.project", p.id); renderProjectSelect(); renderRecent(); tab("order"); $("boss-text").focus(); };
      const open = el("button", "ghost sm", "📂 열기"); open.onclick = () => api(`/api/projects/${encodeURIComponent(p.id)}/open`, {});
      const rm = el("button", "ghost sm danger", "목록에서 빼기"); rm.onclick = async () => { if (!confirm(`${p.name} 을(를) 목록에서 뺄까요? (폴더는 지우지 않아요)`)) return; await api(`/api/projects/${encodeURIComponent(p.id)}/remove`, {}); loadProjects(); };
      const chk = el("button", "ghost sm", p.check ? `🧪 ${p.check}` : "🧪 검증 명령 설정");
      chk.title = "보고 전에 하네스가 직접 돌릴 명령 (예: npm test). 실패하면 직원이 한 번 고쳐 와요";
      chk.onclick = async () => {
        const v = prompt(`${p.name} — 보고 전에 하네스가 돌릴 검증 명령 (비우면 끔)\n예: npm test · node --test · pnpm -r build`, p.check || "");
        if (v == null) return;
        try { await api(`/api/projects/${encodeURIComponent(p.id)}/check`, { check: v }); toast(v.trim() ? `검증 명령: ${v.trim()}` : "검증을 껐어요"); loadProjects(); } catch (e) { toast(e.message, true); }
      };
      const br = p.brief || [];
      const bt = el("button", "ghost sm", `📘 브리핑 ${br.length}`); bt.title = "동료들이 이 프로젝트에서 알아낸 것 — 다음 지시에 붙어서 탐색 토큰을 아껴요";
      bt.onclick = () => { briefOpen.has(p.id) ? briefOpen.delete(p.id) : briefOpen.add(p.id); renderProjects(); };
      act.append(order, open, chk, bt, el("span", "sp"), rm);
      if (briefOpen.has(p.id)) {
        const ul = el("ul", "brief");
        for (const b of br) { const li = el("li"); li.append(el("span", null, b.text), el("small", null, `${b.from === "boss" ? "사장님" : agentName(b.from)}${b.task ? ` · ${b.task}` : ""}`));
          const x = el("button", "x", "×"); x.type = "button"; x.title = "지우기"; x.onclick = async () => { await api(`/api/projects/${encodeURIComponent(p.id)}/brief`, { remove: b.at }); loadProjects(); }; li.append(x); ul.append(li); }
        if (!br.length) ul.append(el("li", "hint", "아직 없어요. 직원들이 보고서에 남기면 쌓여요."));
        const add = el("button", "ghost sm", "＋ 직접 적기"); add.type = "button";
        add.onclick = async () => { const v = prompt("직원들이 알아야 할 이 프로젝트의 사실 (예: 테스트는 npm test, 빌드는 pnpm -r build)"); if (v?.trim()) { await api(`/api/projects/${encodeURIComponent(p.id)}/brief`, { add: v.trim() }); loadProjects(); } };
        c.append(ul, add);
      }
      if (p.open) { const badge = el("span", "tag info", `▶ 진행 ${p.open}`); badge.title = "아직 완료되지 않은 업무 수"; c.querySelector(".pc-top").append(badge); }
      c.append(act); li.append(c);
      return li;
    }) : [el("li", "empty", projects.length ? "조건에 맞는 프로젝트가 없어요. 검색어나 상태를 바꾸거나 초기화해 주세요." : "아직 등록된 프로젝트가 없어요. 폴더를 골라 주세요!")]));
    if (focusedId && focusedIndex >= 0) {
      const row = [...$("projects").children].find((li) => li.dataset.id === focusedId);
      (row?.querySelectorAll("button")[focusedIndex] || $("project-search")).focus({ preventScroll: true });
    }
  }
  $("project-search").oninput = (e) => { filters.projectQuery = e.target.value; renderProjects(); };
  $("project-status").onchange = (e) => { filters.projectStatus = e.target.value; renderProjects(); };
  $("project-reset").onclick = () => {
    filters.projectQuery = ""; filters.projectStatus = "all";
    $("project-search").value = ""; $("project-status").value = "all"; renderProjects(); $("project-search").focus();
  };
  function renderDiscover() {
    $("discover").replaceChildren(...(discovered.length ? discovered.map((d) => {
      const li = el("li", "drow");
      const m = el("div", "t-main"); m.append(el("span", "t-title", d.name), el("small", null, d.path));
      const b = el("button", "ghost sm", "＋ 추가"); b.onclick = () => addProject(d.path);
      li.append(m, b); return li;
    }) : [el("li", "empty", "찾은 프로젝트가 없어요")]));
  }
  async function addProject(p) {
    try { const r = await api("/api/projects", { path: p }); toast(`📁 ${r.name} 등록!`); sel.project = r.id; store.set("gb.project", r.id); await loadProjects(); loadDiscover(true); }
    catch (e) { toast(e.message, true); }
  }
  $("pick-folder").onclick = async () => {
    $("pick-folder").disabled = true; toast("폴더 선택 창이 열렸어요 (작업 표시줄을 확인하세요)");
    try { const r = await api("/api/pick-folder", {}); if (r.path) await addProject(r.path); } catch (e) { toast(e.message, true); }
    $("pick-folder").disabled = false;
  };
  $("path-form").onsubmit = (e) => { e.preventDefault(); const v = $("path-input").value.trim(); if (v) { addProject(v); $("path-input").value = ""; } };
  $("refresh-proj").onclick = () => { loadProjects(); loadDiscover(true); };

  // ---------- 보고서 탭 ----------
  function renderReports() {
    const all = data.reports.slice().reverse();
    const waiting = all.filter((r) => r.status === "submitted");
    $("rep-badge").hidden = !waiting.length; $("rep-badge").textContent = waiting.length;
    const list = sel.repFilter === "all" ? all : waiting;
    $("reports").replaceChildren(...(list.length ? list.slice(0, 40).map((r) => {
      const li = el("li", `trow click rep-${r.status}${r.failed ? " failed" : ""}${r.kind === "minutes" ? " rep-minutes" : ""}`);
      const dot = el("i", "o-dot"); dot.style.background = agentColor(r.from);
      const m = el("div", "t-main");
      m.append(el("span", "t-title", r.title), el("small", null, `${agentName(r.from)}${r.project ? ` · 📁 ${projName(r.project)}` : ""}${r.changes?.length ? ` · 파일 ${r.changes.length}개` : ""} · ${ago(r.createdAt)}`));
      const pill = el("span", "pill" + (r.kind === "minutes" ? " minutes" : ""), r.kind === "minutes" ? (r.status === "submitted" ? "회의록" : "확인함") : r.status === "submitted" ? (r.failed ? "막힘" : "NEW") : r.status === "approved" ? "승인" : "반려");
      li.append(dot, m, pill); li.onclick = () => openReport(r.id);
      return li;
    }) : [el("li", "empty", sel.repFilter === "all" ? "보고서가 없어요" : "확인할 보고서가 없어요 🎉")]));
  }
  $("rep-filter").querySelectorAll("button").forEach((b) => (b.onclick = () => {
    sel.repFilter = b.dataset.f; $("rep-filter").querySelectorAll("button").forEach((x) => x.classList.toggle("on", x === b)); renderReports();
  }));
  // ---------- 보고서 보기 ----------
  // 버튼이 하는 일 — 화면에 그대로 보여 준다
  const EXPLAIN = {
    approve: "<b>승인</b> = 결과를 받아들이고 업무를 <b>완료</b>로 표시해요. 파일은 이미 바뀌어 있고, <b>git 커밋은 하지 않아요</b>. 커밋은 나중에 직접 하시면 돼요.",
    commit: "<b>승인하고 커밋</b> = 승인 + <b>이 업무에서 바뀐 파일만</b> 골라 git 커밋해요. 다른 미커밋 변경은 건드리지 않아요. (push 는 하지 않아요)",
    reject: "<b>반려</b> = 업무를 <b>할 일</b>로 되돌리고, 적은 코멘트를 다음 지시에 붙여요. <b>바뀐 파일은 자동으로 되돌리지 않아요</b>.",
    redo: "<b>반려하고 다시 시키기</b> = 반려 + 코멘트를 붙여서 같은 직원이 <b>바로 다시</b> 일해요. 지금 바뀐 파일 위에서, <b>지난 대화(세션)를 이어서</b> 고쳐요 — 처음부터 다시 탐색하지 않아 토큰이 덜 들어요. 처음부터 하려면 ‘새 세션으로’를 체크하세요.",
    minutes: "회의록은 <b>확인</b>만 하면 돼요. 업무는 회의 직후 이미 나눠져서 진행 중이에요.",
  };
  const STAT = { done: ["완료", "#2f9e5b"], partial: ["일부 완료", "#e0a12b"], blocked: ["막힘", "#e5484d"] };
  let diffShown = false;
  function section(icon, title, items, cls = "") {
    if (!items?.length) return null;
    const s = el("div", `rsec ${cls}`); s.append(el("h4", null, `${icon} ${title}`));
    const ul = el("ul"); for (const x of items) ul.append(typeof x === "string" ? el("li", null, x) : x); s.append(ul);
    return s;
  }
  function renderThread(r) {
    const box = $("rep-thread"); box.replaceChildren();
    const fbs = r.feedbacks || [];
    if (fbs.length || r.rewriting || r.rewrites?.length) {
      box.append(el("h4", null, "📝 사장님 피드백"));
      for (const f of fbs) { const b = el("div", "msg me fb"); b.append(el("b", null, `사장님 · ${ago(f.at)}${f.remember ? " · 직원이 기억함" : ""}`), el("p", null, f.text)); box.append(b); }
      if (r.rewriting) box.append(el("p", "hint typing", `${agentName(r.from)}이(가) 피드백대로 보고서를 다시 쓰는 중… (1~2분)`));
      else if (r.rewrites?.length) box.append(el("p", "hint", `✍️ 피드백 반영해서 다시 쓴 보고서예요 (${r.rewrites.length}번째 · ${ago(r.rewrittenAt)})`));
    }
    const th = r.thread || [];
    if (!th.length) return;
    box.append(el("h4", null, "💬 질문과 답변"));
    for (const m of th) {
      const b = el("div", `msg ${m.from === "boss" ? "me" : "them"}`);
      if (m.from !== "boss") b.style.borderColor = agentColor(m.from);
      b.append(el("b", null, m.from === "boss" ? "사장님" : agentName(m.from)), el("p", null, m.text));
      box.append(b);
    }
    if (th.at(-1).from === "boss") box.append(el("p", "hint typing", `${agentName(r.from)}이(가) 답을 찾는 중… (프로젝트를 확인하느라 1~2분 걸릴 수 있어요)`));
  }
  // 보고서 전체(본문 포함)는 열 때만 받는다 — 목록(/api/company?lite=1)엔 본문이 없다. 같은 버전(v)이면 다시 받지 않는다
  const repFull = new Map();
  async function fullReport(id) {
    const lite = data?.reports.find((x) => x.id === id); if (!lite) return null;
    const c = repFull.get(id); if (c && c.v === lite.v) return c;
    const r = await api(`/api/report/${id}`); repFull.set(id, r); return r;
  }
  function openReport(id) { fullReport(id).then((r) => { if (r) showReport(r); }).catch((e) => toast(e.message, true)); }
  function showReport(r) {
    const id = r.id;
    openId = id; diffShown = false;
    const s = r.structured, minutes = r.kind === "minutes";
    $("rep-who").textContent = agentName(r.from); $("rep-who").style.background = agentColor(r.from);
    $("rep-title").textContent = r.title;
    const st = minutes ? ["회의록", "#2f7d5b"] : r.failed ? STAT.blocked : s ? STAT[s.status] : null;
    $("rep-status").textContent = st ? st[0] : ""; $("rep-status").style.cssText = st ? `color:${st[1]};border-color:${st[1]}` : "display:none";
    $("rep-meta").textContent = [r.id, r.task, r.project && `📁 ${projName(r.project)}`, ago(r.createdAt),
      r.status === "approved" ? (r.commit ? `✅ 승인 · 커밋 ${r.commit}` : "✅ 승인됨") : r.status === "rejected" ? "↩️ 반려됨" : null,
      r.comment && `코멘트: ${r.comment}`, sessText(data.tasks.find((t) => t.id === r.task)?.sessions?.[r.from])].filter(Boolean).join(" · ");
    $("rep-fresh").checked = false;
    $("rep-greet").textContent = s?.greeting || "";
    $("rep-close").textContent = s?.closing || "";
    $("rep-headline").textContent = s?.headline || "";
    $("rep-headline").hidden = !s;
    const secs = [];
    if (s) {
      if (s.answer) { const a = el("div", "rsec answer"); a.append(el("h4", null, "💡 답"), el("p", null, s.answer)); secs.push(a); }
      if (s.criteria?.length) secs.push(section("🎯", `완료 기준 ${s.criteria.filter((c) => c.met === true).length}/${s.criteria.length}`, s.criteria.map((c) => {
        const li = el("li", `crit ${c.met === true ? "met" : c.met === false ? "unmet" : ""}`);
        li.append(el("b", null, `${c.met === true ? "✅" : c.met === false ? "❌" : "•"} ${c.item}`)); if (c.evidence) li.append(el("small", null, c.evidence)); return li;
      }), "criteria"));
      secs.push(section("✅", "한 일", s.did));
      // 결정할 것 — 선택지를 누르면 그 결정으로 같은 직원에게 이어서 시킨다
      secs.push(section("🙋", "사장님이 정할 것", (s.decide || []).map((d) => {
        if (typeof d === "string") return d;
        const li = el("li", "decide-item"); li.append(el("b", null, d.q));
        if (d.recommend) li.append(el("small", null, `추천: ${d.recommend}${d.why ? ` — ${d.why}` : ""}`));
        if (d.options?.length && canFollow(r)) {
          const row = el("div", "decide-opts");
          for (const o of d.options) { const b = el("button", "ghost sm" + (o === d.recommend ? " rec" : ""), o); b.type = "button"; b.title = "이 결정으로 이어서 진행시켜요"; b.onclick = () => follow(r, `사장님 결정: ${d.q} → "${o}". 이대로 진행해 줘.`, b); row.append(b); }
          li.append(row);
        }
        return li;
      }), "decide"));
      if (s.verdict || s.findings?.length) {
        const V = { correct: ["✅ 머지해도 됨", "ok"], "needs-fix": ["🛠 고쳐야 함", "fail"], unsure: ["❔ 판단 보류", "hold"] }[s.verdict] || ["리뷰", "hold"];
        const box = el("div", "rsec findings"); box.append(el("h4", null, `🔎 리뷰 — `), el("span", `verdict ${V[1]}`, V[0]));
        // 지적을 고칠 사람: 그 파일을 바꾼 동료 (없으면 같이 분배된 첫 동료)
        const me = data.tasks.find((t) => t.id === r.task), sibs = me?.parent ? data.tasks.filter((t) => t.parent === me.parent && t.id !== me.id && !t.review && t.assignee !== "rakko") : [];
        const fixer = (file) => { for (const t of sibs) { const rr = data.reports.filter((x) => x.task === t.id).at(-1); if (rr?.changes?.some((c) => c.file === file)) return t; } return sibs[0]; };
        for (const f of s.findings || []) {
          const row = el("div", `finding ${f.priority}`);
          row.append(el("span", `prio ${f.priority}`, f.priority), el("b", null, f.title));
          if (f.file) row.append(el("code", null, `${f.file}${f.line ? `:${f.line}` : ""}`));
          if (f.why) row.append(el("p", null, f.why));
          if (f.fix) row.append(el("p", "fix", `→ ${f.fix}`));
          const t = fixer(f.file);
          if (t) { const b = el("button", "ghost sm", `→ ${agentName(t.assignee)}에게 고치게 하기`); b.type = "button";
            b.onclick = async () => { try { const n = await api("/api/request", { text: `리뷰 지적 고쳐줘 [${f.priority}] ${f.title}\n파일: ${f.file}${f.line ? `:${f.line}` : ""}\n문제: ${f.why}\n고칠 방법: ${f.fix}\n(리뷰 ${r.id}, 원래 업무 ${t.id})`, to: t.assignee, project: r.project || null }); toast(`${n.id} → ${agentName(t.assignee)}`); load(); } catch (e) { toast(e.message, true); } };
            row.append(b); }
          box.append(row);
        }
        if (!(s.findings || []).length) box.append(el("p", "hint", "고칠 만한 문제를 찾지 못했어요"));
        secs.push(box);
      }
      if (s.risks?.length) secs.push(section("⚠️", "남은 위험", s.risks, "risks"));
      if (s.learned?.length) secs.push(section("📘", "프로젝트 브리핑에 남긴 것", s.learned, "learned"));
      secs.push(section("🔍", "확인 방법", s.verify));
      if (s.commit) { const c = el("p", `commit-hint ${s.commit.safe ? "ok" : "hold"}`, `${s.commit.safe ? "✅ 커밋해도 됨" : "⏸ 커밋 보류"}${s.commit.why ? ` — ${s.commit.why}` : ""}`); secs.push(c); }
      // 다음 제안마다 '이어서' 버튼 — 누르면 같은 직원이 방금 세션을 이어서 진행
      secs.push(section("➡️", "다음 제안", canFollow(r) ? s.next.map((x) => {
        const li = el("li", "next-item"); li.append(el("span", null, x));
        const b = el("button", "ghost sm next-go", "▶ 이어서"); b.type = "button"; b.title = `${agentName(r.from)}에게 이 일을 이어서 맡겨요`;
        b.onclick = () => follow(r, x, b); li.append(b); return li;
      }) : s.next, "next"));
    }
    if (r.check) {
      const c = r.check, box = el("div", `rsec check ${c.ok ? "ok" : "fail"}`);
      box.append(el("h4", null, `🧪 하네스 검증 ${c.ok ? "통과" : `실패 (exit ${c.code})`} — ${c.cmd} · ${(c.ms / 1000).toFixed(1)}초${c.retried ? " · 실패 후 한 번 고쳐 옴" : ""}`));
      if (c.tail) { const d = el("details"); d.append(el("summary", null, "출력 보기"), el("pre", null, c.tail)); box.append(d); }
      secs.unshift(box);
    } else if (r.project && !r.kind && projects.find((p) => p.id === r.project && !p.check) && (r.changes || []).length) {
      secs.unshift(el("p", "hint", "🧪 이 프로젝트엔 검증 명령이 없어서 하네스가 결과를 직접 확인하지 않았어요 (프로젝트 탭에서 설정)"));
    }
    if (r.repaired) secs.unshift(el("p", "hint", "📐 처음 보고서 형식이 틀려서 하네스가 다시 받아 정리했어요"));
    if (r.failure) {
      const f = r.failure, box = el("div", "rsec check fail");
      box.append(el("h4", null, `⛔ ${f.title}`), el("p", null, f.detail), el("p", "hint", `할 수 있는 것: ${f.action}`));
      const t = data.tasks.find((x) => x.id === r.task);
      if (t && t.status === "blocked") {
        const row = el("div", "decide-opts");
        const alt = Object.values(data.agents).filter((a) => a.id !== r.from && a.id !== "chiikawa" && !windows(engineOf(a), data.limits?.[engineOf(a)]).some(([, w]) => w?.left != null && w.left <= 5) && engineOf(a) !== engineOf(data.agents[r.from]));
        for (const a of alt.slice(0, 4)) { const b = el("button", "ghost sm", `→ ${a.name}에게 넘기기`); b.type = "button"; b.title = `${a.role} · ${ENGINE[engineOf(a)]}`;
          b.onclick = async () => { if (!confirm(`${t.id}를 ${a.name}(${ENGINE[engineOf(a)]})에게 넘겨서 다시 시킬까요?`)) return; try { await api(`/api/task/${t.id}/reassign`, { to: a.id }); toast(`${a.name}에게 넘겼어요`); $("rep-dlg").close(); load(); } catch (e) { toast(e.message, true); } };
          row.append(b); }
        const again = el("button", "ghost sm", "↻ 다시"); again.type = "button"; again.onclick = async () => { try { await api(`/api/task/${t.id}/run`, {}); toast("다시 시작해요"); $("rep-dlg").close(); load(); } catch (e) { toast(e.message, true); } };
        row.append(again); box.append(row);
      }
      secs.unshift(box);
    }
    if (r.kind === "clarify" && r.ask) {
      const box = el("div", "rsec answer"); box.append(el("h4", null, `❓ ${r.ask.q}`));
      if (r.ask.goal) box.append(el("small", null, `치이카와가 이해한 목표: ${r.ask.goal}`));
      if (r.status === "submitted") {
        const row = el("div", "decide-opts");
        for (const o of r.ask.options || []) { const b = el("button", "ghost sm", o); b.type = "button"; b.onclick = () => clarify(r, o); row.append(b); }
        const f = el("form", "row"); const inp = el("input"); inp.placeholder = "직접 답하기"; const go = el("button", "primary sm", "답하기"); f.append(inp, go);
        f.onsubmit = (e) => { e.preventDefault(); if (inp.value.trim()) clarify(r, inp.value.trim()); };
        box.append(row, f);
      } else box.append(el("p", "hint", `답: ${(r.thread || []).filter((m) => m.from === "boss").at(-1)?.text || ""}`));
      secs.unshift(box);
    }
    $("rep-sections").replaceChildren(...secs.filter(Boolean));
    $("rep-body").textContent = s ? "" : (r.body || "(내용 없음)").replace(/\n\n— 바뀐 파일[\s\S]*$/, "");
    $("rep-body").hidden = !!s;
    // 바뀐 파일 — 직원 설명 + 줄 수 + 원래 미커밋 변경이 섞였는지
    const what = new Map((s?.files || []).map((f) => [f.path.replace(/\\/g, "/").replace(/^\.\//, ""), f.what]));
    const ch = (r.changes || []).filter((c) => c.kind !== "reverted");
    const fbox = $("rep-files"); fbox.replaceChildren();
    if (ch.length) {
      const head = el("div", "rf-head"); head.append(el("h4", null, `📁 바뀐 파일 ${ch.length}개`));
      if (r.project) { const b = el("button", "ghost sm", "변경 내용 보기"); b.type = "button"; b.onclick = () => toggleDiff(r); head.append(b); }
      fbox.append(head);
      for (const c of ch.slice(0, 40)) {
        const row = el("div", `rf ${c.kind}`);
        row.append(el("span", "rf-k", { added: "＋", deleted: "－", modified: "✎" }[c.kind] || "•"), el("code", null, c.file));
        if (c.add != null || c.del != null) { const n = el("span", "rf-n"); n.append(el("i", "add", `+${c.add || 0}`), el("i", "del", `−${c.del || 0}`)); row.append(n); }
        const w = what.get(c.file) || [...what].find(([p]) => c.file.endsWith(p) || p.endsWith(c.file))?.[1];
        if (w) row.append(el("small", null, w));
        if (c.preDirty) row.append(el("small", "warn", "⚠ 원래 있던 미커밋 변경과 섞여 있어요 (커밋하면 같이 들어가요)"));
        fbox.append(row);
      }
    } else if (s?.files?.length) {
      fbox.append(section("📁", "바꾼 파일 (직원 보고)", s.files.map((f) => `${f.path} — ${f.what}`)));
    }
    $("rep-diff-wrap").hidden = true;
    renderThread(r);
    // 버튼
    const pending = r.status === "submitted";
    const hasCommit = !!r.project && ch.length > 0 && !minutes && !r.failed;
    document.querySelectorAll("#rep-actions [data-act]").forEach((b) => {
      const a = b.dataset.act;
      b.hidden = !pending || (minutes && a !== "approve") || (a === "commit" && !hasCommit);
      if (a === "approve") b.textContent = minutes ? "확인했어요 👍" : "승인 👍";
    });
    $("rep-comment").hidden = !pending || minutes;
    $("rep-comment").value = "";
    $("rep-ask").hidden = minutes || !r.task;
    $("rep-follow").hidden = !canFollow(r);
    $("rep-fb").hidden = minutes || !r.task || r.kind === "clarify";
    if (r.kind === "clarify") { $("rep-ask").hidden = true; $("rep-follow").hidden = true; } lastRewrite = r.rewrittenAt || null;
    $("rep-open").hidden = !r.project;
    $("rep-explain").innerHTML = pending ? (minutes ? EXPLAIN.minutes : EXPLAIN.approve) : "";
    if (!$("rep-dlg").open) $("rep-dlg").showModal();
  }
  async function toggleDiff(r) {
    diffShown = !diffShown;
    $("rep-diff-wrap").hidden = !diffShown;
    if (!diffShown) return;
    $("rep-diff").textContent = "불러오는 중…";
    try {
      const d = await api(`/api/report/${r.id}/diff`);
      const pre = $("rep-diff"); pre.replaceChildren();
      for (const line of (d.diff || "(차이 없음)").split("\n").slice(0, 3000)) {
        const cls = line.startsWith("+++") || line.startsWith("---") || line.startsWith("diff ") ? "dh" : line.startsWith("+") ? "da" : line.startsWith("-") ? "dd" : line.startsWith("@@") ? "dg" : "";
        pre.append(el("span", cls, line + "\n"));
      }
      $("rep-diff-note").textContent = d.note || "";
    } catch (e) { $("rep-diff").textContent = e.message; }
  }
  // 버튼에 마우스를 올리면 무슨 일이 일어나는지 설명
  document.querySelectorAll("#rep-actions [data-act]").forEach((b) => {
    b.addEventListener("mouseenter", () => { const r = data?.reports.find((x) => x.id === openId); $("rep-explain").innerHTML = r?.kind === "minutes" ? EXPLAIN.minutes : EXPLAIN[b.dataset.act]; });
    b.onclick = async () => {
      const r = data.reports.find((x) => x.id === openId); if (!r) return;
      const act = b.dataset.act, comment = $("rep-comment").value.trim();
      if ((act === "reject" || act === "redo") && !comment && !confirm("코멘트 없이 반려할까요? (무엇을 고칠지 적어 주면 직원이 더 잘 고쳐요)")) return;
      const n = (r.changes || []).filter((c) => c.kind !== "reverted").length, mixed = (r.changes || []).some((c) => c.preDirty);
      if (act === "commit" && !confirm(`이 업무에서 바뀐 파일 ${n}개를 git 커밋할까요?${mixed ? "\n⚠ 원래 있던 미커밋 변경이 섞인 파일도 같이 들어가요." : ""}`)) return;
      b.disabled = true;
      try {
        const out = await api(`/api/report/${r.id}`, { action: act === "redo" ? "reject" : act, comment, rerun: act === "redo", fresh: $("rep-fresh").checked });
        toast({ approve: "승인했어요 👍 (업무 완료)", commit: `승인하고 커밋했어요 ✅ ${out.commit || ""}`, reject: "반려했어요 (업무가 '할 일'로 돌아갔어요)", redo: "반려하고 다시 시켰어요" }[act]);
        $("rep-dlg").close(); load();
      } catch (e) { toast(e.message, true); }
      b.disabled = false;
    };
  });
  $("rep-x").onclick = () => $("rep-dlg").close();
  $("rep-dlg").addEventListener("close", () => { openId = null; });
  $("rep-open").onclick = () => { const r = data.reports.find((x) => x.id === openId); if (r?.project) api(`/api/projects/${encodeURIComponent(r.project)}/open`, {}); };
  // ---------- 피드백 ----------
  let lastRewrite = null;
  async function sendFeedback(rewrite) {
    const r = data?.reports.find((x) => x.id === openId); if (!r) return;
    const text = $("rep-fb-t").value.trim();
    if (!text && !rewrite) return toast("피드백을 적어 주세요", true);
    if (rewrite && !text && !confirm("피드백 없이 보고서를 다시 쓰게 할까요? (무엇이 문제인지 적어 주면 훨씬 잘 고쳐요)")) return;
    try {
      await api(`/api/report/${r.id}/feedback`, { text, remember: true, rewrite });
      $("rep-fb-t").value = "";
      toast(rewrite ? `${agentName(r.from)}이(가) 보고서를 다시 써요 (일은 다시 안 해요)` : `${agentName(r.from)}이(가) 앞으로 이 피드백을 기억해요`);
      await load();
    } catch (e) { toast(e.message, true); }
  }
  $("rep-fb").onsubmit = (e) => { e.preventDefault(); sendFeedback(false); };
  $("rep-rewrite").onclick = () => sendFeedback(true);

  async function clarify(r, answer) {
    try { await api(`/api/report/${r.id}/clarify`, { answer }); toast("답했어요 — 치이카와가 다시 나눠요"); $("rep-dlg").close(); load(); } catch (e) { toast(e.message, true); }
  }
  // ---------- 이어서 시키기 ----------
  const canFollow = (r) => !!(r?.task && r.kind !== "minutes" && data?.agents[r.from]);
  async function follow(r, text, btn) {
    text = String(text || "").trim(); if (!text) return;
    const busy = data.tasks.find((t) => t.assignee === r.from && t.status === "doing");
    if (busy && !confirm(`${agentName(r.from)}이(가) 지금 ${busy.id}를 하고 있어요. 그래도 동시에 맡길까요?`)) return;
    if (r.status === "submitted" && !confirm("이 보고서는 아직 승인 전이에요. 승인하지 않은 채로 이어서 시킬까요?\n(보고서는 그대로 남고, 나중에 승인할 수 있어요)")) return;
    if (btn) btn.disabled = true;
    try {
      const t = await api(`/api/report/${r.id}/follow`, { text, fresh: $("rep-fresh").checked });
      toast(`${t.id} → ${agentName(r.from)}${t.resumed ? " · 지난 세션 이어서 해요" : " · 새 세션으로 시작해요"}`);
      $("rep-f").value = ""; $("rep-dlg").close(); load();
    } catch (e) { toast(e.message, true); }
    if (btn) btn.disabled = false;
  }
  $("rep-follow").onsubmit = (e) => { e.preventDefault(); const r = data?.reports.find((x) => x.id === openId); if (r) follow(r, $("rep-f").value); };

  $("rep-ask").onsubmit = async (e) => {
    e.preventDefault();
    const q = $("rep-q").value.trim(); if (!q || !openId) return;
    try { await api(`/api/report/${openId}/ask`, { question: q }); $("rep-q").value = ""; toast("질문을 보냈어요. 답이 오면 여기에 떠요"); await load(); } catch (er) { toast(er.message, true); }
  };

  // ---------- 업무 탭 ----------
  function renderTaskProjects() {
    const choices = new Map(projects.map((p) => [p.id, p.name]));
    for (const task of data?.tasks || []) if (task.project && !choices.has(task.project)) choices.set(task.project, task.project);
    // 제거된 프로젝트를 고른 상태에서도 필터가 조용히 풀리지 않게 한다.
    if (!["all", ""].includes(filters.taskProject) && !choices.has(filters.taskProject)) choices.set(filters.taskProject, filters.taskProject);
    const options = [["all", "전체 프로젝트"], ["", "회사 작업 폴더"], ...choices];
    const select = $("task-project");
    const signature = JSON.stringify(options);
    if (select.dataset.options === signature) return;
    select.replaceChildren(...options.map(([value, label]) => { const option = el("option", null, label); option.value = value; return option; }));
    select.value = filters.taskProject; select.dataset.options = signature;
  }
  function renderTasks() {
    if (!data) return;
    renderTaskProjects();
    const order = ["doing", "blocked", "todo", "review", "done"];
    const found = data.tasks.filter((t) => (filters.taskStatus === "all" || t.status === filters.taskStatus) &&
      (filters.taskProject === "all" || (t.project || "") === filters.taskProject) &&
      matches(filters.taskQuery, [t.id, t.title, agentName(t.assignee)]))
      .sort((a, b) => order.indexOf(a.status) - order.indexOf(b.status) || b.updatedAt.localeCompare(a.updatedAt));
    const ts = found.slice(0, filters.taskLimit);
    setCount("task-count", `업무 ${found.length} / ${data.tasks.length}개${ts.length < found.length ? ` · ${ts.length}개 표시` : ""}`);
    const focused = document.activeElement.closest?.("#tasks li[data-id]");
    const id = focused?.dataset.id, report = document.activeElement.classList.contains("task-report");
    $("tasks").replaceChildren(...(ts.length ? ts.map((t) => taskRow(t, true)) : [el("li", "empty", data.tasks.length ? "조건에 맞는 업무가 없어요. 필터를 바꾸거나 초기화해 주세요." : "업무가 없어요")]));
    $("task-more").hidden = ts.length >= found.length;
    if (id) {
      const row = [...$("tasks").children].find((li) => li.dataset.id === id);
      (row?.querySelector(report ? ".task-report" : ".ghost") || $("task-search")).focus({ preventScroll: true });
    }
  }
  for (const [id, key, event] of [["task-search", "taskQuery", "input"], ["task-status", "taskStatus", "change"], ["task-project", "taskProject", "change"]]) {
    $(id).addEventListener(event, (e) => { filters[key] = e.target.value; filters.taskLimit = 60; renderTasks(); });
  }
  $("task-reset").onclick = () => {
    filters.taskQuery = ""; filters.taskStatus = "all"; filters.taskProject = "all"; filters.taskLimit = 60;
    $("task-search").value = ""; $("task-status").value = "all"; $("task-project").value = "all";
    renderTasks(); $("task-search").focus();
  };
  $("task-more").onclick = () => { filters.taskLimit += 60; renderTasks(); if ($("task-more").hidden) $("task-search").focus(); };

  // ---------- 불러오기 ----------
  let lastCompany = "";
  async function load() {
    if (document.hidden) return;
    // 가벼운 목록(보고서 본문 없음) + 바뀐 게 없으면 다시 그리지 않는다 (서버가 ETag 로 304 를 주면 전송도 0)
    let txt; try { const res = await fetch("/api/company?lite=1", { cache: "no-cache" }); if (!res.ok) return; txt = await res.text(); } catch { return; }
    if (txt === lastCompany) return; lastCompany = txt; data = JSON.parse(txt);
    renderLimits(); renderAssignees(); renderPick(); renderModels(); renderScorecard(); renderRecent(); renderReports(); renderTasks();
    if (store.get("gb.tab", "order") === "memory") loadTeam();
    if (openId && $("rep-dlg").open) { const r = data.reports.find((x) => x.id === openId); if (r) { const c = repFull.get(r.id); if (!c || c.v !== r.v) openReport(r.id); else renderThread(c); } }
  }
  async function loadProjects() {
    try { projects = await api("/api/projects"); } catch { return; }
    renderProjectSelect(); renderProjects(); if (data) { renderRecent(); renderTasks(); }
  }
  async function loadDiscover(force) {
    if (discovered.length && !force) return renderDiscover();
    try { discovered = await api("/api/discover"); } catch { discovered = []; }
    renderDiscover();
  }
  // ---------- 🪙 토큰 사용 ----------
  // 진한 막대 = 캐시 안 된 입력(한도·비용을 실제로 많이 먹음), 연한 막대 = 캐시된 입력. 숫자는 글자색, 직원 구분은 이름 옆 점.
  const TOK_KIND = { work: "업무", plan: "분배(팀장)", meeting: "회의", consult: "동료 상담", paper: "논문" };
  const kfmt = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n || 0));
  let tokDays = 7;
  function tokRows(box, rows, label, dot) {
    const max = Math.max(1, ...rows.map((r) => r.in));
    if (!rows.length) return box.replaceChildren(el("p", "o-hint", "이 기간엔 기록이 없어요"));
    box.replaceChildren(...rows.map((r) => {
      const row = el("div", "tok-row"); row.setAttribute("role", "row");
      const name = el("span", "tok-name"); if (dot) { const d = el("i", "o-dot"); d.style.background = agentColor(r.key); name.append(d); } name.append(label(r.key));
      const bar = el("span", "tok-bar"), u = el("i", "u"), c = el("i", "c");
      u.style.width = `${(r.uncached / max) * 100}%`; c.style.width = `${(r.cached / max) * 100}%`; bar.append(u, c);
      row.title = `${label(r.key)} · ${r.runs}번 실행
입력 ${kfmt(r.in)} (캐시 안 됨 ${kfmt(r.uncached)} · 캐시 ${kfmt(r.cached)})
출력 ${kfmt(r.out)}
1번당 캐시 안 된 입력 ${kfmt(r.uncached / r.runs)}`;
      row.append(name, bar, el("span", "tok-num", `${kfmt(r.uncached)} / ${kfmt(r.in)}`));
      return row;
    }));
  }
  async function loadTokens() {
    let t; try { t = await api(`/api/tokens?days=${tokDays}`); } catch { return; }
    const T = t.total;
    $("tok-sum").textContent = T ? `· ${T.runs}번 실행 · 입력 ${kfmt(T.in)} (캐시 ${Math.round((T.cached / T.in) * 100)}%) · 출력 ${kfmt(T.out)}` : "";
    tokRows($("tok-kind"), t.byKind, (k) => TOK_KIND[k] || k, false);
    tokRows($("tok-agent"), t.byAgent, (k) => agentName(k), true);
  }
  $("tok-days").querySelectorAll("button").forEach((b) => (b.onclick = () => { tokDays = Number(b.dataset.d); $("tok-days").querySelectorAll("button").forEach((x) => x.classList.toggle("on", x === b)); loadTokens(); }));

  // ---------- 휴대폰 접속 · 알림 ----------
  async function loadRemote(payload) {
    let r; try { r = await api("/api/remote", payload); } catch (e) { return toast(e.message, true); }
    $("rm-on").checked = r.enabled; $("rm-on").disabled = !r.local; $("rm-regen").hidden = !r.local || !r.enabled;
    $("rm-state").textContent = r.enabled ? (r.restart ? "· 서버를 다시 켜면 적용돼요" : "· 켜짐") : "· 꺼짐";
    const box = $("rm-box"); box.replaceChildren();
    if (!r.enabled || !r.local) return;
    if (r.restart) box.append(el("p", "o-hint warn", "⚠️ 서버를 껐다 켜야(start.bat) 휴대폰에서 열려요."));
    if (!r.urls.length) return box.append(el("p", "o-hint", "이 PC 의 와이파이·Tailscale 주소를 못 찾았어요."));
    for (const u of r.urls) {
      const card = el("div", "rm-card"), qr = el("div", "rm-qr");
      try { const q = qrcode(0, "M"); q.addData(u.open); q.make(); qr.innerHTML = q.createSvgTag({ cellSize: 3, margin: 2, scalable: true }); } catch {}
      const info = el("div", "rm-info");
      const link = el("code", "", u.url); link.title = "눌러서 키 포함 주소 복사"; link.onclick = () => navigator.clipboard?.writeText(u.open).then(() => toast("주소를 복사했어요 (접속 키 포함 — 남에게 주지 마세요)"));
      info.append(el("b", "", u.label), link, el("small", "", "휴대폰 카메라로 QR 을 찍으면 열려요"));
      card.append(qr, info); box.append(card);
    }
  }
  $("rm-on").onchange = () => loadRemote({ enabled: $("rm-on").checked });
  $("rm-regen").onclick = () => { if (confirm("접속 키를 바꾸면 이미 연 휴대폰은 다시 QR 로 열어야 해요. 바꿀까요?")) loadRemote({ enabled: true, regenerate: true }); };
  const NT_EV = [["report", "📄 보고서"], ["blocked", "⛔ 막힘"], ["clarify", "❓ 팀장 질문"], ["minutes", "📋 회의록"], ["ask", "💬 직원끼리 질문"]];
  async function loadNotify() {
    let n; try { n = await api("/api/notify"); } catch { return; }
    $("nt-ntfy").value = n.ntfy; $("nt-discord").value = ""; $("nt-discord").placeholder = n.discord || "https://discord.com/api/webhooks/…";
    $("nt-tg-token").value = ""; $("nt-tg-token").placeholder = n.telegram?.token || "123456:ABC…"; $("nt-tg-chat").value = n.telegram?.chat || ""; $("nt-url").value = n.url;
    $("nt-events").replaceChildren(...NT_EV.map(([k, t]) => { const l = el("label", "chip"), c = el("input"); c.type = "checkbox"; c.value = k; c.checked = n.events.includes(k); l.append(c, " " + t); return l; }));
  }
  $("nt-save").onclick = async () => {
    const p = { ntfy: $("nt-ntfy").value, url: $("nt-url").value, events: [...$("nt-events").querySelectorAll("input:checked")].map((c) => c.value) };
    if ($("nt-discord").value.trim()) p.discord = $("nt-discord").value;
    if ($("nt-tg-token").value.trim() || $("nt-tg-chat").value.trim()) { p.telegramToken = $("nt-tg-token").value; p.telegramChat = $("nt-tg-chat").value; }
    try { await api("/api/notify", p); toast("알림 설정을 저장했어요"); loadNotify(); } catch (e) { toast(e.message, true); }
  };
  $("nt-test").onclick = async () => { try { const r = await api("/api/notify/test", {}); toast(r.failed?.length ? `일부 실패: ${r.failed.join(", ")}` : "시험 알림을 보냈어요 📱"); } catch (e) { toast(e.message, true); } };
  $("nt-topic").onclick = () => { const b = new Uint8Array(9); crypto.getRandomValues(b); $("nt-ntfy").value = "https://ntfy.sh/goodboy-" + [...b].map((x) => x.toString(36).padStart(2, "0")).join("").slice(0, 14); toast("새 주제를 만들었어요. 저장한 뒤 ntfy 앱에서 이 주제를 구독하세요"); };

  // ---------- ⏰ 반복 지시 ----------
  const DAYS = ["일", "월", "화", "수", "목", "금", "토"];
  const dayText = (d) => d.length === 7 ? "매일" : d.join() === "1,2,3,4,5" ? "평일" : d.join() === "0,6" ? "주말" : d.map((x) => DAYS[x]).join("·");
  let schedDays = [1, 2, 3, 4, 5];
  function renderSchedForm() {
    const to = $("sched-to"), pj = $("sched-proj");
    if (data && !to.options.length) to.replaceChildren(...Object.values(data.agents).map((a) => new Option(a.id === "chiikawa" ? "🌳 팀장에게" : a.name, a.id)));
    const keep = pj.value; pj.replaceChildren(new Option("회사 작업 폴더", ""), ...projects.map((p) => new Option(p.name, p.id))); pj.value = keep;
    $("sched-days").replaceChildren(...DAYS.map((d, i) => { const b = el("button", "chip" + (schedDays.includes(i) ? " on" : ""), d); b.type = "button";
      b.onclick = () => { schedDays = schedDays.includes(i) ? schedDays.filter((x) => x !== i) : [...schedDays, i].sort(); renderSchedForm(); }; return b; }));
  }
  async function loadSched() {
    let r; try { r = await api("/api/schedules"); } catch { return; }
    $("sched-count").textContent = r.schedules.length ? `· ${r.schedules.length}개` : "";
    const ul = $("sched-list");
    ul.replaceChildren(...r.schedules.map((sc) => {
      const li = el("li"), nx = sc.next ? new Date(sc.next) : null;
      li.append(el("span", "", `${dayText(sc.days)} ${sc.time} · ${agentName(sc.to)}${sc.project ? ` · ${projName(sc.project) || sc.project}` : ""} — ${sc.text}`),
        el("small", "", nx ? `다음 ${nx.getMonth() + 1}/${nx.getDate()} ${String(nx.getHours()).padStart(2, "0")}:${String(nx.getMinutes()).padStart(2, "0")}` : "꺼짐"));
      const run = el("button", "x", "▶"); run.type = "button"; run.title = "지금 한 번 돌리기";
      run.onclick = async () => { try { const t = await api(`/api/schedules/${sc.id}/run`, {}); toast(`${t.id} 로 지금 시켰어요`); load(); } catch (e) { toast(e.message, true); } };
      const del = el("button", "x", "×"); del.type = "button"; del.title = "지우기";
      del.onclick = async () => { if (!confirm("이 반복 지시를 지울까요?")) return; await api(`/api/schedules/${sc.id}/delete`, {}); loadSched(); };
      li.append(run, del); return li;
    }));
    renderSchedForm();
  }
  $("sched-box").ontoggle = () => { if ($("sched-box").open) loadSched(); };
  $("sched-add").onclick = async () => {
    try {
      await api("/api/schedules", { text: $("sched-text").value, to: $("sched-to").value, project: $("sched-proj").value || null, days: schedDays, time: $("sched-time").value });
      $("sched-text").value = ""; toast("예약했어요 ⏰"); loadSched();
    } catch (e) { toast(e.message, true); }
  };

  // ---------- 사내 메신저 ----------
  // 직원끼리 team_send(✉️) · team_ask(❓) · 답(💡)을 주고받은 기록. 사장님도 직원(또는 전체)에게 보낼 수 있다.
  let teamLast = "";
  async function loadTeam() {
    let r; try { r = await api("/api/team?limit=120"); } catch { return; }
    const sel = $("team-to");
    if (!sel.options.length && data) sel.replaceChildren(new Option("📢 모두에게", "all"), ...Object.values(data.agents).map((a) => new Option(a.name, a.id)));
    const sig = r.messages.map((m) => m.id).join(",");
    if (sig === teamLast) return; teamLast = sig;
    $("team-count").textContent = r.messages.length ? `${r.messages.length}개` : "";
    const feed = $("team-feed");
    if (!r.messages.length) return feed.replaceChildren(el("li", "empty", "아직 대화가 없어요. 직원들이 일하면서 서로 묻고 알려요."));
    const icon = { dm: "✉️", ask: "❓", answer: "💡" };
    feed.replaceChildren(...r.messages.slice(-60).map((m) => {
      const li = el("li", `msg ${m.kind}`), head = el("div", "msg-head");
      const name = (id) => { const s = el("b", "", id === "all" ? "모두" : agentName(id)); if (id !== "all" && id !== "boss") s.style.color = agentColor(id); return s; };
      head.append(el("span", "msg-ic", m.to === "all" ? "📢" : icon[m.kind] || "✉️"), name(m.from), el("span", "msg-arrow", "→"), name(m.to),
        el("small", "", `${m.task ? m.task + " · " : ""}${m.at.slice(11, 16)}`));
      const body = el("div", "msg-text", m.text);
      if (m.text.length > 280) { body.classList.add("clip"); body.title = "눌러서 펼치기"; body.onclick = () => body.classList.toggle("clip"); }
      li.append(head, body); return li;
    }));
    feed.scrollTop = feed.scrollHeight;
  }
  $("team-send").onclick = async () => {
    const v = $("team-text").value.trim(); if (!v) return;
    try { await api("/api/team", { to: $("team-to").value, text: v }); $("team-text").value = ""; toast("보냈어요"); loadTeam(); } catch (e) { toast(e.message, true); }
  };
  $("team-text").onkeydown = (e) => { if (e.key === "Enter") $("team-send").click(); };

  // ---------- 공유 기억 ----------
  // 직원들이 MCP 도구(memory_search · memory_add)로 함께 쓰는 기억. 여기선 사장님이 보고·찾고·남기고·지운다
  async function loadMemory() {
    const q = $("mem-q").value.trim(), scope = $("mem-scope").value;
    const sel = $("mem-scope"), keep = sel.value;
    sel.replaceChildren(new Option("전체", "all"), new Option("회사 전체 기억만", ""), ...projects.map((p) => new Option(p.name, p.id)));
    sel.value = [...sel.options].some((o) => o.value === keep) ? keep : "all";
    const qs = new URLSearchParams(); if (q) qs.set("q", q);
    if (scope === "all") qs.set("all", "1"); else if (scope) qs.set("project", scope);
    let r; try { r = await api("/api/memory?" + qs); } catch (e) { return toast(e.message, true); }
    const st = r.stats || {};
    $("mem-stats").textContent = `${st.count || 0}개 · 의미 검색 ${st.count ? Math.round((st.embedded / st.count) * 100) : 0}%`;
    $("mem-stats").title = `임베딩: ${st.model} @ ${st.url} — 서버가 없으면 키워드로만 찾아요`;
    const ul = $("mem-list");
    if (!r.items.length) return ul.replaceChildren(el("li", "empty", q ? "찾는 기억이 없어요" : "아직 기억이 없어요. 직원들이 일하면서 남겨요."));
    ul.replaceChildren(...r.items.map((m) => {
      const li = el("li"), who = m.agent ? agentName(m.agent) : "사장님";
      li.append(el("span", "", m.text), el("small", "", `${who} · ${m.project ? projName(m.project) || m.project : "회사 전체"} · ${m.at.slice(5, 10)}`));
      const x = el("button", "x", "×"); x.type = "button"; x.title = "지우기";
      x.onclick = async () => { if (!confirm("이 기억을 지울까요?")) return; await fetch(`/api/memory/${m.id}`, { method: "DELETE" }); loadMemory(); };
      li.append(x); return li;
    }));
  }
  let memT = null;
  $("mem-q").oninput = () => { clearTimeout(memT); memT = setTimeout(loadMemory, 300); };
  $("mem-scope").onchange = loadMemory;
  $("mem-add").onclick = async () => {
    const v = $("mem-new").value.trim(), scope = $("mem-scope").value; if (!v) return;
    try { const r = await api("/api/memory", { text: v, project: scope && scope !== "all" ? scope : null }); toast(r.duplicate ? "이미 같은 기억이 있어요" : "남겼어요"); $("mem-new").value = ""; loadMemory(); }
    catch (e) { toast(e.message, true); }
  };
  $("mem-new").onkeydown = (e) => { if (e.key === "Enter") $("mem-add").click(); };

  tab(store.get("gb.tab", "order"));
  loadProjects().then(load);
  // 실시간: 새 사건이 오면 바로 다시 읽는다(0.3초 모아서). 스트림이 끊겨도 되게 주기 읽기는 남겨 둔다
  let liveT = null;
  window.addEventListener("gb:event", () => { clearTimeout(liveT); liveT = setTimeout(load, 300); });
  setInterval(load, 5000); setInterval(loadProjects, 10000);
})();
