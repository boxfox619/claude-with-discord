import { query } from "@anthropic-ai/claude-agent-sdk";
import { execSync } from "node:child_process";
import { join } from "node:path";
import type { CanUseTool, HookInput, HookJSONOutput, Options, PermissionResult, Query, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { type Client, type Message, type ThreadChannel } from "discord.js";
import type {
  AppConfig,
  SessionInfo,
  MainSessionInfo,
  SubsessionSessionInfo,
  SessionMode,
  PendingPermission,
  ImageContent,
  PendingImage,
  QueuedMessage,
  AudioTranscription,
  SubsessionState,
  SubsessionContext,
} from "../types.js";
import { isSubsession, isMainSession, SUBSESSION_LIMITS } from "../types.js";
import { getConfig } from "../config.js";
import { interSessionBus } from "./interSessionBus.js";
import { initThreadCreationQueue } from "../discord/threadCreationQueue.js";
import { initMcpServerConfig, createMcpServerForSession } from "../mcp/subsessionMcpServer.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { formatAssistantMessage, formatResultMessage, generateThreadTitle } from "./messageFormatter.js";
import { splitMessage, truncateMessage } from "../discord/utils/messageSplitter.js";
import { createEndSessionButton } from "../discord/components/endSessionButton.js";
import { getMessageStore, type StoredThreadSession } from "../db/messageStore.js";
import { claimAutoResume, RESTART_CONTINUE_PROMPT, RESUMING_NOTICE, RESUME_STAGGER_MS, VOICE_READY_WAIT_MS, sleep } from "./autoResume.js";
import { LiveTurn, toUserMessage } from "./liveTurn.js";
import { addUnread, peekUnread, takeUnread } from "./unreadMessages.js";
import { RestartDrain, HELD_CONTINUE_PROMPT, HOLD_NOTICE, saveHeldRoutes, takeHeldRoutes, type HeldRoute, type RestartRequest } from "./restartDrain.js";
import type { WorkerGuard } from "./workerGuard/port.js";
import { createModeSelect, getModeDescription } from "../discord/components/modeButtons.js";
import { createPermissionButtons, formatPermissionRequest, isAskUserQuestion } from "../discord/components/permissionButtons.js";
import { createQuestionComponents, formatQuestionMessage, type Question } from "../discord/components/questionButtons.js";
import { saveDiscordImage, formatPendingImagesList } from "../utils/imageSaver.js";
import { apiKeyCount, credentialEnv, credentialSecret, isApiKeyProblem, isApiKeyProblemText, isAuthenticated, markApiKeyOk, markApiKeyResting, pickCredential, refreshToken, refreshBotToken, startLogin, type LoginSession } from "../services/claudeAuth.js";

// API 키 한도 문제로 다음 키로 넘어갈 때 같은 세션을 이어서 처리하게 하는 프롬프트
const INTERRUPTED_NOTICE = "-# 봇이 다시 시작돼 진행 중이던 작업이 멈췄습니다. 메시지를 보내면 이 대화를 이어서 진행합니다.";
function isMissingConversation(result: { errors?: unknown }): boolean {
  return Array.isArray(result.errors) && result.errors.some((e) => String(e).includes("No conversation found"));
}
const KEY_SWITCH_CONTINUE_PROMPT = "[System] The previous request was interrupted by an API key limit and has been reconnected with another key. Continue handling the user's last request from where it stopped. Do not mention this notice.";

// 프롬프트 캐시는 마지막 호출 뒤 일정 시간(5분 또는 1시간)이 지나면 식는다. 그 뒤 첫 호출은 대화 전체를 캐시에 다시 쓴다.
// 구독 로그인은 1시간, API 키는 5분 캐시를 쓰므로 호출 usage 에 찍힌 값을 따른다.
const CACHE_TTL_5M_MS = 5 * 60_000;
const CACHE_TTL_1H_MS = 60 * 60_000;
// 「대화 압축」 버튼은 이 크기 이상일 때만 보여준다
const COMPACT_BUTTON_MIN_TOKENS = 50_000;

type TokenUsage = {
  input_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation?: { ephemeral_5m_input_tokens?: number; ephemeral_1h_input_tokens?: number };
};

/** 이 호출이 캐시에 쓴 TTL. 캐시에 쓴 게 없으면 알 수 없다 */
function cacheTtlOf(usage: TokenUsage | undefined): number | undefined {
  const c = usage?.cache_creation;
  if (!c) return undefined;
  if ((c.ephemeral_1h_input_tokens ?? 0) > 0) return CACHE_TTL_1H_MS;
  if ((c.ephemeral_5m_input_tokens ?? 0) > 0) return CACHE_TTL_5M_MS;
  return undefined;
}

/** API 호출 한 번에 실린 대화 크기 */
function contextTokensOf(usage: TokenUsage | undefined): number | undefined {
  if (!usage) return undefined;
  const total = (usage.input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0);
  return total > 0 ? total : undefined;
}

/** 24만 · 3.2만 · 8천 */
export function formatTokensKo(tokens: number): string {
  if (tokens >= 100_000) return `${Math.round(tokens / 10_000)}만`;
  if (tokens >= 10_000) return `${(tokens / 10_000).toFixed(1).replace(/\.0$/, "")}만`;
  return `${Math.max(1, Math.round(tokens / 1_000))}천`;
}

/** 음성 비서 스레드 하나에만 적용하는 설정 (VoiceManager 가 등록한다) */
export interface VoiceProfile {
  threadId: string;
  /** 전역 규칙·스킬·MCP 가 딸려 오지 않는 빈 작업 폴더 */
  cwd: string;
  systemPrompt: string;
  model: string;
  autoCompactWindow: number;
  createMcpServer: () => McpServer;
  /** 답을 쓰는 도중의 글. 새 메시지마다 처음부터 쌓인 것을 준다 */
  onPartialText?: (text: string) => void;
}

const WARM_KEEP_MS = 60 * 60_000; // 미리 띄운 비서를 이만큼 안 쓰면 치운다
const ABORT_WAIT_MS = 10_000;
const START_WAIT_MS = 60_000; // 첫 턴이 세션을 만들 때까지, 그 사이 온 메시지가 기다리는 시간
const INTERRUPT_NOTE = "-# 새 말이 들어와 여기서 멈췄습니다.";

/** 음성 턴의 구간 기록 (디스코드 전송 같은 우리 쪽 시간과 모델 쪽 시간을 나눠 보려고) */
interface TurnTiming {
  sentAt: number;
  warm: boolean;
  firstAt?: number;
  toolSince?: number;
  toolMs: number;
  tools: string[];
}

/** 안전 재시작을 기다리느라 시작하지 않고 모아 둔 메시지 */
interface HeldTurn {
  channelId: string;
  projectPath: string;
  thread: ThreadChannel;
  userMessage: string;
  images: ImageContent[];
  pendingImages: PendingImage[];
  audioTranscriptions: AudioTranscription[];
  userDiscordMessage?: Message;
}

const dataDir = () => join(process.cwd(), "data");
/** 하위 세션이 부모 세션에 보내는 메시지의 머리 */
const AGENT_MESSAGE_PREFIX = "[에이전트 메시지:";

export type MessageCallback = (threadId: string, role: 'user' | 'assistant' | 'system', content: string, cost?: number) => void;

export class SessionManager {
  private sessions = new Map<string, SessionInfo>();
  private warm: { turn: LiveTurn; timer: ReturnType<typeof setTimeout> } | null = null;
  private voiceTurn: LiveTurn | null = null; // 지금 도는 음성 턴
  private voiceTurnInterrupted = false;
  private isShuttingDown = false;
  private pendingModels = new Map<string, string>(); // threadId -> modelId (before session creation)
  private pendingEfforts = new Map<string, string>(); // threadId -> effort (before session creation)
  private cleanupInterval: ReturnType<typeof setInterval>;
  private client: Client | null = null;
  private pendingLoginSession: LoginSession | null = null;
  private pendingLoginResolve: ((token: string) => void) | null = null;
  private messageCallbacks: MessageCallback[] = [];
  private voiceProfile: VoiceProfile | null = null;
  private guard: WorkerGuard | null = null;
  private readonly permissionQueue = new Map<string, Promise<unknown>>(); // threadId -> 앞 승인 창이 끝나면 풀린다
  private readonly startingTurns = new Map<string, AbortController>(); // 아직 세션이 없는 첫 턴
  /** Claude 가 아직 읽지 못한 턴의 글. 시작 전에 멈추거나 봇이 꺼지면 남겨 다음 턴에 전한다 */
  private readonly unreadTurns = new Set<{ threadId: string; texts: string[] }>();
  private readonly closeCounts = new Map<string, number>(); // 사용자가 세션을 닫은 횟수
  private readonly closedTurns = new WeakSet<AbortSignal>(); // 사용자가 닫은 세션의 턴. 못 읽은 글을 남기지 않는다
  private restartDrain: RestartDrain | null = null;
  private readonly heldTurns = new Map<string, HeldTurn[]>(); // 안전 재시작을 기다리는 동안 온 새 턴
  private readonly pendingReplays = new Map<string, HeldRoute>(); // 재시작 직후 아직 다시 보내지 않은 모아 둔 메시지
  private activeCalls = 0; // 진행 중인 sendMessage 호출 (턴 시작 전 준비 중인 것까지)
  private receiving = 0; // 첨부를 받는 중이라 아직 sendMessage 에 오지 않은 메시지

  private resolveVoiceReady: () => void = () => {};
  /** 음성 비서가 자기 스레드를 등록하면 풀린다 (재개 때 음성 스레드를 가려내려고 기다린다) */
  private voiceReady = new Promise<void>((resolve) => { this.resolveVoiceReady = resolve; });

  setVoiceProfile(profile: VoiceProfile | null): void {
    this.voiceProfile = profile;
    this.resolveVoiceReady();
  }

  setWorkerGuard(guard: WorkerGuard): void {
    this.guard = guard;
  }

  get workerGuard(): WorkerGuard | null {
    return this.guard;
  }

  /** 봇이 꺼지는 중이다. 이때 끊긴 턴은 실패가 아니라 재시작 뒤 이어진다 */
  get isClosing(): boolean {
    return this.isShuttingDown;
  }

  private isVoiceThread(threadId: string | undefined): boolean {
    return Boolean(threadId && this.voiceProfile?.threadId === threadId);
  }

  /** 세션에 고른 모델이 없으면 음성 비서 스레드는 음성용 모델을 쓴다 */
  private modelFor(session: SessionInfo): string | undefined {
    return session.model ?? (this.isVoiceThread(session.threadId) ? this.voiceProfile?.model : undefined);
  }

  /** 음성 비서는 voice 도구만, 나머지는 subsession 도구를 쓴다 */
  private mcpServersFor(threadId: string, session: SessionInfo): Record<string, { type: 'sdk'; name: string; instance: McpServer }> {
    return this.voiceProfile && this.isVoiceThread(threadId)
      ? { voice: { type: 'sdk', name: 'voice', instance: this.voiceProfile.createMcpServer() } }
      : { subsession: { type: 'sdk', name: 'subsession', instance: createMcpServerForSession(session) } };
  }

  /** 음성 비서는 어디서 말을 걸어도(아이패드·디스코드) 자기 폴더에서 돈다 */
  private projectPathFor(threadId: string, projectPath: string): string {
    return this.voiceProfile && this.isVoiceThread(threadId) ? this.voiceProfile.cwd : projectPath;
  }

  /**
   * 세션이 무엇을 싣고 뜨는지. 답하는 턴과 요약하는 턴이 같아야 캐시가 이어진다.
   * 음성 비서는 전역 규칙·스킬·훅·MCP 를 싣지 않는다 (실으면 첫 말부터 5만 7천 토큰, 안 실으면 5천 토큰)
   */
  private baseOptions(threadId: string, session: SessionInfo | undefined): Pick<Options, "systemPrompt" | "settingSources" | "strictMcpConfig" | "tools" | "thinking" | "effort"> {
    if (!this.voiceProfile || !this.isVoiceThread(threadId)) {
      return { systemPrompt: this.systemPromptFor(session), settingSources: ["user", "project"] };
    }
    return {
      systemPrompt: this.voiceProfile.systemPrompt,
      settingSources: [],
      strictMcpConfig: true,
      tools: ["WebSearch"],
      // 디스코드에서 노력 수준을 고르면 그것을 따른다 (turnOptions)
      ...(session?.effort ?? this.pendingEfforts.get(threadId) ? {} : { thinking: { type: "disabled" as const }, effort: "low" as const }),
    };
  }

  /**
   * Get the current config (hot-reloaded).
   */
  private get config(): AppConfig {
    return getConfig();
  }

  constructor() {
    // Periodic cleanup of idle sessions - uses config getter for timeout
    this.cleanupInterval = setInterval(() => {
      const timeoutMs = this.config.session_timeout_minutes * 60 * 1000;
      this.cleanupIdleSessions(timeoutMs);
    }, 60_000);
  }

  get activeSessionCount(): number {
    return this.sessions.size;
  }

  setClient(client: Client): void {
    this.client = client;

    // Initialize thread creation queue
    initThreadCreationQueue(client);

    // Initialize MCP server config
    initMcpServerConfig({
      discordClient: client,
      getSession: (threadId: string) => this.sessions.get(threadId),
      onSubsessionCreated: this.handleSubsessionCreated.bind(this),
      onSubsessionClosed: this.handleSubsessionClosed.bind(this),
    });

    // Set up Discord message callback for InterSessionBus
    interSessionBus.setDiscordMessageCallback(async (threadId, content) => {
      try {
        const channel = await client.channels.fetch(threadId);
        if (channel && 'send' in channel) {
          await (channel as ThreadChannel).send(content);
        }
      } catch (err) {
        console.error(`[InterSessionBus] Failed to send message to thread ${threadId}:`, err);
      }
    });
  }

  /**
   * 봇이 재시작된 뒤 첫 메시지: DB 에 남은 기록으로 같은 Claude 세션을 이어간다.
   * 프로젝트 경로가 바뀐 스레드는 새로 시작한다.
   */
  private restoreSession(threadId: string, projectPath: string): MainSessionInfo | undefined {
    const stored = this.readStoredSession(threadId);
    if (!stored || stored.projectPath !== projectPath) return undefined;

    const restored: MainSessionInfo = {
      sessionId: stored.sessionId,
      threadId,
      channelId: stored.channelId,
      projectPath,
      query: null,
      abortController: new AbortController(),
      totalCostUsd: 0,
      lastActivityAt: Date.now(),
      isProcessing: false,
      mode: stored.mode as SessionMode,
      model: this.pendingModels.get(threadId) ?? stored.model ?? undefined,
      effort: this.pendingEfforts.get(threadId) ?? stored.effort ?? undefined,
      messageQueue: [],
      isSubsession: false,
      childSubsessions: new Map(),
      nextSubsessionId: 1,
    };
    this.pendingModels.delete(threadId);
    this.pendingEfforts.delete(threadId);
    this.sessions.set(threadId, restored);
    console.log(`[SessionManager] Restored session ${stored.sessionId} for thread ${threadId}`);
    return restored;
  }

  private readStoredSession(threadId: string): StoredThreadSession | null {
    try {
      return getMessageStore().getThreadSession(threadId);
    } catch (err) {
      console.error(`[SessionManager] Failed to read stored session for ${threadId}:`, err);
      return null;
    }
  }

  /** 메인 세션만 저장한다 (서브세션은 부모가 다시 만든다) */
  private persistSession(session: SessionInfo): void {
    if (!isMainSession(session) || !session.sessionId) return;
    try {
      getMessageStore().saveThreadSession({
        threadId: session.threadId,
        sessionId: session.sessionId,
        channelId: session.channelId,
        projectPath: session.projectPath,
        mode: session.mode,
        model: session.model ?? null,
        effort: session.effort ?? null,
        isProcessing: session.isProcessing,
      });
    } catch (err) {
      console.error(`[SessionManager] Failed to persist session for ${session.threadId}:`, err);
    }
  }

  /** 재시작 뒤 아직 메모리에 없는 스레드의 모드 변경은 DB 기록에 바로 반영한다 */
  private updateStoredMode(threadId: string, mode: SessionMode): void {
    const stored = this.readStoredSession(threadId);
    if (!stored) return;
    try {
      getMessageStore().saveThreadSession({ ...stored, mode });
    } catch (err) {
      console.error(`[SessionManager] Failed to update stored mode for ${threadId}:`, err);
    }
  }

  private markSessionIdle(session: SessionInfo, evenWhenShuttingDown = false): void {
    if (!isMainSession(session)) return;
    // 종료 중에 끊긴 작업은 작업 중 표시를 남겨 두어 재시작 뒤 이어서 진행한다
    if (this.isShuttingDown && !evenWhenShuttingDown) return;
    try {
      getMessageStore().setThreadSessionProcessing(session.threadId, false);
    } catch (err) {
      console.error(`[SessionManager] Failed to mark session idle for ${session.threadId}:`, err);
    }
  }

  private forgetSession(threadId: string): void {
    try {
      getMessageStore().deleteThreadSession(threadId);
    } catch (err) {
      console.error(`[SessionManager] Failed to forget session for ${threadId}:`, err);
    }
  }

  /**
   * 기동 직후: 작업 중에 봇이 꺼진 스레드를 자동으로 이어서 진행한다.
   * 짧은 시간에 같은 스레드가 거듭 끊기면(재시작 반복) 안내만 남기고 멈춘다.
   * 음성 비서 스레드는 기다리던 요청이 사라졌으므로 표시만 지운다.
   */
  async resumeInterruptedSessions(): Promise<void> {
    if (!this.client) return;
    let threadIds: string[] = [];
    try {
      threadIds = getMessageStore().listProcessingThreadSessions();
    } catch (err) {
      console.error("[SessionManager] Failed to list interrupted sessions:", err);
      return;
    }
    if (getConfig().voice?.enabled) await Promise.race([this.voiceReady, sleep(VOICE_READY_WAIT_MS)]);
    let resumed = 0;
    for (const threadId of threadIds) {
      const hasRoom = this.sessions.size + resumed < this.config.max_concurrent_sessions;
      if (await this.resumeInterruptedSession(threadId, (resumed + 1) * RESUME_STAGGER_MS, hasRoom)) resumed++;
    }
    if (threadIds.length > 0) {
      console.log(`[SessionManager] Interrupted sessions: ${threadIds.length}, auto-resumed: ${resumed}`);
    }
  }

  private async resumeInterruptedSession(threadId: string, delayMs: number, hasRoom: boolean): Promise<boolean> {
    const stored = getMessageStore().getThreadSession(threadId);
    const channel = await this.client!.channels.fetch(threadId).catch(() => null);
    const thread = channel && "send" in channel ? (channel as ThreadChannel) : null;
    if (!stored || !thread || !hasRoom || this.isVoiceThread(threadId) || !claimAutoResume(threadId)) {
      getMessageStore().setThreadSessionProcessing(threadId, false);
      if (thread && !this.isVoiceThread(threadId)) await thread.send(INTERRUPTED_NOTICE).catch(() => {});
      return false;
    }
    setTimeout(() => {
      if (this.isShuttingDown) return;
      // 기다리는 사이 사용자가 세션을 닫았거나(기록 삭제) 멈췄거나 새 메시지를 보냈으면 이어가지 않는다
      const current = getMessageStore().getThreadSession(threadId);
      if (!current?.isProcessing || this.sessions.has(threadId)) return;
      if (this.isVoiceThread(threadId)) {
        getMessageStore().setThreadSessionProcessing(threadId, false);
        return;
      }
      thread.send(RESUMING_NOTICE).catch(() => {});
      this.sendMessage(threadId, stored.channelId, stored.projectPath, RESTART_CONTINUE_PROMPT, thread)
        .catch((err) => console.error(`[SessionManager] Auto-resume failed for ${threadId}:`, err))
        .finally(() => {
          // 이어가지 못하고 끝났으면(로그인 필요 등) 작업 중 표시가 남지 않게 한다
          if (this.isShuttingDown) return;
          if (!this.sessions.get(threadId)?.isProcessing) getMessageStore().setThreadSessionProcessing(threadId, false);
        });
    }, delayMs);
    return true;
  }

  /** 턴이 돌고 있거나 첫 턴이 시작되는 중인지 */
  isBusy(threadId: string): boolean {
    return Boolean(this.sessions.get(threadId)?.isProcessing) || this.startingTurns.has(threadId);
  }

  // ───────────── 안전 재시작 (scripts/safe-restart.sh) ─────────────

  /** 돌던 턴이 모두 끝나면 onReady 로 봇을 내린다. index.ts 가 기동 때 한 번 부른다 */
  setupSafeRestart(onReady: () => void): void {
    this.restartDrain = new RestartDrain({
      busyThreads: () => this.busyThreads(),
      heldCount: () => [...this.heldTurns.values()].reduce((n, list) => n + list.length, 0),
      onReady,
      onHoldEnded: () => this.releaseHeldTurns(),
    }, dataDir());
    this.restartDrain.writeStatus();
  }

  requestSafeRestart(req: RestartRequest): void {
    this.restartDrain?.request(req);
  }

  cancelSafeRestart(): boolean {
    return this.restartDrain?.cancel() ?? false;
  }

  /** 재시작이 예약돼 있다. 새 자동 작업(이슈 자동 수정 등)은 재시작 뒤로 미룬다 */
  get isRestartPending(): boolean {
    return this.restartDrain?.isPending ?? false;
  }

  /** 첨부를 받는 동안도 재시작하지 않게 messageCreate 가 감싼다. 돌려준 함수를 꼭 부른다 */
  trackIncoming(): () => void {
    this.receiving++;
    let done = false;
    return () => {
      if (done) return;
      done = true;
      this.receiving--;
    };
  }

  /** 턴이 돌고 있거나 시작 준비 중인 것. 하나라도 있으면 안전 재시작은 기다린다 */
  private busyThreads(): string[] {
    const busy = new Set(this.startingTurns.keys());
    for (const [threadId, session] of this.sessions) if (session.isProcessing) busy.add(threadId);
    for (const threadId of this.pendingReplays.keys()) busy.add(threadId);
    const list = [...busy];
    // 스레드를 모르는 준비 단계(첨부 받기, 턴을 만들기 전의 sendMessage)는 개수로 남긴다
    if (this.receiving > 0) list.push(`receiving:${this.receiving}`);
    if (this.activeCalls > busy.size) list.push(`preparing:${this.activeCalls - busy.size}`);
    return list;
  }

  private holdTurn(threadId: string, turn: HeldTurn): void {
    const list = this.heldTurns.get(threadId) ?? [];
    list.push(turn);
    this.heldTurns.set(threadId, list);
    this.setReaction(turn.userDiscordMessage, "⏳");
    if (list.length === 1) turn.thread.send(HOLD_NOTICE).catch(() => {});
    this.restartDrain?.check();
  }

  /** 모아 두기 시간이 끝났거나 재시작을 취소했다. 모아 둔 메시지를 처리한다 */
  private releaseHeldTurns(): void {
    const all = [...this.heldTurns.entries()];
    this.heldTurns.clear();
    for (const [threadId, list] of all) {
      const last = list[list.length - 1];
      // 앞의 것은 글로 남겨 마지막 메시지와 함께 전한다 (sendMessage 가 unread 를 앞에 붙인다).
      // 바로 부른다: sendMessage 는 부르는 즉시 진행 중으로 세므로 그 사이 재시작되어 사라지지 않는다
      addUnread(threadId, list.slice(0, -1).map((t) => this.asText(t)));
      this.sendMessage(threadId, last.channelId, last.projectPath, last.userMessage, last.thread,
        last.images, last.pendingImages, last.audioTranscriptions, last.userDiscordMessage)
        .catch((err) => console.error(`[safe-restart] Failed to release held turn for ${threadId}:`, err));
    }
  }

  /** 기동 직후: 지난 재시작 때 모아 두었던 메시지를 이어서 처리한다 */
  async replayHeldTurns(): Promise<void> {
    if (!this.client) return;
    const routes = takeHeldRoutes(dataDir());
    // 파일을 지운 순간부터 진행 중으로 센다. 기동 직후 또 재시작돼도 다시 저장된다
    for (const [threadId, route] of Object.entries(routes)) this.pendingReplays.set(threadId, route);
    let i = 0;
    for (const [threadId, route] of Object.entries(routes)) {
      if (peekUnread(threadId).length === 0) { this.pendingReplays.delete(threadId); continue; }
      const channel = await this.client.channels.fetch(threadId).catch(() => null);
      if (!channel || !("send" in channel)) { this.pendingReplays.delete(threadId); continue; }
      const thread = channel as ThreadChannel;
      i++;
      setTimeout(() => {
        if (this.isShuttingDown || !this.pendingReplays.delete(threadId)) return;
        // 기다리는 사이 사용자가 새 메시지를 보냈으면 그 턴이 이미 함께 전했다
        if (peekUnread(threadId).length === 0 || this.isBusy(threadId)) return;
        this.sendMessage(threadId, route.channelId, route.projectPath, HELD_CONTINUE_PROMPT, thread)
          .catch((err) => console.error(`[safe-restart] Failed to replay held turn for ${threadId}:`, err));
      }, i * RESUME_STAGGER_MS);
    }
    if (i > 0) console.log(`[safe-restart] replaying held messages in ${i} thread(s)`);
  }

  /** 사용자가 세션을 닫았다. 기록과 함께 남은 글·승인 요청도 버린다 */
  private closeSession(threadId: string): void {
    for (const turn of [this.sessions.get(threadId)?.abortController, this.startingTurns.get(threadId)]) {
      if (!turn) continue;
      this.closedTurns.add(turn.signal);
      turn.abort();
    }
    this.closeCounts.set(threadId, (this.closeCounts.get(threadId) ?? 0) + 1);
    this.sessions.delete(threadId);
    this.forgetSession(threadId);
    takeUnread(threadId);
    this.guard?.sessionClosed(threadId);
  }

  getSession(threadId: string): SessionInfo | undefined {
    return this.sessions.get(threadId);
  }

  /**
   * Get the count of sessions (main + subsessions) for a specific channel.
   */
  getSessionCountByChannel(channelId: string): number {
    let count = 0;
    for (const session of this.sessions.values()) {
      if (session.channelId === channelId) {
        count++;
      }
    }
    return count;
  }

  /**
   * Close all sessions for a specific channel.
   * Returns the number of sessions closed.
   */
  async closeAllSessionsByChannel(channelId: string): Promise<number> {
    const sessionsToClose: SessionInfo[] = [];

    for (const session of this.sessions.values()) {
      if (session.channelId === channelId) {
        sessionsToClose.push(session);
      }
    }

    let closedCount = 0;
    for (const session of sessionsToClose) {
      try {
        this.closeSession(session.threadId);

        // Try to archive the thread
        if (this.client) {
          const channel = await this.client.channels.fetch(session.threadId).catch(() => null);
          if (channel && 'setArchived' in channel) {
            await (channel as ThreadChannel).send(`*Session closed. Total cost: $${session.totalCostUsd.toFixed(4)}*`);
            await (channel as ThreadChannel).setArchived(true);
          }
        }

        closedCount++;
      } catch (err) {
        console.error(`Failed to close session ${session.threadId}:`, err);
      }
    }

    return closedCount;
  }

  /**
   * Set the mode for a session.
   */
  async setMode(threadId: string, mode: SessionMode, thread: ThreadChannel): Promise<void> {
    const session = this.sessions.get(threadId);
    if (session) {
      session.mode = mode;
      this.persistSession(session);
    } else {
      this.updateStoredMode(threadId, mode);
    }
    await thread.send({
      content: `*${getModeDescription(mode)}*`,
      components: [createModeSelect(mode), createEndSessionButton()],
    });
  }

  /**
   * Replace the bot's reaction on a user message with a single emoji.
   * Removes any prior bot reactions, then adds the new one. No-op if message is missing.
   */
  private async setReaction(message: Message | undefined, emoji: string): Promise<void> {
    if (!message) return;
    try {
      const me = message.client.user?.id;
      for (const reaction of message.reactions.cache.values()) {
        if (reaction.emoji.name === emoji) continue;
        if (me && reaction.users.cache.has(me)) {
          await reaction.users.remove(me).catch(() => {});
        }
      }
      await message.react(emoji).catch(() => {});
    } catch {
      // Reactions are best-effort; never let them break processing.
    }
  }

  /**
   * Set the model for a session.
   */
  async setModel(threadId: string, model: string, modelLabel: string, thread: ThreadChannel): Promise<void> {
    const session = this.sessions.get(threadId);
    if (session) {
      session.model = model;
      this.persistSession(session);
      // If session is already active, update the model via SDK
      if (this.isVoiceThread(threadId)) this.dropWarm();
      if (session.query) {
        try {
          await session.query.setModel(model);
        } catch (err) {
          console.error(`[SessionManager] Failed to setModel for ${threadId}:`, err);
        }
      }
    } else {
      // Session not yet created - store for when it's created
      this.pendingModels.set(threadId, model);
    }
    await thread.send({
      content: `*Model changed to **${modelLabel}**.*`,
    });
  }

  /**
   * Set the effort level for a session. Applied from the next query (effort is a per-query option).
   * `undefined` means "default" (do not pass effort).
   */
  async setEffort(threadId: string, effort: string | undefined, effortLabel: string, thread: ThreadChannel): Promise<void> {
    const session = this.sessions.get(threadId);
    if (session) {
      session.effort = effort;
      this.persistSession(session);
    } else if (effort) {
      this.pendingEfforts.set(threadId, effort);
    } else {
      this.pendingEfforts.delete(threadId);
    }
    await thread.send({
      content: `*Effort changed to **${effortLabel}**. 다음 메시지부터 적용됩니다.*`,
    });
  }

  /**
   * Format a single question for display.
   */
  private formatSingleQuestion(question: Question, index: number, total: number): string {
    let message = "";
    if (total > 1) {
      message += `**Question ${index + 1}/${total}**\n`;
    }
    message += `**${question.header}**: ${question.question}\n`;

    if (question.options.length <= 4) {
      for (const opt of question.options) {
        message += `- **${opt.label}**`;
        if (opt.description) {
          message += `: ${opt.description}`;
        }
        message += "\n";
      }
    }

    return truncateMessage(message);
  }

  /**
   * Send the next question in a multi-question flow.
   */
  private async sendNextQuestion(
    threadId: string,
    thread: ThreadChannel,
    pendingPermission: PendingPermission
  ): Promise<void> {
    const { questions, currentQuestionIndex, toolUseId } = pendingPermission;
    if (!questions || currentQuestionIndex === undefined) return;

    const nextIndex = currentQuestionIndex + 1;
    if (nextIndex >= questions.length) return;

    const nextQuestion = questions[nextIndex];
    const questionMessage = this.formatSingleQuestion(nextQuestion, nextIndex, questions.length);
    const components = createQuestionComponents(toolUseId, nextIndex, nextQuestion);

    await thread.send({
      content: questionMessage,
      components,
    });

    pendingPermission.currentQuestionIndex = nextIndex;
  }

  /**
   * Get mode-specific system prompt addition.
   */
  private getModePrompt(mode: SessionMode): string {
    switch (mode) {
      case "plan":
        return "You are in PLAN mode. Analyze the request and create a detailed plan. Do NOT make any file changes or execute commands. Only explain what you would do.";
      case "ask":
        return "You are in ASK mode. Answer questions and provide information only. Do NOT make any file changes or execute commands.";
      case "action":
        return "";
    }
  }

  private systemPromptFor(session: SessionInfo | undefined) {
    return session && isSubsession(session) && session.subsessionSystemPrompt
      ? { type: "preset" as const, preset: "claude_code" as const, append: session.subsessionSystemPrompt }
      : { type: "preset" as const, preset: "claude_code" as const };
  }

  /** CLI 에 넘길 env — 인증 정보에 자동 압축 기준을 더한다 */
  private queryEnv(credential: ReturnType<typeof pickCredential>, threadId?: string): Record<string, string | undefined> {
    const window = this.voiceProfile && this.isVoiceThread(threadId)
      ? this.voiceProfile.autoCompactWindow
      : this.config.auto_compact_window ?? 200_000;
    return {
      ...(credentialEnv(credential) ?? process.env),
      CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(window),
      // 봇이 띄운 세션이라는 표시. scripts/safe-restart.sh 가 자기 턴을 기다리다 막히지 않게 본다
      ...(threadId ? { CLAUDE_DISCORD_THREAD_ID: threadId } : {}),
    };
  }

  /** 도구 사용 허락을 스레드에 묻는다. 창은 한 번에 하나만 띄운다 (겹치면 앞의 것을 누를 수 없게 된다) */
  private createPermissionHandler(threadId: string, thread: ThreadChannel): CanUseTool {
    return async (toolName, input, options) => {
      if (this.guard?.covers(threadId)) {
        const cwd = this.sessions.get(threadId)?.projectPath ?? process.cwd();
        return this.guard.canUse(threadId, { toolName, input, cwd, toolUseId: options.toolUseID }, options.decisionReason);
      }
      const before = this.permissionQueue.get(threadId) ?? Promise.resolve();
      const answer = before.then(() => this.askPermission(threadId, thread, toolName, input, options));
      const settled = answer.then(() => undefined, () => undefined);
      this.permissionQueue.set(threadId, settled);
      void settled.then(() => {
        if (this.permissionQueue.get(threadId) === settled) this.permissionQueue.delete(threadId);
      });
      return answer;
    };
  }

  private askPermission(
    threadId: string,
    thread: ThreadChannel,
    toolName: string,
    input: Record<string, unknown>,
    options: Parameters<CanUseTool>[2],
  ): Promise<PermissionResult> {
    const session = this.sessions.get(threadId);
    if (!session) return Promise.resolve({ behavior: "deny", message: "Session not found" });
    if (options.signal.aborted) return Promise.resolve({ behavior: "deny", message: "Request was aborted" });

    const questions = isAskUserQuestion(toolName) ? (input.questions as Question[] | undefined) : undefined;
    const isQuestion = Boolean(questions && questions.length > 0);
    const toolUseId = options.toolUseID;

    return new Promise<PermissionResult>((resolve) => {
      const giveUp = (message: string) => {
        if (session.pendingPermission?.toolUseId !== toolUseId) return;
        session.pendingPermission = undefined;
        resolve({ behavior: "deny", message });
      };
      // 글을 올리기 전에 등록한다. 올리는 사이 작업을 멈추면 아무도 답할 수 없는 대기가 된다
      session.pendingPermission = {
        toolName,
        input,
        toolUseId,
        askedAt: Date.now(),
        suggestions: options.suggestions,
        resolve,
        ...(isQuestion ? { isQuestion: true, questions, selectedAnswers: {}, currentQuestionIndex: 0 } : {}),
      };
      options.signal.addEventListener("abort", () => giveUp("Request was aborted"), { once: true });

      const content = isQuestion
        ? this.formatSingleQuestion(questions![0], 0, questions!.length)
        : truncateMessage(formatPermissionRequest(toolName, input, options.decisionReason));
      const components = isQuestion ? createQuestionComponents(toolUseId, 0, questions![0]) : [createPermissionButtons(toolUseId)];
      thread.send({ content, components }).catch((err) => {
        console.error(`[SessionManager] Failed to post permission request in ${threadId}:`, err);
        giveUp("The permission request could not be shown to the user (Discord error). Try again or continue without it.");
      });
    });
  }

  /** 승인 창에서 멈춘 세션에 말로 답이 왔다. 실행은 승인하지 않고 그 말을 전해 일을 잇게 한다 */
  declinePending(threadId: string, message: string): boolean {
    const session = this.sessions.get(threadId);
    const pending = session?.pendingPermission;
    if (!session || !pending) return false;
    session.pendingPermission = undefined;
    pending.resolve({
      behavior: "deny",
      message: `The user replied by voice instead of pressing a button. This action was NOT approved; do not run it unless it is approved in Discord. Continue according to the user's reply:\n${message}`,
    });
    return true;
  }

  // ───────────── 음성으로 맡긴 작업: 기다리지 않는 실행 ─────────────

  private guardHooks(guard: WorkerGuard, threadId: string, thread: ThreadChannel): Options["hooks"] {
    const deliver = async (raw: HookInput): Promise<HookJSONOutput> => {
      const { hook_event_name: hookEventName } = raw;
      if (hookEventName !== "PostToolUse" && hookEventName !== "PostToolUseFailure") return {};
      if (raw.agent_id) return {}; // 서브에이전트가 아니라 본체가 읽어야 한다
      const text = this.takeQueuedText(threadId, thread);
      if (!text) return {};
      return { hookSpecificOutput: { hookEventName, additionalContext: `[사용자가 작업 중에 보낸 메시지]\n${text}\n\n사용자가 직접 보낸 지시다. 지금 하던 일보다 이 메시지를 먼저 반영해 이어가라.` } };
    };
    return {
      PreToolUse: [{
        hooks: [async (raw) => {
          if (raw.hook_event_name !== "PreToolUse") return {};
          const reason = guard.beforeTool(threadId, {
            toolName: raw.tool_name,
            input: (raw.tool_input ?? {}) as Record<string, unknown>,
            cwd: raw.cwd,
            toolUseId: raw.tool_use_id,
          });
          return reason ? { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } } : {};
        }],
      }],
      PostToolUse: [{ hooks: [deliver] }],
      PostToolUseFailure: [{ hooks: [deliver] }],
    };
  }

  /** 나중에 글로 전할 수 있게 메시지 하나를 글로 바꾼다 */
  private asText(m: Pick<QueuedMessage, "userMessage" | "images" | "pendingImages" | "audioTranscriptions">): string {
    const pictures = Math.max(m.images.length, m.pendingImages.length);
    return [
      m.userMessage,
      ...(m.audioTranscriptions ?? []).map((a) => `[음성 메모]\n${a.text}`),
      ...(pictures > 0 ? [`(이미지 ${pictures}개를 함께 보냈지만 전하지 못했다. 필요하면 다시 보내 달라고 하라.)`] : []),
    ].filter(Boolean).join("\n");
  }

  /** 대기열 앞쪽의 글 메시지를 꺼낸다. 이미지가 붙은 것부터는 턴이 끝난 뒤 순서대로 처리한다 */
  private takeQueuedText(threadId: string, thread: ThreadChannel): string {
    const session = this.sessions.get(threadId);
    if (!session || this.isVoiceThread(threadId)) return "";
    const isText = (m: QueuedMessage) => m.images.length === 0 && m.pendingImages.length === 0;
    const firstOther = session.messageQueue.findIndex((m) => !isText(m));
    const taken = session.messageQueue.splice(0, firstOther === -1 ? session.messageQueue.length : firstOther);
    const texts = [...takeUnread(threadId), ...taken.map((m) => this.asText(m))];
    if (texts.length === 0) return "";
    taken.forEach((m) => {
      this.setReaction(m.userDiscordMessage, "✅");
      this.emitMessage(threadId, "user", this.asText(m));
    });
    session.lastActivityAt = Date.now();
    thread.send(`-# 작업 중인 Claude 에게 메시지 ${texts.length}개를 전했습니다.`).catch(() => {});
    return texts.join("\n\n");
  }

  /**
   * 하던 턴만 멈춘다. 대화 기록은 남아 다음 메시지로 이어 갈 수 있다.
   * 읽지 못한 메시지는 다음 턴에 전하도록 남긴다. 완전히 멈췄는지는 stopped 로 알린다.
   */
  async abortTurn(threadId: string): Promise<{ stopped: boolean }> {
    const starting = this.startingTurns.get(threadId);
    starting?.abort();
    const session = this.sessions.get(threadId);
    if (session) {
      addUnread(threadId, session.messageQueue.splice(0).map((m) => this.asText(m)));
      const pending = session.pendingPermission;
      session.pendingPermission = undefined;
      pending?.resolve({ behavior: "deny", message: "The user stopped this task", interrupt: true });
      if (isMainSession(session)) {
        for (const child of [...session.childSubsessions.values()]) await this.handleSubsessionClosed(child.threadId);
      }
      session.abortController.abort();
      this.sessions.delete(threadId);
      this.markSessionIdle(session);
      const stopped = await this.waitFor(() => !session.isProcessing, ABORT_WAIT_MS);
      return { stopped };
    }
    // 재시작 뒤 이어가려고 차례를 기다리던 작업이면 그 차례를 취소한다
    getMessageStore().setThreadSessionProcessing(threadId, false);
    return { stopped: await this.waitFor(() => !starting || this.startingTurns.get(threadId) !== starting, ABORT_WAIT_MS) };
  }

  private async waitFor(done: () => boolean, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (!done() && Date.now() < deadline) await sleep(100);
    return done();
  }

  private turnOptions({ threadId, projectPath, session, credential, abortController, thread }: {
    threadId: string;
    projectPath: string;
    session: SessionInfo | undefined;
    credential: ReturnType<typeof pickCredential>;
    abortController: AbortController;
    thread: ThreadChannel;
  }): Options {
    const isVoice = this.isVoiceThread(threadId);
    const mcpServers = session
      ? this.mcpServersFor(threadId, session)
      : isVoice && this.voiceProfile
        ? { voice: { type: "sdk" as const, name: "voice", instance: this.voiceProfile.createMcpServer() } }
        : undefined;
    const model = session?.model ?? this.pendingModels.get(threadId) ?? (isVoice ? this.voiceProfile?.model : undefined);
    const effort = session?.effort ?? this.pendingEfforts.get(threadId);
    return {
      cwd: projectPath,
      permissionMode: this.config.permission_mode,
      ...this.baseOptions(threadId, session),
      maxTurns: this.config.max_turns,
      maxBudgetUsd: this.config.max_budget_usd,
      abortController,
      canUseTool: this.createPermissionHandler(threadId, thread),
      ...(this.guard?.covers(threadId) ? { hooks: this.guardHooks(this.guard, threadId, thread) } : {}),
      allowedTools: isVoice ? ["mcp__voice__*", "WebSearch"] : ["mcp__subsession__*"],
      ...(isVoice ? { includePartialMessages: true } : {}),
      ...(mcpServers ? { mcpServers } : {}),
      env: this.queryEnv(credential, threadId),
      ...(process.env.CLAUDE_CODE_PATH ? { pathToClaudeCodeExecutable: process.env.CLAUDE_CODE_PATH } : {}),
      ...(session?.sessionId ? { resume: session.sessionId } : {}),
      ...(model ? { model } : {}),
      // CLI 는 xhigh 를 지원하지만 SDK 타입(EffortLevel)에는 아직 없어 캐스팅한다.
      ...(effort ? { effort: effort as "high" } : {}),
    };
  }

  // ───────────── 음성 비서: 미리 띄우기와 끊기 ─────────────

  /** 이 값이 같을 때만 미리 띄운 것을 그대로 쓴다 */
  private warmKey(session: SessionInfo | undefined, credential: ReturnType<typeof pickCredential>): string {
    return JSON.stringify([session?.sessionId, session && this.modelFor(session), session?.effort, session?.projectPath, credentialSecret(credential)]);
  }

  private takeVoiceTurn(options: Options, key: string): LiveTurn {
    const warm = this.warm?.turn;
    if (warm?.isUsable && warm.key === key && !options.abortController?.signal.aborted) {
      clearTimeout(this.warm!.timer);
      this.warm = null;
      return warm;
    }
    this.dropWarm();
    return new LiveTurn(options, key);
  }

  private dropWarm(): void {
    if (!this.warm) return;
    clearTimeout(this.warm.timer);
    this.warm.turn.close();
    this.warm = null;
  }

  /** 다음 말을 바로 받을 수 있게 비서를 미리 띄운다. 이미 떠 있으면 그대로 두고 치우는 시각만 미룬다 */
  prewarmVoice(thread: ThreadChannel): void {
    // 봇을 다시 띄웠거나 오래 쉬어 치운 대화는 기록에서 되살려, 첫 말도 기다리지 않게 한다
    const session = this.sessions.get(thread.id) ?? (this.voiceProfile ? this.restoreSession(thread.id, this.voiceProfile.cwd) : undefined);
    if (!this.isVoiceThread(thread.id) || !session?.sessionId || session.isProcessing || session.abortController.signal.aborted) return;
    const credential = pickCredential(true);
    if (!credential || this.shouldCompactBeforeTurn(session)) return;
    const key = this.warmKey(session, credential);
    const timer = setTimeout(() => this.dropWarm(), WARM_KEEP_MS);
    if (this.warm?.turn.isUsable && this.warm.turn.key === key) {
      clearTimeout(this.warm.timer);
      this.warm = { ...this.warm, timer };
      return;
    }
    this.dropWarm();
    const { threadId, projectPath, abortController } = session;
    try {
      const options = this.turnOptions({ threadId, projectPath, session, credential, abortController, thread });
      this.warm = { turn: new LiveTurn(options, key), timer };
    } catch (err) {
      clearTimeout(timer); // 미리 띄우지 못해도 다음 말에서 새로 띄우면 된다
      console.error("[voice] prewarm failed:", err);
    }
  }

  /** 음성 비서가 하던 답을 멈춘다. 대화 기록과 이미 한 일은 남는다 */
  async interruptVoice(): Promise<void> {
    this.voiceTurnInterrupted = true; // 아직 앞 대화를 요약하는 중이면 턴이 없다. 요약이 끝난 뒤 이 표시를 보고 그만둔다
    if (!this.voiceTurn) return;
    await this.voiceTurn.query.interrupt().catch((err) => console.error("[voice] interrupt failed:", err));
  }

  private noteTiming(timing: TurnTiming, message: { type: string; message?: unknown }): void {
    if (message.type !== "assistant" && message.type !== "user") return;
    const content = (message.message as { content?: unknown } | undefined)?.content;
    const blocks: { type?: string; name?: string }[] = Array.isArray(content) ? content : [];
    if (message.type === "assistant") {
      timing.firstAt ??= Date.now();
      const names = blocks.filter((b) => b.type === "tool_use").map((b) => (b.name ?? "?").replace("mcp__voice__", ""));
      if (names.length === 0) return;
      timing.tools.push(...names);
      timing.toolSince ??= Date.now();
    } else if (timing.toolSince && blocks.some((b) => b.type === "tool_result")) {
      timing.toolMs += Date.now() - timing.toolSince;
      timing.toolSince = undefined;
    }
  }

  private logTiming(timing: TurnTiming): void {
    const total = Date.now() - timing.sentAt;
    const first = timing.firstAt ? timing.firstAt - timing.sentAt : total;
    const tools = timing.tools.length ? ` (${timing.tools.join(",")})` : "";
    console.log(`[voice] turn: ${timing.warm ? "warm" : "cold"} first=${first}ms tools=${timing.toolMs}ms${tools} model=${Math.max(0, total - first - timing.toolMs)}ms total=${total}ms`);
  }

  /** 캐시가 식었고 대화가 크면, 큰 대화를 통째로 다시 쓰기 전에 먼저 요약한다 */
  private shouldCompactBeforeTurn(session: SessionInfo): boolean {
    const minTokens = this.config.idle_compact_min_tokens ?? 120_000;
    return Boolean(
      session.sessionId &&
      session.contextTokens && session.contextTokens >= minTokens &&
      session.lastTurnEndedAt && Date.now() - session.lastTurnEndedAt > (session.cacheTtlMs ?? CACHE_TTL_5M_MS),
    );
  }

  /**
   * 같은 Claude 세션에 /compact 를 보내 대화를 요약한다.
   * 실패해도 대화는 그대로 이어갈 수 있으므로 false 만 돌려준다.
   */
  private async runCompact(
    session: SessionInfo,
    credential: ReturnType<typeof pickCredential>,
  ): Promise<{ ok: boolean; preTokens?: number; error?: string }> {
    if (this.isVoiceThread(session.threadId)) this.dropWarm(); // 요약하기 전 대화를 물고 떠 있다
    let compacted = false;
    let preTokens: number | undefined;
    let error: string | undefined;
    try {
      const response = query({
        prompt: "/compact",
        options: {
          cwd: session.projectPath,
          permissionMode: this.config.permission_mode,
          ...this.baseOptions(session.threadId, session),
          maxTurns: 1,
          abortController: session.abortController,
          resume: session.sessionId,
          env: this.queryEnv(credential, session.threadId),
          ...(process.env.CLAUDE_CODE_PATH ? { pathToClaudeCodeExecutable: process.env.CLAUDE_CODE_PATH } : {}),
          ...(this.modelFor(session) ? { model: this.modelFor(session) } : {}),
        },
      });
      for await (const message of response) {
        if (message.type === "system" && message.subtype === "init") {
          session.sessionId = message.session_id;
        } else if (message.type === "system" && message.subtype === "compact_boundary") {
          compacted = true;
          preTokens = message.compact_metadata.pre_tokens;
        } else if (message.type === "result" && message.is_error) {
          error = "errors" in message ? message.errors.join(", ") : message.subtype;
        }
      }
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
    if (compacted) {
      session.contextTokens = undefined; // 다음 호출의 usage 로 다시 채운다
      if (this.sessions.get(session.threadId) === session) this.persistSession(session);
    } else if (!session.abortController.signal.aborted) {
      console.warn(`[SessionManager] Compact failed for thread ${session.threadId}: ${error ?? "no compact boundary"}`);
    }
    return { ok: compacted, preTokens, error };
  }

  /** 「대화 압축」 버튼 */
  async compactSession(threadId: string, thread: ThreadChannel): Promise<string> {
    // 봇이 재시작된 뒤 아직 메시지가 없던 스레드는 DB 기록으로 세션을 되살린다
    // (채널의 프로젝트 경로가 바뀌었으면 되살리지 않는다 — 다음 메시지가 새 세션으로 시작하게)
    const stored = this.sessions.has(threadId) ? null : this.readStoredSession(threadId);
    const channelPath = stored ? this.config.channel_project_map[stored.channelId] : undefined;
    const currentPath = channelPath && this.projectPathFor(threadId, channelPath);
    const session = this.sessions.get(threadId)
      ?? (stored && currentPath ? this.restoreSession(threadId, currentPath) : undefined);
    if (!session?.sessionId) return "압축할 대화가 없습니다.";
    if (session.isProcessing) return "작업 중입니다. 끝난 뒤 다시 눌러 주세요.";

    session.isProcessing = true;
    session.lastActivityAt = Date.now();
    thread.sendTyping().catch(() => {});
    try {
      const before = session.contextTokens;
      const result = await this.runCompact(session, pickCredential(this.isVoiceThread(threadId)));
      if (result.ok) {
        const size = result.preTokens ?? before;
        await thread.send(`-# 대화를 요약했습니다${size ? ` (${formatTokensKo(size)} 토큰)` : ""}. 다음 메시지부터 요약본으로 이어갑니다.`).catch(() => {});
        return "압축했습니다.";
      }
      return session.abortController.signal.aborted ? "세션이 종료됐습니다." : "압축하지 못했습니다. 잠시 뒤 다시 눌러 주세요.";
    } finally {
      session.isProcessing = false;
      session.lastTurnEndedAt = Date.now();
      this.markSessionIdle(session, true); // runCompact 가 저장한 작업 중 표시를 지운다 (압축은 이어갈 작업이 아니다)
      if (session.messageQueue.length > 0) this.processNextQueuedMessage(threadId, thread);
    }
  }

  /**
   * Send a message to the Claude Code session for this thread.
   * Creates a new session on first message, resumes on subsequent ones.
   */
  async sendMessage(...args: Parameters<SessionManager["runSendMessage"]>): Promise<void> {
    // 턴을 만들기 전의 준비(인증 확인 등) 동안에도 안전 재시작이 기다리도록 센다
    this.activeCalls++;
    try {
      await this.runSendMessage(...args);
    } finally {
      this.activeCalls--;
    }
  }

  private async runSendMessage(
    threadId: string,
    channelId: string,
    projectPath: string,
    userMessage: string,
    thread: ThreadChannel,
    images: ImageContent[] = [],
    pendingImages: PendingImage[] = [],
    audioTranscriptions: AudioTranscription[] = [],
    userDiscordMessage?: Message,
    authRetried = false,
    keyRetries = 0,
  ): Promise<void> {
    if (this.isShuttingDown) return;
    // 봇이 막 떠서 음성 비서가 아직 등록되지 않았을 때 음성 스레드에 온 글이 보통 세션으로 시작되면 하던 대화를 잃는다.
    // 음성 대화는 저장된 폴더가 채널 폴더와 다르다
    if (!this.voiceProfile && getConfig().voice?.enabled) {
      const stored = this.readStoredSession(threadId);
      if (stored && stored.projectPath !== projectPath) await Promise.race([this.voiceReady, sleep(VOICE_READY_WAIT_MS)]);
    }
    projectPath = this.projectPathFor(threadId, projectPath);
    const isVoice = this.isVoiceThread(threadId);
    const isRetry = authRetried || keyRetries > 0;
    let session = this.sessions.get(threadId) ?? this.restoreSession(threadId, projectPath);
    if (userDiscordMessage && !isRetry) this.guard?.userSpoke(threadId);

    // 안전 재시작을 기다리는 중이면 새 턴을 시작하지 않고 모아 둔다. 돌던 턴의 대기열·하위 세션·음성 비서는 그대로 돈다
    // 사진이 붙은 메시지(재시작을 넘기면 사진을 잃는다)와 하위 세션이 부모에게 보낸 메시지(하위 세션이 답을 기다린다)도 모으지 않는다
    const isInternalNotice = userMessage === RESTART_CONTINUE_PROMPT || userMessage === KEY_SWITCH_CONTINUE_PROMPT || userMessage === HELD_CONTINUE_PROMPT;
    if (this.restartDrain?.isHolding && !isRetry && !isVoice && !(session && isSubsession(session))
      && !session?.isProcessing && !this.startingTurns.has(threadId) && !isInternalNotice
      && images.length === 0 && pendingImages.length === 0 && !userMessage.startsWith(AGENT_MESSAGE_PREFIX)) {
      this.holdTurn(threadId, { channelId, projectPath, thread, userMessage, images, pendingImages, audioTranscriptions, userDiscordMessage });
      return;
    }
    // 모아 둔 글이 있는 스레드에 모으지 않는 메시지(사진 등)가 오면, 모아 둔 글을 먼저 읽게 이번 턴 앞에 붙인다
    const earlier = this.heldTurns.get(threadId);
    if (earlier && !isRetry) {
      this.heldTurns.delete(threadId);
      addUnread(threadId, earlier.map((t) => this.asText(t)));
    }

    // 첫 턴이 아직 세션을 만드는 중이면 기다렸다가 그 대기열에 넣는다 (바로 보내면 세션이 둘로 갈라진다)
    for (let opening = this.startingTurns.get(threadId); opening && !session && !isRetry; opening = this.startingTurns.get(threadId)) {
      const turn = opening;
      const waiting = { threadId, texts: isVoice ? [] : [this.asText({ userMessage, images, pendingImages, audioTranscriptions })] };
      this.unreadTurns.add(waiting);
      await this.waitFor(() => this.sessions.has(threadId) || this.startingTurns.get(threadId) !== turn, START_WAIT_MS);
      if (!this.unreadTurns.delete(waiting)) return; // 봇이 꺼지며 이미 남겨 두었다
      session = this.sessions.get(threadId) ?? this.restoreSession(threadId, projectPath);
      if (session) break;
      if (turn.signal.aborted || this.startingTurns.get(threadId) === turn) {
        if (!isVoice && !this.closedTurns.has(turn.signal)) {
          addUnread(threadId, waiting.texts);
          this.setReaction(userDiscordMessage, "⏳");
          await thread.send("-# 작업이 멈춰 이 메시지를 아직 전하지 못했습니다. 다음 메시지를 보내면 함께 전합니다.").catch(() => {});
          return;
        }
        await thread.send("*Claude 가 시작되지 않아 이 메시지를 전하지 못했습니다. 다시 보내 주세요.*").catch(() => {});
        return;
      }
    }

    // Check concurrent session limit
    if (!session && this.sessions.size >= this.config.max_concurrent_sessions) {
      await thread.send("*Maximum concurrent sessions reached. Please close an existing session first.*");
      return;
    }

    // If login is pending, treat this message as the authorization code from the browser
    if (this.pendingLoginSession && this.pendingLoginResolve) {
      const code = userMessage.trim();
      this.pendingLoginResolve(code);
      this.pendingLoginResolve = null;
      return;
    }

    // Check Claude Code authentication on new session
    // If token expired, try auto-refresh before prompting for login
    if (!session && !isAuthenticated()) {
      const refreshed = await refreshToken();
      if (refreshed) {
        console.log("[SessionManager] Token auto-refreshed successfully");
      }
    }
    if (!session && !isAuthenticated()) {
      if (this.pendingLoginSession) {
        await thread.send("*Login is already in progress. Please paste the authorization code from the browser.*");
        return;
      }

      try {
        await thread.send("**Claude Code is not logged in.** Starting login flow...");
        const loginSession = startLogin();
        this.pendingLoginSession = loginSession;

        await thread.send(
          `**Please log in via the link below:**\n${loginSession.url}\n\n*After logging in the browser, you will receive an authorization code. **Paste that code here** to complete login.*`
        );

        // Wait for the user to send the code as a Discord message
        const code = await new Promise<string>((resolve) => {
          this.pendingLoginResolve = resolve;
        });

        await thread.send("*Exchanging code for API key...*");

        // Exchange code for API key (direct HTTP calls, no CLI dependency)
        const error = await loginSession.submitCode(code);

        this.pendingLoginSession = null;

        if (!error) {
          await thread.send("**Login successful!** You can now start a new session.");
        } else {
          const truncated = error.length > 500 ? error.substring(0, 500) + "..." : error;
          await thread.send(`*Login failed: ${truncated}*\n\n*Please try again by sending a new message.*`);
        }
        return;
      } catch (err) {
        this.pendingLoginSession = null;
        this.pendingLoginResolve = null;
        const errMsg = err instanceof Error ? err.message : String(err);
        await thread.send(`*Login error: ${errMsg}*`);
        return;
      }
    }

    // Mark as processing or queue message
    if (session) {
      if (session.isProcessing) {
        // Queue the message for later processing
        const queuedMessage: QueuedMessage = {
          userMessage,
          images,
          pendingImages,
          audioTranscriptions,
          userDiscordMessage,
        };
        session.messageQueue.push(queuedMessage);
        const queuePosition = session.messageQueue.length;
        this.setReaction(userDiscordMessage, "⏳");
        await thread.send(this.guard?.covers(threadId) && !this.isVoiceThread(threadId)
          ? "-# 작업 중이라 지금 하는 단계가 끝나는 대로 읽게 했습니다."
          : `*Message queued (position: ${queuePosition}). Will be processed after current task completes.*`);
        return;
      }
      session.isProcessing = true;
      session.lastActivityAt = Date.now();
    }
    const starting = session ? undefined : new AbortController();
    if (starting) this.startingTurns.set(threadId, starting);
    const abortController = session?.abortController ?? starting!;
    const held = isVoice ? [] : takeUnread(threadId);
    const ownMessage = userMessage;
    // 이어 하라는 내부 안내는 사용자의 글이 아니므로 남기지 않는다
    const isNotice = userMessage === RESTART_CONTINUE_PROMPT || userMessage === KEY_SWITCH_CONTINUE_PROMPT || userMessage === HELD_CONTINUE_PROMPT;
    const unread = { threadId, texts: isVoice ? [] : [...held, ...(isNotice ? [] : [this.asText({ userMessage, images, pendingImages, audioTranscriptions })])] };
    this.unreadTurns.add(unread);
    if (held.length > 0) userMessage = `[앞서 보냈지만 전해지지 않은 메시지. 아직 처리하지 않았으니 이번 메시지와 함께 처리하라]\n${held.join("\n\n")}\n\n[이번 메시지]\n${userMessage}`;
    this.setReaction(userDiscordMessage, "🤔");

    // 재시도(키 전환·401)로 다음 sendMessage 에 넘겼으면 그쪽이 대기열을 처리한다
    let handedOff = false;
    /** 다음 sendMessage 에 넘긴다. 이번 글을 다시 보내는 것이면 앞서 못 읽은 글도 되돌려 그쪽이 함께 전하게 한다 */
    const handOff = (resending = true) => {
      handedOff = true;
      this.unreadTurns.delete(unread);
      if (resending) addUnread(threadId, held);
    };

    // API 키 모드면 쉬는 중이 아닌 첫 키로 실행한다. 키가 한도·크레딧·인증 문제를 내면
    // 그 키를 쉬게 하고 다음 키로 같은 세션을 이어간다 (switchApiKey).
    // 쓸 수 있는 키가 없으면 이 기기에 로그인된 Claude Code 구독으로 실행한다.
    const credential = pickCredential(isVoice);
    const apiKey = credentialSecret(credential);
    let keyProblem: { status?: number; detail: string } | null = null;
    const switchApiKey = async (): Promise<boolean> => {
      if (!apiKey || !keyProblem) return false;
      const canSwitch = markApiKeyResting(apiKey, keyProblem.status, keyProblem.detail);
      const current = this.sessions.get(threadId);
      // 키 개수만큼 + 구독 로그인 한 번까지 이어갈 수 있다
      if (!canSwitch || keyRetries >= apiKeyCount() || !current?.sessionId) return false;
      const next = pickCredential();
      await thread.send(next?.kind === "subscription"
        ? `-# 한도 문제로 Claude Code 구독으로 전환해 이어서 진행합니다.`
        : `-# 인증 …${apiKey.slice(-6)} 한도 문제로 다른 인증으로 전환해 이어서 진행합니다.`).catch(() => {});
      if (abortController.signal.aborted) return true; // 알리는 사이 멈췄다
      current.isProcessing = false;
      current.query = null;
      const neverRead = this.unreadTurns.has(unread);
      handOff(neverRead);
      await this.sendMessage(
        threadId, channelId, projectPath, neverRead ? ownMessage : KEY_SWITCH_CONTINUE_PROMPT, thread,
        neverRead ? images : [], neverRead ? pendingImages : [], neverRead ? audioTranscriptions : [], userDiscordMessage, authRetried, keyRetries + 1,
      );
      return true;
    };

    let warmTiming: TurnTiming | undefined;
    try {
      // Fire-and-forget: sendTyping can hang on archived threads / rate-limit queues.
      // The typingInterval below re-issues it every 8s anyway.
      thread.sendTyping().catch(() => {});

      // Emit user message for visualization (include file info if present)
      const fileCount = images.length + pendingImages.length;
      const displayMessage = fileCount > 0
        ? `${userMessage} [+${fileCount} file(s)]`
        : userMessage;
      if (isVoice) this.voiceTurnInterrupted = false;
      this.emitMessage(threadId, 'user', displayMessage);

      const currentMode = session?.mode ?? "action";
      const modePrompt = this.getModePrompt(currentMode);
      // 음성 비서는 역할을 시스템 프롬프트로 받으므로 채널 프롬프트를 섞지 않는다
      const channelSystemPrompt = isVoice ? "" : this.config.channel_system_prompts[channelId] ?? "";
      const globalContext = isVoice ? "" : this.config.global_context ?? "";

      // Build final prompt with channel context (only on first message) and mode
      let textPrompt = userMessage;
      if (!session) {
        const contextParts: string[] = [];
        if (globalContext) {
          contextParts.push(`[Global Context]\n${globalContext}`);
        }
        if (channelSystemPrompt) {
          contextParts.push(`[System Context]\n${channelSystemPrompt}`);
        }
        if (contextParts.length > 0) {
          textPrompt = `${contextParts.join("\n\n")}\n\n[User Message]\n${userMessage}`;
        }
      }
      if (modePrompt) {
        textPrompt = `${modePrompt}\n\n${textPrompt}`;
      }

      // Add audio transcription if present
      if (audioTranscriptions.length > 0) {
        const audioInfo = audioTranscriptions.map((audio) => {
          const durationStr = audio.duration ? ` (${Math.round(audio.duration)}s)` : "";
          return `**${audio.filename}${durationStr}:**\n${audio.text}`;
        }).join("\n\n");
        textPrompt += `\n\n[Voice Message Transcription]\nThe user sent a voice message. Here is the transcribed content:\n${audioInfo}`;
      }

      // Add image save instruction if images are present
      if (pendingImages.length > 0) {
        const imageInfo = pendingImages.map((img, i) =>
          `  [${i}] ${img.filename} (${img.mediaType})`
        ).join("\n");
        textPrompt += `\n\n[Discord Images]\nThe user has attached ${pendingImages.length} image(s). You can save them to the project using the Write tool with base64-decoded content, or ask me to save them by saying "save image [index] to [path]".\n${imageInfo}`;
      }

      // Update existing session's pending images
      if (session && pendingImages.length > 0) {
        session.pendingImages = pendingImages;
      }

      // Build prompt with images if present
      const buildPrompt = (): string | AsyncIterable<SDKUserMessage> => {
        if (images.length === 0) {
          return textPrompt;
        }

        // Create content blocks with images and text
        const contentBlocks: Array<
          | { type: "text"; text: string }
          | { type: "image"; source: { type: "base64"; media_type: "image/jpeg" | "image/png" | "image/gif" | "image/webp"; data: string } }
        > = [];

        // Add images first
        for (const img of images) {
          contentBlocks.push({
            type: "image",
            source: {
              type: "base64",
              media_type: img.mediaType as "image/jpeg" | "image/png" | "image/gif" | "image/webp",
              data: img.data,
            },
          });
        }

        // Add text prompt
        if (textPrompt) {
          contentBlocks.push({ type: "text", text: textPrompt });
        }

        // Return as AsyncIterable
        const userMessage: SDKUserMessage = {
          type: "user",
          message: {
            role: "user",
            content: contentBlocks,
          },
          parent_tool_use_id: null,
          session_id: session?.sessionId ?? "",
        };

        return (async function* () {
          yield userMessage;
        })();
      };

      const finalPrompt = buildPrompt();

      // 쉬는 사이 캐시가 식었고 대화가 크면 먼저 요약한다 (키 전환·인증 재시도로 다시 들어온 경우는 건너뛴다)
      if (session && keyRetries === 0 && !authRetried && this.shouldCompactBeforeTurn(session)) {
        const before = session.contextTokens!;
        const result = await this.runCompact(session, credential);
        if (result.ok) {
          await thread.send(`-# 쉬는 동안 대화가 길어(${formatTokensKo(result.preTokens ?? before)} 토큰) 먼저 요약하고 이어갑니다.`).catch(() => {});
        }
        if (abortController.signal.aborted) {
          this.setReaction(userDiscordMessage, "❌");
          return;
        }
      }
      if (isVoice && this.voiceTurnInterrupted) {
        this.setReaction(userDiscordMessage, "✋");
        return;
      }

      const options = this.turnOptions({ threadId, projectPath, session, credential, abortController, thread });
      const live = isVoice ? this.takeVoiceTurn(options, this.warmKey(session, credential)) : null;
      const timing: TurnTiming = { sentAt: Date.now(), warm: live ? live.startedAt < Date.now() - 50 : false, toolMs: 0, tools: [] };
      if (live) {
        warmTiming = timing;
        this.voiceTurn = live;
        for await (const message of typeof finalPrompt === "string" ? [toUserMessage(finalPrompt, session?.sessionId)] : finalPrompt) live.send(message);
      }
      const response: Query = live?.query ?? query({ prompt: finalPrompt, options });

      // Keep typing indicator alive
      const typingInterval = setInterval(() => {
        thread.sendTyping().catch(() => {});
      }, 8_000);

      let lastTextMessage = "";
      let partialText = "";

      try {
        for await (const message of response) {
          if (live) this.noteTiming(timing, message);
          if (message.type === "stream_event") {
            if (message.event.type === "message_start") partialText = "";
            if (message.event.type === "content_block_delta" && message.event.delta.type === "text_delta") {
              timing.firstAt ??= Date.now();
              partialText += message.event.delta.text;
              if (!this.voiceTurnInterrupted) this.voiceProfile?.onPartialText?.(partialText);
            }
            continue;
          }
          if (message.type === "result") live?.end();
          if (message.type === "system" && message.subtype === "init") {
            // 세션을 만들기 전에 멈춘 첫 턴은 읽지 않은 것으로 남긴다
            if (session || !abortController.signal.aborted) this.unreadTurns.delete(unread);
            // First message: capture session ID

            // 서브세션인 경우: 기존 세션 정보 업데이트만
            if (session && isSubsession(session)) {
              session.sessionId = message.session_id;
              session.query = response;
              session.isProcessing = true;

              // 서브세션용 MCP 서버 설정 (child 도구들)
              response.setMcpServers({
                subsession: {
                  type: 'sdk',
                  name: 'subsession',
                  instance: createMcpServerForSession(session),
                },
              }).catch((err) => {
                console.error(`Failed to set MCP servers for subsession ${threadId}:`, err);
              });
            } else if (session) {
              // 이미 있는 메인 세션: 이번 턴의 query 로 갈아끼우기만 한다
              // (매 턴 새로 만들면 모델·노력도·모드·대기열·서브세션이 초기화된다)
              session.sessionId = message.session_id;
              session.query = response;
              session.isProcessing = true;
              if (this.sessions.get(threadId) === session && !session.abortController.signal.aborted) {
                this.persistSession(session);
              }

              // 음성 턴은 띄울 때 이미 같은 도구를 넣었다. 다시 넣으면 붙는 시간만 더 든다
              if (!live) {
                response.setMcpServers(this.mcpServersFor(threadId, session)).catch((err) => {
                  console.error(`Failed to set MCP servers for thread ${threadId}:`, err);
                });
              }
            } else {
              // 메인 세션인 경우: 새 세션 생성
              if (abortController.signal.aborted) throw new Error("aborted before the session started");
              // Apply pending model if set before session creation
              const pendingModel = this.pendingModels.get(threadId);
              if (pendingModel) {
                this.pendingModels.delete(threadId);
              }
              const pendingEffort = this.pendingEfforts.get(threadId);
              if (pendingEffort) {
                this.pendingEfforts.delete(threadId);
              }

              const sessionInfo: MainSessionInfo = {
                sessionId: message.session_id,
                threadId,
                channelId,
                projectPath,
                query: response,
                abortController,
                totalCostUsd: 0,
                lastActivityAt: Date.now(),
                isProcessing: true,
                mode: "action",
                model: pendingModel,
                effort: pendingEffort,
                pendingImages: pendingImages.length > 0 ? pendingImages : undefined,
                messageQueue: [],
                // Main session specific fields
                isSubsession: false,
                childSubsessions: new Map(),
                nextSubsessionId: 1,
              };
              this.sessions.set(threadId, sessionInfo);
              if (this.startingTurns.get(threadId) === starting) this.startingTurns.delete(threadId);
              session = sessionInfo;
              this.persistSession(sessionInfo);

              // 로컬 터미널에서 같은 세션을 이어갈 수 있도록 resume 명령 안내
              thread
                .send(`-# 로컬에서 이어하기: \`cd ${projectPath} && claude --resume ${message.session_id}\``)
                .catch((err) => console.error(`Failed to send resume hint for ${threadId}:`, err));

              // Save thread info to DB
              try {
                const messageStore = getMessageStore();
                messageStore.upsertThread(threadId, channelId, thread.name);
              } catch (err) {
                console.error('[SessionManager] Failed to save thread info to DB:', err);
              }

              // 메인 세션용 MCP 서버 설정 (parent 도구들). 음성은 띄울 때 넣었다
              if (!live) {
                response.setMcpServers(this.mcpServersFor(threadId, sessionInfo)).catch((err) => {
                  console.error(`Failed to set MCP servers for thread ${threadId}:`, err);
                });
              }

              // Rename thread based on user's first message
              const title = isVoice ? null : generateThreadTitle(userMessage);
              if (title) {
                thread.setName(title).catch((err) => {
                  console.error(`Failed to rename thread ${threadId}:`, err);
                });
              }
            }
          }

          // 메인 대화의 호출만 센다 (서브에이전트 호출은 parent_tool_use_id 가 있고 대화 크기와 무관하다)
          if (message.type === "assistant" && !message.parent_tool_use_id && session) {
            const usage = message.message?.usage as TokenUsage | undefined;
            const tokens = contextTokensOf(usage);
            if (tokens) session.contextTokens = tokens;
            const ttl = cacheTtlOf(usage);
            if (ttl) session.cacheTtlMs = ttl;
          }
          if (message.type === "system" && message.subtype === "compact_boundary") {
            if (session) session.contextTokens = undefined;
            thread.send(`-# 대화가 길어져(${formatTokensKo(message.compact_metadata.pre_tokens)} 토큰) 자동으로 요약했습니다.`).catch(() => {});
          }

          if (message.type === "assistant") {
            // 키 한도·크레딧·인증 오류면 Discord 에 보내지 않고 다음 키로 넘길 준비만 한다
            const apiErrorKind = (message as any).error as string | undefined;
            if (apiKey && apiErrorKind && isApiKeyProblem(apiErrorKind)) {
              keyProblem = { detail: formatAssistantMessage(message) || apiErrorKind };
              continue;
            }
            // Update reaction based on what kind of work the model is doing
            const blocks = (message as any).message?.content;
            if (Array.isArray(blocks)) {
              const hasToolUse = blocks.some((b: any) => b?.type === "tool_use");
              const hasText = blocks.some((b: any) => b?.type === "text" && b.text?.trim());
              if (hasToolUse) {
                this.setReaction(userDiscordMessage, "🔍");
              } else if (hasText) {
                this.setReaction(userDiscordMessage, "💭");
              }
            }
            const text = formatAssistantMessage(message);
            if (text && text !== lastTextMessage) {
              lastTextMessage = text;
              const chunks = splitMessage(text);

              // Emit message for visualization
              this.emitMessage(threadId, 'assistant', text);

              // 작업 세션은 글로만 답한다. 음성은 아이패드 음성 세션(/voice/ask)만 만든다
              for (const chunk of chunks) {
                const sent = thread.send(chunk);
                if (live) sent.catch((err) => console.error("[voice] Discord send failed:", err)); // 디스코드를 기다리느라 답이 늦지 않게
                else await sent;
              }
            }
          }

          if (message.type === "result") {
            const r = message as any;
            if (apiKey && (keyProblem || (r.is_error && isApiKeyProblem(undefined, r.api_error_status, String(r.result ?? ""))))) {
              keyProblem = { status: r.api_error_status, detail: keyProblem?.detail || String(r.result ?? "") };
              continue;
            }
            if (live) this.logTiming(timing);
            if (live && this.voiceTurnInterrupted) {
              this.emitMessage(threadId, 'system', INTERRUPT_NOTE);
              thread.send(INTERRUPT_NOTE).catch(() => {});
              this.setReaction(userDiscordMessage, "✋");
              continue;
            }
            // 되살린 세션의 대화 기록이 없으면 아래 catch 에서 새 세션으로 다시 보낸다 — 오류 카드는 생략
            if (r.is_error && isMissingConversation(r)) continue;
            if (apiKey) markApiKeyOk(apiKey);
            let resultText = formatResultMessage(message);
            if (session?.contextTokens) {
              resultText += ` · 대화 ${formatTokensKo(session.contextTokens)} 토큰`;
            }
            if (session) {
              session.totalCostUsd = message.total_cost_usd;
            }

            // Emit result message with cost for visualization
            this.emitMessage(threadId, 'system', resultText, message.total_cost_usd);

            await thread.send({
              content: resultText,
              components: [
                createModeSelect(session?.mode ?? "action"),
                createEndSessionButton((session?.contextTokens ?? 0) >= COMPACT_BUTTON_MIN_TOKENS),
              ],
            });

            const isError = (message as any).subtype && (message as any).subtype !== "success";
            this.setReaction(userDiscordMessage, isError ? "❌" : "✅");
            // Queue processing is handled exclusively by the outer finally block
            // to avoid a race condition where outer finally overwrites isProcessing=true
            // set by the next sendMessage call.
          }
        }
      } finally {
        clearInterval(typingInterval);
        live?.release();
      }

      // 키 문제로 끝났으면 다음 키로 이어간다. 넘어갈 키가 없으면 원래 오류를 보여준다
      if (keyProblem && !(isVoice && this.voiceTurnInterrupted)) {
        if (await switchApiKey()) return;
        await thread.send(`*Claude API error: ${keyProblem.detail.slice(0, 1800)}*`).catch(() => {});
        this.setReaction(userDiscordMessage, "❌");
      }
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      if (isVoice && this.voiceTurnInterrupted) return; // 끊은 턴은 오류로 끝나는 것이 정상이다

      // SDK 는 오류 결과 뒤에 "Claude Code returned an error result: ..." 를 던진다 — 키 문제면 다음 키로
      if (apiKey && !errMsg.includes("aborted") && (keyProblem || isApiKeyProblemText(errMsg))) {
        keyProblem ??= { detail: errMsg };
        if (await switchApiKey()) return;
      }
      // 미리 띄워 둔 것이 기다리는 사이 죽었으면 새로 띄워 한 번 다시 보낸다 (새로 띄운 것은 warm 이 아니라 되풀이되지 않는다)
      if (session && warmTiming?.warm && !warmTiming.firstAt && !session.abortController.signal.aborted && /exited|terminated|closed|EPIPE|not ready/i.test(errMsg)) {
        console.warn(`[voice] warm CLI was dead (${errMsg.slice(0, 120)}) — starting a new one`);
        session.isProcessing = false;
        session.query = null;
        this.voiceTurn = null;
        handOff();
        await this.sendMessage(threadId, channelId, projectPath, ownMessage, thread, images, pendingImages, audioTranscriptions, userDiscordMessage, authRetried, keyRetries);
        return;
      }
      // 되살린 세션의 대화 기록이 없으면(로컬에서 지웠거나 다른 기기) 새 세션으로 다시 보낸다
      if (session && errMsg.includes("No conversation found") && !abortController.signal.aborted) {
        console.warn(`[SessionManager] Stored session ${session.sessionId} missing for ${threadId} — starting fresh`);
        const queued = session.messageQueue;
        this.sessions.delete(threadId);
        this.forgetSession(threadId);
        if (session.model) this.pendingModels.set(threadId, session.model); // 고른 모델은 새 세션에도 쓴다
        const closes = this.closeCounts.get(threadId);
        handOff();
        const retry = this.sendMessage(
          threadId, channelId, projectPath, ownMessage, thread,
          images, pendingImages, audioTranscriptions, userDiscordMessage, authRetried, keyRetries,
        );
        const waiting = { threadId, texts: isVoice ? [] : queued.map((m) => this.asText(m)) };
        this.unreadTurns.add(waiting);
        await retry.finally(() => { if (!this.unreadTurns.delete(waiting)) queued.length = 0; }); // 봇이 꺼지며 이미 남겨 두었다
        if (this.closeCounts.get(threadId) !== closes) return; // 그 사이 사용자가 닫았다
        const fresh = this.sessions.get(threadId);
        if (!fresh && !isVoice) addUnread(threadId, queued.splice(0).map((m) => this.asText(m)));
        if (fresh && queued.length > 0) {
          fresh.messageQueue.push(...queued);
          if (!fresh.isProcessing) this.processNextQueuedMessage(threadId, thread);
        }
        return;
      }
      const isAuth401 = errMsg.includes("401") || errMsg.includes("authentication_error") || errMsg.includes("Invalid authentication credentials");

      // Auth 401 safety net: a spawned cli.js token went stale (rare lineage
      // collision). Refresh the bot-private token and retry this message ONCE
      // so the user never sees the error. The refresh updates the env token
      // that the next spawned cli.js inherits.
      if (isAuth401 && !authRetried && !errMsg.includes("aborted") && !process.env.ANTHROPIC_API_KEY) {
        console.warn(`[SessionManager] 401 on thread ${threadId} — refreshing bot token and retrying once...`);
        const refreshed = await refreshBotToken().catch(() => false);
        if (refreshed && !abortController.signal.aborted) {
          if (session) { session.isProcessing = false; session.query = null; }
          handOff();
          await this.sendMessage(
            threadId, channelId, projectPath, ownMessage, thread,
            images, pendingImages, audioTranscriptions, userDiscordMessage, true,
          );
          return;
        }
      }

      if (!errMsg.includes("aborted") && !abortController.signal.aborted) {
        console.error(`Session error for thread ${threadId}:`, err);
        // Truncate error message to fit Discord's 2000 char limit
        const truncatedErr = errMsg.length > 1900 ? errMsg.slice(0, 1900) + "..." : errMsg;
        await thread.send(`*Session error: ${truncatedErr}*`).catch(() => {});
      }
      this.setReaction(userDiscordMessage, "❌");
    } finally {
      if (starting && this.startingTurns.get(threadId) === starting) this.startingTurns.delete(threadId);
      // 시작하기 전에 멈춘 턴의 글은 아무도 읽지 못했다. 오류로 끝났으면 이번 글은 오류를 본 사용자가 다시 보내므로 앞서 남은 글만 되돌린다
      if (this.unreadTurns.delete(unread) && !this.closedTurns.has(abortController.signal)) {
        addUnread(threadId, abortController.signal.aborted ? unread.texts : held);
      }
      if (session && !handedOff) {
        session.isProcessing = false;
        session.query = null;
        session.lastTurnEndedAt = Date.now();
      }
      // 멈춘 뒤 같은 스레드에서 새 턴이 이미 시작됐으면 그 상태를 건드리지 않는다
      if (session && !handedOff && this.sessions.get(threadId) === session) {
        this.markSessionIdle(session);
        if (isVoice) {
          this.voiceTurn = null;
          if (session.messageQueue.length === 0) this.prewarmVoice(thread);
        }

        // Process next queued message. This is the sole queue processor.
        // processNextQueuedMessage calls sendMessage synchronously (up to the first
        // await), so sendMessage sets session.isProcessing=true before this finally
        // block returns — eliminating the race condition where a concurrent message
        // could see isProcessing=false and bypass the queue.
        if (session.messageQueue.length > 0) {
          this.processNextQueuedMessage(threadId, thread);
        }
      }
      if (!handedOff && !this.isShuttingDown) this.guard?.turnEnded(threadId);
    }
  }

  /**
   * Process the next message in the queue for a session.
   */
  private processNextQueuedMessage(threadId: string, thread: ThreadChannel): void {
    const session = this.sessions.get(threadId);
    if (!session || session.messageQueue.length === 0) {
      return;
    }

    const holdable = (m: QueuedMessage) => m.images.length === 0 && m.pendingImages.length === 0 && !m.userMessage.startsWith(AGENT_MESSAGE_PREFIX);
    if (this.restartDrain?.isHolding && isMainSession(session) && !this.isVoiceThread(threadId) && session.messageQueue.every(holdable)) {
      for (const m of session.messageQueue.splice(0)) {
        this.holdTurn(threadId, { channelId: session.channelId, projectPath: session.projectPath, thread, userMessage: m.userMessage,
          images: m.images, pendingImages: m.pendingImages, audioTranscriptions: m.audioTranscriptions ?? [], userDiscordMessage: m.userDiscordMessage });
      }
      return;
    }

    const nextMessage = session.messageQueue.shift()!;
    const remainingCount = session.messageQueue.length;

    // Notify user about processing queued message
    thread.send(
      remainingCount > 0
        ? `*Processing queued message... (${remainingCount} more in queue)*`
        : `*Processing queued message...*`
    ).catch(() => {});

    // Process the queued message (don't await to avoid blocking)
    this.sendMessage(
      threadId,
      session.channelId,
      session.projectPath,
      nextMessage.userMessage,
      thread,
      nextMessage.images,
      nextMessage.pendingImages,
      nextMessage.audioTranscriptions ?? [],
      nextMessage.userDiscordMessage,
    ).catch((err) => {
      console.error(`Failed to process queued message for thread ${threadId}:`, err);
    });
  }

  /**
   * Handle permission response from Discord button interaction.
   */
  handlePermissionResponse(
    threadId: string,
    toolUseId: string,
    action: "allow" | "allow_always" | "deny"
  ): boolean {
    const session = this.sessions.get(threadId);
    if (!session?.pendingPermission) {
      return false;
    }

    if (session.pendingPermission.toolUseId !== toolUseId) {
      return false;
    }

    const { resolve, suggestions, input } = session.pendingPermission;
    session.pendingPermission = undefined;

    switch (action) {
      case "allow":
        resolve({
          behavior: "allow",
          updatedInput: input,
        });
        break;
      case "allow_always":
        resolve({
          behavior: "allow",
          updatedInput: input,
          updatedPermissions: suggestions,
        });
        break;
      case "deny":
        resolve({
          behavior: "deny",
          message: "User denied permission",
          interrupt: true,
        });
        break;
    }

    return true;
  }

  /**
   * Handle question response from Discord button/select interaction.
   */
  async handleQuestionResponse(
    threadId: string,
    toolUseId: string,
    questionIndex: number,
    selectedOption: number | string,
    thread: ThreadChannel
  ): Promise<boolean> {
    const session = this.sessions.get(threadId);
    if (!session?.pendingPermission?.isQuestion) {
      return false;
    }

    if (session.pendingPermission.toolUseId !== toolUseId) {
      return false;
    }

    const { resolve, input, questions, currentQuestionIndex } = session.pendingPermission;
    if (!questions || !questions[questionIndex]) {
      return false;
    }

    // Build the answer based on selected option
    let answer: string;
    if (typeof selectedOption === "number") {
      const option = questions[questionIndex].options[selectedOption];
      answer = option?.label ?? String(selectedOption);
    } else {
      // Custom text input
      answer = selectedOption;
    }

    // Store the answer
    const header = questions[questionIndex].header;
    session.pendingPermission.selectedAnswers = session.pendingPermission.selectedAnswers || {};
    session.pendingPermission.selectedAnswers[header] = answer;

    // Check if there are more questions
    const nextIndex = (currentQuestionIndex ?? 0) + 1;
    if (nextIndex < questions.length) {
      // Send next question
      await this.sendNextQuestion(threadId, thread, session.pendingPermission);
      return true;
    }

    // All questions answered, resolve
    const answers = session.pendingPermission.selectedAnswers;
    const updatedInput = {
      ...input,
      answers,
    };

    session.pendingPermission = undefined;

    resolve({
      behavior: "allow",
      updatedInput,
    });

    return true;
  }

  /**
   * Handle question select menu response (for multi-select).
   */
  async handleQuestionSelectResponse(
    threadId: string,
    toolUseId: string,
    questionIndex: number,
    selectedValues: string[],
    thread: ThreadChannel
  ): Promise<boolean> {
    const session = this.sessions.get(threadId);
    if (!session?.pendingPermission?.isQuestion) {
      return false;
    }

    if (session.pendingPermission.toolUseId !== toolUseId) {
      return false;
    }

    const { resolve, input, questions, currentQuestionIndex } = session.pendingPermission;
    if (!questions || !questions[questionIndex]) {
      return false;
    }

    // Build the answer based on selected options
    const selectedLabels = selectedValues.map((v) => {
      const idx = parseInt(v, 10);
      if (isNaN(idx)) return v;
      return questions[questionIndex].options[idx]?.label ?? v;
    });

    const answer = selectedLabels.join(", ");
    const header = questions[questionIndex].header;

    session.pendingPermission.selectedAnswers = session.pendingPermission.selectedAnswers || {};
    session.pendingPermission.selectedAnswers[header] = answer;

    // Check if there are more questions
    const nextIndex = (currentQuestionIndex ?? 0) + 1;
    if (nextIndex < questions.length) {
      // Send next question
      await this.sendNextQuestion(threadId, thread, session.pendingPermission);
      return true;
    }

    // All questions answered, resolve
    const answers = session.pendingPermission.selectedAnswers;
    const updatedInput = {
      ...input,
      answers,
    };

    session.pendingPermission = undefined;

    resolve({
      behavior: "allow",
      updatedInput,
    });

    return true;
  }

  /**
   * Handle question cancel button.
   */
  handleQuestionCancel(threadId: string, toolUseId: string): boolean {
    const session = this.sessions.get(threadId);
    if (!session?.pendingPermission) {
      return false;
    }

    if (session.pendingPermission.toolUseId !== toolUseId) {
      return false;
    }

    const { resolve } = session.pendingPermission;
    session.pendingPermission = undefined;

    resolve({
      behavior: "deny",
      message: "User cancelled the question",
      interrupt: true,
    });

    return true;
  }

  /**
   * Stop (abort) the current session for a thread.
   */
  async stopSession(threadId: string, thread: ThreadChannel): Promise<void> {
    const session = this.sessions.get(threadId);
    if (!session) {
      await thread.send("*No active session in this thread.*");
      return;
    }

    this.closeSession(threadId);
    await thread.send(`*Session stopped. Total cost: $${session.totalCostUsd.toFixed(4)}*`);
  }

  /**
   * Get cost info for the current session.
   */
  async getCost(threadId: string, thread: ThreadChannel): Promise<void> {
    const session = this.sessions.get(threadId);
    if (!session) {
      await thread.send("*No active session in this thread.*");
      return;
    }

    await thread.send(`*Current session cost: $${session.totalCostUsd.toFixed(4)}*`);
  }

  /**
   * Save a pending image to the project directory.
   */
  async saveImage(
    threadId: string,
    imageIndex: number,
    targetPath: string,
    thread: ThreadChannel
  ): Promise<string | null> {
    const session = this.sessions.get(threadId);
    if (!session) {
      await thread.send("*No active session in this thread.*");
      return null;
    }

    if (!session.pendingImages || session.pendingImages.length === 0) {
      await thread.send("*No images available to save. Send an image first.*");
      return null;
    }

    const image = session.pendingImages[imageIndex];
    if (!image) {
      await thread.send(`*Invalid image index. Available: 0-${session.pendingImages.length - 1}*`);
      return null;
    }

    const result = await saveDiscordImage(image, session.projectPath, targetPath);
    if (result.success && result.savedPath) {
      await thread.send(`*Image saved to: \`${result.savedPath}\`*`);
      return result.savedPath;
    } else {
      await thread.send(`*Failed to save image: ${result.error}*`);
      return null;
    }
  }

  /**
   * List pending images for the session.
   */
  listPendingImages(threadId: string): string {
    const session = this.sessions.get(threadId);
    if (!session?.pendingImages || session.pendingImages.length === 0) {
      return "No images available.";
    }
    return formatPendingImagesList(session.pendingImages);
  }

  /**
   * End the session and archive the thread.
   */
  async endSession(threadId: string, thread: ThreadChannel): Promise<void> {
    const session = this.sessions.get(threadId);

    this.closeSession(threadId);
    if (session) await thread.send(`*Session ended. Total cost: $${session.totalCostUsd.toFixed(4)}*`);

    // Archive the thread
    await thread.setArchived(true);
  }

  private cleanupIdleSessions(timeoutMs: number): void {
    const now = Date.now();
    for (const [threadId, session] of this.sessions) {
      if (!session.isProcessing && now - session.lastActivityAt > timeoutMs) {
        console.log(`Cleaning up idle session for thread ${threadId}`);
        session.abortController.abort();
        this.sessions.delete(threadId);
        this.forgetSession(threadId);

        // Notify thread and archive it
        this.notifyAndArchiveIdleSession(threadId, session).catch((err) => {
          console.error(`Failed to notify/archive idle session ${threadId}:`, err);
        });
      }
    }
  }

  /**
   * Notify the thread about session timeout and archive it.
   */
  private async notifyAndArchiveIdleSession(threadId: string, session: SessionInfo): Promise<void> {
    if (!this.client) return;

    try {
      const channel = await this.client.channels.fetch(threadId).catch(() => null);
      if (!channel || !("send" in channel)) return;

      const thread = channel as ThreadChannel;
      const timeoutMinutes = this.config.session_timeout_minutes;

      await thread.send(
        `*Session automatically ended due to ${timeoutMinutes} minutes of inactivity. Total cost: $${session.totalCostUsd.toFixed(4)}*`
      );
      await thread.setArchived(true);
    } catch (err) {
      console.error(`Failed to notify/archive thread ${threadId}:`, err);
    }
  }

  /**
   * 봇 종료: 세션 기록과 작업 중 표시를 DB 에 남겨, 재시작 뒤 같은 스레드에서 자동으로 이어가게 한다.
   */
  async gracefulShutdown(): Promise<void> {
    clearInterval(this.cleanupInterval);
    this.isShuttingDown = true;
    for (const turn of this.unreadTurns) addUnread(turn.threadId, turn.texts);
    this.unreadTurns.clear();
    for (const turn of this.startingTurns.values()) turn.abort();
    const routes: Record<string, HeldRoute> = {};
    for (const session of this.sessions.values()) {
      if (!isMainSession(session) || this.isVoiceThread(session.threadId)) continue;
      const queued = session.messageQueue.splice(0).map((m) => this.asText(m));
      addUnread(session.threadId, queued);
      // 쉬던 세션의 대기열은 재시작 뒤 이어서 처리한다 (돌던 세션은 자동 재개가 함께 전한다)
      if (queued.length > 0 && !session.isProcessing) routes[session.threadId] = { channelId: session.channelId, projectPath: session.projectPath };
    }
    // 안전 재시작을 기다리며 모아 둔 메시지는 재시작 직후 이어서 처리한다
    for (const [threadId, list] of this.heldTurns) {
      addUnread(threadId, list.map((t) => this.asText(t)));
      const last = list[list.length - 1];
      routes[threadId] = { channelId: last.channelId, projectPath: last.projectPath };
    }
    this.heldTurns.clear();
    for (const [threadId, route] of this.pendingReplays) routes[threadId] ??= route;
    this.pendingReplays.clear();
    saveHeldRoutes(dataDir(), routes);

    const interrupted = Array.from(this.sessions.values())
      .filter((session) => session.isProcessing && isMainSession(session)).length;
    for (const session of this.sessions.values()) {
      session.abortController.abort();
    }
    console.log(`Shutting down with ${this.sessions.size} session(s), ${interrupted} interrupted (resume on restart)`);
    this.sessions.clear();
  }

  destroy(): void {
    clearInterval(this.cleanupInterval);
    for (const [, session] of this.sessions) {
      session.abortController.abort();
    }
    this.sessions.clear();
  }

  // ============================================
  // Subsession Management
  // ============================================

  /**
   * Build Stateful Agent system prompt
   */
  private buildSubsessionSystemPrompt(
    id: number,
    alias: string,
    description: string,
    parentThreadId: string,
    context?: SubsessionContext
  ): string {
    let prompt = `## 당신의 정체

당신은 **Stateful Agent**입니다. 메인 에이전트와 협업하는 독립 에이전트로, 별도의 Discord 스레드에서 실행됩니다.

**중요**: 메인 에이전트는 당신의 일반 텍스트 응답을 볼 수 없습니다.
모든 결과, 질문, 보고는 **반드시 MCP 도구를 통해** 전달해야 합니다.

## 역할
${description}

## 에이전트 정보
- ID: ${id}
- Alias: ${alias}
- 부모 스레드: ${parentThreadId}
`;

    if (context) {
      prompt += `\n## 컨텍스트\n`;
      if (context.background) {
        prompt += `### 배경\n${context.background}\n`;
      }
      if (context.relevant_files?.length) {
        prompt += `### 관련 파일\n${context.relevant_files.map(f => `- ${f}`).join('\n')}\n`;
      }
      if (context.constraints?.length) {
        prompt += `### 제약 조건\n${context.constraints.map(c => `- ${c}`).join('\n')}\n`;
      }
    }

    prompt += `
## 통신 방식 (필수!)

메인 에이전트와 소통하려면 **반드시 MCP 도구를 사용**해야 합니다:

| 상황 | 사용할 도구 |
|------|------------|
| 결과 보고 | \`notify_parent(type: "info", message: "...")\` |
| 경고/주의 | \`notify_parent(type: "warning", message: "...")\` |
| 질문하기 | \`ask_parent(type: "question", message: "...")\` |
| 승인 요청 | \`ask_parent(type: "approval_request", message: "...")\` |

⚠️ **텍스트만 출력하고 도구를 호출하지 않으면 메인 에이전트는 아무것도 받지 못합니다!**

## 코드 변경 규칙

1. **분석/조사**: 자유롭게 수행
2. **코드 변경 전**: 반드시 메인에 승인 요청
   - \`ask_parent(type: "approval_request", message: "변경 계획...")\`
   - 승인 받은 후 진행
3. **메인이 명확히 지시한 경우**: 바로 수행 가능

## 사용 가능한 도구
- \`notify_parent\`: 메인에게 단방향 알림 (결과 보고, 정보 전달, 경고)
- \`ask_parent\`: 메인에게 질문/승인 요청 (응답 대기)
- \`update_progress\`: 진행 상황 업데이트
- \`list_agents\`: 형제 에이전트 목록 확인 (읽기 전용)

## 작업 흐름 예시

\`\`\`
1. 작업 수행 (분석, 조사, 코드 변경 등)
2. 결과를 MCP 도구로 보고:
   - 성공: notify_parent(type: "info", message: "완료: [결과 요약]")
   - 질문: ask_parent(type: "question", message: "[질문 내용]")
   - 승인 필요: ask_parent(type: "approval_request", message: "[변경 계획]")
\`\`\`

**절대로 MCP 도구 호출 없이 작업을 마치지 마세요.**
`;

    return prompt;
  }

  /**
   * Handle subsession creation callback
   */
  private async handleSubsessionCreated(
    state: SubsessionState,
    description: string,
    parentThreadId: string,
    context?: SubsessionContext
  ): Promise<void> {
    if (!this.client) {
      throw new Error('Discord client not initialized');
    }

    // Find parent session by threadId
    const parentSession = this.sessions.get(parentThreadId);
    if (!parentSession || !isMainSession(parentSession)) {
      throw new Error(`Parent session not found for threadId: ${parentThreadId}`);
    }

    // Register in parent's childSubsessions
    parentSession.childSubsessions.set(state.id, state);

    // Get the subsession thread
    const thread = await this.client.channels.fetch(state.threadId) as ThreadChannel;
    if (!thread) {
      throw new Error('Subsession thread not found');
    }

    // Build system prompt for subsession
    const systemPrompt = this.buildSubsessionSystemPrompt(
      state.id,
      state.alias,
      description,
      parentSession.threadId,
      context
    );

    // Send initial message to agent thread
    await thread.send(`*Stateful Agent \`${state.alias}\` (ID: ${state.id}) 시작됨*\n\n${description}`);

    // Create subsession SessionInfo
    const subsessionInfo: SubsessionSessionInfo = {
      sessionId: '', // Will be set on first message
      threadId: state.threadId,
      channelId: parentSession.channelId,
      projectPath: parentSession.projectPath,
      query: null,
      abortController: new AbortController(),
      totalCostUsd: 0,
      lastActivityAt: Date.now(),
      isProcessing: false,
      mode: 'action',
      messageQueue: [],
      // Subsession specific fields
      isSubsession: true,
      subsessionId: state.id,
      alias: state.alias,
      parentThreadId: parentSession.threadId,
      subsessionSystemPrompt: systemPrompt,  // 시스템 프롬프트 저장
    };

    this.sessions.set(state.threadId, subsessionInfo);

    // Register message handler for subsession (receives tasks from parent)
    interSessionBus.registerHandler(state.threadId, async (message) => {
      if (message.type === 'task') {
        // Received task from parent - send to subsession
        await this.sendMessage(
          state.threadId,
          parentSession!.channelId,
          parentSession!.projectPath,
          message.content,
          thread
        );
      }
    });

    // Register message handler for parent session (receives notify/request from agents)
    // Only register once (check if already registered)
    const parentThread = await this.client.channels.fetch(parentSession.threadId) as ThreadChannel;
    if (parentThread && !interSessionBus.hasHandler(parentSession.threadId)) {
      interSessionBus.registerHandler(parentSession.threadId, async (message) => {
        if (message.type === 'notify' || message.type === 'request') {
          // Format message to inject into main session
          const typeLabel = message.type === 'request'
            ? (message.content.includes('승인') ? '승인 요청' : '질문')
            : '알림';

          const formattedMessage = [
            `${AGENT_MESSAGE_PREFIX} ${message.from.alias || 'unknown'}]`,
            `타입: ${typeLabel}`,
            message.requestId ? `요청 ID: ${message.requestId}` : null,
            `내용: ${message.content}`,
          ].filter(Boolean).join('\n');

          // Get fresh parent session reference
          const currentParentSession = this.sessions.get(parentSession.threadId);

          // If main session is processing AND has an active query, inject directly
          if (currentParentSession?.isProcessing && currentParentSession?.query) {
            try {
              // Use streamInput to inject into ongoing conversation
              // This avoids the queue deadlock when subsessions send ask_parent/notify_parent
              const userMessage: SDKUserMessage = {
                type: 'user',
                message: {
                  role: 'user',
                  content: formattedMessage,
                },
                parent_tool_use_id: null,
                session_id: currentParentSession.sessionId,
                isSynthetic: true,
              };

              // Create async iterable for streamInput
              await currentParentSession.query.streamInput((async function* () {
                yield userMessage;
              })());

              console.log(`[SessionManager] Injected agent message directly into main session: ${message.from.alias}`);
            } catch (err) {
              console.error(`[SessionManager] Failed to inject message, falling back to queue:`, err);
              // Fallback to queue if injection fails
              await this.sendMessage(
                parentSession!.threadId,
                parentSession!.channelId,
                parentSession!.projectPath,
                formattedMessage,
                parentThread
              );
            }
          } else {
            // Main session is idle, send normally
            await this.sendMessage(
              parentSession!.threadId,
              parentSession!.channelId,
              parentSession!.projectPath,
              formattedMessage,
              parentThread
            );
          }
        }
      });
    }
  }

  /**
   * Handle subsession closed callback
   */
  private async handleSubsessionClosed(threadId: string): Promise<void> {
    const session = this.sessions.get(threadId);
    if (!session) return;

    // Abort the session
    session.abortController.abort();

    // If it's a subsession, remove from parent's childSubsessions
    if (isSubsession(session)) {
      const parentSession = this.sessions.get(session.parentThreadId);
      if (parentSession && isMainSession(parentSession)) {
        parentSession.childSubsessions.delete(session.subsessionId);
      }
    }

    // Remove from sessions
    this.sessions.delete(threadId);

    // Cleanup InterSessionBus
    interSessionBus.cleanup(threadId);
  }

  /**
   * Check if a session is a subsession
   */
  isSessionSubsession(threadId: string): boolean {
    const session = this.sessions.get(threadId);
    return session ? isSubsession(session) : false;
  }

  /**
   * Get parent thread ID for a subsession
   */
  getParentThreadId(threadId: string): string | undefined {
    const session = this.sessions.get(threadId);
    if (session && isSubsession(session)) {
      return session.parentThreadId;
    }
    return undefined;
  }

  // ============================================
  // Visualization Support
  // ============================================

  /**
   * Register a callback to receive message events for visualization.
   */
  onMessage(callback: MessageCallback): void {
    this.messageCallbacks.push(callback);
  }

  /**
   * Emit a message event to all registered callbacks and save to DB.
   */
  private emitMessage(threadId: string, role: 'user' | 'assistant' | 'system', content: string, cost?: number): void {
    // Save to local DB
    try {
      const messageStore = getMessageStore();
      messageStore.addMessage({
        id: `${threadId}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        threadId,
        timestamp: Date.now(),
        role,
        content,
        cost,
      });
    } catch (err) {
      console.error('[SessionManager] Failed to save message to DB:', err);
    }

    // Notify callbacks
    for (const callback of this.messageCallbacks) {
      try {
        callback(threadId, role, content, cost);
      } catch (err) {
        console.error('[SessionManager] Message callback error:', err);
      }
    }
  }

  /**
   * Get all active sessions (for visualization).
   */
  getAllSessions(): Map<string, SessionInfo> {
    return this.sessions;
  }

  /**
   * Get Discord client reference (for visualization).
   */
  getDiscordClient(): Client | null {
    return this.client;
  }
}
