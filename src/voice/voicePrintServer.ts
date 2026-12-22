/**
 * 말소리에서 목소리 특징(192개 숫자)을 뽑아 주는 작은 서버. pm2 의 voice-print (ecosystem.config.cjs) 가 이 Mac 안에서만 띄운다.
 * 모델이 메모리를 300~400MB 써서 봇과 따로 돌린다. 누구 목소리인지는 여기서 정하지 않는다 (voicePrint.ts).
 *   POST /embed?spans=0.2-4.5,5.8-11   본문은 16kHz 16비트 모노 WAV → {"embeddings": [[…], …]}
 */
import { createServer } from "http";
import { createRequire } from "module";

interface Stream { acceptWaveform(wave: { sampleRate: number; samples: Float32Array }): void; inputFinished(): void }
interface Extractor { createStream(): Stream; compute(stream: Stream): Float32Array }
// 타입 정의가 없는 꾸러미라 쓰는 만큼만 적어 둔다
const { SpeakerEmbeddingExtractor } = createRequire(import.meta.url)("sherpa-onnx-node") as {
  SpeakerEmbeddingExtractor: new (config: { model: string; numThreads: number }) => Extractor;
};

const PORT = Number(process.env.VOICE_PRINT_PORT) || 3864;
const MODEL = process.env.VOICE_PRINT_MODEL ?? "/Users/boxfox/models/voiceprint/campplus-zh-en-16k.onnx";
const RATE = 16_000;
const WAV_HEADER_BYTES = 44;
const MAX_BODY = 4 * 1024 * 1024;
const MAX_SPANS = 24;
const MIN_SAMPLES = RATE * 0.3; // 이보다 짧으면 앞뒤 소리를 더 넣어 늘린다

const extractor = new SpeakerEmbeddingExtractor({ model: MODEL, numThreads: 2 });

function embed(samples: Float32Array): number[] {
  const stream = extractor.createStream();
  stream.acceptWaveform({ sampleRate: RATE, samples });
  stream.inputFinished();
  return Array.from(extractor.compute(stream));
}

function cut(wav: Buffer, from: number, to: number): Float32Array {
  const total = Math.floor((wav.length - WAV_HEADER_BYTES) / 2);
  let start = Math.max(0, Math.floor(from * RATE));
  let end = Math.min(total, Math.ceil(to * RATE));
  if (end - start < MIN_SAMPLES) {
    const middle = Math.min(Math.max((start + end) / 2, MIN_SAMPLES / 2), total - MIN_SAMPLES / 2);
    start = Math.max(0, Math.floor(middle - MIN_SAMPLES / 2));
    end = Math.min(total, start + MIN_SAMPLES);
  }
  return Float32Array.from({ length: Math.max(0, end - start) }, (_, i) => wav.readInt16LE(WAV_HEADER_BYTES + (start + i) * 2) / 32768);
}

function parseSpans(raw: string | null): [number, number][] {
  const spans = (raw ?? "").split(",").filter(Boolean).map((part) => part.split("-").map(Number) as [number, number]);
  const valid = spans.every(([from, to]) => Number.isFinite(from) && Number.isFinite(to) && to > from);
  if (!spans.length || spans.length > MAX_SPANS || !valid) throw new Error("bad spans");
  return spans;
}

createServer((req, res) => {
  const send = (status: number, body: unknown) => res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body));
  const url = new URL(req.url ?? "/", "http://localhost");
  if (req.method !== "POST" || url.pathname !== "/embed") return void send(404, { error: "not found" });
  const chunks: Buffer[] = [];
  let size = 0;
  req.on("data", (chunk: Buffer) => {
    size += chunk.length;
    if (size > MAX_BODY) req.destroy();
    else chunks.push(chunk);
  });
  req.on("end", () => {
    try {
      const wav = Buffer.concat(chunks);
      if (wav.length < WAV_HEADER_BYTES + MIN_SAMPLES * 2 || wav.toString("latin1", 0, 4) !== "RIFF") throw new Error("not a wav");
      send(200, { embeddings: parseSpans(url.searchParams.get("spans")).map(([from, to]) => embed(cut(wav, from, to))) });
    } catch (err) {
      send(400, { error: err instanceof Error ? err.message : "failed" });
    }
  });
}).listen(PORT, "127.0.0.1", () => console.log(`[voice-print] http://127.0.0.1:${PORT}`));
