/**
 * 음성 턴 점검: 디스코드 없이 실제 CLI 로 「첫 답 → 미리 띄운 답 → 도중에 끊기 → 이어서 답」을 돌려 본다.
 *   npx tsx scripts/voice-turn-sim.ts   (약 45초, 짧은 답 네 번 값이 든다)
 */
import "../src/env.js";
import { execSync } from "child_process";
import { mkdtempSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ThreadChannel } from "discord.js";
import { loadConfig } from "../src/config.js";
import { loadApiKeys } from "../src/services/claudeAuth.js";
import { SessionManager } from "../src/claude/sessionManager.js";

const THREAD_ID = `sim-${Date.now()}`;
const posts: string[] = [];
const thread = {
  id: THREAD_ID,
  parentId: "sim",
  name: "sim",
  send: async (m: string | { content: string }) => { posts.push(typeof m === "string" ? m : m.content); },
  sendTyping: async () => {},
  setName: async () => {},
} as unknown as ThreadChannel;

loadConfig();
loadApiKeys();
const sessions = new SessionManager();
sessions.setVoiceProfile({
  threadId: THREAD_ID,
  cwd: mkdtempSync(join(tmpdir(), "voice-sim-")),
  systemPrompt: "Answer in Korean, one short sentence.",
  model: "claude-sonnet-5-6",
  autoCompactWindow: 200_000,
  createMcpServer: () => new McpServer({ name: "voice", version: "1.0.0" }),
});
sessions.setClient({ channels: { cache: new Map() } } as never);
const events: string[] = [];
sessions.onMessage((_id, role, content) => { events.push(`${role}: ${content.slice(0, 90)}`); });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function turn(text: string, interruptAfterMs?: number): Promise<void> {
  const at = Date.now();
  const run = sessions.sendMessage(THREAD_ID, "sim", process.cwd(), text, thread);
  if (interruptAfterMs !== undefined) {
    await sleep(interruptAfterMs);
    await sessions.interruptVoice();
  }
  await run;
  console.log(`--- ${text.slice(0, 40)} ${Date.now() - at}ms\n${events.splice(0).join("\n")}`);
}

await turn("내가 좋아하는 색은 초록이야. 짧게 대답해.");
await sleep(3000);
await turn("내가 좋아하는 색이 뭐야?");
await sleep(3000);
await turn("바다에 대한 이야기를 열 문단으로 길게 써 줘.", 2500);
await turn("방금 뭐 하다 끊겼지? 짧게.");
await turn("일 더하기 일은?", 0);
await turn("이 더하기 이는? 숫자만.");
// 미리 띄워 둔 CLI 가 기다리는 사이 죽어도 답이 와야 한다
await sleep(3000);
for (const pid of execSync(`pgrep -P ${process.pid}`).toString().split("\n").filter(Boolean)) try { process.kill(Number(pid), "SIGKILL"); } catch { /* pgrep 자신 */ }
await sleep(500);
await turn("삼 더하기 삼은? 숫자만.");
console.log("--- posts\n" + posts.map((p) => p.slice(0, 120)).join("\n"));
await sessions.gracefulShutdown?.();
process.exit(0);
