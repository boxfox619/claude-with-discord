/**
 * 아이패드 현황판이 보낸 말소리 조각(16kHz 모노 WAV)을 Mac 의 위스퍼 서버로 받아 적고 「클로드」 부름을 가려낸다.
 * 아이패드 기본 받아쓰기는 멀리서 부르면 「클로드」를 놓쳐서, 받아 적기를 Mac 으로 옮겼다.
 * 위스퍼 서버는 pm2 의 whisper-stt (ecosystem.config.cjs) 가 127.0.0.1 에만 띄운다.
 */
import { chmodSync, mkdirSync, writeFileSync } from "fs";
import { resolve } from "path";
import { checkVoice, type Sentence, type VoiceMatchConfig } from "./voicePrint.js";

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
const SENTENCE_GAP_S = 0.6; // 낱말 사이가 이만큼 비면 다른 말로 나눈다 (TV 와 사용자 말이 한 문장으로 적힐 때가 있다)
const CLOCK_SLACK_S = 0.5; // 받아 적은 토막과 그 안 낱말들의 길이가 이보다 다르면 사이에 빠진 침묵이 있다
const CLIP_DIR = resolve(process.cwd(), "data", "voice-heard");

// 낱말로 떨어져 있을 때만 부름으로 본다 (클로즈업·클로드가 같은 말은 아니다)
const WAKE = /(?<![가-힣a-z])(클로드|클로즈|글로드|크로드|클로두|크로우드|claude)(야|아)?(?![가-힣a-z])/gi;
const EDGE_NOISE = /^[\s,.!?~]+|[\s,.~]+$/g;
// 위스퍼가 먼저 읽힌 안내 문장을 그대로 또는 조금 바꿔 뱉을 때가 있다
const PROMPT_ECHO = /에게 말하는 음성 ?명령|클로드(?:에|에게|의|를|가)\s.{0,14}음성 ?명령[.]?$/;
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
  /** 등록한 목소리와 닮은 정도. 확인하지 않았으면 없다 */
  voice?: number;
  /** 등록한 사용자가 한 말이 확실하다 */
  mine?: boolean;
}

/**
 * no: 부름이 있어야 명령으로 받는다
 * yes: 부름 없이 들린 새 말도 받는다. 사용자 목소리일 때만이다
 * joined: 이미 받은 명령에 이어 붙인 소리다. 통째로 버리지 않고 다른 목소리 문장만 뺀다
 */
export type Follow = "no" | "yes" | "joined" | "called";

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
 * keepFirst 면 여러 번 불러도 첫 부름 뒤를 모두 명령으로 받는다.
 */
