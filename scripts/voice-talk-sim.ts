/**
 * 현황판에서 주고받는 흐름(이어 말하기·끼어들기·대화 모드·「그만」·화면 고정)을 아이패드 없이 확인한다. 말소리는 edge-tts 로 만들어 둔 16kHz 모노 WAV 를 쓴다.
 *   npx tsx scripts/voice-talk-sim.ts <소리 폴더> [시나리오 이름]...
 * 「TV:」로 시작하는 시나리오는 목소리를 가려야 맞는다. 사용자 말에 쓴 목소리를 등록해 둔 폴더(data/voice-print.json)에서 돌리고, 등록이 없으면 건너뛴다.
 * 폴더에 ask·more·cut·next·end·view·tv·wake(사용자 말, s_ 를 앞에 붙임)와 r16.wav(긴 답), s_short.wav(짧은 답)가 있어야 한다.
 */
import { existsSync, readFileSync } from "fs";
import { join } from "path";
import { RATE, runBoard, type Reply, type SimEvent } from "./lib/board-sim.js";
import { PRINT_PATH } from "../src/voice/voicePrint.js";

const [dir, ...only] = process.argv.slice(2);
const NOISE = 0.00004;
const ECHO_RMS = Number(process.env.ECHO) || 0.007; // 실기기에서 답을 읽는 동안 마이크에 들어온 크기
const VOICE_RMS = Number(process.env.VOICE) || 0.004;
const LONG_TEXT = "지금 진행 중인 일은 세 건이에요. 하나씩 말씀드릴게요.";
const SHORT_TEXT = "내일은 맑고 최고 기온은 오 도예요.";

const load = (name: string) => {
  const raw = readFileSync(join(dir, `${name}.wav`));
  const at = raw.indexOf("data") + 8;
  return Float32Array.from({ length: (raw.length - at) >> 1 }, (_, i) => raw.readInt16LE(at + i * 2) / 32768);
};
const rms = (x: Float32Array) => Math.sqrt(x.filter((v) => Math.abs(v) > 0.01).reduce((sum, v) => sum + v * v, 0) / x.filter((v) => Math.abs(v) > 0.01).length);
const long = load("r16");
const short = load("s_short");

interface Scene { seconds: number; say: [number, string, number?][]; reply: (text: string, count: number) => Reply | null; check: (e: SimEvent[]) => boolean; learned?: "right" | "wrong" | "slipped"; losesName?: boolean }
const longReply = (afterMs: number): Reply => ({ afterMs, text: LONG_TEXT, pcm: long });
const shortReply = (afterMs: number): Reply => ({ afterMs, text: SHORT_TEXT, pcm: short });
const asks = (e: SimEvent[]) => e.filter((x) => x.type.startsWith("ask"));
const kinds = (e: SimEvent[]) => asks(e).map((x) => x.type).join(",");
const has = (e: SimEvent[], type: string) => e.some((x) => x.type === type);

