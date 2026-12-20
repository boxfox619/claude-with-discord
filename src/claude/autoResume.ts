import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** 재시작 뒤 자동으로 이어갈 때 모델에 붙이는 안내 */
export const RESTART_CONTINUE_PROMPT =
  "[System] The bot process restarted while you were working, so your last turn was cut off. Continue the user's last request from where it stopped. Check the current state before redoing steps. If you had just run a bot restart/reload (e.g. pm2 reload claude-discord), it has already happened — do not run it again. Do not mention this notice.";

export const RESUMING_NOTICE = "-# 봇이 다시 시작돼 하던 작업을 이어서 진행합니다.";

/** 같은 스레드가 이 시간 안에 이 횟수만큼 자동 재개됐으면 더 하지 않는다 (재시작 반복 방지) */
const GUARD_WINDOW_MS = 30 * 60 * 1000;
const GUARD_MAX_RESUMES = 2;
/** 여러 스레드를 한꺼번에 깨우지 않도록 띄우는 간격 */
export const RESUME_STAGGER_MS = 3000;
/** 음성 비서가 자기 스레드를 등록할 때까지 기다리는 최대 시간 */
export const VOICE_READY_WAIT_MS = 20_000;

const guardPath = () => join(process.cwd(), "data", "auto-resume.json");

type ResumeLog = Record<string, number[]>;

function readLog(): ResumeLog {
  try {
    if (!existsSync(guardPath())) return {};
    const parsed: unknown = JSON.parse(readFileSync(guardPath(), "utf8"));
    return parsed && typeof parsed === "object" ? (parsed as ResumeLog) : {};
  } catch {
    return {};
  }
}

/**
 * 자동 재개해도 되는지 판단하고, 된다면 이번 재개를 기록한다.
 * 최근 기록만 남겨 파일이 커지지 않게 한다.
 */
export function claimAutoResume(threadId: string, now = Date.now()): boolean {
  const log = readLog();
  const recent: ResumeLog = {};
  for (const [id, times] of Object.entries(log)) {
    const kept = (Array.isArray(times) ? times : []).filter((t) => typeof t === "number" && now - t < GUARD_WINDOW_MS);
    if (kept.length > 0) recent[id] = kept;
  }
  const allowed = (recent[threadId]?.length ?? 0) < GUARD_MAX_RESUMES;
  if (allowed) recent[threadId] = [...(recent[threadId] ?? []), now];
  try {
    writeFileSync(guardPath(), JSON.stringify(recent));
  } catch (err) {
    console.error("[autoResume] Failed to write resume log:", err);
  }
  return allowed;
}

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
