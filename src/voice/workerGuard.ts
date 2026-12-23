/**
 * 음성으로 맡긴 작업은 사람이 누를 때까지 기다리지 않는다.
 * 위험한 행위만 승인 요청으로 남기고 건너뛰게 하며, 승인되면 그때 다시 실행하게 알린다.
 */
import { ActionRowBuilder, AttachmentBuilder, ButtonBuilder, ButtonStyle, type Client, type MessageActionRowComponentBuilder, type ThreadChannel } from "discord.js";
import type { PermissionResult } from "@anthropic-ai/claude-agent-sdk";
import { getConfig } from "../config.js";
import type { SessionManager } from "../claude/sessionManager.js";
import { classifyTool, missedRemoval } from "../claude/workerGuard/classify.js";
import type { ToolCall, WorkerGuard } from "../claude/workerGuard/port.js";
import { redact, RISK_LABEL, type GuardContext, type Verdict } from "../claude/workerGuard/types.js";
import { generateAudio } from "../utils/audioGenerator.js";
import { actionInput, fingerprint, keyMark, type Approval, type ApprovalStore } from "./approvals.js";
import type { BoardSound } from "./boardSound.js";
import type { HomeCam } from "./homeCam.js";
import type { NightMode } from "./nightMode.js";
import type { VoiceTask, VoiceTaskStore } from "./taskStore.js";
import { setWaitingSource } from "./workBoard.js";

const WATCH_MS = 60_000;
const FIRST_REMINDER_MS = 10 * 60_000;
const HOURLY_MS = 3600_000;
const HOURLY_REMINDERS = 6; // 이만큼 매시간 알린 뒤에는 6시간마다
const SLOW_MS = 6 * 3600_000;
const PENDING_KEEP_MS = 7 * 24 * 3600_000;
const SOUND_GAP_MS = 60_000;
const MAX_REMEMBERED_CALLS = 2_000;
const MAX_MESSAGE_CHARS = 1_900; // 결정한 뒤 결과 한 줄을 덧붙일 자리를 남긴다
const MAX_RISK_LINES = 6;
const MAX_RISK_CHARS = 220;

export interface GuardDeps {
  client: Client;
  sessions: SessionManager;
  tasks: VoiceTaskStore;
  approvals: ApprovalStore;
  night: Pick<NightMode, "status">;
  homeCam: Pick<HomeCam, "isAway">;
  sound: BoardSound;
  /** 워커에게 글을 전한다. 끝난 작업이면 다시 깨운다 */
  tell: (task: VoiceTask, askerThreadId: string, message: string) => Promise<void>;
  settle: (taskId: number) => void;
}

interface Reminder {
  at: number;
  count: number;
}

/** 다음 알림을 보낼 때가 됐는지 */
export function reminderDue(askedAt: number, last: Reminder | undefined, now: number): boolean {
  if (!last || last.count === 0) return now - askedAt >= FIRST_REMINDER_MS;
  return now - last.at >= (last.count <= HOURLY_REMINDERS ? HOURLY_MS : SLOW_MS);
}

export const describeRisks = (approval: Approval): string =>
  approval.risks.slice(0, MAX_RISK_LINES).map((r) => `${RISK_LABEL[r.kind]}: ${r.what}`).join(", ");

const elapsed = (ms: number): string => {
  const minutes = Math.round(ms / 60_000);
  return minutes < 60 ? `${minutes}분` : `${Math.floor(minutes / 60)}시간${minutes % 60 ? ` ${minutes % 60}분` : ""}`;
};

const WAITING_RULES = "기다리지 말고 나머지 일을 계속하라. 같은 일을 다른 방법으로 우회하지 마라. 이 명령에 안전한 부분이 섞여 있으면 그 부분만 따로 실행하라. 승인되면 메시지로 알려 주며, 그때 같은 명령을 그대로 다시 실행하면 된다. 끝낼 때까지 승인이 안 왔으면 마지막 줄 「결정필요:」에 무엇을 승인해야 하는지 적고 턴을 끝내라.";

