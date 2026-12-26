import type { Message } from "discord.js";
import type { Query, PermissionResult, PermissionUpdate } from "@anthropic-ai/claude-agent-sdk";

export type SessionMode = "action" | "plan" | "ask";

export interface ImageContent {
  type: "image";
  data: string;
  mediaType: string;
}

export interface PendingImage {
  index: number;
  url: string;
  filename: string;
  data: string;
  mediaType: string;
}

export interface AudioTranscription {
  filename: string;
  text: string;
  duration?: number;
}

export interface QueuedMessage {
  userMessage: string;
  images: ImageContent[];
  pendingImages: PendingImage[];
  audioTranscriptions?: AudioTranscription[];
  userDiscordMessage?: Message;
}

import type { GithubAutofixConfig } from "./services/githubAutofix.js";

export interface AppConfig {
  github_autofix?: GithubAutofixConfig;  // GitHub 이슈 자동 수정 (claude-fix 라벨 → PR)
  channel_project_map: Record<string, string>;
  channel_system_prompts: Record<string, string>;
  global_context?: string;
  permission_mode: "default" | "acceptEdits" | "bypassPermissions";
  max_budget_usd: number;
  max_turns: number;
  max_concurrent_sessions: number;
  session_timeout_minutes: number;
  allowed_users: string[];
  // 끊긴 세션을 대신 깨우는 봇들. 이 봇이 보낸 메시지 중 FOLLOWUP_PREFIX 로 시작하는 것만 사용자 메시지처럼 처리한다
  followup_bots?: string[];
  openai_api_key?: string;
  whisper_mode?: "api" | "local";  // "api" uses OpenAI API, "local" uses local whisper CLI
  whisper_model?: string;  // For local mode: tiny, base, small, medium, large
  // TTS settings
  tts_voice?: string;  // Voice to use: ko-KR-SunHiNeural (female), ko-KR-InJoonNeural (male)
  // Visualization settings
  visualization_enabled?: boolean;  // Enable web visualization (default: false)
  visualization_port?: number;  // Web server port (default: 3848)
  visualization_password?: string;  // Password for web access (required if enabled)
  visualization_channels?: Record<string, ChannelDisplayConfig>;  // Channel display settings
  // Settings channel for bot notifications
  settings_channel_id?: string;  // Discord channel ID for bot status notifications
  // User-defined channel order for visualization
  visualization_channel_order?: string[];  // Ordered list of channel IDs
  // User-defined collapsed channels for visualization
  visualization_collapsed_channels?: string[];  // List of collapsed channel IDs
  // User-defined channel emojis for visualization
  visualization_channel_emojis?: Record<string, string>;  // channelId -> emoji
  // 대화 압축(컨텍스트 요약) — 토큰 사용량을 줄이기 위한 기준
  auto_compact_window?: number;  // 이 토큰 수를 넘으면 Claude Code 가 자동 압축한다 (기본 200000)
  idle_compact_min_tokens?: number;  // 캐시가 식은 뒤 첫 메시지에서 이 크기 이상이면 먼저 압축한다 (기본 120000)
  voice?: VoiceConfig;  // 음성 비서(시리 단축어 → HTTP) 설정. 없으면 꺼진다
}

