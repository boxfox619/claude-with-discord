/** 아이패드 홈 화면에 붙여 두는 작업 현황판 화면. 데이터는 /voice/board.json 에서 받는다. */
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
  #talk { align-self: center; margin-right: auto; margin-left: -12px; padding: 9px 20px; border-radius: 999px; background: #1f3b63; color: #cfe3ff; font-size: 16px; font-weight: 600; text-decoration: none; }
  #talk:active { background: #2a4d80; }
  #err { display: none; color: var(--amber); font-size: 14px; padding-top: 16px; }
</style>
</head>
<body>
<header>
  <h1>작업 현황</h1>
  <!-- 시리를 부르지 않고 음성 비서 단축어(「클로드」)를 바로 연다 -->
  <a id="talk" href="shortcuts://run-shortcut?name=%ED%81%B4%EB%A1%9C%EB%93%9C">🎙 말하기</a>
  <div class="count" id="c-decision"><b>0</b>결정 필요</div>
  <div class="count" id="c-stop"><b>0</b>중단</div>
  <div class="count" id="c-run"><b>0</b>진행 중</div>
  <div class="count" id="c-done"><b>0</b>끝남</div>
  <div id="stamp"></div>
</header>
<div id="err"></div>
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
  if (q.get("k")) localStorage.setItem("voiceBoardKey", q.get("k"));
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
</script>
</body>
</html>
`;
