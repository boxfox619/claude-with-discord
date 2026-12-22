/**
 * 답을 읽는 중에 끼어든 말을 가려내는지(echoScript.ts) 아이패드 없이 확인한다.
 *   npx tsx scripts/voice-echo-sim.ts <답 48kHz 모노 WAV> <사용자 말 48kHz 모노 WAV>
 * 답 소리에 늦음·방 울림·스피커 찌그러짐을 입혀 마이크 소리를 만들고, 사용자 말을 여러 크기로 얹는다.
 * 답만 있을 때 말로 잘못 본 조각 수(false)와, 끼어든 뒤 말로 보기까지 걸린 시간(caughtMs)을 찍는다.
 */
import { readFileSync } from "fs";
import { ECHO_SCRIPT } from "../src/voice/board/echoScript.js";

const RATE = 48000;
const FRAME = 4096;
const FRAME_MS = (FRAME / RATE) * 1000;
const FLOOR = 0.00004; // 아이패드에서 실측한 조용할 때 마이크 크기
const ECHO_RMS = 0.006; // 아이패드에서 실측한 답 읽는 동안의 마이크 크기
const CATCH_MS = 250; // 화면이 답을 멈추는 데 필요한 말 길이
const REVERB = Number(process.env.REVERB) || 0.08; // 스피커와 마이크가 붙어 있어 바로 들어오는 소리가 울림보다 크다
const DRIVE = Number(process.env.DRIVE) || 0.6; // 스피커가 큰 소리에서 찌그러지는 정도
const DELAYS = (process.env.DELAYS || "40,120,260").split(",").map(Number);
const ROUNDS = 2; // 같은 답을 이어 들려준다 (첫 번째에서 배운다)

type Heard = { pcm: Float32Array; level: number; voiced: boolean; echo: number };
type Echo = { feed(mic: Float32Array, ref: Float32Array, floor: number): Heard; stats(): string };
const createEcho = new Function(`${ECHO_SCRIPT}; return createEcho;`)() as (opts: { rate: number; delay: number }) => Echo;

function read(file: string): Float32Array {
  const raw = readFileSync(file);
  const at = raw.indexOf("data") + 8;
  return Float32Array.from({ length: (raw.length - at) >> 1 }, (_, i) => raw.readInt16LE(at + i * 2) / 32768);
}
const rms = (x: Float32Array) => Math.sqrt(x.reduce((s, v) => s + v * v, 0) / x.length);
const scale = (x: Float32Array, k: number) => x.map((v) => v * k);
let seed = 7;
const noise = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 1073741824) - 1;

/** 스피커에서 나가 방을 돌아 마이크로 들어온 소리 */
function room(x: Float32Array, delayMs: number, reverbMs: number): Float32Array {
  const taps: [number, number][] = [[0, 1]];
  for (let i = 0; i < 160; i++) {
    const at = Math.abs(noise()) * reverbMs;
    taps.push([Math.round((at / 1000) * RATE), noise() * REVERB * Math.exp((-6.9 * at) / reverbMs)]);
  }
  const lag = Math.round((delayMs / 1000) * RATE);
  const out = new Float32Array(x.length);
  for (const [t, g] of taps) for (let i = lag + t; i < x.length; i++) out[i] += g * Math.tanh(x[i - lag - t] * DRIVE);
  return scale(out, ECHO_RMS / rms(out));
}

const once = read(process.argv[2]);
const user = read(process.argv[3]);
const ref = new Float32Array(once.length * ROUNDS);
for (let i = 0; i < ROUNDS; i++) ref.set(once, once.length * i);

for (const delayMs of DELAYS) {
  const back = room(ref, delayMs, 300);
  for (const db of [null, -6, -12, -18]) {
    const mic = back.map((v) => v + noise() * FLOOR * 1.7);
    const at = Math.round(once.length + 3.3 * RATE);
    if (db !== null) scale(user, (ECHO_RMS * 10 ** (db / 20)) / rms(user)).forEach((v, i) => { if (at + i < mic.length) mic[at + i] += v; });
    const echo = createEcho({ rate: RATE, delay: 0 });
    const startedAt = performance.now();
    let wrong = 0, run = 0, caught: number | null = null, left = 0, frames = 0;
    for (let i = 0; i + FRAME <= mic.length; i += FRAME) {
      const h = echo.feed(mic.subarray(i, i + FRAME), ref.subarray(i, i + FRAME), FLOOR);
      const talking = db !== null && i + FRAME > at && i < at + user.length;
      if (h.voiced && !talking) wrong++;
      if (talking) { run = h.voiced ? run + FRAME_MS : Math.max(0, run - FRAME_MS / 2); if (run >= CATCH_MS && caught === null) caught = Math.round(((i + FRAME - at) / RATE) * 1000); }
      if (!talking && i > once.length) { left += h.level; frames++; }
    }
    console.log(JSON.stringify({ delayMs, userDb: db, false: wrong, caughtMs: caught, left: +(left / frames).toFixed(6), stats: echo.stats(), cpu: +((performance.now() - startedAt) / (mic.length / RATE * 1000)).toFixed(3) }));
  }
}
