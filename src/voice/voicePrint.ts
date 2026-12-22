/**
 * 받아 적은 말이 등록해 둔 사용자 목소리인지 본다. TV·유튜브 소리가 명령으로 들어가지 않게 하려는 것이다.
 * 등록은 scripts/voice-enroll.ts 로 하고, 목소리 특징은 이 Mac 의 data/voice-print.json 에만 둔다.
 *
 * 문턱은 운영에서 들은 조각과 다른 사람 말 600개로 정했다 (2026-12-23).
 * - 사용자: 1초 0.36 이상, 1.5초 0.49 이상, 4초 0.66 이상 / 다른 사람: 최대 0.34, TV 합성음 0.2 이하
 */
import { readFileSync, statSync } from "fs";
import { resolve } from "path";

export const PRINT_PATH = resolve(process.cwd(), "data", "voice-print.json");
const PRINT_URL = process.env.VOICE_PRINT_URL ?? "http://127.0.0.1:3864/embed";
const TIMEOUT_MS = 2_000; // 늦으면 확인하지 않고 받는다
const EDGE_S = 0.1; // 받아 적은 시간은 말 앞뒤가 조금 잘려 있다
// 짧은 말은 같은 사람이어도 덜 닮게 나와서 문턱을 낮춘다 (0.75초 안쪽의 사용자 말은 문턱 0.15 에서 5~10% 를 놓치고, 0.35 면 27% 까지 놓친다)
const matchEase = (seconds: number) => (seconds < 0.75 ? 0.2 : seconds < 1 ? 0.12 : 0);
// 섞인 문장을 뺄 때는 더 조심한다. 1초가 안 되는 말은 빼지 않고, 1.5초까지는 확실히 다를 때만 뺀다
const DROP_MIN_S = 1;
const DROP_SURE_S = 1.5;
const DROP_EASE = 0.15;
const DEFAULT_MATCH = 0.35;
const MAX_SENTENCES = 20;

export interface VoiceMatchConfig {
  voice_match?: number;
}

export interface Sentence {
  text: string;
  start: number;
  end: number;
}

export interface VoiceVerdict {
  /** 등록 목소리와 가장 닮은 부분의 점수 (-1~1) */
  score: number;
  /** 사용자가 한 말이 들어 있다 */
  mine: boolean;
  /** 짧은 말이라고 봐주지 않아도 사용자 목소리다 */
  sure: boolean;
  /** 다른 목소리로 드러난 문장을 뺀 나머지 */
  kept: Sentence[];
}

export function normalize(v: number[]): number[] {
  const size = Math.hypot(...v);
  if (!(size > 0)) throw new Error("empty voice print");
  return v.map((x) => x / size);
}

export function similarity(a: number[], b: number[]): number {
  return a.reduce((sum, x, i) => sum + x * b[i], 0);
}

export async function embedVoice(wav: Buffer, spans: [number, number][]): Promise<number[][]> {
  const query = spans.map(([from, to]) => `${from.toFixed(2)}-${to.toFixed(2)}`).join(",");
  const res = await fetch(`${PRINT_URL}?spans=${query}`, { method: "POST", body: new Uint8Array(wav), signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!res.ok) throw new Error(`voice-print ${res.status}`);
  const { embeddings } = (await res.json()) as { embeddings: number[][] };
  return embeddings.map(normalize);
}

let enrolled: { mtime: number; print: number[] } | null = null;

/** 등록한 목소리. 다시 등록하면 봇을 다시 띄우지 않아도 바뀐다 */
function enrolledPrint(): number[] | null {
  try {
    const mtime = statSync(PRINT_PATH).mtimeMs;
    if (enrolled?.mtime !== mtime) enrolled = { mtime, print: normalize((JSON.parse(readFileSync(PRINT_PATH, "utf8")) as { print: number[] }).print) };
    return enrolled.print;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") console.error("[voice] voice print unreadable:", err instanceof Error ? err.message : err);
    return null;
  }
}

/** 점수만으로 가른다. whole 은 전체를 한 번에 본 점수, scores 는 문장마다의 점수다 */
export function judge(sentences: Sentence[], whole: number, scores: number[], match: number): VoiceVerdict {
  const seconds = (s: Sentence) => s.end - s.start;
  const total = sentences.reduce((sum, s) => sum + seconds(s), 0);
  const score = Math.max(whole, ...scores);
  // 짧은 말을 봐주는 것은 들은 말이 통째로 짧을 때뿐이다. 긴 TV 소리 속 짧은 토막 하나가 우연히 넘는 일이 없게
  const mine = score >= match || whole >= match - matchEase(total);
  // 내 말이 확실히 섞여 있을 때만 다른 목소리를 뺀다. 다 빠지면 가른 것이 틀린 것이니 그대로 둔다
  const isOther = (score: number, length: number) => length >= DROP_MIN_S && score < match - (length < DROP_SURE_S ? DROP_EASE : 0);
  const kept = mine ? sentences.filter((s, i) => !isOther(scores[i], seconds(s))) : sentences;
  return { score, mine, sure: score >= match, kept: kept.length ? kept : sentences };
}

/** 확인할 수 없으면 null. 그때는 목소리를 보지 않고 받는다 (사용자 말이 사라지는 것보다 낫다) */
export async function checkVoice(wav: Buffer, sentences: Sentence[], config: VoiceMatchConfig): Promise<VoiceVerdict | null> {
  const match = Number.isFinite(config.voice_match) ? (config.voice_match as number) : DEFAULT_MATCH;
  const print = match > 0 ? enrolledPrint() : null;
  if (!print || !sentences.length || sentences.length > MAX_SENTENCES) return null;
  try {
    const span = (from: number, to: number): [number, number] => [Math.max(0, from - EDGE_S), to + EDGE_S];
    const spans = [span(sentences[0].start, sentences[sentences.length - 1].end), ...sentences.map((s) => span(s.start, s.end))];
    const [whole, ...scores] = (await embedVoice(wav, sentences.length > 1 ? spans : spans.slice(0, 1))).map((v) => similarity(v, print));
    if (![whole, ...scores].every(Number.isFinite)) throw new Error("voice print does not fit the model (enroll again)");
    return judge(sentences, whole, sentences.length > 1 ? scores : [whole], match);
  } catch (err) {
    console.error("[voice] voice check failed:", err instanceof Error ? err.message : err);
    return null;
  }
}