export class VoiceWorkerGuard implements WorkerGuard {
  /** 이미 판정해 통과시킨 호출 (도구 호출 id → 사용자가 승인한 것인지) */
  private readonly passed = new Map<string, boolean>();
  /** 일반 세션의 승인 창 알림 기록 */
  private readonly windowReminders = new Map<string, Reminder>();
  private readonly posting = new Set<string>();
  private lastSoundAt = 0;

  constructor(private readonly deps: GuardDeps) {}

  start(): void {
    setWaitingSource(() => this.waiting());
    setInterval(() => this.watch().catch((err) => console.error("[guard] watch failed:", err)), WATCH_MS).unref();
    // 승인을 듣고도 실행하지 않고 끝낸 작업에는 다시 묻지 않는다
    for (const approval of this.deps.approvals.pending().filter((a) => a.reasked)) {
      const status = this.deps.tasks.get(approval.taskId)?.status;
      if (status === "done" || status === "stopped" || !status) this.deps.approvals.update(approval.id, { status: "expired" });
    }
  }

  // ───────────── 판정 ─────────────

  private rootOf(threadId: string): string {
    return this.deps.sessions.getParentThreadId(threadId) ?? threadId;
  }

  private isAssistant(threadId: string): boolean {
    return this.rootOf(threadId) === this.deps.tasks.voiceThreadId;
  }

  private taskOf(threadId: string): VoiceTask | undefined {
    return this.deps.tasks.findByThread(this.rootOf(threadId));
  }

  covers(threadId: string): boolean {
    return this.isAssistant(threadId) || Boolean(this.taskOf(threadId));
  }

  private contextOf(threadId: string, cwd: string): GuardContext {
    return { cwd, startedAt: this.taskOf(threadId)?.startedAt ?? Date.now() };
  }

  beforeTool(threadId: string, call: ToolCall): string | null {
    if (!this.covers(threadId)) return null;
    if (call.toolName === "AskUserQuestion") {
      return this.isAssistant(threadId)
        ? "선택 창은 쓸 수 없다. 답변 문장에서 말로 물어라."
        : "사용자가 자리에 없어 선택 창에 답할 수 없다. 추천안으로 진행하고 고른 이유를 보고에 적어라. 꼭 사용자가 정해야 하면 마지막 줄 「결정필요:」에 적고 턴을 끝내라.";
    }
    let verdict: Verdict;
    try {
      verdict = classifyTool(call.toolName, call.input, this.contextOf(threadId, call.cwd));
    } catch (err) {
      console.error("[guard] classify failed:", err);
      verdict = { action: "rewrite", reason: "명령을 해석하지 못함" };
    }
    if (verdict.action === "allow") return this.pass(call.toolUseId, false);
    if (verdict.action === "rewrite") {
      console.log(`[guard] rewrite ${threadId}: ${verdict.reason}`);
      return `[실행 안 함] 무엇을 지우거나 바꾸는지 실행 전에 알 수 없다(${verdict.reason}). 사용자가 거절한 것이 아니다. 대상 경로를 변수나 명령 치환 없이 글자 그대로 적어 다시 실행하면 안전한 대상은 바로 통과한다.`;
    }
    if (this.isAssistant(threadId)) {
      return `[실행 안 함] 음성 비서는 이 일을 직접 할 수 없다(${verdict.risks.map((r) => RISK_LABEL[r.kind]).join(", ")}). dispatch_task 로 맡겨라. 승인은 사용자가 디스코드에서 한다.`;
    }
    return this.hold(threadId, call, verdict);
  }

