/** 늘 떠 있는 edge-tts (scripts/tts-worker.py). 죽거나 응답이 없으면 버리고 다음 요청 때 다시 띄운다. */
import { spawn, type ChildProcessWithoutNullStreams } from "child_process";
import { existsSync, readFileSync } from "fs";
import { resolve } from "path";
import { createInterface } from "readline";

const SCRIPT = resolve(process.cwd(), "scripts", "tts-worker.py");
const REPLY_TIMEOUT_MS = 10_000;

interface Job {
  resolve: (audio: Buffer) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}
interface Worker {
  process: ChildProcessWithoutNullStreams;
  jobs: Map<number, Job>;
}

let worker: Worker | null = null;
let lastId = 0;

/** edge-tts 실행 파일 첫 줄에 적힌 파이썬 */
function pythonOf(cli: string): string | null {
  const path = readFileSync(cli, "utf8").split("\n", 1)[0].match(/^#!\s*(\/\S*python\S*)$/)?.[1];
  return path && existsSync(path) ? path : null;
}

function drop(target: Worker, reason: string): void {
  if (worker === target) worker = null;
  target.process.kill();
  for (const job of target.jobs.values()) {
    clearTimeout(job.timer);
    job.reject(new Error(reason));
  }
  target.jobs.clear();
}

function settle(target: Worker, line: string): void {
  const answer = JSON.parse(line) as { id: number; audio?: string; error?: string };
  const job = target.jobs.get(answer.id);
  if (!job) return;
  target.jobs.delete(answer.id);
  clearTimeout(job.timer);
  if (answer.audio) job.resolve(Buffer.from(answer.audio, "base64"));
  else job.reject(new Error(answer.error ?? "empty audio"));
}

function start(cli: string): Worker {
  const python = pythonOf(cli);
  if (!python || !existsSync(SCRIPT)) throw new Error("tts worker unavailable");
  const child = spawn(python, [SCRIPT], { stdio: ["pipe", "pipe", "pipe"] });
  const started: Worker = { process: child, jobs: new Map() };
  child.on("error", (err) => drop(started, err.message));
  child.on("exit", (code) => drop(started, `tts worker exited (${code})`));
  child.stdin.on("error", (err) => drop(started, err.message));
  child.stderr.on("data", (chunk: Buffer) => console.error("[tts]", chunk.toString().trim().slice(0, 500)));
  createInterface({ input: child.stdout }).on("line", (line) => {
    try {
      settle(started, line);
    } catch (err) {
      console.error("[tts] bad line:", err instanceof Error ? err.message : err);
    }
  });
  return started;
}

/** 첫 답도 기다리지 않게 미리 띄운다 */
export function warmTtsWorker(cli: string): void {
  worker ??= start(cli);
}

export function ttsViaWorker(cli: string, text: string, voice: string): Promise<Buffer> {
  return new Promise((done, reject) => {
    warmTtsWorker(cli);
    const target = worker!;
    const id = ++lastId;
    const timer = setTimeout(() => {
      target.jobs.delete(id);
      reject(new Error("tts worker timeout"));
    }, REPLY_TIMEOUT_MS);
    target.jobs.set(id, { resolve: done, reject, timer });
    target.process.stdin.write(`${JSON.stringify({ id, text, voice })}\n`);
  });
}
