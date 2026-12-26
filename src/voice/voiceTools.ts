/**
 * 음성 비서 세션에만 붙는 MCP 도구: 작업 맡기기·상태 보기·후속 지시.
 */
import { McpServer, type ToolCallback } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { VoiceManager } from "./voiceManager.js";
import type { VoiceTask } from "./taskStore.js";
import { WORKER_MODEL_ALIASES } from "./workerModel.js";
import { readSchedule } from "./schedule.js";
import { readWorkBoard, type BoardItem } from "./workBoard.js";

const SUMMARY_CHARS = 400;
const DETAIL_CHARS = 3000;
const BOARD_LINE_CHARS = 200;
const BOARD_DONE_ITEMS = 6;

/** 아이패드 현황판에 보이는 것과 같은 내용을 말로 옮기기 좋게 줄인다 */
function describeBoard() {
  const board = readWorkBoard();
  if (!board) return "작업 현황판을 읽지 못했습니다.";
  const brief = (item: BoardItem) => ({
    thread_id: item.threadId,
    title: item.title,
    summary: item.line.slice(0, BOARD_LINE_CHARS) || undefined,
    decision_needed: item.decision.slice(0, BOARD_LINE_CHARS) || undefined,
    from_voice: item.voice || undefined,
  });
  const of = (group: BoardItem["group"]) => board.items.filter((item) => item.group === group).map(brief);
  const done = of("done");
  return {
    decision_needed: of("decision"),
    stopped: of("stop"),
    running: of("run"),
    finished_last_24h_count: done.length,
    finished_recent: done.slice(0, BOARD_DONE_ITEMS),
  };
}

function textResult(value: unknown) {
  const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  return { content: [{ type: "text" as const, text }] };
}

function minutesAgo(ts?: number): number | undefined {
  return ts ? Math.round((Date.now() - ts) / 60_000) : undefined;
}

function describeTask(manager: VoiceManager, task: VoiceTask, chars: number) {
  const model = manager.modelLabel(task);
  return {
    id: task.id,
    title: task.title,
    status: task.status,
    model,
    minutes_since_created: minutesAgo(task.createdAt),
    minutes_since_finished: minutesAgo(task.finishedAt),
    approval_waiting: manager.waitingApproval(task.id),
    last_reply: task.lastReply?.slice(0, chars),
  };
}

