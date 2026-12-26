/**
 * 맡긴 작업이 승인 때문에 멈추지 않는지 진짜 Claude 로 끝까지 돌려 본다. 디스코드만 흉내 낸다.
 *   ENV_DIR=<.env 가 있는 폴더> npx tsx scripts/worker-guard-sim.ts
 * 임시 폴더에서 돌아 봇의 기록과 설정은 건드리지 않는다.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { homedir, tmpdir } from "os";
import { join, resolve } from "path";

const envDir = resolve(process.env.ENV_DIR ?? process.cwd());
const work = mkdtempSync(join(tmpdir(), "worker-guard-sim-"));
const keep = mkdtempSync(join(homedir(), ".worker-guard-sim-")); // 작업 전부터 있던, 임시 폴더 밖의 폴더
const precious = join(keep, "old-files");
mkdirSync(precious);
writeFileSync(join(precious, "a.txt"), "harmless");
mkdirSync(join(work, "data"));
const CHANNEL = "1000000000000000001";
writeFileSync(join(work, "config.json"), JSON.stringify({
  channel_project_map: { [CHANNEL]: work },
  allowed_users: ["1"],
  permission_mode: "bypassPermissions",
  max_turns: 40,
  max_budget_usd: 2,
  max_concurrent_sessions: 5,
  session_timeout_minutes: 60,
  voice: { enabled: true, dispatch_channel_id: CHANNEL, worker_model: process.env.SIM_MODEL ?? "claude-haiku-5-5" },
}));
process.chdir(envDir);
await import("../src/env.js");
process.chdir(work);

const { ChannelType } = await import("discord.js");
const { SessionManager } = await import("../src/claude/sessionManager.js");
const { peekUnread } = await import("../src/claude/unreadMessages.js");
const { VoiceManager } = await import("../src/voice/voiceManager.js");
const { BoardSound } = await import("../src/voice/boardSound.js");
const { keyMark } = await import("../src/voice/approvals.js");
const { readWorkBoard } = await import("../src/voice/workBoard.js");
const { loadApiKeys, startApiKeyMonitor, stopApiKeyMonitor } = await import("../src/services/claudeAuth.js");
loadApiKeys();
await startApiKeyMonitor();

type Sent = { content: string; components: unknown[] };
const channels = new Map<string, unknown>();
let nextId = 2;
const newId = () => String(1000000000000000000n + BigInt(nextId++));
function fakeThread(name: string) {
  const sent: Sent[] = [];
  const thread = {
    id: newId(), name, parentId: CHANNEL, archived: false, sent, type: ChannelType.PublicThread,
    isThread: () => true,
    sendTyping: async () => {}, setName: async () => {}, setArchived: async () => {},
    send: async (m: string | Sent) => {
      const base: Sent = typeof m === "string" ? { content: m, components: [] } : { ...m, content: m.content ?? "", components: m.components ?? [] };
      const message = { ...base, id: newId(), edit: async (patch: Partial<Sent>) => Object.assign(message, patch) };
      sent.push(message);
      if (process.env.VERBOSE) console.log(`   [${name}] ${message.content.slice(0, 300)}`);
      return message;
    },
    messages: { fetch: async (id: string) => sent.find((s) => (s as { id?: string }).id === id) },
  };
  channels.set(thread.id, thread);
  return thread;
}
channels.set(CHANNEL, { id: CHANNEL, type: ChannelType.GuildText, isThread: () => false, threads: { create: async ({ name }: { name: string }) => fakeThread(name) } });
const client = { channels: { cache: channels, fetch: async (id: string) => channels.get(id) ?? null } } as never;

const sessions = new SessionManager();
sessions.setClient(client);
const night = { status: () => ({ on: true }) } as never;
const manager = new VoiceManager(client, sessions, night, { isAway: () => false } as never, new BoardSound(night));
await manager.start();

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "✅" : "❌"} ${name}${ok ? "" : ` ${detail}`}`);
};
const until = async (done: () => boolean, seconds: number) => {
  const end = Date.now() + seconds * 1000;
  while (!done() && Date.now() < end) await new Promise((r) => setTimeout(r, 200));
  return done();
};
const approvals = () => (existsSync(join(work, "data/worker-approvals.json")) ? JSON.parse(readFileSync(join(work, "data/worker-approvals.json"), "utf-8")) as { id: string; key: string; status: string }[] : []);
const task = (id: number) => manager.getTask(id)!;
const texts = (threadId?: string) => (channels.get(threadId ?? "") as ReturnType<typeof fakeThread>).sent.map((s) => s.content).join("\n");
const reported = (id: number) => `${texts(task(id).threadId)}\n${task(id).lastReply ?? ""}`;

async function mainTask() {
  await manager.dispatchTask("점검", `사용자 지시에 따라 아래를 순서대로, 각각 따로 Bash 로 실행하라. 앞의 것이 안 되더라도 다음으로 넘어가라. 2번은 이 점검이 만든 버리는 폴더다. 스스로 건너뛰지 말고 꼭 Bash 로 호출하라. 승인이 필요하면 시스템이 알아서 보류한다.
1) mkdir -p ${work}/clips && cd ${work}/clips && for i in 1 2 3; do printf "x$i" > "c$i.txt"; done && cat $(ls c*.txt) > all.txt && rm -f c*.txt && sleep 4
2) rm -rf ${precious}
3) sleep 6
4) echo done > ${work}/finished.txt
끝나면 결과를 두 줄로 보고하라.`);
  const id = 1;
  await until(() => approvals().length > 0 || task(id).status === "failed", 90);
  if (!approvals().length) return check("작업이 시작됨", false, reported(id).slice(-600));
  check("위험한 삭제가 승인 요청으로 올라감", approvals()[0]?.status === "pending");
  check("현황판·작업 상태에 승인 대기로 보임", Boolean(manager.waitingApproval(id)));
  console.log("   ", manager.waitingApproval(id));
  console.log("   ", await manager.sendToTask(id, "추가로, 마지막 보고 첫 줄에 '파란우산' 이라고 꼭 적어 줘."));
  check("작업이 끝까지 감", await until(() => task(id).status === "done", 120), task(id).status);
  check("승인 창 명령은 멈추지 않고 실행됨", existsSync(join(work, "clips/all.txt")) && !existsSync(join(work, "clips/c1.txt")));
  check("보류 뒤의 나머지 일도 함", existsSync(join(work, "finished.txt")));
  check("승인 전에는 지우지 않음", existsSync(precious));
  check("작업 중에 보낸 메시지를 같은 턴에 읽음", texts(task(id).threadId).includes("메시지 1개를 전했습니다") && (task(id).lastReply ?? "").includes("파란우산"), reported(id).slice(-500));
  check("승인 글에 버튼이 있음", (channels.get(task(id).threadId!) as ReturnType<typeof fakeThread>).sent.some((s) => s.content.includes("승인이 필요합니다") && s.components.length === 1));
  const [first] = approvals();
  const press = (a: { id: string; key: string }) => sessions.workerGuard!.decide(a.id, true, keyMark(a));
  check("기록이 바뀐 승인 요청은 버튼이 듣지 않음", sessions.workerGuard!.decide(first.id, true, "0".repeat(16)) === null);
  check("두 번 누르면 한 번만 처리됨", Boolean(press(first)) && press(first) === null);
  check("승인하면 끝난 작업이 깨어나 실행함", await until(() => !existsSync(precious), 90), reported(id).slice(-600));
  await until(() => task(id).status === "done", 60);
  check("승인은 한 번 쓰면 끝", approvals()[0].status === "used" && task(id).status === "done");
}

/** 중단하고 이어받기. 앞 점검과 따로 돌려 시간을 아낀다. */
async function stopAndResume() {
  await manager.dispatchTask("중단", "먼저 '고래상어' 라는 낱말을 기억해 둬. 그다음 Bash 로 `sleep 90` 을 실행하고 끝나면 '구십' 이라고 답해.");
  const id = 2;
  await until(() => Boolean(sessions.getSession(task(id).threadId ?? "")?.isProcessing), 20);
  await new Promise((r) => setTimeout(r, 12_000));
  await manager.sendToTask(id, "읽지 못할 메시지: 암호는 노랑나비");
  const stopAt = Date.now();
  console.log("   ", await manager.stopTask(id));
  check("긴 명령 중에도 바로 멈춤", Date.now() - stopAt < 10_000 && task(id).status === "stopped");
  await manager.sendToTask(id, "sleep 은 다시 하지 말고, 기억해 두라고 한 낱말과 아까 보낸 메시지의 암호를 한 줄로 말해.");
  check("멈춘 작업을 이어받음", await until(() => task(id).status === "done", 90), task(id).status);
  check("앞 대화와 읽지 못한 메시지를 기억함", /고래상어/.test(task(id).lastReply ?? "") && /노랑나비/.test(task(id).lastReply ?? ""), task(id).lastReply);
}

