/**
 * 아이패드 홈 화면에 붙여 두는 작업 현황판 화면. 데이터는 /voice/board.json 에서 받는다.
 * 화면이 켜져 있는 동안 늘 듣다가 「클로드」 다음 말을 /voice/board/ask 로 보내고 답을 읽어 준다.
 * 명령에는 현황판 열쇠가 아닌 따로 넣은 명령 열쇠(boardTalkKey)를 쓴다.
 * (이 문자열은 TS 템플릿이라 스크립트 안에 역따옴표·역슬래시를 쓰지 않는다)
 */
export const WORK_BOARD_HTML = `<!doctype html>
<html lang="ko">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
<meta name="apple-mobile-web-app-title" content="작업 현황">
<meta name="theme-color" content="#0e0f11">
<title>작업 현황</title>
<style>
  :root {
    --bg: #0e0f11; --line: #23252a; --text: #eceef2; --sub: #9a9fa8; --dim: #63676f;
    --red: #ff5f57; --amber: #f5a524; --blue: #5aa9ff; --green: #3ecf8e;
  }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body { background: var(--bg); color: var(--text); height: 100%; overflow: hidden; }
  body {
    font: 16px/1.45 -apple-system, "Apple SD Gothic Neo", system-ui, sans-serif;
    -webkit-font-smoothing: antialiased; -webkit-user-select: none; user-select: none;
    padding: max(28px, env(safe-area-inset-top)) max(32px, env(safe-area-inset-right)) 0 max(32px, env(safe-area-inset-left));
    display: flex; flex-direction: column;
  }
  header { display: flex; align-items: baseline; gap: 28px; padding-bottom: 22px; border-bottom: 1px solid var(--line); }
  h1 { font-size: 26px; font-weight: 700; letter-spacing: -0.02em; }
  .count { display: flex; align-items: baseline; gap: 8px; color: var(--sub); font-size: 15px; }
  .count b { font-size: 30px; font-weight: 700; color: var(--text); font-variant-numeric: tabular-nums; letter-spacing: -0.02em; }
  .count.red b { color: var(--red); } .count.amber b { color: var(--amber); }
  .count.zero b { color: var(--dim); }
  #stamp { color: var(--dim); font-size: 13px; font-variant-numeric: tabular-nums; min-width: 92px; text-align: right; }
  #stamp.stale { color: var(--amber); }
  main { flex: 1; min-height: 0; display: grid; grid-template-columns: 1fr 1fr; gap: 48px; }
  .col { overflow-y: auto; -webkit-overflow-scrolling: touch; padding: 8px 0 28px; scrollbar-width: none; }
  .col::-webkit-scrollbar { display: none; }
  @media (orientation: portrait) {
    main { display: block; overflow-y: auto; }
    .col { overflow: visible; padding-bottom: 0; }
    .col + .col { padding-bottom: 28px; }
  }
  section h2 { font-size: 13px; font-weight: 600; color: var(--sub); letter-spacing: 0.04em; padding: 22px 0 6px; display: flex; gap: 8px; }
  section h2 span { color: var(--dim); font-variant-numeric: tabular-nums; }
  .row { display: grid; grid-template-columns: 10px 1fr auto; gap: 14px; padding: 14px 0; border-bottom: 1px solid var(--line); text-decoration: none; color: inherit; }
  .row:active { background: #16181b; }
  .dot { width: 8px; height: 8px; border-radius: 50%; margin-top: 8px; }
  .decision .dot { background: var(--red); } .stop .dot { background: var(--amber); }
  .run .dot { background: var(--blue); animation: pulse 1.6s ease-in-out infinite; } .done .dot { background: var(--green); }
  @keyframes pulse { 50% { opacity: 0.25; } }
  @media (prefers-reduced-motion: reduce) { .run .dot { animation: none; } }
  .title { font-size: 17px; font-weight: 600; letter-spacing: -0.01em; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
  .done .title { font-weight: 500; color: #d3d6dc; }
  .tag { display: inline-block; font-size: 11px; font-weight: 600; color: var(--sub); border: 1px solid var(--line); border-radius: 4px; padding: 0 5px; margin-left: 6px; vertical-align: 2px; }
  .line { color: var(--sub); font-size: 14px; margin-top: 3px; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
  .decision .line { color: #ffb3ae; }
  .at { color: var(--dim); font-size: 13px; font-variant-numeric: tabular-nums; padding-top: 3px; }
  .empty { color: var(--dim); font-size: 14px; padding: 14px 0; }
  #talk { align-self: center; margin-right: auto; margin-left: -12px; padding: 9px 20px; border-radius: 999px; background: #1a1d22; color: var(--sub); font-size: 15px; font-weight: 600; }
  #talk[data-s="hear"] { background: #1f3b63; color: #cfe3ff; }
  #talk[data-s="busy"] { background: #3a2c10; color: #ffd68a; }
  #talk[data-s="off"] { background: #3a1614; color: #ffb3ae; }
  #voice { display: none; padding: 18px 0 16px; border-bottom: 1px solid var(--line); }
  #voice .q { color: var(--sub); font-size: 17px; }
  #voice .a { font-size: 21px; font-weight: 600; margin-top: 6px; max-height: 30vh; overflow-y: auto; white-space: pre-wrap; }
  #err { display: none; color: var(--amber); font-size: 14px; padding-top: 16px; }
</style>
</head>
<body>
<header>
  <h1>작업 현황</h1>
  <div id="talk" data-s="off">🎙 준비 중</div>
  <div class="count" id="c-decision"><b>0</b>결정 필요</div>
  <div class="count" id="c-stop"><b>0</b>중단</div>
  <div class="count" id="c-run"><b>0</b>진행 중</div>
  <div class="count" id="c-done"><b>0</b>끝남</div>
  <div id="stamp"></div>
</header>
<div id="err"></div>
<div id="voice"><div class="q"></div><div class="a"></div></div>
<main>
  <div class="col">
    <section id="s-run"><h2>진행 중 <span></span></h2><div></div></section>
    <section id="s-stop"><h2>중단 <span></span></h2><div></div></section>
  </div>
  <div class="col">
    <section id="s-decision"><h2>결정 필요 <span></span></h2><div></div></section>
    <section id="s-done"><h2>끝남 · 최근 24시간 <span></span></h2><div></div></section>
  </div>
</main>
<script>
(function () {
  var q = new URLSearchParams(location.search);
  if (q.get("k")) { localStorage.setItem("voiceBoardKey", q.get("k")); history.replaceState(null, "", location.pathname); }
  var key = localStorage.getItem("voiceBoardKey") || "";
  var GROUPS = ["decision", "stop", "run", "done"];
  var EMPTY = { decision: "없음", stop: "없음", run: "진행 중인 작업 없음", done: "없음" };
  var lastOk = 0;

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }
  function row(it) {
    var r = el(it.url ? "a" : "div", "row " + it.group);
    if (it.url) r.href = it.url;
    r.appendChild(el("span", "dot"));
    var body = el("div");
    var t = el("div", "title", it.title);
    if (it.voice) t.appendChild(el("span", "tag", "음성"));
    if (it.guess) t.appendChild(el("span", "tag", "추정"));
    body.appendChild(t);
    var sub = it.group === "decision" && it.decision ? it.decision : it.line;
    if (sub) body.appendChild(el("div", "line", sub));
    r.appendChild(body);
    r.appendChild(el("span", "at", it.at || ""));
    return r;
  }
  function render(data) {
    GROUPS.forEach(function (g) {
      var list = data.items.filter(function (i) { return i.group === g; });
      var c = document.getElementById("c-" + g);
      c.querySelector("b").textContent = list.length;
      c.className = "count" + (list.length === 0 ? " zero" : g === "decision" ? " red" : g === "stop" ? " amber" : "");
      var s = document.getElementById("s-" + g);
      s.querySelector("h2 span").textContent = list.length || "";
      var box = s.querySelector("div");
      box.replaceChildren();
      if (!list.length) box.appendChild(el("div", "empty", EMPTY[g]));
      list.forEach(function (i) { box.appendChild(row(i)); });
      if (g === "stop") s.style.display = list.length ? "" : "none";
    });
  }
  function stamp() {
    var s = document.getElementById("stamp");
    if (!lastOk) { s.textContent = ""; return; }
    var d = new Date(lastOk);
    s.textContent = "갱신 " + String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0");
    s.className = Date.now() - lastOk > 120000 ? "stale" : "";
  }
  function showErr(msg) {
    var e = document.getElementById("err");
    e.textContent = msg; e.style.display = msg ? "block" : "none";
  }
  function load() {
    fetch("/voice/board.json", { headers: { Authorization: "Bearer " + key }, cache: "no-store" })
      .then(function (r) {
        if (r.status === 401) throw new Error("열쇠가 맞지 않습니다. 처음 받은 주소로 다시 열어 주세요.");
        if (!r.ok) throw new Error("보드를 읽지 못했습니다 (" + r.status + ")");
        return r.json();
      })
      .then(function (d) { lastOk = Date.now(); showErr(""); render(d); stamp(); })
      .catch(function (e) { showErr(e.message || "Mac Pro 에 연결되지 않습니다"); stamp(); });
  }
  function wake() {
    if (navigator.wakeLock) navigator.wakeLock.request("screen").catch(function () {});
  }
  document.addEventListener("visibilitychange", function () {
    if (document.visibilityState === "visible") { wake(); load(); }
  });
  wake(); load();
  setInterval(load, 15000);
  setInterval(stamp, 30000);
})();

// 늘 듣기: 「클로드」가 들리면 그 뒤 말을 보내고 답을 읽어 준다
(function () {
  var R = window.SpeechRecognition || window.webkitSpeechRecognition;
  var pill = document.getElementById("talk");
  var box = document.getElementById("voice");
  // 명령 열쇠는 주소에 두지 않고 기기에 한 번 넣어 둔다 (현황판 열쇠와 따로)
  var TALK_KEY = "voiceTalkKey";
  var WAKE = /(클로드|글로드|크로드|claude)( ?야| ?아)?/gi;
  var SILENCE_MS = 1600;      // 말이 끝났다고 보는 조용한 시간
  var WAIT_COMMAND_MS = 7000; // 「클로드」만 듣고 다음 말을 기다리는 시간
  var ASK_TIMEOUT_MS = 130000;
  var BUSY_LIMIT_MS = 240000; // 무슨 일이 있어도 이 시간 뒤엔 다시 듣는다
  var ANSWER_SHOW_MS = 90000;
  var QUIET_ERRORS = { "no-speech": 1, "aborted": 1 };
  var rec = null, busy = 0, blocked = false, timer = 0, hideTimer = 0, startedAt = 0, retryMs = 300, lastError = "";
  var player = new Audio(), audioUrl = "";

  function setPill(s, text) { pill.dataset.s = s; pill.textContent = text; }
  function show(q, a) {
    clearTimeout(hideTimer);
    box.querySelector(".q").textContent = q || "";
    box.querySelector(".a").textContent = a || "";
    box.style.display = q || a ? "block" : "none";
    if (a) hideTimer = setTimeout(function () { show("", ""); }, ANSWER_SHOW_MS);
  }
  function idle() { setPill("listen", "🎙 「클로드」 하고 부르세요"); }
  function talkKey() { return localStorage.getItem(TALK_KEY) || ""; }
  if (!R) { setPill("off", "이 기기는 음성 인식이 안 돼요"); return; }

  function listen() {
    if (rec || busy || blocked || document.visibilityState !== "visible") return;
    if (!talkKey()) { setPill("off", "🎙 눌러서 열쇠 넣기"); return; }
    rec = new R();
    rec.lang = "ko-KR"; rec.continuous = true; rec.interimResults = true;
    lastError = "";
    rec.onresult = function (e) {
      var t = "";
      for (var i = 0; i < e.results.length; i++) t += e.results[i][0].transcript;
      heard(t);
    };
    rec.onerror = function (e) {
      lastError = e.error;
      if (e.error === "not-allowed" || e.error === "service-not-allowed") {
        blocked = true;
        setPill("off", "🎙 눌러서 듣기 켜기");
      }
    };
    rec.onend = function () {
      rec = null;
      clearTimeout(timer);
      if (busy || blocked) return;
      // 조용해서 끝난 건 바로 다시 듣고, 진짜 오류로 금방 끝나면 점점 늦게 다시 시도한다
      var failedFast = !QUIET_ERRORS[lastError] && Date.now() - startedAt < 3000;
      retryMs = failedFast ? Math.min(retryMs * 2, 30000) : 300;
      setTimeout(listen, retryMs);
    };
    try { startedAt = Date.now(); rec.start(); idle(); } catch (err) { rec = null; setTimeout(listen, 3000); }
  }

  function heard(t) {
    var m, end = -1;
    WAKE.lastIndex = 0;
    while ((m = WAKE.exec(t))) end = m.index + m[0].length;
    if (end < 0) return;
    var command = t.slice(end).replace(/^[ ,.!?]+/, "").trim();
    setPill("hear", "듣는 중…");
    show(command || "말씀하세요", "");
    clearTimeout(timer);
    timer = setTimeout(function () {
      if (command) ask(command);
      else { show("", ""); if (rec) rec.abort(); }
    }, command ? SILENCE_MS : WAIT_COMMAND_MS);
  }

  function ask(command) {
    var id = ++busy; // 이 질문이 끝났는지는 id 로 가린다 (여러 경로에서 done 이 불려도 한 번만)
    var ctl = new AbortController();
    var watchdog = setTimeout(function () { ctl.abort(); done(); }, BUSY_LIMIT_MS);
    function done() {
      if (busy !== id) return;
      busy = 0;
      clearTimeout(watchdog);
      player.onended = player.onerror = player.onpause = null;
      if (audioUrl) { URL.revokeObjectURL(audioUrl); audioUrl = ""; }
      idle(); listen();
    }
    function speak(text) {
      if (!window.speechSynthesis || !text) return done();
      var u = new SpeechSynthesisUtterance(text);
      u.lang = "ko-KR"; u.onend = done; u.onerror = done;
      speechSynthesis.speak(u);
      // 소리 재생이 막히면 끝 신호가 안 올 수 있다
      setTimeout(done, Math.min(text.length * 250 + 5000, 90000));
    }
    if (rec) rec.abort();
    setPill("busy", "생각 중…");
    show(command, "");
    var replyText = "";
    var askTimer = setTimeout(function () { ctl.abort(); }, ASK_TIMEOUT_MS);
    fetch("/voice/board/ask", {
      method: "POST",
      headers: { Authorization: "Bearer " + talkKey(), "Content-Type": "application/json" },
      body: JSON.stringify({ text: command }),
      signal: ctl.signal
    })
      .then(function (r) {
        if (r.status === 401) throw new Error("열쇠가 맞지 않아요. 열쇠를 다시 넣어 주세요.");
        if (!r.ok) throw new Error("답을 받지 못했어요 (" + r.status + ")");
        var type = r.headers.get("Content-Type") || "";
        if (type.indexOf("json") >= 0) return r.json().then(function (d) { replyText = d.reply || ""; return null; });
        replyText = decodeURIComponent(r.headers.get("X-Reply-Text") || "");
        return r.blob();
      })
      .then(function (audio) {
        clearTimeout(askTimer);
        if (busy !== id) return;
        show(command, replyText);
        setPill("busy", "답하는 중…");
        if (!audio) return speak(replyText);
        audioUrl = URL.createObjectURL(audio);
        player.src = audioUrl;
        player.onended = player.onerror = player.onpause = done;
        player.play().catch(function () { player.onended = player.onerror = player.onpause = null; speak(replyText); });
      })
      .catch(function (e) {
        clearTimeout(askTimer);
        show(command, e.name === "AbortError" ? "답이 너무 늦어요. 디스코드를 확인해 주세요." : e.message || "연결되지 않아요");
        done();
      });
  }

  // 한 번 눌러 두면 소리 재생 제한이 풀린다. 열쇠가 없으면 받고, 막혔던 듣기도 다시 켠다
  document.addEventListener("pointerdown", function () {
    if (!player.src) { player.src = "data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQAAAAA="; player.play().catch(function () {}); }
    if (blocked) { blocked = false; listen(); }
  });
  pill.addEventListener("click", function () {
    if (talkKey()) return;
    var k = (prompt("음성 명령 열쇠를 넣어 주세요") || "").trim();
    if (!k) return;
    localStorage.setItem(TALK_KEY, k);
    listen();
  });
  document.addEventListener("visibilitychange", function () {
    if (document.visibilityState === "visible") listen();
    else if (rec) rec.abort();
  });
  listen();
})();
</script>
</body>
</html>
`;
