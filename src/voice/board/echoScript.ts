/**
 * 답을 읽는 동안에도 사용자의 말을 들으려고, 마이크 소리에서 스피커로 내보낸 소리를 빼는 코드(브라우저용 글).
 * 아이패드의 통화용 에코 제거는 멀리서 부르는 말까지 깎아서 켜지 않는다. 대신 내보낸 소리를 기준 신호로 받아 직접 뺀다.
 *   createEcho({ rate, delay, weights }) → { feed(mic, ref) → { pcm, level, loud, voiced, echo }, forget(), weights(), stats() }
 * weights 는 지난번에 배운 필터다. 이어 쓰면 화면을 새로 연 뒤 첫 답부터 말을 알아듣는다. 맞는지는 첫 소리에서 다시 확인한다.
 * 늦게 돌아오는 시간은 상관으로 찾고, 방의 울림은 NLMS 필터로 따라간다. 다 배우기 전에는 말로 보지 않는다.
 */
export const ECHO_SCRIPT = String.raw`
function createEcho(opts) {
  var RATE = 16000, TAPS = 1200, LEAD = 120;   // LEAD: 찾은 시간보다 조금 앞에서부터 배운다
  var MU = 0.5, REG = 0.03, SPAN = 0.95,      // REG: 말 사이 조용한 틈에서 필터가 튀지 않게 한다. SPAN: 약 1.7초를 모아 남는 비율을 낸다
      EMPH = 0.9;                     // 높은 소리를 키워 놓고 배우면 말소리에서도 빨리 따라간다
  var COARSE = 4, FIND_LEN = 8000, MAX_LAG = 2000, MIN_MATCH = 0.12; // 4kHz 로 줄여 2초치를 0.5초까지 견준다
  var LEAK_START = 1, LEAK_MIN = 0.04, OVER_LEAK = 1.8, OVER_FLOOR = 2.8, MIN_LEVEL = 0.00006;
  var FAST_SPAN = 0.88, SETTLED = 0.2;          // 배우는 동안에는 처음의 나쁜 값을 빨리 잊는다
  var LEARNED = 0.45;                           // 남는 소리가 이 비율 아래로 줄어야 다 배웠다고 본다
  var LOST_FRAMES = 40;                         // 이만큼 소리가 났는데도 못 줄이면 배운 것을 믿지 않는다
  var MIN_LOUD = 0.05;                          // 말 첫머리의 아주 작은 소리로는 배우지 않는다. 잡음에 끌려 배워 둔 필터가 튄다
  var CUT = 6000, WIDTH = 12;                   // 이보다 높은 소리는 버린다 (Hz). 아이패드 실녹음에서 5500~7000 이 비슷하게 잘 빠졌다
  var SLIP = 400, SLIP_GAIN = 0.7;             // 답을 틀 때마다 재생 시각이 몇 ms 씩 밀린다. 이 표본 수 안에서 다시 맞추고, 남는 소리가 이만큼 줄어야 받아들인다
  var KEEP = MAX_LAG * COARSE + TAPS + RATE;
  var ratio = opts.rate / RATE, micIn = decimator(), refIn = decimator();
  var refs = new Float32Array(KEEP), w = new Float32Array(TAPS), delay = opts.delay > 0 ? opts.delay : 0;
  var micPre = 0, refPre = 0, out = 0, leak = LEAK_START, heardEcho = 0, loud = MIN_LOUD, sumLeft = 0, sumEcho = 0, match = 0, matchAt = 0, moved = 0, lost = 0;
  var still = RATE, hush = 0;                   // still: 내보낸 소리가 멎은 지 얼마나 됐나(표본 수). hush: 그때 들린, 거른 뒤의 방 소음
  var findMic = [], findRef = [], saved = opts.weights, sumRest = 0, sumHeard = 0;
  if (delay && saved && saved.length === TAPS && saved.every(isFinite)) w = Float32Array.from(saved);

  // 16kHz 로 줄이기 전에 높은 소리를 걸러 낸다. 그냥 평균 내면 높은 소리가 접혀 들어와 어떤 필터로도 빠지지 않는다 (아이패드 마이크는 높은 소리가 크다)
  // 끊김 없이 이어지는 자리에서 줄인다. 조각마다 자리를 새로 잡으면 두 소리의 시간이 조금씩 어긋난다
  function decimator() {
    var half = Math.ceil(WIDTH * ratio), size = half * 2 + 1, taps = new Float32Array(size), old = new Float32Array(size - 1), pos = 0, total = 0, i, t;
    for (i = 0; i < size; i++) {
      t = (i - half) * 2 * CUT / opts.rate;
      taps[i] = (t ? Math.sin(Math.PI * t) / (Math.PI * t) : 1) * (0.54 + 0.46 * Math.cos(Math.PI * (i - half) / half));
      total += taps[i];
    }
    for (i = 0; i < size; i++) taps[i] /= total;
    return function (x) {
      var all = new Float32Array(old.length + x.length), o = [], at, k, sum;
      all.set(old); all.set(x, old.length);
      for (; pos < x.length; pos += ratio) {
        at = Math.floor(pos); sum = 0;
        for (k = 0; k < size; k++) sum += taps[k] * all[at + k];
        o.push(sum);
      }
      pos -= x.length; old = all.slice(x.length);
      return Float32Array.from(o);
    };
  }
  function rms(x) { var s = 0, i; for (i = 0; i < x.length; i++) s += x[i] * x[i]; return Math.sqrt(s / (x.length || 1)); }
  function size(sum) { return Math.sqrt(sum * (1 - SPAN)).toFixed(5); }
  function push(list, x) {
    for (var i = 0; i + COARSE <= x.length; i += COARSE) list.push(x[i] + x[i + 1] + x[i + 2] + x[i + 3]);
  }
  // 내보낸 소리가 마이크로 돌아오기까지 걸린 시간을 찾는다
  function find(mic, ref) {
    if (rms(ref) < 0.0005) return;
    push(findMic, mic); push(findRef, ref);
    if (findMic.length < FIND_LEN + MAX_LAG) return;
    var best = 0, at = 0, em = 0, er = 0, lag, i, c;
    for (i = MAX_LAG; i < MAX_LAG + FIND_LEN; i++) { em += findMic[i] * findMic[i]; er += findRef[i] * findRef[i]; }
    for (lag = 0; lag < MAX_LAG; lag++) {
      c = 0;
      for (i = MAX_LAG; i < MAX_LAG + FIND_LEN; i++) c += findMic[i] * findRef[i - lag];
      if (Math.abs(c) > best) { best = Math.abs(c); at = lag; }
    }
    findMic = []; findRef = [];
    match = best / Math.sqrt(em * er || 1); matchAt = at * COARSE;
    if (match < MIN_MATCH) return;
    at = Math.max(1, at * COARSE - LEAD);
    // 지금 필터가 덮는 자리면 배우던 것을 이어 간다. 벗어났어도 두 번 이어 같은 자리일 때만 옮긴다 (반사음과 번갈아 잡혀 자꾸 지우지 않게)
    var known = delay && at - delay >= -LEAD / 2 && at - delay <= TAPS / 2, again = Math.abs(at - moved) <= LEAD / 2;
    moved = known ? 0 : at;
    if (known || (delay && !again)) return;
    delay = at; lost = 0;
    w = new Float32Array(TAPS); leak = LEAK_START; loud = MIN_LOUD; sumLeft = 0; sumEcho = 0;
    if (opts.onDelay) opts.onDelay(delay);
  }
  function filter(mic, mu) {
    loud = Math.max(loud * 0.99, MIN_LOUD);
    var n = mic.length, base = KEEP - n - delay, err = new Float32Array(n), est = new Float32Array(n), i, k, y, e, p = 0, g, r;
    for (k = 0; k < TAPS; k++) { r = refs[base - 1 - k]; p += r * r; }
    for (i = 0; i < n; i++) {
      r = refs[base + i]; p += r * r;
      r = refs[base + i - TAPS]; p -= r * r;
      y = 0;
      for (k = 0; k < TAPS; k++) y += w[k] * refs[base + i - k];
      e = mic[i] - y; est[i] = y; err[i] = e;
      if (p > loud) loud = p;
      if (mu) { g = mu * e / (p + loud * REG); for (k = 0; k < TAPS; k++) w[k] += g * refs[base + i - k]; }
    }
    return { err: err, est: est };
  }
  // 배운 필터는 맞는데 재생 시각만 밀렸으면 그만큼 옮긴다. 사람 말이 섞인 것이면 옮겨도 줄지 않아 그대로 둔다
  function realign(mic, got) {
    var n = mic.length, base = KEEP - n - delay, back = Math.min(SLIP, delay - 1), est = new Float32Array(n + SLIP + back), i, k, y, s, c, e = 0, best = 0, at = 0, all = [];
    for (i = 0; i < est.length; i++) {
      y = 0;
      for (k = 0; k < TAPS; k++) y += w[k] * refs[base - SLIP + i - k];
      est[i] = y;
      if (i < n) e += y * y;
    }
    for (s = 0; s <= SLIP + back; s++) {
      if (s) e += est[s + n - 1] * est[s + n - 1] - est[s - 1] * est[s - 1];
      c = 0;
      for (i = 0; i < n; i++) c += mic[i] * est[s + i];
      all.push(c = c > 0 && e > 0 ? c / Math.sqrt(e) : 0);
      if (c > best) { best = c; at = s; }
    }
    if (!at || at === SLIP + back) return null;
    // 꼭대기 양옆으로 표본 사이의 자리까지 어림한다
    var bend = all[at - 1] - 2 * best + all[at + 1], part = bend ? (all[at - 1] - all[at + 1]) / (2 * bend) : 0;
    if (Math.abs(at - SLIP + part) < 0.2) return null; // 제자리면 밀린 것이 아니다
    var oldW = w, oldDelay = delay;
    delay -= at - SLIP; w = nudge(w, -part);
    var next = filter(mic, 0);
    if (rms(next.err) < rms(got.err) * SLIP_GAIN) { if (opts.onDelay) opts.onDelay(delay, true); return next; }
    w = oldW; delay = oldDelay;
    return null;
  }
  // 필터를 표본 하나보다 작은 만큼 뒤로 민다
  function nudge(x, by) {
    var o = new Float32Array(x.length), i, k, t, sum;
    for (i = 0; i < x.length; i++) {
      sum = 0;
      for (k = Math.max(0, i - 12); k <= Math.min(x.length - 1, i + 12); k++) {
        t = i - k - by;
        sum += x[k] * (Math.abs(t) < 1e-6 ? 1 : Math.sin(Math.PI * t) / (Math.PI * t) * (0.5 + 0.5 * Math.cos(Math.PI * t / 13)));
      }
      o[i] = sum;
    }
    return o;
  }
  function feed(micRaw, refRaw, floor) {
    var mic = micIn(micRaw), ref = refIn(refRaw), n = mic.length, i, v;
    for (i = 0; i < n; i++) { v = mic[i]; mic[i] = v - EMPH * micPre; micPre = v; v = ref[i]; ref[i] = v - EMPH * refPre; refPre = v; }
    // 다 배우지 못했으면 시간이 바뀐 것일 수 있어 계속 다시 찾는다. 틀린 시간으로도 소리가 조금은 줄어서 줄어든 양만으로는 모른다
    if (leak >= LEARNED) find(mic, ref); else if (findMic.length) { findMic = []; findRef = []; }
    // 넘겨받은 floor 는 거르기 전 크기라 거른 소리와 견주면 문턱이 너무 높다. 답이 나오기 전 조용한 틈에 거른 소음을 직접 본다
    still = rms(ref) > 0.0005 ? 0 : still + n;
    if (still > RATE) { v = rms(mic); hush = hush ? Math.min(v, hush * 0.7 + v * 0.3) : v; }
    if (hush) floor = Math.min(floor, Math.max(hush, floor * 0.1)); // 마이크가 막 켜진 거의 0 인 조각에 문턱이 바닥까지 내려가지 않게 한다
    refs.copyWithin(0, n); refs.set(ref, KEEP - n);
    if (!delay) return { pcm: mic, level: 0, loud: 0, voiced: false, echo: rms(ref) };
    var got = filter(mic, 0), left = rms(got.err), echo = rms(got.est), total = rms(mic);
    heardEcho = Math.max(echo, heardEcho * 0.6);  // 소리가 멎은 뒤에도 울림이 잠깐 남는다
    var limit = Math.max(heardEcho * leak * OVER_LEAK, floor * OVER_FLOOR, MIN_LEVEL);
    if (echo > 0 && (leak >= LEARNED || left > limit) && rms(ref) > 0.0005) {
      var fixed = realign(mic, got);
      if (fixed) {
        got = fixed; left = rms(got.err); echo = rms(got.est); heardEcho = Math.max(echo, heardEcho);
        // 옮긴 직후에는 덜 맞은 만큼 남는다. 그 몫을 사람 말로 보지 않게 비율을 올려 두면 배우면서 다시 내려간다
        v = Math.min(left / (heardEcho || 1), SETTLED);
        if (v > leak) { leak = v; sumLeft = sumEcho * v * v; }
        limit = Math.max(heardEcho * leak * OVER_LEAK, floor * OVER_FLOOR, MIN_LEVEL);
      }
    }
    var voiced = leak < LEARNED && left > limit;
    sumRest = sumRest * SPAN + left * left; sumHeard = sumHeard * SPAN + total * total;
    if (rms(ref) > 0.0005) {
      // 남은 소리가 평소보다 크면 사람 말이 섞인 것이다. 그만큼 조금만 배워서 말소리에 필터가 끌려가지 않게 한다
      v = Math.min(1, heardEcho * leak / (left || 1));
      filter(mic, leak >= LEARNED ? MU : MU * v * v);
      if (total > floor * 2.5) { // 소음에 묻힌 조각으로는 남는 비율을 내지 않는다
        // 크게 난 소리를 기준으로 남는 비율을 낸다. 말로 본 조각은 비율을 끌어올리지 못하게 눌러 넣는다
        v = Math.min(left, voiced ? limit : left);
        i = leak > SETTLED ? FAST_SPAN : SPAN;
        sumLeft = sumLeft * i + v * v; sumEcho = sumEcho * i + heardEcho * heardEcho;
        leak = Math.max(LEAK_MIN, Math.min(1, sumEcho > 0 ? Math.sqrt(sumLeft / sumEcho) : 1));
        // 다 배운 줄 알았는데 계속 못 줄이면 처음부터 다시 본다
        lost = left > total * 0.7 ? lost + 1 : 0;
        if (lost > LOST_FRAMES) { lost = 0; leak = LEAK_START; sumLeft = 0; sumEcho = 0; }
      }
    }
    var pcm = new Float32Array(n);
    for (i = 0; i < n; i++) { out = got.err[i] + EMPH * out; pcm[i] = out; }
    // 말소리 크기에서 덜 빠진 답 소리 몫을 어림해 뺀다. 더해 두면 멀리서 들린 TV 가 가까이서 한 말처럼 커진다
    v = heardEcho * leak / (left || 1);
    return { pcm: pcm, level: left, loud: rms(pcm) * Math.sqrt(Math.max(0, 1 - v * v)), voiced: voiced, echo: echo };
  }
  return {
    feed: feed,
    begin: function () { refs.fill(0); findMic = []; findRef = []; micPre = 0; refPre = 0; out = 0; heardEcho = 0; still = RATE; hush = 0; }, // 쉬었다가 다시 읽을 때
    forget: function () { leak = LEAK_START; sumLeft = 0; sumEcho = 0; },     // 제 소리에 속았으면 다시 배운다
    learned: function () { return leak < LEARNED; },
    // 잘 배운 필터만 내준다 (기기에 남겨 두고 다음에 이어 쓴다)
    weights: function () { return delay && leak <= SETTLED ? Array.from(w, function (v) { return Math.round(v * 1e6) / 1e6; }) : null; },
    stats: function () { return "delay=" + delay + " leak=" + leak.toFixed(2) + " mic=" + size(sumHeard) + " rest=" + size(sumRest) + " match=" + match.toFixed(2) + "@" + matchAt; } // 빼기 전과 뺀 뒤의 크기
  };
}
`;
