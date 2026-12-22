/**
 * 아이패드 현황판이 보낸 말소리 조각(16kHz 모노 WAV)을 Mac 의 위스퍼 서버로 받아 적고 「클로드」 부름을 가려낸다.
 * 아이패드 기본 받아쓰기는 멀리서 부르면 「클로드」를 놓쳐서, 받아 적기를 Mac 으로 옮겼다.
 * 위스퍼 서버는 pm2 의 whisper-stt (ecosystem.config.cjs) 가 127.0.0.1 에만 띄운다.
 */
import { chmodSync, mkdirSync, writeFileSync } from "fs";
import { resolve } from "path";

const STT_URL = process.env.VOICE_STT_URL ?? "http://127.0.0.1:3860/inference";
// 이 문장을 먼저 읽혀 두면 멀리서 뭉개진 「클로드」도 맞게 적는다 (없으면 클로즈·크로우드로 적힌다)
const STT_PROMPT = "AI 비서 클로드에게 말하는 음성 명령.";
const STT_TIMEOUT_MS = 20_000;
const WAV_HEADER_BYTES = 44;
const BYTES_PER_SECOND = 32_000; // 16kHz 16비트 모노
const MIN_SECONDS = 0.2;
const MAX_SECONDS = 50; // 이어 붙인 명령은 30초를 넘기면 끊고, 마지막 조각들이 더 붙을 수 있다
const HEARD_KEEP = 60;
const CLIP_KEEP = 30; // 부른 말이 어떻게 들렸는지 보려고 「클로드」가 든 조각만 몇 개 Mac 에 둔다 (돌려 쓴다)
const OTHER_TEXT_CHARS = 40; // 부르지 않은 말은 앞머리만 기억한다 (집 안 대화를 남기지 않으려고)
const REPORT_FIELDS = ["build", "state", "ctx", "mic", "rate", "floor", "peak", "sent", "heard", "error", "app", "mic_set", "played", "play_peak", "aec", "timing"];
const REPORT_TEXT_CHARS = 120;
const MIXED_BEFORE_CHARS = 8; // 「있잖아」「여보세요」 같은 짧은 앞말은 섞인 말로 보지 않는다
const CLIP_DIR = resolve(process.cwd(), "data", "voice-heard");

// 낱말로 떨어져 있을 때만 부름으로 본다 (클로즈업·클로드가 같은 말은 아니다)
const WAKE = /(?<![가-힣a-z])(클로드|클로즈|글로드|크로드|클로두|크로우드|claude)(야|아)?(?![가-힣a-z])/gi;
const EDGE_NOISE = /^[\s,.!?~]+|[\s,.~]+$/g;
// 조용하거나 잡음뿐일 때 위스퍼가 지어내는 말. 부름 없이 받는 이어 말하기에서만 거른다
const MADE_UP = /^(시청해 ?주셔서 감사합니다|구독과 좋아요.*|한글 ?자막.*|감사합니다|고맙습니다|네|예|어|음|아)[.!]?$/;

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
 * 명령은 부름 뒤에 온 말만이다. follow 는 직전에 「클로드」만 불러서 부름 없이도 명령으로 받는 경우다.
 */
export function parseWake(text: string, follow = false): WakeResult {
  // 위스퍼가 먼저 읽힌 안내 문장을 그대로 뱉을 때가 있다
  if (text.includes("에게 말하는 음성 명령")) return { wake: false, command: "" };
  let start = -1;
  let end = -1;
  for (const match of text.matchAll(WAKE)) {
    start = match.index;
    end = match.index + match[0].length;
    if (follow) break; // 이미 부른 뒤에 이어진 말이다. 중간에 또 불러도 앞말을 버리지 않는다
  }
  const strip = (part: string) => part.replace(WAKE, " ").replace(/\s+/g, " ").replace(EDGE_NOISE, "");
  if (end < 0) {
    const command = follow && !MADE_UP.test(text) ? text.replace(EDGE_NOISE, "") : "";
    return { wake: false, command: command.length >= 2 ? command : "" };
  }
  const command = strip(text.slice(end));
  // 부름 앞에 다른 말이 있으면 TV 나 옆 사람 말이 섞인 조각이다. 그때는 부름 뒤 첫 문장만 명령으로 받는다
  const mixed = text.slice(0, start).replace(EDGE_NOISE, "").length >= MIXED_BEFORE_CHARS;
  return { wake: true, command: mixed ? (command.match(/^.*?[.?!](?=\s|$)/)?.[0] ?? command) : command };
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
    const called = entry.wake || Boolean(entry.command);
    this.heard.push(called ? entry : { ...entry, text: entry.text.slice(0, OTHER_TEXT_CHARS) });
    if (this.heard.length > HEARD_KEEP) this.heard.shift();
    if (!called) return;
    console.log(`[voice] heard "${entry.text}" → "${entry.command}" (${entry.sttMs}ms)`);
    try {
      mkdirSync(CLIP_DIR, { recursive: true, mode: 0o700 });
      chmodSync(CLIP_DIR, 0o700);
      writeFileSync(resolve(CLIP_DIR, `${String(this.clipIndex).padStart(2, "0")}.wav`), wav, { mode: 0o600 });
      this.clipIndex = (this.clipIndex + 1) % CLIP_KEEP;
    } catch (err) {
      console.error("[voice] clip save failed:", err instanceof Error ? err.message : err);
    }
  }

  /** 아이패드 화면이 주기적으로 알려 주는 듣기 상태 (마이크가 살아 있는지 Mac 에서 볼 수 있게) */
  report(raw: Record<string, unknown>): void {
    // 화면이 보낸 값은 아는 칸만, 글자는 짧게 잘라 받는다 (로그에 그대로 찍힌다)
    const report: Record<string, unknown> = {};
    for (const field of REPORT_FIELDS) {
      const value = raw[field];
      if (typeof value === "number" || typeof value === "boolean") report[field] = value;
      else if (typeof value === "string") report[field] = value.replace(/\p{Cc}/gu, " ").slice(0, REPORT_TEXT_CHARS);
    }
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
