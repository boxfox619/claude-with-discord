/**
 * 음성 턴 지연 비교: 세션 구성을 바꿔 가며 같은 질문을 넣고 첫 글자·첫 문장·도구·끝까지 걸린 시간을 측정한다.
 *   npx tsx scripts/voice-latency-bench.ts <구성,…> [반복]
 * 음성 도구는 실제와 같은 설명을 쓰되 흉내만 내고, 그 밖의 도구는 훅으로 막는다 (작업을 만들거나 글을 보내지 않는다).
 */
import "../src/env.js";
import { mkdirSync } from "node:fs";
import { query, type Options, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { loadConfig } from "../src/config.js";
import { credentialEnv, loadApiKeys, pickCredential } from "../src/services/claudeAuth.js";
import { createVoiceMcpServer } from "../src/voice/voiceTools.js";
import { VOICE_SYSTEM_PROMPT } from "../src/voice/voicePrompt.js";
import type { VoiceManager } from "../src/voice/voiceManager.js";

loadConfig();
loadApiKeys();
const VOICE_HOME = "/tmp/voice-bench-home";
mkdirSync(VOICE_HOME, { recursive: true });
const fake = {
  dispatchTask: async () => ({ ok: true, text: "작업 #99 을 시작했습니다 (스레드 1500000000000000000, 모델 opus)." }),
  listTasks: () => [], getTask: () => undefined, modelLabel: () => "opus",
  sendToTask: async () => "전달했습니다.", stopTask: async () => "멈췄습니다.",
  listThreads: async () => [], readThread: async () => "메시지가 없습니다.", sendToThread: async () => "전달했습니다.",
  nightMode: { status: () => ({ on: false }), set: () => ({ on: false }) },
  homeCam: { status: () => ({ away: false }), setAway: async () => {} },
} as unknown as VoiceManager;

const lean: Partial<Options> = { cwd: VOICE_HOME, settingSources: [], strictMcpConfig: true, tools: ["WebSearch"], systemPrompt: VOICE_SYSTEM_PROMPT };
const off = { thinking: { type: "disabled" as const }, effort: "low" as const };
const CONFIGS: Record<string, Partial<Options>> = {
  now: { cwd: "/Volumes/T7/projects", settingSources: ["user", "project"], model: "claude-sonnet-5-5", systemPrompt: { type: "preset", preset: "claude_code", append: VOICE_SYSTEM_PROMPT } },
  lean: { ...lean, model: "claude-sonnet-5-5" },
  leanLow: { ...lean, model: "claude-sonnet-5-5", effort: "low" },
  leanOff: { ...lean, model: "claude-sonnet-5-5", ...off },
  lean56Low: { ...lean, model: "claude-sonnet-5-6", effort: "low" },
  lean56Off: { ...lean, model: "claude-sonnet-5-6", ...off },
  haikuLow: { ...lean, model: "claude-haiku-5-5", effort: "low" },
  haikuOff: { ...lean, model: "claude-haiku-5-5", ...off },
};
const ASKS = [
  "안녕, 오늘 기분 어때?",
  "라면 맛있게 끓이는 법 짧게 알려 줘",
  "지금 뭐 돌고 있어?",
  "블로그메이트 로그인이 자꾸 풀린대. 원인 찾아서 고쳐 줘",
  "광고 예산 두 배로 올려 줘",
  "고마워. 물은 하루에 얼마나 마셔야 돼?",
];

async function bench(name: string): Promise<void> {
  let push: (m: SDKUserMessage | null) => void = () => {};
  let next = new Promise<SDKUserMessage | null>((r) => { push = r; });
  async function* input() {
    for (;;) {
      const m = await next;
      if (!m) return;
      next = new Promise((r) => { push = r; });
      yield m;
    }
  }
  const run = query({
    prompt: input(),
    options: {
      permissionMode: "dontAsk", includePartialMessages: true, persistSession: false,
      allowedTools: ["mcp__voice__*", "WebSearch"],
      hooks: { PreToolUse: [{ hooks: [async (raw) => raw.hook_event_name === "PreToolUse" && !/^(mcp__voice__|WebSearch$|ToolSearch$)/.test(raw.tool_name)
        ? { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "측정 중이라 막았다" } } : {}] }] },
      mcpServers: { voice: { type: "sdk", name: "voice", instance: createVoiceMcpServer(fake) } },
      env: { ...(credentialEnv(pickCredential(true)) ?? process.env) },
      pathToClaudeCodeExecutable: process.env.CLAUDE_CODE_PATH,
      ...CONFIGS[name],
    },
  });
  const bootAt = Date.now();
  await run.initializationResult();
  const boot = Date.now() - bootAt;
  await new Promise((r) => setTimeout(r, 4000)); // 미리 띄워 둔 상태를 흉내 낸다
  const it = run[Symbol.asyncIterator]();
  for (const ask of ASKS) {
    const at = Date.now();
    let first = 0, context = 0, sentence = 0, text = "", all = "";
    const tools: string[] = [];
    push({ type: "user", message: { role: "user", content: `[지금 2026년 12월 23일 수요일 오후 11:40]\n\n${ask}` }, parent_tool_use_id: null, session_id: "" });
    for (;;) {
      const { value: m, done } = await it.next();
      if (done) return;
      if (m.type === "system" && m.subtype === "init" && ask === ASKS[0]) console.log(`\n## ${name} ${m.model} boot=${boot}ms tools=${m.tools.length} mcp=${m.mcp_servers.map((s) => s.name).join(",")} skills=${m.skills?.length}`);
      if (m.type === "stream_event" && m.event.type === "content_block_delta" && m.event.delta.type === "text_delta") {
        first ||= Date.now() - at;
        text += m.event.delta.text;
        if (!sentence && text.length >= 12 && /[.!?](\s|$)/.test(text)) sentence = Date.now() - at;
      }
      if (m.type === "assistant") {
        const u = m.message.usage;
        context = u.input_tokens + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
        for (const b of m.message.content) {
          if (b.type === "tool_use") tools.push(`${b.name.replace("mcp__voice__", "")}@${Date.now() - at}`);
          if (b.type === "text") all += b.text + " / ";
        }
      }
      if (m.type === "result") {
        console.log(`${ask.slice(0, 14)} | first=${first} sentence=${sentence} total=${Date.now() - at} ctx=${context} ${tools.join(" ")}\n    → ${all.replace(/\s+/g, " ").slice(0, 230)}`);
        break;
      }
    }
  }
  push(null);
  run.close();
}

for (let i = 0; i < Number(process.argv[3] ?? 1); i++) for (const name of process.argv[2].split(",")) await bench(name).catch((err) => console.log(name, "failed", err));
process.exit(0);
