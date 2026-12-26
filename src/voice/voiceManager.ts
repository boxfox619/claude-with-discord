/**
 * 음성 비서: 디스코드 스레드 하나에 붙은 대화 세션(소넷)이 작업을 다른 스레드(워커)에 맡기고 관리한다.
 * 아이패드 시리 단축어 → HTTP(voiceHttp) → ask() → 음성 스레드 세션 → 답을 소리로 돌려준다.
 */
import { peekUnread } from "../claude/unreadMessages.js";
import { ApprovalStore, type Approval } from "./approvals.js";
import type { BoardSound } from "./boardSound.js";
import { describeRisks, VoiceWorkerGuard } from "./workerGuard.js";
import type { HomeCam } from "./homeCam.js";
import type { NightMode } from "./nightMode.js";
import type { Client, ThreadChannel } from "discord.js";
import { ChannelType } from "discord.js";
import { mkdirSync } from "fs";
import { resolve } from "path";
import { getConfig } from "../config.js";
import type { SessionManager } from "../claude/sessionManager.js";
import type { VoiceConfig } from "../types.js";
import { VoiceTaskStore, type VoiceTask } from "./taskStore.js";
import { getMessageStore } from "../db/messageStore.js";
import { createVoiceMcpServer } from "./voiceTools.js";
import { VOICE_SYSTEM_PROMPT } from "./voicePrompt.js";
import { chooseWorkerModel } from "./workerModel.js";

const DEFAULTS = {
  // 음성 도구만 싣는 가벼운 세션으로 견준 결과(12-23): 작업 맡기기 8.7초(5-5) → 3.9초(5-6). haiku 는 더 빠르지만 현황을 틀리게 말했다
  model: "claude-sonnet-5-6",
  // 말하는 중에 요약이 걸리면 답이 15~50초 늦는다(12-22 실측).
  // 그래서 이 기준은 넉넉히 두고, 줄이는 일은 조용할 때 하는 미리 압축에 맡긴다 (기본 문맥은 5천 토큰)
  auto_compact_window: 200_000,
  idle_compact_after_ms: 5 * 60_000,
  idle_compact_min_tokens: 40_000,
  max_running_tasks: 3,
  reply_timeout_ms: 50_000,
};
/** 비서 세션의 작업 폴더. 상위 폴더의 CLAUDE.md 는 settingSources 를 비워 읽지 않는다 */
const VOICE_HOME = resolve(process.cwd(), "data", "voice-home");
const VOICE_THREAD_NAME = "🎙️ 음성 비서";
const THREAD_ARCHIVE_MINUTES = 10080; // 1주
const BUSY_WAIT_MS = 20_000;
const IDLE_POLL_MS = 100;
const STOP_WAIT_MS = 10_000;
const STOP_RETRY_MS = 1_500;
const MAX_CUT_TEXTS = 3;
const CUT_TEXT_KEEP_MS = 60_000;
const UNHEARD_KEEP_MS = 15_000;
const ANNOUNCE_CHARS = 300;
const MAX_INPUT_CHARS = 2000;
const BUSY_REPLY = "앞 일을 아직 정리하고 있어요. 잠시 뒤에 다시 말해 주세요.";
const TIMEOUT_REPLY = "생각이 길어지고 있어요. 끝나면 디스코드 음성 비서 스레드에 남겨 둘게요.";
const RESTART_NOTE = "봇이 다시 시작돼 멈췄습니다. 이어서 하려면 후속 지시를 보내세요.";
/** 재시작 뒤 이어가는 작업이 결과 없이 끝났는지 확인하는 간격 */
const RESUME_WATCH_MS = 30_000;
const MODEL_LIST_WAIT_MS = 3_000;

export interface VoiceReply {
  reply: string;
  timedOut: boolean;
  /** 새 말이 들어와 그만둔 답이다. 읽지 않는다 */
  cancelled?: boolean;
  elapsedMs: number;
  contextTokens?: number;
}

interface AskTurn {
  text: string;
  cancelled: boolean;
  /** 앞 답을 소리로 읽는 도중에 끊고 한 말 */
  cutOff: boolean;
  /** 답을 쓰는 도중의 글 (첫 문장 소리를 미리 만들려고) */
  onPartialText?: (text: string) => void;
  resolve: (text: string | null) => void;
}

interface PendingAsk {
  started: boolean;
  onPartialText?: (text: string) => void;
  resolve: (text: string | null) => void;
}

