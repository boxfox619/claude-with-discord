import { query, type Options, type Query, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";

/**
 * 말을 나중에 넣을 수 있는 한 턴짜리 CLI.
 * 글을 기다리는 채로 미리 띄워 두면 기동(약 1초, 큰 대화는 더)이 답을 기다리는 시간에서 빠진다.
 * 입력이 스트림이라 턴 도중에 interrupt() 로 끊을 수도 있다.
 */
export class LiveTurn {
  readonly query: Query;
  readonly startedAt = Date.now();
  private deliver: (message: SDKUserMessage | null) => void = () => {};
  private finish: () => void = () => {};
  private used = false;
  private dead = false;

  constructor(options: Options, readonly key: string) {
    const first = new Promise<SDKUserMessage | null>((resolve) => { this.deliver = resolve; });
    const over = new Promise<void>((resolve) => { this.finish = resolve; });
    this.query = query({ prompt: LiveTurn.input(first, over), options });
    this.query.initializationResult().catch(() => { this.dead = true; });
  }

  /** 결과가 나올 때까지 입력을 열어 둬야 interrupt() 가 전달된다 */
  private static async *input(first: Promise<SDKUserMessage | null>, over: Promise<void>): AsyncGenerator<SDKUserMessage> {
    const message = await first;
    if (!message) return;
    yield message;
    await over;
  }

  get isUsable(): boolean {
    return !this.used && !this.dead;
  }

  send(message: SDKUserMessage): void {
    this.used = true;
    this.deliver(message);
  }

  /** 결과를 받은 뒤 부른다. 입력이 닫혀야 CLI 가 끝난다 */
  end(): void {
    this.finish();
  }

  /** 쓰지 않을 것을 치운다 */
  close(): void {
    this.used = true;
    this.deliver(null);
    this.finish();
    this.query.close();
  }
}

export function toUserMessage(text: string, sessionId = ""): SDKUserMessage {
  return { type: "user", message: { role: "user", content: text }, parent_tool_use_id: null, session_id: sessionId };
}
