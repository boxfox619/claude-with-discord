/**
 * 현황판 화면의 듣기 코드를 아이패드 없이 그대로 돌린다. 소리를 마이크 대신 넣고, 읽어 주는 답은 스피커를 거쳐 마이크로 되돌린다.
 * 받아 적기는 이 Mac 의 위스퍼 서버(whisper-stt)를 쓴다. 시계는 가짜라 소리 길이만큼 기다리지 않는다.
 */
import vm from "vm";
import { Hearing, parseWake } from "../../src/voice/hear.js";
import { isEndCommand, parseViewCommand } from "../../src/voice/boardCommands.js";
import { ECHO_SCRIPT } from "../../src/voice/board/echoScript.js";
import { LISTEN_SCRIPT } from "../../src/voice/board/listenScript.js";

export const RATE = 16000;
const FRAME = 1365; // 아이패드의 4096 표본(48kHz)과 같은 길이
const HEAR_MS = 700; // 운영에서 조각 하나를 받아 적는 데 걸린 시간(0.5~1.8초). 실제로 걸린 시간을 쓰면 이 Mac 이 바쁠 때 결과가 흔들린다
const ECHO_DELAY = 0.09 * RATE;

export interface Reply { afterMs: number; text: string; pcm: Float32Array | null }
export interface SimEvent { at: number; type: string; text: string }
export interface SimOptions { mic: Float32Array; echoGain?: number; reply?: (text: string, count: number) => Reply | null; storage?: Map<string, string>; /** 두 번째 조각부터 위스퍼가 「클로드」를 놓친 것으로 한다 */ losesName?: boolean }
type Fetched = { ok: boolean; status: number; headers: { get(name: string): string | null }; json(): Promise<unknown>; blob(): Promise<unknown> };