  private hold(threadId: string, call: ToolCall, verdict: Extract<Verdict, { action: "approve" }>): string | null {
    const { approvals } = this.deps;
    const task = this.taskOf(threadId)!;
    const key = fingerprint(call.toolName, call.input, call.cwd, verdict.evidence);
    const known = approvals.current(task.id, key);
    if (known?.status === "approved") {
      approvals.update(known.id, { status: "used" });
      console.log(`[guard] task #${task.id} runs approved ${known.id}`);
      return this.pass(call.toolUseId, true);
    }
    if (known?.status === "denied") return "[거절됨] 사용자가 이 행위를 거절했다. 다시 시도하거나 우회하지 말고, 이것 없이 할 수 있는 나머지 일을 마쳐라.";
    if (known) return `[승인 대기] 이미 승인을 요청해 둔 행위다. ${WAITING_RULES}`;
    const approval = approvals.add({
      key,
      askerThreadId: threadId,
      taskThreadId: task.threadId!,
      taskId: task.id,
      title: task.title,
      toolName: call.toolName,
      input: call.input,
      cwd: call.cwd,
      evidence: verdict.evidence,
      risks: verdict.risks,
    });
    console.log(`[guard] task #${task.id} needs approval ${approval.id}: ${verdict.risks.map((r) => r.kind).join(",")}`);
    void this.announce(approval.id);
    return `[승인 대기] 사람 승인이 필요한 행위라 실행하지 않고 사용자에게 승인을 요청했다(${describeRisks(approval)}). 사용자가 거절한 것이 아니다. ${WAITING_RULES} 무엇을 누구에게(어디에) 하려는 것인지 이 스레드에 한 줄로 적어라.`;
  }

  private pass(toolUseId: string, approved: boolean): null {
    this.passed.set(toolUseId, approved);
    if (this.passed.size > MAX_REMEMBERED_CALLS) this.passed.delete(this.passed.keys().next().value!);
    return null;
  }

  canUse(threadId: string, call: ToolCall, reason = ""): PermissionResult {
    if (!this.passed.has(call.toolUseId)) {
      const message = this.beforeTool(threadId, call);
      if (message) return { behavior: "deny", message };
    }
    const approved = this.passed.get(call.toolUseId);
    if (!approved && call.toolName === "Bash" && /\brm\b|삭제|delet|remov/i.test(reason) && this.missedRemoval(threadId, call)) {
      return { behavior: "deny", message: "[실행 안 함] 명령 안의 지우는 부분을 확인하지 못했다. 사용자가 거절한 것이 아니다. 지우는 명령만 따로 떼어 경로를 글자 그대로 적어 실행하라." };
    }
    console.log(`[guard] auto-allowed ${call.toolName} in ${threadId}: ${reason.slice(0, 160)}`);
    return { behavior: "allow", updatedInput: call.input };
  }

  private missedRemoval(threadId: string, call: ToolCall): boolean {
    try {
      return missedRemoval(String(call.input.command ?? ""), this.contextOf(threadId, call.cwd));
    } catch {
      return true;
    }
  }

  turnEnded(threadId: string): void {
    const task = this.deps.tasks.findByThread(threadId);
    if (task) this.deps.settle(task.id);
  }

  sessionClosed(threadId: string): void {
    const task = this.deps.tasks.findByThread(threadId);
    if (task) this.expireTask(task.id);
  }

  userSpoke(threadId: string): void {
    const task = this.taskOf(threadId);
    if (task) this.deps.approvals.forgetDenied(task.id);
  }

  // ───────────── 결정 ─────────────

  decide(id: string, allow: boolean, mark: string): string | null {
    const approval = this.deps.approvals.get(id);
    if (approval?.status !== "pending" || keyMark(approval) !== mark) return null;
    const task = this.deps.tasks.get(approval.taskId);
    this.deps.approvals.update(id, { status: allow ? "approved" : "denied", decidedAt: Date.now() });
    console.log(`[guard] approval ${id} ${allow ? "approved" : "denied"}`);
    if (!task) return "작업 기록이 없어 전하지 못했습니다.";
    if (allow) this.deliverApproval(approval, task);
    else if (this.isWorking(approval)) {
      this.tell(task, approval, `[거절됨] 사용자가 아래 행위를 거절했다. 이것 없이 할 수 있는 나머지 일을 마쳐라.\n${actionInput(approval.toolName, approval.input)}`);
    }
    return allow ? "✅ 승인했습니다. 작업에 이어서 실행하라고 전했습니다." : "🚫 거절했습니다.";
  }

