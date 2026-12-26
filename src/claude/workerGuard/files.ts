/**
 * 판정에 쓰는 파일 읽기. 맥이 접근 허락을 묻는 폴더(문서·바탕화면 등)는 허락 창이 떠 있는 동안 읽기가 끝나지 않는다.
 * 봇 전체가 멈추지 않게 그런 곳은 따로 띄운 명령으로 읽고 시간을 넘기면 포기한다.
 */
import { execFileSync } from "child_process";
import { readdirSync, readFileSync } from "fs";
import { homedir } from "os";

const READ_TIMEOUT_MS = 1_500;
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
const GATED = /^\/(Desktop|Documents|Downloads|Pictures|Movies|Music|Library)(\/|$)/;

const isGated = (path: string) => path.startsWith(`${homedir()}/`) && GATED.test(path.slice(homedir().length));

/** 한 번 시간을 넘기면 잠시 읽지 않는다. 폴더마다 기다리면 멈춤이 쌓인다 */
const PAUSE_MS = 10_000;
let pausedUntil = 0;

function run(command: string, args: string[]): string {
  if (Date.now() < pausedUntil) throw new ReadTimeout();
  try {
    return execFileSync(command, args, {
      encoding: "utf-8", timeout: READ_TIMEOUT_MS, killSignal: "SIGKILL", maxBuffer: MAX_OUTPUT_BYTES, stdio: ["ignore", "pipe", "ignore"],
    });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ETIMEDOUT") {
      pausedUntil = Date.now() + PAUSE_MS;
      throw new ReadTimeout();
    }
    throw err;
  }
}

/** 읽기가 끝나지 않았다. 없는 파일과 달리 안전하다고 볼 수 없다 */
export class ReadTimeout extends Error {
  constructor() {
    super("파일을 제때 읽지 못함");
  }
}

export function readNames(dir: string): string[] {
  return isGated(dir) ? run("/bin/ls", ["-A", dir]).split("\n").filter(Boolean) : readdirSync(dir);
}

export function readText(path: string): string {
  return isGated(path) ? run("/bin/cat", [path]) : readFileSync(path, "utf-8");
}