/** 음성 비서: 대화 세션 하나가 작업을 다른 스레드에 맡기고 관리한다 */
export interface VoiceConfig {
  enabled: boolean;
  dispatch_channel_id: string;     // 음성 비서 스레드와 맡긴 작업 스레드를 만들 채널
  model?: string;                  // 음성 대화 모델 (기본 claude-sonnet-5-6)
  worker_model?: string;           // 맡긴 작업의 기본 모델. 맡길 때 고른 모델이 우선 (없으면 기본 모델)
  auto_compact_window?: number;    // 음성 대화 자동 압축 기준 (기본 200000)
  idle_compact_after_ms?: number;  // 마지막 대화 뒤 이만큼 조용하면 미리 압축 (기본 300000)
  idle_compact_min_tokens?: number; // 미리 압축할 최소 크기 (기본 40000)
  max_running_tasks?: number;      // 동시에 돌릴 맡긴 작업 수 (기본 3)
  http_host?: string;              // 기본 0.0.0.0 (토큰 필수)
  http_port?: number;              // 기본 3858
  reply_timeout_ms?: number;       // 이 안에 답이 없으면 "맡겨 뒀다"로 먼저 답한다 (기본 50000)
  https_port?: number;             // 홈캠용 https (기본 3859, data/certs 에 인증서가 있을 때만)
  night_start?: string;            // 야간 모드가 저절로 켜지는 시각 "HH:MM" (한국 시간, 기본 00:00)
  night_end?: string;              // 꺼지는 시각 (기본 07:00). 시작과 같으면 저절로 켜지지 않는다
  board_rotate_seconds?: number;   // 현황판이 다음 화면으로 넘어가는 간격 (기본 9초)
  talk_seconds?: number;           // 답한 뒤 다시 부르지 않아도 듣고 있는 시간 (기본 25초)
  // 부름 없이 이어 한 말은 등록한 목소리와 이만큼 닮아야 받고, 사용자 말에 섞인 덜 닮은 문장은 뺀다.
  // 기본 0.35. TV 소리가 들어오면 올리고 내 말이 무시되면 내린다. 0 이면 목소리를 보지 않는다
  voice_match?: number;
  home_cam_webhook_id?: string;    // 외출 모드를 켜고 끌 수 있는 웹후크 (아이폰 단축어 자동화)
}

export interface ChannelDisplayConfig {
  name?: string;       // Custom display name (overrides Discord channel name)
  order?: number;      // Sort order (lower = higher priority, default: 999)
  collapsed?: boolean; // Start collapsed (default: false)
  hidden?: boolean;    // Hide from dashboard (default: false)
}

export interface VisualizationSettings {
  channel_order?: string[];  // Ordered list of channel IDs
}

export interface QuestionOption {
  label: string;
  description?: string;
}

export interface Question {
  question: string;
  header: string;
  options: QuestionOption[];
  multiSelect: boolean;
}

export interface PendingPermission {
  toolName: string;
  input: Record<string, unknown>;
  toolUseId: string;
  askedAt: number;
  suggestions?: PermissionUpdate[];
  resolve: (result: PermissionResult) => void;
  // For AskUserQuestion
  isQuestion?: boolean;
  questions?: Question[];
  selectedAnswers?: Record<string, string>;
  awaitingCustomInput?: boolean;
  customInputQuestionIndex?: number;
  currentQuestionIndex?: number;
}

// ============================================
// Session Types (Main & Subsession)
// ============================================

// 공통 필드
export interface BaseSessionInfo {
  sessionId: string;
  threadId: string;
  channelId: string;
  projectPath: string;
  query: Query | null;
  abortController: AbortController;
  totalCostUsd: number;
  lastActivityAt: number;
  isProcessing: boolean;
  mode: SessionMode;
  model?: string;
  effort?: string; // low | medium | high | xhigh | max (undefined = default)
  pendingPermission?: PendingPermission;
  pendingImages?: PendingImage[];
  messageQueue: QueuedMessage[];
  contextTokens?: number;  // 마지막 API 호출에 실린 대화 크기 (입력 + 캐시 쓰기 + 캐시 읽기)
  lastTurnEndedAt?: number;  // 마지막 턴이 끝난 시각 — 프롬프트 캐시가 식었는지 판단한다
  cacheTtlMs?: number;  // 이 세션 호출이 쓰는 캐시 유지 시간 (구독 1시간, API 키 5분)
}

// 메인 세션 전용
export interface MainSessionInfo extends BaseSessionInfo {
  isSubsession: false;
  childSubsessions: Map<number, SubsessionState>;
  nextSubsessionId: number;
}

// 서브세션 전용
export interface SubsessionSessionInfo extends BaseSessionInfo {
  isSubsession: true;
  subsessionId: number;
  alias: string;
  parentThreadId: string;
  lastResult?: string;
  progress?: string;
  subsessionSystemPrompt?: string;  // 서브세션 전용 시스템 프롬프트
}

// 유니온 타입
export type SessionInfo = MainSessionInfo | SubsessionSessionInfo;

// 타입 가드
export function isSubsession(session: SessionInfo): session is SubsessionSessionInfo {
  return session.isSubsession === true;
}

