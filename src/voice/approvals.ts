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
  /** 판단하며 읽은 파일 내용. 승인 글에 함께 보인다 */
  evidence: string;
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
  /** 승인됐지만 실행 전에 봇이 다시 시작돼 또 묻는 것인지 */
  reasked?: boolean;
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

const KEY_CHARS = 16;

/** 승인 버튼에 새기는 지문. 글을 올린 뒤 기록이 바뀌었으면 버튼이 듣지 않는다 */
export const keyMark = (approval: Pick<Approval, "key">) => approval.key.slice(0, KEY_CHARS);

/**
 * 기록 파일은 작업도 고칠 수 있으므로 파일에 적힌 승인은 믿지 않고 다시 묻는다.
 * 내용과 지문이 다른 요청은 버린다.
 */
function distrust(saved: Approval): Approval {
  if (saved.status !== "pending" && saved.status !== "approved") return saved;
  const genuine = saved.key === fingerprint(saved.toolName, saved.input, saved.cwd, saved.evidence);
  const stale = saved.status === "approved" && Date.now() - (saved.decidedAt ?? 0) >= DECISION_VALID_MS;
  if (!genuine || stale) return { ...saved, status: "expired" };
  if (saved.status === "pending") return saved;
  return { ...saved, status: "pending", decidedAt: undefined, messageId: undefined, askedAt: Date.now(), remindedAt: undefined, reminders: 0, announced: false, reasked: true };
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
      return Array.isArray(saved) ? (saved as Approval[]).map(distrust) : [];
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

  add(fields: Pick<Approval, "key" | "askerThreadId" | "taskThreadId" | "taskId" | "title" | "toolName" | "input" | "cwd" | "evidence" | "risks">): Approval {
    const approval: Approval = { ...fields, id: randomBytes(6).toString("hex"), askedAt: Date.now(), status: "pending", reminders: 0, announced: false };
    this.items = [...this.items, approval];
    this.save();
    return approval;
  }

  forgetDenied(taskId: number): void {
    const denied = this.items.filter((a) => a.taskId === taskId && a.status === "denied");
    denied.forEach((a) => this.update(a.id, { status: "expired" }));
  }

  update(id: string, patch: Partial<Approval>): Approval | undefined {
    this.items = this.items.map((a) => (a.id === id ? { ...a, ...patch } : a));
    this.save();
    return this.get(id);
  }
}