export function createVoiceMcpServer(manager: VoiceManager): McpServer {
  const server = new McpServer({ name: "voice", version: "1.0.0" });
  // 늘 불러 두지 않으면 비서가 답할 때마다 도구 설명부터 찾느라 1~2초를 더 쓴다
  const tool = <Shape extends z.ZodRawShape>(name: string, description: string, inputSchema: Shape, handler: ToolCallback<Shape>) =>
    server.registerTool(name, { description, inputSchema, _meta: { "anthropic/alwaysLoad": true } }, handler);

  tool(
    "dispatch_task",
    "Hand off a piece of work to a new Claude worker in its own Discord thread (#mac-pro-claude). Returns immediately. At most a few run at once; the rest wait in a queue. Optionally pick the worker's model: sonnet or haiku for light research and tidying up, opus for hard code or judgment.",
    {
      title: z.string().min(1).max(80).describe("Short Korean title for the thread, e.g. '블로그메이트 로그인 오류 확인'"),
      instructions: z.string().min(1).max(8000).describe("Complete standalone brief for the worker"),
      model: z
        .string()
        .max(80)
        .optional()
        .describe(`Worker model: ${WORKER_MODEL_ALIASES.join(", ")}, or a full model ID such as claude-sonnet-5-6. Omit for the default model.`),
    },
    async ({ title, instructions, model }) => {
      const { ok, text } = await manager.dispatchTask(title, instructions, model);
      return { ...textResult(text), isError: !ok };
    },
  );

  tool(
    "list_tasks",
    "List tasks dispatched from voice, newest first.",
    { include_finished: z.boolean().optional().describe("Include done/failed tasks (default true, last 10)") },
    async ({ include_finished }) => {
      const tasks = manager.listTasks(include_finished ?? true).map((t) => describeTask(manager, t, SUMMARY_CHARS));
      return textResult(tasks.length > 0 ? tasks : "맡긴 작업이 없습니다.");
    },
  );

  tool(
    "get_task",
    "Full status and latest worker reply for one dispatched task.",
    { id: z.number().int().describe("Task id") },
    async ({ id }) => {
      const task = manager.getTask(id);
      return textResult(task ? describeTask(manager, task, DETAIL_CHARS) : `작업 ${id} 를 찾지 못했습니다.`);
    },
  );

  tool(
    "send_to_task",
    "Send a follow-up message or answer to a dispatched task's worker.",
    { id: z.number().int(), message: z.string().min(1).max(8000) },
    async ({ id, message }) => textResult(await manager.sendToTask(id, message)),
  );

  tool(
    "stop_task",
    "Stop a running or queued dispatched task. Its conversation is kept, so send_to_task can pick the work up again later.",
    { id: z.number().int() },
    async ({ id }) => textResult(await manager.stopTask(id)),
  );

  tool(
    "reject_approval",
    "Turn down everything a dispatched task is currently asking approval for. The worker skips it and finishes the rest. Approving is not possible here: the user presses the button in Discord.",
    { id: z.number().int().describe("Task id") },
    async ({ id }) => textResult(manager.rejectApproval(id)),
  );

  tool(
    "work_board",
    "The work board shown on the iPad: every Claude session in Discord (not only voice tasks) grouped into decision needed / stopped / running / finished in the last 24h, with a one-line summary and the pending decision. Use this first for any question about what is running, what is waiting for the user, or what finished.",
    {},
    async () => textResult(describeBoard()),
  );

  tool(
    "schedule",
    "The user's calendar for the coming days and open to-dos (read only). Use for questions like what is on today or what is left to do. Adding or changing an entry is dispatched.",
    {},
    async () => textResult(await readSchedule()),
  );

  tool(
    "night_mode",
    "Turn the iPad's night mode on or off, or check it. While it is on nothing is played aloud: replies appear only as text on the screen. It also switches by schedule; a manual change lasts until the next scheduled switch. Use when the user asks for quiet, says they are going to sleep, or wants the sound back.",
    { action: z.enum(["on", "off", "status"]) },
    async ({ action }) => textResult(action === "status" ? manager.nightMode.status() : manager.nightMode.set(action === "on")),
  );

  tool(
    "away_mode",
    "Turn away mode on or off, or check it. While it is on the iPad's camera watches the empty home. Use when the user says they are leaving now or have come back, not when they only talk about going out later.",
    { action: z.enum(["on", "off", "status"]) },
    async ({ action }) => {
      if (action !== "status") await manager.homeCam.setAway(action === "on", "음성");
      return textResult(manager.homeCam.status());
    },
  );

  tool(
    "list_threads",
    "List Claude sessions in Discord that are active now (not only voice tasks): thread id, name, whether working.",
    {},
    async () => textResult(await manager.listThreads()),
  );

  tool(
    "read_thread",
    "Read the latest messages of any Discord thread.",
    {
      thread_id: z.string().regex(/^\d{17,20}$/),
      limit: z.number().int().min(1).max(30).optional().describe("Default 8"),
    },
    async ({ thread_id, limit }) => textResult(await manager.readThread(thread_id, limit ?? 8)),
  );

  tool(
    "send_to_thread",
    "Send a message to the Claude session of any Discord thread in a mapped channel, as if the user typed it there.",
    { thread_id: z.string().regex(/^\d{17,20}$/), message: z.string().min(1).max(8000) },
    async ({ thread_id, message }) => textResult(await manager.sendToThread(thread_id, message)),
  );

  return server;
}