/** 글 보고용 끝줄(결정필요: …)은 소리로 읽지 않는다 */
const stripStatusLines = (text: string) => text.replace(/^\s*결정필요:.*$/gm, "").trim();

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class VoiceManager {
  private readonly store = new VoiceTaskStore();
  private readonly approvals = new ApprovalStore();
  private readonly guard: VoiceWorkerGuard;
  private readonly lastText = new Map<string, string>();
  private pendingAsk: PendingAsk | null = null;
  private askChain: Promise<unknown> = Promise.resolve();
  private turns: AskTurn[] = [];
  private cutTexts: { text: string; at: number }[] = []; // 답을 끊고 새로 말해서, 다음 말과 합칠 앞말
  private unheard: { text: string; at: number } | null = null; // 방금 답을 만든 말. 소리가 나가기 전에 이어 말하면 합친다
  private idleTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly client: Client,
    private readonly sessions: SessionManager,
    readonly nightMode: NightMode,
    readonly homeCam: HomeCam,
    sound: BoardSound,
  ) {
    this.guard = new VoiceWorkerGuard({
      client,
      sessions,
      tasks: this.store,
      approvals: this.approvals,
      night: nightMode,
      homeCam,
      sound,
      tell: (task, asker, message) => this.tellWorker(task, asker, message),
      settle: (id) => this.settleTask(id),
    });
    sessions.setWorkerGuard(this.guard); // 끊긴 작업을 이어가기 전에 걸려 있어야 한다
  }

  private get config(): VoiceConfig & typeof DEFAULTS {
    return { ...DEFAULTS, ...(getConfig().voice as VoiceConfig) };
  }

  private get projectPath(): string {
    const path = getConfig().channel_project_map[this.config.dispatch_channel_id];
    if (!path) throw new Error("voice.dispatch_channel_id 가 channel_project_map 에 없습니다");
    return path;
  }

  async start(): Promise<void> {
    const thread = await this.ensureVoiceThread();
    this.registerProfile(thread.id);
    this.sessions.onMessage((threadId, role, content) => this.onSessionMessage(threadId, role, content));
    this.recoverAfterRestart();
    this.guard.start();
    this.sessions.prewarmVoice(thread);
    console.log(`[voice] Ready — voice thread ${thread.id}`);
  }

  private registerProfile(threadId: string): void {
    mkdirSync(VOICE_HOME, { recursive: true });
    this.sessions.setVoiceProfile({
      threadId,
      cwd: VOICE_HOME,
      systemPrompt: VOICE_SYSTEM_PROMPT,
      model: this.config.model,
      autoCompactWindow: this.config.auto_compact_window,
      createMcpServer: () => createVoiceMcpServer(this),
      onPartialText: (text) => { if (this.pendingAsk?.started) this.pendingAsk.onPartialText?.(stripStatusLines(text)); },
    });
  }

  // ───────────── 음성 대화 ─────────────

  /** 말 한 번 → 답 한 번. 동시에 들어오면 차례로 처리한다 */
  ask(text: string, options: { cutOff?: boolean; onPartialText?: (text: string) => void } = {}): Promise<VoiceReply> {
    const turn: AskTurn = { text: text.trim().slice(0, MAX_INPUT_CHARS), cancelled: false, cutOff: Boolean(options.cutOff), onPartialText: options.onPartialText, resolve: () => {} };
    this.turns = [...this.turns, turn];
    const run = this.askChain
      .then(() => this.askOnce(turn))
      .finally(() => { this.turns = this.turns.filter((t) => t !== turn); });
    this.askChain = run.catch(() => undefined);
    return run;
  }

  /**
   * 하던 답을 그만둔다. keep 이면 끊긴 말을 기억했다가 다음 말과 합쳐 답한다 (생각하는 동안 말을 이어 한 경우).
   * 이미 맡긴 일이나 보낸 글은 되돌리지 않는다.
   */
  cancel(keep: boolean): void {
    const open = this.turns.filter((t) => !t.cancelled);
    if (!keep) this.cutTexts = [];
    if (open.length === 0) {
      // 글은 다 만들었지만 소리를 만들던 중이라 사용자는 답을 듣지 못했다
      if (keep && this.unheard && Date.now() - this.unheard.at < UNHEARD_KEEP_MS) this.cutTexts = [...this.cutTexts, this.unheard].slice(-MAX_CUT_TEXTS);
      this.unheard = null;
      return;
    }
    if (keep) this.cutTexts = [...this.cutTexts, ...open.map((t) => ({ text: t.text, at: Date.now() }))].slice(-MAX_CUT_TEXTS);
    open.forEach((t) => {
      t.cancelled = true;
      t.resolve(null);
    });
    console.log(`[voice] cancelled ${open.length} turn(s)${keep ? ", merging into the next" : ""}`);
  }

  /** 방금 만든 답을 화면으로 보냈다 */
  markDelivered(): void {
    this.unheard = null;
  }

  /** 「클로드」가 들렸다. 뒤따르는 말이 확정되기 전에 비서를 띄워 둔다 */
  warmUp(): void {
    this.ensureVoiceThread()
      .then((thread) => this.sessions.prewarmVoice(thread))
      .catch((err) => console.error("[voice] warm-up failed:", err));
  }

  private async askOnce(turn: AskTurn): Promise<VoiceReply> {
    const startedAt = Date.now();
    const cancelled = (): VoiceReply => ({ reply: "", timedOut: false, cancelled: true, elapsedMs: Date.now() - startedAt });
    if (turn.cancelled) return cancelled();
    const thread = await this.ensureVoiceThread();
    this.cancelIdleCompact();
    await this.waitUntilIdle(thread.id, () => turn.cancelled);
    if (turn.cancelled) return cancelled();
    // 아직 앞 일(시간 초과된 턴·압축)이 안 끝났으면 대기열에 넣지 않는다 — 넣으면 이번 답이 아닌 앞 답을 읽게 된다
    if (this.sessions.getSession(thread.id)?.isProcessing) {
      return { reply: BUSY_REPLY, timedOut: true, elapsedMs: Date.now() - startedAt };
    }

    const announced = this.unannouncedTasks();
    const waiting = this.approvals.pending().filter((a) => !a.announced);
    const prompt = this.buildPrompt(turn, announced, waiting, this.cutTexts.filter((c) => Date.now() - c.at < CUT_TEXT_KEEP_MS).map((c) => c.text));
    this.cutTexts = [];
    thread.send(`🎙️ ${turn.text}`).catch(() => {}); // 기록용이라 기다리지 않는다

    const answer = new Promise<string | null>((resolve) => { turn.resolve = resolve; });
    const pending: PendingAsk = { started: false, onPartialText: turn.onPartialText, resolve: turn.resolve };
    this.pendingAsk = pending;
    this.sessions
      .sendMessage(thread.id, thread.parentId!, this.projectPath, prompt, thread)
      .catch((err) => console.error("[voice] sendMessage failed:", err))
      .finally(() => {
        if (pending.started) pending.resolve(this.lastText.get(thread.id) ?? null);
      });

    const timeout = sleep(this.config.reply_timeout_ms).then(() => undefined);
    const result = await Promise.race([answer, timeout]);
    if (this.pendingAsk === pending) this.pendingAsk = null;
    if (turn.cancelled) {
      await this.stopTurn(thread.id);
      this.scheduleIdleCompact(thread);
      return cancelled();
    }
    const timedOut = result === undefined;
    if (!timedOut) {
      announced.forEach((t) => this.store.update(t.id, { announced: true }));
      waiting.forEach((a) => this.approvals.update(a.id, { announced: true }));
    }
    this.scheduleIdleCompact(thread);

    const spoken = result ? stripStatusLines(result) : "";
    const reply = timedOut ? TIMEOUT_REPLY : spoken || "답을 받지 못했어요. 디스코드를 확인해 주세요.";
    const contextTokens = this.sessions.getSession(thread.id)?.contextTokens;
    const elapsedMs = Date.now() - startedAt;
    this.unheard = { text: turn.text, at: Date.now() };
    console.log(`[voice] reply in ${elapsedMs}ms (timedOut=${timedOut}, context=${contextTokens ?? "?"} tokens)`);
    return { reply, timedOut, elapsedMs, contextTokens };
  }

  /** 끊으라는 신호가 턴이 시작되기 직전에 닿으면 무시되므로, 멈출 때까지 다시 보낸다 */
  private async stopTurn(threadId: string): Promise<void> {
    const deadline = Date.now() + STOP_WAIT_MS;
    while (this.sessions.getSession(threadId)?.isProcessing && Date.now() < deadline) {
      await this.sessions.interruptVoice();
      const retryAt = Date.now() + STOP_RETRY_MS;
      while (this.sessions.getSession(threadId)?.isProcessing && Date.now() < retryAt) await sleep(IDLE_POLL_MS);
    }
  }

  private buildPrompt({ text, cutOff }: AskTurn, finished: VoiceTask[], waiting: Approval[], cutTexts: string[]): string {
    const now = new Date().toLocaleString("ko-KR", { timeZone: "Asia/Seoul", dateStyle: "full", timeStyle: "short" });
    const parts = [`[지금 ${now}]`];
    if (finished.length > 0) {
      const lines = finished.map((t) => `- #${t.id} 「${t.title}」(${t.status}): ${(t.lastReply ?? "").slice(0, ANNOUNCE_CHARS)}`);
      parts.push(`[그 사이 끝난 맡긴 일]\n${lines.join("\n")}`);
    }
    if (waiting.length > 0) {
      const lines = waiting.map((a) => `- #${a.taskId} 「${a.title}」: ${describeRisks(a).slice(0, ANNOUNCE_CHARS)}`);
      parts.push(`[승인을 기다리는 일]\n${lines.join("\n")}`);
    }
    if (cutTexts.length > 0) {
      parts.push(`[답을 듣기 전에 이어서 말함]\n앞말: ${cutTexts.map((t) => `「${t}」`).join(" ")}\n앞말에 답하던 것은 끊겼다. 아래 새 말과 합쳐 한 번에 답하라. 앞말로 이미 한 일(맡기기, 글 보내기)은 되풀이하지 말고, 했는지 불확실하면 list_tasks 로 확인하라. 새 말이 앞말을 바꾸거나 취소하는 뜻이면 새 말을 따른다.`);
    } else if (cutOff) {
      parts.push("[네가 말하는 도중에 끊고 말함. 앞 답을 끝까지 듣지 않았다]");
    }
    parts.push(text);
    return parts.join("\n\n");
  }

  private unannouncedTasks(): VoiceTask[] {
    return this.store.all().filter((t) => !t.announced && (t.status === "done" || t.status === "failed"));
  }

  private async waitUntilIdle(threadId: string, isCancelled: () => boolean): Promise<void> {
    const deadline = Date.now() + BUSY_WAIT_MS;
    while (this.sessions.getSession(threadId)?.isProcessing && Date.now() < deadline && !isCancelled()) await sleep(IDLE_POLL_MS);
  }

  private onSessionMessage(threadId: string, role: "user" | "assistant" | "system", content: string): void {
    if (role === "user") {
      this.lastText.delete(threadId);
      if (threadId === this.store.voiceThreadId && this.pendingAsk) this.pendingAsk.started = true;
      // 대기열에 있던 후속 지시가 이제 시작됐거나, 끝난·멈춘 작업에 디스코드에서 직접 말을 걸었다
      const task = this.store.findByThread(threadId);
      if (task && task.status !== "running") {
        this.store.update(task.id, { status: "running", finishedAt: undefined });
      }
      return;
    }
    if (role === "assistant") {
      this.lastText.set(threadId, content);
      return;
    }
    // role === "system": 한 턴이 끝났다
    if (threadId === this.store.voiceThreadId) {
      if (this.pendingAsk?.started) this.pendingAsk.resolve(this.lastText.get(threadId) ?? null);
      return;
    }
    const task = this.store.findByThread(threadId);
    if (task && task.status === "running") this.finishTask(task, "done");
  }

  // ───────────── 쉬는 동안 압축 ─────────────

  private cancelIdleCompact(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }

  private scheduleIdleCompact(thread: ThreadChannel): void {
    this.cancelIdleCompact();
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      const session = this.sessions.getSession(thread.id);
      if (!session || session.isProcessing) return;
      if ((session.contextTokens ?? 0) < this.config.idle_compact_min_tokens) return;
      console.log(`[voice] Idle compact (${session.contextTokens} tokens)`);
      this.sessions.compactSession(thread.id, thread).catch((err) => console.error("[voice] Idle compact failed:", err));
    }, this.config.idle_compact_after_ms);
  }

  // ───────────── 맡긴 작업 ─────────────

  async dispatchTask(title: string, instructions: string, model?: string): Promise<{ ok: boolean; text: string }> {
    const choice = await chooseWorkerModel(model, () => this.knownModelIds());
    if (!choice.ok) return { ok: false, text: choice.error };
    const task = this.store.add(title, instructions, choice.model);
    await this.pump();
    const current = this.store.get(task.id)!;
    const modelNote = `모델 ${this.modelLabel(current)}`;
    const text = current.status === "queued"
      ? `작업 #${task.id} 을 대기열에 넣었습니다 (동시에 ${this.config.max_running_tasks}개까지 돌림, ${modelNote}).`
      : `작업 #${task.id} 을 시작했습니다 (스레드 ${current.threadId}, ${modelNote}).`;
    return { ok: true, text };
  }

  /** 작업에 고른 모델, 없으면 설정의 worker_model */
  private workerModel(task: VoiceTask): string | undefined {
    return task.model ?? this.config.worker_model;
  }

  modelLabel(task: VoiceTask): string {
    return this.workerModel(task) ?? "기본값";
  }

  /** 지금 음성 세션의 CLI 가 아는 전체 모델 ID. 읽지 못하면 null */
  private async knownModelIds(): Promise<string[] | null> {
    const voiceThreadId = this.store.voiceThreadId;
    const query = voiceThreadId ? this.sessions.getSession(voiceThreadId)?.query : undefined;
    if (!query) return null;
    try {
      const models = await Promise.race([query.supportedModels(), sleep(MODEL_LIST_WAIT_MS).then(() => null)]);
      if (!models) return null;
      // resolvedModel(별칭이 가리키는 전체 ID)은 SDK 타입에 아직 없다
      const ids = models.flatMap((m) => [m.value, (m as { resolvedModel?: string }).resolvedModel ?? ""]);
      const fullIds = [...new Set(ids.filter((id) => id.startsWith("claude-")))];
      return fullIds.length > 0 ? fullIds : null;
    } catch (err) {
      console.error("[voice] Failed to list models:", err);
      return null;
    }
  }

  listTasks(includeFinished: boolean): VoiceTask[] {
    const tasks = [...this.store.all()].reverse();
    const active = tasks.filter((t) => t.status === "queued" || t.status === "running");
    if (!includeFinished) return active;
    return [...active, ...tasks.filter((t) => t.status !== "queued" && t.status !== "running").slice(0, 10)];
  }

  getTask(id: number): VoiceTask | undefined {
    return this.store.get(id);
  }

  async sendToTask(id: number, message: string): Promise<string> {
    const task = this.store.get(id);
    if (!task) return `작업 ${id} 를 찾지 못했습니다.`;
    if (!task.threadId) {
      this.store.update(id, { instructions: `${task.instructions}\n\n[추가 지시]\n${message}` });
      return `작업 #${id} 은 아직 대기 중이라 지시에 덧붙였습니다.`;
    }
    if (task.status !== "running" && this.runningCount() >= this.config.max_running_tasks) {
      return `지금 ${this.config.max_running_tasks}개가 돌고 있어 작업 #${id} 은 하나가 끝난 뒤 다시 보내야 합니다.`;
    }
    this.guard.userSpoke(task.threadId);
    return this.continueTask(task, message, true);
  }

  /** 멈췄거나 시작 전에 끊긴 작업은 후속 지시 때 새 세션이 뜨므로 고른 모델을 다시 건다 */
  private async restoreWorkerModel(task: VoiceTask): Promise<void> {
    const model = this.workerModel(task);
    if (!model || !task.threadId || this.sessions.getSession(task.threadId) || this.hasStoredSession(task.threadId)) return;
    const thread = await this.fetchThread(task.threadId);
    if (!thread) return;
    if (thread.archived) await thread.setArchived(false).catch(() => {});
    await this.sessions.setModel(task.threadId, model, model, thread);
  }

  async stopTask(id: number): Promise<string> {
    const task = this.store.get(id);
    if (!task) return `작업 ${id} 를 찾지 못했습니다.`;
    // 멈추는 동안 끝난 것으로 처리되거나 다음 지시가 시작되지 않게 상태부터 바꾼다
    this.store.update(id, { status: "stopped", finishedAt: Date.now(), announced: true });
    this.guard.expireTask(id);
    let stopped = true;
    if (task.threadId) {
      const result = await this.sessions.abortTurn(task.threadId);
      stopped = result.stopped;
      const thread = await this.fetchThread(task.threadId);
      thread?.send("-# 음성 비서가 작업을 멈췄습니다. 후속 지시를 보내면 이어서 합니다.").catch(() => {});
    }
    await this.pump();
    return stopped
      ? `작업 #${id} 을 멈췄습니다. 후속 지시를 보내면 하던 대화에서 이어집니다.`
      : `작업 #${id} 에 멈추라고 했지만 아직 정리 중입니다. 잠시 뒤 후속 지시를 보내면 이어집니다.`;
  }

  waitingApproval(id: number): string | undefined {
    const waiting = this.approvals.pending(id);
    return waiting.length > 0 ? waiting.map(describeRisks).join(" / ").slice(0, ANNOUNCE_CHARS) : undefined;
  }

  rejectApproval(id: number): string {
    if (!this.store.get(id)) return `작업 ${id} 를 찾지 못했습니다.`;
    const count = this.guard.rejectTask(id);
    return count > 0 ? `작업 #${id} 의 승인 요청 ${count}건을 거절했습니다.` : `작업 #${id} 에 기다리는 승인 요청이 없습니다.`;
  }

  /** 승인 소식을 워커에게 전한다. 끝난 작업이면 다시 이어서 하게 하며, 동시 실행 제한은 보지 않는다 */
  private async tellWorker(task: VoiceTask, askerThreadId: string, message: string): Promise<void> {
    if (!task.threadId || this.store.get(task.id)?.status === "stopped") return;
    const asker = askerThreadId === task.threadId ? undefined : this.sessions.getSession(askerThreadId);
    const askerThread = asker ? await this.fetchThread(askerThreadId) : null;
    if (asker && askerThread) {
      await this.sessions.sendMessage(askerThreadId, asker.channelId, asker.projectPath, message, askerThread);
      return;
    }
    await this.continueTask(task, message, false);
  }

  /** 하던 대화에 이어서 시킨다. 대화 기록이 없으면 원래 지시부터 알려 준다 */
  private async continueTask(task: VoiceTask, message: string, echo: boolean): Promise<string> {
    const threadId = task.threadId!;
    const hasContext = Boolean(this.sessions.getSession(threadId)) || this.hasStoredSession(threadId);
    // 시작하자마자 멈췄으면 처음 지시가 못 읽은 글로 남아 있어 세션이 스스로 전한다
    const instructed = peekUnread(threadId).some((text) => text.includes(task.instructions));
    const parts = [
      ...(hasContext ? [] : [...(instructed ? [] : [`[앞서 맡긴 일]\n${task.instructions}`]), ...(task.lastReply ? [`[앞서 한 마지막 보고]\n${task.lastReply}`] : [])]),
    ];
    this.store.update(task.id, { status: "running", announced: false, finishedAt: undefined });
    // 알림 글 전송이 실패해도 모델은 이미 걸려 있으므로 후속 지시는 그대로 보낸다
    await this.restoreWorkerModel(task).catch((err) => console.error(`[voice] Task #${task.id} model restore:`, err));
    const prompt = parts.length > 0 ? `${parts.join("\n\n")}\n\n[이번 지시]\n${message}` : message;
    const sent = await this.push(threadId, prompt, echo ? message : null);
    if (!sent.ok) this.settleTask(task.id);
    return sent.text;
  }

  private runningCount(): number {
    return this.store.all().filter((t) => t.status === "running").length;
  }

  private async pump(): Promise<void> {
    while (this.runningCount() < this.config.max_running_tasks) {
      const next = this.store.all().find((t) => t.status === "queued");
      if (!next) return;
      this.store.update(next.id, { status: "running", startedAt: Date.now() });
      try {
        await this.startTask(next);
      } catch (err) {
        console.error(`[voice] Task #${next.id} failed to start:`, err);
        this.finishTask(next, "failed", `시작하지 못했습니다: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  private async startTask(task: VoiceTask): Promise<void> {
    const channel = await this.client.channels.fetch(this.config.dispatch_channel_id);
    if (!channel || channel.type !== ChannelType.GuildText) throw new Error("dispatch channel 을 찾지 못했습니다");
    const thread = await channel.threads.create({
      name: `🎙️ ${task.title}`.slice(0, 95),
      autoArchiveDuration: THREAD_ARCHIVE_MINUTES,
      reason: `voice task #${task.id}`,
    });
    this.store.update(task.id, { threadId: thread.id });
    // 스레드를 만드는 사이 멈추라는 지시가 왔으면 워커를 띄우지 않는다
    if (this.store.get(task.id)?.status !== "running") return;
    await thread.send(`🎙️ 음성 비서가 맡긴 작업 #${task.id} · 모델 ${this.modelLabel(task)}\n>>> ${task.instructions.slice(0, 1800)}`).catch(() => {});
    const model = this.workerModel(task);
    if (model) await this.sessions.setModel(thread.id, model, model, thread);
    if (this.store.get(task.id)?.status !== "running") return;
    const prompt = `${task.instructions}\n\n[보고 방식]\n음성 비서가 맡긴 작업이다. 끝나면 마지막 메시지에 결과를 3~5줄로 요약하라. 사용자 결정이나 승인이 필요하면 마지막 줄에 무엇을 결정해야 하는지 분명히 적고 멈춰라.

[실행 규칙]
사용자는 자리에 없어 승인 창을 누를 수 없다. 보통 명령은 묻지 않고 실행된다. 되돌릴 수 없는 삭제, 외부 발송(메일·메시지·고객 연락), 돈·결제·광고 예산, 라이브 DB·설정 변경은 사용자가 승인해야 하며, 시도하면 승인 요청이 대신 올라가고 실행은 보류된다. 도구가 막지 않더라도(브라우저 조작 등) 이 네 가지는 승인 없이 하지 마라. 보류되면 기다리지 말고 나머지를 끝내라. 지울 때는 경로를 글자 그대로 적어라.`;
    this.sessions
      .sendMessage(thread.id, channel.id, this.projectPath, prompt, thread)
      .catch((err) => console.error(`[voice] Task #${task.id} session error:`, err))
      .finally(() => this.settleTask(task.id));
  }

  /** 결과 메시지 없이 끝난 경우(오류 등) 정리한다 */
  private settleTask(id: number): void {
    const task = this.store.get(id);
    if (!task?.threadId || task.status !== "running" || this.sessions.isClosing) return;
    if (this.sessions.isBusy(task.threadId)) return;
    this.finishTask(task, "failed", this.lastText.get(task.threadId) ?? "오류로 멈췄습니다. 디스코드 스레드를 확인하세요.");
  }

  private finishTask(task: VoiceTask, status: "done" | "failed", note?: string): void {
    const lastReply = note ?? (task.threadId ? this.lastText.get(task.threadId) : undefined) ?? task.lastReply;
    this.store.update(task.id, { status, finishedAt: Date.now(), lastReply, announced: false });
    this.pump().catch((err) => console.error("[voice] pump failed:", err));
  }

  /**
   * 재시작 전에 돌던 작업: 세션 관리자가 자동으로 이어가는 스레드는 그대로 두고 끝날 때까지 지켜본다.
   * 이어가지 못하는 작업만 실패로 남긴다.
   */
  private recoverAfterRestart(): void {
    const resuming: number[] = [];
    for (const task of this.store.all()) {
      if (task.status !== "running") continue;
      if (task.threadId && this.isMarkedProcessing(task.threadId)) resuming.push(task.id);
      else this.store.update(task.id, { status: "failed", lastReply: RESTART_NOTE, announced: false, finishedAt: Date.now() });
    }
    if (resuming.length > 0) this.watchResumedTasks(resuming);
    this.pump().catch((err) => console.error("[voice] pump failed:", err));
  }

  private hasStoredSession(threadId: string): boolean {
    try {
      return Boolean(getMessageStore().getThreadSession(threadId));
    } catch {
      return false;
    }
  }

  private isMarkedProcessing(threadId: string): boolean {
    try {
      return Boolean(getMessageStore().getThreadSession(threadId)?.isProcessing);
    } catch {
      return false;
    }
  }

  /** 이어가던 작업이 결과 없이 끝나면(오류·재개 포기) 정리한다. 결과가 나오면 onSessionMessage 가 끝낸다 */
  private watchResumedTasks(ids: number[]): void {
    let pending = ids;
    const timer = setInterval(() => {
      pending = pending.filter((id) => {
        const task = this.store.get(id);
        if (!task?.threadId || task.status !== "running") return false;
        if (this.isMarkedProcessing(task.threadId) || this.sessions.isBusy(task.threadId)) return true;
        this.settleTask(id);
        return false;
      });
      if (pending.length === 0) clearInterval(timer);
    }, RESUME_WATCH_MS);
  }

  // ───────────── 다른 스레드 ─────────────

  async listThreads(): Promise<unknown> {
    const rows = [...this.sessions.getAllSessions().values()]
      .filter((s) => s.threadId !== this.store.voiceThreadId)
      .sort((a, b) => b.lastActivityAt - a.lastActivityAt)
      .slice(0, 15);
    return rows.map((s) => ({
      thread_id: s.threadId,
      name: (this.client.channels.cache.get(s.threadId) as ThreadChannel | undefined)?.name ?? "(이름 모름)",
      working: s.isProcessing,
      minutes_since_activity: Math.round((Date.now() - s.lastActivityAt) / 60_000),
      voice_task_id: this.store.findByThread(s.threadId)?.id,
    }));
  }

  async readThread(threadId: string, limit: number): Promise<string> {
    const thread = await this.fetchThread(threadId);
    if (!thread) return "스레드를 찾지 못했습니다.";
    const messages = await thread.messages.fetch({ limit });
    return [...messages.values()]
      .reverse()
      .map((m) => `${m.author.bot ? "Claude" : "사용자"}: ${m.content.slice(0, 600)}`)
      .join("\n\n") || "메시지가 없습니다.";
  }

  async sendToThread(threadId: string, message: string): Promise<string> {
    if (threadId === this.store.voiceThreadId) return "음성 비서 자신의 스레드에는 보낼 수 없습니다.";
    const task = this.store.findByThread(threadId);
    if (task) return this.sendToTask(task.id, message);
    return (await this.push(threadId, message, message)).text;
  }

  /** 스레드의 세션에 글을 넣는다. echo 는 디스코드에 남길 글 (없으면 남기지 않는다) */
  private async push(threadId: string, message: string, echo: string | null): Promise<{ ok: boolean; text: string }> {
    const thread = await this.fetchThread(threadId);
    if (!thread) return { ok: false, text: "스레드를 찾지 못했습니다." };
    const projectPath = getConfig().channel_project_map[thread.parentId ?? ""];
    if (!projectPath) return { ok: false, text: "Claude 가 연결된 채널의 스레드가 아닙니다." };
    if (thread.archived) await thread.setArchived(false).catch(() => {});
    if (echo) await thread.send(`🎙️ (음성으로 전달) ${echo.slice(0, 1800)}`).catch(() => {});
    if (this.sessions.declinePending(threadId, message)) {
      return { ok: true, text: "승인을 기다리며 멈춰 있던 세션에 말씀을 전했습니다. 기다리던 실행은 승인하지 않았습니다. 실행하려면 디스코드에서 승인해야 합니다." };
    }
    const busy = this.sessions.isBusy(threadId);
    const task = this.store.findByThread(threadId);
    this.sessions
      .sendMessage(threadId, thread.parentId!, projectPath, message, thread)
      .catch((err) => console.error(`[voice] message to ${threadId} failed:`, err))
      .finally(() => { if (task) this.settleTask(task.id); });
    if (!busy) return { ok: true, text: "전달했습니다." };
    return { ok: true, text: task ? "작업 중이라 지금 하는 단계가 끝나는 대로 읽습니다." : "작업 중이라 끝난 뒤 이어서 처리하도록 대기열에 넣었습니다." };
  }

  // ───────────── 디스코드 ─────────────

  private async fetchThread(threadId: string): Promise<ThreadChannel | null> {
    const channel = await this.client.channels.fetch(threadId).catch(() => null);
    return channel?.isThread() ? channel : null;
  }

  private async ensureVoiceThread(): Promise<ThreadChannel> {
    const existing = this.store.voiceThreadId ? await this.fetchThread(this.store.voiceThreadId) : null;
    if (existing) {
      if (existing.archived) await existing.setArchived(false).catch(() => {});
      return existing;
    }
    const channel = await this.client.channels.fetch(this.config.dispatch_channel_id);
    if (!channel || channel.type !== ChannelType.GuildText) throw new Error("dispatch channel 을 찾지 못했습니다");
    const thread = await channel.threads.create({
      name: VOICE_THREAD_NAME,
      autoArchiveDuration: THREAD_ARCHIVE_MINUTES,
      reason: "voice assistant thread",
    });
    this.store.setVoiceThreadId(thread.id);
    await thread.send("-# 아이패드 음성 비서 대화가 여기에 남습니다. 여기 직접 써도 같은 대화로 이어집니다.").catch(() => {});
    this.registerProfile(thread.id); // 스레드가 지워져 새로 만들었으면 갈아끼운다
    return thread;
  }
}