export function isMainSession(session: SessionInfo): session is MainSessionInfo {
  return session.isSubsession === false;
}

// ============================================
// Subsession Types
// ============================================

export type SubsessionStatus = 'idle' | 'working' | 'completed' | 'error';

export interface SubsessionState {
  id: number;
  alias: string;
  threadId: string;
  status: SubsessionStatus;
  progress?: string;
  lastResult?: string;
  lastError?: string;
  createdAt: number;
  lastActivityAt: number;
  assignedPaths?: string[];
}

export interface SubsessionContext {
  relevant_files?: string[];
  background?: string;
  constraints?: string[];
}

// ============================================
// Inter-Session Communication
// ============================================

export interface InterSessionMessage {
  id: string;
  timestamp: number;
  from: {
    threadId: string;
    alias?: string;
    isMain: boolean;
  };
  to: {
    threadId: string;
    alias?: string;
  };
  type: 'task' | 'result' | 'notify' | 'request' | 'response' | 'status_update';
  content: string;
  summary: string;
  taskId?: string;
  requestId?: string;
  waitingForResponse: boolean;
}

export interface PendingTask {
  taskId: string;
  targetThreadId: string;
  targetAlias?: string;
  task: string;
  delegatedAt: number;
  checkAfterMs: number;
  timeoutId?: NodeJS.Timeout;
}

export interface PendingResponse {
  requestId: string;
  fromThreadId: string;
  fromAlias?: string;
  message: string;
  type: 'question' | 'approval_request';
  requestedAt: number;
  timeoutMs: number;
  resolve: (response: { approved?: boolean; response: string; timeout: boolean }) => void;
}

// ============================================
// Subsession Limits
// ============================================

export const SUBSESSION_LIMITS = {
  MAX_SUBSESSIONS_PER_SESSION: 5,
  MAX_TOTAL_SUBSESSIONS: 20,
  IDLE_TIMEOUT_MS: 86400000, // 24시간
  DEFAULT_CHECK_AFTER_MS: 120000, // 2분
} as const;

export const RESULT_LIMITS = {
  SUMMARY_MAX_LENGTH: 500,
  RESULT_MAX_LENGTH: 10000,
  ATTACHMENT_MAX_SIZE: 100000,
  MAX_ATTACHMENTS: 3,
} as const;

export const ALIAS_RULES = {
  pattern: /^[a-z][a-z0-9-]{0,29}$/,
  maxLength: 30,
  reserved: ["main", "parent", "system", "all", "self", "me", "root"],
} as const;

// ============================================
// Visualization Types
// ============================================

export type VisualSessionStatus = 'idle' | 'processing' | 'waiting_permission' | 'error';

export interface QueuedMessageInfo {
  index: number;
  content: string;
  hasFiles: boolean;
  timestamp: number;
}

export interface VisualSession {
  sessionId: string;
  threadId: string;
  channelId: string;
  channelName: string;
  status: VisualSessionStatus;
  mode: SessionMode;
  cost: number;
  lastActivity: number;
  isSubsession: boolean;
  parentThreadId?: string;
  alias?: string;
  subsessions?: VisualSession[];
  queuedMessages?: QueuedMessageInfo[];
}

export interface VisualChannel {
  channelId: string;
  channelName: string;
  projectPath: string;
  sessions: VisualSession[];
  order?: number;      // Sort order (lower = higher)
  collapsed?: boolean; // Start collapsed state
}

export interface ConversationMessage {
  id: string;
  timestamp: number;
  role: 'user' | 'assistant' | 'system';
  content: string;
  cost?: number;
}

// WebSocket message types
export interface WsServerMessage {
  type: 'sessions' | 'message' | 'session_update' | 'conversation' | 'auth_required' | 'auth_result' | 'error' | 'session_created' | 'queue_updated';
  data: unknown;
}

export interface WsFileAttachment {
  name: string;
  type: string;
  data: string; // base64 data URL
}

export interface WsClientMessage {
  type: 'auth' | 'subscribe' | 'unsubscribe' | 'send_message' | 'get_sessions' | 'create_session' | 'cancel_queued';
  password?: string;
  threadId?: string;
  channelId?: string;
  content?: string;
  files?: WsFileAttachment[];
  queueIndex?: number;
}
