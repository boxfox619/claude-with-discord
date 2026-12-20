/**
 * 아이패드 작업 현황판.
 * 세션 작업 보드(~/.claude/scripts/board.py, pm2 session-board)가 남기는 상태 파일을 그대로 읽어
 * Discord #작업-보드와 같은 내용을 아이패드 화면용으로 돌려준다. 새로 요약하지 않는다.
 */
import { existsSync, readFileSync } from "fs";
import { homedir } from "os";
import { join, resolve } from "path";

const BOARD_STATE = process.env.BOARD_STATE_PATH ?? join(homedir(), ".claude", "state", "board.json");
const VOICE_TASKS = resolve(process.cwd(), "data", "voice-tasks.json");
const DONE_TTL_MS = 24 * 3600 * 1000; // board.py 의 끝남 목록과 같은 기준

export type BoardGroup = "decision" | "stop" | "run" | "done";

export interface BoardItem {
  threadId: string;
  group: BoardGroup;
  guess: boolean; // 결정 필요로 추정했지만 답변에 표시가 없던 것
  title: string;
  line: string;
  decision: string;
  at: string;
  doneAt?: number;
  voice: boolean; // 음성 비서가 맡긴 일
  url?: string;
}

interface BoardThread {
  status?: string;
  title?: string | null;
  line?: string;
  decision?: string;
  at?: string;
  done_ts?: number;
}

function readJson<T>(path: string): T | null {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf-8")) as T;
  } catch {
    return null; // board.py 가 쓰는 도중이면 다음 새로고침에 다시 읽는다
  }
}

export function readWorkBoard(guildId?: string, now = Date.now()): { items: BoardItem[]; updatedAt: number } | null {
  const state = readJson<{ threads?: Record<string, BoardThread> }>(BOARD_STATE);
  if (!state?.threads) return null;
  const voice = readJson<{ voiceThreadId?: string; tasks?: { threadId?: string }[] }>(VOICE_TASKS);
  const voiceThread = voice?.voiceThreadId;
  const voiceTasks = new Set((voice?.tasks ?? []).map((t) => t.threadId).filter(Boolean));

  const items: BoardItem[] = [];
  for (const [threadId, t] of Object.entries(state.threads)) {
    if (threadId === voiceThread) continue; // 음성 비서 대화 자체는 작업이 아니다
    const status = t.status ?? "run";
    let group: BoardGroup;
    if (status === "run" || status === "stop" || status === "decision") group = status;
    else if (status === "guess") group = "decision";
    else group = "done";
    const doneAt = t.done_ts ? t.done_ts * 1000 : undefined;
    if ((group === "done" || group === "decision") && doneAt && now - doneAt > DONE_TTL_MS) continue;
    items.push({
      threadId,
      group,
      guess: status === "guess",
      title: (t.title ?? "").trim() || "(제목 없음)",
      line: t.line ?? "",
      decision: t.decision ?? "",
      at: t.at ?? "",
      doneAt,
      voice: voiceTasks.has(threadId),
      url: guildId ? `https://discord.com/channels/${guildId}/${threadId}` : undefined,
    });
  }
  // 같은 묶음 안에서는 최근 것이 위로 (스레드 id 는 만든 순서)
  items.sort((a, b) => (b.doneAt ?? 0) - (a.doneAt ?? 0) || (BigInt(b.threadId) > BigInt(a.threadId) ? 1 : -1));
  return { items, updatedAt: now };
}
