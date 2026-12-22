/**
 * 집 카메라 보기 화면. 외출 모드일 때 아이패드 카메라의 지금 화면과 저장된 움직임을 보여 준다.
 * 열쇠는 주소의 #k= 로 한 번 받아 기기에 저장한다 (# 뒤는 서버로도 가지 않는다).
 * 스크립트가 템플릿 문자열 안에 있으므로 역따옴표와 역슬래시를 쓰지 않는다.
 */
export const HOME_CAM_HTML = `<!doctype html>
<html lang="ko">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="apple-mobile-web-app-capable" content="yes">
<title>집 카메라</title>
<style>
  body { margin: 0; background: #0e1013; color: #f2f4f7; font: 16px -apple-system, "Apple SD Gothic Neo", sans-serif; }
  main { max-width: 860px; margin: 0 auto; padding: max(20px, env(safe-area-inset-top)) 16px 40px; }
  #state { font-size: 19px; font-weight: 700; padding: 4px 0 14px; }
  #view { width: 100%; border-radius: 14px; background: #000; display: none; }
  h2 { font-size: 15px; color: #9aa3af; margin: 28px 0 6px; }
  #clips button { display: block; width: 100%; text-align: left; padding: 14px 0; border: 0; border-bottom: 1px solid #23272e; background: none; color: inherit; font: inherit; }
  #back { display: none; margin-top: 12px; padding: 12px 18px; border: 0; border-radius: 10px; background: #1f3b63; color: #cfe3ff; font: inherit; font-weight: 600; }
  #movie { width: 100%; border-radius: 14px; background: #000; display: none; }
  .none { color: #6b7480; padding: 10px 0; }
</style>
</head>
<body>
<main>
  <div id="state">불러오는 중</div>
  <img id="view" alt="집 카메라 화면">
  <video id="movie" playsinline controls></video>
  <button id="back" type="button">지금 화면으로</button>
  <h2>움직임 기록 · 14일 보관</h2>
  <div id="clips"></div>
</main>
<script>
(function () {
  var KEY = "homeCamKey", state = document.getElementById("state"), view = document.getElementById("view"), movie = document.getElementById("movie");
  var back = document.getElementById("back"), list = document.getElementById("clips"), away = false, playing = "", url = "", shown = "", busy = false;
  var given = new URLSearchParams(location.hash.slice(1)).get("k");
  if (given) { localStorage.setItem(KEY, given); history.replaceState(null, "", location.pathname); }
  if (!localStorage.getItem(KEY)) {
    var typed = (prompt("보기 열쇠를 넣어 주세요") || "").trim();
    if (typed) localStorage.setItem(KEY, typed);
  }

  function get(path) {
    var ctl = new AbortController(), limit = setTimeout(function () { ctl.abort(); }, 15000);
    return fetch(path, { headers: { Authorization: "Bearer " + (localStorage.getItem(KEY) || "") }, cache: "no-store", signal: ctl.signal })
      .then(function (r) {
        if (r.status === 401) { localStorage.removeItem(KEY); throw new Error("열쇠가 맞지 않아요. 새로고침해서 다시 넣어 주세요"); }
        if (r.status === 403) throw new Error("https 주소나 Tailscale로 열어 주세요");
        return r;
      })
      .finally(function () { clearTimeout(limit); });
  }
  function show(blob, target) {
    var next = URL.createObjectURL(blob), old = url;
    url = next; target.src = next;
    view.style.display = target === view ? "block" : "none";
    movie.style.display = target === movie ? "block" : "none";
    if (old) setTimeout(function () { URL.revokeObjectURL(old); }, 1000);
  }
  function clock(ms) { return new Date(ms).toLocaleString("ko-KR", { month: "long", day: "numeric", weekday: "short", hour: "2-digit", minute: "2-digit", second: "2-digit" }); }
  function open(clip) {
    playing = clip.name;
    back.style.display = "block";
    get("/voice/cam/file/" + clip.name).then(function (r) { return r.ok ? r.blob() : null; }).then(function (b) {
      if (!b || playing !== clip.name) return;
      show(b, clip.kind === "clip" ? movie : view);
      if (clip.kind === "clip") movie.play().catch(function () {});
      scrollTo(0, 0);
    }).catch(function (e) { state.textContent = e.message; });
  }
  back.addEventListener("click", function () {
    playing = ""; back.style.display = "none"; movie.pause(); movie.style.display = "none"; view.style.display = "none";
  });
  function draw(clips) {
    var names = clips.map(function (c) { return c.name; }).join();
    if (names === shown && list.firstChild) return;
    shown = names; list.textContent = "";
    clips.forEach(function (c) {
      var b = document.createElement("button");
      b.type = "button";
      b.textContent = (c.kind === "clip" ? "🎥 " : "📷 ") + clock(c.at);
      b.addEventListener("click", function () { open(c); });
      list.appendChild(b);
    });
    if (!clips.length) { list.innerHTML = '<div class="none">아직 없어요</div>'; }
  }
  function refresh() {
    if (document.visibilityState !== "visible") return;
    get("/voice/cam/state").then(function (r) { if (!r.ok) throw new Error("불러오지 못했어요"); return r.json(); }).then(function (d) {
      var old = d.frameAt ? Math.round((d.now - d.frameAt) / 1000) : -1;
      away = d.away;
      state.textContent = !away ? "외출 모드가 꺼져 있어요" : old < 0 ? "카메라가 켜지길 기다리는 중" : old > 15 ? "⚠️ 화면이 " + old + "초 전에 멈췄어요" : "🟢 지금 집";
      if (!away && !playing) view.style.display = "none";
      draw(d.clips);
    }).catch(function (e) { state.textContent = e.name === "AbortError" || e.name === "TypeError" ? "Mac에 연결되지 않아요" : e.message; });
  }
  function live() {
    if (busy || !away || playing || document.visibilityState !== "visible") return;
    busy = true;
    get("/voice/cam/live.jpg").then(function (r) { return r.ok ? r.blob() : null; })
      .then(function (b) { busy = false; if (b && away && !playing) show(b, view); })
      .catch(function () { busy = false; });
  }
  refresh();
  setInterval(refresh, 3000);
  setInterval(live, 500);
})();
</script>
</body>
</html>
`;