const SCENES: Record<string, Scene> = {
  혼자읽기: { seconds: 40, say: [[1, "ask"]], reply: () => longReply(3000), check: (e) => kinds(e) === "ask" && !has(e, "stop") },
  생각중이어말하기: { seconds: 30, say: [[1, "ask"], [9, "more"]], reply: (_, n) => (n === 1 ? longReply(12000) : shortReply(1500)), check: (e) => kinds(e) === "ask,ask+merge" && /결정/.test(asks(e)[1].text) },
  끼어들기: { seconds: 35, say: [[1, "ask"], [19, "cut"]], reply: (_, n) => (n === 1 ? longReply(2500) : shortReply(1500)), check: (e) => kinds(e) === "ask,ask+cutOff" && /날씨/.test(asks(e)[1].text) && has(e, "stop") },
  바로끼어들기: { seconds: 35, say: [[1, "ask"], [12, "cut"]], learned: "right", reply: (_, n) => (n === 1 ? longReply(2500) : shortReply(1500)), check: (e) => kinds(e) === "ask,ask+cutOff" && /날씨/.test(asks(e)[1].text) && has(e, "stop") },
  재생시각밀리고끼어들기: { seconds: 35, say: [[1, "ask"], [12, "cut"]], learned: "slipped", reply: (_, n) => (n === 1 ? longReply(2500) : shortReply(1500)), check: (e) => kinds(e) === "ask,ask+cutOff" && /날씨/.test(asks(e)[1].text) && has(e, "stop") },
  다시열고혼자읽기: { seconds: 40, say: [[1, "ask"]], learned: "right", reply: () => longReply(3000), check: (e) => kinds(e) === "ask" && !has(e, "stop") },
  재생시각밀리고혼자읽기: { seconds: 40, say: [[1, "ask"]], learned: "slipped", reply: () => longReply(3000), check: (e) => kinds(e) === "ask" && !has(e, "stop") },
  방이바뀌고혼자읽기: { seconds: 40, say: [[1, "ask"]], learned: "wrong", reply: () => longReply(3000), check: (e) => kinds(e) === "ask" && !has(e, "stop") },
  대화이어가기: { seconds: 40, say: [[1, "ask"], [17, "next"], [30, "end"]], reply: () => shortReply(1500), check: (e) => kinds(e) === "ask,ask" && /모[레래]/.test(asks(e)[1].text) },
  끝난뒤엔안듣기: { seconds: 40, say: [[1, "ask"], [17, "end"], [26, "next"]], reply: () => shortReply(1500), check: (e) => kinds(e) === "ask" },
  시간지나면안듣기: { seconds: 55, say: [[1, "ask"], [45, "next"]], reply: () => shortReply(1500), check: (e) => kinds(e) === "ask" },
  화면고정: { seconds: 40, say: [[1, "ask"], [17, "view"]], reply: () => shortReply(1500), check: (e) => kinds(e) === "ask" && has(e, "화면:view") },
  답중그만: { seconds: 35, say: [[1, "ask"], [22, "end"]], reply: () => longReply(2500), check: (e) => kinds(e) === "ask" && has(e, "stop") && e.filter((x) => x.type === "play").length === 1 },
  답중계속TV소리: { seconds: 75, say: [[1, "ask"], ...Array.from({ length: 15 }, (_, i): [number, string, number] => [14 + i * 4, "tv", 0.3])], reply: () => longReply(2500), check: (e) => kinds(e) === "ask" && e.filter((x) => x.type === "play").length <= 3 && has(e, "stop") },
  부르고쉬었다말하기: { seconds: 35, losesName: true, say: [[1, "wake"], [1.8, "rustle", 0.5], [10, "next"]], reply: () => shortReply(1500), check: (e) => kinds(e) === "ask" && /모[레래]/.test(asks(e)[0].text) },
  부르기만하고잡음: { seconds: 45, say: [[1, "wake"], ...Array.from({ length: 5 }, (_, i): [number, string, number] => [8 + i * 4, "tv", 0.25])], reply: () => null, check: (e) => kinds(e) === "" && has(e, "화면:done") },
  작은TV소리: { seconds: 40, say: [[1, "ask"], [17, "tv", 0.2]], reply: () => shortReply(1500), check: (e) => kinds(e) === "ask" },
  "TV:생각하는중": { seconds: 45, say: [[1, "ask"], [9, "tv"], [16, "tv"]], reply: () => shortReply(20000), check: (e) => kinds(e) === "ask" && !has(e, "stop") },
  "TV:생각중이어말하기": { seconds: 45, say: [[1, "ask"], [9, "tv"], [17, "more"]], reply: (_, n) => (n === 1 ? longReply(25000) : shortReply(1500)), check: (e) => kinds(e) === "ask,ask+merge" && /결정/.test(asks(e)[1].text) && !/서울|기온/.test(asks(e)[1].text) },
  "TV:답한뒤": { seconds: 45, say: [[1, "ask"], [17, "tv"], [24, "tv"]], reply: () => shortReply(1500), check: (e) => kinds(e) === "ask" },
  "TV:답한뒤섞여말하기": { seconds: 45, say: [[1, "ask"], [17, "tv"], [23.5, "next"]], reply: () => shortReply(1500), check: (e) => kinds(e) === "ask,ask" && /모[레래]/.test(asks(e)[1].text) && !/서울|기온/.test(asks(e)[1].text) },
  "TV:말끝에붙은소리": { seconds: 45, say: [[1, "ask"], [5.2, "tv"]], reply: () => shortReply(1500), check: (e) => kinds(e) === "ask" && !/서울|기온/.test(asks(e)[0].text) },
  "TV:부르기만함": { seconds: 45, say: [[1, "wake"], [6, "tv"]], reply: () => null, check: (e) => kinds(e) === "" && has(e, "화면:done") },
  "TV:답중끼어들기": { seconds: 60, learned: "right", say: [[1, "ask"], [13, "tv"], [20, "tv"], [27, "cut"]], reply: (_, n) => (n === 1 ? longReply(2500) : shortReply(1500)), check: (e) => /^ask,ask/.test(kinds(e)) && asks(e).length === 2 && /날씨/.test(asks(e)[1].text) && !/서울|기온/.test(asks(e)[1].text) },
};

