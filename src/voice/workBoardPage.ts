/**
 * 아이패드 홈 화면에 붙여 두는 작업 현황판 화면. 데이터는 /voice/board.json 에서 받는다.
 * 화면이 켜져 있는 동안 마이크 소리를 말 단위로 잘라 /voice/board/hear 로 보내 받아 적고(hear.ts),
 * 「클로드」 다음 말을 /voice/board/ask 로 보내 답을 읽어 준다.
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
  #talk { align-self: center; margin-left: -12px; padding: 9px 20px; border-radius: 999px; background: #1a1d22; color: var(--sub); font-size: 15px; font-weight: 600; }
  #talk[data-s="hear"] { background: #1f3b63; color: #cfe3ff; }
  #talk[data-s="busy"] { background: #3a2c10; color: #ffd68a; }
  #talk[data-s="off"] { background: #3a1614; color: #ffb3ae; }
  #night { align-self: center; color: var(--dim); font-size: 14px; font-weight: 600; white-space: nowrap; }
  #night.on { color: #b9b4ff; }
  #voice { display: none; padding: 18px 0 16px; border-bottom: 1px solid var(--line); }
  #voice .q { color: var(--sub); font-size: 17px; }
  #voice .a { font-size: 21px; font-weight: 600; margin-top: 6px; max-height: 30vh; overflow-y: auto; white-space: pre-wrap; }
  #cam-box { display: none; position: fixed; right: 20px; bottom: 20px; width: 240px; padding: 10px 12px 12px; border-radius: 18px; background: var(--bg); }
  body.away #cam-box { display: block; }
  #cam { width: 100%; border-radius: 12px; background: #000; opacity: 0.85; transform: scaleX(-1); }
  #home { display: block; width: 100%; margin-top: 10px; padding: 14px; border: 0; border-radius: 12px; background: #1f3b63; color: #cfe3ff; font: inherit; font-size: 17px; font-weight: 600; }
  #cam-note { color: var(--amber); font-size: 14px; font-weight: 600; padding-bottom: 8px; text-align: right; }
  #err { display: none; color: var(--amber); font-size: 14px; padding-top: 16px; }
</style>
</head>
<body>
<header>
  <h1>작업 현황</h1>
  <div id="talk" data-s="off">🎙 준비 중</div>
  <div id="night"></div>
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
<div id="cam-box"><div id="cam-note"></div><video id="cam" playsinline muted autoplay></video><button id="home" type="button">집에 왔어요</button></div>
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

// 늘 듣기: 마이크 소리를 말 단위로 잘라 Mac 으로 보내 받아 적고, 「클로드」가 들리면 그 뒤 말에 답한다
(function () {
  var pill = document.getElementById("talk");
  var box = document.getElementById("voice");
  // 명령 열쇠는 주소에 두지 않고 기기에 한 번 넣어 둔다 (현황판 열쇠와 따로)
  var TALK_KEY = "voiceTalkKey";
  var BUILD = "__BUILD__";      // 서버가 화면 내용으로 만든 값. 달라지면 새 화면을 받는다
  var RATE = 16000;             // Mac 으로 보내는 소리 (16kHz 모노)
  var FRAME = 4096;
  var START_FRAMES = 2;         // 연달아 이만큼 소리가 나야 말이 시작됐다고 본다
  var END_SILENCE_MS = 800;     // 이만큼 조용하면 조각을 끊어 미리 받아 적는다 (명령은 아래 시간까지 더 기다렸다가 보낸다)
  var DONE_WAIT_MS = 1800;      // 명령이 문장으로 끝났으면 말이 멎고 이만큼 뒤에 보낸다
  var OPEN_WAIT_MS = 2500;      // 「~하는데」「~별로」처럼 덜 끝난 말이면 더 기다린다
  // 위스퍼는 덜 끝난 말에도 마침표를 찍어서 부호 대신 말끝을 본다
  var CLOSED = /([?]|줘|해|봐|까|야|니|냐|요|다|지|어|아|라|래|돼)[.!]?$/;
  var MAX_COMMAND_MS = 30000;   // 이어 붙인 명령은 이 길이를 넘으면 그대로 보낸다
  var MAX_QUEUE = 5;            // 받아 적기가 늦을 때 쌓아 둘 조각 수. 넘으면 오래된 것부터 버린다
  var UNDER_VOICE = 0.15;       // 말소리의 이 비율보다 작은 소리는 쉬는 것으로 본다 (주변 소음을 말로 알고 끝을 못 찾지 않게)
  var MAX_SEG_MS = 8000;
  var CARRY_MS = 2000;          // 길어서 끊은 조각의 끝을 다음 조각 앞에 다시 붙인다 (끊긴 자리에 걸친 말을 살리려고)
  var STEADY_FRAMES = 36;       // 이만큼(약 3초) 소리 크기가 고르면 환풍기 같은 한결같은 소음으로 본다
  var STEADY_RATIO = 0.5;       // 가장 작은 소리가 평균의 이 비율을 넘으면 고른 소리다 (말은 음절 사이가 푹 꺼진다)
  var STEADY_PRE_MS = 1200;     // 소음 속에서는 말 첫머리가 늦게 잡혀서 앞 소리를 더 길게 붙인다
  var OVER_STEADY = 1.15;       // 한결같은 소음 위에서는 이만큼만 커도 말로 본다
  var MIN_VOICED_MS = 200;
  var PRE_ROLL_MS = 500;        // 말 첫머리가 잘리지 않게 앞 소리를 붙인다
  var MIN_LEVEL = 0.00006;      // 이보다 작은 소리는 말로 보지 않는다 (소리 처리를 끄면 마이크 소리가 아주 작게 들어온다)
  var MAX_BOOST = 300;          // 작게 들어온 말은 보내기 전에 이 배수까지 키운다
  var OVER_FLOOR = 2.8;         // 주변 소음보다 이만큼 커야 말로 본다
  var FOLLOW_MS = 8000;         // 「클로드」만 부른 뒤 다음 말을 기다리는 시간
  var AFTER_PLAY_MS = 400;      // 답 소리가 끝난 뒤 울림이 가라앉는 시간
  var STATUS_MS = 10000;
  var TEST_GAP_MS = 2500;       // 점검 소리 토막 사이
  var STALL_MS = 6000;          // 이만큼 소리가 안 들어오면 마이크를 다시 켠다
  var MIC_RETRY_MS = 15000;
  var DEAD_MS = 20000;          // 소리가 이만큼 완전히 0 이면 다른 앱이 마이크를 쥔 것으로 보고 다시 잡는다
  var HEAR_TIMEOUT_MS = 25000;  // 받아 적기 답이 이만큼 안 오면 버리고 다시 듣는다
  var ASK_TIMEOUT_MS = 130000;
  var BUSY_LIMIT_MS = 240000;   // 무슨 일이 있어도 이 시간 뒤엔 다시 듣는다
  var ANSWER_SHOW_MS = 90000;
  var REPLY_GAIN = 1.3;         // 답은 조금 크게 읽는다 (넘치는 소리는 압축기가 누른다)
  var AC = window.AudioContext || window.webkitAudioContext;
  var away = false, busy = 0, seq = 0, hideTimer = 0, followTimer = 0;
  var ctx = null, stream = null, nodes = [], starting = false, lastFrameAt = 0, micError = "", hearError = "";
  var chunkNo = 0, pending = null, pendingTimer = 0, tops = [0, 0, 0], cancelReply = null, gen = 0;
  var floor = 0.002, steady = 0, recent = [], voicedRun = 0, speaking = false, seg = [], segMs = 0, voicedMs = 0, silenceMs = 0, segLevel = 0, pre = [], preMs = 0;
  var gateUntil = 0, followUntil = 0, deadMs = 0, queue = [], sending = false, sent = 0, lastHeard = "", peak = 0, playPeak = 0, played = 0, lastTiming = "", source = null, testSeen = 0;

  // 야간 모드: 삑 소리도 답 소리도 내지 않고 글로만 보여 준다. 상태는 Mac 이 정하고 답할 때마다 알려 준다
  var night = false, nightBox = document.getElementById("night");
  function setNight(n) {
    if (!n) return;
    night = !!n.on;
    nightBox.className = night ? "on" : "";
    nightBox.textContent = night ? "🌙 야간 모드" + (n.until ? " · " + n.until + "까지 소리 없음" : " · 소리 없음") : "🔊 소리 켜짐" + (n.manual ? " · 야간 모드 꺼 둠" : "");
    if (night && cancelReply) cancelReply(); // 읽던 중에 밤이 되면 소리만 멈춘다 (글은 남는다)
  }

  function setPill(s, text) { pill.dataset.s = s; pill.textContent = text; }
  function show(q, a) {
    clearTimeout(hideTimer);
    box.querySelector(".q").textContent = q || "";
    box.querySelector(".a").textContent = a || "";
    box.style.display = q || a ? "block" : "none";
    if (a) hideTimer = setTimeout(function () { show("", ""); }, ANSWER_SHOW_MS);
  }
  function talkKey() { return localStorage.getItem(TALK_KEY) || ""; }
  function live() {
    return !!stream && stream.getAudioTracks().some(function (t) { return t.readyState === "live"; });
  }
  function idle() {
    if (busy) return;
    if (!talkKey()) return setPill("off", "🎙 눌러서 열쇠 넣기");
    if (micError) return setPill("off", micError);
    if (!live() || !ctx) return setPill("off", "🎙 마이크 켜는 중");
    if (deadMs >= DEAD_MS) return setPill("off", "🎙 다른 앱이 마이크를 쓰고 있어요");
    if (ctx.state !== "running") return setPill("off", "🎙 화면을 한 번 눌러 주세요");
    if (pending) return setPill("hear", "듣는 중…");
    if (Date.now() < followUntil) return setPill("hear", "말씀하세요");
    setPill("listen", away ? "🏠 「클로드, 나 왔어」만 들어요" : "🎙 「클로드」 하고 부르세요");
  }

  function resetSeg() { speaking = false; seg = []; segMs = 0; voicedMs = 0; silenceMs = 0; segLevel = 0; voicedRun = 0; tops = [0, 0, 0]; }
  function stop() {
    nodes.forEach(function (n) { try { n.disconnect(); } catch (err) {} });
    nodes = [];
    if (stream) stream.getTracks().forEach(function (t) { t.onended = null; t.stop(); });
    stream = null; pre = []; preMs = 0; queue = []; dropPending();
    recent = []; steady = 0; gen++;
    resetSeg();
  }
  function wakeSound() {
    if (!ctx) return;
    var waited = new Promise(function (ok) { setTimeout(ok, 800); });
    Promise.race([ctx.state === "running" ? Promise.resolve() : ctx.resume(), waited]).then(idle, idle);
  }
  function start() {
    if (starting || !talkKey() || document.visibilityState !== "visible") return idle();
    if (live()) return wakeSound();
    if (!navigator.mediaDevices || !AC) { micError = "🎙 마이크는 「작업 현황 S」에서만 켜져요"; return idle(); }
    stop();
    starting = true;
    idle();
    // 통화용 소리 처리(에코·잡음 제거)는 끈다. 가까운 목소리에 맞춰져 있어 멀리서 부르는 말을 깎고, 답 소리도 작게 낸다.
    // 답을 읽는 동안에는 듣지 않으므로 에코 제거가 없어도 제 소리를 다시 듣지 않는다
    navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: true, channelCount: 1 }, video: false })
      .then(function (s) {
        starting = false; micError = "";
        if (document.visibilityState !== "visible") { s.getTracks().forEach(function (t) { t.stop(); }); return; }
        stream = s;
        s.getAudioTracks().forEach(function (t) {
          t.onended = function () { if (stream === s) { stop(); idle(); setTimeout(start, 1000); } };
        });
        // 마이크를 잡은 뒤에 만들어야 아이패드가 누르지 않아도 소리를 풀어 준다
        if (!ctx) ctx = new AC();
        var src = ctx.createMediaStreamSource(s), proc = ctx.createScriptProcessor(FRAME, 1, 1), mute = ctx.createGain();
        mute.gain.value = 0; // 처리기는 출력에 이어져 있어야 돈다. 마이크 소리가 스피커로 나가지 않게 0 으로
        proc.onaudioprocess = onAudio;
        src.connect(proc); proc.connect(mute); mute.connect(ctx.destination);
        nodes = [src, proc, mute];
        lastFrameAt = Date.now();
        wakeSound();
        report();
      })
      .catch(function (e) {
        starting = false;
        micError = "🎙 마이크를 켜지 못했어요 (" + (e.name || "오류") + ")";
        idle();
        setTimeout(start, MIC_RETRY_MS);
      });
  }

  // 소리 크기로 말의 시작과 끝을 가른다. 주변 소음 크기(floor)는 조용할 때마다 따라간다
  function onAudio(e) {
    var x = e.inputBuffer.getChannelData(0), n = x.length, sum = 0, i;
    for (i = 0; i < n; i++) sum += x[i] * x[i];
    var level = Math.sqrt(sum / n), ms = n / ctx.sampleRate * 1000, now = Date.now();
    lastFrameAt = now;
    // 다른 앱이나 사파리 탭이 마이크를 쥐고 있으면 오류 없이 0 만 들어온다
    deadMs = level < 0.000001 ? deadMs + ms : 0;
    if (level > peak) peak = level;
    if (source && level > playPeak) playPeak = level;
    if (busy || now < gateUntil) { if (speaking) resetSeg(); return; }
    var pcm = shrink(x, ctx.sampleRate);
    pcm.no = ++chunkNo;
    // 환풍기처럼 한결같은 소음이 깔리면 그 크기를 바로 기준으로 삼는다. 안 그러면 소음 전체를 말로 알고 끝을 못 찾는다
    recent.push(level); if (recent.length > STEADY_FRAMES) recent.shift();
    if (recent.length === STEADY_FRAMES) {
      var low = recent[0], total = 0;
      for (i = 0; i < STEADY_FRAMES; i++) { total += recent[i]; if (recent[i] < low) low = recent[i]; }
      // 말이 얹히면 고르지 않게 보이지만 소음은 그대로 깔려 있다. 소리가 확 줄 때까지는 마지막 소음 크기를 기준으로 둔다
      // 말하는 중에는 기준을 올리지 않는다 (길게 이어지는 말을 소음으로 삼아 중간에 끊지 않게)
      if (low > total / STEADY_FRAMES * STEADY_RATIO) { if (!speaking || total / STEADY_FRAMES < steady) steady = total / STEADY_FRAMES; }
      else if (level < steady * STEADY_RATIO) steady = 0;
    }
    // 말소리 크기는 세 번째로 큰 값으로 잡는다 (문 닫는 소리 한 번에 기준이 치솟지 않게)
    var voice = Math.max(tops[2], pending ? pending.item.voice : 0);
    var voiced = level > Math.max(steady ? steady * OVER_STEADY : floor * OVER_FLOOR, MIN_LEVEL, voice * UNDER_VOICE);
    if (!speaking) {
      pre.push(pcm); preMs += ms;
      while (preMs > Math.max(steady ? STEADY_PRE_MS : PRE_ROLL_MS, pre.carry || 0) && pre.length > 1) { pre.shift(); preMs -= ms; }
      if (pre.carry) pre.carry = Math.max(pre.carry - ms, 0);
      if (voiced) voicedRun++; else { voicedRun = 0; floor = Math.max(floor * 0.9 + level * 0.1, 0.00002); }
      if (voicedRun >= START_FRAMES) {
        speaking = true; seg = pre; segMs = preMs; voicedMs = voicedRun * ms; silenceMs = 0; segLevel = 0; pre = []; preMs = 0;
        if (pill.dataset.s === "listen") setPill("hear", "듣는 중…");
      }
      return;
    }
    seg.push(pcm); segMs += ms; segLevel += level;
    if (level > tops[2]) { tops[2] = level; tops.sort(function (a, b) { return b - a; }); }
    if (voiced) { voicedMs += ms; silenceMs = 0; } else silenceMs += ms;
    if (silenceMs < END_SILENCE_MS && segMs < MAX_SEG_MS) return;
    var done = { chunks: seg, ms: segMs, voiceEnd: now - silenceMs, voice: voice, cut: segMs >= MAX_SEG_MS && silenceMs < END_SILENCE_MS }, enough = voicedMs >= MIN_VOICED_MS;
    if (done.cut) {
      // 끊이지 않는 소리(TV)는 길이로 끊되, 끝부분을 다음 조각 앞에 다시 붙인다
      pre = []; preMs = 0;
      for (i = seg.length - 1; i >= 0 && preMs < CARRY_MS; i--) { pre.unshift(seg[i]); preMs += ms; }
      pre.carry = CARRY_MS;
    }
    resetSeg();
    if (enough) { queue.push(done); if (queue.length > MAX_QUEUE && !pending) queue.shift(); pump(); }
    idle();
  }
  function shrink(x, rate) {
    var step = rate / RATE, n = Math.floor(x.length / step), out = new Float32Array(n), i, j, a, b, sum;
    for (i = 0; i < n; i++) {
      a = Math.floor(i * step); b = Math.max(a + 1, Math.floor((i + 1) * step)); sum = 0;
      for (j = a; j < b; j++) sum += x[j];
      out[i] = sum / (b - a);
    }
    return out;
  }
  function wav(chunks) {
    var len = 0, top = 0, i, j, off = 44, c, a;
    for (i = 0; i < chunks.length; i++) {
      c = chunks[i]; len += c.length;
      for (j = 0; j < c.length; j++) { a = c[j] < 0 ? -c[j] : c[j]; if (a > top) top = a; }
    }
    // 멀리서 난 작은 말도 받아 적히게 가장 큰 소리를 기준으로 키운다
    var boost = Math.min(0.7 / (top || 1), MAX_BOOST);
    var buf = new ArrayBuffer(44 + len * 2), v = new DataView(buf);
    function tag(at, s) { for (var k = 0; k < s.length; k++) v.setUint8(at + k, s.charCodeAt(k)); }
    tag(0, "RIFF"); v.setUint32(4, 36 + len * 2, true); tag(8, "WAVE"); tag(12, "fmt ");
    v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
    v.setUint32(24, RATE, true); v.setUint32(28, RATE * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
    tag(36, "data"); v.setUint32(40, len * 2, true);
    for (i = 0; i < chunks.length; i++) {
      c = chunks[i];
      for (j = 0; j < c.length; j++, off += 2) v.setInt16(off, Math.max(-1, Math.min(1, c[j] * boost)) * 32767, true);
    }
    return buf;
  }

  // 말 조각을 하나씩 Mac 으로 보낸다. 「클로드」만 들렸으면 다음 조각을 명령으로 받는다
  function pump() {
    if (sending || !queue.length) return;
    if (busy) { queue = []; return; }
    // 말을 시작한 때가 기다리는 시간 안이었으면 이어 말한 것으로 본다 (긴 말은 끝날 때 이미 시간이 지나 있다)
    var item = queue.shift(), before = pending;
    // 보내기를 미뤄 둔 명령이 있으면 그 뒤에 이어 붙여 통째로 다시 받아 적는다
    if (before) { item = join(before.item, item); while (queue.length && item.ms < MAX_COMMAND_MS) item = join(item, queue.shift()); }
    // 명령을 이미 알아들은 뒤에는 이어 붙인 소리에서 「클로드」를 놓쳐도 명령으로 받는다
    var follow = before && (before.command || before.follow) ? 1 : !before && Date.now() < followUntil + item.ms + 1500 ? 1 : 0;
    var ctl = new AbortController(), limit = setTimeout(function () { ctl.abort(); }, HEAR_TIMEOUT_MS), sentGen = gen;
    sending = true;
    fetch("/voice/board/hear?follow=" + follow, {
      method: "POST",
      headers: { Authorization: "Bearer " + talkKey(), "Content-Type": "audio/wav" },
      body: wav(item.chunks),
      signal: ctl.signal
    })
      .then(function (r) {
        clearTimeout(limit);
        if (r.status === 401) throw new Error("🎙 열쇠가 맞지 않아요");
        if (!r.ok) throw new Error("🎙 받아 적기가 잠시 안 돼요 (" + r.status + ")");
        return r.json();
      })
      .then(function (d) {
        setNight(d.night);
        sending = false; sent++; hearError = ""; lastHeard = (d.heard || "").slice(0, 200);
        // 받아 적는 사이에 화면이 내려갔으면 답하지 않는다
        if (document.visibilityState !== "visible" || sentGen !== gen) return idle();
        if (before || d.command || (d.wake && item.cut)) {
          var command = d.command || (before ? before.command : "");
          // 이어진 소리에 새 말이 없었으면(기침·잡음) 원래 말이 끝난 때부터 센다. 그런 소리가 길게 이어지거나 되풀이되면 더 기다리지 않는다
          var same = before && command && plain(command) === plain(before.command) ? before.same + 1 : 0;
          if (same) item.voiceEnd = before.item.voiceEnd;
          pending = { item: item, follow: follow, command: command, open: !CLOSED.test(command), same: same, quiet: d.quiet, now: (same > 1 && !speaking && !voicedRun && !queue.length) || (same && item.cut) || item.ms >= MAX_COMMAND_MS };
          if (command) show(command, "");
          idle();
          return settle();
        }
        if (d.wake) waitMore();
        idle(); pump();
      })
      .catch(function (e) {
        clearTimeout(limit);
        sending = false;
        // 뒷말을 받아 적지 못했어도 앞서 알아들은 명령은 보낸다. 아직 말하는 중이면 그 소리까지 붙여 다시 받아 적는다
        if (before && before.command && !away && sentGen === gen) { pending = before; pending.item = item; pending.now = item.ms >= MAX_COMMAND_MS; return settle(); }
        queue = []; dropPending();
        hearError = e.message && e.message.indexOf("🎙") === 0 ? e.message : "🎙 Mac 에 연결되지 않아요";
        setPill("off", hearError);
        setTimeout(idle, 5000);
      });
  }
  function join(first, next) {
    // 겹쳐 둔 부분(같은 번호)을 빼고 이어 붙인다
    var lastNo = first.chunks[first.chunks.length - 1].no, joined = first.chunks.slice(), len = 0, k;
    for (k = 0; k < next.chunks.length; k++) if (next.chunks[k].no > lastNo) joined.push(next.chunks[k]);
    for (k = 0; k < joined.length; k++) len += joined[k].length;
    return { chunks: joined, ms: len / RATE * 1000, voiceEnd: next.voiceEnd, voice: Math.max(first.voice, next.voice), cut: next.cut };
  }
  function plain(text) { return text.replace(/[\\s,.?!~]/g, ""); }
  function dropPending() { pending = null; clearTimeout(pendingTimer); }
  // 명령은 바로 보내지 않는다. 말이 이어지면 합치고, 정말 끝났을 때 한 번만 보낸다
  function settle() {
    clearTimeout(pendingTimer);
    if (!pending) return;
    if (!pending.now) {
      if (queue.length && !sending) return pump();
      var wait = pending.open ? OPEN_WAIT_MS : DONE_WAIT_MS;
      if (sending || speaking || voicedRun || Date.now() - pending.item.voiceEnd < wait) { pendingTimer = setTimeout(settle, 100); return; }
    }
    var ready = pending;
    dropPending();
    if (!ready.command) { waitMore(); return idle(); }
    followUntil = 0; queue = []; resetSeg();
    if (!ready.quiet) beep(880);
    ask(ready.command, { end: ready.item.voiceEnd, heard: Date.now() });
  }
  function waitMore() {
    followUntil = Date.now() + FOLLOW_MS;
    if (!speaking && !voicedRun) beep(660); // 이미 이어 말하고 있으면 소리를 내지 않는다 (소리 내는 동안은 듣지 않아 첫머리가 잘린다)
    show("말씀하세요", "");
    clearTimeout(followTimer);
    followTimer = setTimeout(function () {
      if (busy || Date.now() < followUntil) return;
      if (box.querySelector(".q").textContent === "말씀하세요") show("", "");
      idle();
    }, FOLLOW_MS + 200);
  }
  function beep(hz) {
    if (night || !ctx || ctx.state !== "running") return;
    var o = ctx.createOscillator(), g = ctx.createGain(), t = ctx.currentTime;
    o.frequency.value = hz;
    g.gain.setValueAtTime(0.2, t); g.gain.exponentialRampToValueAtTime(0.001, t + 0.15);
    o.connect(g); g.connect(ctx.destination); o.start(t); o.stop(t + 0.16);
    gateUntil = Math.max(gateUntil, Date.now() + 300);
  }
  function playBuffer(decoded, volume, onended) {
    var s = ctx.createBufferSource(), g = ctx.createGain(), c = ctx.createDynamicsCompressor();
    s.buffer = decoded; g.gain.value = volume;
    s.connect(g); g.connect(c); c.connect(ctx.destination);
    s.onended = onended;
    s.start(0);
    return s;
  }
  function decode(blob) {
    return blob.arrayBuffer().then(function (buf) {
      return new Promise(function (ok, fail) { ctx.decodeAudioData(buf, ok, fail); });
    });
  }

  // t 에는 말이 끝난 때와 받아 적힌 때가 들어 있다. 답 소리가 나기까지 구간별 시간을 Mac 에 알린다
  function ask(command, t) {
    var id = busy = ++seq; // 이 질문이 끝났는지는 id 로 가린다. 번호는 다시 쓰지 않는다 (앞 질문의 늦은 타이머가 다음 질문을 끊지 않게)
    var endTimer = 0;
    var ctl = new AbortController();
    var watchdog = setTimeout(function () { ctl.abort(); done(); }, BUSY_LIMIT_MS);
    var replyText = "";
    function done() {
      if (busy !== id) return;
      busy = 0; cancelReply = null;
      if (window.speechSynthesis) speechSynthesis.cancel();
      clearTimeout(watchdog); clearTimeout(endTimer);
      if (source) { source.onended = null; try { source.stop(); } catch (err) {} source = null; }
      gateUntil = Date.now() + AFTER_PLAY_MS;
      idle();
    }
    function speak(text) {
      if (night || !window.speechSynthesis || !text) return done();
      var u = new SpeechSynthesisUtterance(text);
      u.lang = "ko-KR"; u.onend = done; u.onerror = done;
      cancelReply = done;
      speechSynthesis.speak(u);
      // 소리 재생이 막히면 끝 신호가 안 올 수 있다
      endTimer = setTimeout(done, Math.min(text.length * 250 + 5000, 90000));
    }
    // 긴 답은 토막으로 온다. 첫 토막을 읽는 동안 나머지를 받아 두었다가 이어 읽는다
    var replyId = "", parts = 1, rest = [], at = 0;
    function next(k) {
      if (busy !== id || k !== at + 1) return; // 끝 신호와 타이머가 둘 다 와도 한 번만 넘어간다
      at = k;
      clearTimeout(endTimer);
      if (k >= parts) return done();
      rest[k - 1].then(function (blob) {
        if (busy !== id) return;
        if (!blob) return done();
        return decode(blob).then(function (decoded) { if (busy === id) start(decoded, k); });
      }).catch(done);
    }
    function start(decoded, k) {
      source = playBuffer(decoded, REPLY_GAIN, function () { next(k + 1); });
      // 재생 중에 전화·Siri 가 끼어들면 끝 신호가 안 온다
      endTimer = setTimeout(function () { next(k + 1); }, decoded.duration * 1000 + 2000);
    }
    function play(blob) {
      if (!ctx) return Promise.reject(new Error("no audio"));
      var waited = new Promise(function (ok) { setTimeout(ok, 800); });
      return Promise.race([ctx.resume(), waited])
        .then(function () {
          if (ctx.state !== "running") throw new Error("audio locked");
          return decode(blob);
        })
        .then(function (decoded) {
          if (busy !== id) return;
          if (night) return done();
          playPeak = 0; played++;
          lastTiming = "hear=" + (t.heard - t.end) + " ask=" + (t.reply - t.heard) + " play=" + (Date.now() - t.reply) + " total=" + (Date.now() - t.end);
          cancelReply = done;
          setPill("busy", "답하는 중 · 누르면 멈춰요");
          start(decoded, 0);
        });
    }
    setPill("busy", "생각 중…");
    show(command, "");
    pre = []; preMs = 0; // 겹쳐 두려던 앞말 끝이 답 뒤의 새 말에 붙지 않게
    var askTimer = setTimeout(function () { ctl.abort(); }, ASK_TIMEOUT_MS);
    fetch("/voice/board/ask?parts=1", {
      method: "POST",
      headers: { Authorization: "Bearer " + talkKey(), "Content-Type": "application/json" },
      body: JSON.stringify({ text: command }),
      signal: ctl.signal
    })
      .then(function (r) {
        if (r.status === 401) throw new Error("열쇠가 맞지 않아요. 열쇠를 다시 넣어 주세요.");
        if (!r.ok) throw new Error("답을 받지 못했어요 (" + r.status + ")");
        setNight(JSON.parse(decodeURIComponent(r.headers.get("X-Night") || "null")));
        var type = r.headers.get("Content-Type") || "";
        if (type.indexOf("json") >= 0) return r.json().then(function (d) { replyText = d.reply || ""; return null; });
        replyText = decodeURIComponent(r.headers.get("X-Reply-Text") || "");
        replyId = r.headers.get("X-Reply-Id") || "";
        parts = replyId ? Number(r.headers.get("X-Reply-Parts")) || 1 : 1;
        for (var k = 1; k < parts; k++) {
          rest.push(fetch("/voice/board/reply.mp3?id=" + replyId + "&part=" + k, { headers: { Authorization: "Bearer " + talkKey() }, signal: ctl.signal })
            .then(function (p) { return p.ok ? p.blob() : null; })
            .catch(function () { return null; }));
        }
        return r.blob();
      })
      .then(function (audio) {
        clearTimeout(askTimer);
        if (busy !== id) return;
        t.reply = Date.now();
        show(command, replyText);
        window.dispatchEvent(new CustomEvent("awaycheck")); // 방금 한 말이 외출·귀가였으면 카메라가 바로 따라온다
        setPill("busy", "답하는 중…");
        if (!audio) return speak(replyText);
        return play(audio).catch(function () {
          if (busy !== id) return;
          show(command, replyText + " 🔈 소리가 막혀 있어요. 화면을 한 번 눌러 주세요.");
          speak(replyText);
        });
      })
      .catch(function (e) {
        clearTimeout(askTimer);
        show(command, e.name === "AbortError" ? "답이 너무 늦어요. 디스코드를 확인해 주세요." : e.message || "연결되지 않아요");
        done();
      });
  }

  // 듣기 상태를 Mac 에 알린다. Mac 이 새 화면이 있다고 하면 받고, 점검 소리를 주면 스피커로 틀어 마이크로 다시 듣는다
  function report() {
    if (!talkKey() || document.visibilityState !== "visible") return;
    var body = {
      build: BUILD, state: pill.dataset.s, ctx: ctx ? ctx.state : "none", mic: live(), rate: ctx ? ctx.sampleRate : 0,
      floor: Math.round((steady || floor) * 100000) / 100000, peak: Math.round(peak * 100000) / 100000, sent: sent, heard: lastHeard,
      error: micError || hearError || (deadMs >= DEAD_MS ? "마이크 소리 없음" : ""), app: !!navigator.standalone, mic_set: micSet(), timing: lastTiming, played: played, play_peak: Math.round(playPeak * 100000) / 100000
    };
    peak = 0;
    fetch("/voice/board/status", {
      method: "POST",
      headers: { Authorization: "Bearer " + talkKey(), "Content-Type": "application/json" },
      body: JSON.stringify(body)
    })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (d) {
        if (d) setNight(d.night);
        if (!d || busy) return;
        if (d.build && d.build !== BUILD && !pending && !sending && Date.now() > followUntil && sessionStorage.getItem("boardBuild") !== d.build) {
          sessionStorage.setItem("boardBuild", d.build);
          return location.reload();
        }
        if (d.test && d.test !== testSeen) { testSeen = d.test; playTest(d.test, 0, d.parts || 1, d.volume || 1); }
      })
      .catch(function () {});
  }
  function micSet() {
    var t = stream && stream.getAudioTracks()[0], c = t && t.getSettings ? t.getSettings() : null;
    return c ? "ec=" + c.echoCancellation + " ns=" + c.noiseSuppression + " agc=" + c.autoGainControl : "";
  }
  // 점검 소리가 여러 토막이면 사이를 띄워 튼다 (「클로드」만 부르고 잠시 뒤 말하는 경우를 보려고)
  function playTest(id, part, parts, volume) {
    if (!ctx || ctx.state !== "running" || part >= parts) return;
    fetch("/voice/board/test.mp3?id=" + id + "&part=" + part, { headers: { Authorization: "Bearer " + talkKey() }, cache: "no-store" })
      .then(function (r) { if (!r.ok) throw new Error("no test"); return r.blob(); })
      .then(decode)
      .then(function (decoded) {
        playBuffer(decoded, volume, function () { setTimeout(function () { playTest(id, part + 1, parts, volume); }, TEST_GAP_MS); });
      })
      .catch(function () {});
  }
  setInterval(function () {
    report();
    if (busy || !talkKey() || document.visibilityState !== "visible") return;
    if (!live()) return start();
    if (ctx && ctx.state !== "running") return wakeSound();
    if (Date.now() - lastFrameAt > STALL_MS) { stop(); return start(); }
    if (deadMs >= DEAD_MS) { idle(); stop(); deadMs = DEAD_MS; start(); }
    else if (pill.dataset.s === "off") idle();
  }, STATUS_MS);

  // 소리가 막혀 있거나 마이크가 꺼져 있으면 화면을 한 번 눌러 푼다
  function nudge() {
    if (micError) { micError = ""; return start(); }
    if (!live()) return start();
    if (ctx && ctx.state !== "running") ctx.resume().then(idle, idle);
  }
  document.addEventListener("touchend", nudge);
  document.addEventListener("click", nudge);
  pill.addEventListener("click", function () {
    if (cancelReply) return cancelReply(); // 답이 길면 알약을 눌러 끊는다
    if (talkKey()) return;
    var k = (prompt("음성 명령 열쇠를 넣어 주세요") || "").trim();
    if (!k) return;
    localStorage.setItem(TALK_KEY, k);
    start();
  });
  document.addEventListener("visibilitychange", function () {
    if (document.visibilityState === "visible") start();
    else stop();
  });
  window.addEventListener("away", function (e) {
    away = !!e.detail; // 외출 중에도 「나 왔어」는 들어야 해서 마이크는 켜 둔다 (다른 일은 Mac 이 받지 않는다)
    idle();
  });
  start();
})();

// 외출 모드: 서버가 외출이라고 하면 카메라를 켜고, 지금 화면을 몇 초마다, 움직임이 보이면 짧은 영상을 보낸다 (소리는 담지 않는다)
(function () {
  var video = document.getElementById("cam");
  var note = document.getElementById("cam-note");
  var TALK_KEY = "voiceTalkKey";
  var W = 64, H = 48;           // 움직임은 작게 줄인 화면으로 비교한다
  var PIXEL_DIFF = 28;          // 한 점이 바뀌었다고 볼 밝기 차이
  var MOTION_RATIO = 0.02;      // 바뀐 점이 이 비율을 넘으면 움직임
  var MOTION_HITS = 2;          // 연달아 이만큼 보여야 움직임으로 친다 (잡음 거르기)
  var CHECK_MS = 400;
  var CALM_MS = 8000;           // 이만큼 조용하면 영상을 끝낸다
  var MAX_CLIP_MS = 30000;
  var COOLDOWN_MS = 15000;      // 영상 하나 끝나고 다음 영상까지 쉬는 시간
  var RETRY_MS = 30000;
  var AWAY_POLL_MS = 10000;
  var FRAME_MS = 2000;          // 지금 화면을 보내는 간격 (끊기면 서버가 알린다)
  var WATCHED_MS = 400;         // 누가 보고 있을 때의 간격
  var FRAME_W = 640;
  var FRAME_TIMEOUT_MS = 10000;
  var STUCK_MS = 30000;         // 화면을 이만큼 못 보내면 카메라를 다시 켠다
  var away = false, stream = null, starting = false, retryTimer = 0, loop = 0, frameTimer = 0, quietUntil = 0, sentAt = 0, lock = null, locking = false, prev = null, hits = 0;
  var rec = null, chunks = [], lastMotion = 0, clipStart = 0, lastEnd = 0;
  var small = document.createElement("canvas");
  var big = document.createElement("canvas"); // 매번 새로 만들면 사파리 캔버스 메모리가 찬다
  small.width = W; small.height = H;
  var smallCtx = small.getContext("2d", { willReadFrequently: true });

  function setNote(t) { note.textContent = t; }
  function send(kind, blob) {
    return fetch("/voice/board/cam?kind=" + kind, {
      method: "POST",
      headers: { Authorization: "Bearer " + (localStorage.getItem(TALK_KEY) || ""), "Content-Type": (blob && blob.type) || "application/octet-stream" },
      body: blob || ""
    }).then(function (r) {
      if (r.status === 401) setNote("🏠 외출 모드 · 열쇠가 맞지 않아 보내지 못해요");
      else if (!r.ok) setNote("🏠 외출 모드 · 보내지 못했어요 (" + r.status + ")");
    }).catch(function () { setNote("🏠 외출 모드 · Mac 에 연결되지 않아요"); });
  }
  function live() {
    return stream && stream.getVideoTracks().some(function (t) { return t.readyState === "live" && !t.muted; }); // 다른 앱이 카메라를 가져가면 muted 로 멈춘 화면만 남는다
  }
  function start() {
    if (starting || !away) return;
    if (stream && live()) return;
    if (stream) stop(); // iOS 가 끊어 버린 카메라는 정리하고 다시 켠다
    if (!navigator.mediaDevices) { setNote("🏠 외출 모드 · 카메라는 https 주소에서만 켜져요"); return; }
    starting = true;
    setNote("🏠 외출 모드 · 카메라 켜는 중");
    navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: "user", width: { ideal: 1280 }, height: { ideal: 720 } } })
      .then(function (s) {
        starting = false;
        if (!away) { s.getTracks().forEach(function (t) { t.stop(); }); return; }
        stream = s; video.srcObject = s; video.play().catch(function () {});
        s.getVideoTracks().forEach(function (t) { t.onended = function () { if (stream === s) { stop(); start(); } }; });
        prev = null; hits = 0;
        loop = setInterval(check, CHECK_MS);
        setNote("🏠 외출 모드 · 지켜보는 중");
        sentAt = Date.now();
        frameTimer = setTimeout(sendFrame, 300);
      })
      .catch(function (e) {
        starting = false;
        setNote("🏠 외출 모드 · 카메라를 켜지 못했어요 (" + (e.name || "오류") + ")");
        clearTimeout(retryTimer);
        retryTimer = setTimeout(start, RETRY_MS);
      });
  }
  function stop() {
    clearInterval(loop); clearTimeout(frameTimer); clearTimeout(retryTimer);
    if (rec && rec.state !== "inactive") rec.stop();
    if (stream) stream.getTracks().forEach(function (t) { t.stop(); });
    stream = null; video.srcObject = null;
  }
  function nextFrame(ms) {
    clearTimeout(frameTimer);
    if (stream) frameTimer = setTimeout(sendFrame, ms);
  }
  function sendFrame() {
    if (!live() || video.readyState < 2) return nextFrame(FRAME_MS);
    try { capture(); } catch (e) { nextFrame(FRAME_MS); }
  }
  function capture() {
    var c = big, from = stream;
    c.width = FRAME_W; c.height = Math.round(FRAME_W * video.videoHeight / video.videoWidth);
    c.getContext("2d").drawImage(video, 0, 0, c.width, c.height);
    c.toBlob(function (b) {
      if (!b) return nextFrame(FRAME_MS);
      var ctl = new AbortController(), limit = setTimeout(function () { ctl.abort(); }, FRAME_TIMEOUT_MS);
      fetch("/voice/board/cam?kind=frame", {
        method: "POST",
        headers: { Authorization: "Bearer " + (localStorage.getItem(TALK_KEY) || ""), "Content-Type": "image/jpeg" },
        body: b,
        signal: ctl.signal
      })
        .then(function (r) { if (!r.ok) throw new Error(String(r.status)); return r.json(); })
        .then(function (d) {
          clearTimeout(limit);
          if (from !== stream) return;
          sentAt = Date.now();
          if (!rec) setNote("🏠 외출 모드 · 지켜보는 중");
          if (!d.away) return setAway(false);
          nextFrame(d.watched ? WATCHED_MS : FRAME_MS);
        })
        .catch(function () {
          clearTimeout(limit);
          if (from !== stream) return;
          setNote("🏠 외출 모드 · Mac 에 보내지 못하고 있어요");
          nextFrame(FRAME_MS);
        });
    }, "image/jpeg", 0.6);
  }
  // 외출 중에는 화면이 저절로 꺼지지 않게 한다. 화면이 꺼지면 카메라도 멈춘다
  function keepAwake() {
    if (lock || locking || !navigator.wakeLock || document.visibilityState !== "visible") return;
    locking = true;
    navigator.wakeLock.request("screen").then(function (l) {
      locking = false;
      if (!away) return l.release();
      lock = l;
      l.addEventListener("release", function () { if (lock === l) lock = null; });
    }).catch(function () { locking = false; });
  }
  function moved() {
    smallCtx.drawImage(video, 0, 0, W, H);
    var d = smallCtx.getImageData(0, 0, W, H).data, cur = new Uint8Array(W * H), changed = 0;
    for (var i = 0; i < W * H; i++) {
      cur[i] = (d[i * 4] * 3 + d[i * 4 + 1] * 6 + d[i * 4 + 2]) / 10;
      if (prev && Math.abs(cur[i] - prev[i]) > PIXEL_DIFF) changed++;
    }
    var had = prev;
    prev = cur;
    return had && changed / (W * H) > MOTION_RATIO;
  }
  function check() {
    if (video.readyState < 2) return;
    var now = Date.now();
    hits = moved() ? hits + 1 : 0;
    if (hits >= MOTION_HITS) {
      lastMotion = now;
      if (!rec && now > quietUntil && now - lastEnd > COOLDOWN_MS) begin();
    }
    if (rec && rec.state === "recording" && (now - lastMotion > CALM_MS || now - clipStart > MAX_CLIP_MS)) rec.stop();
  }
  function snapshot() {
    var c = document.createElement("canvas");
    c.width = video.videoWidth; c.height = video.videoHeight;
    c.getContext("2d").drawImage(video, 0, 0);
    c.toBlob(function (b) { if (b) send("snap", b); }, "image/jpeg", 0.75);
  }
  function begin() {
    lastEnd = Date.now(); // 녹화기를 못 만들어도 사진이 쉬지 않고 나가지 않게
    snapshot();
    if (!window.MediaRecorder) return;
    var type = MediaRecorder.isTypeSupported("video/mp4") ? "video/mp4" : "video/webm";
    try { rec = new MediaRecorder(stream, { mimeType: type, videoBitsPerSecond: 1000000 }); } catch (e) { rec = null; return; }
    chunks = [];
    clipStart = Date.now();
    rec.ondataavailable = function (e) { if (e.data && e.data.size) chunks.push(e.data); };
    rec.onstop = function () {
      var blob = new Blob(chunks, { type: type });
      rec = null; chunks = []; lastEnd = Date.now();
      if (blob.size) send("clip", blob);
      setNote(away ? "🏠 외출 모드 · 지켜보는 중" : "");
    };
    try { rec.start(1000); } catch (e) { rec = null; return; }
    setNote("🏠 외출 모드 · 움직임 녹화 중");
  }
  function setAway(next) {
    if (next === away) return;
    away = next;
    document.body.classList.toggle("away", away);
    window.dispatchEvent(new CustomEvent("away", { detail: away }));
    if (away) start(); else { stop(); setNote(""); if (lock) lock.release().catch(function () {}); }
  }
  // 외출 여부는 집이 비었다는 뜻이라 현황판 열쇠가 아닌 명령 열쇠로만 묻는다
  function poll() {
    if (!localStorage.getItem(TALK_KEY)) return;
    fetch("/voice/board/away", { headers: { Authorization: "Bearer " + localStorage.getItem(TALK_KEY) }, cache: "no-store" })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (d) { 
        if (!d) return;
        if (d.away) quietUntil = Date.now() + (d.quietMs || 0); // 나가는 본인을 움직임으로 치지 않는다
        setAway(!!d.away);
        if (!away) return;
        if (stream && Date.now() - sentAt > STUCK_MS) stop();
        start(); keepAwake();
      })
      .catch(function () {});
  }
  document.addEventListener("visibilitychange", function () {
    if (document.visibilityState === "visible") poll();
  });
  window.addEventListener("awaycheck", poll);
  document.getElementById("home").addEventListener("click", function () {
    fetch("/voice/board/away", {
      method: "POST",
      headers: { Authorization: "Bearer " + (localStorage.getItem(TALK_KEY) || ""), "Content-Type": "application/json" },
      body: JSON.stringify({ on: false })
    }).then(function (r) { if (r.ok) setAway(false); else setNote("🏠 끄지 못했어요 (" + r.status + ")"); })
      .catch(function () { setNote("🏠 Mac 에 연결되지 않아요"); });
  });
  poll();
  setInterval(poll, AWAY_POLL_MS);
})();
</script>
</body>
</html>
`;
