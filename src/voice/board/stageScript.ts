/**
 * 현황판 화면에 보이는 것을 맡는 코드(브라우저용 글). 역따옴표와 달러 중괄호를 쓰지 않는다.
 * 평소에는 「진행 중」「결정 필요」가 저절로 번갈아 나오고, 비서가 말하면 자막이 먼저 나온다.
 * 듣기 코드(listenScript.ts)는 window.boardStage 로만 화면을 바꾼다.
 */
export const STAGE_SCRIPT = String.raw`
// 화면: 한 번에 글 하나만 크게 보여 준다
(function () {
  var NAMES = { run: "진행 중", decision: "결정 필요", stop: "중단" };
  var EMPTY = { run: "진행 중인 일이 없어요", decision: "결정할 일이 없어요", stop: "멈춘 일이 없어요" };
  var PER_PAGE = 2;             // 한 화면에 머무는 동안 보여 줄 제목 수
  var PIN_MS = 20000;           // 「결정 필요 보여 줘」라고 하면 이만큼 그 화면에 머문다
  var LINGER_MS = 2500;         // 말이 끝난 뒤 자막을 남겨 두는 시간
  var SAY_CHARS = 36, READ_CHARS = 80; // 자막 한 장 길이 (읽어 줄 때 / 소리 없이 글로만)
  var READ_MS_PER_CHAR = 130, READ_MIN_MS = 2800, READ_LAST_MS = 6000;
  var TITLE = { max: 136, min: 64, width: 1060, height: 470 }, CAPTION = { max: 124, min: 60, width: 1060, height: 550 };
  var body = document.body, label = document.getElementById("label"), titleBox = document.getElementById("title"), capBox = document.getElementById("cap");
  var glow = document.querySelector("#sky .glow");
  var items = { run: [], decision: [], stop: [] }, at = { run: 0, decision: 0, stop: 0 }, rotateMs = 9000, loaded = false;
  var page = "", shown = 0, pin = "", pinUntil = 0, turnTimer = 0, capTimers = [], talking = false, readUntil = 0;
  var unit = 1, level = 0, target = 0, mood = "rest", attending = false;

  function fitUnit() {
    unit = Math.min(innerWidth / 1194, innerHeight / 834);
    document.documentElement.style.setProperty("--u", unit);
  }
  // 글을 자르지 않고, 칸에 들어갈 때까지 글자를 줄인다
  function fit(span, box) {
    for (var size = box.max; ; size -= 4) {
      span.style.fontSize = size * unit + "px";
      if (size <= box.min || (span.offsetHeight <= box.height * unit && span.scrollWidth <= box.width * unit + 1)) return;
    }
  }
  function swap(holder, text, box, dim) {
    var now = holder.lastElementChild;
    if (now && !now.classList.contains("out") && now.textContent === text) { now.classList.toggle("dim", !!dim); return; }
    [].forEach.call(holder.children, function (old) {
      old.classList.remove("in"); old.classList.add("out");
      setTimeout(function () { old.remove(); }, 600);
    });
    if (!text) return;
    var line = document.createElement("div"), span = document.createElement("span");
    line.className = "line" + (dim ? " dim" : "");
    span.textContent = text;
    line.appendChild(span); holder.appendChild(line);
    fit(span, box);
    line.getBoundingClientRect(); // 처음 모양을 한 번 그리게 해야 서서히 나타난다
    line.classList.add("in");
  }

  function pages() { return items.stop.length ? ["run", "decision", "stop"] : ["run", "decision"]; }
  function setLabel(group) {
    var name = document.createElement("span"), count = document.createElement("b");
    name.className = group; name.textContent = NAMES[group]; count.textContent = items[group].length;
    label.replaceChildren(name, count);
  }
  function draw() {
    var list = items[page];
    if (!talking) body.dataset.scene = page;
    setLabel(page);
    swap(titleBox, list.length ? list[at[page] % list.length] : EMPTY[page], TITLE);
  }
  // 한 화면에서 제목을 두 개까지 보여 주고 다음 화면으로 넘어간다. 다시 오면 그다음 제목부터 이어 간다
  function turn() {
    clearTimeout(turnTimer);
    if (!loaded) return;
    if (!talking) {
      var now = Date.now(), list = pages();
      if (pin && now > pinUntil) { pin = ""; shown = PER_PAGE; }
      if (page && items[page].length) at[page] = (at[page] + 1) % items[page].length;
      shown++;
      if (pin) page = pin;
      else if (!page || shown >= Math.min(PER_PAGE, items[page].length || 1)) { page = list[(list.indexOf(page) + 1) % list.length]; shown = 0; }
      draw();
    }
    turnTimer = setTimeout(turn, rotateMs / Math.min(PER_PAGE, (page && items[page].length) || 1));
  }

  function clearCap() { capTimers.forEach(clearTimeout); capTimers = []; }
  function talk(on) {
    talking = on;
    if (!on) { mood = "rest"; target = 0; }
    body.dataset.scene = on ? "talk" : page || "run";
  }
  function split(text, max) {
    var words = text.trim().split(/\s+/), out = [], line = "", i;
    for (i = 0; i < words.length; i++) {
      if (line && (line.length + 1 + words[i].length > max || (/[.?!]$/.test(line) && line.length > max / 3))) { out.push(line); line = ""; }
      line = line ? line + " " + words[i] : words[i];
    }
    if (line) out.push(line);
    return out;
  }
  function caption(text, dim) { talk(true); swap(capBox, text, CAPTION, dim); }
  // 글을 여러 장으로 나눠 정한 시각마다 넘긴다. from 은 이미 지나간 시간
  function run(list, lengths, from) {
    var begin = 0;
    clearCap();
    list.forEach(function (text, i) {
      var end = begin + lengths[i], wait = begin - from;
      if (end > from || i === list.length - 1) {
        if (wait <= 0) caption(text); else capTimers.push(setTimeout(function () { caption(text); }, wait));
      }
      begin = end;
    });
    return Math.max(0, begin - from);
  }
  function finish(ms) {
    clearCap();
    capTimers.push(setTimeout(function () { talk(false); swap(capBox, "", CAPTION); turn(); }, ms));
  }

  // 소리 크기에 맞춰 빛이 숨 쉰다. 생각하는 동안은 천천히, 말하는 동안은 목소리를 따라간다
  function breathe(t) {
    requestAnimationFrame(breathe);
    var want = mood === "think" ? 0.32 + 0.2 * Math.sin(t / 700) : mood === "speak" || mood === "hear" ? 0.18 + target * 0.75 : attending ? 0.14 + target * 0.4 : 0;
    level += (want - level) * (want > level ? 0.22 : 0.07);
    if (level < 0.004 && !want) level = 0;
    var next = level.toFixed(3);
    if (glow.style.opacity === next) return;
    glow.style.opacity = next;
    glow.style.transform = "scale(" + (0.86 + level * 0.3).toFixed(3) + ")";
  }

  window.boardStage = {
    data: function (list, ms) {
      ["run", "decision", "stop"].forEach(function (g) {
        items[g] = list.filter(function (i) { return i.group === g; }).map(function (i) { return i.title; });
      });
      rotateMs = ms || rotateMs;
      if (!loaded) { loaded = true; return turn(); }
      if (page) setLabel(page);
      if (page && !pages().includes(page)) turn();
    },
    // 알아들은 말. 답을 기다리는 동안 흐리게 띄운다
    think: function (text) { clearCap(); readUntil = 0; caption(text, true); mood = "think"; },
    listen: function (text) { clearCap(); readUntil = 0; caption(text, true); mood = "hear"; },
    // 답 한 토막을 소리 길이에 맞춰 보여 준다
    say: function (text, ms, from) {
      var list = split(text, SAY_CHARS), total = 0;
      if (!list.length) return;
      list.forEach(function (t) { total += t.length + 2; });
      run(list, list.map(function (t) { return ms * (t.length + 2) / total; }), from || 0);
      mood = "speak";
    },
    // 소리 없이 글로만 보여 준다. 다 읽을 때까지 걸리는 시간을 돌려준다
    read: function (text) {
      var list = split(text, READ_CHARS);
      if (!list.length) { finish(0); return 0; }
      var left = run(list, list.map(function (t, i) { return Math.max(i === list.length - 1 ? READ_LAST_MS : READ_MIN_MS, t.length * READ_MS_PER_CHAR); }), 0);
      mood = "rest"; readUntil = Date.now() + left;
      capTimers.push(setTimeout(function () { finish(0); }, left));
      return left;
    },
    done: function (ms) { finish(ms == null ? LINGER_MS : ms); mood = "rest"; },
    view: function (group) { pin = group; pinUntil = Date.now() + PIN_MS; page = group; shown = 0; finish(0); at[group] = Math.max(0, at[group] - 1); },
    // 답을 잠깐 멈추고 듣는다. 자막은 그 자리에 둔다
    hold: function () { clearCap(); target = 0; mood = "hear"; },
    attend: function (on) { attending = on; if (!on && mood === "rest") target = 0; },
    level: function (v) { target = Math.max(0, Math.min(1, v)); },
    night: function (on) { body.classList.toggle("night", on); },
    reading: function () { return Date.now() < readUntil; }
  };
  fitUnit();
  window.addEventListener("resize", function () { fitUnit(); if (page && !talking) { titleBox.replaceChildren(); draw(); } });
  requestAnimationFrame(breathe);
})();

// 현황판 자료를 받아 화면에 넘긴다
(function () {
  var q = new URLSearchParams(location.search);
  if (q.get("k")) { localStorage.setItem("voiceBoardKey", q.get("k")); history.replaceState(null, "", location.pathname); }
  var key = localStorage.getItem("voiceBoardKey") || "";
  var STALE_MS = 120000;
  var lastOk = 0, failed = "";
  function showErr() {
    var old = lastOk && Date.now() - lastOk > STALE_MS;
    document.getElementById("err").textContent = failed && (old || !lastOk) ? failed : "";
  }
  function load() {
    fetch("/voice/board.json", { headers: { Authorization: "Bearer " + key }, cache: "no-store" })
      .then(function (r) {
        if (r.status === 401) throw new Error("열쇠가 맞지 않아요. 처음 받은 주소로 다시 열어 주세요");
        if (!r.ok) throw new Error("현황을 읽지 못했어요 (" + r.status + ")");
        return r.json();
      })
      .then(function (d) {
        lastOk = Date.now(); failed = ""; showErr();
        window.boardStage.data(d.items, d.rotateMs);
        window.dispatchEvent(new CustomEvent("talkms", { detail: d.talkMs }));
      })
      .catch(function (e) { failed = e.name === "TypeError" ? "Mac Pro 에 연결되지 않아요" : e.message; showErr(); });
  }
  function wake() {
    if (navigator.wakeLock) navigator.wakeLock.request("screen").catch(function () {});
  }
  document.addEventListener("visibilitychange", function () {
    if (document.visibilityState === "visible") { wake(); load(); }
  });
  wake(); load();
  setInterval(load, 15000);
})();
`;
