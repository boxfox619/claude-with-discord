/** 봇이 꺼질 때 대기열에 남아 있던 글. 재시작 뒤 작업을 이어 갈 때 함께 전한다 */
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const unreadPath = () => join(process.cwd(), "data", "unread-messages.json");

export function saveUnread(unread: Record<string, string[]>): void {
  try {
    if (Object.keys(unread).length === 0) rmSync(unreadPath(), { force: true });
    else writeFileSync(unreadPath(), JSON.stringify(unread), { mode: 0o600 });
  } catch (err) {
    console.error("[SessionManager] Failed to save unread messages:", err);
  }
}

/** 읽은 뒤에는 지워 두 번 전하지 않는다 */
export function takeAllUnread(): Record<string, string[]> {
  try {
    if (!existsSync(unreadPath())) return {};
    const saved: unknown = JSON.parse(readFileSync(unreadPath(), "utf8"));
    rmSync(unreadPath(), { force: true });
    return saved && typeof saved === "object" ? (saved as Record<string, string[]>) : {};
  } catch (err) {
    console.error("[SessionManager] Failed to read unread messages:", err);
    return {};
  }
}
