import type { PermissionResult } from "@anthropic-ai/claude-agent-sdk";

export interface ToolCall {
  toolName: string;
  input: Record<string, unknown>;
  cwd: string;
  toolUseId: string;
}

/** 사람을 기다리지 않고 도는 스레드의 도구 호출을 판정한다 (VoiceManager 가 등록한다) */
export interface WorkerGuard {
  covers(threadId: string): boolean;
  /** 실행하지 말아야 하면 워커에게 줄 이유. 절대 기다리지 않는다 */
  beforeTool(threadId: string, call: ToolCall): string | null;
  /** CLI 가 허락을 물어 왔을 때의 답. 역시 기다리지 않는다 */
  canUse(threadId: string, call: ToolCall, reason?: string): PermissionResult;
  /** 디스코드 승인 버튼. mark 는 버튼에 새긴 지문. 이미 처리됐거나 기록이 바뀌었으면 null */
  decide(id: string, allow: boolean, mark: string): string | null;
  turnEnded(threadId: string): void;
  /** 사용자가 스레드의 세션을 닫았다 */
  sessionClosed(threadId: string): void;
  /** 사용자가 새로 지시했다. 앞서 거절한 행위도 다시 물을 수 있다 */
  userSpoke(threadId: string): void;
}
