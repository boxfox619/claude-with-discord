/** 현황판 화면의 듣기·답 읽기 코드. 브라우저에서 그대로 돌아가는 글이라 역따옴표와 달러 중괄호를 쓰지 않는다 */
export const LISTEN_SCRIPT = String.raw`// 늘 듣기: 마이크 소리를 말 단위로 잘라 Mac 으로 보내 받아 적고, 「클로드」가 들리면 그 뒤 말에 답한다
(function () {
  var pill = document.getElementById("talk");
  var stage = window.boardStage;
  // 명령 열쇠는 주소에 두지 않고 기기에 한 번 넣어 둔다 (현황판 열쇠와 따로)
  var TALK_KEY = "voiceTalkKey";
  var DELAY_KEY = "voiceEchoDelay"; // 스피커 소리가 마이크로 돌아오는 데 걸리는 시간
  var FILTER_KEY = "voiceEchoFilter"; // 배운 방 울림. 화면을 새로 열어도 처음부터 배우지 않게 남겨 둔다
  var BUILD = "__BUILD__";      // 서버가 화면 내용으로 만든 값. 달라지면 새 화면을 받는다
  var RATE = 16000;             // Mac 으로 보내는 소리 (16kHz 모노)
  var FRAME = 4096;
  var TAP_WAIT_MS = 3000;       // 오디오 스레드 준비가 이보다 늦으면 예전 방식으로 듣는다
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
  var RECORD_MS = 20000;        // 점검을 시킨 답에서만 마이크와 스피커 소리를 이만큼 모아 Mac 에 보낸다
  var RECORD_WINDOW_MS = 120000; // 이 안에 답이 이어지지 않으면 모으지 않는다 (나중의 평소 답이 녹음되지 않게)
  var TEST_GAP_MS = 2500;       // 점검 소리 토막 사이
  var STALL_MS = 6000;          // 이만큼 소리가 안 들어오면 마이크를 다시 켠다
  var MIC_RETRY_MS = 15000;
  var DEAD_MS = 20000;          // 소리가 이만큼 완전히 0 이면 다른 앱이 마이크를 쥔 것으로 보고 다시 잡는다
  var HEAR_TIMEOUT_MS = 25000;  // 받아 적기 답이 이만큼 안 오면 버리고 다시 듣는다
  var ASK_TIMEOUT_MS = 130000;
  var BUSY_LIMIT_MS = 240000;   // 무슨 일이 있어도 이 시간 뒤엔 다시 듣는다
  var BARGE_MS = 250;           // 답하는 중에 말소리가 이만큼 이어지면 답을 멈추고 듣는다
  var HOLD_CHECK_MS = 300;
  var HOLD_MAX_MS = 12000;      // 답을 멈춘 채 알아들은 말이 없으면 이만큼 뒤에 이어 읽는다 (TV 소리에 멈춰 있지 않게)
  var MAX_MISSES = 2;           // 나에게 한 말이 아닌 소리에 이만큼 멈췄으면 그 답은 소리만으로 멈추지 않는다
  var REWIND_S = 0.3;           // 이어 읽을 때 조금 앞에서부터
  var SAME_AS_REPLY = 0.6;      // 들은 말이 읽던 답과 이만큼 겹치면 스피커 소리를 되들은 것이다
  var FAR_VOICE = 0.35;         // 부름 없이 들린 말이 부른 목소리의 이 비율보다 작으면 옆 사람이나 TV 로 본다
  var END_WAIT_MS = 900;        // 「끝」은 오래 기다리지 않는다
  var talkMs = 25000;           // 답한 뒤 부름 없이 더 듣는 시간 (서버 설정을 따른다)
  var REPLY_GAIN = 1.3;         // 답은 조금 크게 읽는다 (넘치는 소리는 압축기가 누른다)
  var AC = window.AudioContext || window.webkitAudioContext;
  var away = false, busy = 0, seq = 0, followTimer = 0;
  var ctx = null, stream = null, nodes = [], starting = false, lastFrameAt = 0, micError = "", hearError = "";
  var chunkNo = 0, pending = null, pendingTimer = 0, tops = [0, 0, 0], gen = 0, turn = null;
  var floor = 0.002, steady = 0, recent = [], voicedRun = 0, speaking = false, seg = [], segMs = 0, voicedMs = 0, silenceMs = 0, segLevel = 0, segTop = 0, pre = [], preMs = 0;
  var gateUntil = 0, followUntil = 0, deadMs = 0, queue = [], sending = false, sent = 0, lastHeard = "", peak = 0, playPeak = 0, played = 0, lastTiming = "", source = null, testSeen = 0;
  var echo = null, refBus = null, echoUntil = 0, fedAt = 0, frameNo = 0, fedNo = 0, callVoice = 0, during = false, record = null, recordUntil = 0;

  // 야간 모드: 삑 소리도 답 소리도 내지 않고 글로만 보여 준다. 상태는 Mac 이 정하고 답할 때마다 알려 준다
  var night = false, nightBox = document.getElementById("night");
  function setNight(n) {
    if (!n) return;
    night = !!n.on;
    nightBox.textContent = night ? "야간 모드" + (n.until ? " · " + n.until + "까지 소리 없음" : " · 소리 없음") : "";
    stage.night(night);
    if (night && turn && turn.answered) turn.mute(); // 읽던 중에 밤이 되면 소리만 멈춘다 (글은 남는다)
  }

  function setPill(s, text) { pill.dataset.s = s; pill.textContent = text; }
  function talkKey() { return localStorage.getItem(TALK_KEY) || ""; }
  function live() {
    return !!stream && stream.getAudioTracks().some(function (t) { return t.readyState === "live"; });
  }
  function idle() {
    if (busy) return;
    if (!talkKey()) return setPill("off", "눌러서 열쇠 넣기");
    if (micError) return setPill("off", micError);
    if (!live() || !ctx) return setPill("off", "마이크 켜는 중");
    if (deadMs >= DEAD_MS) return setPill("off", "다른 앱이 마이크를 쓰고 있어요");
    if (ctx.state !== "running") return setPill("off", "화면을 한 번 눌러 주세요");
    if (pending) return setPill("hear", "듣는 중…");
    stage.attend(Date.now() < followUntil);
    if (Date.now() < followUntil) return setPill("hear", "이어서 말씀하세요");
    setPill("listen", away ? "「클로드, 나 왔어」만 들어요" : "「클로드」 하고 부르세요");
  }
  // 한 번 부르면 답한 뒤에도 얼마 동안은 부르지 않아도 듣는다
  function openTalk(extra) {
    if (away) return;
    followUntil = Date.now() + talkMs + (extra || 0);
    clearTimeout(followTimer);
    followTimer = setTimeout(idle, talkMs + (extra || 0) + 100);
  }
  function endTalk() {
    if (turn && !turn.answered) fetch("/voice/board/cancel", { method: "POST", headers: { Authorization: "Bearer " + talkKey() } }).catch(function () {});
    if (turn) turn.kill();
    followUntil = 0;
    stage.done(0);
    idle();
  }

  function resetSeg() { speaking = false; seg = []; segMs = 0; voicedMs = 0; silenceMs = 0; segLevel = 0; segTop = 0; voicedRun = 0; tops = [0, 0, 0]; }
  function stop() {
    nodes.forEach(function (n) { try { n.disconnect(); if (n.port) n.port.postMessage(0); } catch (err) {} });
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
    if (!navigator.mediaDevices || !AC) { micError = "마이크는 「작업 현황 S」에서만 켜져요"; return idle(); }
    stop();
    starting = true;
    idle();
    // 통화용 소리 처리(에코·잡음 제거)는 끈다. 가까운 목소리에 맞춰져 있어 멀리서 부르는 말을 깎고, 답 소리도 작게 낸다.
    // 답을 읽는 동안에는 내보낸 소리를 둘째 칸으로 받아 직접 뺀다 (echoScript.ts)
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
        lastFrameAt = Date.now();
        return tapReady().then(function (tap) {
          if (stream !== s) return;
          try { listenTo(s, tap); } catch (err) { if (!tap) throw err; tapBroken = true; listenTo(s, false); }
        });
      })
      .catch(function (e) {
        starting = false;
        micError = "마이크를 켜지 못했어요 (" + (e.name || "오류") + ")";
        idle();
        setTimeout(start, MIC_RETRY_MS);
      });
  }
  // 소리는 화면과 따로 도는 오디오 스레드에서 받는다. 화면 스레드에서 받으면(ScriptProcessor) 화면이 바쁠 때 조각이 빠져 답 소리를 빼는 필터가 어긋난다
  var TAP = "registerProcessor('tap',class extends AudioWorkletProcessor{constructor(){super();this.clear();this.on=true;this.port.onmessage=()=>{this.on=false}}clear(){this.a=[new Float32Array(" + FRAME + "),new Float32Array(" + FRAME + ")];this.n=0}" +
    "process(inputs){var x=inputs[0],size=x[0]?x[0].length:128,c;for(c=0;c<2;c++)if(x[c])this.a[c].set(x[c],this.n);this.n+=size;" +
    "if(this.n>=" + FRAME + "){this.port.postMessage(this.a,[this.a[0].buffer,this.a[1].buffer]);this.clear()}return this.on}})";
  var tapLoad = null, tapped = false, heardAny = false, tapBroken = false;
  function tapReady() {
    if (tapBroken || !ctx.audioWorklet || !window.AudioWorkletNode) return Promise.resolve(false);
    if (!tapLoad) {
      var url = URL.createObjectURL(new Blob([TAP], { type: "text/javascript" }));
      tapLoad = Promise.race([
        ctx.audioWorklet.addModule(url).then(function () { return true; }, function () { return false; }),
        new Promise(function (ok) { setTimeout(function () { ok(false); }, TAP_WAIT_MS); })
      ]);
    }
    return tapLoad;
  }
  function tapNode() {
    var node = new AudioWorkletNode(ctx, "tap", { numberOfInputs: 1, numberOfOutputs: 1, channelCount: 2, channelCountMode: "explicit" });
    node.port.onmessage = function (m) {
      if (nodes.indexOf(node) < 0) return; // 끈 뒤에 늦게 온 조각
      onAudio({ inputBuffer: { numberOfChannels: 2, getChannelData: function (c) { return m.data[c]; } } });
    };
    return node;
  }
  function listenTo(s, tap) {
    var src = ctx.createMediaStreamSource(s), proc = tap ? tapNode() : ctx.createScriptProcessor(FRAME, 2, 1), mute = ctx.createGain(), both = ctx.createChannelMerger(2);
    mute.gain.value = 0; // 처리기는 출력에 이어져 있어야 돈다. 마이크 소리가 스피커로 나가지 않게 0 으로
    if (!tap) proc.onaudioprocess = onAudio;
    tapped = tap; heardAny = false;
    refBus = ctx.createGain();
    src.connect(both, 0, 0); refBus.connect(both, 0, 1); both.connect(proc); proc.connect(mute); mute.connect(ctx.destination);
    nodes = [src, refBus, both, proc, mute];
    echo = createEcho({ rate: ctx.sampleRate, delay: Number(localStorage.getItem(DELAY_KEY)) || 0, weights: savedFilter(), onDelay: function (d, same) { localStorage.setItem(DELAY_KEY, String(d)); if (!same) localStorage.removeItem(FILTER_KEY); } }); // 필터는 그 시간에 맞춰 배운 것이라 함께 버린다. 조금 밀린 것(same)이면 다시 맞춰 쓸 수 있어 둔다
    lastFrameAt = Date.now();
    wakeSound();
    report();
  }

  // 소리 크기로 말의 시작과 끝을 가른다. 주변 소음 크기(floor)는 조용할 때마다 따라간다
  function onAudio(e) {
    var x = e.inputBuffer.getChannelData(0), n = x.length, sum = 0, i;
    for (i = 0; i < n; i++) sum += x[i] * x[i];
    var level = Math.sqrt(sum / n), ms = n / ctx.sampleRate * 1000, now = Date.now();
    lastFrameAt = now; heardAny = true; frameNo++;
    // 다른 앱이나 사파리 탭이 마이크를 쥐고 있으면 오류 없이 0 만 들어온다
    deadMs = level < 0.000001 ? deadMs + ms : 0;
    if (level > peak) peak = level;
    if (source && level > playPeak) playPeak = level;
    if (now < gateUntil || (window.speechSynthesis && speechSynthesis.speaking)) { if (speaking) resetSeg(); return; }
    var own = (source || now < echoUntil) ? cancelEcho(e, x, now) : null, pcm;
    if (own && !own.ready) { if (speaking) resetSeg(); return; } // 스피커 소리를 아직 못 가려낼 때는 듣지 않는다
    if (own) { pcm = own.pcm; level = own.loud; } else pcm = shrink(x, ctx.sampleRate);
    pcm.no = ++chunkNo;
    // 환풍기처럼 한결같은 소음이 깔리면 그 크기를 바로 기준으로 삼는다. 안 그러면 소음 전체를 말로 알고 끝을 못 찾는다
    if (!own) recent.push(level);
    if (recent.length > STEADY_FRAMES) recent.shift();
    if (!own && recent.length === STEADY_FRAMES) {
      var low = recent[0], total = 0;
      for (i = 0; i < STEADY_FRAMES; i++) { total += recent[i]; if (recent[i] < low) low = recent[i]; }
      // 말이 얹히면 고르지 않게 보이지만 소음은 그대로 깔려 있다. 소리가 확 줄 때까지는 마지막 소음 크기를 기준으로 둔다
      // 말하는 중에는 기준을 올리지 않는다 (길게 이어지는 말을 소음으로 삼아 중간에 끊지 않게)
      if (low > total / STEADY_FRAMES * STEADY_RATIO) { if (!speaking || total / STEADY_FRAMES < steady) steady = total / STEADY_FRAMES; }
      else if (level < steady * STEADY_RATIO) steady = 0;
    }
    // 말소리 크기는 세 번째로 큰 값으로 잡는다 (문 닫는 소리 한 번에 기준이 치솟지 않게)
    segTop = voicedRun || speaking ? Math.max(segTop, level) : 0; // 「그만」처럼 짧은 말도 제 크기로 견주려고 가장 큰 값도 둔다
    var voice = Math.max(tops[2], pending ? pending.item.voice : 0);
    var voiced = own ? own.voiced : level > Math.max(steady ? steady * OVER_STEADY : floor * OVER_FLOOR, MIN_LEVEL, voice * UNDER_VOICE);
    if (!speaking) {
      pre.push(pcm); preMs += ms;
      while (preMs > Math.max(steady ? STEADY_PRE_MS : PRE_ROLL_MS, pre.carry || 0) && pre.length > 1) { pre.shift(); preMs -= ms; }
      if (pre.carry) pre.carry = Math.max(pre.carry - ms, 0);
      if (voiced) voicedRun++; else { voicedRun = 0; if (!own) floor = Math.max(floor * 0.9 + level * 0.1, 0.00002); }
      if (voicedRun >= START_FRAMES) {
        speaking = true; seg = pre; segMs = preMs; voicedMs = voicedRun * ms; silenceMs = 0; segLevel = 0; pre = []; preMs = 0; during = !!own;
        if (pill.dataset.s === "listen") setPill("hear", "듣는 중…");
      }
      return;
    }
    seg.push(pcm); segMs += ms; segLevel += level;
    if (level > tops[2]) { tops[2] = level; tops.sort(function (a, b) { return b - a; }); }
    if (voiced) { voicedMs += ms; silenceMs = 0; } else silenceMs += ms;
    if (!source) stage.level(Math.log(level / (steady || floor) + 1) / 6);
    if (own) during = true;
    if (turn && source && !turn.deaf && voicedMs >= BARGE_MS) turn.hold(); // 답하는 중에 말하면 바로 멈추고 듣는다
    if (silenceMs < END_SILENCE_MS && segMs < MAX_SEG_MS) return;
    var done = { chunks: seg, ms: segMs, voiceEnd: now - silenceMs, voice: voice, top: segTop, during: during, deaf: !!turn && turn.deaf, cut: segMs >= MAX_SEG_MS && silenceMs < END_SILENCE_MS }, enough = voicedMs >= MIN_VOICED_MS;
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
  // 마이크 소리에서 지금 읽는 답 소리를 뺀다
  function savedFilter() {
    try { return JSON.parse(localStorage.getItem(FILTER_KEY) || "null"); } catch (err) { return null; }
  }
  function keepFilter() {
    var weights = echo && echo.weights();
    if (weights) try { localStorage.setItem(FILTER_KEY, JSON.stringify(weights)); } catch (err) {}
  }
  function cancelEcho(e, x, now) {
    if (!echo || e.inputBuffer.numberOfChannels < 2) return { ready: false };
    var ref = e.inputBuffer.getChannelData(1);
    // 이어진 조각이면 기준 신호를 지우지 않는다 (오디오 스레드에서 받을 때는 늦게 와도 빠진 것이 없다)
    if (frameNo !== fedNo + 1 || (!tapped && now - fedAt > 500)) echo.begin();
    fedAt = now; fedNo = frameNo;
    if (source) stage.level(loudness(ref) * 6);
    if (record && now > recordUntil) record = null;
    if (record && record.length / 3 * FRAME / ctx.sampleRate * 1000 < RECORD_MS) record.push(Float32Array.of(frameNo), Float32Array.from(x), Float32Array.from(ref));
    var got = echo.feed(x, ref, steady || floor);
    return { ready: echo.learned(), pcm: got.pcm, loud: got.loud, voiced: got.voiced };
  }
  function loudness(x) { var s = 0, i; for (i = 0; i < x.length; i++) s += x[i] * x[i]; return Math.sqrt(s / (x.length || 1)); }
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

  function hearFail(message) { var e = new Error(message); e.known = true; return e; }
  // 두 글자씩 끊어 얼마나 겹치는지 본다. 읽던 답을 마이크가 되들은 것인지 가리는 데 쓴다
  function sameAsReply(heard, reply) {
    var a = plain(heard), b = plain(reply), hit = 0, i;
    if (a.length < 2) return !a || b.indexOf(a) >= 0;
    for (i = 0; i + 2 <= a.length; i++) if (b.indexOf(a.slice(i, i + 2)) >= 0) hit++;
    return hit / (a.length - 1) >= SAME_AS_REPLY;
  }

  // 말 조각을 하나씩 Mac 으로 보낸다. 「클로드」만 들렸으면 다음 조각을 명령으로 받는다
  function pump() {
    if (sending || !queue.length) return;
    // 말을 시작한 때가 기다리는 시간 안이었으면 이어 말한 것으로 본다 (긴 말은 끝날 때 이미 시간이 지나 있다)
    var item = queue.shift(), before = pending;
    // 보내기를 미뤄 둔 명령이 있으면 그 뒤에 이어 붙여 통째로 다시 받아 적는다
    if (before) { item = join(before.item, item); while (queue.length && item.ms < MAX_COMMAND_MS) item = join(item, queue.shift()); }
    // 명령을 이미 알아들은 뒤에는 이어 붙인 소리에서 「클로드」를 놓쳐도 명령으로 받는다 (2).
    // 부르기만 한 조각에 이어 붙였을 때도 이름을 놓치면 부름 없이 한 말로 본다 (3). 부름 없는 새 말(1)은 사용자 목소리일 때만 Mac 이 명령으로 준다
    var follow = before ? (before.command ? 2 : 3) : (busy || Date.now() < followUntil + item.ms + 1500) ? 1 : 0;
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
        if (r.status === 401) throw hearFail("열쇠가 맞지 않아요");
        if (!r.ok) throw hearFail("받아 적기가 잠시 안 돼요 (" + r.status + ")");
        return r.json();
      })
      .then(function (d) {
        setNight(d.night);
        sending = false; sent++; hearError = ""; lastHeard = (d.heard || "").slice(0, 200);
        // 받아 적는 사이에 화면이 내려갔으면 답하지 않는다
        if (document.visibilityState !== "visible" || sentGen !== gen) return idle();
        if (!before && item.during && turn && turn.answered && sameAsReply(d.heard || "", turn.text)) { echo.forget(); idle(); return pump(); }
        if (d.wake && item.top) callVoice = callVoice ? (callVoice + item.top) / 2 : item.top;
        // 부름 없이 멀리서 작게 들린 말은 나에게 한 말이 아니다 (목소리가 사용자로 확인되면 작아도 받는다)
        if (!before && !d.wake && !d.mine && item.top < callVoice * FAR_VOICE) { idle(); return pump(); }
        // 주변에 말소리가 이어지는 동안(TV)에는 답을 끊으려면 이름을 부르거나 「그만」이라고 해야 한다 (사용자 목소리로 확인된 말은 받는다)
        if (!before && item.deaf && !d.wake && !d.end && !d.mine) { idle(); return pump(); }
        if (before || d.command || d.end || (d.wake && item.cut)) {
          var command = d.command || (before ? before.command : "");
          // 이어진 소리에 새 말이 없었으면(기침·잡음) 원래 말이 끝난 때부터 센다. 그런 소리가 길게 이어지거나 되풀이되면 더 기다리지 않는다
          var same = before && command && plain(command) === plain(before.command) ? before.same + 1 : 0;
          if (same) item.voiceEnd = before.item.voiceEnd;
          pending = { item: item, command: command, open: !CLOSED.test(command), same: same, quiet: d.quiet, end: !!d.end, view: d.view, now: (same > 1 && !speaking && !voicedRun && !queue.length) || (same && item.cut) || item.ms >= MAX_COMMAND_MS };
          if (turn) turn.hold();
          if (command) stage.listen(command);
          idle();
          return settle();
        }
        if (d.wake && (!turn || turn.answered)) { if (turn) turn.kill(); waitMore(); }
        idle(); pump();
      })
      .catch(function (e) {
        clearTimeout(limit);
        sending = false;
        // 뒷말을 받아 적지 못했어도 앞서 알아들은 명령은 보낸다. 아직 말하는 중이면 그 소리까지 붙여 다시 받아 적는다
        if (before && before.command && !away && sentGen === gen) { pending = before; pending.item = item; pending.now = item.ms >= MAX_COMMAND_MS; return settle(); }
        queue = []; dropPending();
        hearError = e.known ? e.message : "Mac 에 연결되지 않아요";
        setPill("off", hearError);
        setTimeout(idle, 5000);
      });
  }
  function join(first, next) {
    // 겹쳐 둔 부분(같은 번호)을 빼고 이어 붙인다
    var lastNo = first.chunks[first.chunks.length - 1].no, joined = first.chunks.slice(), len = 0, k;
    for (k = 0; k < next.chunks.length; k++) if (next.chunks[k].no > lastNo) joined.push(next.chunks[k]);
    for (k = 0; k < joined.length; k++) len += joined[k].length;
    return { chunks: joined, ms: len / RATE * 1000, voiceEnd: next.voiceEnd, voice: Math.max(first.voice, next.voice), top: Math.max(first.top, next.top), during: first.during || next.during, deaf: first.deaf && next.deaf, cut: next.cut };
  }
  function plain(text) { return text.replace(/[\s,.?!~]/g, ""); }
  function dropPending() { pending = null; clearTimeout(pendingTimer); }
  // 명령은 바로 보내지 않는다. 말이 이어지면 합치고, 정말 끝났을 때 한 번만 보낸다
  function settle() {
    clearTimeout(pendingTimer);
    if (!pending) return;
    if (!pending.now) {
      if (queue.length && !sending) return pump();
      var wait = pending.end ? END_WAIT_MS : pending.open ? OPEN_WAIT_MS : DONE_WAIT_MS;
      if (sending || speaking || voicedRun || Date.now() - pending.item.voiceEnd < wait) { pendingTimer = setTimeout(settle, 100); return; }
    }
    var ready = pending;
    dropPending();
    if (ready.end && !away) return endTalk();
    if (!ready.command) { if (!turn) waitMore(); return idle(); }
    queue = []; resetSeg();
    if (ready.view && !away) {
      if (turn && turn.answered) turn.kill();
      openTalk(); idle();
      return stage.view(ready.view);
    }
    followUntil = 0;
    if (!ready.quiet) beep(880);
    ask(ready.command, { end: ready.item.voiceEnd, heard: Date.now() });
  }
  // 부르기만 하고 말이 없으면 안내를 거둔다. 아직 듣는 중이면 다시 보되, 주변 소리가 이어져도 끝없이 기다리지는 않는다
  function closeWait() {
    if (busy) return;
    if (pending || ((speaking || sending) && Date.now() < followUntil + MAX_SEG_MS)) { followTimer = setTimeout(closeWait, HOLD_CHECK_MS); return; }
    stage.done(0);
    idle();
  }
  function waitMore() {
    followUntil = Date.now() + FOLLOW_MS;
    if (!speaking && !voicedRun) beep(660); // 이미 이어 말하고 있으면 소리를 내지 않는다 (소리 내는 동안은 듣지 않아 첫머리가 잘린다)
    stage.listen("말씀하세요");
    clearTimeout(followTimer);
    followTimer = setTimeout(closeWait, FOLLOW_MS + 200);
  }
  function beep(hz) {
    if (night || !ctx || ctx.state !== "running") return;
    var o = ctx.createOscillator(), g = ctx.createGain(), t = ctx.currentTime;
    o.frequency.value = hz;
    g.gain.setValueAtTime(0.2, t); g.gain.exponentialRampToValueAtTime(0.001, t + 0.15);
    o.connect(g); g.connect(ctx.destination); o.start(t); o.stop(t + 0.16);
    gateUntil = Math.max(gateUntil, Date.now() + 300);
  }
  function playBuffer(decoded, volume, onended, from, bus) {
    var s = ctx.createBufferSource(), g = ctx.createGain(), c = ctx.createDynamicsCompressor();
    s.buffer = decoded; g.gain.value = volume;
    s.connect(g); g.connect(c); c.connect(ctx.destination);
    if (bus) c.connect(bus);
    s.onended = onended;
    s.start(0, from || 0);
    return s;
  }
  function decode(blob) {
    return blob.arrayBuffer().then(function (buf) {
      return new Promise(function (ok, fail) { ctx.decodeAudioData(buf, ok, fail); });
    });
  }

  // t 에는 말이 끝난 때와 받아 적힌 때가 들어 있다. 답 소리가 나기까지 구간별 시간을 Mac 에 알린다
  function ask(command, t) {
    var id = ++seq; // 이 질문이 끝났는지는 id 로 가린다. 번호는 다시 쓰지 않는다 (앞 질문의 늦은 타이머가 다음 질문을 끊지 않게)
    // 답을 듣는 중에 끼어든 말인지, 아직 생각하는 중에 이어 한 말인지 알린다. 앞 답은 여기서 그만둔다
    var before = turn, cutOff = !!before && before.answered, merge = !!before && !before.answered;
    if (before) before.kill();
    busy = id;
    var ctl = new AbortController(), endTimer = 0, askTimer = 0, holdTimer = 0;
    var watchdog = setTimeout(function () { finish(); }, BUSY_LIMIT_MS);
    var lines = [], replyId = "", parts = 1, rest = [], at = 0, playing = null, held = null, heldAt = 0, misses = 0;
    var me = turn = { answered: false, deaf: false, text: "", hold: hold, kill: kill, mute: mute };

    function silence() {
      if (window.speechSynthesis) speechSynthesis.cancel();
      clearTimeout(endTimer);
      if (!source) return;
      source.onended = null;
      try { source.stop(); } catch (err) {}
      source = null;
      keepFilter();
      // 울림이 가라앉을 때까지는 스피커 소리를 계속 빼면서 듣는다. 아직 못 가려내면 그동안 듣지 않는다
      if (echo && echo.learned()) echoUntil = Date.now() + AFTER_PLAY_MS;
      else gateUntil = Date.now() + AFTER_PLAY_MS;
    }
    function kill() {
      if (busy !== id) return;
      busy = 0; turn = null; held = null;
      clearTimeout(watchdog); clearTimeout(askTimer); clearTimeout(holdTimer);
      ctl.abort();
      silence();
    }
    function finish() {
      if (busy !== id) return;
      kill(); openTalk(); stage.done(); idle();
    }
    // 소리 없이 글로만 보여 준다. 읽는 동안에도 다음 말을 듣는다
    function readOnly(text) {
      if (busy !== id) return;
      kill();
      openTalk(stage.read(text));
      idle();
    }
    function mute() { readOnly(me.text); }
    function isHearing() { return me.deaf ? !!pending : (speaking && voicedMs >= BARGE_MS) || !!pending || sending || queue.length > 0; }
    // 사용자가 말하는 것 같으면 답을 멈춰 둔다. 나에게 한 말이 아니었으면 멈춘 곳에서 이어 읽는다
    function hold() {
      if (busy !== id || !playing || held) return;
      held = { decoded: playing.decoded, k: playing.k, from: Math.max(0, ctx.currentTime - playing.began - REWIND_S) };
      waitHeld();
    }
    function waitHeld() {
      heldAt = Date.now();
      silence();
      stage.hold();
      clearTimeout(holdTimer);
      holdTimer = setTimeout(checkHeld, HOLD_CHECK_MS);
    }
    function checkHeld() {
      if (busy !== id || !held) return;
      var quiet = me.deaf ? !pending : !speaking && !pending && !sending && !queue.length;
      var tooLong = !pending && Date.now() - heldAt > HOLD_MAX_MS;
      // 주변 소리가 그치지 않으면(TV) 이 답은 소리만으로 다시 멈추지 않는다. 나에게 한 말로 받아 적혔을 때만 멈춘다
      if (tooLong || (quiet && ++misses >= MAX_MISSES)) me.deaf = true;
      if (quiet || tooLong) { var h = held; held = null; return start(h.decoded, h.k, h.from); }
      holdTimer = setTimeout(checkHeld, HOLD_CHECK_MS);
    }

    function speak(text) {
      if (busy !== id) return;
      if (night || !window.speechSynthesis || !text) return readOnly(text);
      var u = new SpeechSynthesisUtterance(text), ms = Math.min(text.length * 250 + 5000, 90000);
      u.lang = "ko-KR"; u.onend = finish; u.onerror = function () { readOnly(text); };
      stage.say(text, text.length * 170, 0);
      speechSynthesis.speak(u);
      // 소리 재생이 막히면 끝 신호가 안 올 수 있다
      endTimer = setTimeout(finish, ms);
    }
    // 긴 답은 토막으로 온다. 첫 토막을 읽는 동안 나머지를 받아 두었다가 이어 읽는다
    function next(k) {
      if (busy !== id || k !== at + 1) return; // 끝 신호와 타이머가 둘 다 와도 한 번만 넘어간다
      at = k;
      clearTimeout(endTimer);
      if (k >= parts) return finish();
      rest[k - 1].then(function (blob) {
        if (busy !== id) return;
        if (!blob) return readOnly(lines.slice(k).join(" ")); // 소리를 못 받은 뒷말은 글로 보여 준다
        return decode(blob).then(function (decoded) { begin(decoded, k); });
      }).catch(finish);
    }
    // 답이 막 왔는데 사용자가 말하고 있으면 말이 끝날 때까지 기다린다
    function begin(decoded, k) {
      if (busy !== id) return;
      if (!held && !isHearing()) return start(decoded, k, 0);
      held = { decoded: decoded, k: k, from: 0 };
      waitHeld();
    }
    function start(decoded, k, from) {
      playing = { decoded: decoded, k: k, began: ctx.currentTime - from };
      setPill("busy", "답하는 중");
      stage.say(lines[k] || (parts === 1 ? me.text : ""), decoded.duration * 1000, from * 1000);
      source = playBuffer(decoded, REPLY_GAIN, function () { next(k + 1); }, from, refBus);
      // 재생 중에 전화·Siri 가 끼어들면 끝 신호가 안 온다
      endTimer = setTimeout(function () { next(k + 1); }, (decoded.duration - from) * 1000 + 2000);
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
          if (night) return readOnly(me.text);
          playPeak = 0; played++;
          lastTiming = "hear=" + (t.heard - t.end) + " ask=" + (t.reply - t.heard) + " play=" + (Date.now() - t.reply) + " total=" + (Date.now() - t.end);
          begin(decoded, 0);
        });
    }
    setPill("busy", "생각 중");
    stage.think(command);
    pre = []; preMs = 0; // 겹쳐 두려던 앞말 끝이 답 뒤의 새 말에 붙지 않게
    askTimer = setTimeout(function () { readOnly("답이 너무 늦어요. 디스코드를 확인해 주세요."); }, ASK_TIMEOUT_MS);
    fetch("/voice/board/ask?parts=1", {
      method: "POST",
      headers: { Authorization: "Bearer " + talkKey(), "Content-Type": "application/json" },
      body: JSON.stringify({ text: command, merge: merge, cutOff: cutOff }),
      signal: ctl.signal
    })
      .then(function (r) {
        if (r.status === 401) throw new Error("열쇠가 맞지 않아요. 열쇠를 다시 넣어 주세요.");
        if (!r.ok) throw new Error("답을 받지 못했어요 (" + r.status + ")");
        setNight(JSON.parse(decodeURIComponent(r.headers.get("X-Night") || "null")));
        var type = r.headers.get("Content-Type") || "";
        if (type.indexOf("json") >= 0) return r.json().then(function (d) { me.text = d.reply || ""; return null; });
        lines = decodeURIComponent(r.headers.get("X-Reply-Text") || "").split("\n");
        me.text = lines.join(" ");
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
        me.answered = true;
        t.reply = Date.now();
        window.dispatchEvent(new CustomEvent("awaycheck")); // 방금 한 말이 외출·귀가였으면 카메라가 바로 따라온다
        if (!audio) return speak(me.text);
        return play(audio).catch(function () { speak(me.text); });
      })
      .catch(function (e) {
        readOnly(e.name === "TypeError" ? "Mac Pro 에 연결되지 않아요" : e.message || "연결되지 않아요");
      });
  }

  // 듣기 상태를 Mac 에 알린다. Mac 이 새 화면이 있다고 하면 받고, 점검 소리를 주면 스피커로 틀어 마이크로 다시 듣는다
  function report() {
    if (!talkKey() || document.visibilityState !== "visible") return;
    var body = {
      build: BUILD, state: pill.dataset.s, ctx: ctx ? ctx.state : "none", mic: live(), rate: ctx ? ctx.sampleRate : 0,
      floor: Math.round((steady || floor) * 100000) / 100000, peak: Math.round(peak * 100000) / 100000, sent: sent, heard: lastHeard,
      error: micError || hearError || (deadMs >= DEAD_MS ? "마이크 소리 없음" : ""), app: !!navigator.standalone, mic_set: micSet(), aec: echo ? echo.stats() : "", timing: lastTiming, played: played, play_peak: Math.round(playPeak * 100000) / 100000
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
        if (d.build && d.build !== BUILD && !pending && !sending && Date.now() > followUntil && !stage.reading() && sessionStorage.getItem("boardBuild") !== d.build) {
          sessionStorage.setItem("boardBuild", d.build);
          return location.reload();
        }
        if (d.test && d.test !== testSeen) { testSeen = d.test; record = d.record ? [] : null; recordUntil = Date.now() + RECORD_WINDOW_MS; playTest(d.test, 0, d.parts || 1, d.volume || 1); }
      })
      .catch(function () {});
  }
  // 점검을 시켰을 때만: 답을 읽는 동안 모은 소리를 한 번 보낸다 (조각마다 번호, 마이크, 스피커)
  function sendRecord() {
    if (record && Date.now() > recordUntil) record = null;
    if (!record || !record.length || source || turn) return; // 답이 다 끝난 뒤에 보낸다
    var body = new Blob(record);
    record = null;
    fetch("/voice/board/echo-record", { method: "POST", headers: { Authorization: "Bearer " + talkKey(), "Content-Type": "application/octet-stream" }, body: body }).catch(function () {});
  }
  function micSet() {
    var t = stream && stream.getAudioTracks()[0], c = t && t.getSettings ? t.getSettings() : null;
    return c ? "ec=" + c.echoCancellation + " ns=" + c.noiseSuppression + " agc=" + c.autoGainControl + " tap=" + (tapped ? 1 : 0) : "";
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
    sendRecord();
    if (busy || !talkKey() || document.visibilityState !== "visible") return;
    if (!live()) return start();
    if (ctx && ctx.state !== "running") return wakeSound();
    if (Date.now() - lastFrameAt > STALL_MS) {
      if (tapped && !heardAny && ctx && ctx.state === "running") tapBroken = true; // 오디오 스레드로 한 번도 못 받았으면 예전 방식으로 듣는다
      stop();
      return start();
    }
    if (deadMs >= DEAD_MS) { idle(); stop(); deadMs = DEAD_MS; start(); }
    else if (pill.dataset.s === "off") idle();
  }, STATUS_MS);

  // 소리가 막혀 있거나 마이크가 꺼져 있으면 화면을 한 번 눌러 푼다
  function nudge() {
    if (turn && turn.answered) { turn.kill(); openTalk(); stage.done(0); return idle(); } // 답이 길면 화면을 눌러 끊는다
    if (micError) { micError = ""; return start(); }
    if (!live()) return start();
    if (ctx && ctx.state !== "running") ctx.resume().then(idle, idle);
  }
  document.addEventListener("touchend", nudge);
  document.addEventListener("click", nudge);
  pill.addEventListener("click", function () {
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
  window.addEventListener("talkms", function (e) { if (e.detail > 0) talkMs = e.detail; });
  window.addEventListener("away", function (e) {
    away = !!e.detail; // 외출 중에도 「나 왔어」는 들어야 해서 마이크는 켜 둔다 (다른 일은 Mac 이 받지 않는다)
    idle();
  });
  start();
})();
`;
