/** 현황판 화면의 외출 모드 카메라 코드. 브라우저에서 그대로 돌아가는 글이다 */
export const AWAY_SCRIPT = String.raw`// 외출 모드: 서버가 외출이라고 하면 카메라를 켜고, 지금 화면을 몇 초마다, 움직임이 보이면 짧은 영상을 보낸다 (소리는 담지 않는다)
(function () {
  var video = document.getElementById("cam");
  var note = document.getElementById("cam-note");
  var TALK_KEY = "voiceTalkKey";
  var W = 64, H = 48;           // 움직임은 작게 줄인 화면으로 비교한다
  var PIXEL_DIFF = 14;          // 한 점이 바뀌었다고 볼 밝기 차이
  var DARK_DIFF = 8;            // 어두운 곳은 차이가 작아 여기서부터 밝기에 따라 PIXEL_DIFF 까지 올린다
  var BUSY_STEP = 0.05;         // 한 점이 얼마나 자주 바뀌는지 쌓는 빠르기
  var BUSY_LIMIT = 0.3;         // 이보다 자주 바뀌는 점(TV 화면, 선풍기)은 뺀다
  var MOTION_BLOB = 12;         // 바뀐 점이 이만큼 붙어 있으면 움직임 (흩어진 잡음은 치지 않는다)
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
  var away = false, stream = null, starting = false, retryTimer = 0, loop = 0, frameTimer = 0, quietUntil = 0, sentAt = 0, lock = null, locking = false, prev = null, hits = 0, busy = null;
  var rec = null, chunks = [], lastMotion = 0, clipStart = 0, lastEnd = 0;
  var small = document.createElement("canvas");
  var big = document.createElement("canvas"); // 매번 새로 만들면 사파리 캔버스 메모리가 찬다
  small.width = W; small.height = H;
  var smallCtx = small.getContext("2d", { willReadFrequently: true });
  smallCtx.imageSmoothingQuality = "high"; // 거칠게 줄이면 어두운 화면의 잡음이 그대로 남는다

  function setNote(t) { note.textContent = t; }
  function send(kind, blob) {
    return fetch("/voice/board/cam?kind=" + kind, {
      method: "POST",
      headers: { Authorization: "Bearer " + (localStorage.getItem(TALK_KEY) || ""), "Content-Type": (blob && blob.type) || "application/octet-stream" },
      body: blob || ""
    }).then(function (r) {
      if (r.status === 401) setNote("외출 모드 · 열쇠가 맞지 않아 보내지 못해요");
      else if (!r.ok) setNote("외출 모드 · 보내지 못했어요 (" + r.status + ")");
    }).catch(function () { setNote("외출 모드 · Mac 에 연결되지 않아요"); });
  }
  function live() {
    return stream && stream.getVideoTracks().some(function (t) { return t.readyState === "live" && !t.muted; }); // 다른 앱이 카메라를 가져가면 muted 로 멈춘 화면만 남는다
  }
  function start() {
    if (starting || !away) return;
    if (stream && live()) return;
    if (stream) stop(); // iOS 가 끊어 버린 카메라는 정리하고 다시 켠다
    if (!navigator.mediaDevices) { setNote("외출 모드 · 카메라는 https 주소에서만 켜져요"); return; }
    starting = true;
    setNote("외출 모드 · 카메라 켜는 중");
    navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: "user", width: { ideal: 1280 }, height: { ideal: 720 } } })
      .then(function (s) {
        starting = false;
        if (!away) { s.getTracks().forEach(function (t) { t.stop(); }); return; }
        stream = s; video.srcObject = s; video.play().catch(function () {});
        s.getVideoTracks().forEach(function (t) { t.onended = function () { if (stream === s) { stop(); start(); } }; });
        prev = null; busy = null; hits = 0;
        loop = setInterval(check, CHECK_MS);
        setNote("외출 모드 · 지켜보는 중");
        sentAt = Date.now();
        frameTimer = setTimeout(sendFrame, 300);
      })
      .catch(function (e) {
        starting = false;
        setNote("외출 모드 · 카메라를 켜지 못했어요 (" + (e.name || "오류") + ")");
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
          if (!rec) setNote("외출 모드 · 지켜보는 중");
          if (!d.away) return setAway(false);
          nextFrame(d.watched ? WATCHED_MS : FRAME_MS);
        })
        .catch(function () {
          clearTimeout(limit);
          if (from !== stream) return;
          setNote("외출 모드 · Mac 에 보내지 못하고 있어요");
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
  // 조명·TV 처럼 화면 전체가 함께 밝아지거나 어두워진 몫. 잘린 흰색과 새까만 점은 비율을 알 수 없어 뺀다
  function gainOf(cur, before) {
    var ratios = [];
    for (var i = 0; i < cur.length; i++) if (before[i] > 6 && before[i] < 240) ratios.push(cur[i] / before[i]);
    if (!ratios.length) return 1;
    ratios.sort(function (a, b) { return a - b; });
    return ratios[ratios.length >> 1];
  }
  // 바뀐 점. 밝기 보정 전후 모두 달라야 하고, 늘 바뀌던 자리는 치지 않는다
  function changedPoints(cur, before, often) {
    var gain = gainOf(cur, before), changed = new Uint8Array(cur.length);
    for (var i = 0; i < cur.length; i++) {
      var limit = Math.min(PIXEL_DIFF, DARK_DIFF + Math.max(cur[i], before[i]) / 10);
      var diff = Math.abs(cur[i] - before[i]) > limit && Math.abs(cur[i] - Math.min(255, before[i] * gain)) > limit;
      if (diff && often[i] <= BUSY_LIMIT) changed[i] = 1;
      often[i] += ((diff ? 1 : 0) - often[i]) * BUSY_STEP;
    }
    return changed;
  }
  // 바뀐 점 가운데 서로 붙어 있는 가장 큰 덩어리의 크기
  function largestChange(changed) {
    var best = 0;
    function take(j, stack) { if (changed[j]) { changed[j] = 0; stack.push(j); } }
    for (var start = 0; start < changed.length; start++) {
      if (!changed[start]) continue;
      var stack = [], size = 0;
      take(start, stack);
      while (stack.length) {
        var at = stack.pop(), x = at % W;
        size++;
        if (x > 0) take(at - 1, stack);
        if (x < W - 1) take(at + 1, stack);
        if (at >= W) take(at - W, stack);
        if (at + W < changed.length) take(at + W, stack);
      }
      if (size > best) best = size;
    }
    return best;
  }
  function moved() {
    smallCtx.drawImage(video, 0, 0, W, H);
    var d = smallCtx.getImageData(0, 0, W, H).data, cur = new Uint8Array(W * H);
    for (var i = 0; i < W * H; i++) cur[i] = (d[i * 4] * 3 + d[i * 4 + 1] * 6 + d[i * 4 + 2]) / 10;
    var had = prev;
    prev = cur;
    if (!busy) busy = new Float32Array(W * H);
    return !!had && largestChange(changedPoints(cur, had, busy)) >= MOTION_BLOB;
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
      setNote(away ? "외출 모드 · 지켜보는 중" : "");
    };
    try { rec.start(1000); } catch (e) { rec = null; return; }
    setNote("외출 모드 · 움직임 녹화 중");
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
    }).then(function (r) { if (r.ok) setAway(false); else setNote("끄지 못했어요 (" + r.status + ")"); })
      .catch(function () { setNote("Mac 에 연결되지 않아요"); });
  });
  poll();
  setInterval(poll, AWAY_POLL_MS);
})();
`;