export function parseWake(text: string, follow = false, keepFirst = follow): WakeResult {
  if (PROMPT_ECHO.test(text)) return { wake: false, command: "" };
  let start = -1;
  let end = -1;
  for (const match of text.matchAll(WAKE)) {
    start = match.index;
    end = match.index + match[0].length;
    if (keepFirst) break; // 이미 부른 뒤에 이어진 말이다. 중간에 또 불러도 앞말을 버리지 않는다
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

interface WhisperBody {
  text?: string;
  error?: string;
  segments?: { start: number; end: number; words?: { word: string; start: number; end: number }[] }[];
}

/**
 * 받아 적은 낱말을 문장과 쉰 자리에서 나눈다. 어디서 어디까지인지 알아야 문장마다 목소리를 볼 수 있다.
 * 위스퍼는 토막(segment) 시각은 원래 소리대로, 낱말 시각은 침묵을 뺀 소리대로 준다. 그래서 토막마다 낱말 시각을 되돌린다
 */
export function splitSentences(segments: WhisperBody["segments"] = []): Sentence[] {
  const out: Sentence[] = [];
  for (const segment of segments) {
    if (!segment.words?.length) continue;
    const from = segment.words[0].start;
    const removed = segment.end - segment.start - (segment.words[segment.words.length - 1].end - from);
    // 토막 안에서 침묵이 빠졌으면 어느 낱말부터 밀렸는지 알 수 없다. 나누지 않고 토막을 통째로 본다
    if (Math.abs(removed) > CLOCK_SLACK_S) {
      out.push({ text: segment.words.map((w) => w.word).join(""), start: segment.start, end: segment.end });
      continue;
    }
    const words = segment.words.map((w) => ({ word: w.word, start: w.start - from + segment.start, end: w.end - from + segment.start }));
    let open = false;
    for (const { word, start, end } of words) {
      const last = out[out.length - 1];
      // 띄지 않은 조각은 앞 낱말의 일부라 사이가 비어 보여도 나누지 않는다
      if (open && (!word.startsWith(" ") || start - last.end < SENTENCE_GAP_S)) {
        last.text += word;
        last.end = Math.max(last.end, end);
      } else {
        out.push({ text: word, start, end });
      }
      open = !/[.?!]\s*$/.test(word);
    }
  }
  return out.map((s) => ({ ...s, text: cleanTranscript(s.text) })).filter((s) => /[\p{L}\p{N}]/u.test(s.text) && s.end > s.start);
}

async function transcribe(wav: Buffer): Promise<{ text: string; sentences: Sentence[] }> {
  const form = new FormData();
  form.append("file", new Blob([new Uint8Array(wav)], { type: "audio/wav" }), "heard.wav");
  form.append("language", "ko");
  form.append("response_format", "verbose_json");
  form.append("no_language_probabilities", "true"); // 쓰지 않는 언어 확률을 계산하느라 0.4초 늦어진다
  form.append("temperature", "0");
  form.append("prompt", STT_PROMPT);
  const res = await fetch(STT_URL, { method: "POST", body: form, signal: AbortSignal.timeout(STT_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`whisper ${res.status}`);
  const body = (await res.json()) as WhisperBody;
  if (typeof body.text !== "string") throw new Error(`whisper: ${body.error ?? "no text"}`);
  return { text: cleanTranscript(body.text), sentences: splitSentences(body.segments) };
}

/** 말소리 조각을 차례로 받아 적고, 최근에 들은 말과 아이패드 상태를 기억해 둔다 */
export class Hearing {
  private chain: Promise<unknown> = Promise.resolve();
  private waiting = 0;
  private readonly heard: Heard[] = [];
  private clipIndex = 0;
  private device: { at: number; report: Record<string, unknown> } | null = null;

  /** 설정은 들을 때마다 읽는다 (바꾸면 봇을 다시 띄우지 않아도 따라간다) */
  constructor(private readonly config: () => VoiceMatchConfig = () => ({})) {}

  /** 밀려 있으면 null (아이패드가 소음을 계속 보낼 때 줄이 끝없이 늘지 않게) */
  async hear(wav: Buffer, follow: Follow): Promise<Heard | null> {
    if (this.waiting >= 3) return null;
    this.waiting++;
    const run = this.chain.then(async () => {
      const startedAt = Date.now();
      const said = await transcribe(wav);
      const judged = await this.judge(wav, said, follow);
      const entry: Heard = {
        at: startedAt,
        seconds: Math.round(((wav.length - WAV_HEADER_BYTES) / BYTES_PER_SECOND) * 10) / 10,
        sttMs: Date.now() - startedAt,
        follow: follow !== "no",
        ...judged,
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

  /** 받아 적은 글에서 부름과 명령을 가르고, 명령이 될 말이면 사용자 목소리인지 본다 */
  private async judge(wav: Buffer, { text, sentences }: { text: string; sentences: Sentence[] }, follow: Follow): Promise<Pick<Heard, "text" | "wake" | "command" | "voice" | "mine">> {
    const parse = (said: string) => parseWake(said, follow !== "no", follow === "yes" || follow === "joined");
    const parsed = parse(text);
    if (!parsed.command) return { text, ...parsed };
    const verdict = await checkVoice(wav, sentences, this.config());
    if (!verdict) return { text, ...parsed };
    const voice = Math.round(verdict.score * 100) / 100;
    // 이름을 부른 말은 목소리로 막지 않는다 (목이 쉬었거나 다른 식구여도 부를 수 있게)
    if (!verdict.mine) return (follow === "yes" || follow === "called") && !parsed.wake ? { text, wake: false, command: "", voice, mine: false } : { text, ...parsed, voice, mine: false };
    const kept = verdict.kept.length < sentences.length ? cleanTranscript(verdict.kept.map((s) => s.text).join(" ")) : text;
    const again = parse(kept);
    // 부른 말까지 빠졌으면 잘못 뺀 것이다. 부른 말만 남았으면 「클로드」 뒤에 TV 소리가 붙은 것이라 명령 없이 부르기만 한 것으로 본다
    if (parsed.wake && !again.wake) return { text, ...parsed, voice, mine: verdict.sure };
    return { text: kept, ...again, voice, mine: verdict.sure };
  }

  private remember(entry: Heard, wav: Buffer): void {
    const called = entry.wake || Boolean(entry.command);
    this.heard.push(called ? entry : { ...entry, text: entry.text.slice(0, OTHER_TEXT_CHARS) });
    if (this.heard.length > HEARD_KEEP) this.heard.shift();
    if (!called) {
      if (entry.mine === false) console.log(`[voice] ignored another voice (${entry.voice})`);
      return;
    }
    console.log(`[voice] heard "${entry.text}" → "${entry.command}" (${entry.sttMs}ms${entry.voice === undefined ? "" : `, 목소리 ${entry.voice}`})`);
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
