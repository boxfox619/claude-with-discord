import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * 안전 재시작. 봇 재시작은 scripts/safe-restart.sh 로만 한다.
 * 스크립트가 data/restart-request.json 을 쓰고 SIGUSR2 를 보내면
 *   1. 모아 두기 시간(기본 10분) 동안 새 턴을 시작하지 않고 모아 둔다 (돌던 턴과 그 대기열은 그대로 돈다)
 *   2. 돌던 턴이 모두 끝나면 봇을 내린다 → pm2 가 다시 띄우고, 모아 둔 메시지를 이어서 처리한다
 *   3. 모아 두기 시간 안에 못 끝나면 모아 둔 메시지를 풀어 처리하고, 다음에 모든 턴이 쉬는 순간 내린다
 * 그래서 재시작 때문에 끊기는 세션이 없다. 상태는 data/restart-status.json 에 남겨 스크립트가 읽는다.
 */

export const DEFAULT_HOLD_MS = 10 * 60_000;
const CHECK_MS = 1_000;

export interface RestartRequest {
  holdMs: number;
  by: string;
}

export interface RestartDrainDeps {
  /** 지금 턴이 돌고 있거나 시작되는 중인 스레드 */
  busyThreads: () => string[];
  /** 모아 둔 메시지 수 */
  heldCount: () => number;
  /** 돌던 턴이 모두 끝났다. 봇을 내린다 */
  onReady: () => void;
  /** 모아 두기 시간이 끝났다. 모아 둔 메시지를 풀어 처리한다 */
  onHoldEnded: () => void;
  now?: () => number;
}

interface Pending {
  requestedAt: number;
  holdUntil: number;
  by: string[];
}

export class RestartDrain {
  private pending: Pending | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private fired = false;
  private holdEnded = false;
  private lastStatus = "";

  constructor(private readonly deps: RestartDrainDeps, private readonly dataDir: string) {}

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  get isPending(): boolean {
    return this.pending !== null;
  }

  /** 새 턴을 시작하지 않고 모아 두는 중인지 */
  get isHolding(): boolean {
    // 시간이 지났는지는 check() 가 본다. 여기서 시간만 보면 풀기 전에 온 새 메시지가 모아 둔 것보다 먼저 처리된다
    return this.pending !== null && !this.fired && !this.holdEnded;
  }

  /** 재시작 요청. 이미 예약돼 있으면 모아 두기 시간을 늘리지 않고 요청자만 더한다 */
  request(req: RestartRequest): void {
    if (this.fired) return;
    const now = this.now();
    if (this.pending) {
      this.pending.by.push(req.by);
    } else {
      this.pending = { requestedAt: now, holdUntil: now + Math.max(0, req.holdMs), by: [req.by] };
      this.holdEnded = false;
      this.timer = setInterval(() => this.check(), CHECK_MS);
      this.timer.unref?.();
    }
    console.log(`[safe-restart] requested by ${req.by}; busy: ${this.deps.busyThreads().length}, hold ${Math.round(req.holdMs / 1000)}s`);
    this.check();
  }

  cancel(): boolean {
    if (!this.pending || this.fired) return false;
    this.pending = null;
    this.stopTimer();
    if (!this.holdEnded) {
      this.holdEnded = true;
      this.deps.onHoldEnded();
    }
    console.log("[safe-restart] cancelled");
    this.writeStatus();
    return true;
  }

  /** 턴이 끝날 때와 1초마다 부른다 */
  check(): void {
    if (!this.pending || this.fired) return;
    const busy = this.deps.busyThreads();
    if (busy.length === 0) {
      this.fired = true;
      this.stopTimer();
      this.writeStatus("restarting");
      console.log(`[safe-restart] all turns finished — restarting (held ${this.deps.heldCount()} message(s) for after restart)`);
      this.deps.onReady();
      return;
    }
    if (!this.holdEnded && this.now() >= this.pending.holdUntil) {
      this.holdEnded = true;
      console.log(`[safe-restart] hold window ended with ${busy.length} busy turn(s) — releasing held messages, restarting when idle`);
      this.deps.onHoldEnded();
    }
    this.writeStatus();
  }