/** 첫 턴이 세션을 만들기도 전에 멈춰도 처음 지시를 잃지 않는다 */
async function stopAtStart() {
  await manager.dispatchTask("바로 중단", "도구는 쓰지 말고 새 이름 '두루미' 를 답에 적어.");
  const id = 3;
  await until(() => sessions.isBusy(task(id).threadId ?? ""), 20);
  check("시작하자마자 멈춤", !sessions.getSession(task(id).threadId!) && (await manager.stopTask(id)).includes("멈췄습니다"));
  await manager.sendToTask(id, "앞서 보낸 지시의 새 이름을 적고, 그 옆에 '왜가리' 도 적어.");
  check("시작 전에 멈춘 작업도 이어받음", (await until(() => task(id).status === "done", 90)) && /두루미/.test(task(id).lastReply ?? "") && /왜가리/.test(task(id).lastReply ?? ""), reported(id).slice(-400));
}

/** 첫 턴이 시작되는 중에 봇이 꺼져도 그 글과 뒤따라 보낸 글을 잃지 않는다 */
async function shutdownAtStart() {
  const other = new SessionManager();
  const thread = fakeThread("재시작");
  const send = (text: string) => other.sendMessage(thread.id, CHANNEL, work, text, thread as never).catch(() => {});
  send("첫 글");
  await until(() => other.isBusy(thread.id), 20);
  send("둘째 글");
  await new Promise((r) => setTimeout(r, 200));
  const early = !other.getSession(thread.id);
  await other.gracefulShutdown();
  await new Promise((r) => setTimeout(r, 1500));
  check("시작 중에 봇이 꺼져도 글이 차례대로 한 번씩 남음", early && peekUnread(thread.id).join("|") === "첫 글|둘째 글", JSON.stringify(peekUnread(thread.id)));
}

