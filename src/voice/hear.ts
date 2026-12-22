/**
 * 아이패드 현황판이 보낸 말소리 조각(16kHz 모노 WAV)을 Mac 의 위스퍼 서버로 받아 적고 「클로드」 부름을 가려낸다.
 * 아이패드 기본 받아쓰기는 멀리서 부르면 「클로드」를 놓쳐서, 받아 적기를 Mac 으로 옮겼다.
 * 위스퍼 서버는 pm2 의 whisper-stt (ecosystem.config.cjs) 가 127.0.0.1 에만 띄운다.
 */
import { mkdirSync, writeFileSync } from "fs";
import { resolve } from "path";

const STT_URL = process.env.VOICE_STT_URL ?? "http://127.0.0.1:3860/inference";
// 이 문장을 먼저 읽혀 두면 멀리서 뭉개진 「클로드」도 맞게 적는다 (없으면 클로즈·크로우드로 적힌다)
const STT_PROMPT = "AI 비서 클로드에게 말하는 음성 명령.";
const STT_TIMEOUT_MS = 20_000;
const WAV_HEADER_BYTES = 44;
const BYTES_PER_SECOND = 32_000; // 16kHz 16비트 모노
const MIN_SECONDS = 0.2;
const MAX_SECONDS = 20;
const HEARD_KEEP = 60;
const CLIP_KEEP = 30; // 잘못 들은 원인을 찾으려고 마지막 조각 몇 개만 Mac 에 둔다 (돌려 쓴다)
const CLIP_DIR = resolve(process.cwd(), "data", "voice-heard");

const WAKE = /(클로드|클로즈|글로드|크로드|클로두|크로우드|claude)(야|아)?/gi;
const EDGE_NOISE = /^[\s,.!?~]+|[\s,.~]+$/g;
// 조용하거나 잡음뿐일 때 위스퍼가 지어내는 말. 부름 없이 받는 이어 말하기에서만 거른다
const MADE_UP = /음성 명령|시청해|구독|자막|감사합니다\.?$|^(네|예|어|음|아)\.?$/;

export interface Heard {
  at: number;
  seconds: number;
  sttMs: number;
  text: string;
  wake: boolean;
  command: string;
  follow: boolean;
}

export interface WakeResult {
  wake: boolean;
  command: string;
}

/** 소리 설명([음악] 등)을 빼고 글자만 남긴다 */
export function cleanTranscript(raw: string): string {
  return raw
    .replace(/\[[^\]]*\]|\([^)]*\)|[♪♫*]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * 받아 적은 글에서 부름과 명령을 가른다.
 * follow 는 직전에 「클로드」만 불렀거나 비서가 되물은 뒤라 부름 없이도 명령으로 받는 경우다.
 */
export function parseWake(text: string, follow = false): WakeResult {
  // 위스퍼가 먼저 읽힌 안내 문장을 그대로 뱉을 때가 있다
  if (text.includes("음성 명령")) return { wake: false, command: "" };
  let start = -1;
  let end = -1;
  for (const match of text.matchAll(WAKE)) {
    start = match.index;
    end = match.index + match[0].length;
  }
  const strip = (part: string) => part.replace(WAKE, " ").replace(/\s+/g, " ").replace(EDGE_NOISE, "");
  if (end < 0) {
    const command = follow && !MADE_UP.test(text) ? text.replace(EDGE_NOISE, "") : "";
    return { wake: false, command: command.length >= 2 ? command : "" };
  }
  const after = strip(text.slice(end));
  return { wake: true, command: after || strip(text.slice(0, start)) };
}

export function isUsableWav(wav: Buffer): boolean {
  const seconds = (wav.length - WAV_HEADER_BYTES) / BYTES_PER_SECOND;
  return (
    wav.length > WAV_HEADER_BYTES &&
    wav.toString("latin1", 0, 4) === "RIFF" &&
    wav.toString("latin1", 8, 12) === "WAVE" &&
    seconds >= MIN_SECONDS &&
    seconds <= MAX_SECONDS
  );
}

async function transcribe(wav: Buffer): Promise<string> {
  const form = new FormData();
  form.append("file", new Blob([new Uint8Array(wav)], { type: "audio/wav" }), "heard.wav");
  form.append("language", "ko");
  form.append("response_format", "json");
  form.append("temperature", "0");
  form.append("prompt", STT_PROMPT);
  const res = await fetch(STT_URL, { method: "POST", body: form, signal: AbortSignal.timeout(STT_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`whisper ${res.status}`);
  const body = (await res.json()) as { text?: string; error?: string };
  if (typeof body.text !== "string") throw new Error(`whisper: ${body.error ?? "no text"}`);
  return cleanTranscript(body.text);
}

/** 말소리 조각을 차례로 받아 적고, 최근에 들은 말과 아이패드 상태를 기억해 둔다 */
export class Hearing {
  private chain: Promise<unknown> = Promise.resolve();
  private waiting = 0;
  private readonly heard: Heard[] = [];
  private clipIndex = 0;
  private device: { at: number; report: Record<string, unknown> } | null = null;

  /** 밀려 있으면 null (아이패드가 소음을 계속 보낼 때 줄이 끝없이 늘지 않게) */
  async hear(wav: Buffer, follow: boolean): Promise<Heard | null> {
    if (this.waiting >= 3) return null;
    this.waiting++;
    const run = this.chain.then(async () => {
      const startedAt = Date.now();
      const text = await transcribe(wav);
      const entry: Heard = {
        at: startedAt,
        seconds: Math.round(((wav.length - WAV_HEADER_BYTES) / BYTES_PER_SECOND) * 10) / 10,
        sttMs: Date.now() - startedAt,
        text,
        follow,
        ...parseWake(text, follow),
      };
      this.remember(entry, wav);
      return entry;
    });
    this.chain = run.catch(() => undefined);
    try {
      return await run;
    } finally {
      this.waiting--;
    }
  }

  private remember(entry: Heard, wav: Buffer): void {
    this.heard.push(entry);
    if (this.heard.length > HEARD_KEEP) this.heard.shift();
    if (entry.wake || entry.command) console.log(`[voice] heard "${entry.text}" → "${entry.command}" (${entry.sttMs}ms)`);
    try {
      mkdirSync(CLIP_DIR, { recursive: true });
      writeFileSync(resolve(CLIP_DIR, `${String(this.clipIndex).padStart(2, "0")}.wav`), wav);
      this.clipIndex = (this.clipIndex + 1) % CLIP_KEEP;
    } catch (err) {
      console.error("[voice] clip save failed:", err instanceof Error ? err.message : err);
    }
  }

  /** 아이패드 화면이 주기적으로 알려 주는 듣기 상태 (마이크가 살아 있는지 Mac 에서 볼 수 있게) */
  report(report: Record<string, unknown>): void {
    const before = this.device?.report;
    if (!before || before.state !== report.state || before.ctx !== report.ctx || before.error !== report.error) {
      console.log(`[voice] iPad ${String(report.state)} (소리 ${String(report.ctx)}, 마이크 ${String(report.mic)}) ${String(report.error ?? "")}`);
    }
    this.device = { at: Date.now(), report };
  }

  snapshot(): { device: { at: number; report: Record<string, unknown> } | null; heard: Heard[] } {
    return { device: this.device, heard: this.heard.slice(-30) };
  }
}
