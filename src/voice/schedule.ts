/** 일정·할 일 읽기: Mac Studio 의 day-planner 목록을 말로 옮기기 좋게 줄인다. */
import { spawn } from "child_process";
import { homedir } from "os";
import { join } from "path";

const RUNNER = join(homedir(), ".claude", "skills", "mail-watch", "scripts", "ms.sh");
const COMMAND = "cd ~/day-planner && node planner.mjs list\n";
const TIMEOUT_MS = 12_000;
const MAX_CHARS = 5000;
const FAILED = "일정을 읽지 못했습니다. 잠시 뒤 다시 물어 달라고 하거나 작업으로 맡기세요.";

/** 읽어 줄 때 필요 없는 링크와 관리 번호를 뺀다 */
export function tidySchedule(raw: string): string {
  return raw
    .replace(/\s*\[원문\]\([^)]*\)/g, "")
    .replace(/\s*https?:\/\/\S+/g, "")
    .replace(/\s*`t\d+`/g, "")
    .replace(/[ \t]+e\d+[ \t]*$/gm, "")
    .replace(/코드\s*\(?\d{4,8}\)?/g, "코드") // 문자로 온 인증번호는 소리로 읽히지 않게
    .trim()
    .slice(0, MAX_CHARS);
}

export function readSchedule(): Promise<string> {
  return new Promise((done) => {
    const run = spawn(RUNNER, [], { stdio: ["pipe", "pipe", "ignore"], timeout: TIMEOUT_MS });
    let out = "";
    run.stdout.setEncoding("utf8").on("data", (chunk: string) => { out += chunk; });
    run.stdin.on("error", () => {}); // 시작하지 못하면 아래 error 가 알린다
    run.on("error", () => done(FAILED));
    // 접속을 유지하는 ssh 가 출력을 물고 있을 수 있어 close 가 아니라 exit 를 기다린다
    run.on("exit", (code) => setImmediate(() => done(code === 0 && out.trim() ? tidySchedule(out) : FAILED)));
    run.stdin.end(COMMAND);
  });
}
