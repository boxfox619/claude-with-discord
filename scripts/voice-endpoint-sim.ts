/**
 * 현황판 화면의 「말이 끝났는지」 판단을 아이패드 없이 확인한다. 화면 코드를 그대로 돌리고 소리 파일을 마이크 대신 넣는다.
 *   npx tsx scripts/voice-endpoint-sim.ts <16kHz 모노 WAV>...
 * 받아 적기는 이 Mac 의 위스퍼 서버(whisper-stt)를 쓴다. 시계는 가짜라 소리 길이만큼 기다리지 않는다.
 * 파일마다 보낸 명령과, 마지막 말소리(끝 무음 TAIL 초 앞)부터 보내기까지 걸린 시간을 JSON 한 줄로 찍는다.
 */
import { readFileSync } from "fs";
import { basename } from "path";
import vm from "vm";
import { Hearing } from "../src/voice/hear.js";
import { WORK_BOARD_HTML } from "../src/voice/workBoardPage.js";

const RATE = 16000;
const FRAME = 1365; // 아이패드의 4096 표본(48kHz)과 같은 길이
const TAIL_MS = (Number(process.env.TAIL) || 6) * 1000;
const SCALE = Number(process.env.SCALE) || 0.03; // 아이패드 마이크는 소리가 아주 작게 들어온다

const script = WORK_BOARD_HTML.slice(WORK_BOARD_HTML.indexOf("// 늘 듣기:"), WORK_BOARD_HTML.indexOf("// 외출 모드: 서버가"));

async function simulate(file: string): Promise<void> {
  const raw = readFileSync(file);
  const pcm = new Int16Array(raw.buffer.slice(raw.byteOffset + 44, raw.byteOffset + raw.length - ((raw.length - 44) % 2)));
  const lengthMs = (pcm.length / RATE) * 1000;
  let now = 1_000_000;
  let nextId = 1;
  const startedAt = now;
  const timers = new Map<number, { at: number; run: () => void }>();
  const asks: { at: number; text: string }[] = [];
  const heard: string[] = [];
  const hearing = new Hearing();
  let onAudio: ((e: unknown) => void) | null = null;
  const later = (run: () => void, ms = 0) => (timers.set(nextId, { at: now + ms, run }), nextId++);
  const element = { dataset: {}, style: {}, textContent: "", addEventListener() {}, querySelector: () => ({ textContent: "" }) };
  const node = () => ({
    connect() {}, disconnect() {}, start() {}, stop() {}, frequency: {},
    gain: { value: 0, setValueAtTime() {}, exponentialRampToValueAtTime() {} },
    set onaudioprocess(fn: (e: unknown) => void) { onAudio = fn; },
  });
  class FakeDate extends Date { static now() { return now; } }
  class AudioContext {
    state = "running"; sampleRate = RATE; currentTime = 0;
    resume() { return Promise.resolve(); }
    createMediaStreamSource() { return node(); }
    createScriptProcessor() { return node(); }
    createGain() { return node(); }
    createOscillator() { return node(); }
  }
  let inFlight: Promise<void> | null = null;
  const fakeFetch = (url: string, init: { body: ArrayBuffer | string }) => {
    if (url.startsWith("/voice/board/hear")) {
      return new Promise((ok) => {
        const wav = Buffer.from(init.body as ArrayBuffer);
        const began = Date.now();
        inFlight = hearing.hear(wav, url.includes("follow=1")).then((h) => {
          if (h) heard.push(`${h.seconds}s ${h.text}`);
          const hold = url.includes("cut=1") && h?.wake; // 예전 화면과 비교할 때만 쓰인다
          const body = { heard: h?.text, wake: h?.wake, command: hold ? "" : h?.command, hold };
          later(() => ok({ ok: true, status: 200, json: () => Promise.resolve(body) }), Date.now() - began + 50);
        });
      });
    }
    if (url.startsWith("/voice/board/ask")) asks.push({ at: now - startedAt, text: JSON.parse(init.body as string).text });
    return new Promise(() => {});
  };
  const track = { readyState: "live", stop() {} };
  const context = {
    window: { AudioContext, addEventListener() {}, dispatchEvent() {} }, CustomEvent,
    document: { getElementById: () => element, addEventListener() {}, visibilityState: "visible" },
    localStorage: { getItem: () => "key" }, sessionStorage: { getItem: () => null, setItem() {} },
    navigator: { mediaDevices: { getUserMedia: () => Promise.resolve({ getAudioTracks: () => [track], getTracks: () => [track] }) } },
    Date: FakeDate, setTimeout: later, clearTimeout: (id: number) => timers.delete(id), setInterval() {},
    fetch: fakeFetch, AbortController, console,
  };
  const settleMicrotasks = () => new Promise((ok) => setImmediate(ok));
  vm.runInNewContext(script, context);
  await settleMicrotasks();
  for (let at = 0; at + FRAME <= pcm.length; at += FRAME) {
    now = startedAt + ((at + FRAME) / RATE) * 1000;
    for (const [id, timer] of [...timers]) {
      if (timer.at > now) continue;
      timers.delete(id);
      timer.run();
      await settleMicrotasks();
    }
    const x = Float32Array.from(pcm.subarray(at, at + FRAME), (v) => (v / 32768) * SCALE);
    onAudio!({ inputBuffer: { getChannelData: () => x } });
    if (inFlight) { await inFlight; inFlight = null; }
    await settleMicrotasks();
  }
  const last = asks[asks.length - 1];
  console.log(JSON.stringify({
    file: basename(file), asks: asks.map((a) => a.text),
    delay: last ? Math.round(last.at - (lengthMs - TAIL_MS)) : null, heard: process.env.HEARD ? heard : undefined,
  }));
}

for (const file of process.argv.slice(2)) await simulate(file);
process.exit(0);
