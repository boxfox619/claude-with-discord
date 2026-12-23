/**
 * 음성 비서가 맡긴 작업 목록. 대화가 압축돼도 잃지 않도록 파일에 둔다.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { dirname, resolve } from "path";

export type VoiceTaskStatus = "queued" | "running" | "done" | "failed" | "stopped";

export interface VoiceTask {
  id: number;
  title: string;
  instructions: string;
  model?: string; // 맡길 때 고른 모델. 없으면 기본 모델
  status: VoiceTaskStatus;
  threadId?: string;
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
  lastReply?: string;
  unread?: string[]; // 멈출 때 워커가 아직 읽지 못한 메시지. 이어서 시킬 때 앞에 붙인다
  announced: boolean; // 끝난 뒤 음성으로 알렸는지
}

interface StoreFile {
  nextId: number;
  voiceThreadId?: string;
  tasks: VoiceTask[];
}

const STORE_PATH = resolve(process.cwd(), "data", "voice-tasks.json");
const MAX_KEPT_TASKS = 200;

export class VoiceTaskStore {
  private state: StoreFile;

  constructor(private readonly path = STORE_PATH) {
    this.state = this.load();
  }

  private load(): StoreFile {
    if (!existsSync(this.path)) return { nextId: 1, tasks: [] };
    try {
      return JSON.parse(readFileSync(this.path, "utf-8")) as StoreFile;
    } catch (err) {
      console.error("[voice] Task store unreadable, starting empty:", err);
      return { nextId: 1, tasks: [] };
    }
  }

  private save(): void {
    mkdirSync(dirname(this.path), { recursive: true });
    const tasks = this.state.tasks.slice(-MAX_KEPT_TASKS);
    this.state = { ...this.state, tasks };
    writeFileSync(this.path, JSON.stringify(this.state, null, 2));
  }

  get voiceThreadId(): string | undefined {
    return this.state.voiceThreadId;
  }

  setVoiceThreadId(threadId: string): void {
    this.state = { ...this.state, voiceThreadId: threadId };
    this.save();
  }

  all(): VoiceTask[] {
    return this.state.tasks;
  }

  get(id: number): VoiceTask | undefined {
    return this.state.tasks.find((t) => t.id === id);
  }

  findByThread(threadId: string): VoiceTask | undefined {
    return this.state.tasks.find((t) => t.threadId === threadId);
  }

  add(title: string, instructions: string, model?: string): VoiceTask {
    const task: VoiceTask = {
      id: this.state.nextId,
      title,
      instructions,
      ...(model ? { model } : {}),
      status: "queued",
      createdAt: Date.now(),
      announced: false,
    };
    this.state = { ...this.state, nextId: this.state.nextId + 1, tasks: [...this.state.tasks, task] };
    this.save();
    return task;
  }

  update(id: number, patch: Partial<VoiceTask>): VoiceTask | undefined {
    let updated: VoiceTask | undefined;
    const tasks = this.state.tasks.map((t) => {
      if (t.id !== id) return t;
      updated = { ...t, ...patch };
      return updated;
    });
    this.state = { ...this.state, tasks };
    this.save();
    return updated;
  }
}
