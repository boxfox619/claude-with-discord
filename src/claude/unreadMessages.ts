/**
 * 받았지만 Claude 가 아직 읽지 못한 글. 멈추거나 봇이 꺼져도 잃지 않게 파일에 두고,
 * 그 스레드의 다음 턴에 함께 전한다. 꺼낼 때만 지운다.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const unreadPath = () => join(process.cwd(), "data", "unread-messages.json");

let cache: Map<string, string[]> | null = null;

function messages(): Map<string, string[]> {
  if (cache) return cache;
  cache = new Map();
  try {
    const saved: unknown = JSON.parse(readFileSync(unreadPath(), "utf8"));
    if (saved && typeof saved === "object") cache = new Map(Object.entries(saved as Record<string, string[]>));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") console.error("[SessionManager] Failed to read unread messages:", err);
  }
  return cache;
}

function save(): void {
  try {
    mkdirSync(dirname(unreadPath()), { recursive: true });
    writeFileSync(unreadPath(), JSON.stringify(Object.fromEntries(messages())), { mode: 0o600 });
  } catch (err) {
    console.error("[SessionManager] Failed to save unread messages:", err);
  }
}

export function addUnread(threadId: string, texts: string[]): void {
  const fresh = texts.filter(Boolean);
  if (fresh.length === 0) return;
  messages().set(threadId, [...peekUnread(threadId), ...fresh]);
  save();
}

export function peekUnread(threadId: string): string[] {
  return messages().get(threadId) ?? [];
}

export function takeUnread(threadId: string): string[] {
  const taken = peekUnread(threadId);
  if (taken.length === 0) return [];
  messages().delete(threadId);
  save();
  return taken;
}