export async function runBoard({ mic, echoGain = 0, reply, storage = new Map(), losesName = false }: SimOptions): Promise<{ events: SimEvent[]; heard: string[] }> {
  const startedAt = 1_000_000;
  let now = startedAt;
  let nextId = 1;
  let onAudio: ((e: unknown) => void) | null = null;
  let inFlight: Promise<void> | null = null;
  const timers = new Map<number, { at: number; run: () => void }>();
  const events: SimEvent[] = [];
  const heard: string[] = [];
  const hearing = new Hearing();
  const ref = new Float32Array(mic.length + RATE);
  const note = (type: string, text = "") => events.push({ at: now - startedAt, type, text });
  const later = (run: () => void, ms = 0) => (timers.set(nextId, { at: now + ms, run }), nextId++);
  const element = { dataset: {}, style: {}, textContent: "", addEventListener() {} };
  const node = () => ({
    connect() {}, disconnect() {}, start() {}, stop() {}, frequency: {},
    gain: { value: 0, setValueAtTime() {}, exponentialRampToValueAtTime() {} },
    set onaudioprocess(fn: (e: unknown) => void) { onAudio = fn; },
  });
  const speaker = () => {
    let timer = 0, ended = false;
    const self = {
      buffer: null as null | { pcm: Float32Array }, onended: null as null | (() => void), connect() {},
      start(_: number, from: number) {
        const pcm = self.buffer!.pcm.subarray(Math.round(from * RATE));
        const at = Math.round(((now - startedAt) / 1000) * RATE);
        ref.fill(0, at);
        ref.set(pcm.subarray(0, Math.max(0, ref.length - at)), at);
        note("play", from.toFixed(1));
        timer = later(() => { ended = true; self.onended?.(); }, (pcm.length / RATE) * 1000);
      },
      stop() { if (ended) return; timers.delete(timer); ref.fill(0, Math.round(((now - startedAt) / 1000) * RATE)); note("stop"); },
    };
    return self;
  };
  class FakeDate extends Date { static now() { return now; } }
  class AudioContext {
    state = "running"; sampleRate = RATE; destination = {};
    get currentTime() { return (now - startedAt) / 1000; }
    resume() { return Promise.resolve(); }
    createMediaStreamSource() { return node(); }
    createScriptProcessor() { return node(); }
    createChannelMerger() { return node(); }
    createDynamicsCompressor() { return node(); }
    createGain() { return node(); }
    createOscillator() { return node(); }
    createBufferSource() { return speaker(); }
    decodeAudioData(buf: { pcm: Float32Array }, ok: (d: unknown) => void) { ok({ pcm: buf.pcm, duration: buf.pcm.length / RATE }); }
  }
  const answer = (body: unknown, headers: Record<string, string> = {}, pcm?: Float32Array): Fetched => ({
    ok: true, status: 200, headers: { get: (name) => headers[name] ?? null }, json: () => Promise.resolve(body),
    blob: () => Promise.resolve({ arrayBuffer: () => Promise.resolve({ pcm }) }),
  });
  let asked = 0;
  const fakeFetch = (url: string, init: { body: ArrayBuffer | string; signal?: AbortSignal }) => {
    if (url.startsWith("/voice/board/hear")) {
      return new Promise((ok) => {
        inFlight = hearing.hear(Buffer.from(init.body as ArrayBuffer), url.includes("follow=1") ? "yes" : url.includes("follow=2") ? "joined" : url.includes("follow=3") ? "called" : "no").then((h) => {
          if (h && losesName && heard.length) {
            const text = h.text.replace(/클로드[야아]?[.,!?]?/g, "").trim();
            Object.assign(h, { text, ...parseWake(text, h.follow) });
          }
          if (h) heard.push(`${h.seconds}s ${h.text}`);
          const body = {
            heard: h?.text, wake: h?.wake, command: h?.command, mine: h?.mine === true,
            end: h ? isEndCommand(h.command || (h.follow ? h.text : "")) : false, view: h ? parseViewCommand(h.command) : null,
          };
          later(() => ok(answer(body)), HEAR_MS);
        });
      });
    }
    if (url.startsWith("/voice/board/ask")) {
      const body = JSON.parse(init.body as string) as { text: string; merge: boolean; cutOff: boolean };
      note(body.merge ? "ask+merge" : body.cutOff ? "ask+cutOff" : "ask", body.text);
      const r = reply?.(body.text, ++asked);
      if (!r) return new Promise(() => {});
      return new Promise((ok, fail) => {
        init.signal?.addEventListener("abort", () => fail(new Error("aborted")));
        later(() => ok(r.pcm
          ? answer(null, { "Content-Type": "audio/mpeg", "X-Reply-Text": encodeURIComponent(r.text) }, r.pcm)
          : answer({ reply: r.text, quiet: true }, { "Content-Type": "application/json" })), r.afterMs);
      });
    }
    if (url.startsWith("/voice/board/cancel")) note("cancel");
    return new Promise(() => {});
  };
  const stage = new Proxy({}, {
    get: (_, name: string) => (text?: unknown) => {
      if (["think", "listen", "say", "read", "done", "view", "hold"].includes(name)) note(`화면:${name}`, typeof text === "string" ? text : "");
      return name === "read" ? 3000 : false;
    },
  });
  const track = { readyState: "live", stop() {} };
  const window = { AudioContext, boardStage: stage, addEventListener() {}, dispatchEvent() {} };
  const context = {
    window, CustomEvent: class {}, document: { getElementById: () => element, addEventListener() {}, visibilityState: "visible" },
    localStorage: { getItem: (k: string) => (k === "voiceTalkKey" ? "key" : storage.get(k) ?? null), setItem: (k: string, v: string) => storage.set(k, v), removeItem: (k: string) => storage.delete(k) }, sessionStorage: { getItem: () => null, setItem() {} },
    navigator: { mediaDevices: { getUserMedia: () => Promise.resolve({ getAudioTracks: () => [track], getTracks: () => [track] }) } },
    Date: FakeDate, setTimeout: later, clearTimeout: (id: number) => timers.delete(id), setInterval() {},
    fetch: fakeFetch, AbortController, console,
  };
  const settle = () => new Promise((ok) => setImmediate(ok));
  vm.runInNewContext(ECHO_SCRIPT + LISTEN_SCRIPT, context);
  await settle();
  for (let at = 0; at + FRAME <= mic.length; at += FRAME) {
    now = startedAt + ((at + FRAME) / RATE) * 1000;
    for (const [id, timer] of [...timers]) {
      if (timer.at > now || !timers.has(id)) continue;
      timers.delete(id);
      timer.run();
      await settle();
    }
    const x = mic.slice(at, at + FRAME);
    if (echoGain) for (let i = 0; i < FRAME; i++) x[i] += echoGain * (ref[at + i - ECHO_DELAY] || 0) + echoGain * 0.25 * (ref[at + i - ECHO_DELAY - 400] || 0);
    const back = ref.slice(at, at + FRAME);
    onAudio!({ inputBuffer: { numberOfChannels: 2, getChannelData: (c: number) => (c ? back : x) } });
    if (inFlight) { await inFlight; inFlight = null; }
    await settle();
  }
  return { events, heard };
}
