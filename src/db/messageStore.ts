import Database from 'better-sqlite3';
import { join } from 'node:path';
import { mkdirSync, existsSync } from 'node:fs';

/** 봇이 재시작돼도 스레드를 같은 Claude 세션으로 이어가기 위한 기록 */
export interface StoredThreadSession {
  threadId: string;
  sessionId: string;
  channelId: string;
  projectPath: string;
  mode: string;
  model: string | null;
  effort: string | null;
  isProcessing: boolean;
}

export interface StoredMessage {
  id: string;
  threadId: string;
  timestamp: number;
  role: 'user' | 'assistant' | 'system';
  content: string;
  cost?: number;
}

class MessageStore {
  private db: Database.Database;

  constructor() {
    // Store DB in project root/data directory (use cwd for runtime path)
    const dataDir = join(process.cwd(), 'data');
    if (!existsSync(dataDir)) {
      mkdirSync(dataDir, { recursive: true });
    }

    const dbPath = join(dataDir, 'messages.db');
    this.db = new Database(dbPath);

    this.init();
  }

  private init(): void {
    // Create messages table
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        timestamp INTEGER NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        cost REAL,
        created_at INTEGER DEFAULT (strftime('%s', 'now'))
      );

      CREATE INDEX IF NOT EXISTS idx_messages_thread_id ON messages(thread_id);
      CREATE INDEX IF NOT EXISTS idx_messages_timestamp ON messages(thread_id, timestamp);
    `);

    // Create threads metadata table
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS threads (
        thread_id TEXT PRIMARY KEY,
        channel_id TEXT NOT NULL,
        thread_name TEXT,
        created_at INTEGER DEFAULT (strftime('%s', 'now')),
        updated_at INTEGER DEFAULT (strftime('%s', 'now'))
      );
    `);

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS thread_sessions (
        thread_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        project_path TEXT NOT NULL,
        mode TEXT NOT NULL DEFAULT 'action',
        model TEXT,
        effort TEXT,
        is_processing INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER DEFAULT (strftime('%s', 'now'))
      );
    `);
  }

  saveThreadSession(session: StoredThreadSession): void {
    this.db.prepare(`
      INSERT INTO thread_sessions (thread_id, session_id, channel_id, project_path, mode, model, effort, is_processing)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(thread_id) DO UPDATE SET
        session_id = excluded.session_id,
        channel_id = excluded.channel_id,
        project_path = excluded.project_path,
        mode = excluded.mode,
        model = excluded.model,
        effort = excluded.effort,
        is_processing = excluded.is_processing,
        updated_at = strftime('%s', 'now')
    `).run(
      session.threadId, session.sessionId, session.channelId, session.projectPath,
      session.mode, session.model, session.effort, session.isProcessing ? 1 : 0,
    );
  }

  getThreadSession(threadId: string): StoredThreadSession | null {
    const row = this.db.prepare(`
      SELECT thread_id as threadId, session_id as sessionId, channel_id as channelId,
             project_path as projectPath, mode, model, effort, is_processing as isProcessing
      FROM thread_sessions WHERE thread_id = ?
    `).get(threadId) as (Omit<StoredThreadSession, 'isProcessing'> & { isProcessing: number }) | undefined;
    return row ? { ...row, isProcessing: row.isProcessing === 1 } : null;
  }

  /** 처리 중에 봇이 죽어 끝맺지 못한 스레드 목록 (다음 기동 때 안내용) */
  listProcessingThreadSessions(): string[] {
    const rows = this.db.prepare(`SELECT thread_id as threadId FROM thread_sessions WHERE is_processing = 1`).all() as { threadId: string }[];
    return rows.map((row) => row.threadId);
  }

  setThreadSessionProcessing(threadId: string, isProcessing: boolean): void {
    this.db.prepare(`
      UPDATE thread_sessions SET is_processing = ?, updated_at = strftime('%s', 'now') WHERE thread_id = ?
    `).run(isProcessing ? 1 : 0, threadId);
  }

  /** 스레드 정리(7일)보다 넉넉히 지난 기록은 지운다 */
  cleanupOldThreadSessions(daysOld = 14): number {
    const cutoffSeconds = Math.floor(Date.now() / 1000) - daysOld * 24 * 60 * 60;
    return this.db.prepare(`DELETE FROM thread_sessions WHERE updated_at < ?`).run(cutoffSeconds).changes;
  }

  deleteThreadSession(threadId: string): void {
    this.db.prepare(`DELETE FROM thread_sessions WHERE thread_id = ?`).run(threadId);
  }

  addMessage(message: StoredMessage): void {
    const stmt = this.db.prepare(`
      INSERT OR REPLACE INTO messages (id, thread_id, timestamp, role, content, cost)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    stmt.run(message.id, message.threadId, message.timestamp, message.role, message.content, message.cost ?? null);

    // Update thread's updated_at
    const updateThread = this.db.prepare(`
      UPDATE threads SET updated_at = strftime('%s', 'now') WHERE thread_id = ?
    `);
    updateThread.run(message.threadId);
  }

  getMessages(threadId: string, limit = 100): StoredMessage[] {
    const stmt = this.db.prepare(`
      SELECT id, thread_id as threadId, timestamp, role, content, cost
      FROM messages
      WHERE thread_id = ?
      ORDER BY timestamp ASC
      LIMIT ?
    `);
    return stmt.all(threadId, limit) as StoredMessage[];
  }

  getRecentMessages(threadId: string, afterTimestamp: number): StoredMessage[] {
    const stmt = this.db.prepare(`
      SELECT id, thread_id as threadId, timestamp, role, content, cost
      FROM messages
      WHERE thread_id = ? AND timestamp > ?
      ORDER BY timestamp ASC
    `);
    return stmt.all(threadId, afterTimestamp) as StoredMessage[];
  }

  updateMessage(id: string, content: string): void {
    const stmt = this.db.prepare(`
      UPDATE messages SET content = ? WHERE id = ?
    `);
    stmt.run(content, id);
  }

  deleteMessage(id: string): void {
    const stmt = this.db.prepare(`DELETE FROM messages WHERE id = ?`);
    stmt.run(id);
  }

  // Thread metadata
  upsertThread(threadId: string, channelId: string, threadName?: string): void {
    const stmt = this.db.prepare(`
      INSERT INTO threads (thread_id, channel_id, thread_name)
      VALUES (?, ?, ?)
      ON CONFLICT(thread_id) DO UPDATE SET
        thread_name = COALESCE(excluded.thread_name, thread_name),
        updated_at = strftime('%s', 'now')
    `);
    stmt.run(threadId, channelId, threadName ?? null);
  }

  getThread(threadId: string): { threadId: string; channelId: string; threadName?: string } | null {
    const stmt = this.db.prepare(`
      SELECT thread_id as threadId, channel_id as channelId, thread_name as threadName
      FROM threads WHERE thread_id = ?
    `);
    return stmt.get(threadId) as { threadId: string; channelId: string; threadName?: string } | null;
  }

  // Cleanup old messages (optional)
  cleanupOldMessages(daysOld = 30): number {
    const cutoff = Date.now() - (daysOld * 24 * 60 * 60 * 1000);
    const stmt = this.db.prepare(`DELETE FROM messages WHERE timestamp < ?`);
    const result = stmt.run(cutoff);
    return result.changes;
  }

  close(): void {
    this.db.close();
  }
}

// Singleton instance
let instance: MessageStore | null = null;
let cleanupScheduled = false;

export function getMessageStore(): MessageStore {
  if (!instance) {
    instance = new MessageStore();

    // Schedule cleanup on first access (only once)
    if (!cleanupScheduled) {
      cleanupScheduled = true;
      // Cleanup messages older than 30 days on startup
      instance.cleanupOldThreadSessions();
      const deleted = instance.cleanupOldMessages(30);
      if (deleted > 0) {
        console.log(`[MessageStore] Cleaned up ${deleted} old messages`);
      }
    }
  }
  return instance;
}

export function closeMessageStore(): void {
  if (instance) {
    instance.close();
    instance = null;
  }
}