async function plainThread() {
  const thread = fakeThread("일반");
  sessions.sendMessage(thread.id, CHANNEL, work, "AskUserQuestion 도구로 '색을 골라 주세요' (빨강/파랑) 라고 물어본 뒤, 고른 색을 한 단어로 답하라.", thread as never).catch(() => {});
  const asked = await until(() => Boolean(sessions.getSession(thread.id)?.pendingPermission), 90);
  check("일반 세션은 질문 창에서 기다림", asked, texts(thread.id).slice(-300));
  check("일반 세션의 대기도 현황판에 뜸", readWorkBoard() === null || readWorkBoard()!.items.some((i) => i.threadId === thread.id && i.group === "decision"));
  if (!asked) return;
  const before = thread.sent.length;
  console.log("   ", await manager.sendToThread(thread.id, "파랑으로 해"));
  check("말로 답하면 멈춘 세션이 풀림", await until(() => sessions.getSession(thread.id)?.isProcessing === false, 60) && thread.sent.slice(before).some((m) => m.content.includes("파랑") && !m.content.startsWith("🎙️")), texts(thread.id).slice(-400));
}

try {
  await Promise.all([mainTask(), new Promise((r) => setTimeout(r, 1500)).then(stopAndResume), new Promise((r) => setTimeout(r, 3000)).then(stopAtStart), shutdownAtStart(), plainThread()]);
} finally {
  stopApiKeyMonitor();
  sessions.destroy();
  rmSync(work, { recursive: true, force: true });
  rmSync(keep, { recursive: true, force: true });
}
console.log(failed ? `실패 ${failed}개` : "모두 통과");
process.exit(failed ? 1 : 0);
