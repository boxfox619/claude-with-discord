/**
 * 음성으로 맡긴 작업이 올린 승인 요청. 작업은 기다리지 않고 넘어가므로 요청은 파일에 남겨 둔다.
 * 승인은 같은 행위 한 번에만, 24시간 안에만 쓴다.
 */
import { createHash, randomBytes } from "crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "fs";
import { dirname, resolve } from "path";
import type { Risk } from "../claude/workerGuard/types.js";

export type ApprovalStatus = "pending" | "approved" | "denied" | "expired" | "used";

export interface Approval {
  id: string;
  /** 행위 지문. 같은 행위인지 가린다 */
  key: string;
  /** 요청한 세션의 스레드 (서브세션이면 그 스레드) */
  askerThreadId: string;
  taskThreadId: string;
  taskId: number;
  title: string;
  toolName: string;
  input: Record<string, unknown>;
  cwd: string;
  risks: Risk[];
  askedAt: number;
  status: ApprovalStatus;
  decidedAt?: number;
  /** 디스코드에 올린 승인 글 */
  messageId?: string;
  remindedAt?: number;
  reminders: number;
  /** 음성 비서가 말로 알렸는지 */
  announced: boolean;
  /** 재시작 뒤 승인 소식을 다시 전했는지 */
  redelivered?: boolean;
}

export const DECISION_VALID_MS = 24 * 3600_000;
const KEEP_MS = 7 * 24 * 3600_000;
const STORE_PATH = resolve(process.cwd(), "data", "worker-approvals.json");

/** Bash 는 설명·제한 시간이 달라져도 같은 명령이면 같은 행위다 */
export function actionInput(toolName: string, input: Record<string, unknown>): string {
  return toolName === "Bash" ? String(input.command ?? "") : JSON.stringify(input);
}

export function fingerprint(toolName: string, input: Record<string, unknown>, cwd: string, evidence: string): string {
  return createHash("sha256").update(JSON.stringify([toolName, actionInput(toolName, input), cwd, evidence])).digest("hex");
}

export class ApprovalStore {
  private items: Approval[];

  constructor(private readonly path = STORE_PATH) {
    this.items = this.load();
  }

  private load(): Approval[] {
    if (!existsSync(this.path)) return [];
    try {
      const saved: unknown = JSON.parse(readFileSync(this.path, "utf-8"));
      return Array.isArray(saved) ? (saved as Approval[]) : [];
    } catch (err) {
      console.error("[guard] approvals unreadable, starting empty:", err instanceof Error ? err.message : err);
      return [];
    }
  }

  /** 명령에 민감한 값이 섞일 수 있어 나만 읽게 둔다 */
  private save(): void {
    const cutoff = Date.now() - KEEP_MS;
    this.items = this.items.filter((a) => a.status === "pending" || a.askedAt > cutoff);
    try {
      mkdirSync(dirname(this.path), { recursive: true });
      const draft = `${this.path}.tmp`;
      writeFileSync(draft, JSON.stringify(this.items, null, 2), { mode: 0o600 });
      renameSync(draft, this.path);
    } catch (err) {
      console.error("[guard] approvals save failed:", err instanceof Error ? err.message : err);
    }
  }

  get(id: string): Approval | undefined {
    return this.items.find((a) => a.id === id);
  }

  pending(taskId?: number): Approval[] {
    return this.items.filter((a) => a.status === "pending" && (taskId === undefined || a.taskId === taskId));
  }

  /** 아직 쓰지 않은, 유효한 승인 */
  unused(now = Date.now()): Approval[] {
    return this.items.filter((a) => a.status === "approved" && now - (a.decidedAt ?? 0) < DECISION_VALID_MS);
  }

  /** 이 작업에서 같은 행위에 대해 지금 유효한 요청 */
  current(taskId: number, key: string, now = Date.now()): Approval | undefined {
    return this.items.find((a) => {
      if (a.taskId !== taskId || a.key !== key) return false;
      return a.status === "pending" || ((a.status === "approved" || a.status === "denied") && now - (a.decidedAt ?? 0) < DECISION_VALID_MS);
    });
  }

  add(fields: Pick<Approval, "key" | "askerThreadId" | "taskThreadId" | "taskId" | "title" | "toolName" | "input" | "cwd" | "risks">): Approval {
    const approval: Approval = { ...fields, id: randomBytes(6).toString("hex"), askedAt: Date.now(), status: "pending", reminders: 0, announced: false };
    this.items = [...this.items, approval];
    this.save();
    return approval;
  }

  update(id: string, patch: Partial<Approval>): Approval | undefined {
    this.items = this.items.map((a) => (a.id === id ? { ...a, ...patch } : a));
    this.save();
    return this.get(id);
  }
}
