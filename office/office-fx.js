"use strict";
// 사무실 연출 — 낮·밤 조명, 날씨(눈·비·꽃잎·낙엽)·구름·별·반딧불, 카메라(확대·이동·따라가기),
// 협업 효과(쪽지 비행기·질문 점선·답장·바통 상자), 효과음(WebAudio 합성 — 파일 없음).
// 그리기 순서와 좌표는 office-view.js 가 정하고, 여기는 그 사이사이에 불려 그린다(attach 로 st 를 받는다).
// 움직임 줄이기 설정이면 날씨 입자를 끄고 카메라는 바로 옮긴다. 탭이 안 보이면 office-view 가 프레임을 멈춘다.
// 콘솔에서 GB_FX.demo() — 하네스 없이 협업 효과를 차례로 보여 준다.

const GB_FX = (() => {
  const L = OfficeLife.L;
  const REDUCED = typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
  const HOME_X = OFFICE_W / 2, HOME_Y = OFFICE_H / 2 + 4;     // office-view layout() 의 가운데와 같다
  const ZMAX = 3.2;
  const FONT = '-apple-system, BlinkMacSystemFont, "Apple SD Gothic Neo", "Malgun Gothic", "Segoe UI", sans-serif';
  const EMOJI = '"Segoe UI Emoji", "Apple Color Emoji", "Noto Color Emoji", sans-serif';
  let st = null, cv = null;
  const store = {
    get: (k, d) => { try { return localStorage.getItem(k) ?? d; } catch { return d; } },
    set: (k, v) => { try { localStorage.setItem(k, v); } catch { /* 저장 못 해도 괜찮다 */ } },
  };
  const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
  const lerp = (a, b, k) => a + (b - a) * k;
  const rnd = (a, b) => a + Math.random() * (b - a);
  const pick = arr => arr[Math.floor(Math.random() * arr.length)];
  const headOf = p => p.y - 96 * (p.kid ? 0.7 : 1) * 0.78;    // 머리쯤(그림 좌표)

  // ---------- 미리 그려 두는 작은 그림(매 프레임 새로 만들지 않는다) ----------
  function canvasOf(w, h) { const c = document.createElement("canvas"); c.width = w; c.height = h; return c; }
  function glowSprite(rgb, mid = 0.45) {
    const c = canvasOf(128, 128), g = c.getContext("2d"), gr = g.createRadialGradient(64, 64, 0, 64, 64, 64);
    gr.addColorStop(0, `rgba(${rgb},1)`); gr.addColorStop(0.3, `rgba(${rgb},${mid})`); gr.addColorStop(1, `rgba(${rgb},0)`);
    g.fillStyle = gr; g.fillRect(0, 0, 128, 128);
    return c;
  }
  const GLOW = { warm: glowSprite("255,196,120"), cyan: glowSprite("120,240,255"), cool: glowSprite("200,225,255"),
                 white: glowSprite("255,255,255", 0.7), fly: glowSprite("235,255,140", 0.6) };
  const SHADOW = (() => {                         // 발밑 그림자 — 가운데 진하고 가장자리로 번진다
    const c = canvasOf(64, 64), g = c.getContext("2d"), gr = g.createRadialGradient(32, 32, 0, 32, 32, 32);
    gr.addColorStop(0, "rgba(20,30,25,.34)"); gr.addColorStop(0.55, "rgba(20,30,25,.16)"); gr.addColorStop(1, "rgba(20,30,25,0)");
    g.fillStyle = gr; g.fillRect(0, 0, 64, 64);
    return c;
  })();
  const CLOUD = (() => {                          // 몽실 구름 — 부드러운 동그라미 몇 개
    const c = canvasOf(220, 90), g = c.getContext("2d");
    for (const [x, y, r] of [[60, 56, 30], [100, 42, 40], [145, 50, 34], [178, 60, 24], [40, 64, 20], [120, 64, 30]]) {
      const gr = g.createRadialGradient(x, y, 0, x, y, r);
      gr.addColorStop(0, "rgba(255,255,255,.95)"); gr.addColorStop(0.7, "rgba(255,255,255,.85)"); gr.addColorStop(1, "rgba(255,255,255,0)");
      g.fillStyle = gr; g.beginPath(); g.arc(x, y, r, 0, Math.PI * 2); g.fill();
    }
    return c;
  })();

  // ============================================================
  // 카메라 — 휠·핀치 확대(커서 쪽으로), 끌어서 이동, 더블클릭 원래대로, 고른 사람 따라가기
  // ============================================================
  const cam = { z: 1, cx: HOME_X, cy: HOME_Y, tz: 1, tcx: HOME_X, tcy: HOME_Y, follow: null,
                ptrs: new Map(), drag: null, pinch: null, dragAt: 0 };
  function clampAxis(v, half, lo, hi) { return hi - lo <= half * 2 ? (lo + hi) / 2 : clamp(v, lo + half, hi - half); }
  function clampTarget() {
    if (!st?.base) return;
    const s = st.base.s * cam.tz;
    cam.tcx = clampAxis(cam.tcx, st.base.cw / 2 / s, HOME_X - 748, HOME_X + 748);
    cam.tcy = clampAxis(cam.tcy, st.base.ch / 2 / s, HOME_Y - 497, HOME_Y + 497);
  }
  // 카메라 값 → office-view 의 st.view(눌림 판정·글씨 자리도 이걸 쓴다)
  function apply() {
    if (!st?.base) return;
    const v = st.view, s = st.base.s * cam.z;
    v.s = s; v.ox = st.base.cw / 2 - cam.cx * s; v.oy = st.base.ch / 2 - cam.cy * s;
  }
  function snapCam() { cam.z = cam.tz; cam.cx = cam.tcx; cam.cy = cam.tcy; }
  function camTick(dt) {
    if (cam.follow) {
      const p = L.people.get(cam.follow);
      if (!p || p.leaving) cam.follow = null;
      else { cam.tcx = p.x; cam.tcy = p.y - 50; }
    }
    clampTarget();
    if (REDUCED || cam.drag?.moved || cam.pinch) snapCam();
    else {
      const k = 1 - Math.exp(-dt * (cam.follow ? 4 : 10));
      cam.z = lerp(cam.z, cam.tz, k); cam.cx = lerp(cam.cx, cam.tcx, k); cam.cy = lerp(cam.cy, cam.tcy, k);
    }
    apply();
    if (cv) cv.style.touchAction = cam.tz > 1.02 ? "none" : "pan-y";   // 확대 전엔 손가락으로 페이지가 스크롤된다
    if (ui.reset) ui.reset.hidden = cam.tz < 1.02 && !cam.follow;
  }
  // 화면 점(sx,sy)을 그대로 둔 채 배율을 z 로
  function zoomAt(sx, sy, z) {
    const v = st.view, wx = (sx - v.ox) / v.s, wy = (sy - v.oy) / v.s;
    cam.tz = clamp(z, 1, ZMAX);
    const s = st.base.s * cam.tz;
    cam.tcx = wx - (sx - st.base.cw / 2) / s; cam.tcy = wy - (sy - st.base.ch / 2) / s;
    if (cam.tz < 1.02) { cam.tcx = HOME_X; cam.tcy = HOME_Y; }
    clampTarget();
  }
  function resetCam() { cam.tz = 1; cam.tcx = HOME_X; cam.tcy = HOME_Y; cam.follow = null; }
  const local = ev => { const r = cv.getBoundingClientRect(); return [ev.clientX - r.left, ev.clientY - r.top]; };
  function bindInput() {
    cv.addEventListener("wheel", ev => {
      if (!st?.base) return;
      ev.preventDefault();
      const [x, y] = local(ev), d = ev.deltaMode === 1 ? ev.deltaY * 33 : ev.deltaY;
      zoomAt(x, y, cam.tz * Math.exp(-clamp(d, -300, 300) * 0.0018));
    }, { passive: false });
    cv.addEventListener("pointerdown", ev => {
      const [x, y] = local(ev);
      cam.ptrs.set(ev.pointerId, { x, y });
      if (cam.ptrs.size === 1) cam.drag = { x0: x, y0: y, cx0: cam.tcx, cy0: cam.tcy, moved: false };
      else if (cam.ptrs.size === 2) {
        const [a, b] = [...cam.ptrs.values()];
        const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2, v = st.view;
        cam.pinch = { d0: Math.hypot(a.x - b.x, a.y - b.y) || 1, z0: cam.tz, wx: (mx - v.ox) / v.s, wy: (my - v.oy) / v.s };
        cam.drag = null; cam.follow = null; cam.dragAt = performance.now();
      }
    });
    cv.addEventListener("pointermove", ev => {
      const q = cam.ptrs.get(ev.pointerId);
      if (!q) return;
      [q.x, q.y] = local(ev);
      if (cam.pinch && cam.ptrs.size >= 2) {
        const [a, b] = [...cam.ptrs.values()];
        cam.tz = clamp(cam.pinch.z0 * Math.hypot(a.x - b.x, a.y - b.y) / cam.pinch.d0, 1, ZMAX);
        const s = st.base.s * cam.tz;
        cam.tcx = cam.pinch.wx - ((a.x + b.x) / 2 - st.base.cw / 2) / s;
        cam.tcy = cam.pinch.wy - ((a.y + b.y) / 2 - st.base.ch / 2) / s;
        clampTarget();
      } else if (cam.drag) {
        const dx = q.x - cam.drag.x0, dy = q.y - cam.drag.y0;
        if (!cam.drag.moved && Math.hypot(dx, dy) > 6 && cam.tz > 1.02) {
          cam.drag.moved = true; cam.follow = null;
          try { cv.setPointerCapture(ev.pointerId); } catch { /* 이미 놓았다 */ }
        }
        if (cam.drag.moved) {
          const s = st.base.s * cam.tz;
          cam.tcx = cam.drag.cx0 - dx / s; cam.tcy = cam.drag.cy0 - dy / s;
          clampTarget();
        }
      }
    });
    const up = ev => {
      if (!cam.ptrs.delete(ev.pointerId)) return;
      if (cam.drag?.moved || cam.pinch) cam.dragAt = performance.now();
      if (cam.ptrs.size < 2) cam.pinch = null;
      if (!cam.ptrs.size) cam.drag = null;
    };
    cv.addEventListener("pointerup", up);
    cv.addEventListener("pointercancel", up);
    cv.addEventListener("dblclick", ev => { ev.preventDefault(); resetCam(); });
  }
  // 방금 끌었으면 그 클릭은 고르기가 아니다
  const wasDrag = () => performance.now() - cam.dragAt < 250;
  const cursor = () => (cam.drag?.moved ? "grabbing" : cam.tz > 1.02 ? "grab" : "default");
  function follow(id) {
    cam.follow = id || null;
    if (id && cam.tz < 1.6) cam.tz = 1.7;
  }

  // ============================================================
  // 낮·밤 — 지금 시각(또는 강제 모드)에 맞춰 색을 곱하고, 밤엔 등불 자리만 밝힌다
  // ============================================================
  // tint = 곱할 색, ta = 세기, dark = 밤 정도(등불·별·반딧불), sun = 오른쪽 위에서 비치는 햇살
  const PRESET = {
    night: { tint: [36, 50, 124], ta: 0.8, dark: 1, sun: 0 },
    dusk: { tint: [130, 92, 165], ta: 0.5, dark: 0.6, sun: 0.08 },
    dawn: { tint: [255, 168, 196], ta: 0.26, dark: 0.22, sun: 0.22 },
    day: { tint: [255, 255, 255], ta: 0, dark: 0, sun: 0 },
    golden: { tint: [255, 146, 62], ta: 0.46, dark: 0.1, sun: 0.34 },
  };
  const DAY_KEYS = [[0, "night"], [5, "night"], [6.2, "dawn"], [7.8, "day"], [16, "day"], [17.2, "golden"],
                    [18.2, "dusk"], [19.3, "night"], [24, "night"]];
  const TIME_MODES = ["auto", "day", "golden", "night"];
  const TIME_LABEL = { auto: "🕒 자동", day: "☀️ 낮", golden: "🌇 노을", night: "🌙 밤" };
  const PHASE_NAME = { night: "밤", dusk: "해질녘", dawn: "새벽", day: "낮", golden: "노을" };
  const light = { mode: store.get("gb.time", "auto"), tint: [255, 255, 255], ta: 0, dark: 0, sun: 0,
                  goal: { tint: [255, 255, 255], ta: 0, dark: 0, sun: 0 }, phase: "day", nextClock: 0, inited: false };
  if (!TIME_MODES.includes(light.mode)) light.mode = "auto";
  function clockGoal() {
    const g = light.goal;
    let a = PRESET.day, b = PRESET.day, k = 0;
    if (light.mode !== "auto") { a = b = PRESET[light.mode]; light.phase = light.mode; }
    else {
      const d = new Date(), h = d.getHours() + d.getMinutes() / 60;
      for (let i = 0; i < DAY_KEYS.length - 1; i++) {
        if (h >= DAY_KEYS[i][0] && h < DAY_KEYS[i + 1][0]) {
          a = PRESET[DAY_KEYS[i][1]]; b = PRESET[DAY_KEYS[i + 1][1]];
          k = (h - DAY_KEYS[i][0]) / (DAY_KEYS[i + 1][0] - DAY_KEYS[i][0]);
          light.phase = k < 0.5 ? DAY_KEYS[i][1] : DAY_KEYS[i + 1][1];
          break;
        }
      }
    }
    for (let i = 0; i < 3; i++) g.tint[i] = lerp(a.tint[i], b.tint[i], k);
    g.ta = lerp(a.ta, b.ta, k); g.dark = lerp(a.dark, b.dark, k); g.sun = lerp(a.sun, b.sun, k);
    // 날씨가 하늘을 바꾼다 — 비는 잿빛으로 흐리게, 눈은 살짝 푸르게
    if (wx.kind === "rain") { for (let i = 0; i < 3; i++) g.tint[i] = lerp(g.tint[i], [150, 160, 185][i], 0.5); g.ta += 0.16; g.sun *= 0.2; }
    else if (wx.kind === "snow") { for (let i = 0; i < 3; i++) g.tint[i] = lerp(g.tint[i], [215, 228, 255][i], 0.2); g.ta += 0.04; }
    g.ta = Math.min(0.86, g.ta);
  }
  function lightTick(dt) {
    if (L.t > light.nextClock) { light.nextClock = L.t + 1; clockGoal(); setLabels(); }
    const k = REDUCED || !light.inited ? 1 : 1 - Math.exp(-dt * 1.6);     // 2초쯤 걸려 부드럽게 바뀐다
    light.inited = true;
    const g = light.goal;
    for (let i = 0; i < 3; i++) light.tint[i] = lerp(light.tint[i], g.tint[i], k);
    light.ta = lerp(light.ta, g.ta, k); light.dark = lerp(light.dark, g.dark, k); light.sun = lerp(light.sun, g.sun, k);
  }

  // 등불 자리(그림 좌표) — 라멘 포장마차 등, 서버 동굴 수정, 도서관 문, 보고함, 마을 문, 의뢰 게시판, 평상, 피크닉, 길가 등
  const LIGHTS = [
    { x: 668, y: 168, r: 110, c: "warm", a: 1, f: 1 }, { x: 590, y: 190, r: 120, c: "warm", a: 0.8, f: 0.6 },
    { x: 1405, y: 515, r: 190, c: "cyan", a: 1, f: 0.3 }, { x: 296, y: 566, r: 100, c: "warm", a: 0.9, f: 0.8 },
    { x: 640, y: 800, r: 95, c: "warm", a: 0.8, f: 0.5 }, { x: 448, y: 715, r: 85, c: "warm", a: 0.7, f: 0.7 },
    { x: 1262, y: 200, r: 80, c: "warm", a: 0.7, f: 0.4 }, { x: 1150, y: 285, r: 120, c: "warm", a: 0.75, f: 0.5 },
    { x: 335, y: 335, r: 110, c: "warm", a: 0.8, f: 0.8 },
    // 길가 등 — 밤에만 작은 불씨가 보인다
    { x: 560, y: 455, r: 80, c: "warm", a: 0.75, f: 0.9, post: true }, { x: 1190, y: 455, r: 80, c: "warm", a: 0.75, f: 0.9, post: true },
    { x: 880, y: 870, r: 80, c: "warm", a: 0.75, f: 0.9, post: true }, { x: 1160, y: 640, r: 80, c: "warm", a: 0.75, f: 0.9, post: true },
  ];
  LIGHTS.forEach((l, i) => { l.ph = i * 1.37; });
  const flick = (l, t) => 1 - l.f * 0.12 * (0.5 + 0.5 * Math.sin(t * 11 + l.ph) * Math.sin(t * 6.3 + l.ph * 2));

  // 밤 가림막 — 화면 1/4 크기 캔버스에 곱할 색을 칠하고 등불 자리는 하얗게(곱해도 안 어두워지게) 뚫는다
  const mask = { c: canvasOf(8, 8), w: 0, h: 0 };
  const mctx = mask.c.getContext("2d");
  function drawLight(ctx, cw, ch) {
    const v = st.view, t = L.t, dpr = v.dpr;
    const ta = light.ta, dark = light.dark;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    if (ta < 0.01 && dark < 0.01 && light.sun < 0.01) return;
    const r = Math.round(lerp(255, light.tint[0], ta)), g = Math.round(lerp(255, light.tint[1], ta)), b = Math.round(lerp(255, light.tint[2], ta));
    ctx.save();
    ctx.globalCompositeOperation = "multiply";
    if (dark < 0.03) {                                         // 새벽·노을 — 색만 곱한다
      ctx.fillStyle = `rgb(${r},${g},${b})`;
      ctx.fillRect(0, 0, cw, ch);
    } else {
      const mw = Math.ceil(cw / 4), mh = Math.ceil(ch / 4);
      if (mask.w !== mw || mask.h !== mh) { mask.c.width = mask.w = mw; mask.c.height = mask.h = mh; }
      mctx.globalCompositeOperation = "source-over";
      mctx.fillStyle = `rgb(${r},${g},${b})`;
      mctx.fillRect(0, 0, mw, mh);
      mctx.globalCompositeOperation = "lighter";
      const q = v.s / 4;
      for (const l of LIGHTS) {
        const R = l.r * q * 1.15, x = (v.ox + l.x * v.s) / 4, y = (v.oy + l.y * v.s) / 4;
        if (x + R < 0 || y + R < 0 || x - R > mw || y - R > mh) continue;
        mctx.globalAlpha = dark * l.a * flick(l, t);
        mctx.drawImage(GLOW.white, x - R, y - R, R * 2, R * 2);
      }
      mctx.globalAlpha = dark * 0.55;                         // 일하는 자리 — 화면 불빛
      for (const p of L.people.values()) {
        if (!p.act?.work || p.path.length) continue;
        const R = 60 * q, x = (v.ox + p.x * v.s) / 4, y = (v.oy + (p.y - 40) * v.s) / 4;
        mctx.drawImage(GLOW.white, x - R, y - R, R * 2, R * 2);
      }
      mctx.globalAlpha = 1;
      ctx.imageSmoothingEnabled = true;
      ctx.drawImage(mask.c, 0, 0, mw * 4, mh * 4);
      // 은은한 빛 번짐 — 더해 그린다
      ctx.globalCompositeOperation = "lighter";
      for (const l of LIGHTS) {
        const R = l.r * v.s * 0.8, x = v.ox + l.x * v.s, y = v.oy + l.y * v.s;
        if (x + R < 0 || y + R < 0 || x - R > cw || y - R > ch) continue;
        ctx.globalAlpha = dark * 0.33 * l.a * flick(l, t);
        ctx.drawImage(GLOW[l.c], x - R, y - R, R * 2, R * 2);
        if (l.post) {                                          // 길가 등 — 밤에만 세워 둔다(기둥 + 불씨)
          ctx.globalCompositeOperation = "source-over";
          ctx.globalAlpha = Math.min(1, dark * 1.4);
          ctx.strokeStyle = "#4A3A30"; ctx.lineWidth = 2.2 * v.s; ctx.lineCap = "round";
          ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(x, y - 24 * v.s); ctx.stroke();
          ctx.fillStyle = "#FFE3A0";
          ctx.beginPath(); ctx.arc(x, y - 26 * v.s, 3.2 * v.s, 0, Math.PI * 2); ctx.fill();
          ctx.globalCompositeOperation = "lighter";
          const s = 14 * v.s;
          ctx.globalAlpha = dark * 0.9 * flick(l, t);
          ctx.drawImage(GLOW.warm, x - s, y - 26 * v.s - s, s * 2, s * 2);
        }
      }
      ctx.globalAlpha = dark * 0.3;
      for (const p of L.people.values()) {
        if (!p.act?.work || p.path.length) continue;
        const R = 46 * v.s, x = v.ox + p.x * v.s, y = v.oy + (p.y - 44) * v.s;
        ctx.drawImage(GLOW.cool, x - R, y - R, R * 2, R * 2);
      }
      // 도서관 문 — 불 켜진 창
      ctx.globalCompositeOperation = "source-over";
      ctx.globalAlpha = dark * 0.85;
      ctx.fillStyle = "#FFD27A";
      ctx.beginPath();
      ctx.moveTo(v.ox + 287 * v.s, v.oy + 553 * v.s); ctx.lineTo(v.ox + 305 * v.s, v.oy + 547 * v.s);
      ctx.lineTo(v.ox + 305 * v.s, v.oy + 580 * v.s); ctx.lineTo(v.ox + 287 * v.s, v.oy + 586 * v.s);
      ctx.closePath(); ctx.fill();
      skyNight(ctx, cw, ch, dark);
    }
    if (light.sun > 0.01) {                                    // 새벽·노을 햇살 — 오른쪽 위에서 비스듬히
      ctx.globalCompositeOperation = "lighter";
      ctx.globalAlpha = light.sun;
      const R = Math.max(cw, ch) * 0.9;
      ctx.drawImage(GLOW.warm, cw - R * 0.75, -R * 0.85, R * 2, R * 2);
    }
    ctx.restore();
  }

  // ---------- 별·반딧불 — 그림에서 하늘(옅은 파랑)·풀밭(초록) 자리를 골라 둔다 ----------
  const spots = { stars: null, flies: null };
  function sampleSpots() {
    const img = st?.imgs?.floor;
    if (!img || !img.naturalWidth) return;
    const W = 192, H = 128, c = canvasOf(W, H), g = c.getContext("2d", { willReadFrequently: true });
    g.drawImage(img, 0, 0, W, H);
    let d;
    try { d = g.getImageData(0, 0, W, H).data; } catch { spots.stars = new Float32Array(0); spots.flies = new Float32Array(0); return; }
    const skyPx = [], grass = [];
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4, r = d[i], gg = d[i + 1], b = d[i + 2];
      if (b > 235 && gg > 215 && r < 236 && b - r > 14) skyPx.push(x, y);
      else if (gg > r + 25 && gg > b + 30 && y > 30) grass.push(x, y);
    }
    const take = (src, n, extra) => {
      const out = new Float32Array(n * 4), cnt = src.length / 2;
      if (!cnt) return new Float32Array(0);
      for (let k = 0; k < n; k++) {
        const j = Math.floor(Math.random() * cnt) * 2;
        out[k * 4] = (src[j] + Math.random()) * OFFICE_W / W; out[k * 4 + 1] = (src[j + 1] + Math.random()) * OFFICE_H / H;
        out[k * 4 + 2] = Math.random() * 6.28; out[k * 4 + 3] = extra();
      }
      return out;
    };
    spots.stars = take(skyPx, 70, () => rnd(0.6, 1.8));
    spots.flies = take(grass, 16, () => rnd(0.6, 1.4));
  }
  function skyNight(ctx, cw, ch, dark) {
    if (!spots.stars) sampleSpots();
    if (!spots.stars || dark < 0.3) return;
    const v = st.view, t = L.t, a = (dark - 0.3) / 0.7;
    ctx.globalCompositeOperation = "source-over";
    ctx.fillStyle = "#FFF8E0";
    const S = spots.stars;
    for (let k = 0; k < S.length; k += 4) {                  // 반짝이는 별
      const x = v.ox + S[k] * v.s, y = v.oy + S[k + 1] * v.s;
      if (x < -4 || y < -4 || x > cw + 4 || y > ch + 4) continue;
      const tw = 0.5 + 0.5 * Math.sin(t * (1.3 + S[k + 3]) + S[k + 2]);
      ctx.globalAlpha = a * (0.35 + 0.65 * tw);
      const r = S[k + 3] * (0.6 + 0.4 * tw);
      ctx.fillRect(x - r / 2, y - r / 2, r, r);
    }
    if (REDUCED) return;
    ctx.globalCompositeOperation = "lighter";                // 풀밭 위 반딧불
    const F = spots.flies;
    for (let k = 0; k < F.length; k += 4) {
      const ph = F[k + 2];
      const x = v.ox + (F[k] + Math.sin(t * 0.6 + ph) * 22) * v.s, y = v.oy + (F[k + 1] + Math.cos(t * 0.8 + ph * 1.3) * 12) * v.s;
      const blink = Math.max(0, Math.sin(t * 1.7 + ph * 3));
      if (blink < 0.05) continue;
      ctx.globalAlpha = a * blink;
      const s = 9 * F[k + 3] * Math.max(0.7, v.s);
      ctx.drawImage(GLOW.fly, x - s, y - s, s * 2, s * 2);
    }
  }

  // ---------- 구름 — 하늘 띠를 따라 천천히 흘러가고, 낮엔 섬 위로 옅은 구름 그림자가 지나간다 ----------
  const CLOUDS = [
    { y: 70, sp: 9, k: 0.9, u: 0.1 }, { y: 130, sp: 6, k: 0.65, u: 0.55 }, { y: 945, sp: 7, k: 0.8, u: 0.3 },
    { y: 1000, sp: 11, k: 0.6, u: 0.8 }, { y: 30, sp: 5, k: 0.5, u: 0.75 },
  ];
  const SPAN = OFFICE_W + 500;
  function drawBack(ctx) {                                  // 그림 좌표(바닥 바로 위, 캐릭터 아래)
    if (REDUCED) return;
    const t = L.t, day = 1 - light.dark;
    ctx.save();
    for (const c of CLOUDS) {
      const x = ((c.u * SPAN + t * c.sp) % SPAN) - 260;
      ctx.globalAlpha = 0.65 * (0.35 + 0.65 * day);
      ctx.drawImage(CLOUD, x, c.y - 45 * c.k, 220 * c.k, 90 * c.k);
    }
    if (day > 0.3) {                                        // 섬 위를 지나는 구름 그림자
      ctx.globalAlpha = 0.07 * day;
      for (let i = 0; i < 2; i++) {
        const x = ((t * 8 + i * 800) % (OFFICE_W + 600)) - 300, y = 360 + i * 300;
        ctx.drawImage(SHADOW, x, y, 520, 220);
      }
    }
    ctx.restore();
  }
  // 발밑 그림자 — office-view 가 부른다(그림 좌표)
  function shadow(ctx, x, y, w) {
    const a = ctx.globalAlpha;
    ctx.globalAlpha = a * (1 - light.dark * 0.45);
    ctx.drawImage(SHADOW, x - w * 1.25, y - 1 - w * 0.42, w * 2.5, w * 0.84);
    ctx.globalAlpha = a;
  }

  // ============================================================
  // 날씨 — 계절 따라(12~2월 눈, 3~5월 꽃잎, 6~8월 꽃잎·가끔 비, 9~11월 낙엽), 가끔 바뀐다. 입자는 미리 만든 통에서 돌려 쓴다
  // ============================================================
  const WX_MODES = ["auto", "snow", "rain", "petal", "leaf", "clear"];
  const WX_LABEL = { auto: "🌤️ 자동", snow: "❄️ 눈", rain: "🌧️ 비", petal: "🌸 꽃잎", leaf: "🍂 낙엽", clear: "⛅ 맑음" };
  const WX_COUNT = { snow: 70, rain: 110, petal: 22, leaf: 18, clear: 0 };
  const POOL = Array.from({ length: 130 }, () => ({ x: 0, y: 0, vx: 0, vy: 0, r: 1, rot: 0, vr: 0, ph: 0, c: 0, live: false }));
  const wx = { mode: store.get("gb.weather", "auto"), kind: "clear", heavy: 1, nextRoll: 0, w: 0, h: 0, n: 0 };
  if (!WX_MODES.includes(wx.mode)) wx.mode = "auto";
  function seasonKind() {
    const m = new Date().getMonth() + 1;
    return m === 12 || m <= 2 ? "snow" : m <= 5 ? "petal" : m <= 8 ? "petal" : "leaf";
  }
  function rollWeather() {
    wx.nextRoll = L.t + rnd(180, 360);                       // 3~6분마다 하늘이 조금씩 바뀐다
    if (wx.mode !== "auto") { wx.kind = wx.mode; wx.heavy = 1; return; }
    const base = seasonKind(), r = Math.random();
    const m = new Date().getMonth() + 1;
    if (base === "snow") { wx.kind = "snow"; wx.heavy = r < 0.25 ? 1.5 : r < 0.5 ? 0.5 : 0.9; }
    else if (r < (m >= 6 && m <= 8 ? 0.3 : 0.15)) { wx.kind = "rain"; wx.heavy = rnd(0.5, 1); }
    else { wx.kind = base; wx.heavy = 1; }
  }
  function spawn(q, w, h, anywhere) {
    const k = wx.kind;
    q.live = true; q.ph = Math.random() * 6.28; q.rot = Math.random() * 6.28;
    q.x = Math.random() * (w + 60) - 30;
    q.y = anywhere ? Math.random() * h : -12 - Math.random() * 40;
    if (k === "snow") { q.r = rnd(1.2, 3.2); q.vy = 18 + q.r * 9; q.vx = rnd(-6, 6); q.vr = 0; }
    else if (k === "rain") { q.r = rnd(8, 15); q.vy = rnd(380, 520); q.vx = -60; q.vr = 0; }
    else if (k === "petal") { q.r = rnd(2.6, 4.6); q.vy = rnd(16, 30); q.vx = rnd(8, 22); q.vr = rnd(0.6, 1.8); q.c = Math.random() < 0.5 ? 0 : 1; }
    else { q.r = rnd(3.5, 5.5); q.vy = rnd(20, 34); q.vx = rnd(-10, 14); q.vr = rnd(0.8, 2.2); q.c = Math.floor(Math.random() * 3); }
  }
  function wxTick(dt, w, h) {
    if (L.t > wx.nextRoll) { const was = wx.kind; rollWeather(); if (was !== wx.kind) for (const q of POOL) q.live = false; clockGoal(); setLabels(); }
    if (REDUCED || !w || !h) { wx.n = 0; return; }
    const small = w < 700;
    wx.n = Math.min(POOL.length, Math.round((WX_COUNT[wx.kind] || 0) * wx.heavy * (small ? 0.55 : 1)));
    const t = L.t, fresh = wx.w !== w || wx.h !== h;
    wx.w = w; wx.h = h;
    for (let i = 0; i < POOL.length; i++) {
      const q = POOL[i];
      if (i >= wx.n) { q.live = false; continue; }
      if (!q.live || fresh) { spawn(q, w, h, true); continue; }
      const sway = wx.kind === "rain" ? 0 : Math.sin(t * 1.1 + q.ph) * (wx.kind === "snow" ? 10 : 22);
      q.x += (q.vx + sway) * dt; q.y += q.vy * dt; q.rot += q.vr * dt;
      if (q.y > h + 16 || q.x < -40 || q.x > w + 40) spawn(q, w, h, false);
    }
  }
  const PETAL_C = ["#FFB8CE", "#FFD6E2"], LEAF_C = ["#E9963A", "#D8662F", "#E7C04A"];
  function drawWeather(ctx) {
    const n = wx.n;
    if (!n) return;
    ctx.save();
    if (wx.kind === "rain") {
      ctx.strokeStyle = light.dark > 0.5 ? "rgba(190,210,255,.45)" : "rgba(120,150,190,.45)";
      ctx.lineWidth = 1.2; ctx.beginPath();
      for (let i = 0; i < n; i++) { const q = POOL[i]; ctx.moveTo(q.x, q.y); ctx.lineTo(q.x + q.vx * 0.03, q.y + q.r); }
      ctx.stroke();
    } else if (wx.kind === "snow") {
      ctx.fillStyle = "#FFFFFF"; ctx.globalAlpha = 0.9; ctx.beginPath();
      for (let i = 0; i < n; i++) { const q = POOL[i]; ctx.moveTo(q.x + q.r, q.y); ctx.arc(q.x, q.y, q.r, 0, Math.PI * 2); }
      ctx.shadowColor = "rgba(120,150,200,.5)"; ctx.shadowBlur = 2;
      ctx.fill();
    } else {
      const pal = wx.kind === "petal" ? PETAL_C : LEAF_C;
      ctx.globalAlpha = 0.75;
      for (let c = 0; c < pal.length; c++) {                // 색마다 한 번에 칠한다
        ctx.fillStyle = pal[c]; ctx.beginPath();
        for (let i = 0; i < n; i++) {
          const q = POOL[i];
          if (q.c !== c) continue;
          const flip = Math.abs(Math.sin(q.rot * 1.3)) * 0.6 + 0.4;   // 빙글 — 앞뒤로 뒤집히는 듯
          ctx.moveTo(q.x + q.r, q.y);
          ctx.ellipse(q.x, q.y, q.r, q.r * 0.55 * flip, q.rot, 0, Math.PI * 2);
        }
        ctx.fill();
      }
    }
    ctx.restore();
  }

  // ============================================================
  // 협업 효과 — dm(쪽지 비행기), ask(질문 점선 + 생각 중), answer(💡 + 답장 비행기), handoff(📦 바통)
  // ============================================================
  const flights = [];             // { kind, from, to, t0, dur, h, text, done }
  const lines = [];               // { from, to, t0, dur }
  const MAX_FX = 24;
  const cutText = (s, n) => OfficeLife.cut(String(s || "").replace(/\s+/g, " ").trim(), n);
  const holds = new Map();        // 사람 id → 지켜야 할 말풍선(수다 대사가 덮으면 되살린다)
  function bubble(p, text, dur, kind = "talk", hold = false) {
    if (!p || !text) return;
    p.bubble = { text: cutText(text, 26), until: L.t + dur, kind };
    p.nextSay = Math.max(p.nextSay || 0, L.t + dur);         // 하루 대사가 곧바로 덮지 않게
    if (hold) holds.set(p.id, p.bubble); else holds.delete(p.id);
  }
  function holdTick() {
    for (const [id, b] of holds) {
      const p = L.people.get(id);
      if (!p || L.t > b.until) holds.delete(id);
      else if (p.bubble !== b) p.bubble = b;
    }
  }
  function popAt(p, text, size = 20, life = 1.8) {
    if (!p || L.pops.length > 24) return;
    L.pops.push({ x: p.x + rnd(-6, 6), y: headOf(p) - 18, text, color: p.color, size, sway: 3, life });
  }
  function launch(kind, a, b, text) {
    if (flights.length >= MAX_FX || !a || !b || a === b) return;
    const d = Math.hypot(a.x - b.x, a.y - b.y);
    flights.push({ kind, from: a.id, to: b.id, t0: L.t, dur: clamp(0.9 + d / 520, 1.1, 2.4) * (kind === "box" ? 1.15 : 1),
                   h: clamp(40 + d * 0.28, 50, 190) * (kind === "box" ? 1.2 : 1), text, done: false });
  }
  function arrive(f) {
    const b = L.people.get(f.to), a = L.people.get(f.from);
    if (!b) return;
    if (f.kind === "box") { popAt(b, "📦", 22, 2); popAt(b, "✨", 16); bubble(b, "📦 받았어요! 이어서 할게요", 2.6);
      if (!b.path.length && !b.act?.work && !(b.act?.chair >= 0) && !b.act?.fixed && !b.seated && !b.chat) b.over = { pose: "cheer", until: L.t + 1 }; }   // 서 있던 사람만 만세
    else if (f.kind === "reply") { popAt(b, "📩", 22); bubble(b, `💡 ${a ? a.name : ""}의 답장 도착`, 2.4, "think"); }
    else { popAt(b, "📩", 22); }
    sfx(f.kind === "box" ? "handoffIn" : "mail");
  }
  const targetsOf = (fromId, to) => (to === "all"
    ? [...L.people.values()].filter(q => q.id !== fromId && !q.leaving).slice(0, 8)
    : [L.people.get(to)].filter(Boolean));
  // 사건 하나 → 효과. 모르는 종류·없는 직원은 조용히 넘긴다
  function fire(type, fromId, to, text) {
    const a = L.people.get(fromId);
    if (!a || a.leaving) return false;
    const tos = targetsOf(fromId, to);
    if (!tos.length) return false;
    if (type === "dm") {
      bubble(a, `✉️ ${cutText(text, 18) || "쪽지 보냄"}`, 2.6);
      tos.forEach((b, i) => setTimeout(() => launch("plane", a, L.people.get(b.id), text), i * 160));
      sfx("dm");
    } else if (type === "ask") {
      bubble(a, `❓ ${cutText(text, 18) || "질문 있어요"}`, 4.5);
      popAt(a, "❓", 22);
      for (const b of tos) {
        if (lines.length < MAX_FX) lines.push({ from: a.id, to: b.id, t0: L.t, dur: 4.2 });
        bubble(b, "💭 생각 중…", 5, "think", true);
      }
      sfx("ask");
    } else if (type === "answer") {
      bubble(a, `💡 ${cutText(text, 18) || "답했어요"}`, 3.6);
      popAt(a, "💡", 24);
      tos.forEach((b, i) => setTimeout(() => launch("reply", a, L.people.get(b.id), text), 250 + i * 160));
      sfx("answer");
    } else if (type === "handoff") {
      bubble(a, `📦 ${cutText(text, 16) || "다음 차례 부탁해요"}`, 2.8);
      tos.forEach((b, i) => setTimeout(() => launch("box", a, L.people.get(b.id), text), i * 200));
      sfx("handoff");
    } else return false;
    return true;
  }
  const easeIO = u => (u < 0.5 ? 2 * u * u : 1 - (-2 * u + 2) ** 2 / 2);
  // 비행 중인 점 — 두 사람 머리 사이 포물선(화면 좌표). out = [x, y] 에 담는다(배열을 새로 만들지 않는다)
  const P = [0, 0], P2 = [0, 0];
  function arcAt(a, b, f, u, out) {
    const v = st.view;
    const ax = v.ox + a.x * v.s, ay = v.oy + headOf(a) * v.s, bx = v.ox + b.x * v.s, by = v.oy + headOf(b) * v.s;
    out[0] = lerp(ax, bx, u); out[1] = lerp(ay, by, u) - Math.sin(Math.PI * u) * f.h * Math.min(1.6, v.s);
  }
  function drawPlane(ctx, x, y, ang, s, color) {
    ctx.save();
    ctx.translate(x, y); ctx.rotate(ang); ctx.scale(s, s);
    ctx.shadowColor = "rgba(20,30,25,.3)"; ctx.shadowBlur = 4; ctx.shadowOffsetY = 2 / s;
    ctx.beginPath(); ctx.moveTo(10, 0); ctx.lineTo(-8, -7); ctx.lineTo(-4, 0); ctx.lineTo(-8, 7); ctx.closePath();
    ctx.fillStyle = "#FFFFFF"; ctx.strokeStyle = color; ctx.lineWidth = 1.6; ctx.lineJoin = "round";
    ctx.fill(); ctx.shadowColor = "transparent";
    ctx.fill(); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(10, 0); ctx.lineTo(-4, 0); ctx.lineTo(-6, 3.5); ctx.closePath();
    ctx.fillStyle = "#DDEBFA"; ctx.fill(); ctx.stroke();
    ctx.restore();
  }
  const DASH = [5, 6], NODASH = [];
  function drawLines(ctx) {                                   // 말풍선 아래 — 질문 점선
    const t = L.t, v = st.view;
    if (!lines.length) return;
    ctx.save();
    // 질문 점선 — 묻는 사람 → 동료, 점이 흘러가고 작은 빛이 오간다
    for (let i = lines.length - 1; i >= 0; i--) {
      const l = lines[i], a = L.people.get(l.from), b = L.people.get(l.to), u = (t - l.t0) / l.dur;
      if (!a || !b || u >= 1) { lines.splice(i, 1); continue; }
      const fade = Math.min(1, u * 5, (1 - u) * 4);
      const ax = v.ox + a.x * v.s, ay = v.oy + headOf(a) * v.s, bx = v.ox + b.x * v.s, by = v.oy + headOf(b) * v.s;
      ctx.globalAlpha = 0.9 * fade; ctx.lineCap = "round";
      ctx.beginPath(); ctx.moveTo(ax, ay); ctx.quadraticCurveTo((ax + bx) / 2, Math.min(ay, by) - 40, bx, by);
      ctx.strokeStyle = "rgba(255,255,255,.85)"; ctx.lineWidth = 5.5; ctx.stroke();   // 흰 바탕 — 어디서나 보이게
      ctx.strokeStyle = a.color; ctx.lineWidth = 3;
      ctx.setLineDash(DASH); ctx.lineDashOffset = -t * 30; ctx.stroke();
      ctx.setLineDash(NODASH);
      const k = (t * 0.8) % 1, mx = (ax + bx) / 2, my = Math.min(ay, by) - 40;   // 오가는 빛(2차 곡선 위 한 점)
      const px = (1 - k) * (1 - k) * ax + 2 * (1 - k) * k * mx + k * k * bx, py = (1 - k) * (1 - k) * ay + 2 * (1 - k) * k * my + k * k * by;
      ctx.globalCompositeOperation = "lighter";
      ctx.drawImage(GLOW.white, px - 10, py - 10, 20, 20);
      ctx.globalCompositeOperation = "source-over";
      ctx.fillStyle = a.color; ctx.beginPath(); ctx.arc(px, py, 4.5, 0, Math.PI * 2); ctx.fill();
      const pr = ((t - l.t0) * 1.4) % 1;                       // 동료 쪽 동그라미 파동
      ctx.globalAlpha = fade * (1 - pr) * 0.8; ctx.lineWidth = 2;
      ctx.beginPath(); ctx.ellipse(bx, by, 8 + pr * 22, (8 + pr * 22) * 0.6, 0, 0, Math.PI * 2); ctx.stroke();
    }
    ctx.restore();
  }
  function drawFlights(ctx) {                                 // 말풍선 위 — 날아가는 비행기·상자는 가려지지 않게
    const t = L.t, v = st.view;
    if (!flights.length) return;
    ctx.save();
    for (let i = flights.length - 1; i >= 0; i--) {
      const f = flights[i], a = L.people.get(f.from), b = L.people.get(f.to);
      if (!a || !b) { flights.splice(i, 1); continue; }
      const raw = (t - f.t0) / f.dur;
      if (raw >= 1) { if (!f.done) { f.done = true; arrive(f); } flights.splice(i, 1); continue; }
      const u = easeIO(raw);
      const size = clamp(Math.sqrt(v.s) * 1.9, 1.4, 3);
      // 꼬리 — 지나온 길을 점선으로(흰 바탕 위 보내는 사람 색)
      ctx.beginPath();
      for (let k = 0; k <= 12; k++) {
        arcAt(a, b, f, easeIO(Math.max(0, raw - 0.3 + k * 0.025)), P2);
        if (k) ctx.lineTo(P2[0], P2[1]); else ctx.moveTo(P2[0], P2[1]);
      }
      ctx.lineCap = "round"; ctx.lineJoin = "round";
      ctx.globalAlpha = 0.7; ctx.strokeStyle = "rgba(255,255,255,.9)"; ctx.lineWidth = 5; ctx.stroke();
      ctx.globalAlpha = 0.85; ctx.strokeStyle = f.kind === "box" ? "#C8935A" : f.kind === "reply" ? "#E0A12B" : a.color;
      ctx.lineWidth = 2.5; ctx.setLineDash(DASH); ctx.lineDashOffset = -t * 40; ctx.stroke(); ctx.setLineDash(NODASH);
      arcAt(a, b, f, u, P);
      arcAt(a, b, f, Math.min(1, u + 0.01), P2);
      const ang = Math.atan2(P2[1] - P[1], P2[0] - P[0]);
      ctx.globalAlpha = Math.min(1, raw * 8);
      if (f.kind === "box") {                                // 📦 바통 — 빙글 돌며 날아간다
        ctx.save();
        ctx.translate(P[0], P[1]); ctx.rotate(Math.sin(raw * Math.PI * 2) * 0.5);
        ctx.fillStyle = "#FFFFFF"; ctx.strokeStyle = a.color; ctx.lineWidth = 2.5;   // 흰 동그라미 받침 + 보내는 사람 색 테
        ctx.beginPath(); ctx.arc(0, 0, 11 * size, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
        ctx.font = `${Math.round(14 * size)}px ${EMOJI}`; ctx.textAlign = "center"; ctx.textBaseline = "middle";
        ctx.fillStyle = "#000"; ctx.fillText("📦", 0, 1);
        ctx.restore();
      } else drawPlane(ctx, P[0], P[1], ang, size, f.kind === "reply" ? "#E0A12B" : a.color);
    }
    ctx.restore();
  }

  // ---------- 서버 사건 받기 — /api/office 의 events[]({id, ts, agent, type, to, text}) ----------
  const COLLAB = new Set(["dm", "ask", "answer", "handoff"]);
  const seen = new Set();
  let primed = false, lastStatus = new Map(), queueAt = 0;
  const keyOf = e => String(e.id ?? `${e.ts}|${e.agent}|${e.type}|${e.to}|${String(e.text || "").slice(0, 40)}`);
  function snapshot(body) {
    const evs = Array.isArray(body?.events) ? body.events : [];
    for (const e of evs) {
      if (!e || typeof e !== "object") continue;
      const k = keyOf(e);
      if (seen.has(k)) continue;
      seen.add(k);
      if (!primed || !COLLAB.has(e.type)) continue;           // 처음 읽은 것은 지난 일 — 다시 틀지 않는다
      const at = Math.max(performance.now(), queueAt);         // 한꺼번에 와도 0.6초 간격으로 차례차례
      queueAt = at + 600;
      setTimeout(() => fire(e.type, String(e.agent ?? ""), e.to == null ? "" : String(e.to), e.text), at - performance.now());
    }
    if (seen.size > 2000) { seen.clear(); for (const e of evs) if (e && typeof e === "object") seen.add(keyOf(e)); }
    // 보고서 제출·일 끝 — 소리만(그림은 office-life 가 이미 한다)
    const people = Array.isArray(body?.people) ? body.people : [];
    const next = new Map();
    for (const p of people) {
      const id = String(p?.id ?? p?.path ?? p?.name), was = lastStatus.get(id);
      next.set(id, p?.status);
      if (!primed || was === undefined) continue;
      if (p.status === "decision" && was !== "decision") sfx("report");
      else if (was === "working" && p.status === "rest") sfx("done");
    }
    lastStatus = next;
    primed = true;
  }

  // 콘솔 도우미 — 무작위 직원 사이에서 효과를 하나씩 차례로
  function demo() {
    const ids = [...L.people.values()].filter(p => !p.leaving).map(p => p.id);
    if (ids.length < 2) { console.warn("GB_FX.demo: 직원이 둘 이상 있어야 해요"); return false; }
    const two = () => { const a = pick(ids); let b = pick(ids); while (b === a) b = pick(ids); return [a, b]; };
    const [a, b] = two(), [c, d] = two(), [e, f] = two();
    fire("dm", a, b, "점심 뭐 먹을래요? 라멘 어때요");
    setTimeout(() => fire("ask", c, d, "이 테스트 왜 깨지는지 알아요?"), 1400);
    setTimeout(() => fire("answer", d, c, "픽스처 경로가 바뀌었어요!"), 4600);
    setTimeout(() => fire("handoff", e, f, "구현 끝 — 검증 부탁해요"), 7200);
    return { dm: [a, b], ask: [c, d], answer: [d, c], handoff: [e, f] };
  }

  // ============================================================
  // 효과음 — 기본은 꺼짐. 켜면 아주 짧은 합성음(WebAudio)
  // ============================================================
  const snd = { on: store.get("gb.sound", "0") === "1", ac: null, master: null, last: {} };
  // [시작 Hz, 끝 Hz, 시작 초, 길이 초, 파형, 크기]
  const SOUNDS = {
    report: [[1318, 1318, 0, 0.16, "triangle", 0.2], [1047, 1047, 0.13, 0.32, "triangle", 0.18]],
    dm: [[620, 1250, 0, 0.12, "sine", 0.16]],
    mail: [[1568, 1568, 0, 0.08, "sine", 0.1], [2093, 2093, 0.06, 0.12, "sine", 0.08]],
    ask: [[784, 784, 0, 0.12, "sine", 0.16], [1175, 1397, 0.12, 0.2, "sine", 0.15]],
    answer: [[1047, 1047, 0, 0.1, "sine", 0.13], [1319, 1319, 0.08, 0.1, "sine", 0.13], [1568, 1568, 0.16, 0.26, "sine", 0.14]],
    handoff: [[320, 880, 0, 0.18, "triangle", 0.14]],
    handoffIn: [[880, 880, 0, 0.08, "square", 0.05], [1175, 1175, 0.07, 0.14, "triangle", 0.12]],
    done: [[523, 523, 0, 0.1, "triangle", 0.15], [659, 659, 0.09, 0.1, "triangle", 0.15], [784, 784, 0.18, 0.1, "triangle", 0.15],
           [1047, 1047, 0.27, 0.32, "triangle", 0.17]],
  };
  function audio() {
    if (!snd.ac) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return null;
      snd.ac = new AC();
      snd.master = snd.ac.createGain(); snd.master.gain.value = 0.55; snd.master.connect(snd.ac.destination);
    }
    if (snd.ac.state === "suspended") snd.ac.resume().catch(() => {});
    return snd.ac;
  }
  function sfx(name) {
    if (!snd.on || document.hidden || !SOUNDS[name]) return;
    const now = performance.now();
    if (now - (snd.last[name] || 0) < 140) return;           // 같은 소리가 겹겹이 쌓이지 않게
    snd.last[name] = now;
    const ac = audio();
    if (!ac) return;
    const t0 = ac.currentTime + 0.01;
    for (const [f0, f1, at, dur, type, vol] of SOUNDS[name]) {
      const o = ac.createOscillator(), g = ac.createGain(), s = t0 + at;
      o.type = type; o.frequency.setValueAtTime(f0, s);
      if (f1 !== f0) o.frequency.exponentialRampToValueAtTime(f1, s + dur);
      g.gain.setValueAtTime(0.0001, s); g.gain.exponentialRampToValueAtTime(vol, s + 0.012); g.gain.exponentialRampToValueAtTime(0.0001, s + dur);
      o.connect(g); g.connect(snd.master);
      o.start(s); o.stop(s + dur + 0.03);
    }
  }

  // ============================================================
  // 작은 단추 줄 — 시간·날씨·소리·원래 보기 (사무실 왼쪽 아래)
  // ============================================================
  const ui = {};
  function button(cls, onClick) {
    const b = document.createElement("button");
    b.type = "button"; b.className = cls;
    b.addEventListener("click", ev => { ev.stopPropagation(); onClick(); });
    b.addEventListener("dblclick", ev => ev.stopPropagation());
    return b;
  }
  function setLabels() {
    if (!ui.time) return;
    const now = light.mode === "auto" ? ` · ${PHASE_NAME[light.phase] || ""}` : "";
    ui.time.innerHTML = `<span class="ic">${TIME_LABEL[light.mode].split(" ")[0]}</span><span class="lb">${TIME_LABEL[light.mode].split(" ")[1]}${now}</span>`;
    ui.time.title = "시간: " + (light.mode === "auto" ? "지금 시각 따라 바뀌어요" : TIME_LABEL[light.mode] + " 고정") + " — 누르면 바뀌어요";
    const wl = WX_LABEL[wx.mode], cur = wx.mode === "auto" ? ` · ${WX_LABEL[wx.kind].split(" ")[0]}` : "";
    ui.wx.innerHTML = `<span class="ic">${wl.split(" ")[0]}</span><span class="lb">${wl.split(" ")[1]}${cur}</span>`;
    ui.wx.title = "날씨: " + (wx.mode === "auto" ? "계절 따라 가끔 바뀌어요" : wl + " 고정") + " — 누르면 바뀌어요";
    ui.snd.innerHTML = `<span class="ic">${snd.on ? "🔊" : "🔈"}</span><span class="lb">${snd.on ? "소리 켬" : "소리 끔"}</span>`;
    ui.snd.setAttribute("aria-pressed", snd.on ? "true" : "false");
    ui.snd.title = snd.on ? "효과음 끄기" : "효과음 켜기 (보고·쪽지·질문·답장·완료)";
  }
  function buildUI() {
    const box = document.getElementById("office-box");
    if (!box || ui.bar) return;
    ui.bar = document.createElement("div");
    ui.bar.id = "fx-bar";
    ui.bar.setAttribute("role", "toolbar");
    ui.bar.setAttribute("aria-label", "사무실 연출");
    ui.time = button("fx-btn", () => {
      light.mode = TIME_MODES[(TIME_MODES.indexOf(light.mode) + 1) % TIME_MODES.length];
      store.set("gb.time", light.mode); clockGoal(); setLabels();
    });
    ui.wx = button("fx-btn", () => {
      wx.mode = WX_MODES[(WX_MODES.indexOf(wx.mode) + 1) % WX_MODES.length];
      store.set("gb.weather", wx.mode); wx.nextRoll = 0; setLabels();
    });
    ui.snd = button("fx-btn", () => {
      snd.on = !snd.on; store.set("gb.sound", snd.on ? "1" : "0"); setLabels();
      if (snd.on) { audio(); sfx("dm"); }
    });
    ui.reset = button("fx-btn fx-reset", resetCam);
    ui.reset.innerHTML = `<span class="ic">⤢</span><span class="lb">원래 보기</span>`;
    ui.reset.title = "원래 보기 (사무실을 더블클릭해도 돼요)";
    ui.reset.hidden = true;
    ui.bar.append(ui.time, ui.wx, ui.snd, ui.reset);
    box.append(ui.bar);
    setLabels();
  }

  // ---------- office-view 와 잇기 ----------
  function attach(s) {
    st = s;
    cv = document.getElementById("office-canvas");
    rollWeather();
    clockGoal();
    buildUI();
    bindInput();
  }
  // 프레임마다 — 카메라·조명·날씨를 한 걸음
  function tick(dt) {
    if (!st) return;
    camTick(dt);
    lightTick(dt);
    if (holds.size) holdTick();
    wxTick(dt, st.base?.cw || 0, st.base?.ch || 0);
  }
  function drawFront(ctx, cw, ch) {                          // 화면 좌표 — 조명 → 날씨 → 협업 효과
    drawLight(ctx, cw, ch);
    drawWeather(ctx);
    drawLines(ctx);
  }

  const api = { attach, tick, apply, drawBack, drawFront, drawTop: drawFlights, shadow, wasDrag, cursor, follow, snapshot, fire, demo, reset: resetCam,
                // 시험·데모용 — 시간·날씨를 코드로 고정
                setTime(m) { if (TIME_MODES.includes(m)) { light.mode = m; clockGoal(); setLabels(); } return light.mode; },
                setWeather(m) { if (WX_MODES.includes(m)) { wx.mode = m; wx.nextRoll = 0; } return wx.mode; },
                zoom(z, x, y) { if (st?.base) { zoomAt(x ?? st.base.cw / 2, y ?? st.base.ch / 2, z); } return cam.tz; },
                state: () => ({ time: light.mode, phase: light.phase, dark: +light.dark.toFixed(2), ta: +light.ta.toFixed(2), sun: +light.sun.toFixed(2), t: +L.t.toFixed(1), weather: wx.kind, particles: wx.n,
                                zoom: +cam.z.toFixed(2), follow: cam.follow, flights: flights.length, fl: flights.map(f => `${f.kind}:${((L.t - f.t0) / f.dur).toFixed(2)}`).join(" "), lines: lines.length, sound: snd.on }) };
  window.GB_FX = api;
  return api;
})();