const quiet = (seconds: number) => Float32Array.from({ length: seconds * RATE }, () => (Math.random() - 0.5) * 2 * NOISE);
const echoGain = ECHO_RMS / rms(long);

/** 지난번에 답을 한 번 끝까지 읽으며 배워 둔 기기 저장값. wrong 이면 방이 바뀐 것처럼 뒤집고, slipped 면 답을 틀 때 재생 시각이 2.7ms 밀린 것처럼 한다 */
async function learnedStorage(kind: "right" | "wrong" | "slipped"): Promise<Map<string, string>> {
  const storage = new Map<string, string>();
  const mic = quiet(35);
  addVoice(mic, 1, "ask");
  await runBoard({ mic, echoGain, reply: () => longReply(1000), storage });
  const filter = JSON.parse(storage.get("voiceEchoFilter") ?? "null") as number[] | null;
  if (!filter) throw new Error("배운 필터가 저장되지 않았다");
  if (kind === "wrong") storage.set("voiceEchoFilter", JSON.stringify(filter.map((v) => -v)));
  if (kind === "slipped") storage.set("voiceEchoDelay", String(Number(storage.get("voiceEchoDelay")) + 43));
  return storage;
}

/** 부스럭거리는 소리. 말이 아닌데도 조각이 끝나지 않고 길이로 끊기게 한다 */
function rustle(seconds: number): Float32Array {
  let seed = 7;
  const next = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  return Float32Array.from({ length: seconds * RATE }, (_, i) => (next() - 0.5) * (0.15 + 0.85 * Math.abs(Math.sin((i / RATE) * 9))));
}

function addVoice(mic: Float32Array, at: number, file: string, scale = 1): void {
  const x = file === "rustle" ? rustle(8) : load(`s_${file}`);
  const gain = (VOICE_RMS * scale) / rms(x);
  x.forEach((v, i) => { if (at * RATE + i < mic.length) mic[at * RATE + i] += v * gain; });
}

for (const [name, scene] of Object.entries(SCENES)) {
  if (only.length && !only.includes(name)) continue;
  if (name.startsWith("TV:") && !existsSync(PRINT_PATH)) { console.log(`--  ${name} (목소리 등록이 없어 건너뜀)`); continue; }
  const mic = quiet(scene.seconds);
  for (const [at, file, scale] of scene.say) addVoice(mic, at, file, scale);
  const storage = scene.learned ? await learnedStorage(scene.learned) : undefined;
  const { events, heard } = await runBoard({ mic, echoGain, reply: scene.reply, storage, losesName: scene.losesName });
  console.log(`${scene.check(events) ? "OK " : "BAD"} ${name}`);
  if (!scene.check(events) || process.env.VERBOSE) {
    console.log(events.map((e) => `    ${(e.at / 1000).toFixed(1)}s ${e.type} ${e.text}`).join("\n"), "\n    들음:", heard.join(" | "));
  }
}
process.exit(0);
