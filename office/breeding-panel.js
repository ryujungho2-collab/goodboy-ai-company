// 🧬 교배실 (직원 탭) — 적합도 순위, 부모 고르기·미리보기·낳기, 아기 직원 수습 현황·독립, 자동 진화 설정
// 서버: GET /api/breeding, POST /api/breeding/(preview|breed|retire|settings) — 낳기·독립·설정은 사장님 PC 화면에서만
(function () {
  const box = document.getElementById("breeding"); if (!box) return;
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  const api = async (url, body) => {
    const r = await fetch(url, body === undefined ? {} : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error(j.error || r.statusText); return j;
  };
  const STAGE = { baby: ["🍼", "수습 중"], adult: ["🌱", "어른"], cull: ["⚠️", "도태 후보"], retired: ["🕊️", "독립"] };
  const ENGINE = { claude: "Claude", codex: "Codex", gemini: "Gemini", prospero: "로컬" };
  const st = { data: null, a: "", b: "", preview: null, msg: "", busy: false };

  const dot = (c) => { const i = el("i", "o-dot"); i.style.background = c; return i; };
  const chips = (list) => { const w = el("div", "br-chips"); for (const h of list || []) w.append(el("span", "br-chip", h)); return w; };
  function say(m, bad) { st.msg = m; st.bad = !!bad; render(); }

  function ranking(d) {
    const wrap = el("div", "br-rank");
    for (const p of d.pool) {
      const row = el("div", "br-row");
      const nm = el("span", "br-name"); nm.append(dot(p.color), p.name);
      if (p.gen) nm.append(el("small", "br-gen", `${p.gen}세대`));
      const bar = el("span", "br-bar"); const fill = el("i"); fill.style.width = `${p.score}%`; fill.style.background = p.color; bar.append(fill);
      const sc = el("b", "br-score", String(p.score));
      const conf = el("small", "br-conf", p.n ? `기록 ${p.n}` : "기록 없음");
      row.title = `승인 ${p.parts.approve} · 검증 ${p.parts.check} · 완료 ${p.parts.finish} · 토큰 효율 ${p.parts.eff}\n엔진 ${ENGINE[p.engine] || p.engine}\n습관: ${p.habits.join(" / ")}`;
      row.append(nm, bar, sc, conf);
      wrap.append(row);
    }
    return wrap;
  }

  function picker(d) {
    const form = el("div", "br-pick");
    const sel = (key, label) => {
      const s = el("select"); s.setAttribute("aria-label", label);
      s.append(new Option("🎲 토너먼트로 뽑기", ""));
      for (const p of d.pool) s.append(new Option(`${p.name} (${p.score})`, p.id));
      s.value = st[key]; s.onchange = () => { st[key] = s.value; st.preview = null; render(); };
      return s;
    };
    const pv = el("button", "ghost sm", "🔮 미리보기"); pv.type = "button";
    pv.disabled = !st.a || !st.b || st.a === st.b;
    pv.title = pv.disabled ? "미리보기는 부모 둘을 직접 골라야 해요" : "실제로 낳지 않고 어떤 아이가 나올지 봐요 (매번 조금씩 달라요)";
    pv.onclick = async () => { try { st.preview = await api("/api/breeding/preview", { a: st.a, b: st.b }); render(); } catch (e) { say(e.message, true); } };
    const go = el("button", "sm br-go", "👶 교배하기"); go.type = "button";
    go.disabled = !d.admin || st.busy || d.living >= d.settings.maxKids || (st.a && st.a === st.b);
    go.title = !d.admin ? "사장님 PC 화면에서만 할 수 있어요" : d.living >= d.settings.maxKids ? `아기 직원은 ${d.settings.maxKids}명까지예요` : "";
    go.onclick = async () => {
      if (!confirm("새 직원을 낳을까요? 팀장이 일을 나눌 때 이 직원도 후보가 돼요.")) return;
      st.busy = true; render();
      try { const k = await api("/api/breeding/breed", { a: st.a || null, b: st.b || null }); st.preview = null; say(`응애! ${k.name} 태어났어요 — ${k.parents.map((x) => nameOf(x)).join(" × ")}`); }
      catch (e) { say(e.message, true); }
      finally { st.busy = false; load(); }
    };
    form.append(sel("a", "엄마·아빠 1"), el("span", "br-x", "×"), sel("b", "엄마·아빠 2"), pv, go);
    return form;
  }
  const nameOf = (id) => st.data?.pool.find((p) => p.id === id)?.name || st.data?.kids.find((k) => k.id === id)?.name || id;

  function kidCard(k, preview) {
    const c = el("article", "br-kid" + (preview ? " preview" : "") + (k.stage ? ` s-${k.stage}` : ""));
    const head = el("header");
    const nm = el("b"); nm.append(dot(k.color), k.name);
    head.append(nm, el("small", null, `${k.gen}세대 · ${k.parentNames ? k.parentNames.join("×") : k.parents.map(nameOf).join("×")}`));
    if (k.stage) { const [ic, tx] = STAGE[k.stage]; head.append(el("span", "br-stage", `${ic} ${tx}${k.stage === "baby" ? ` ${k.progress}/${st.data.settings.probation}` : ""}`)); }
    if (preview) head.append(el("span", "br-stage", "🔮 미리보기"));
    c.append(head);
    c.append(el("p", "br-line", `${k.role} · 뇌: ${k.brainFrom} 쪽 (${ENGINE[k.engine] || k.engine}${k.model ? " " + k.model : ""}${k.effort ? " · " + k.effort : ""})`));
    c.append(chips(k.habitText || (k.habits || []).map((h) => st.data.habits[h] || h)));
    if (k.mutations?.length) c.append(el("p", "br-mut", "✨ 변이: " + k.mutations.join(" · ")));
    if (k.fitness && !preview) c.append(el("p", "br-line", `적합도 ${k.fitness.score} (기록 ${k.fitness.n}) · 부모 평균 ${k.parentFit}`));
    if (k.retired) c.append(el("p", "br-line", `독립: ${k.why || ""}`));
    if (!preview && !k.retired && st.data.admin) {
      const x = el("button", "ghost sm danger", "독립시키기"); x.type = "button";
      x.onclick = async () => { if (!confirm(`${k.name}를 독립(퇴사)시킬까요? 맡은 대기 업무는 부모에게 돌아가요.`)) return;
        try { await api("/api/breeding/retire", { id: k.id }); say(`${k.name}… 독립했어요`); load(); } catch (e) { say(e.message, true); } };
      c.append(x);
    }
    return c;
  }

  function settings(d) {
    const s = d.settings, w = el("details", "br-set");
    w.append(el("summary", null, `⚙️ 진화 설정 — ${s.auto ? "자동 진화 켜짐" : "직접 낳기만"} · 최대 ${s.maxKids}명 · 변이 ${Math.round(s.mutation * 100)}% · 수습 ${s.probation}건`));
    if (!d.admin) { w.append(el("p", "o-hint", "설정은 사장님 PC 화면에서만 바꿀 수 있어요.")); return w; }
    const f = el("form", "br-form");
    const num = (k, label, v, step, min, max) => { const l = el("label", null, label); const i = el("input"); Object.assign(i, { type: "number", name: k, value: v, step, min, max }); l.append(i); return l; };
    const auto = el("label", "br-auto"); const cb = el("input"); cb.type = "checkbox"; cb.name = "auto"; cb.checked = s.auto; auto.append(cb, " 자동 진화 (업무가 쌓이면 알아서 낳고, 수습에서 크게 못하면 독립)");
    f.append(auto, num("maxKids", "최대 아기 수", s.maxKids, 1, 0, 12), num("mutation", "변이 확률(0~1)", s.mutation, 0.05, 0, 1),
      num("probation", "수습 업무 수", s.probation, 1, 1, 50), num("every", "자동: 업무 몇 건마다", s.every, 1, 1, 500), num("cullGap", "도태 기준(부모보다 n점 낮으면)", s.cullGap, 1, 0, 50));
    const save = el("button", "sm", "저장"); save.type = "submit"; f.append(save);
    f.onsubmit = async (e) => { e.preventDefault(); const fd = new FormData(f);
      try { await api("/api/breeding/settings", { auto: cb.checked, ...Object.fromEntries(["maxKids", "mutation", "probation", "every", "cullGap"].map((k) => [k, Number(fd.get(k))])) }); say("설정을 저장했어요"); load(); }
      catch (er) { say(er.message, true); } };
    w.append(f);
    return w;
  }

  function render() {
    const d = st.data; if (!d) return;
    if (box.contains(document.activeElement) && document.activeElement.tagName !== "BUTTON") return;   // 입력 중엔 다시 그리지 않는다
    const out = [];
    out.push(el("p", "o-hint", "적합도 = 승인율 40% · 검증 통과 25% · 완료율 20% · 토큰 효율 15% (기록이 적으면 50 근처). 부모는 토너먼트(무작위 3명 중 1등)로 뽑거나 직접 골라요. 뇌(엔진·모델)는 성적 좋은 쪽을 더 잘 닮고, 습관·할 일·말투는 반반 섞이며 가끔 변이가 생겨요."));
    out.push(ranking(d), picker(d));
    if (st.msg) out.push(el("p", "br-msg" + (st.bad ? " bad" : ""), st.msg));
    if (st.preview) out.push(kidCard(st.preview, true));
    const living = d.kids.filter((k) => !k.retired), gone = d.kids.filter((k) => k.retired);
    out.push(el("h3", "br-h", `아기 직원 ${living.length}/${d.settings.maxKids}`));
    if (!living.length) out.push(el("p", "o-hint", "아직 없어요. 둘을 골라 낳아 보세요 — 사무실에 작게(아기) 나타나고, 수습 업무를 마치면 자라요."));
    for (const k of living) out.push(kidCard(k));
    if (gone.length) { const g = el("details", "br-gone"); g.append(el("summary", null, `🕊️ 독립한 직원 ${gone.length}명 (족보)`), ...gone.map((k) => kidCard(k))); out.push(g); }
    out.push(settings(d));
    box.replaceChildren(...out);
  }

  async function load() { try { st.data = await api("/api/breeding"); render(); } catch { if (!st.data) box.replaceChildren(el("p", "o-hint", "교배실 정보를 못 읽었어요. 서버(start.bat)를 껐다 켜면 나와요.")); } }
  load();
  setInterval(() => { if (!document.hidden && box.offsetParent) load(); }, 15000);
})();
