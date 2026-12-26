/**
 * 아이패드 작업 현황판.
 * 세션 작업 보드(~/.claude/scripts/board.py, pm2 session-board)가 남기는 상태 파일을 그대로 읽어
 * Discord #작업-보드와 같은 내용을 아이패드 화면용으로 돌려준다. 새로 요약하지 않는다.
 */
import { createHmac } from "crypto";
import { existsSync, readFileSync } from "fs";
import { homedir } from "os";
import { join, resolve } from "path";

const BOARD_STATE = process.env.BOARD_STATE_PATH ?? join(homedir(), ".claude", "state", "board.json");
const VOICE_TASKS = resolve(process.cwd(), "data", "voice-tasks.json");
/** 현황판 전용 읽기 열쇠. 음성 열쇠에서 뽑아 내므로 따로 보관할 것이 없고, 이 열쇠로는 /voice/ask 를 부를 수 없다 */
export function boardKey(voiceToken: string): string {
  return createHmac("sha256", voiceToken).update("work-board-read").digest("hex").slice(0, 40);
}

/** 현황판 화면이 음성 명령을 보낼 때 쓰는 열쇠. 주소에 넣지 않고 기기에 한 번 넣어 둔다 */
export function boardTalkKey(voiceToken: string): string {
  return createHmac("sha256", voiceToken).update("work-board-talk").digest("hex").slice(0, 40);
}

/** 집 카메라 보기 화면의 열쇠. 보기만 되고 켜고 끄지는 못한다 */
export function camViewKey(voiceToken: string): string {
  return createHmac("sha256", voiceToken).update("home-cam-view").digest("hex").slice(0, 40);
}

/** 아이폰에 넣을 외출·귀가 단축어를 내려받는 열쇠. 이 열쇠로 다른 것은 못 한다 */
export function shortcutKey(voiceToken: string): string {
  return createHmac("sha256", voiceToken).update("shortcut-download").digest("hex").slice(0, 40);
}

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

// board.py 는 파일을 비운 뒤 다시 쓰므로 그 사이에 읽으면 깨진다. 그때는 마지막으로 읽은 것을 쓴다
let lastThreads: Record<string, BoardThread> | null = null;

/** 봇이 지금 알고 있는 승인 대기. 상태 파일은 몇 분 늦고 멈춘 까닭을 모르므로 덮어쓴다 */
let waitingSource: () => Map<string, string> = () => new Map();
export function setWaitingSource(source: () => Map<string, string>): void {
  waitingSource = source;
}

export function readWorkBoard(guildId?: string, now = Date.now()): { items: BoardItem[]; updatedAt: number } | null {
  const state = readJson<{ threads?: Record<string, BoardThread> }>(BOARD_STATE);
  if (state?.threads) lastThreads = state.threads;
  const threads = lastThreads;
  if (!threads) return null;
  const waiting = waitingSource();
  const voice = readJson<{ voiceThreadId?: string; tasks?: { threadId?: string; title?: string }[] }>(VOICE_TASKS);
  const voiceThread = voice?.voiceThreadId;
  const voiceTasks = new Map((voice?.tasks ?? []).map((t) => [t.threadId, t.title?.trim()]));

  const items: BoardItem[] = [];
  for (const [threadId, t] of Object.entries(threads)) {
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
      title: voiceTasks.get(threadId) || (t.title ?? "").trim() || "(제목 없음)", // 음성 비서가 붙인 제목이 원문보다 짧고 분명하다
      line: t.line ?? "",
      decision: t.decision ?? "",
      at: t.at ?? "",
      doneAt,
      voice: voiceTasks.has(threadId),
      url: guildId ? `https://discord.com/channels/${guildId}/${threadId}` : undefined,
    });
  }
  for (const [threadId, decision] of waiting) {
    const known = items.find((i) => i.threadId === threadId);
    if (known) Object.assign(known, { group: "decision", guess: false, decision, doneAt: now });
    else if (threadId !== voiceThread) {
      items.push({ threadId, group: "decision", guess: false, title: voiceTasks.get(threadId) || (threads[threadId]?.title ?? "").trim() || "(제목 없음)", line: threads[threadId]?.line ?? "", decision, at: "", doneAt: now, voice: voiceTasks.has(threadId), url: guildId ? `https://discord.com/channels/${guildId}/${threadId}` : undefined });
    }
  }
  // 같은 묶음 안에서는 최근 것이 위로. 끝남·결정 필요는 끝난 시각, 진행 중·중단은 만든 순서(스레드 id)
  // (board.py 는 다시 진행 중이 돼도 done_ts 를 지우지 않는다)
  const byId = (a: BoardItem, b: BoardItem) => (BigInt(b.threadId) > BigInt(a.threadId) ? 1 : BigInt(b.threadId) < BigInt(a.threadId) ? -1 : 0);
  const finished = (i: BoardItem) => i.group === "done" || i.group === "decision";
  items.sort((a, b) => (finished(a) && finished(b) ? (b.doneAt ?? 0) - (a.doneAt ?? 0) : 0) || byId(a, b));
  return { items, updatedAt: now };
}