  private stopTimer(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private statusPath(): string {
    return join(this.dataDir, "restart-status.json");
  }

  /** 기동 때와 상태가 바뀔 때 남긴다. drain: 1 이 있어야 스크립트가 신호를 보낸다 (옛 봇은 SIGUSR2 에 그냥 죽는다) */
  writeStatus(state?: string): void {
    const p = this.pending;
    const status = {
      pid: process.pid,
      drain: 1,
      state: state ?? (p ? (this.isHolding ? "holding" : "waiting-idle") : "idle"),
      requestedAt: p ? new Date(p.requestedAt).toISOString() : null,
      holdUntil: p ? new Date(p.holdUntil).toISOString() : null,
      requestedBy: p?.by ?? [],
      busy: this.deps.busyThreads(),
      held: this.deps.heldCount(),
    };
    const text = JSON.stringify(status);
    if (text === this.lastStatus) return;
    this.lastStatus = text;
    try {
      const tmp = `${this.statusPath()}.tmp`;
      writeFileSync(tmp, text + "\n");
      renameSync(tmp, this.statusPath());
    } catch (err) {
      console.error("[safe-restart] Failed to write status:", err);
    }
  }
}

/** scripts/safe-restart.sh 가 남긴 요청을 읽고 지운다 */
export function takeRestartRequest(dataDir: string): RestartRequest & { cancel?: boolean } {
  const path = join(dataDir, "restart-request.json");
  let raw: { holdMinutes?: unknown; by?: unknown; cancel?: unknown } = {};
  try {
    if (existsSync(path)) {
      raw = JSON.parse(readFileSync(path, "utf8")) as typeof raw;
      unlinkSync(path);
    }
  } catch (err) {
    console.error("[safe-restart] Bad request file:", err);
  }
  const minutes = typeof raw.holdMinutes === "number" && raw.holdMinutes >= 0 ? raw.holdMinutes : DEFAULT_HOLD_MS / 60_000;
  return {
    holdMs: Math.min(minutes, 120) * 60_000,
    by: typeof raw.by === "string" && raw.by ? raw.by.slice(0, 200) : "signal",
    cancel: raw.cancel === true,
  };
}

/** 재시작 직후 이어서 처리할 스레드 (모아 둔 메시지는 unread 로 남는다) */
export interface HeldRoute {
  channelId: string;
  projectPath: string;
}

const heldPath = (dataDir: string) => join(dataDir, "restart-held.json");

export function saveHeldRoutes(dataDir: string, routes: Record<string, HeldRoute>): void {
  if (Object.keys(routes).length === 0) return;
  try {
    writeFileSync(heldPath(dataDir), JSON.stringify(routes));
  } catch (err) {
    console.error("[safe-restart] Failed to save held routes:", err);
  }
}

export function takeHeldRoutes(dataDir: string): Record<string, HeldRoute> {
  try {
    if (!existsSync(heldPath(dataDir))) return {};
    const parsed: unknown = JSON.parse(readFileSync(heldPath(dataDir), "utf8"));
    unlinkSync(heldPath(dataDir));
    return parsed && typeof parsed === "object" ? (parsed as Record<string, HeldRoute>) : {};
  } catch (err) {
    console.error("[safe-restart] Failed to read held routes:", err);
    return {};
  }
}

/** 재시작을 기다리느라 미뤘던 메시지를 처리하게 할 때 붙이는 안내 */
export const HELD_CONTINUE_PROMPT =
  "[System] 봇 업데이트 재시작을 기다리느라 위 메시지 처리를 잠시 미뤘다. 지금 위 메시지를 처리하라. 이 안내는 언급하지 않는다.";

export const HOLD_NOTICE =
  "-# 봇 업데이트 재시작을 기다리는 중입니다. 진행 중인 작업이 끝나 재시작되면 이 메시지를 바로 이어서 처리합니다.";
