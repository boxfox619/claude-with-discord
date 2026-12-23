/** 일정·할 일 읽기: Mac Studio 의 day-planner 목록을 말로 옮기기 좋게 줄인다. */
import { spawn } from "child_process";
import { homedir } from "os";
import { join } from "path";

const RUNNER = join(homedir(), ".claude", "skills", "mail-watch", "scripts", "ms.sh");
const DONE = "__SCHEDULE_OK__"; // 실행기는 명령이 실패해도 0 으로 끝나 따로 확인한다
const COMMAND = `cd ~/day-planner && node planner.mjs list && echo ${DONE}\n`;
const TIMEOUT_MS = 12_000;
const MAX_CHARS = 5000;
const MAX_LINE_CHARS = 120;
const FAILED = "일정을 읽지 못했습니다. 잠시 뒤 다시 물어 달라고 하거나 작업으로 맡기세요.";

/** 문자·메일로 온 인증번호가 소리로 읽히지 않게 가린다 (날짜·금액은 남긴다) */
function hideCodes(line: string): string {
  if (!/코드|인증|비밀번호|otp|code|password/i.test(line)) return line;
  return line.replace(/\d{4}-\d{2}-\d{2}|\d(?:[ -]?\d){3,7}(?![\d,]*(?:년|원|건))/g, (found) => (/^\d{4}-\d{2}-\d{2}$/.test(found) ? found : "(가림)"));
}

function tidyLine(line: string): string {
  const clean = hideCodes(line.replace(/\s*\[원문\]\([^)]*\)/g, "").replace(/\s*https?:\/\/\S+/g, "").replace(/\s*`t\d+`/g, "").replace(/\s+e\d+\s*$/, "").trim());
  return clean.length > MAX_LINE_CHARS ? `${clean.slice(0, MAX_LINE_CHARS)}…` : clean;
}

/** 급한 것부터 담고, 다 담지 못하면 몇 건을 뺐는지 적는다 (적지 않으면 전부인 줄 알고 답한다) */
export function tidySchedule(raw: string): string {
  const [calendar, todoText = ""] = raw.split(/^== 할 일.*$/m);
  const todos = todoText.split("\n").filter((line) => line.startsWith("- "));
  const today = todos.filter((line) => line.includes("오늘 마감"));
  const late = todos.filter((line) => line.includes("기한 지남") && !today.includes(line));
  const rest = todos.filter((line) => !today.includes(line) && !late.includes(line));

  const lines = calendar.split("\n").map(tidyLine).filter(Boolean);
  lines.push(`== 할 일 모두 ${todos.length}건 (오늘 마감 ${today.length}건, 기한 지남 ${late.length}건)`);
  let size = lines.join("\n").length;
  let left = todos.length;
  for (const [title, group] of [["오늘 마감", today], ["기한 지남", late], ["그 밖", rest]] as const) {
    let shown = 0;
    for (const line of group.map(tidyLine)) {
      if (size + line.length > MAX_CHARS) break;
      if (shown++ === 0) lines.push(`[${title}]`);
      lines.push(line);
      size += line.length + 1;
      left--;
    }
  }
  if (left) lines.push(`(할 일 ${left}건은 길어서 뺐다. 전부가 아니라고 말할 것)`);
  return lines.join("\n");
}

export function readSchedule(): Promise<string> {
  return new Promise((done) => {
    const run = spawn(RUNNER, [], { stdio: ["pipe", "pipe", "ignore"], timeout: TIMEOUT_MS });
    let out = "";
    run.stdout.setEncoding("utf8").on("data", (chunk: string) => { out += chunk; });
    run.stdin.on("error", () => {}); // 시작하지 못하면 아래 error 가 알린다
    run.on("error", () => done(FAILED));
    // 접속을 유지하는 ssh 가 출력을 물고 있을 수 있어 close 가 아니라 exit 를 기다린다
    run.on("exit", (code) => setImmediate(() => done(code === 0 && out.includes(DONE) ? tidySchedule(out.replace(DONE, "")) : FAILED)));
    run.stdin.end(COMMAND);
  });
}