  private isWorking(approval: Approval): boolean {
    return [approval.askerThreadId, approval.taskThreadId].some((id) => this.deps.sessions.isBusy(id));
  }

  private deliverApproval(approval: Approval, task: VoiceTask): void {
    this.tell(task, approval, `[승인됨] 사용자가 아래 행위를 승인했다. 작업 폴더가 ${approval.cwd} 인 상태에서 아래 내용을 글자 하나 바꾸지 말고 한 번만 실행한 뒤 남은 일을 이어서 하라. 작업 폴더가 다르면 먼저 cd 만 따로 실행하라. 이미 실행했거나 더는 필요 없으면 실행하지 말고 그렇다고 적어라.\n도구: ${approval.toolName}\n${actionInput(approval.toolName, approval.input)}`);
  }

  private tell(task: VoiceTask, approval: Approval, message: string): void {
    this.deps.tell(task, approval.askerThreadId, message).catch((err) => console.error(`[guard] telling task #${task.id} failed:`, err));
  }

  /** 음성으로는 거절만 할 수 있다 */
  rejectTask(taskId: number): number {
    const waiting = this.deps.approvals.pending(taskId);
    waiting.forEach((a) => {
      this.decide(a.id, false, keyMark(a));
      void this.closeMessage(a, "🚫 음성으로 거절했습니다.");
    });
    return waiting.length;
  }

  /** 작업을 멈추면 그 작업의 승인 요청은 뜻을 잃는다 */
  expireTask(taskId: number): void {
    const { approvals } = this.deps;
    approvals.pending(taskId).forEach((a) => {
      approvals.update(a.id, { status: "expired" });
      void this.closeMessage(a, "작업을 멈춰 이 승인 요청은 닫았습니다.");
    });
    approvals.unused().filter((a) => a.taskId === taskId).forEach((a) => approvals.update(a.id, { status: "expired" }));
  }

  // ───────────── 알림 ─────────────

  private get mention(): { content: string; allowedMentions: { users: string[] } } {
    const userId = getConfig().allowed_users[0];
    return { content: userId ? `<@${userId}> ` : "", allowedMentions: { users: userId ? [userId] : [] } };
  }

  private async thread(threadId: string): Promise<ThreadChannel | null> {
    const channel = await this.deps.client.channels.fetch(threadId).catch(() => null);
    if (!channel?.isThread()) return null;
    if (channel.archived) await channel.setArchived(false).catch(() => {});
    return channel;
  }

  private async announce(id: string): Promise<void> {
    const approval = this.deps.approvals.get(id);
    if (!approval || this.posting.has(id)) return;
    this.posting.add(id);
    try {
      const thread = await this.thread(approval.taskThreadId);
      if (!thread) throw new Error("thread not found");
      const message = await thread.send(this.approvalMessage(approval));
      this.deps.approvals.update(id, { messageId: message.id });
      // 올리는 사이 음성으로 거절했거나 작업을 멈췄다
      if (this.deps.approvals.get(id)?.status !== "pending") await message.edit({ components: [] });
      else await this.speak(`맡긴 일 「${approval.title}」에 승인이 필요해요. 디스코드에서 확인해 주세요.`);
    } catch (err) {
      console.error(`[guard] posting approval ${id} failed, will retry:`, err instanceof Error ? err.message : err);
    } finally {
      this.posting.delete(id);
    }
  }

