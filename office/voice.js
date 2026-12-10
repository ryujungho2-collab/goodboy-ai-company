"use strict";
// 🎙️ 음성 지시 — 브라우저 음성 인식(Web Speech API)으로 말한 내용을 지시창(#boss-text)에 받아 적는다.
// 크롬·엣지·사파리에서 되고, 보안 주소(이 PC 의 localhost 또는 https)에서만 마이크를 쓸 수 있다.
// 휴대폰에서 http 주소로 열었으면 버튼 대신 휴대폰 키보드의 마이크(받아쓰기)를 쓰면 된다.
// 말하는 동안 회색 글씨로 미리 보여 주고, 멈추면 확정한다. "보내", "전송" 으로 끝나면 바로 보낸다.
(function () {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  const text = document.getElementById("boss-text"), files = document.getElementById("btn-files");
  if (!text || !files) return;
  const btn = document.createElement("button");
  btn.type = "button"; btn.className = "ghost sm"; btn.id = "btn-voice"; btn.textContent = "🎙️ 말로";
  files.after(btn);
  if (!SR || !window.isSecureContext) {
    btn.title = window.isSecureContext ? "이 브라우저는 음성 인식을 지원하지 않아요 (크롬·엣지·사파리)" : "http 주소에서는 마이크를 못 써요 — 휴대폰 키보드의 마이크(받아쓰기)를 쓰세요";
    btn.onclick = () => alert(btn.title);
    btn.classList.add("off");
    return;
  }
  btn.title = "눌러서 말하기 (다시 누르면 멈춤). 끝에 '보내' 라고 하면 바로 보내요";
  let rec = null, base = "", on = false;
  const SEND = /\s*(보내|보내줘|전송|전송해)\s*[.!]?\s*$/;
  function start() {
    rec = new SR(); rec.lang = "ko-KR"; rec.interimResults = true; rec.continuous = true;
    base = text.value ? text.value.replace(/\s*$/, " ") : "";
    rec.onresult = (e) => {
      let fin = "", mid = "";
      for (let i = e.resultIndex; i < e.results.length; i++) (e.results[i].isFinal ? (fin += e.results[i][0].transcript) : (mid += e.results[i][0].transcript));
      if (fin) base += fin.trim() + " ";
      text.value = (base + mid).trimStart();
      text.classList.toggle("dictating", !!mid);
      text.dispatchEvent(new Event("input"));
      if (fin && SEND.test(base)) {
        text.value = base.replace(SEND, "").trim(); stop();
        document.getElementById("boss-form")?.requestSubmit?.();
      }
    };
    rec.onerror = (e) => { if (e.error === "not-allowed") alert("마이크 권한을 허용해 주세요"); stop(); };
    rec.onend = () => { if (on) { try { rec.start(); } catch { stop(); } } };   // 잠깐 조용하면 끊기므로 다시 듣는다
    rec.start(); on = true; btn.classList.add("rec"); btn.textContent = "⏺️ 듣는 중…";
  }
  function stop() { on = false; try { rec?.stop(); } catch {} btn.classList.remove("rec"); btn.textContent = "🎙️ 말로"; text.classList.remove("dictating"); }
  btn.onclick = () => (on ? stop() : start());
})();