  private approvalMessage(approval: Approval) {
    const { content, allowedMentions } = this.mention;
    const action = redact(approval.toolName === "Bash" ? String(approval.input.command ?? "") : JSON.stringify(approval.input, null, 2));
    const evidence = redact(approval.evidence);
    const riskLines = approval.risks.map((r) => `**${RISK_LABEL[r.kind]}**: ${r.what.replaceAll("`", "'")}`);
    const shown = riskLines.slice(0, MAX_RISK_LINES).map((line) => `- ${line}`.slice(0, MAX_RISK_CHARS));
    const more = riskLines.length > MAX_RISK_LINES ? [`- 그 밖에 ${riskLines.length - MAX_RISK_LINES}건`] : [];
    const again = approval.reasked ? "앞서 승인하셨지만 실행 전에 봇이 다시 시작돼 한 번 더 여쭙니다" : "작업은 기다리지 않고 나머지를 계속합니다";
    const head = `${content}**승인이 필요합니다** (${again})`;
    const top = [head, ...shown, ...more, `-# ${approval.toolName} · ${approval.cwd.slice(0, 150)}`];
    const whole = [...top, `\`\`\`\n${action}\n\`\`\``].join("\n");
    const riskCut = more.length > 0 || riskLines.some((line) => line.length + 2 > MAX_RISK_CHARS);
    const inline = whole.length <= MAX_MESSAGE_CHARS && !action.includes("```");
    // 글에 다 담지 못한 것은 잘라 내지 않고 파일로 붙인다
    const files = [
      ...(inline ? [] : [{ name: "action.txt", text: action }]),
      ...(evidence ? [{ name: "files-it-reads.txt", text: evidence }] : []),
      ...(riskCut ? [{ name: "risks.txt", text: riskLines.join("\n") }] : []),
    ].map(({ name, text }) => new AttachmentBuilder(Buffer.from(text, "utf-8"), { name }));
    const notes = [
      ...(inline ? [] : ["실행하려는 전체 내용은 첨부 파일에 있습니다."]),
      ...(evidence ? ["-# 이 명령이 읽는 파일의 내용도 첨부했습니다."] : []),
    ];
    const button = (allow: boolean) => new ButtonBuilder()
      .setCustomId(`guard:${allow ? "allow" : "deny"}:${approval.id}:${keyMark(approval)}`)
      .setLabel(allow ? "승인" : "거절")
      .setStyle(allow ? ButtonStyle.Success : ButtonStyle.Danger);
    return {
      content: [inline ? whole : top.join("\n"), ...notes].join("\n").slice(0, 2_000),
      allowedMentions,
      components: [new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(button(true), button(false))],
      ...(files.length > 0 ? { files } : {}),
    };
  }

  private async closeMessage(approval: Approval, note: string): Promise<void> {
    if (!approval.messageId) return;
    try {
      const thread = await this.thread(approval.taskThreadId);
      const message = await thread?.messages.fetch(approval.messageId);
      await message?.edit({ content: `${message.content}\n${note}`.slice(0, 2_000), components: [], allowedMentions: { parse: [] } });
    } catch (err) {
      console.error(`[guard] closing approval message failed:`, err instanceof Error ? err.message : err);
    }
  }

  /** 집에 있고 야간 모드가 아닐 때만 아이패드로 알린다 */
  private async speak(text: string): Promise<void> {
    if (this.deps.homeCam.isAway() || this.deps.night.status().on || Date.now() - this.lastSoundAt < SOUND_GAP_MS) return;
    this.lastSoundAt = Date.now();
    const audio = await generateAudio(text).catch(() => null);
    if (audio) this.deps.sound.play([audio]);
  }

  /** 디스코드 스레드마다 지금 사용자 승인을 기다리는 것 (현황판의 결정 필요) */
  waiting(): Map<string, string> {
    const texts = new Map<string, string>();
    for (const [threadId, session] of this.deps.sessions.getAllSessions()) {
      const { pendingPermission } = session;
      if (pendingPermission) texts.set(this.rootOf(threadId), pendingPermission.isQuestion ? "질문에 답을 기다리고 있습니다" : `${pendingPermission.toolName} 실행 승인을 기다리고 있습니다`);
    }
    for (const approval of this.deps.approvals.pending()) {
      const before = texts.get(approval.taskThreadId);
      texts.set(approval.taskThreadId, before ? `${before}, ${describeRisks(approval)}` : `승인 대기: ${describeRisks(approval)}`);
    }
    return texts;
  }

  /** 1분마다: 못 올린 승인 글을 다시 올리고, 오래 기다린 것을 다시 알린다 */
  private async watch(now = Date.now()): Promise<void> {
    const { approvals } = this.deps;
    for (const approval of approvals.pending()) {
      if (now - approval.askedAt > PENDING_KEEP_MS) {
        approvals.update(approval.id, { status: "expired" });
        await this.closeMessage(approval, "7일 동안 답이 없어 닫았습니다.");
      } else if (!approval.messageId) await this.announce(approval.id);
    }
    if (this.deps.night.status().on) return; // 밤에는 다시 알리지 않는다. 처음 알림은 이미 갔다
    await this.remindApprovals(now);
    await this.remindWindows(now);
  }

  private async remindApprovals(now: number): Promise<void> {
    const { approvals } = this.deps;
    const due = approvals.pending().filter((a) => a.messageId && reminderDue(a.askedAt, { at: a.remindedAt ?? 0, count: a.reminders }, now));
    for (const threadId of new Set(due.map((a) => a.taskThreadId))) {
      const mine = due.filter((a) => a.taskThreadId === threadId);
      const oldest = Math.min(...mine.map((a) => a.askedAt));
      const links = mine.slice(0, 5).map((a) => `- ${describeRisks(a).slice(0, 250)}`);
      const sent = await this.remind(threadId, [`⏰ 승인을 ${elapsed(now - oldest)}째 기다리고 있습니다. 위 승인 버튼을 눌러 주세요.`, ...links].join("\n"), mine[0].messageId);
      if (!sent) continue;
      if (mine.some((a) => a.reminders === 0)) await this.speak(`맡긴 일 「${mine[0].title}」이 아직 승인을 기다리고 있어요.`);
      mine.forEach((a) => approvals.update(a.id, { remindedAt: now, reminders: a.reminders + 1 }));
    }
  }

  /** 디스코드에서 직접 연 세션의 승인 창도 10분 넘게 방치되면 알린다 */
  private async remindWindows(now: number): Promise<void> {
    const open = [...this.deps.sessions.getAllSessions()].flatMap(([threadId, s]) => (s.pendingPermission ? [{ threadId, pending: s.pendingPermission }] : []));
    const alive = new Set(open.map((o) => o.pending.toolUseId));
    [...this.windowReminders.keys()].filter((id) => !alive.has(id)).forEach((id) => this.windowReminders.delete(id));
    for (const { threadId, pending } of open) {
      const last = this.windowReminders.get(pending.toolUseId);
      if (!reminderDue(pending.askedAt, last, now)) continue;
      const what = pending.isQuestion ? "질문에 답을" : "실행 승인을";
      if (await this.remind(threadId, `⏰ ${what} ${elapsed(now - pending.askedAt)}째 기다리며 멈춰 있습니다.`)) {
        this.windowReminders.set(pending.toolUseId, { at: now, count: (last?.count ?? 0) + 1 });
      }
    }
  }

  private async remind(threadId: string, text: string, replyTo?: string): Promise<boolean> {
    try {
      const thread = await this.thread(threadId);
      if (!thread) return false;
      const { content, allowedMentions } = this.mention;
      await thread.send({ content: `${content}${text}`.slice(0, 1_950), allowedMentions, ...(replyTo ? { reply: { messageReference: replyTo, failIfNotExists: false } } : {}) });
      return true;
    } catch (err) {
      console.error(`[guard] reminder in ${threadId} failed:`, err instanceof Error ? err.message : err);
      return false;
    }
  }
}
